const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { atomic } = require("./config.cjs");
const { safePath } = require("./native-fields.cjs");
const { hash, known, num, label } = require("./usage-common.cjs");
const { locations } = require("./antigravity-status.cjs");
const { findExecutable } = require("./client-launcher.cjs");
const { sanitizeHookPayload } = require("./agy-hook-relay.cjs");

const HOOK_KEY = "ass-monitor";
const HOOK_LAUNCHER_FILE = "ass-monitor-hook.cmd";
const MAX_SEEN = 4000;
const ACTIVE_TTL_MS = 5 * 60 * 1000;
const COMPLETED_TIMING_TTL_MS = 5 * 60 * 1000;
const MAX_TIMINGS_PER_CONV = 40;
const MIN_LIVE_TRANSCRIPT_MS = 1000;

function hooksFilePath(home = os.homedir()) {
  return path.join(home, ".gemini", "config", "hooks.json");
}

function hookLauncherPath(home = os.homedir()) {
  return path.join(home, ".gemini", "config", HOOK_LAUNCHER_FILE);
}

function runtimeFilePath(dataDir) {
  return path.join(dataDir, "agy-hook-runtime.json");
}

function writeIfChanged(file, content) {
  safePath(file);
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return false;
  } catch {}
  atomic(file, content);
  return true;
}

function readHooksFile(file) {
  if (!fs.existsSync(file)) return { exists: false, data: {}, error: "" };
  try {
    safePath(file);
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, data: null, error: "hooks.json 根结构不是 JSON 对象" };
    }
    return { exists: true, data: parsed, error: "" };
  } catch {
    return { exists: true, data: null, error: "hooks.json 无法读取或 JSON 无效" };
  }
}

function hookStatus({ home = os.homedir() } = {}) {
  const file = hooksFilePath(home);
  const parsed = readHooksFile(file);
  if (parsed.error) {
    return { installed: false, enabled: false, file, error: parsed.error };
  }
  const entry = parsed.data?.[HOOK_KEY];
  const installed = !!entry && typeof entry === "object";
  const enabled = installed && entry.enabled !== false;
  return { installed, enabled, file, error: "" };
}

function buildHookCommand({
  home = os.homedir(),
  dataDir,
  relayScript = path.join(__dirname, "agy-hook-relay.cjs"),
  env = process.env,
  platform = process.platform,
}) {
  const runtimeFile = runtimeFilePath(dataDir);
  const nodeExe = findExecutable("node", env);
  let innerCommand;
  if (nodeExe) {
    // Copy relay out of app.asar into dataDir so system node.exe can execute it.
    const stagedRelay = path.join(dataDir, "agy-hook-relay.cjs");
    writeIfChanged(stagedRelay, fs.readFileSync(relayScript, "utf8"));
    innerCommand = `"${nodeExe}" "${stagedRelay}" "${runtimeFile}"`;
  } else {
    // Fallback: PowerShell one-liner if Node.js is not in PATH (packaged Electron).
    const psScript = path.join(dataDir, "agy-hook-relay.ps1");
    const scriptContent = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$rtFile = '${runtimeFile.replace(/'/g, "''")}'`,
      "$ev = ''",
      "try {",
      "  $raw = [Console]::In.ReadToEnd() | ConvertFrom-Json",
      "  $ev = [string]$raw.hookEventName",
      "  if ((Test-Path $rtFile) -and ($ev -in @('SessionStart','PreInvocation','PreToolUse','PostInvocation','Stop'))) {",
      "    $rt = Get-Content -Raw -Encoding UTF8 $rtFile | ConvertFrom-Json",
      "    $body = @{ hookEventName = $ev; conversationId = [string]$raw.conversationId; modelName = [string]$raw.modelName; invocationNum = $raw.invocationNum; initialNumSteps = $raw.initialNumSteps; stepIdx = $raw.stepIdx } | ConvertTo-Json -Compress",
      "    $port = [int]$rt.port",
      "    $request = [Net.WebRequest]::Create(('http://127.0.0.1:' + $port + '/agy-events'))",
      "    $request.Proxy = $null",
      "    $request.Method = 'POST'",
      "    $request.Timeout = 1000",
      "    $request.ReadWriteTimeout = 1000",
      "    $request.Headers['x-ass-hook-token'] = [string]$rt.token",
      "    $request.ContentType = 'application/json'",
      "    $bytes = [Text.Encoding]::UTF8.GetBytes($body)",
      "    $request.ContentLength = $bytes.Length",
      "    $stream = $request.GetRequestStream()",
      "    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }",
      "    $request.GetResponse().Dispose()",
      "  }",
      "} catch {}",
      "if ($ev -eq 'PreToolUse') { [Console]::Write('{\"decision\":\"allow\"}') } else { [Console]::Write('{}') }",
    ].join("\n");
    writeIfChanged(psScript, scriptContent);
    innerCommand = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${psScript}"`;
  }
  if (platform === "win32") {
    // Antigravity runs Windows hooks through `cmd /c <command>`, which strips the
    // outer quotes whenever a command starts and ends with `"` (breaking paths
    // like `"C:\Program Files\nodejs\node.exe" "..."`). Stage a tiny .cmd wrapper
    // beside hooks.json so the command string itself needs no quotes.
    const launcher = hookLauncherPath(home);
    writeIfChanged(launcher, `@echo off\r\n${innerCommand}\r\n`);
    return /\s/.test(launcher) ? `.\\${HOOK_LAUNCHER_FILE}` : launcher;
  }
  return innerCommand;
}

