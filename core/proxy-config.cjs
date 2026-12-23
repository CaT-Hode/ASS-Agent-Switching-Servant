const fs = require("node:fs");
const path = require("node:path");
const { atomic } = require("./config.cjs");
const { hash, hashFile } = require("./injection-files.cjs");
const { injectedMetadata, makeCatalog, codexModelId, compatibleCatalogModel, normalizeEffort } = require("./models.cjs");
const { modelRef } = require("./client-policy.cjs");
const { safePath } = require("./native-fields.cjs");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual: equal } = require("node:util");
const claudeNative = require("./claude-native.cjs");
const { OUTPUT_DEFAULTS_VERSION, upgradeModelOutput } = require('./output-tokens.cjs');
const { officialDefaultModels } = require('./codex-default-models.cjs');
const { CodexRecovery } = require('./codex-recovery.cjs');
const { codexImageMetadata } = require('./deepseek-compat.cjs');
const codexLocalAuth = require('./codex-local-auth.cjs');
const routeOnly = (plan) => { if (!plan) return null; const { nativeClaude, localAuth, attachment, predictionCompatibility, ...route } = plan; return route; };
const IDS = ["codex", "claude"];
const read = (file) => fs.existsSync(file) ? fs.readFileSync(file) : null;
function validateCodexPlan(plan) {
  if (!plan) return;
  const names = new Set(plan.providers.flatMap(p => p.models.map(m => codexModelId(p.id, m.model))));
  // Official model ids are native metadata that Codex can rename or retire at
  // any time (for example gpt-6.1-sol -> gpt-5.6-sol). A record written before
  // such a rotation must stay loadable; the next explicit sync selects an
  // available default. Injected ASS_...:: ids are still identity checks: a
  // namespace that is not in the applied providers means the record drifted.
  const defaultModel = plan.defaultModel;
  const invalidDefault = defaultModel !== undefined && defaultModel !== null &&
    (typeof defaultModel !== "object" || Array.isArray(defaultModel) ||
      typeof defaultModel.model !== "string" || !defaultModel.model ||
      (defaultModel.model.includes("::") && !names.has(defaultModel.model)));
  if (!Array.isArray(plan.catalog?.models) || plan.catalog.models.some(m =>
      typeof m.slug !== "string" || (m.slug.includes("::") && !names.has(m.slug))) ||
      invalidDefault)
    throw Error("Codex 已应用模型记录包含旧版或不明标识，未覆盖");
}

