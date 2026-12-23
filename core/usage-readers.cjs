// Read-only local usage readers. Never retain prompts, paths, keys or account IDs
// in the renderer snapshot. All native input formats normalize input INCLUDING
// cache reads/writes; reasoning is a subset of output, never an extra charge.
const fs = require("node:fs");
const path = require("node:path");
const { compose } = require("node:stream");
const { createZstdDecompress } = require("node:zlib");
const { nativeLocations } = require("./credential-status.cjs");
const { safePath } = require("./native-fields.cjs");
const { hash, num, known, label, dayKey, localHour, normalized, usageWindow } = require("./usage-common.cjs");
const extra = require("./usage-extra.cjs");
const locations = require('./usage-locations.cjs');
const { ids: clientIds } = require("./client-registry.cjs");
const CLIENTS = clientIds("usage");
const CODEX_CACHE_VERSION = 4;
const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'calls'];
const FILE_SOURCES = {
  freehand: { format: 'ASS 请求监控', paths: () => [] },
  dsh: { format: 'DSH cost-meter 日账本', name: 'storages/cost-meter/ledger.json', read: readDsh },
  opencode: { format: 'OpenCode SQLite', name: 'opencode.db', read: readOpenCode, wal: true },
  zcode: { format: 'ZCode SQLite · 原生保留 30 天，已读取历史本地留存', paths: extra.zcodeFiles, read: extra.readZCode, wal: true },
  kimi: { format: 'Kimi 会话 Wire JSONL' },
  antigravity: { format: 'Antigravity 会话 transcript JSONL', paths: extra.antigravityFiles },
};
const SESSION_DIRS = { codex: ['sessions', 'archived_sessions'], claude: ['projects'] };
const codexArchive = file => file.endsWith(".jsonl.zst");
function codexUsage(u) {
  return normalized(
    u.input_tokens,
    u.output_tokens,
    u.cached_input_tokens,
    u.cache_write_input_tokens,
    u.reasoning_output_tokens,
    true,
  );
}
// Stable precedence for revisions/copies; filesystem enumeration is never a tie-breaker.
function newerUsage(a, b) {
  if (!b) return true;
  if (a.updatedAt === b.updatedAt && !!a.attributed !== !!b.attributed) return !!a.attributed;
  const score = r => [r.updatedAt || r.at || 0, r.fileUpdatedAt || 0, r.input + r.output];
  const left = score(a), right = score(b);
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return JSON.stringify(a) > JSON.stringify(b);
}
function indexUsage(records, row, fileUpdatedAt) {
  const candidate = row.fileUpdatedAt === fileUpdatedAt ? row : { ...row, fileUpdatedAt };
  if (newerUsage(candidate, records.get(row.key))) records.set(row.key, candidate);
}
function parser(client, fileKey) {
  let model = "未标注",
    provider = "未标注",
    session = fileKey,
    previous,
    created = 0;
  let codexThreadId, codexParent, codexTurn, codexResponseUsage = false;
  const rows = new Map();
  const superseded = new Set();
  function put(key, time, usage, extra = {}) {
    const day = dayKey(time);
    if (!day || !usage) return;
    const row = {
      key: hash(client + "\0" + key),
      client,
      day,
      hour: localHour(time),
      session: hash(client + "\0" + session),
      model: label(model),
      provider: label(provider),
      calls: 1,
      updatedAt: Date.parse(time) || (typeof time === 'number' ? time : 0),
      ...usage,
      ...extra,
    };
    if (newerUsage(row, rows.get(key))) rows.set(key, row);
  }
  return {
    rows,
    superseded,
    accept(x) {
      if (client === "codex") {
        const p = x.payload;
        if (x.type === "session_meta" && !codexThreadId) {
          codexThreadId = p?.id;
          session = codexThreadId || session;
          codexParent = p?.forked_from_id || p?.parent_thread_id || p?.source?.subagent?.thread_spawn?.parent_thread_id;
          provider = p?.model_provider || provider;
          model = p?.model || model;
          created = Date.parse(p?.timestamp || x.timestamp) || 0;
        }
        if (x.type === "turn_context") {
          model = p?.model || model;
          codexTurn = p?.turn_id || codexTurn;
        }
        if (x.type === "event_msg" && (p?.type === "task_started" || p?.type === "turn_started")) codexTurn = p.turn_id;

        if (x.type === "token_usage_record") {
          const usage = p?.usage;
          if (!known(usage?.input_tokens) || !known(usage?.output_tokens) || usage.input_tokens + usage.output_tokens === 0) return;
          if (typeof p.response_id !== "string" || !p.response_id || !dayKey(x.timestamp)) return;
          // Current Codex writes this response record before the trailing token_count notification.
          codexResponseUsage = true;
          // Forks copy the original records and re-stamp their outer timestamps.
          if (codexThreadId && p.thread_id && p.thread_id !== codexThreadId) return;
          if (created && Date.parse(x.timestamp) < created) return;
          const key = "response\0" + (p.thread_id || session) + "\0" + p.response_id;
          put(key, x.timestamp, codexUsage(usage), {
            model: label(p.model || model),
            ...(!p.thread_id && codexParent ? { codexReplayOf: hash("codex\0response\0" + codexParent + "\0" + p.response_id) } : {}),
          });
          return;
        }
        if (
          x.type !== "event_msg" ||
          p?.type !== "token_count" ||
          !p.info?.total_token_usage
        )
          return;
        const reported = p.info.total_token_usage;
        if (!known(reported.input_tokens) || !known(reported.output_tokens))
          return;
        const total = codexUsage(reported),
          last = p.info.last_token_usage;
        const signature = JSON.stringify(total);
        const key = session + "\0" + x.timestamp + "\0" + signature;
        if (codexResponseUsage) {
          // An offline WSL mirror may still hold this notification from the old parser.
          superseded.add(hash("codex\0" + key));
          return;
        }
        if (previous?.signature === signature) return;
        // Seeded/forked histories must not count their inherited cumulative total.
        let delta = last ? codexUsage(last) : total;
        if (
          previous &&
          total.input >= previous.total.input &&
          total.output >= previous.total.output
        ) {
          delta = Object.fromEntries(
            Object.keys(total).map((k) => [
              k,
              Math.max(0, total[k] - previous.total[k]),
            ]),
          );
          delta.cacheRead = Math.min(delta.input, delta.cacheRead);
          delta.cacheWrite = Math.min(
            delta.input - delta.cacheRead,
            delta.cacheWrite,
          );
          delta.reasoning = Math.min(delta.output, delta.reasoning);
        }
        previous = { signature, total };
        if (created && Date.parse(x.timestamp) < created) return;
        if (delta.input + delta.output === 0) return;
        // Only corroborated parent turns can identify legacy replay after re-stamping.
        const legacyTurn = codexTurn ? "\0" + codexTurn + "\0" + signature : "";
        put(key, x.timestamp, delta, legacyTurn ? {
          codexLegacyIdentity: hash("codex\0legacy\0" + session + legacyTurn),
          ...(codexParent ? { codexReplayOf: hash("codex\0legacy\0" + codexParent + legacyTurn) } : {}),
        } : {});
      } else if (client === "claude") {
        if (x.type !== "assistant" || !x.message?.usage || !x.message.id)
          return;
        const m = x.message,
          u = m.usage;
        if (!known(u.input_tokens) || !known(u.output_tokens)) return;
        const origin = x.harness || m.harness || x.client;
        const explicit = CLIENTS.includes(origin);
        model = m.model || x.model;
        provider = explicit ? (m.provider || x.provider) : "anthropic";
        session = x.sessionId || session;
        // Streaming revisions of the same message replace, not add, usage.
        put(
          m.id,
          x.timestamp,
          normalized(
            u.input_tokens,
            u.output_tokens,
            u.cache_read_input_tokens,
            u.cache_creation_input_tokens,
            0,
          ),
          explicit ? { client: origin, attributed: true } : {},
        );
      } else if (client === "pi") {
        if (x.type === "session") {
          session = x.id || session;
          created = Date.parse(x.timestamp) || 0;
        }
        const m = x.message;
        if (
          x.type !== "message" ||
          m?.role !== "assistant" ||
          !m.usage ||
          !x.id
        )
          return;
        if (created && Date.parse(x.timestamp) < created) return;
        model = m.model;
        provider = m.provider;
        const u = m.usage;
        if (!known(u.input) || !known(u.output)) return;
        put(
          x.id,
          x.timestamp || m.timestamp,
          normalized(u.input, u.output, u.cacheRead, u.cacheWrite, 0),
        );
      }
    },
  };
}
async function readJsonl(file, client, fileKey, context) {
  const reader =
    client === "kimi"
      ? extra.kimiParser(fileKey, context)
      : client === "antigravity"
        ? extra.antigravityParser(fileKey, context)
        : parser(client, fileKey);
  let pending = "",
    oversized = false,
    malformed = 0, lineNumber = 0;
  const wanted =
    client === "codex"
      ? /"(?:token_count|token_usage_record|turn_context|session_meta|task_started|turn_started)"/
      : client === "kimi"
        ? /"(?:usage.record|llm.request|forked|StatusUpdate)"/
        : client === "antigravity"
          ? /"PLANNER_RESPONSE"/
          : /"(?:assistant|session)"/;
  const input = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
  const stream = client === "codex" && codexArchive(file)
    ? compose(input, createZstdDecompress()) : input;
  for await (const chunk of stream.setEncoding("utf8")) {
    pending += chunk;
    let cut;
    while ((cut = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, cut);
      lineNumber++;
      pending = pending.slice(cut + 1);
      if (!oversized && wanted.test(line)) {
        try {
          reader.accept(JSON.parse(line), lineNumber);
        } catch {
          malformed++;
        }
      }
      oversized = false;
    }
    // Tool output can be arbitrarily large; no need to parse that content.
    if (pending.length > 8 * 1024 * 1024) {
      pending = "";
      oversized = true;
      malformed++;
    }
  }
  if (pending.trim() && !oversized && wanted.test(pending)) {
    try {
      reader.accept(JSON.parse(pending), lineNumber + 1);
    } catch {
      /* a live append may be incomplete */
    }
  }
  return {
    rows: [...reader.rows.values()],
    malformed,
    ...(reader.superseded?.size ? { superseded: [...reader.superseded] } : {}),
  };
}
function readOpenCode(file) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Only usage metadata, never message text or tool parts, crosses SQLite.
    const q = db.prepare(`SELECT m.id, m.session_id,
      COALESCE(json_extract(m.data,'$.time.created'),m.time_created) AS time_created,
      s.time_created AS session_created,
      json_extract(m.data,'$.modelID') AS model, json_extract(m.data,'$.providerID') AS provider,
      json_extract(m.data,'$.tokens') AS usage FROM message m JOIN session s ON s.id=m.session_id
      WHERE json_valid(m.data) AND json_extract(m.data,'$.role')='assistant'`);
    const rows = [];
    for (const x of q.iterate()) {
      if (!x.usage || x.time_created < x.session_created) continue;
      const u = JSON.parse(x.usage);
      if (!known(u.input) || !known(u.output)) continue;
      rows.push({
        key: hash("opencode\0" + x.id),
        client: "opencode",
        day: dayKey(x.time_created),
        hour: localHour(x.time_created),
        session: hash("opencode\0" + x.session_id),
        model: label(x.model),
        provider: label(x.provider),
        calls: 1,
        ...normalized(
          u.input,
          num(u.output) + num(u.reasoning),
          u.cache?.read,
          u.cache?.write,
          u.reasoning,
        ),
      });
    }
    return { rows, malformed: 0 };
  } finally {
    db.close();
  }
}
function readDsh(file) {
  if (fs.statSync(file).size > 32 * 1024 * 1024)
    throw Error("ledger-too-large");
  const data = JSON.parse(fs.readFileSync(file, "utf8")),
    rows = [];
  if (data.version == null || !data.days || typeof data.days !== "object")
    throw Error("ledger-format");
  for (const [day, d] of Object.entries(data.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const groups = Object.entries(d.byProviderModel || {});
    for (const [key, u] of groups.length ? groups : [["未标注", d]]) {
      const split = key.indexOf(":"),
        provider = split < 0 ? "未标注" : key.slice(0, split),
        model = split < 0 ? key : key.slice(split + 1);
      if (!known(u.input) || !known(u.output)) continue;
      rows.push({
        key: hash("dsh\0" + file + "\0" + day + "\0" + key),
        client: "dsh",
        day,
        hour: null,
        model: label(model),
        provider: label(provider),
        calls: num(u.calls),
        ...normalized(
          u.input,
          u.output,
          u.cacheRead,
          u.cacheWrite,
          u.reasoning,
        ),
        sessions: Array.isArray(d.sessions)
          ? d.sessions
              .filter((s) => !groups.length || s.byProviderModel?.[key])
              .map((s) => hash("dsh\0" + s.id))
          : [],
      });
    }
  }
  return { rows, malformed: 0 };
}
function filesUnder(dir, found, depth = 0, status) {
  if (depth > 12 || found.length >= 5000) {
    status.partial = true;
    return;
  }
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code !== "ENOENT") status.partial = true;
    return;
  }
  for (const e of list) {
    if (e.isSymbolicLink()) continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(f, found, depth + 1, status);
    else if (e.isFile() && (e.name.endsWith(".jsonl") || status.client === "codex" && codexArchive(e.name))) found.push(f);
    if (found.length >= 5000) {
      status.partial = true;
      break;
    }
  }
}
function rootsFor(client, options) {
  if (client === "kimi") return extra.rootsFor(client, options);
  if (client === "zcode" || client === "antigravity" || client === "freehand") return [];
  const dirs = nativeLocations(
    client,
    options.home,
    options.env,
    options.overrides?.[client],
    options.codexDir,
  );
  for (const p of options.profiles || [])
    if (p.harness === client)
      dirs.push(path.join(options.dataDir, "clients", client, p.id));
  // Retired account cards can leave valid isolated histories behind.
  const owned = path.join(options.dataDir, 'clients', client);
  try {
    for (const entry of fs.readdirSync(owned, { withFileTypes: true }))
      if (entry.isDirectory() && !entry.isSymbolicLink() && /^[a-f0-9]{24}$/.test(entry.name)) dirs.push(path.join(owned, entry.name));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return [...new Set(dirs)];
}
// An assistant transcript is a wire format, not proof of which client ran.
// Keep the original message key so archived copies replace the old ledger row.
function attributeTranscripts(records, cache, roots, unavailable) {
  const tasks = new Map();
  for (const root of roots) {
    if (!root.transcript || unavailable.has(locations.distroOf(root.dir))) continue;
    const entry = cache[hash('claude\0' + path.join(root.dir, 'transcript.jsonl'))];
    if (!entry?.rows?.length) continue;
    const role = path.basename(root.dir).replace(/[-_]?\d+$/, '');
    const parent = path.dirname(root.dir);
    const file = path.join(path.basename(parent) === 'missions' ? path.dirname(parent) : root.dir, 'task.json');
    if (!tasks.has(file)) {
      let task;
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.size <= 4 * 1024 * 1024) {
          safePath(file);
          task = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
      } catch { /* Standalone native transcripts need no project metadata. */ }
      tasks.set(file, task);
    }
    const task = tasks.get(file);
    const binding = task?.harnesses?.[path.basename(root.dir)] ?? task?.harnesses?.[role] ?? task;
    if (!CLIENTS.includes(binding?.harness)) continue;
    for (const original of entry.rows) {
      const row = records.get(original.key);
      if (!row || row.attributed || row.client !== 'claude') continue;
      const client = binding.harness;
      const model = row.model === '未标注' ? label(binding.model) : row.model;
      if (client === row.client && model === row.model) continue;
      records.set(row.key, { ...row, client, model, provider: label(binding.provider), attributed: true });
    }
  }
}