function installHook({ home = os.homedir(), dataDir, command, env = process.env, platform = process.platform }) {
  const file = hooksFilePath(home);
  const parsed = readHooksFile(file);
  if (parsed.error) throw Error("无法写入 Antigravity hooks.json：" + parsed.error);
  const cmd = command || buildHookCommand({ home, dataDir, env, platform });
  const handler = [{ type: "command", command: cmd, timeout: 2 }];
  const next = {
    ...(parsed.data || {}),
    [HOOK_KEY]: {
      enabled: true,
      PreInvocation: handler,
      PreToolUse: [{ matcher: "", hooks: handler }],
      PostInvocation: handler,
      Stop: handler,
    },
  };
  writeIfChanged(file, JSON.stringify(next, null, 2) + "\n");
  return hookStatus({ home });
}

function syncHook({ home = os.homedir(), dataDir, env = process.env, platform = process.platform }) {
  const status = hookStatus({ home });
  if (!status.enabled) return status;
  return installHook({ home, dataDir, env, platform });
}

function uninstallHook({ home = os.homedir() } = {}) {
  const file = hooksFilePath(home);
  const parsed = readHooksFile(file);
  if (parsed.error) throw Error("无法清理 Antigravity hooks.json：" + parsed.error);
  try { fs.unlinkSync(hookLauncherPath(home)); } catch {}
  if (!parsed.exists || !Object.hasOwn(parsed.data, HOOK_KEY)) {
    return hookStatus({ home });
  }
  const next = { ...parsed.data };
  delete next[HOOK_KEY];
  if (Object.keys(next).length === 0) {
    try { fs.unlinkSync(file); } catch {}
  } else {
    safePath(file);
    atomic(file, JSON.stringify(next, null, 2) + "\n");
  }
  return hookStatus({ home });
}

function writeHookRuntime(dataDir, { port, token }) {
  const file = runtimeFilePath(dataDir);
  safePath(file);
  atomic(file, JSON.stringify({ port, token }));
}

function clearHookRuntime(dataDir) {
  const file = runtimeFilePath(dataDir);
  try { fs.unlinkSync(file); } catch {}
}

class AgyLiveMonitor {
  constructor({
    home = os.homedir(),
    override = "",
    onRecord = () => {},
    onActivity = () => {},
    now = Date.now,
  } = {}) {
    this.home = home;
    this.override = override;
    this.onRecord = onRecord;
    this.onActivity = onActivity;
    this.now = now;
    this.watchers = [];
    this.offsets = new Map();
    this.partials = new Map();
    this.timers = new Map();
    this.pendingWatchAt = new Map();
    this.seen = new Set();
    this.activeInvocations = new Map();
    this.completedTimings = new Map();
    this.seq = 0;
    this.running = false;
  }

