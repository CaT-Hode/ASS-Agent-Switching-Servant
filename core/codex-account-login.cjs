const fs = require('node:fs');
const path = require('node:path');
const { readSource } = require('./oauth-history.cjs');
const { startCodexBrowserLogin } = require('./codex-browser-login.cjs');

const isFile = file => {
  try { return path.isAbsolute(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile(); }
  catch { return false; }
};
const codexName = /^codex(?:-(?:x86_64|aarch64)-pc-windows-msvc)?(?:\.exe)?$/i;

function codexLoginExecutable(harnesses) {
  const launcher = harnesses.launcher('codex');
  const entry = launcher.ready && (launcher.entryPoint || launcher.executable);
  if (entry && codexName.test(path.basename(entry)) && isFile(entry)) return entry;
  if (entry && process.platform === 'win32') {
    const dir = path.dirname(entry);
    const roots = [
      path.join(dir, 'node_modules', '@openai', 'codex'),
      path.join(dir, '..', '@openai', 'codex'),
      path.resolve(dir, '..'),
    ];
    const platform = process.arch === 'arm64' ? 'arm64' : 'x64';
    const triple = platform === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    for (const root of roots) {
      try {
        if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== '@openai/codex') continue;
        const dependency = `@openai/codex-win32-${platform}`;
        for (const vendor of [path.join(root, 'node_modules', dependency), path.join(root, '..', path.basename(dependency)), root]) {
          for (const folder of ['bin', 'codex']) {
            const native = path.join(vendor, 'vendor', triple, folder, 'codex.exe');
            if (isFile(native)) return native;
          }
        }
      } catch { /* This candidate is not an installed Codex CLI package. */ }
    }
  }
  const desktop = harnesses.desktop('codex');
  const bundled = desktop && path.join(path.dirname(desktop), 'resources', 'codex.exe');
  if (isFile(bundled)) return bundled;
  throw Error('未找到支持浏览器登录的 Codex 程序，请在客户端设置中确认 Codex 安装位置');
}

class CodexAccountLogin {
  constructor({ harnesses, history, openUrl, login = startCodexBrowserLogin, resolveExecutable = codexLoginExecutable }) {
    Object.assign(this, { harnesses, history, openUrl, login, resolveExecutable });
    this.active = null;
  }

  start(name = '') {
    if (this.active) throw Error('已有 Codex 登录在等待浏览器授权');
    if (typeof name !== 'string' || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) throw Error('请输入 60 字以内的账户名称');
    const attempt = { controller: new AbortController() };
    this.active = attempt;
    attempt.promise = this.run(name.trim() || 'ChatGPT 账户', attempt.controller.signal)
      .finally(() => { this.active = null; });
    return attempt.promise;
  }

  async run(label, signal) {
    const { harnesses, history } = this;
    const binary = this.resolveExecutable(harnesses);
    if (history.error || !history.encryption.isEncryptionAvailable())
      throw Error('ASS 的加密账户历史不可用，请检查数据目录后重试');
    // Register the isolated directory before the browser can write credentials.
    // Startup scanning can recover a completed login even if ASS was interrupted.
    const id = harnesses.add('codex', label, 'openai', { select: false });
    harnesses.pendingCodexLogin = id;
    const dir = harnesses.root('codex', id);
    try {
      await this.login({ binary, dir, env: harnesses.launchEnv, openUrl: this.openUrl, signal });
      let state;
      try {
        state = readSource({ harness: 'codex', dir, native: false });
        if (!state.grants.some(({ row, grant }) => row.provider === 'openai' && row.ready &&
          typeof grant.refresh_token === 'string' && grant.refresh_token.trim())) throw Error();
      } catch { throw Error('Codex 未留下完整的 ChatGPT 授权，请重试登录'); }
      try { history.capture(state); }
      catch { throw Error('Codex 已写入独立账户目录，ASS 加密保存失败，请检查数据目录后刷新'); }
      return { message: 'ChatGPT 账户已保存，可以从 Codex 账户列表选择。' };
    } catch (error) {
      // Keep the directory registered if a native process can still write to it.
      if (!error?.preserveProfile) {
        try { harnesses.discardPendingCodexLogin(id); } catch {}
      }
      throw error;
    } finally {
      harnesses.pendingCodexLogin = null;
      history.scanSafe({ immediate: true });
    }
  }

  async cancel() {
    const attempt = this.active;
    if (!attempt) return false;
    attempt.controller.abort();
    try { await attempt.promise; } catch {}
    return true;
  }
}

module.exports = { CodexAccountLogin, codexLoginExecutable };