// A draft edit never changes the running route. Persist applied routing secrets
// with the same OS encryption as provider settings, not in a second plaintext DB.
class ProxyConfig {
  constructor(dataDir, crypto, manager, store, config, desktop, { hasCodexLogin = () => false } = {}) {
    Object.assign(this, { crypto, manager, store, config, desktop, hasCodexLogin });
    this.file = path.join(dataDir, "proxy-applied.json");
    this.clients = {};
    this.modeTokens = {};
    this.pending = null;
    this.error = "";
    this.outputTokenDefaultsVersion = OUTPUT_DEFAULTS_VERSION;
    this.codexRecovery = new CodexRecovery(dataDir, crypto, config);
    try {
      const saved = read(this.file);
      if (saved) {
        if (saved.length > 8 * 1024 * 1024) throw Error();
        const record = JSON.parse(saved);
        if (record.version !== 1 || typeof record.encrypted !== "string") throw Error();
        const payload = JSON.parse(crypto.decryptString(Buffer.from(record.encrypted, "base64")));
        this.outputTokenDefaultsVersion = payload.outputTokenDefaultsVersion || 0;
        const clients = payload.clients;
        if (!clients || typeof clients !== "object" || Array.isArray(clients) ||
            Object.entries(clients).some(([id, plan]) => !IDS.includes(id) || !Array.isArray(plan.providers) ||
              (plan.accountless !== undefined && typeof plan.accountless !== "boolean") ||
              (plan.gatewayAuth !== undefined && (id !== 'codex' || plan.gatewayAuth !== true ||
                !/^[a-f0-9]{64}$/.test(plan.localToken || ''))) ||
              (plan.predictionCompatibility !== undefined && (id !== 'codex' || plan.predictionCompatibility !== true ||
                !(plan.gatewayAuth || plan.accountless))) ||
              (plan.accountless && (!/^[a-f0-9]{64}$/.test(plan.localToken || "") || !plan.providers.some((p) => p.models?.length))))) throw Error();
        validateCodexPlan(clients.codex);
        codexLocalAuth.validate(clients.codex?.localAuth, clients.codex?.localToken);
        this.clients = clients;
        claudeNative.validate(clients.claude?.nativeClaude);
        if (payload.pending) {
          const allowed = [config.file, config.record, config.catalog, config.auth, ...Object.values(claudeNative.targets(manager)),
            ...Object.values(clients.claude?.nativeClaude?.targets || {})];
          if (!Array.isArray(payload.pending.files) || payload.pending.files.some((f) =>
            (!allowed.includes(f.file) && !desktop?.allowsFile(f.file)) || (f.before !== null && typeof f.before !== "string") ||
            (f.after !== null && typeof f.after !== "string"))) throw Error();
          this.pending = payload.pending;
        }
      }
      this.persistedHash = hash(saved || "");
    } catch {
      this.error = "已应用路由配置无法读取；没有覆盖，请检查数据目录";
    }
    if (!this.error && !this.pending && this.outputTokenDefaultsVersion !== OUTPUT_DEFAULTS_VERSION) {
      try {
        this.persist(Object.fromEntries(Object.entries(this.clients).map(([id, plan]) => [id, { ...plan,
          providers: plan.providers.map(p => ({ ...p, models: p.models.map(upgradeModelOutput) })) }])));
      } catch (error) { this.error = '默认输出上限迁移未完成：' + error.message; }
    }
    config.recoverAttachment = () => {
      if (!this.error && !this.pending && this.persistedHash === hash(read(this.file) || '')) {
        validateCodexPlan(this.clients.codex);
        if (this.clients.codex?.attachment) return this.clients.codex.attachment;
      }
      const plan = this.clients.codex;
      for (const record of this.codexRecovery.candidates()) {
        const provider = this.config.validateRecord(record)[1].model_providers.ASS;
        if (plan && (plan.accountless
          ? provider.experimental_bearer_token !== plan.localToken
          : provider.requires_openai_auth !== true)) continue;
        return record;
      }
    };
    try { this.autoRecoverCodex(); }
    catch (error) { this.recoveryError = error.message; }
    try { this.migrateClaudeLoopback(); }
    catch (error) { this.claudeRecoveryError = error.message; }
  }
  autoRecoverCodex() {
    if (this.error || this.pending || !this.clients.codex || typeof this.config.ownedCurrent !== 'function') return false;
    this.checkFiles('codex');
    const current = read(this.config.file)?.toString();
    if (!current) return false;
    const { record, text, recovered } = this.config.readAttachment({ recoverCorrupt: true });
    if (!recovered && this.clients.codex.attachment && !equal(this.clients.codex.attachment, record)) return false;
    // Prove every transport field independently of comments. Native TOML
    // writers can remove/reorder markers without changing any owned value.
    const { owned } = this.config.ownedCurrent(record, current, false);
    if (owned[0].openai_base_url === this.config.legacyBaseUrl) {
      this.repair('codex');
      return true;
    }
    try { this.config.ownedCurrent(record, current); }
    catch {
      this.repair('codex');
      if (!equal(this.clients.codex.attachment, record))
        this.persist({ ...this.clients, codex: { ...this.clients.codex, attachment: record } });
      return true;
    }
    const clients = { ...this.clients, codex: { ...this.clients.codex, attachment: record } };
    if (recovered) {
      const backup = path.join(this.config.dataDir, 'backups', `codex-record-recovery-${Date.now()}-${randomUUID()}.enc.json`);
      const value = JSON.stringify({ version: 1, encrypted: this.crypto.encryptString(JSON.stringify({
        kind: 'codex-record-recovery', file: this.config.record, before: text,
      })).toString('base64') });
      safePath(backup); atomic(backup, value);
      if (read(this.config.file)?.toString() !== current) throw Error('恢复前 Codex 配置已变化，未覆盖');
      this.commit(clients, [{ file: this.config.record, before: text, after: JSON.stringify(record) }]);
      return true;
    }
    if (!equal(this.clients.codex.attachment, record)) {
      this.persist(clients);
      return true;
    }
    this.codexRecovery.save(record);
    return false;
  }
  migrateClaudeLoopback() {
    const applied = this.clients.claude;
    if (this.error || this.pending || !applied?.accountless) return;
    const port = this.manager.options?.port || 25819;
    const native = claudeNative.migrateLoopback(applied.nativeClaude, port);
    const files = [...native.files, ...(this.desktop?.loopbackMigration?.(port) || [])];
    if (!files.length) return;
    this.checkFiles('claude');
    this.commit({ ...this.clients, claude: { ...applied, nativeClaude: native.record } }, files);
  }
  supports(id) { return IDS.includes(id); }
  predictionAvailable() { try { return this.hasCodexLogin() === true; } catch { return false; } }
  desired(id, accountless = this.clients[id]?.accountless === true) {
    if (!this.supports(id)) return null;
    if (id === 'codex') this.store.readCatalog?.();
    const injection = this.manager.injection(id);
    const refs = new Set(injection.models.filter((m) => m.included).map((m) => m.ref));
    const toolSearchModels = new Set(injection.codexToolSearchModels);
    const providers = (this.manager.effectiveProviders?.(id) || this.store.state.providers).flatMap((p) => {
      const models = p.models.filter((m) => refs.has(modelRef(p.id, m.model))).map(m => {
        const ref = modelRef(p.id, m.model);
        const mode = id === 'codex' && injection.codexToolModes?.[ref];
        const model = mode && mode !== 'auto' ? { ...m, codexToolMode: mode } : m;
        return id === 'codex' && m.wireApi === 'openai-chat' && toolSearchModels.has(ref)
          ? { ...model, codexToolSearch: true } : model;
      });
      if (!models.length) return [];
      // Storage-only fields are not routing changes. Reload adds an undefined
      // secrets placeholder; JSON persistence omits it, so comparing it would
      // make an otherwise identical applied route look dirty after restart.
      const { balance, secrets, ...provider } = p;
      return [{ ...provider, models }];
    });
    if (accountless && !providers.length) throw Error("无账号启动需要至少一个已接入的模型");
    const catalog = id === "codex" ? makeCatalog(this.store.officialModels, providers, this.store.state.officialOverrides) : null;
    if (accountless && catalog) catalog.models = catalog.models.filter((m) => m.slug.includes("::"));
    const available = providers.flatMap((p) => p.models.filter((m) => m.enabled !== false).map((m) => ({ provider: p, model: m })));
    const official = id === 'codex' ? officialDefaultModels(this.manager, accountless) : [];
    let requested = null;
    if (injection.defaultModel) {
      try {
        const [providerId, model] = JSON.parse(injection.defaultModel);
        const native = providerId === 'official' ? official.find(m => m.model === model) : null;
        requested = native ? { official: true, model: native }
          : available.find((row) => row.provider.id === providerId && row.model.model === model);
      } catch { /* A malformed stored reference falls back like a retired one. */ }
    }
    // Preserve a native explicit selection from before attachment. The live
    // managed model may be a previous automatic choice written by ASS.
    const native = id === 'codex' && !accountless && !requested ? this.config.nativeModelSelection() : null;
    const nativeOfficial = native?.model && official.find(m => m.model === native.model);
    const nativeChoice = nativeOfficial ? { official: true, model: nativeOfficial }
      : native?.model && available.find(({ provider, model }) => codexModelId(provider.id, model.model) === native.model);
    // Codex marks the first visible model in ascending catalog priority as the
    // default. Keep internal/hidden models out of ASS's automatic choices.
    const recommended = official.find(m => m.visibility === 'list');
    const selected = requested || nativeChoice || (recommended ? { official: true, model: recommended } : available[0]);
    if (id === "codex" && !selected && providers.length) throw Error("没有已纳入的 Codex 模型");
    const nativeEffort = nativeChoice && normalizeEffort(native.model_reasoning_effort);
    const effort = selected?.model.efforts?.includes(nativeEffort) ? nativeEffort
      : id !== 'codex' && selected?.model.model === 'gpt-6-sol' ? 'xhigh' : selected?.model.defaultEffort;
    const defaultModel = id === "codex" && selected
      ? { model: selected.official ? selected.model.model : codexModelId(selected.provider.id, selected.model.model), effort }
      : (accountless || id === 'claude') && selected
        ? { model: codexModelId(selected.provider.id, selected.model.model), effort }
        : null;
    const review = id === 'claude' && available.find(row => modelRef(row.provider.id, row.model.model) === injection.autoModeModel);
    const haiku = id === 'claude' && available.find(row => modelRef(row.provider.id, row.model.model) === injection.haikuModel);
    const opus = id === 'claude' && available.find(row => modelRef(row.provider.id, row.model.model) === injection.opusModel);
    return {
      providers,
      defaultModel,
      ...(review ? { autoModeModel: codexModelId(review.provider.id, review.model.model) } : {}),
      ...(haiku ? { haikuModel: codexModelId(haiku.provider.id, haiku.model.model) } : {}),
      ...(opus ? { opusModel: codexModelId(opus.provider.id, opus.model.model) } : {}),
      // Accountless routes accept only injected models, with local or native
      // client authentication independent of the supplier's API credential.
      ...(id === 'codex' || accountless ? {
        ...(accountless ? { accountless: true } : { gatewayAuth: true }),
        localToken: this.clients[id]?.localToken || (this.modeTokens[id] ||= require("node:crypto").randomBytes(32).toString("hex")),
      } : {}),
      ...(catalog ? { catalog } : {}),
    };
  }
  checkFiles(id) {
    if (this.error) throw Error(this.error);
    if (id === "codex") validateCodexPlan(this.clients.codex);
    if (this.persistedHash !== hash(read(this.file) || "")) throw Error("已应用路由记录被外部修改，请重启并检查");
    if (this.pending) { this.recoveryCheck(); throw Error("路由配置事务待恢复，请点击重新同步"); }
    if (id === "codex" && this.clients.codex &&
        hash(read(this.config.catalog) || "") !== hash(JSON.stringify(this.clients.codex.catalog, null, 2)))
      throw Error("Codex 已应用模型目录被外部修改；未覆盖");
    if (id === "claude") claudeNative.check(this.clients.claude?.nativeClaude);
  }
  refreshOfficialCatalog() {
    if (!this.clients.codex) return false;
    const plan = this.clients.codex;
    if (!plan.accountless) this.store.readCatalog?.();
    const native = !plan.accountless && this.store.catalogStamp ? structuredClone(this.store.officialModels)
      : plan.catalog.models.filter(m => !m.slug.includes('::'));
    const configured = new Map((this.store.state?.providers || []).map(p => [p.id, p.models]));
    const providers = plan.providers.map(provider => ({ ...provider, models: provider.models.map(model => {
      const enabled = configured.get(provider.id)?.find(m => m.model === model.model)?.supportsImages;
      return typeof enabled === 'boolean' && enabled !== model.supportsImages ? { ...model, supportsImages: enabled } : model;
    }) }));
    const overrides = this.store.state?.officialOverrides;
    const catalog = { ...this.clients.codex.catalog, models: [
      ...native.map(entry => codexImageMetadata(compatibleCatalogModel(entry), overrides?.[entry.slug]?.supportsImages)),
      ...plan.catalog.models.filter(m => m.slug.includes('::')).map(entry => {
        for (const provider of providers) {
          const model = provider.models.find(m => codexModelId(provider.id, m.model) === entry.slug);
          if (model) return injectedMetadata(compatibleCatalogModel(entry), provider, model, native.length ? native : this.store.officialModels || []);
        }
        return compatibleCatalogModel(entry);
      }),
    ] };
    if (equal(catalog, plan.catalog) && equal(providers, plan.providers)) return false;
    this.checkFiles('codex'); this.config.preflightDetach();
    const after = JSON.stringify(catalog, null, 2), before = read(this.config.catalog)?.toString() ?? null;
    this.commit({ ...this.clients, codex: { ...plan, catalog, providers } },
      [{file:this.config.catalog,before,after}]);
    return true;
  }
  status(id, enabled) {
    if (!this.supports(id)) return {};
    let desired, error = "";
    let nativePending = false;
    let authPending = false;
    try {
      this.checkFiles(id); desired = this.desired(id);
      if (id === "codex" && enabled) this.config.preflightDetach();
      if (id === 'codex' && enabled && this.clients.codex) {
        const auth = codexLocalAuth.plan(this.config, this.clients.codex, this.clients.codex);
        nativePending = auth.files.length > 0 || !equal(auth.record, this.clients.codex.localAuth) || this.config.status().provider !== 'openai';
      }
      if (id === "codex" && enabled && this.clients.codex && !this.clients.codex.accountless)
        authPending = this.config.status().authMode !== "oauth";
      if (id === "claude" && enabled && desired.accountless) {
        const native = claudeNative.plan(this.manager, desired, this.clients.claude?.nativeClaude);
        nativePending = !this.clients.claude?.nativeClaude || native.files.length > 0;
        if (this.desktop) {
          const desktop = this.desktop.status(desired.localToken, this.manager.options?.port || 25819, desired.providers);
          if (desktop.conflict) throw Error(desktop.error || "Claude 桌面版旧策略存在冲突，请检查第三方推理设置");
          nativePending ||= !desktop.current;
        }
      }
    }
    catch (e) { error = e.message; }
    const workspaceRelayPending = id === "codex" && enabled && this.clients.codex &&
      this.config.status().legacyWorkspaceRelay;
    const pending = !!enabled && (nativePending || authPending || workspaceRelayPending ||
      !equal(desired || null, routeOnly(this.clients[id])) ||
      (id === "codex" && !this.config.status().attached));
    const count = (desired?.providers || []).reduce((n, p) => n + p.models.length, 0);
    const files = id === "codex" && this.config.status().managed ? [this.config.file, this.config.catalog].filter(fs.existsSync)
      : this.clients[id] ? [this.file, ...Object.values(this.clients[id].nativeClaude?.targets || {})] : [];
    return { mode: "proxy", error, pending, modelCount: count, files,
      applied: !!enabled && !error && !pending,
      runtimeStatus: enabled ? (id === "codex" ? "reload-required" : this.clients[id]?.nativeClaude ? "terminal-ready" : "new-window-only") : "inactive" };
  }
  fingerprint(ids, enabled, accountless) {
    const clients = ids.filter((id) => this.supports(id)).map((id) => {
      const desired = enabled ? this.desired(id, accountless) : null;
      const files = id === "codex"
        ? [hashFile(this.config.catalog), hashFile(this.config.record), hashFile(this.config.auth)]
        : [claudeNative.fingerprint(this.manager, this.clients.claude?.nativeClaude, desired), this.desktop?.fingerprint()];
      return [id, desired, files];
    });
    return hash(JSON.stringify([hashFile(this.file), clients]));
  }
  preflight(ids, enabled, accountless) {
    if (!enabled) {
      if (this.pending && ids.some(id => this.supports(id))) throw Error("路由配置事务待恢复，请先重新同步");
      if (ids.includes("claude") && this.clients.claude?.nativeClaude) {
        this.checkFiles("claude");
        claudeNative.plan(this.manager, null, this.clients.claude.nativeClaude);
      }
      if (ids.includes("claude")) this.desktop?.plan();
      if (ids.includes('codex')) codexLocalAuth.plan(this.config, null, this.clients.codex);
      return;
    }
    for (const id of ids.filter((id) => this.supports(id))) {
      if (this.pending) { this.recoveryCheck(); continue; }
      this.checkFiles(id);
      const plan = this.desired(id, accountless);
      if (!plan.providers.length && !this.clients[id]) throw Error("没有可接入的兼容模型，请先配置供应商与模型");
      if (id === "codex") {
        this.config.prepareAttach(plan.defaultModel, plan.localToken, plan.gatewayAuth);
        codexLocalAuth.plan(this.config, plan, this.clients.codex);
      }
      if (id === "claude") {
        claudeNative.plan(this.manager, plan, this.clients.claude?.nativeClaude);
        this.desktop?.plan(plan.accountless ? plan.localToken : null, this.manager.options?.port || 25819, plan.providers);
      }
    }
  }
  persist(clients, pending = null, { expectedHash = this.persistedHash } = {}) {
    if (!this.crypto.isEncryptionAvailable()) throw Error("Windows 凭据加密不可用，未应用路由配置");
    safePath(this.file);
    if (expectedHash !== undefined && hash(read(this.file) || '') !== expectedHash)
      throw Error('已应用路由记录被外部修改，未覆盖，请重新加载');
    const value = JSON.stringify({ version: 1, encrypted: this.crypto.encryptString(JSON.stringify({ clients, pending,
      outputTokenDefaultsVersion: OUTPUT_DEFAULTS_VERSION })).toString("base64") });
    if (Buffer.byteLength(value) > 8 * 1024 * 1024) throw Error("路由恢复记录超过 8 MiB，未写入");
    if (!pending && clients.codex?.attachment) this.codexRecovery.save(clients.codex.attachment);
    if (expectedHash !== undefined && hash(read(this.file) || '') !== expectedHash)
      throw Error('保存恢复检查点期间路由记录已变化，未覆盖');
    atomic(this.file, value);
    this.persistedHash = hash(value);
    this.clients = structuredClone(clients);
    this.pending = structuredClone(pending);
    this.outputTokenDefaultsVersion = OUTPUT_DEFAULTS_VERSION;
  }
  recoveryCheck() {
    if (this.error) throw Error(this.error);
    for (const f of this.pending?.files || []) {
      safePath(f.file);
      const current = read(f.file)?.toString() ?? null;
      if (!this.matchesRecordedFile(f.file, current, f.before) && !this.matchesRecordedFile(f.file, current, f.after))
        throw Error("路由恢复遇到外部修改，未覆盖；请检查备份与配置");
    }
  }
  matchesRecordedFile(file, current, recorded) {
    return current === recorded || this.desktop?.matchesSealedProfile(file, current, recorded);
  }
  recover() {
    this.recoveryCheck();
    if (!this.pending) return;
    for (const f of [...this.pending.files].reverse()) {
      const current = read(f.file)?.toString() ?? null;
      if (this.matchesRecordedFile(f.file, current, f.before)) continue;
      if (!this.matchesRecordedFile(f.file, current, f.after)) throw Error("路由恢复期间配置发生变化，已停止");
      if (f.before !== null) atomic(f.file, f.before);
      else fs.unlinkSync(f.file);
    }
    this.persist(this.clients);
  }
  sync(id, accountless) {
    if (!this.supports(id)) return;
    this.recover();
    this.preflight([id], true, accountless);
    const plan = this.desired(id, accountless);
    const files = [];
    if (id === "claude") {
      const native = claudeNative.plan(this.manager, plan, this.clients.claude?.nativeClaude);
      if (native.record) plan.nativeClaude = native.record;
      files.push(...native.files);
      files.push(...(this.desktop?.plan(plan.accountless ? plan.localToken : null, this.manager.options?.port || 25819, plan.providers) || []));
    }
    if (id === "codex") {
      const auth = codexLocalAuth.plan(this.config, plan, this.clients.codex);
      if (auth.record) plan.localAuth = auth.record;
      files.push(...auth.files);
      const attachment = this.config.prepareAttach(plan.defaultModel, plan.localToken, plan.gatewayAuth);
      const backup = path.join(this.config.dataDir, "backups", "config-" + Date.now() + "-proxy.toml");
      safePath(backup); atomic(backup, attachment.old);
      plan.attachment = { backup, replaced: attachment.replaced,
        blocks: attachment.text.match(/# >>> ass managed start[\s\S]*?# <<< ass managed end/g) };
      const previous = this.clients.codex?.attachment;
      if (previous && equal(previous.replaced, plan.attachment.replaced) && equal(previous.blocks, plan.attachment.blocks))
        plan.attachment = structuredClone(previous);
      const values = [
        [this.config.catalog, JSON.stringify(plan.catalog, null, 2)],
        [this.config.record, JSON.stringify(plan.attachment)],
        [this.config.file, attachment.text],
      ];
      for (const [file, after] of values) { safePath(file); files.push({ file, before: read(file)?.toString() ?? null, after }); }
      if ((files.at(-1).before ?? "") !== attachment.old) throw Error("Codex 配置同时被修改，请重新确认");
    }
    this.commit({ ...this.clients, [id]: plan }, files);
  }
  commit(clients, files) {
    try {
      this.persist(this.clients, { files });
      for (const f of files) {
        if ((read(f.file)?.toString() ?? null) !== f.before) throw Error("接入配置在写入前被修改，已停止");
        if (f.after === null) fs.unlinkSync(f.file);
        else atomic(f.file, f.after);
      }
      this.persist(clients);
    } catch (error) {
      try {
        this.recover();
      } catch { throw Error(error.message + "；恢复接入配置失败，请检查备份"); }
      throw error;
    }
  }
  restore(ids) {
    if (!ids.some((id) => this.supports(id))) return;
    if (this.error) throw Error(this.error);
    if (this.pending) throw Error("路由配置事务待恢复，请先重新同步");
    const clients = { ...this.clients };
    const files = ids.includes("claude") ? claudeNative.plan(this.manager, null, this.clients.claude?.nativeClaude).files : [];
    if (ids.includes('codex')) files.push(...codexLocalAuth.plan(this.config, null, this.clients.codex).files);
    if (ids.includes("claude")) files.push(...(this.desktop?.plan() || []));
    for (const id of ids) delete clients[id];
    this.commit(clients, files);
  }
  repairPlan(id) {
    if (!this.supports(id) || !this.clients[id]) throw Error("没有可信的已应用路由配置可供修复");
    if (this.error) throw Error(this.error);
    safePath(this.file);
    const saved = read(this.file), files = [];
    if (this.pending) {
      if (hash(saved || '') !== this.persistedHash) throw Error('待恢复路由记录已变化，未覆盖');
      const allowed = id === 'codex' ? [this.config.file, this.config.record, this.config.catalog, this.config.auth]
        : [...Object.values(claudeNative.targets(this.manager)), ...Object.values(this.clients.claude?.nativeClaude?.targets || {})];
      if (this.pending.files.some(f => !allowed.includes(f.file) && !(id === 'claude' && this.desktop?.allowsFile(f.file))))
        throw Error('未完成事务还涉及其他客户端，请先检查该事务；没有扩大修复范围');
      this.recoveryCheck();
      return { recoverTransaction: true, routeOnly: true, files: this.pending.files.map(f => ({
        file: f.file, before: read(f.file)?.toString() ?? null, after: f.before,
      })).filter(f => f.before !== f.after) };
    }
    let migrated = false, recoveredAttachment, localAuth;
    if (hash(saved || "") !== this.persistedHash) {
      // Recover this client from its trusted in-memory applied snapshot, but
      // never undo a concurrent edit to another client's route in the same file.
      try {
        const envelope = JSON.parse(saved);
        if (envelope.version !== 1) throw Error();
        const actual = JSON.parse(this.crypto.decryptString(Buffer.from(envelope.encrypted, "base64")));
        if (actual.pending || !actual.clients || Object.keys(actual.clients).some((k) => !IDS.includes(k)) ||
            IDS.filter((k) => k !== id).some((k) => !equal(actual.clients[k], this.clients[k]))) throw Error();
      } catch { throw Error("路由记录无法安全归属到此客户端，未覆盖"); }
      files.push({ file: this.file, before: saved.toString(), after: null });
    }
    if (id === "codex") {
      validateCodexPlan(this.clients.codex);
      const auth = codexLocalAuth.plan(this.config, this.clients.codex, this.clients.codex);
      localAuth = auth.record;
      files.push(...auth.files);
      for (const file of [this.config.file, this.config.record, this.config.catalog]) safePath(file);
      const { recordUpdate, ...attachment } = this.config.prepareRepair();
      if (recordUpdate) { files.push(recordUpdate); migrated = true; recoveredAttachment = JSON.parse(recordUpdate.after); }
      // Old applied snapshots did not embed the validated rollback record.
      // Explicit repair also upgrades this recovery evidence when no file
      // rewrite is needed, without importing provider or model drafts.
      if (!this.clients.codex.attachment && !recoveredAttachment)
        recoveredAttachment = this.config.readAttachment({ recoverCorrupt: true }).record;
      if (attachment.before !== attachment.after) files.push(attachment);
      const before = read(this.config.catalog)?.toString() ?? null, after = JSON.stringify(this.clients.codex.catalog, null, 2);
      if (before !== after) files.push({ file: this.config.catalog, before, after });
    }
    let nativeClaude;
    if (id === "claude") {
      const native = claudeNative.plan(this.manager, this.clients.claude, this.clients.claude.nativeClaude, { repair: true });
      nativeClaude = native.record;
      files.push(...native.files);
      const applied = this.clients.claude;
      files.push(...(this.desktop?.plan(applied.accountless ? applied.localToken : null,
        this.manager.options?.port || 25819, applied.providers, undefined, { reselect: true }) || []));
    }
    return { files, routeOnly: !files.length, nativeClaude, localAuth, migrated, recoveredAttachment };
  }
  repair(id) {
    const plan = this.repairPlan(id);
    if (!this.crypto.isEncryptionAvailable()) throw Error("系统凭据加密不可用，未修复配置");
    const backup = path.join(path.dirname(this.file), "backups", `proxy-repair-${id}-${Date.now()}-${randomUUID()}.enc.json`);
    const saved = read(this.file)?.toString() ?? null;
    const payload = JSON.stringify({ kind: "proxy-repair", client: id, createdAt: new Date().toISOString(),
      files: [...plan.files.filter((f) => f.file !== this.file).map(({ file, before }) => ({ file, before })), { file: this.file, before: saved }] });
    const encoded = JSON.stringify({ version: 1, encrypted: this.crypto.encryptString(payload).toString("base64") });
    if (Buffer.byteLength(encoded) > 32 * 1024 * 1024) throw Error("修复备份超过 32 MiB，未改动配置");
    safePath(backup); atomic(backup, encoded);
    for (const f of plan.files) if ((read(f.file)?.toString() ?? null) !== f.before) throw Error("修复前配置已变化，未覆盖");
    if ((read(this.file)?.toString() ?? null) !== saved) throw Error("修复前路由记录已变化，未覆盖");
    if (plan.recoverTransaction) {
      // Keep the original write-ahead journal until its rollback succeeds.
      // A full disk leaves it retryable instead of losing the pending state.
      this.recover();
      return { ...this.repair(id), recoveredTransaction: true };
    }
    const files = plan.files.filter((f) => f.file !== this.file);
    try {
      this.persist(this.clients, { files }, { expectedHash: hash(saved || '') });
      for (const f of files) {
        if ((read(f.file)?.toString() ?? null) !== f.before) throw Error("修复期间配置已变化，已停止");
        if (f.after === null) fs.unlinkSync(f.file);
        else atomic(f.file, f.after);
      }
      const clients = { ...this.clients };
      if (plan.nativeClaude) clients.claude = { ...clients.claude, nativeClaude: plan.nativeClaude };
      if (id === 'codex') clients.codex = { ...clients.codex, localAuth: plan.localAuth };
      if (plan.recoveredAttachment) clients.codex = { ...clients.codex, attachment: plan.recoveredAttachment };
      this.persist(clients);
    } catch (error) {
      try { this.recover(); }
      catch { throw Error("修复未完成，已保留加密备份与事务恢复记录"); }
      throw error;
    }
    return { backup, files: plan.files.length, migrated: plan.migrated };
  }
  routingState(id) {
    if (!this.supports(id)) return { ...this.store.state, providers: this.manager.effectiveProviders?.(id) || this.store.state.providers }; // Diagnostics use drafts.
    const plan = this.clients[id];
    // Transport preferences and verified protocols reach already-injected
    // models. Protocol evidence must match the applied endpoint, credential,
    // headers and network; draft models and credentials stay unpublished.
    const providers = (plan?.providers || []).map(provider => {
      const current = this.store.state.providers.find(p => p.id === provider.id &&
        p.baseUrl === provider.baseUrl && p.apiKey === provider.apiKey);
      const routed = current && ["system", "direct", "direct-doh"].includes(current.network)
        ? { ...provider, network: current.network } : provider;
      const protocols = this.manager?.options?.protocols;
      // The applied Codex catalog advertises tool search for the Chat bridge.
      // Keep that route on the applied protocol until the next explicit sync.
      return protocols ? { ...routed, models: routed.models.map(model => id === 'codex' && model.codexToolSearch === true
        ? model : { ...model, wireApi: protocols.select(routed, model, id) }) } : routed;
    });
    return { providers: this.error ? [] : providers, accountless: plan?.accountless === true,
      gatewayAuth: plan?.gatewayAuth === true, localToken: this.error ? undefined : plan?.localToken };
  }
  requireApplied(id) {
    if (!this.status(id, true).applied) throw Error("模型接入配置尚未同步，请先在接入控制中同步后再启动");
  }
  requireCodexOfficialService() {
    try { this.autoRecoverCodex(); }
    catch (error) { this.recoveryError = error.message; }
    const plan = this.clients.codex;
    if (!plan?.gatewayAuth || plan.accountless) throw Error("Codex 官方服务需要 OAuth 接入");
    this.checkFiles("codex");
    this.config.preflightDetach();
    const current = this.config.status();
    if (!current.attached || current.authMode !== "oauth" || current.legacyWorkspaceRelay)
      throw Error("Codex 官方服务接入需要先修复路由配置");
    // Unapplied model drafts and native selector writes do not invalidate the
    // already-applied official account/project transport.
  }
}
module.exports = { ProxyConfig };