  brainDirs() {
    return locations({ home: this.home, override: this.override }).map((loc) =>
      path.join(loc.dir, "brain"),
    );
  }

  seedOffsets() {
    for (const brain of this.brainDirs()) {
      let entries;
      try {
        entries = fs.readdirSync(brain, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const file = path.join(brain, entry.name, ".system_generated", "logs", "transcript.jsonl");
        try {
          const stat = fs.statSync(file);
          if (stat.isFile()) this.offsets.set(file, stat.size);
        } catch {}
      }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.seedOffsets();
    for (const brain of this.brainDirs()) {
      if (!fs.existsSync(brain)) continue;
      try {
        const watcher = fs.watch(brain, { recursive: true }, (_event, filename) => {
          if (!filename) return;
          const rel = String(filename).replaceAll("/", path.sep);
          if (!rel.endsWith(path.sep + "transcript.jsonl") && rel !== "transcript.jsonl") return;
          const full = path.join(brain, rel);
          this.scheduleRead(full);
        });
        watcher.on("error", () => {});
        this.watchers.push(watcher);
      } catch {
        // Recursive fs.watch unavailable on non-Windows/network dirs; fail quietly.
      }
    }
  }

  stop() {
    this.running = false;
    for (const watcher of this.watchers) {
      try { watcher.close(); } catch {}
    }
    this.watchers = [];
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingWatchAt.clear();
  }

  scheduleRead(file) {
    if (!this.pendingWatchAt.has(file)) this.pendingWatchAt.set(file, this.now());
    const existing = this.timers.get(file);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(file);
      this.readAppended(file);
    }, 300);
    timer.unref?.();
    this.timers.set(file, timer);
  }

