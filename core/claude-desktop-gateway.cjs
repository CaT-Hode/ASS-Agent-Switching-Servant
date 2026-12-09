const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, execFileSync } = require("node:child_process");
const { isDeepStrictEqual: equal, promisify } = require("node:util");
const { atomic, read, document, edit } = require("./native-fields.cjs");
const { claudeModels } = require("./claude-models.cjs");
const { clientBaseUrl } = require("./loopback.cjs");

const POLICY = "HKCU\\SOFTWARE\\Policies\\Claude";
const MACHINE_POLICY = "HKLM\\SOFTWARE\\Policies\\Claude";
const names = ["inferenceProvider", "inferenceCredentialKind", "inferenceGatewayBaseUrl", "inferenceGatewayApiKey"];
const modelNames = [...names, "inferenceModels", "modelDiscoveryEnabled"];
const modelFields = ["name", "labelOverride", "supports1m", "prefer1m", "maxEffort"];
const egressKey = "coworkEgressAllowedHosts";
// Personal desktop deployments need normal tool networking. This is separate
// from ASS's loopback-only, authenticated inference listener.
const defaultEgress = ["*"];
const uuid = /^[a-f0-9-]{36}$/;
const sealedPrefix = "__sealed__:v1:";
const gatewayKey = "inferenceGatewayApiKey";
const hash = values => crypto.createHash("sha256").update(JSON.stringify(values)).digest("hex");
const present = value => ({ exists: true, value });
const field = (data, name) => Object.hasOwn(data, name) ? present(data[name]) : { exists: false };
const json = text => document(text, "json").data;
const policyConflict = "Claude 桌面版已有系统管理策略，请先调整该策略后使用本地接入";
const selectionConflict = "Claude 桌面版已选中其他第三方配置，请在桌面版中切换，或恢复上次已应用的 ASS 配置";
const hybridConflict = "Claude 桌面版正在使用混合配置，请先在桌面版中退出混合模式";
function orderedModels(models) {
  if (!Array.isArray(models)) return models;
  return models.map(model => {
    if (!model || typeof model !== "object" || Array.isArray(model)) return model;
    // Match the order used by existing v2 ownership records. Keep any added
    // fields in the digest so edits that affect inference still need review.
    const keys = [...modelFields, ...Object.keys(model).filter(key => !modelFields.includes(key)).sort()];
    return Object.fromEntries(keys.filter(key => Object.hasOwn(model, key)).map(key => [key, model[key]]));
  });
}
const localHash = data => {
  const keys = Object.keys(data);
  const managed = [names, modelNames, [...names, egressKey], [...modelNames, egressKey],
    [...modelNames, "defaultModelEffort", egressKey]]
    .find(candidate => keys.length === candidate.length && candidate.every(name => Object.hasOwn(data, name)));
  return managed ? hash(Object.fromEntries(managed.map(name =>
    [name, name === "inferenceModels" ? orderedModels(data[name]) : data[name]],
  ))) : "";
};

