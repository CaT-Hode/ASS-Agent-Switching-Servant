import React, { useId, useState } from "react";
import { ChevronRight, KeyRound, Layers3, Monitor, Network, Terminal } from "./icons.jsx";
import { GlassSearchField } from "./glass-text-field.jsx";
import { providerBrand } from "./provider-brand.mjs";
import { ActionMenu } from "./menus.jsx";
import { GlassFormSelect } from "./glass-form-select.jsx";
import { GlassCheckbox } from "./glass-checkbox.jsx";
import { GlassSwitch } from "./glass-switch.jsx";
import { DialogButton } from "./editors.jsx";
import { WslSyncCheckbox } from "./wsl-sync.jsx";
const api = window.ass;
const protocols = { "openai-chat": "Chat Completions", "openai-responses": "Responses", anthropic: "Anthropic Messages" };

function AntigravityAddons({ state, act, busy }) {
  const hook = state.antigravity?.hook;
  const mcp = state.antigravity?.mcp;
  const items = [
    ["原生请求观测", "在请求监控中显示官方会话的进行中状态。", hook, !!hook?.enabled, "antigravity-hook-toggle"],
    ["个人窗口 MCP 桥", "在现有 Google 账号窗口通过 ass-router 调用已纳入模型。", mcp, !!mcp?.installed, "antigravity-mcp-toggle"],
  ];
  return <div className="agy-connection-options" aria-label="Antigravity 原生接入选项">
    {items.map(([label, description, status, enabled, action]) => (
      <div className="accountless-control" key={action}>
        <div><strong>{label}</strong><small>{description}</small>
          {status?.error && <small className="danger" role="status">{status.error}</small>}
        </div>
        <span className="agy-addon-status">{enabled
          ? state.service?.running ? "已开启" : "已配置 · 路由未运行"
          : "未开启"}</span>
        <GlassSwitch label={label} checked={enabled} disabled={!!busy || !!status?.error} title={status?.error}
          onChange={next => act(action, () => api.call(action, next))} />
      </div>
    ))}
  </div>;
}