// Minute archives have no per-call IDs. Match full model IDs first, and only
// accept a short name when unique. Reconcile within a day to tolerate an
// assistant timestamp and its HTTP completion falling in adjacent hours.
function reconcileUsage(records, requests, from, to) {
  const groups = new Map(), aliases = new Map(), clients = new Set();
  const key = (r, model) => JSON.stringify([r.client, r.day, model]);
  const name = r => label(r.model).replace(/^ASS_[^:]+::/i, '');
  for (const row of requests) {
    if (row.day < from || row.day > to || !CLIENTS.includes(row.client)) continue;
    clients.add(row.client);
    records.delete(row.key);
    const model = name(row), id = key(row, model);
    if (!groups.has(id)) groups.set(id, { hours: new Map(), native: [] });
    const group = groups.get(id), alias = key(row, model.split('/').at(-1));
    aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== group ? null : group);
    const prev = group.hours.get(row.hour);
    if (!prev) group.hours.set(row.hour, { ...row });
    else for (const field of USAGE_FIELDS) prev[field] += row[field];
  }
  for (const row of records.values()) {
    if (!clients.has(row.client) || row.monitor) continue;
    if (row.client === 'pi' && !row.attributed && !/^ass-[a-f0-9]{16}-(chat|responses|messages)$/.test(row.provider)) continue;
    const model = name(row);
    const group = groups.get(key(row, model)) ?? aliases.get(key(row, model));
    if (group) group.native.push(row);
  }
  for (const { hours, native } of groups.values()) {
    const ordered = [...hours.values()].sort((a, b) => a.hour - b.hour);
    for (const field of USAGE_FIELDS) {
      let excess = 0;
      for (const row of native) {
        const bucket = hours.get(row.hour);
        const used = Math.min(bucket?.[field] || 0, row[field]);
        if (used) bucket[field] -= used;
        excess += row[field] - used;
      }
      for (const bucket of ordered) {
        const used = Math.min(bucket[field], excess);
        bucket[field] -= used;
        excess -= used;
      }
    }
    for (const row of ordered) {
      if (!row.calls && !row.input && !row.output) continue;
      const usage = normalized(row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning, true);
      records.set(row.key, { ...row, ...usage, provider: 'ASS', monitor: true });
    }
  }
  return clients;
}
async function scan(options, previousCache = {}, previousLocations = {}, onRecords, retained = {}) {
  const cache = {},
    records = new Map(),
    sources = [];
  const now = options.now || Date.now();
  const { from, to, timeZone } = usageWindow(now);
  const excludedAntigravity = extra.excludedAntigravityUsageSessions(options.dataDir);
  let codexRoots = [];
  try { codexRoots = rootsFor('codex', options); } catch { /* Per-client status below reports inaccessible roots. */ }
  const discovery = await locations.discover({ ...options, codexRoots }, previousLocations);
  const deferred = Object.entries(previousCache).filter(([, entry]) =>
    discovery.unavailable.has(entry.distro) || (discovery.paged && entry.client === 'claude'));
  let bytes = 0;
  const codexIdentities = new Set(), codexSuperseded = new Set(retained.superseded);
  const putRecord = (row, fileUpdatedAt) => {
    if (row.client === 'codex') codexIdentities.add(row.codexLegacyIdentity || row.key);
    if (row.day < from || row.day > to) return;
    // Claude Code writes zero-usage synthetic assistant placeholders on errors;
    // these are not model calls, including when read from an older cache.
    if (row.client === 'claude' && row.model === '<synthetic>' && row.input + row.output === 0) return;
    if (row.client === 'antigravity' && excludedAntigravity.has(row.session)) return;
    indexUsage(records, row, fileUpdatedAt);
  };
  const putEntry = (entry, fileUpdatedAt) => {
    for (const key of entry.superseded || []) codexSuperseded.add(key);
    for (const row of entry.rows || []) putRecord(row, fileUpdatedAt);
  };
  for (const client of CLIENTS) {
    const spec = FILE_SOURCES[client], cacheVersion = client === 'codex' ? CODEX_CACHE_VERSION : 3;

    for (const row of retained.byClient?.get(client) || []) putRecord(row, row.fileUpdatedAt);
    const source = {
      client,
      files: 0,
      records: 0,
      partial: discovery.partial && ['codex', 'claude', 'pi'].includes(client),
      status: "empty",
      format: spec?.format || '本机会话 JSONL',
    };
    const files = spec?.paths?.(options, source) || [];
    if (client === 'pi' && options.env?.PI_CODING_AGENT_SESSION_DIR)
      filesUnder(path.resolve(options.env.PI_CODING_AGENT_SESSION_DIR.replace(/^~(?=[/\\]|$)/, options.home)), files, 0, source);
    let roots;
    try { roots = [...new Set([...rootsFor(client, options), ...discovery.roots.filter(r => r.client === client && !r.sessionDir && !r.transcript).map(r => r.dir)])]; } catch { roots = []; source.partial = true; }
    // Archive files share the assistant wire decoder and legacy cache key.
    for (const root of discovery.roots.filter(r => r.transcript ? client === 'claude' : r.client === client)) {
      if (root.transcript) files.push(path.join(root.dir, 'transcript.jsonl'));
      else if (root.sessionDir) filesUnder(root.dir, files, 0, source);
    }
    for (const dir of roots) {
      try { safePath(dir); } catch { source.partial = true; continue; }
      if (spec?.name) files.push(path.join(dir, spec.name));
      else for (const name of SESSION_DIRS[client] || ['sessions']) filesUnder(path.join(dir, name), files, 0, source);
    }
    for (const file of new Set(files)) {
      if (client === "kimi" && path.basename(file) !== "wire.jsonl") continue;
      let stat;
      try {
        safePath(file);
        stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
      } catch (e) {
        if (e.code !== "ENOENT") source.partial = true;
        continue;
      }
      source.files++;
      const key = hash(client + "\0" + file),
        wal =
          spec?.wal &&
          (() => {
            try {
              return fs.statSync(file + "-wal");
            } catch {
              return null;
            }
          })();
      let context;
      try {
        if (client === "kimi") context = extra.kimiContext(file, roots);
        else if (client === "antigravity") {
          context = extra.antigravityContext(file);
          if (excludedAntigravity.has(extra.antigravityUsageSession(context.conversationId))) {
            source.files--;
            continue;
          }
        }
      }
      catch { source.partial = true; continue; }
      const signature = [
        cacheVersion,
        timeZone,
        stat.size,
        stat.mtimeMs,
        wal?.size,
        wal?.mtimeMs,
        ...(context ? [context.signature] : []),
      ].join(":");
      try {
        let entry = previousCache[key];
        if (entry?.signature !== signature) {
          bytes += stat.size;
          if (bytes > 3 * 1024 ** 3) {
            source.partial = true;
            continue;
          }
          entry = {
            signature,
            ...(spec?.read ? spec.read(file) : await readJsonl(file, client, key, context)),
          };
        }
        if (client === "zcode") entry = extra.retainZCodeHistory(entry, previousCache[key], now);
        const distro = locations.distroOf(file);
        if (entry.client !== client || entry.distro !== distro) entry = { ...entry, client, distro };
        cache[key] = entry;
        if (entry.malformed) source.partial = true;
        putEntry(entry, stat.mtimeMs);
      } catch {
        source.partial = true;
        const previous = previousCache[key];
        if ([2, 3, cacheVersion].some(version => previous?.signature?.startsWith(`${version}:${timeZone}:`))) {
          // A locked or damaged live file must not erase already observed
          // metadata. Keep its old signature so the next scan retries it.
          cache[key] = previous;
          putEntry(previous, Number(previous.signature.split(':').at(3)) || 0);
        }
      }
    }
    // Deferred project profiles and sleeping WSL roots retain their last observed metadata. Reuse the
    // same record keys so a Windows copy still cannot add a second charge.
    for (const [key, entry] of deferred)
      if (entry.client === client && !(key in cache) &&
          [3, cacheVersion].some(version => entry.signature?.startsWith(`${version}:${timeZone}:`))) {
        if (discovery.unavailable.has(entry.distro)) source.partial = true;
        cache[key] = entry;
        putEntry(entry, Number(entry.signature.split(':').at(3)) || 0);
      }
    if (client === 'codex') {
      for (const [key, row] of records) {
        if (row.client === 'codex' && (codexSuperseded.has(key) || codexIdentities.has(row.codexReplayOf))) records.delete(key);
      }
    }
    sources.push(source);
  }
  attributeTranscripts(records, cache, discovery.saved.roots || discovery.roots, discovery.unavailable);
  const monitored = reconcileUsage(records, options.requestUsage || [], from, to);
  const counts = new Map();
  for (const row of records.values()) counts.set(row.client, (counts.get(row.client) || 0) + 1);
  for (const source of sources) {
    source.records = counts.get(source.client) || 0;
    if (monitored.has(source.client)) {
      if (source.client !== 'freehand') source.format += ' + ASS 请求监控';
      source.files++;
    }
    source.status = source.partial ? 'partial' : source.records ? 'ready' : 'empty';
  }
  const rows = aggregateUsage(records);
  onRecords?.(records, codexSuperseded);
  return {
    cache,
    locations: discovery.saved,
    snapshot: {
      reconciled: true,
      rows,
      sources,
      from,
      to,
      updatedAt: new Date(now).toISOString(),
      timeZone,
    },
  };
}

