const path = require("node:path");
const { spawn } = require("node:child_process");

const MAX_LINE = 64 * 1024;
const MAX_OUTPUT = 1024 * 1024;
const AUTH_OVERRIDES = new Set([
  "CODEX_HOME",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "CODEX_APP_SERVER_LOGIN_ISSUER",
  "CODEX_APP_SERVER_DEV_OPEN_APP_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_CLIENT_ID",
  "OPENAI_IDENTITY_TOKEN_FILE",
]);

const isAbsolute = value => typeof value === "string" && path.isAbsolute(value);
const plainAddress = url => !url.username && !url.password && !url.hash;

function nativeBrowserUrl(value) {
  if (typeof value !== "string" || value.length > 8192 || /\s/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!plainAddress(url) || url.origin !== "https://auth.openai.com" || url.pathname !== "/oauth/authorize") return null;
    const query = url.searchParams;
    const parameter = (key) => query.getAll(key).length === 1 ? query.get(key) : null;
    if (parameter("response_type") !== "code" || parameter("code_challenge_method") !== "S256" ||
        !parameter("client_id") || !parameter("code_challenge") || !parameter("state")) return null;
    const callback = new URL(parameter("redirect_uri"));
    if (!plainAddress(callback) || callback.protocol !== "http:" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname) ||
        !callback.port || callback.pathname !== "/auth/callback" || callback.search) return null;
    return url.href;
  } catch { return null; }
}

/**
 * Ask the installed Codex CLI to own the OAuth exchange and its callback.
 * The main process only opens the verified authorization URL and reads public identity.
 */
async function startCodexBrowserLogin({
  binary, dir, env = process.env, openUrl, signal, spawnProcess = spawn, timeoutMs = 10 * 60 * 1000,
}) {
  if (!isAbsolute(binary) || !isAbsolute(dir) || typeof openUrl !== "function")
    throw Error("找不到可用于官方授权的 Codex CLI");
  if (signal?.aborted) throw Error("已取消 Codex 登录");
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !AUTH_OVERRIDES.has(key.toUpperCase())));
  childEnv.CODEX_HOME = dir;
  let child;
  try {
    child = spawnProcess(binary, [
      "-c", 'model_provider="openai"',
      "-c", 'openai_base_url="https://api.openai.com/v1"',
      "-c", 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
      "-c", 'cli_auth_credentials_store="file"',
      "app-server", "--listen", "stdio://",
    ], { cwd: dir, env: childEnv, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  } catch { throw Error("无法启动 Codex 官方授权程序"); }

  return new Promise((resolve, reject) => {
    let stage = "initialize";
    let loginId;
    let opened;
    let buffered = "";
    let received = 0;
    let settled = false;
    let exited = false;
    let complete;
    let reap;
    let reapDeadline;
    const closed = () => {
      exited = true;
      clearTimeout(reap);
      clearTimeout(reapDeadline);
      complete?.();
    };
    const send = (message) => {
      if (!child.stdin.destroyed && !child.stdin.writableEnded)
        child.stdin.write(JSON.stringify(message) + "\n");
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child.stdout.off("data", receive);
      child.stdout.resume();
      if (error && stage === "browser" && loginId && !exited)
        send({ id: 4, method: "account/login/cancel", params: { loginId } });
      complete = () => { error ? reject(error) : resolve(result); };
      child.stdin.end();
      if (exited) return complete();
      // Let Codex process cancellation or EOF and release its profile directory.
      reap = setTimeout(() => child.kill(), 1200);
      reapDeadline = setTimeout(() => {
        const failure = error || Error("Codex 官方授权程序未能正常退出");
        // The native process may still deliver its callback to this directory.
        failure.preserveProfile = true;
        reject(failure);
      }, 2500);
      reap.unref?.();
    };
    const abort = () => finish(Error("已取消 Codex 登录"));
    const timer = setTimeout(() => finish(Error("Codex 登录超时，请重试")), timeoutMs);
    const protocolError = () => finish(Error("Codex 官方授权程序返回了无法识别的信息"));

    function message(line) {
      let reply;
      try { reply = JSON.parse(line); } catch { return protocolError(); }
      if (!reply || typeof reply !== "object") return protocolError();
      if (stage === "initialize" && reply.id === 1) {
        if (!reply.result || reply.error) return finish(Error("Codex CLI 无法初始化官方授权，请检查版本"));
        stage = "start";
        send({ method: "initialized" });
        send({ id: 2, method: "account/login/start", params: { type: "chatgpt" } });
      } else if (stage === "start" && reply.id === 2) {
        if (reply.error) return finish(Error("Codex CLI 无法发起浏览器授权，请检查原生登录设置后重试"));
        const result = reply.result;
        const url = result?.type === "chatgpt" && nativeBrowserUrl(result.authUrl);
        if (!url || typeof result.loginId !== "string" || !/^[\w-]{1,128}$/.test(result.loginId))
          return finish(Error("Codex 返回了不受支持的授权地址或登录方式"));
        loginId = result.loginId;
        stage = "browser";
        opened = Promise.resolve().then(async () => {
          if (!settled) await openUrl(url);
        });
        opened.catch(() => finish(Error("无法打开 Codex 官方授权页面")));
      } else if (stage === "browser" && reply.method === "account/login/completed" && reply.params?.loginId === loginId) {
        if (reply.params.success !== true) return finish(Error("Codex 官方授权未完成，请重试"));
        stage = "confirm";
        opened.then(() => {
          if (!settled) {
            stage = "verify";
            send({ id: 3, method: "account/read", params: { refreshToken: false } });
          }
        }, () => {});
      } else if (stage === "verify" && reply.id === 3) {
        const account = reply.result?.account;
        if (reply.error || account?.type !== "chatgpt")
          return finish(Error("Codex 已返回授权结果，但无法确认 ChatGPT 登录"));
        const email = typeof account.email === "string" && account.email.length <= 254 &&
          !/[\u0000-\u001f\u007f]/.test(account.email) ? account.email.trim() : "";
        finish(null, { email });
      }
    }

    function receive(chunk) {
      received += Buffer.byteLength(chunk, "utf8");
      if (received > MAX_OUTPUT) return protocolError();
      buffered += chunk;
      let end;
      while (!settled && (end = buffered.indexOf("\n")) !== -1) {
        if (end > MAX_LINE) return protocolError();
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (line) message(line);
      }
      if (buffered.length > MAX_LINE) protocolError();
    }

    child.on("error", () => finish(Error("无法启动 Codex 官方授权程序")));
    child.once("exit", () => {
      closed();
      finish(Error("Codex 官方授权程序已退出"));
    });
    child.once("close", closed);
    child.stdin.on("error", () => finish(Error("无法连接 Codex 官方授权程序")));
    child.stdout.on("error", () => finish(Error("无法读取 Codex 官方授权状态")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", receive);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) return abort();
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "ass_codex_login", version: "1" } } });
  });
}

module.exports = { startCodexBrowserLogin };