export function ClientInjection({ client, state, act, busy, onManage }) {
  const [search, setSearch] = useState("");
  const [modelFilter, setModelFilter] = useState("all");
  const [disclosures, setDisclosures] = useState({ filtered: false, providers: new Map() });
  const modelsId = useId();
  const injection = client.injection || { models: [], excludedProviders: [] };
  const groups = Map.groupBy(injection.models, (m) => m.providerId);
  const query = search.trim().toLowerCase();
  const filtered = !!query || modelFilter !== "all";
  const openProviders = disclosures.filtered === filtered ? disclosures.providers : null;
  const matches = m => (modelFilter === "all" || (modelFilter === "included" ? m.included : m.issue)) &&
    (!query || [m.providerName, m.model, m.name].some(value => value?.toLowerCase().includes(query)));
  const visibleGroups = [...groups].map(([id, all]) => [id, all, all.filter(matches)]).filter(([, , models]) => models.length);
  const connection = state.connections.clients[client.id];
  const wsl = state.wslSync?.clients[client.id];
  const wslExcluded = new Set(wsl?.excludedProviders);
  const accountlessHint = !connection?.accountless ? ""
    : !connection.applied ? connection.syncError ? "无账号配置异常 · 请修复接入" : "无账号配置待同步"
    : "";
  const excluded = new Set(injection.excludedProviders || []);
  const enabled = [...groups.values()].filter(models => models.some(m => m.included)).length;
  const setIncluded = (models, included) => act("client-model-selection", () => api.call("client-injection", client.id, {
    modelSelection: { refs: models.map(m => m.ref), included },
  }));
  const defaultModels = ['codex', 'claude', 'antigravity', 'pi'].includes(client.id) ? injection.models.filter((m) => m.included && !m.issue) : [];
  const officialModels = connection?.accountless ? [] : injection.officialModels || [];
  const selectedDefault = [...officialModels, ...defaultModels].some(m => m.ref === injection.defaultModel) ? injection.defaultModel : '';
  const selectedReview = defaultModels.some(m => m.ref === injection.autoModeModel) ? injection.autoModeModel : '';
  const selectedHaiku = defaultModels.some(m => m.ref === injection.haikuModel) ? injection.haikuModel : '';
  const selectedOpus = defaultModels.some(m => m.ref === injection.opusModel) ? injection.opusModel : '';
  return <section className="client-injection" aria-label={client.name + " 模型接入"}>
    <header><h3>供应商接入 {!client.injectionUnsupported && <span className="injection-count" title="已纳入 / 已配置供应商" aria-label={`已纳入 ${enabled} 个供应商，共 ${groups.size} 个`}>{enabled} / {groups.size}</span>}</h3>
    </header>
    {["codex", "claude"].includes(client.id) && <div className="accountless-control">
      <div><strong>无账号启动</strong>{accountlessHint && <small>{accountlessHint}</small>}</div>
      {connection?.accountless && !(client.id === "codex" && client.desktop) && <DialogButton icon={<Terminal />}
        disabled={!!busy || !connection.accountlessAvailable || !client.launcher?.ready}
        title={client.id === "codex" && client.desktop ? "打开桌面端；已运行的窗口需重启加载配置" : client.id === "claude" ? "启动 Claude Code 命令行终端" : "以独立配置启动，不读取官方 OAuth"}
        onClick={() => act("accountless-launch", () => api.call(client.id === "codex" && client.desktop ? "client-open-desktop" : "client-accountless-launch", client.id), client.id === "claude" ? "已打开 Claude Code 终端" : "已启动客户端")}>
        {client.id === "claude" ? "启动终端" : "启动"}</DialogButton>}
      {client.id === "claude" && connection?.accountless && client.desktop && <DialogButton icon={<Monitor />}
        disabled={!!busy || !connection.accountlessAvailable || !state.claudeDesktop?.current}
        onClick={() => act("claude-desktop-launch", () => api.call("client-open-desktop", "claude"))}>
        启动桌面版</DialogButton>}
      <GlassSwitch label={client.name + " 无账号启动"}
        checked={!!connection?.accountless} disabled={!!busy || state.connections.busy || (!connection?.accountless && !connection?.accountlessAvailable)}
        title={!connection?.accountlessAvailable && !connection?.accountless ? "请先开启接入并同步至少一个模型" : "仅影响此客户端，官方登录保留"}
        onChange={next => onManage({ scope: client.id, enabled: true, accountless: next, name: client.name })} />
    </div>}
    {client.id === "claude" && (connection?.accountless || state.claudeDesktop?.owned) && <details className="claude-desktop-setup">
      <summary>Claude 桌面版 Gateway{state.claudeDesktop?.current && <small>已配置</small>}<ChevronRight size={15} /></summary>
      <div className="claude-desktop-setup-body">
        <p>{state.claudeDesktop?.error || (state.claudeDesktop?.conflict ? "检测到其他生效配置，ASS 不会覆盖。" : state.claudeDesktop?.current
          ? "重新打开 Claude，选择 Continue with Gateway。" : state.claudeDesktop?.rebuild
            ? "应用更改时会重建 ASS 配置，原配置会保留。" : "桌面版配置待同步，请在页首选择刷新状态。")}</p>
        <div className="claude-desktop-setup-actions">
          <ActionMenu label="Claude Gateway 复制选项" items={[
            { label: "复制网关地址", icon: Network,
              action: () => act("claude-desktop-url", () => api.call("claude-desktop-copy", "url"), "网关地址已复制") },
            { label: "复制本机密钥", icon: KeyRound,
              action: () => act("claude-desktop-key", () => api.call("claude-desktop-copy", "key"), "本机密钥已复制") },
          ]} />
        </div>
        <small>与无账号开关联动，使用时 ASS 需保持运行。</small>
      </div>
    </details>}
    {client.id === "antigravity" && <>
      <AntigravityAddons {...{ state, act, busy }} />
      <div className="accountless-control">
      <div>
        <strong>独立 ASS 模型窗口</strong>
        <small>独立配置并行启动，下拉框直接显示已纳入模型与多档 Effort；不影响现有个人账号窗口。</small>
      </div>
      {client.launcher?.ready && <DialogButton icon={<Terminal />} disabled={!!busy || !defaultModels.length}
        title={!defaultModels.length ? "请先在下方纳入至少一个供应商模型" : "以 ASS 第三方模型启动独立的 agy CLI 终端"}
        onClick={() => act("antigravity-model-launch", () => api.call("antigravity-model-launch", selectedDefault || defaultModels[0]?.ref || null), "已打开 Antigravity ASS 模型终端")}>
        启动终端</DialogButton>}
      {client.desktop && <DialogButton icon={<Monitor />} disabled={!!busy || !defaultModels.length}
        title={!defaultModels.length ? "请先在下方纳入至少一个供应商模型" : "以独立配置目录启动 ASS 模型桌面版，下拉框直接显示全部 ASS 模型与 Effort 档位"}
        onClick={() => act("antigravity-desktop-launch", () => api.call("antigravity-desktop-launch", selectedDefault || defaultModels[0]?.ref || null))}>
        启动桌面版</DialogButton>}
      </div>
    </>}
    {client.id === 'codex' && !connection?.enabled && (connection?.resumeRecovery?.count > 0 || connection?.resumeRecovery?.pending) && <DialogButton
      disabled={!!busy || state.connections.busy}
      title="恢复 ASS 对话的官方供应商和模型绑定；需先关闭 Codex"
      onClick={() => onManage({ scope: client.id, enabled: false, restoreSessions: true, name: client.name })}>恢复官方续聊</DialogButton>}
    {['codex', 'claude', 'antigravity', 'pi'].includes(client.id) && (defaultModels.length > 0 || officialModels.length > 0) && <div className="client-default-model">
      <span>{client.id === 'claude' ? 'CLI 默认模型' : '默认模型'}</span>
      <GlassFormSelect label={client.id === 'claude' ? 'Claude Code CLI 默认模型' : client.id === 'antigravity' ? 'Antigravity 默认模型' : client.id === 'pi' ? 'Pi 默认模型' : 'Codex 默认模型'}
        value={selectedDefault} disabled={!!busy || state.connections.busy}
        options={[
          { value: '', label: '自动选择' },
          ...(officialModels.length ? [{ label: 'Codex 订阅', items: officialModels.map(m => ({ value: m.ref, label: m.name || m.model })) }] : []),
          ...(defaultModels.length ? [{ label: '已注入模型', items: defaultModels.map(m => ({ value: m.ref, label: `${m.providerName} / ${m.name || m.model}` })) }] : []),
        ]}
        onValueChange={value => act('client-injection-default', () => api.call('client-injection', client.id, {
          excludedProviders: [...excluded], defaultModel: value || null,
        }))} />
    </div>}
    {client.id === 'claude' && defaultModels.length > 0 && <>
      <div className="client-default-model">
        <span>Auto Mode 审查 / Sonnet</span>
        <GlassFormSelect label="Claude Code Auto Mode 审查模型" value={selectedReview} disabled={!!busy || state.connections.busy}
          options={[{ value: '', label: '跟随当前终端模型' }, ...defaultModels.map(m => ({ value: m.ref, label: `${m.providerName} / ${m.name || m.model}` }))]}
          onValueChange={value => act('client-injection-review', () => api.call('client-injection', 'claude', { autoModeModel: value || null }))} />
      </div>
      <div className="client-default-model">
        <span>Haiku / 子代理快速模型</span>
        <GlassFormSelect label="Claude Code Haiku 快速模型" value={selectedHaiku} disabled={!!busy || state.connections.busy}
          options={[{ value: '', label: '跟随当前终端模型' }, ...defaultModels.map(m => ({ value: m.ref, label: `${m.providerName} / ${m.name || m.model}` }))]}
          onValueChange={value => act('client-injection-haiku', () => api.call('client-injection', 'claude', { haikuModel: value || null }))} />
      </div>
      <div className="client-default-model">
        <span>Opus 强推理槽位</span>
        <GlassFormSelect label="Claude Code Opus 强推理模型" value={selectedOpus} disabled={!!busy || state.connections.busy}
          options={[{ value: '', label: '跟随当前终端模型' }, ...defaultModels.map(m => ({ value: m.ref, label: `${m.providerName} / ${m.name || m.model}` }))]}
          onValueChange={value => act('client-injection-opus', () => api.call('client-injection', 'claude', { opusModel: value || null }))} />
      </div>
      <p className="codex-tool-mode-hint">同步后用于新开的 ASS 模型终端；开启无账号启动后，直接运行 claude 也生效。可分别指定 Sonnet 审查、Haiku 后台子代理与 Opus 槽位模型。</p>
      {!connection?.accountless && <DialogButton icon={<Terminal />} disabled={!!busy || state.connections.busy || !connection?.applied || !client.launcher?.ready}
        onClick={() => act('claude-default-launch', () => api.call('client-model-launch', 'claude', selectedDefault || defaultModels[0].ref), '已打开 Claude Code 默认模型终端')}>
        启动默认模型终端</DialogButton>}
    </>}
    {client.id === 'codex' && <p className="codex-tool-mode-hint">
      {connection?.accountless
        ? '无账号模式使用本机临时凭据隔离官方 ChatGPT 登录（原有登录已备份，关闭无账号启动或断开接入时自动恢复）；模型推理仅走 ASS 与供应商 API，不使用官方模型额度。'
        : '普通接入保留原生归档与提示词预测通道。更新接入并重新加载 Codex 后生效；预测仍需官方功能开放与模型支持。'}
    </p>}
    {client.id === 'codex' && connection?.enabled &&
      (connection?.resumeRecovery?.bindingCount > 0 || connection?.resumeRecovery?.pending) && <div className="accountless-control">
      <div><strong>旧对话续聊待修复{connection.resumeRecovery.bindingCount > 0 ? ` · ${connection.resumeRecovery.bindingCount} 个` : ''}</strong>
        <small>任务结束后正常退出 Codex，再点修复；保留原模型与聊天内容，无需 ChatGPT 登录。ASS 保持运行。</small></div>
      <DialogButton disabled={!!busy || state.connections.busy || !connection.applied}
        title={!connection.applied ? '请先同步接入以应用续聊兼容' : '修复旧对话的供应商绑定；请先正常退出 Codex'}
        onClick={() => act('session-repair', () => api.call('codex-session-repair'))}>修复旧对话续聊</DialogButton>
    </div>}
    {client.id === 'codex' && injection.models.some(m => m.protocol === 'openai-responses') && <p className="codex-tool-mode-hint">
      展开供应商，在模型菜单中设置工具兼容。工具调用变成普通文字时可切换“兼容模式”；更改后同步接入生效。
    </p>}
    {!client.injectionUnsupported && groups.size > 0 && <p className="codex-tool-mode-hint">
      {client.id === 'claude' ? '已检测支持 Messages 的模型固定使用原生 Messages；其他模型可选择兼容协议。' : client.id === 'antigravity' ? '可为每个模型选择接口协议；多档思维强度自动分组为 Antigravity 可切换 Effort。个人账号窗口开启右上角接入后可通过 MCP 调用，官方模型与额度保持不变。' : '可为每个模型选择接口协议，仅影响此客户端；自动模式按检测结果选择。'}{client.id === 'antigravity' ? '' : '更改后同步接入生效。'}
    </p>}
    {!client.injectionUnsupported && groups.size > 0 && <div className="injection-model-filters">
      <GlassSearchField className="injection-model-search" aria-label="搜索接入供应商或模型"
        placeholder="搜索供应商或模型" value={search} onValueChange={setSearch} />
      <GlassFormSelect label="筛选接入模型" value={modelFilter} onValueChange={setModelFilter}
        options={[{ value: 'all', label: '全部模型' }, { value: 'included', label: '已纳入' }, { value: 'issues', label: '有问题' }]} />
    </div>}
    {wsl?.binary && wsl.error && <p className="error-box" role="status">WSL 同步失败：{wsl.error}</p>}
    {client.injectionUnsupported ? <p className="client-support-note">{client.injectionUnsupported}</p> :
      visibleGroups.length ? <div className="client-provider-list">{visibleGroups.map(([id, all, models]) => {
        const provider = state.providers.find((p) => p.id === id);
        const brand = providerBrand(provider || {}, state.officialProviderIds?.[id]);
        const compatible = all.filter((m) => !m.issue);
        const checked = !excluded.has(id) && compatible.length > 0;
        const toInclude = models.filter(m => !m.issue && !m.included);
        const toExclude = models.filter(m => m.included);
        const disabled = !!busy || state.connections.busy;
        const providerName = models[0].providerName;
        const open = openProviders?.get(id) ?? filtered;
        const listId = modelsId + "-" + encodeURIComponent(id);
        const wslChecked = !wslExcluded.has(id);
        const wslHint = !wsl?.enabled ? '请先在客户端设置中勾选 WSL 自动同步。' :
          '勾选后，此供应商在 Windows 已接入的模型会同步到 WSL。取消勾选会撤回 WSL 中的接入。';
        return <section className="client-provider" key={id} aria-label={providerName + " 接入供应商"}>
          <div className="client-provider-header">
            <button type="button" className="client-provider-toggle" aria-expanded={open} aria-controls={listId}
              onClick={() => setDisclosures({ filtered, providers: new Map(openProviders).set(id, !open) })}>
              <span className="client-provider-logo" aria-hidden="true">
                {brand ? <img src={"./providers/" + brand + ".svg"} alt="" /> : <Layers3 size={19} />}
              </span>
              <span className="client-provider-title">
                <strong>{providerName}</strong>
                <small>{all.filter(m => m.included).length} / {compatible.length} 已纳入</small>
              </span>
              <ChevronRight className="provider-disclosure" size={16} aria-hidden="true" />
            </button>
            <div className="client-provider-actions">
              {wsl?.binary && <WslSyncCheckbox clientId={client.id} providerId={id} label={providerName + ' WSL 同步'}
                hint={wslHint} checked={wslChecked} disabled={!!busy || state.connections.busy || state.wslSync.busy || !wsl.enabled}
                act={act} />}
              {checked && open && <ActionMenu label={`${providerName} 批量操作`} compact fillFromCss disabled={disabled} items={[
                  { label: filtered ? "纳入筛选结果" : "纳入全部模型", disabled: !toInclude.length,
                    action: () => setIncluded(toInclude, true) },
                  { label: filtered ? "排除筛选结果" : "排除全部模型", disabled: !toExclude.length,
                    action: () => setIncluded(toExclude, false) },
              ]} />}
              <GlassSwitch label={providerName + " 供应商接入"} size="sm"
                checked={checked} disabled={disabled || !compatible.length} title={!compatible.length ? "没有已启用的兼容模型或缺少凭据" : checked ? "排除此供应商" : "纳入此供应商"}
                onChange={included => {
                  const next = new Set(excluded);
                  included ? next.delete(id) : next.add(id);
                  act("client-injection", () => api.call("client-injection", client.id, { excludedProviders: [...next] }));
                }} />
            </div>
          </div>
          <div id={listId} className="client-provider-models" hidden={!open}>{open && models.map((m) => <div key={m.ref} className={m.issue ? "unavailable" : ""}>
              <GlassCheckbox className="injection-model-choice" ariaLabel={`纳入 ${m.providerName} / ${m.name || m.model}`}
                checked={m.included} disabled={disabled || !checked || !!m.issue}
                title={m.issue || (!checked ? "请先开启此供应商接入" : undefined)}
                onChange={included => setIncluded([m], included)}
                label={<span className="injection-model-identity" title={m.model}>
                  <strong>{m.name || m.model}</strong>
                  {m.name && m.name !== m.model && <small className="injection-model-id">{m.model}</small>}
                  <small className="injection-model-status">{m.issue || m.adapter || protocols[m.protocol] || m.protocol}</small>
                </span>} />
              <div className="client-model-controls">
              <div className="model-protocol">
                <span>接口协议</span>
                <GlassFormSelect label={`${m.providerName} / ${m.name || m.model} 接口协议`} fillFromCss
                  value={m.protocolOverride || 'auto'} disabled={!!busy || state.connections.busy || m.nativeMessages}
                  title={m.nativeMessages ? '已检测支持 Messages，Claude Code 直接使用原生协议' : undefined}
                  options={[
                    { value: 'auto', label: !m.protocolOverride || m.protocolOverride === 'auto' ? `自动（${protocols[m.protocol] || m.protocol}）` : '自动选择' },
                    ...Object.entries(protocols).map(([value, label]) => ({ value, label })),
                  ]}
                  onValueChange={protocol => act('model-protocol', () => api.call('client-injection', client.id, {
                    modelProtocol: { ref: m.ref, protocol },
                  }))} />
              </div>
              {client.id === 'codex' && m.protocol === 'openai-responses' && <div className="codex-tool-mode">
                <span>Codex 工具兼容</span>
                <GlassFormSelect label={`${m.providerName} / ${m.name || m.model} Codex 工具兼容`} fillFromCss
                  value={m.codexToolMode || 'auto'} disabled={!!busy || state.connections.busy}
                  title="自动识别：按服务判断；兼容模式：转换自定义工具和命名空间；原生格式：直接传递工具格式"
                  options={[{ value: 'auto', label: '自动识别' }, { value: 'compatible', label: '兼容模式' }, { value: 'native', label: '原生格式' }]}
                  onValueChange={mode => act('codex-tool-mode', () => api.call('client-injection', 'codex', {
                    codexToolMode: { ref: m.ref, mode },
                  }))} />
              </div>}
              {client.id === 'codex' && m.protocol === 'openai-chat' && <div className="codex-tool-mode">
                <span>按需工具发现</span>
                <GlassFormSelect label={`${m.providerName} / ${m.name || m.model} 按需工具发现`} fillFromCss
                  value={m.codexToolSearch ? 'enabled' : 'disabled'} disabled={!!busy || state.connections.busy}
                  title="仅对支持工具调用的 Chat Completions 接入启用，同步接入后生效"
                  options={[{ value: 'disabled', label: '关闭' }, { value: 'enabled', label: '启用（实验）' }]}
                  onValueChange={value => act('codex-tool-search', () => api.call('client-injection', 'codex', {
                    codexToolSearch: { ref: m.ref, enabled: value === 'enabled' },
                  }))} />
              </div>}
              </div>
          </div>)}</div>
        </section>;
      })}</div> : <div className="injection-empty"><Layers3 size={20} />
        <span>{groups.size ? "没有符合筛选条件的模型" : "暂无可接入的供应商"}</span></div>}
  </section>;
}