function aggregateUsage(records, daily = false) {
  const buckets = new Map();
  for (const r of records.values()) {
    const hour = daily ? null : r.hour;
    const key = JSON.stringify([r.day, hour, r.client, r.provider, r.model]);
    const b = buckets.get(key) || {
      day: r.day,
      hour,
      client: r.client,
      model: r.model,
      provider: r.provider,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      calls: 0,
      sessions: new Set(),
    };
    for (const k of USAGE_FIELDS) b[k] += r[k];
    if (r.sessions) for (const s of r.sessions) b.sessions.add(s);
    else if (r.session) b.sessions.add(r.session);
    buckets.set(key, b);
  }
  // Session digests are used only for distinct counts across model/day groups.
  return [...buckets.values()].map(b => ({ ...b, sessions: [...b.sessions] }));
}

function purgeAntigravityUsageCache(value, excluded) {
  if (!value || !excluded.size) return value;
  const { snapshot } = value;
  const cache = { ...value.cache };
  let removedFiles = 0, changed = false;
  for (const [key, entry] of Object.entries(cache)) {
    if (entry.client !== 'antigravity') continue;
    const rows = entry.rows.filter(row => !excluded.has(row.session));
    if (rows.length === entry.rows.length) continue;
    changed = true;
    if (rows.length) cache[key] = { ...entry, rows };
    else { delete cache[key]; removedFiles++; }
  }
  if (!changed && !snapshot.rows.some(row => row.client === 'antigravity' && row.sessions?.some(id => excluded.has(id)))) return value;

  // Recount the retained sessions so a real call sharing the same hourly
  // model bucket as an excluded session stays in the totals.
  const records = new Map();
  for (const entry of Object.values(cache)) if (entry.client === 'antigravity') {
    const updatedAt = Number(entry.signature.split(':').at(3)) || 0;
    for (const row of entry.rows) if (row.day >= snapshot.from && row.day <= snapshot.to) indexUsage(records, row, updatedAt);
  }
  return { ...value, cache, snapshot: { ...snapshot,
    rows: [...snapshot.rows.filter(row => row.client !== 'antigravity'), ...aggregateUsage(records)],
    sources: snapshot.sources.map(source => source.client !== 'antigravity' ? source : { ...source,
      files: Math.max(0, source.files - removedFiles), records: records.size,
      status: source.partial ? 'partial' : records.size ? 'ready' : 'empty',
    }),
  } };
}
module.exports = {
  CLIENTS,
  dayKey,
  normalized,
  parser,
  readJsonl,
  readOpenCode,
  readDsh,
  aggregateUsage,
  attributeTranscripts,
  reconcileUsage,
  purgeAntigravityUsageCache,
  scan,
};