function unprotectGatewayKey(ciphertext) {
  if (process.platform !== "win32" || ciphertext.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) return null;
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // Claude seals this field with raw CurrentUser DPAPI, not Electron's
  // safeStorage framing. Keep the blob and token on private process pipes.
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $ciphertext = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $clear = [Security.Cryptography.ProtectedData]::Unprotect($ciphertext, $null, 'CurrentUser')
    $text = [Text.Encoding]::UTF8.GetString($clear)
    $prefix = 'anthropic.claude.crossProfileSecret.v1:'
    if (!$text.StartsWith($prefix, [StringComparison]::Ordinal)) { exit 1 }
    $entry = (ConvertFrom-Json -InputObject ($text.Substring($prefix.Length))).configLibrary
    if ($entry.key -cne 'inferenceGatewayApiKey' -or $entry.value -isnot [string] -or $entry.value -cnotmatch '^[a-f0-9]{64}$') { exit 1 }
    [Console]::Write($entry.value)
  `;
  try {
    return execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
      input: ciphertext, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true, maxBuffer: 1024, timeout: 4000,
    });
  } catch { return null; }
}

function validateEgress(hosts) {
  if (!Array.isArray(hosts) || hosts.length > 500 || hosts.some(host => {
    if (typeof host !== "string" || host.length > 260) return true;
    if (host === "*") return false;
    const match = /^(\*\.)?([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?)(?::([0-9]{1,5}))?$/.exec(host);
    return !match || match[2].split(".").some(label => !label || label.length > 63 || /^-|-$/.test(label)) ||
      (match[3] && (+match[3] < 1 || +match[3] > 65535));
  })) throw Error("Claude 工具联网域名无效，请使用主机名、*.域名或 *，不要填写 URL");
  return [...new Set(hosts)];
}

const regOptions = { encoding: "utf8", windowsHide: true, maxBuffer: 32768 };
const regAsync = promisify(execFile);
function reg(args) {
  return execFileSync("reg.exe", args, { ...regOptions, stdio: ["ignore", "pipe", "pipe"] });
}
function parsePolicy(output) {
  const values = {};
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+(REG_\w+)\s+(.*)$/.exec(line);
    if (match) values[match[1]] = { type: match[2], value: match[3].trim() };
  }
  return values;
}
function policyError(error) {
  if ((error.status ?? error.code) === 1) return {};
  throw Error("无法读取 Claude 桌面版系统配置", { cause: error });
}
function readPolicy(key) {
  try { return parsePolicy(reg(["query", key])); }
  catch (error) { return policyError(error); }
}
async function readPolicyAsync(key) {
  try { return parsePolicy((await regAsync("reg.exe", ["query", key], regOptions)).stdout); }
  catch (error) { return policyError(error); }
}
function desired(token, port, providers, egressHosts = defaultEgress) {
  if (!/^[a-f0-9]{64}$/.test(token || "") || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Claude 桌面版接入凭据尚未就绪");
  const profile = {
    inferenceProvider: "gateway",
    inferenceCredentialKind: "static",
    inferenceGatewayBaseUrl: clientBaseUrl("claude", port) + "/models",
    inferenceGatewayApiKey: token,
  };
  if (providers) {
    const models = claudeModels(providers);
    if (!models.length) throw Error("Claude 桌面版没有可接入的模型");
    profile.inferenceModels = models.map(({ discoveryId, label, maxEffort, supports1m, prefer1m }) => ({ name: discoveryId, labelOverride: label,
      ...(supports1m ? { supports1m, prefer1m } : {}),
      ...(maxEffort ? { maxEffort } : {}) }));
    profile.modelDiscoveryEnabled = false;
    if (models[0].claudeIdentity && models[0].defaultEffort)
      profile.defaultModelEffort = models[0].defaultEffort;
  }
  profile[egressKey] = validateEgress(egressHosts);
  return profile;
}
function restorePolicy(policy, previous) {
  for (const name of names) {
    const value = previous[name];
    if (value) reg(["add", policy, "/v", name, "/t", value.type, "/d", value.value, "/f"]);
    else if (readPolicy(policy)[name]) reg(["delete", policy, "/v", name, "/f"]);
  }
}
function defaultDirectory() {
  const directory = process.env.CLAUDE_USER_DATA_DIR || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Claude-3p"));
  if (!directory || !path.isAbsolute(directory)) throw Error("无法确定 Claude 桌面版用户配置目录");
  return directory;
}

class ClaudeDesktopGateway {
  constructor(dataDir, { directory = defaultDirectory(), policy = POLICY, machinePolicy = MACHINE_POLICY,
    policyReader = readPolicy, writer = atomic, onPolicyChange = () => {} } = {}) {
    this.file = path.join(dataDir, "claude-desktop-gateway.json");
    this.directory = path.resolve(directory);
    this.metaFile = path.join(this.directory, "configLibrary", "_meta.json");
    this.settingsFile = path.join(this.directory, "claude_desktop_config.json");
    Object.assign(this, { policy, machinePolicy, policyReader, writer, onPolicyChange, cache: null });
  }
  owner() {
    const text = read(this.file);
    if (text === null) return null;
    try {
      const value = JSON.parse(text);
      if (!/^[a-f0-9]{64}$/.test(value.hash)) throw Error();
      if (value.version === 1) return value;
      if (value.version !== 2 || !uuid.test(value.id) || value.directory !== this.directory ||
          !value.before || ["metaExisted", "settingsExisted"].some(k => typeof value.before[k] !== "boolean") ||
          ["appliedId", "mode"].some(k => typeof value.before[k]?.exists !== "boolean" ||
            (value.before[k].exists && !Object.hasOwn(value.before[k], "value")))) throw Error();
      return value;
    } catch { throw Error("Claude 桌面版恢复记录无法识别或配置目录已变化，请检查 ASS 数据目录"); }
  }
  policies() {
    if (this.cache && !this.cache.error && Date.now() - this.cache.at < 3000) return this.cache;
    this.cache = { at: Date.now(), user: this.policyReader(this.policy), machine: this.policyReader(this.machinePolicy) };
    return this.cache;
  }
  statusPolicies() {
    const previous = this.cache;
    if (!previous || this.policyReader !== readPolicy) return this.policies();
    // Refresh UI state off the snapshot path. Write preflight still invalidates
    // the cache and checks both registry keys synchronously.
    if (!this.policyRefresh && Date.now() - previous.at >= 3000) {
      this.policyRefresh = Promise.all([readPolicyAsync(this.policy), readPolicyAsync(this.machinePolicy)])
        .then(([user, machine]) => ({ user, machine }), error => ({ user: previous.user, machine: previous.machine, error }))
        .then(next => {
          if (this.cache !== previous) return;
          this.cache = { ...next, at: Date.now() };
          if (next.error?.message !== previous.error?.message || !equal(next.user, previous.user) || !equal(next.machine, previous.machine))
            this.onPolicyChange();
        }).finally(() => { this.policyRefresh = null; });
    }
    if (previous.error) throw previous.error;
    return previous;
  }
  invalidate() { this.cache = null; }
  profileFile(id) {
    if (!uuid.test(id)) throw Error("Claude 桌面版配置 ID 无效");
    return path.join(this.directory, "configLibrary", id + ".json");
  }
  local() {
    const metaText = read(this.metaFile), settingsText = read(this.settingsFile);
    const meta = json(metaText), settings = json(settingsText);
    if (meta.entries !== undefined && (!Array.isArray(meta.entries) || meta.entries.some(e => !e || typeof e.id !== "string")))
      throw Error("Claude 桌面版配置索引无法识别，未覆盖");
    return { metaText, settingsText, meta, settings };
  }
  selectedProfile(meta, owner) {
    const id = meta.appliedId;
    if (!id || id === owner?.id || typeof id !== "string" || !uuid.test(id) ||
        !meta.entries?.some(entry => entry.id === id)) return id || null;
    const text = read(this.profileFile(id));
    // Claude creates and selects an empty Default profile on first use.
    // Keep that profile and remember its selection for detach.
    if (text !== null) {
      try { if (!Object.keys(json(text)).length) return null; } catch { /* Treat unreadable profiles as external. */ }
    }
    return id;
  }
  profileCredential(profile) {
    const stored = profile[gatewayKey];
    if (typeof stored !== "string" || !stored.trimStart().startsWith(sealedPrefix) ||
        profile.inferenceProvider !== "gateway" || profile.inferenceCredentialKind !== "static" ||
        !/^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/clients\/claude\/models$/.test(profile.inferenceGatewayBaseUrl)) return stored;
    if (this.sealedCredential?.stored !== stored) {
      this.sealedCredential = { stored, clear: unprotectGatewayKey(stored.trimStart().slice(sealedPrefix.length)) };
    }
    return this.sealedCredential.clear ?? stored;
  }
  profileHash(profile) {
    const clear = this.profileCredential(profile);
    return localHash(clear === profile[gatewayKey] ? profile : { ...profile, [gatewayKey]: clear });
  }
  ownedProfile(owner) {
    const text = owner ? read(this.profileFile(owner.id)) : null;
    if (text === null) return { text, data: null, digest: null };
    try {
      const data = json(text);
      return { text, data, digest: this.profileHash(data) };
    } catch { return { text, data: null, digest: null }; }
  }
  loopbackMigration(port) {
    const before = read(this.file), owner = this.owner();
    if (owner?.version !== 2) return [];
    const profile = this.ownedProfile(owner), nextUrl = clientBaseUrl("claude", port) + "/models";
    if (profile.digest !== owner.hash ||
        profile.data?.inferenceGatewayBaseUrl !== nextUrl.replace("localhost:", "127.0.0.1:")) return [];
    // Change only the endpoint in the owned profile, even if a different
    // profile is selected. Keep managed policies and the encrypted key intact.
    const next = { ...profile.data, inferenceGatewayBaseUrl: nextUrl };
    return [
      { file: this.profileFile(owner.id), before: profile.text, after: JSON.stringify(next, null, 2) + "\n" },
      { file: this.file, before, after: JSON.stringify({ ...owner, hash: this.profileHash(next) }, null, 2) + "\n" },
    ];
  }
  status(token, port, providers) {
    const { user, machine } = this.statusPolicies(), owner = this.owner();
    const managed = Object.keys(user).length > 0 || Object.keys(machine).length > 0;
    if (owner?.version === 1) {
      const configured = names.every(name => user[name]?.type === "REG_SZ");
      const owned = configured && owner.hash === hash(Object.fromEntries(names.map(name => [name, user[name].value])));
      const expected = token ? Object.fromEntries(names.map(name => [name, desired(token, port)[name]])) : null;
      return { configured, owned, current: !!(owned && !Object.keys(machine).length && expected && owner.hash === hash(expected)), conflict: !!Object.keys(machine).length || !owned };
    }
    const { meta, settings } = this.local();
    const profile = this.ownedProfile(owner);
    const owned = !!owner && profile.digest === owner.hash;
    const selected = !!owner && meta.appliedId === owner.id && !meta.hybridPointer;
    let error = "";
    if (managed) error = policyConflict;
    else if (meta.hybridPointer) error = hybridConflict;
    else if (!selected && this.selectedProfile(meta, owner)) error = selectionConflict;
    return {
      configured: owned, owned,
      current: !!(owned && selected && settings.deploymentMode === "3p" && !error && token && owner.hash === localHash(desired(token, port, providers, profile.data[egressKey] ?? defaultEgress))),
      conflict: !!error,
      rebuild: !!owner && profile.text !== null && !owned && !error,
      ...(error ? { error } : {}),
    };
  }
  // Each file replacement is atomic; a failed batch restores the exact prior
  // bytes, checking for intervening edits before any rollback.
  commit(changes, nextOwner, message) {
    const records = [...changes, { file: this.file, before: read(this.file), after: nextOwner ? JSON.stringify(nextOwner, null, 2) + "\n" : null }];
    const completed = [];
    try {
      for (const change of records) {
        if (change.before === change.after) continue;
        if (read(change.file) !== change.before) throw Object.assign(Error(), { code: "CONFIG_CHANGED" });
        if (change.after === null) fs.unlinkSync(change.file);
        else this.writer(change.file, change.after);
        completed.push(change);
      }
    } catch (error) {
      let restored = true;
      for (const change of completed.reverse()) {
        try {
          if (read(change.file) !== change.after) throw Error();
          if (change.before === null) fs.unlinkSync(change.file);
          else atomic(change.file, change.before);
        } catch { restored = false; }
      }
      const code = /^[A-Z_0-9]+$/.test(error.code || "") ? `（${error.code}）` : "";
      throw Error(message + code + (restored ? "；原设置已恢复" : "；部分设置未恢复，请保留 ASS 数据目录"), { cause: error });
    } finally { this.invalidate(); }
  }
  enable(token, port, providers, egressHosts) {
    const plan = this.prepareEnable(token, port, providers, egressHosts);
    this.commit(plan.changes, plan.owner, "Claude 桌面版本地配置写入失败");
    return { ok: true, message: "Claude 桌面版已配置。重新打开 Claude 后可通过 ASS 使用注入模型。" };
  }
  prepareEnable(token, port, providers, egressHosts, { reselect = false } = {}) {
    const owner = this.owner();
    if (owner?.version === 1) throw Error("请先移除旧版 Claude 桌面策略，再启用一体化无账号接入");
    this.invalidate();
    const { user, machine } = this.policies();
    if (Object.keys(user).length || Object.keys(machine).length)
      throw Error(policyConflict);
    const local = this.local();
    const selected = this.selectedProfile(local.meta, owner);
    const otherSelected = !!selected && selected !== owner?.id;
    if (local.meta.hybridPointer) throw Error(hybridConflict);
    if (otherSelected && (!reselect || !local.meta.entries?.some(entry => entry.id === selected)))
      throw Error(selectionConflict);

    const previous = this.ownedProfile(owner);
    // A changed profile is no longer safe to edit or delete. Keep its entry
    // and make a new profile from ASS's trusted route instead.
    const rebuild = previous.text !== null && previous.digest !== owner.hash;
    const id = !owner || rebuild ? crypto.randomUUID() : owner.id;
    const file = this.profileFile(id);
    const profileText = id === owner?.id ? previous.text : null;
    const profile = previous.data;
    let savedEgress = profile?.[egressKey];
    if (rebuild) {
      // A repaired profile must not turn a lost or invalid policy into '*'.
      try { savedEgress = validateEgress(savedEgress ?? []); } catch { savedEgress = []; }
    }
    const expected = desired(token, port, providers, egressHosts ?? savedEgress ?? defaultEgress);
    const expectedHash = localHash(expected);
    const nextProfile = !rebuild && profile && this.profileCredential(profile) === token
      ? { ...expected, [gatewayKey]: profile[gatewayKey] } : expected;
    const originalSelection = !otherSelected && owner?.before;
    const next = { version: 2, id, directory: this.directory, hash: expectedHash, before: originalSelection || {
      appliedId: field(local.meta, "appliedId"), mode: field(local.settings, "deploymentMode"),
      metaExisted: local.metaText !== null, settingsExisted: local.settingsText !== null,
    } };
    const entries = local.meta.entries || [];
    let metaText = edit(local.metaText, "json", ["entries"], present(entries.some(e => e.id === id) ? entries : [...entries, { id, name: "ASS" }]));
    metaText = edit(metaText, "json", ["appliedId"], present(id));
    return { changes: [
      { file, before: profileText, after: !rebuild && previous.digest === expectedHash ? profileText : JSON.stringify(nextProfile, null, 2) + "\n" },
      { file: this.settingsFile, before: local.settingsText, after: edit(local.settingsText, "json", ["deploymentMode"], present("3p")) },
      { file: this.metaFile, before: local.metaText, after: metaText },
    ], owner: next };
  }
  preflightDisable() {
    const owner = this.owner();
    if (!owner) return null;
    if (owner.version === 1) {
      const current = readPolicy(this.policy);
      if (owner.hash !== hash(Object.fromEntries(names.map(name => [name, current[name]?.value]))))
        throw Error("Claude 桌面版旧策略已变化，ASS 未删除其他程序的设置");
    } else this.local();
    return owner;
  }
  disable() {
    const owner = this.preflightDisable();
    if (!owner) return { ok: true, message: "Claude 桌面版没有 ASS 管理的接入" };
    if (owner.version === 1) return this.disableLegacy(owner);
    const plan = this.prepareDisable();
    this.commit(plan.changes, null, "Claude 桌面版本地接入关闭失败");
    return { ok: true, message: "已关闭 ASS 对 Claude 桌面版的接入，重新打开 Claude 后生效。" };
  }
  prepareDisable() {
    const owner = this.preflightDisable();
    if (!owner) return { changes: [], owner: null };
    if (owner.version === 1) throw Error("请先移除旧版 Claude 桌面策略，再切换一体化无账号接入");
    const local = this.local(), file = this.profileFile(owner.id), profile = this.ownedProfile(owner);
    const deleteProfile = !local.meta.hybridPointer && (profile.text === null || profile.digest === owner.hash);
    const selected = local.meta.appliedId === owner.id && !local.meta.hybridPointer;
    let metaText = local.metaText, settingsText = local.settingsText;
    if (selected) {
      metaText = edit(metaText, "json", ["appliedId"], owner.before.appliedId);
      if (local.settings.deploymentMode === "3p") settingsText = edit(settingsText, "json", ["deploymentMode"], owner.before.mode);
    }
    if (deleteProfile && local.meta.entries?.some(e => e.id === owner.id)) {
      const entries = local.meta.entries.filter(e => e.id !== owner.id);
      metaText = edit(metaText, "json", ["entries"], !entries.length && !owner.before.metaExisted ? { exists: false } : present(entries));
    }
    if (!owner.before.metaExisted && !Object.keys(json(metaText)).length) metaText = null;
    if (!owner.before.settingsExisted && !Object.keys(json(settingsText)).length) settingsText = null;
    return { changes: [
      { file: this.metaFile, before: local.metaText, after: metaText },
      { file: this.settingsFile, before: local.settingsText, after: settingsText },
      ...(deleteProfile ? [{ file, before: profile.text, after: null }] : []),
    ], owner: null };
  }
  // Included in ProxyConfig's encrypted write-ahead transaction so CLI and
  // Desktop either commit together or are both restored after failure/crash.
  plan(token, port, providers, egressHosts, options) {
    const result = token ? this.prepareEnable(token, port, providers, egressHosts, options) : this.prepareDisable();
    return [...result.changes, { file: this.file, before: read(this.file),
      after: result.owner ? JSON.stringify(result.owner, null, 2) + "\n" : null }]
      .filter(change => change.before !== change.after);
  }
  allowsFile(file) {
    return [this.file, this.metaFile, this.settingsFile].includes(file) || this.isProfileFile(file);
  }
  isProfileFile(file) {
    return path.dirname(file) === path.dirname(this.metaFile) && uuid.test(path.basename(file, ".json")) && path.extname(file) === ".json";
  }
  matchesSealedProfile(file, current, recorded) {
    if (recorded === null || !current?.includes(sealedPrefix) || !this.isProfileFile(file)) return false;
    try {
      const profile = json(current);
      const clear = this.profileCredential(profile);
      if (clear === profile[gatewayKey]) return false;
      const currentHash = localHash({ ...profile, [gatewayKey]: clear });
      return !!currentHash && currentHash === this.profileHash(json(recorded));
    } catch { return false; }
  }
  fingerprint() {
    const owner = this.owner();
    const { meta, settings } = this.local();
    const owned = owner?.version === 2;
    const profile = this.ownedProfile(owned ? owner : null);
    return [owner, this.selectedProfile(meta, owner), meta.hybridPointer ?? null,
      owned ? field(settings, "deploymentMode") : null,
      profile.text === null ? null : profile.digest || hash(profile.data ?? profile.text)];
  }
  // Retired registry configurations are withdrawal-only; new setups use local files.
  disableLegacy(owner) {
    const current = readPolicy(this.policy);
    if (owner.hash !== hash(Object.fromEntries(names.map(name => [name, current[name]?.value]))))
      throw Error("Claude 桌面版旧策略已变化，ASS 未删除其他程序的设置");
    try {
      for (const name of names) reg(["delete", this.policy, "/v", name, "/f"]);
      fs.unlinkSync(this.file);
    } catch (error) {
      try { restorePolicy(this.policy, current); } catch {}
      throw Error("Claude 桌面版旧策略关闭失败，请检查该策略的写入权限", { cause: error });
    } finally { this.invalidate(); }
    return { ok: true, message: "已撤销旧版 ASS 策略；下次开启将使用本地配置。" };
  }
}
module.exports = { ClaudeDesktopGateway, desired, readPolicy };