  remember(key) {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > MAX_SEEN) {
      const first = this.seen.values().next().value;
      if (first !== undefined) this.seen.delete(first);
    }
    return true;
  }

  recordCompletedTiming(item, endedAt, firstToolStepIdx = null) {
    if (!item || !Number.isSafeInteger(item.initialNumSteps)) return;
    const ms = endedAt - item.began;
    if (!(ms > 0 && ms <= ACTIVE_TTL_MS)) return;
    const list = this.completedTimings.get(item.conversationId) || [];
    const cutoff = endedAt - COMPLETED_TIMING_TTL_MS;
    const pruned = list.filter((entry) => !entry.matched && entry.endedAt >= cutoff);
    pruned.push({
      began: item.began,
      endedAt,
      initialNumSteps: item.initialNumSteps,
      firstToolStepIdx: Number.isSafeInteger(firstToolStepIdx) ? firstToolStepIdx : null,
      matched: false,
    });
    if (pruned.length > MAX_TIMINGS_PER_CONV) pruned.splice(0, pruned.length - MAX_TIMINGS_PER_CONV);
    this.completedTimings.set(item.conversationId, pruned);
  }

  matchHookTiming(conversationId, step) {
    if (!Number.isSafeInteger(step?.step_index)) return null;
    const list = this.completedTimings.get(conversationId);
    if (!list?.length) return null;
    const cutoff = this.now() - COMPLETED_TIMING_TTL_MS;
    const active = list.filter((entry) => !entry.matched && entry.endedAt >= cutoff);
    if (active.length !== list.length) {
      if (active.length) this.completedTimings.set(conversationId, active);
      else this.completedTimings.delete(conversationId);
    }
    const createdMs = Date.parse(step.created_at);
    for (let i = 0; i < active.length; i++) {
      const entry = active[i];
      if (entry.matched || step.step_index < entry.initialNumSteps) continue;
      if (Number.isSafeInteger(entry.firstToolStepIdx)) {
        if (step.step_index >= entry.firstToolStepIdx) continue;
      } else {
        if (step.step_index > entry.initialNumSteps + 4) continue;
        const later = active.find(
          (other) => other.began > entry.began && Number.isSafeInteger(other.initialNumSteps),
        );
        if (later && step.step_index >= later.initialNumSteps) continue;
      }
      if (Number.isFinite(createdMs) && Math.abs(createdMs - entry.began) > 3000) {
        continue;
      }
      entry.matched = true;
      return {
        ms: Math.max(1, entry.endedAt - entry.began),
        startedAt: new Date(entry.began).toISOString(),
        timingSource: "hook",
      };
    }
    return null;
  }

  readAppended(file) {
    const watchAt = this.pendingWatchAt.get(file) ?? this.now();
    this.pendingWatchAt.delete(file);
    let stat;
    try {
      safePath(file);
      stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
    } catch {
      return;
    }
    let offset = this.offsets.get(file);
    if (offset === undefined) offset = 0;
    if (stat.size < offset) {
      offset = 0;
      this.partials.delete(file);
    }
    if (stat.size === offset) return;
    const toRead = Math.min(stat.size - offset, 8 * 1024 * 1024);
    let fd;
    let text = "";
    try {
      fd = fs.openSync(file, "r");
      const buf = Buffer.allocUnsafe(toRead);
      const read = fs.readSync(fd, buf, 0, toRead, offset);
      this.offsets.set(file, offset + read);
      text = buf.toString("utf8", 0, read);
    } catch {
      return;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }

    const combined = (this.partials.get(file) || "") + text;
    const lines = combined.split(/\r?\n/);
    const tail = lines.pop();
    if (tail && tail.length < 4 * 1024 * 1024) this.partials.set(file, tail);
    else this.partials.delete(file);

    const convDir = path.dirname(path.dirname(path.dirname(file)));
    const conversationId = path.basename(convDir) || "unknown";
    const parsedSteps = [];
    const stepCreatedAt = new Map();
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      parsedSteps.push(parsed);
      if (Number.isSafeInteger(parsed?.step_index)) {
        const ts = Date.parse(parsed.created_at);
        if (Number.isFinite(ts)) stepCreatedAt.set(parsed.step_index, ts);
      }
    }
    let emitted = false;
    for (let i = 0; i < parsedSteps.length; i++) {
      const parsed = parsedSteps[i];
      if (parsed?.type !== "PLANNER_RESPONSE") continue;
      const nextStepCreatedAt = Number.isSafeInteger(parsed.step_index)
        ? (stepCreatedAt.get(parsed.step_index + 1) ?? null)
        : null;
      const isLastInBatch = i === parsedSteps.length - 1;
      if (
        this.processTranscriptStep(conversationId, parsed, {
          nextStepCreatedAt,
          observedAt: isLastInBatch ? watchAt : null,
        })
      ) {
        emitted = true;
      }
    }
    if (emitted) this.onActivity();
  }

  processTranscriptStep(conversationId, step, meta = {}) {
    if (step?.type !== "PLANNER_RESPONSE") return false;
    if (!known(step.input_tokens) || !known(step.output_tokens)) return false;
    const cacheRead = num(step.cache_read_tokens);
    if (step.input_tokens + step.output_tokens + cacheRead === 0) return false;
    // Skip requests already routed & logged by ASS /clients/agy to avoid double counting.
    if (typeof step.model === "string" && step.model.startsWith("ass-")) return false;
    const stepKey = `${conversationId}:${step.step_index ?? step.created_at ?? ""}`;
    if (!this.remember(stepKey)) return false;

    const totalInput = step.input_tokens + cacheRead;
    let timing = this.matchHookTiming(conversationId, step);
    if (!timing) {
      const createdMs = Date.parse(step.created_at);
      if (Number.isFinite(createdMs)) {
        if (
          Number.isFinite(meta?.nextStepCreatedAt) &&
          meta.nextStepCreatedAt > createdMs &&
          meta.nextStepCreatedAt - createdMs <= ACTIVE_TTL_MS
        ) {
          timing = {
            ms: meta.nextStepCreatedAt - createdMs,
            startedAt: new Date(createdMs).toISOString(),
            timingSource: "transcript",
          };
        } else if (
          Number.isFinite(meta?.observedAt) &&
          meta.observedAt - createdMs >= MIN_LIVE_TRANSCRIPT_MS &&
          meta.observedAt - createdMs <= ACTIVE_TTL_MS
        ) {
          timing = {
            ms: meta.observedAt - createdMs,
            startedAt: new Date(createdMs).toISOString(),
            timingSource: "transcript",
          };
        }
      }
    }
    this.onRecord({
      time: new Date(this.now()).toISOString(),
      source: "Google 官方",
      model: label(step.model),
      ms: timing ? timing.ms : null,
      ...(timing ? { startedAt: timing.startedAt, timingSource: timing.timingSource } : {}),
      ok: true,
      taskOk: true,
      requestId: "agy-transcript-" + hash(stepKey),
      client: "antigravity",
      protocol: "antigravity-native",
      providerId: "google-antigravity",
      observation: "antigravity-transcript",
      usage: {
        inputTokens: totalInput,
        outputTokens: step.output_tokens,
        ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
      },
    });
    return true;
  }

  handleHookEvent(raw) {
    const payload = sanitizeHookPayload(raw);
    if (!payload) return false;
    const t = this.now();
    const convId = payload.conversationId || "default";
    const key = `${convId}:${payload.invocationNum ?? "current"}`;

    if (payload.hookEventName === "PreInvocation") {
      // A conversation only runs one active model invocation at a time; retire any
      // leftover live entry from an earlier invocation that never emitted Post/Stop.
      for (const [k, v] of this.activeInvocations) {
        if (v.conversationId === convId) this.activeInvocations.delete(k);
      }
      this.activeInvocations.set(key, {
        requestId: `agy-${convId.slice(0, 8)}-${++this.seq}`,
        conversationId: convId,
        client: "antigravity",
        source: "Google 官方",
        protocol: "antigravity-native",
        providerId: "google-antigravity",
        model: payload.modelName || "Antigravity",
        startedAt: new Date(t).toISOString(),
        began: t,
        invocationNum: Number.isSafeInteger(payload.invocationNum) ? payload.invocationNum : null,
        initialNumSteps: Number.isSafeInteger(payload.initialNumSteps) ? payload.initialNumSteps : null,
        inProgress: true,
        phase: "waiting-output",
      });
      this.onActivity();
      return true;
    }

    if (payload.hookEventName === "PreToolUse") {
      // PreToolUse fires right after the model finishes emitting tool calls and
      // before tool execution begins, giving pure model-only duration.
      let matched = false;
      for (const [k, v] of this.activeInvocations) {
        if (v.conversationId !== convId) continue;
        this.recordCompletedTiming(v, t, payload.stepIdx);
        this.activeInvocations.delete(k);
        matched = true;
      }
      if (matched) this.onActivity();
      return true;
    }

    if (payload.hookEventName === "PostInvocation") {
      const existing = this.activeInvocations.get(key);
      if (existing) {
        this.recordCompletedTiming(existing, t, null);
        this.activeInvocations.delete(key);
        this.onActivity();
      }
      return true;
    }

    if (payload.hookEventName === "Stop") {
      for (const [k, v] of this.activeInvocations) {
        if (v.conversationId !== convId) continue;
        if (payload.terminationReason === "NO_TOOL_CALL") {
          this.recordCompletedTiming(v, t, null);
        }
        this.activeInvocations.delete(k);
      }
      this.onActivity();
      return true;
    }

    return false;
  }

  activeSnapshot() {
    const t = this.now();
    const out = [];
    for (const [key, item] of this.activeInvocations) {
      if (t - item.began > ACTIVE_TTL_MS) {
        this.activeInvocations.delete(key);
        continue;
      }
      out.push({
        requestId: item.requestId,
        model: item.model,
        source: item.source,
        protocol: item.protocol,
        providerId: item.providerId,
        time: item.startedAt,
        client: "antigravity",
        observation: "antigravity-hook",
        inProgress: true,
        phase: item.phase,
        ms: Math.max(0, t - item.began),
        usage: null,
        ttftMs: null,
        generationMs: null,
        visibleTokens: null,
        visibleMs: null,
        tps: null,
        tpsEstimated: false,
        endToEndTps: null,
      });
    }
    return out;
  }
}

module.exports = {
  HOOK_KEY,
  HOOK_LAUNCHER_FILE,
  hooksFilePath,
  hookLauncherPath,
  runtimeFilePath,
  hookStatus,
  buildHookCommand,
  installHook,
  syncHook,
  uninstallHook,
  writeHookRuntime,
  clearHookRuntime,
  AgyLiveMonitor,
};
