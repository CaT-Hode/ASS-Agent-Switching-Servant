import React, { useEffect, useRef, useState } from "react";
import { GlassTextField } from "./glass-text-field.jsx";
import {
  Terminal,
  KeyRound,
  UserRound,
  Plus,
  LogIn,
  LogOut,
  Check,
  RefreshCw,
  ChevronRight,
  Settings2,
  Wallet,
  Unlink,
  ExternalLink,
  ArrowRightLeft,
  MessagesSquare,
} from "./icons.jsx";
import { DialogButton, Modal } from "./editors.jsx";
import { GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupSeparator } from "./vendor/liquid-glass/glass-button-group";
import { GlassLens } from "./vendor/liquid-glass/glass-lens";
import {
  AddAccount,
  NativeKeyAccounts,
  NativeKeyForm,
  OfficialApiForm,
} from "./account-dialogs.jsx";
import { ActionMenu } from "./menus.jsx";
import { GlassFormSelect } from "./glass-form-select.jsx";
import { AccountProfile, AccountPlan } from "./account-profile.jsx";
import { ConnectionStatus, ConnectionPill, ConnectionService, ClientActivity } from "./connections.jsx";
import { ClientInjection } from "./client-injection.jsx";
import { WslSyncControl } from "./wsl-sync.jsx";
import { AntigravityPanel } from "./antigravity-panel.jsx";
import { ClientProcessChoice } from "./client-process-choice.jsx";
import { CodexDesktopLaunch } from "./codex-desktop-launch.jsx";
import { CodexLoginDialog } from "./codex-login-dialog.jsx";
import { detectedClients } from "./usage-view.mjs";
import { harnessLogo } from "./provider-brand.mjs";
const api = window.ass;
function ClientEntry({ client: c, activeClient, onSelect }) {
  const logo = harnessLogo(c.id);
  const selected = c.id === activeClient;
  return <div className={"client-entry" + (selected ? " active" : "")}>
    <button className="client-select" data-glass-nav-option aria-label={c.name} aria-pressed={selected} onClick={() => onSelect(c.id)}>
      {selected && <span data-glass-highlight aria-hidden="true" />}
      <span className="client-glyph" aria-hidden="true">{logo ? <img src={logo} alt="" /> : <Terminal size={23} data-motion-icon={undefined} />}</span>
      <strong>{c.name}</strong><i data-glass-artwork className={"client-detected-dot" + (c.detected ? " found" : "")} title={c.detected ? "已识别" : "未识别"} /><ChevronRight size={14} />
    </button>
  </div>;
}

export function AccountForm({ client, onClose, onSave, initialProvider = "" }) {
  const [label, setLabel] = useState(""),
    [provider, setProvider] = useState(initialProvider),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Modal
      title={"添加 " + client.name + " 授权账户"}
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await onSave(label, provider);
            onClose();
          } catch (e) {
            setError(e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field">
          账户名称
          <GlassTextField
            required
            maxLength={60}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="例如 个人账户 / 工作账户"
          />
        </label>
        {client.id === "pi" && (
          <GlassFormSelect className="field" label="授权服务" visibleLabel required name="provider"
            value={provider || null} onValueChange={setProvider} placeholder="选择本机 pi 支持的 OAuth"
            options={(client.oauthProviders || []).map(p => ({ value: p.id, label: p.name }))} />
        )}
        {error && (
          <p role="alert" className="error-box">
            {error}
          </p>
        )}
        <footer>
          <DialogButton onClick={onClose}>
            取消
          </DialogButton>
          <DialogButton type="submit" primary busy={busy}>
            {busy ? "正在创建…" : "创建账户"}
          </DialogButton>
        </footer>
      </form>
    </Modal>
  );
}

function AccountCard({
  account: a,
  client,
  state,
  act,
  busy,
  run,
  openProvider,
  editProvider,
  switchOAuth,
  renameAgy,
}) {
  const selected = a.oauthRecordId ? a.oauthCurrent : a.id === client.selected;
  const warning = [
    "expired",
    "refresh-required",
    "unreadable",
    "incomplete",
    "external",
  ].includes(a.status);
  const provider = state.providers.find((p) => p.id === a.providerId);
  const service = state.officialServices.find(
    (s) => s.id === state.officialProviderIds[a.providerId],
  );
  const balance = a.profile?.balanceQueryable === false ? null : state.balances[a.providerId];
  return (
    <article
      className={"client-account-card" + (selected ? " selected" : "")}
      aria-label={a.label + " 账户"}
    >
      <header>
        <span className="account-symbol">
          {a.kind === "api" || a.authType === "api" ? (
            <KeyRound size={18} />
          ) : (
            <UserRound size={18} />
          )}
        </span>
        <div className="account-card-title">
          <h3>{a.oauthAlias || a.profile?.fields?.find((f) => f.id === "email")?.value || a.profile?.fields?.find((f) => ["name", "keyLabel"].includes(f.id))?.value || a.label}</h3>
        </div>
        <AccountPlan account={a} clientId={client.id} />
        <span className="tag">{a.badge}</span>
        {provider && (
          <ActionMenu
            label={a.label + " 账户操作"}
            disabled={!!busy}
            items={[
              {
                label: "编辑凭据",
                icon: Settings2,
                action: () => editProvider(provider),
              },
              {
                label: "管理模型",
                icon: ChevronRight,
                action: () => openProvider(a.providerId),
              },
              a.profile?.balanceQueryable !== false && {
                label: "查询余额",
                icon: Wallet,
                action: () =>
                  act("balance-" + a.providerId, () =>
                    api.call("balance", a.providerId),
                  ),
              },
              service && {
                label: "官方控制台",
                icon: ExternalLink,
                action: () =>
                  act("official-open", () =>
                    api.call("official-open", service.id, "console"),
                  ),
              },
              {
                label: "移除此账户卡片",
                icon: Unlink,
                danger: true,
                action: () =>
                  act("account-unbind", () =>
                    api.call(
                      "account-bind-api",
                      client.id,
                      a.providerId,
                      false,
                    ),
                  ),
              },
            ]}
          />
        )}
      </header>
      <AccountProfile account={a} hideIdentity {...{ client, state, act, busy }} />
      {(warning || !a.ready) && (
        <p
          className={
            "account-status" + (warning ? " warning" : a.ready ? " ready" : "")
          }
        >
          <i aria-hidden="true" />
          {a.message}
        </p>
      )}
      {balance && !(a.profile?.fields || []).some((f) => f.kind === "amount") && (
        <p className="account-balance-summary">
          {balance.ok
            ? (balance.rows || [balance])
                .map((r) => `${r.label || ""} ${r.value} ${r.unit || ""}`)
                .join(" · ")
            : balance.message}
        </p>
      )}
      {(!client.nativeLoginOnly || a.oauthRecordId) && <footer>
        {a.oauthRecordId ? <DialogButton
          className={"account-choice" + (a.oauthCurrent ? " chosen" : "")}
          icon={a.oauthCurrent ? <Check /> : <ArrowRightLeft />}
          disabled={!!busy || a.oauthCurrent || !a.ready}
          title={a.oauthCurrent ? "原生客户端当前使用的账户" : "切换原生客户端账户"}
          onClick={() => switchOAuth(a)}
        >
          {a.oauthCurrent ? "当前账户" : "切换账户"}
        </DialogButton> : <DialogButton
          className={"account-choice" + (selected ? " chosen" : "")}
          icon={selected ? <Check /> : undefined}
          disabled={!!busy || selected}
          onClick={() =>
            act("account-select", () =>
              api.call("account-select", client.id, a.id),
            )
          }
        >
          {selected ? "下次启动使用" : "设为启动账户"}
        </DialogButton>}
        {client.id === "antigravity" && a.oauthRecordId && <DialogButton disabled={!!busy}
          aria-label={(a.oauthAlias || a.label) + " 编辑备注"}
          onClick={() => renameAgy(a)}>编辑备注</DialogButton>}
        {!client.nativeLoginOnly && a.kind !== "oauth-history" && <div className="actions">
          {a.kind !== "api" && a.authType !== "api" && (
            <ActionMenu compact label={a.label + " 授权操作"} disabled={!client.executable || !!busy} items={[
              { label: "登录授权", icon: LogIn, action: () => run(a, "login") },
              { label: "退出授权", icon: LogOut, action: () => run(a, "logout") },
            ]} />
          )}
          <DialogButton
            icon={<Terminal />}
            title={
              client.launcher?.kind === "desktop"
                ? `独立账户启动需要 ${client.name} CLI；可在右上角打开桌面端`
                : undefined
            }
            disabled={
              !client.executable ||
              !!busy ||
              state.connections.clients[client.id]?.accountless ||
              (a.kind === "api" && !a.ready)
            }
            onClick={() => run(a, "launch")}
          >
            启动
          </DialogButton>
        </div>}
      </footer>}
    </article>
  );
}

function NativeLaunchActions({ client, busy, openDesktop, openCli }) {
  const desktopLabel = "打开 " + client.name + " 桌面端";
  const cliLabel = "打开 Antigravity CLI";
  const desktop = client.desktop && client.id !== "codex";
  const cli = client.id === "antigravity" && client.launcher?.ready;

  if (desktop && cli) {
    return <GlassButtonGroup aria-label="Antigravity 启动方式" size="sm" tempo="quick"
      material="clear" tint={0.12} className="ass-glass-actions client-launch-group" disabled={!!busy}>
      <GlassButtonGroupItem aria-label={desktopLabel} title={desktopLabel} onClick={openDesktop}>
        <ExternalLink aria-hidden="true" />
      </GlassButtonGroupItem>
      <GlassButtonGroupSeparator />
      <GlassButtonGroupItem aria-label={cliLabel} title={cliLabel} onClick={openCli}>
        <Terminal aria-hidden="true" />
      </GlassButtonGroupItem>
    </GlassButtonGroup>;
  }
  if (!desktop && !cli) return null;
  const label = desktop ? desktopLabel : cliLabel;
  return <DialogButton className="client-icon-action" title={label} aria-label={label} disabled={!!busy}
    icon={desktop ? <ExternalLink aria-hidden="true" /> : <Terminal aria-hidden="true" />}
    onClick={desktop ? openDesktop : openCli} />;
}

function WslClientPanel({ client, state, act, busy, panelRef }) {
  const sync = state.wslSync?.clients[client.id];
  const disabled = !!busy || state.connections.busy || state.wslSync?.busy || !sync?.enabled;
  const suppliers = new Map();
  for (const model of client.injection?.models || []) {
    if (!model.issue) suppliers.set(model.providerId, model.providerName);
  }

  return <section ref={panelRef} className="client-panel" aria-label={client.name + " WSL 接入"}>
    <header className="client-heading">
      <div className="client-heading-title"><h2>{client.name}</h2><ClientActivity {...{ client, state }} /></div>
    </header>
    <WslSyncControl {...{ client, state, act, busy }} />
    <section aria-label={client.name + " 供应商接入"}>
      <h3>供应商接入</h3>
      {suppliers.size > 0 ? <ul className="wsl-provider-list">
        {[...suppliers].map(([providerId, providerName]) => {
          const enabled = !sync?.excludedProviders?.includes(providerId);
          return <li key={providerId}>
            <span>{providerName}</span>
            <button type="button" role="switch" className="provider-injection-switch"
              aria-label={providerName + " WSL 同步"} aria-checked={enabled} disabled={disabled}
              onClick={() => act("wsl-configure", () => api.call("wsl-configure", client.id, { providerId, enabled: !enabled }))}>
              <i aria-hidden="true" />
            </button>
          </li>;
        })}
      </ul> : <p className="injection-empty">暂无可同步的供应商。</p>}
    </section>
  </section>;
}

export function Clients({
  state,
  act,
  busy,
  onManage,
  initialClient = "codex",
  onSelectClient,
  openProvider,
  onConversations,
}) {
  const [selected, setSelected] = useState(initialClient),
    [adding, setAdding] = useState(false),
    [oauth, setOAuth] = useState(false),
    [editor, setEditor] = useState(null),
    [nativeKey, setNativeKey] = useState(null),
    [switching, setSwitching] = useState(null),
    [loggingIn, setLoggingIn] = useState(null),
    [codexLoginOpen, setCodexLoginOpen] = useState(false),
    [addingAgy, setAddingAgy] = useState(false),
    [renamingAgy, setRenamingAgy] = useState(null),
    [refreshResult, setRefreshResult] = useState(null),
    [launchNotice, setLaunchNotice] = useState(""),
    [notice, setNotice] = useState("");
  const client =
    state.harnesses.clients.find((c) => c.id === selected) ||
    state.harnesses.clients[0];
  const nativeService = state.officialServices.find(
    (s) =>
      s.nativeKey &&
      s.id === selected &&
      state.nativeAccounts.some((a) => a.vendorId === s.id),
  );
  const nativeServices = state.officialServices.filter(
    (s) => s.nativeKey && state.nativeAccounts.some((a) => a.vendorId === s.id),
  );
  const activeClient = nativeService?.id || client.id;
  const panelRef = useRef(null);
  const recognized = detectedClients(state);
  const otherClients = state.harnesses.clients.filter((c) => !recognized.some((r) => r.id === c.id));
  const selectClient = (id) => {
    setSelected(id);
    onSelectClient?.(id);
    setNotice("");
    setLaunchNotice("");
    if (panelRef.current?.getBoundingClientRect().top < 0)
      requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: "start", behavior: "instant" }));
  };
  const addButton = useRef(null);
  const codexLoginButton = useRef(null);
  function closeAdding() {
    setAdding(false);
    requestAnimationFrame(() => addButton.current?.focus());
  }
  function closeOAuth() {
    setOAuth(false);
    requestAnimationFrame(() => addButton.current?.focus());
  }
  const antigravitySelected = !nativeService && client.id === "antigravity";
  // Antigravity stores its login in the OS keyring, which a snapshot alone does not reread.
  useEffect(() => {
    let mounted = true, pending = false;
    const refresh = async (checkLogin = false) => {
      if (pending || document.hidden) return;
      pending = true;
      try { await api.call(checkLogin && antigravitySelected ? "antigravity-login-status" : "snapshot"); }
      catch { if (mounted) setNotice("状态读取失败，请点击刷新状态。"); }
      finally { pending = false; }
    };
    const tick = setInterval(() => {
      if (document.hasFocus()) refresh();
    }, 15000);
    const refreshOnFocus = () => refresh(true);
    window.addEventListener("focus", refreshOnFocus);
    refreshOnFocus();
    return () => {
      mounted = false;
      clearInterval(tick);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [antigravitySelected]);
  const run = (account, action, model) =>
    act("client-" + action, async () => {
      const r = await api.call(
        "client-launch",
        client.id,
        account.id,
        action,
        model,
      );
      if (r?.message) setNotice(r.message);
      return r;
    });
  const openDesktop = () => {
    setLaunchNotice("");
    return act("client-open-desktop", async () => {
      const result = await api.call("client-open-desktop", client.id);
      if (client.id === "codex") setLaunchNotice(result.message);
      else setNotice(result.message);
      return result;
    });
  };
  return (
    <>
      <div className="clients-toolbar page-action-bar">
        <div className="page-actions">
          <DialogButton icon={<RefreshCw />} busy={busy === "connections-refresh"}
            disabled={!!busy || state.connections.busy || !Object.values(state.connections.clients).some(c => c.enabled)}
            title="同步已开启的接入；跳过正在请求或有配置冲突的客户端"
            onClick={() => act("connections-refresh", async () => {
              setRefreshResult(null);
              const result = await api.call("connections-refresh");
              setRefreshResult(result);
              return result;
            })}>
            {busy === "connections-refresh" ? "正在同步接入…" : "同步全部接入"}
          </DialogButton>
        </div>
      </div>
      {state.connections.error && (
        <p role="alert" className="error-box">
          {state.connections.error}
        </p>
      )}
      {refreshResult && <div className="clients-refresh-result" role="status">
        <p>{refreshResult.message}</p>
        {refreshResult.skipped?.length > 0 && <ul>{refreshResult.skipped.map(item => <li key={item.id}>{item.name}：{item.reason}</li>)}</ul>}
      </div>}
      <div className="clients-layout">
        <nav className="client-list" aria-label="客户端列表">
          <div className="client-list-options ass-glass-nav">
            <GlassLens value={activeClient} orientation="vertical" optionSelector="[data-glass-nav-option]" />
            <h3 className="client-rail-title">已识别的客户端</h3>
            {recognized.map((c) => <ClientEntry key={c.id} client={c} {...{ activeClient }} onSelect={selectClient} />)}
            {!recognized.length && <p className="client-rail-empty">尚未识别到客户端</p>}
            {!!otherClients.length && <details className="more-clients" open={otherClients.some((c) => c.id === activeClient) || undefined}>
              <summary>更多客户端 <ChevronRight size={14} /></summary>
              {otherClients.map((c) => <ClientEntry key={c.id} client={c} {...{ activeClient }} onSelect={selectClient} />)}
            </details>}
            {nativeServices.map((s) => (
              <div
                className={"client-entry" + (selected === s.id ? " active" : "")}
                key={s.id}
              >
                <button
                  className="client-select"
                  data-glass-nav-option
                  aria-pressed={selected === s.id}
                  onClick={() => {
                    setSelected(s.id);
                    onSelectClient?.(s.id);
                    setNotice("");
                  }}
                >
                  {selected === s.id && <span data-glass-highlight aria-hidden="true" />}
                  <KeyRound size={19} />
                  <span>
                    <strong>{s.name}</strong>
                    <small>原生 Key 保管</small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              </div>
            ))}
            <button
              className="text-button native-key-add"
              onClick={() =>
                setNativeKey(state.officialServices.find((s) => s.nativeKey))
              }
            >
              <Plus size={14} />
              添加原生客户端 Key
            </button>
          </div>
        </nav>
        {nativeService ? (
          <NativeKeyAccounts
            service={nativeService}
            accounts={state.nativeAccounts.filter(
              (a) => a.vendorId === nativeService.id,
            )}
            {...{ state, act, busy }}
          />
        ) : client.wslOnly ? (
          <WslClientPanel {...{ client, state, act, busy, panelRef }} />
        ) : (
          <section
            ref={panelRef}
            className="client-panel"
            aria-label={client.name + " 账户管理"}
          >
            <header className="client-heading">
              <div className="client-heading-title">
                <h2>{client.name}</h2><ClientActivity {...{ client, state }} />
              </div>
              <div className="actions">
                <NativeLaunchActions {...{ client, busy, openDesktop }} openCli={() => act("antigravity-open-cli", async () => {
                  const result = await api.call("antigravity-open-cli");
                  setNotice("已打开 Antigravity CLI。");
                  return result;
                })} />
                <ActionMenu label={`${client.name} 客户端操作`} items={[
                  { label: "刷新状态", icon: RefreshCw, disabled: !!busy,
                    action: () => act("client-refresh", () => api.call("client-refresh", client.id)) },
                  ["codex", "claude"].includes(client.id) && onConversations && {
                    label: "查看保留的对话", icon: MessagesSquare, action: () => onConversations(client.id),
                  },
                ]} />
                {client.id === "codex" && <CodexDesktopLaunch desktop={client.desktop}
                  connection={state.connections.clients.codex} {...{ busy }} onLaunch={openDesktop} />}
                {client.id === "antigravity" && (() => {
                  const hook = state.antigravity?.hook || {};
                  const mcp = state.antigravity?.mcp || {};
                  const enabled = !!(hook.enabled && mcp.installed);
                  const partial = !enabled && !!(hook.enabled || mcp.installed);
                  const issue = mcp.error || hook.error || "";
                  const disabled = !!busy || !!issue;
                  const label = issue ? "接入异常" : enabled ? "接入已开启" : partial ? "部分接入" : "未接入";
                  return (
                    <div
                      className="connection-switch"
                      data-enabled={enabled || partial ? "true" : undefined}
                      data-error={issue ? "true" : undefined}
                      data-disabled={disabled ? "true" : undefined}
                    >
                      <span>{label}</span>
                      <button
                        className="connection-toggle"
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label="Antigravity ASS 接入"
                        disabled={disabled}
                        title={
                          issue ||
                          (enabled
                            ? "关闭 Antigravity 实时监控 Hook 与同窗口 MCP 桥接（保留其他已有配置）"
                            : "一键开启 Antigravity 实时监控 Hook 与同窗口 MCP 桥接（ass-router），保留个人账号与官方模型")
                        }
                        onClick={() =>
                          act(
                            "antigravity-connection-toggle",
                            () => api.call("antigravity-connection-toggle", !enabled),
                            !enabled
                              ? "已开启 Antigravity 接入（实时监控 Hook + 同窗口 MCP 桥接）"
                              : "已关闭 Antigravity 接入",
                          )
                        }
                      >
                        <span className="connection-pill-track" aria-hidden="true"><i /></span>
                      </button>
                    </div>
                  );
                })()}
                {!client.injectionUnsupported && !client.sessionInjectionOnly && <ConnectionPill {...{ client, state, busy, onManage }} />}
              </div>
            </header>
            <ConnectionStatus {...{ client, state }} />
            {launchNotice && <p className="codex-launch-result" role="status">{launchNotice}</p>}
            <ClientInjection key={"injection:" + client.id} {...{ client, state, act, busy, onManage }} />
            <header className="client-accounts-heading"><h3>官方账户 <span className="count">{client.accounts.length}</span></h3>
              {!client.nativeLoginOnly && <div className="actions">
                {client.id === "codex" && <DialogButton ref={codexLoginButton} icon={<LogIn aria-hidden="true" />}
                  onClick={() => { setNotice(""); setCodexLoginOpen(true); }}>登录 ChatGPT</DialogButton>}
                <DialogButton ref={addButton} icon={<Plus />} onClick={() => setAdding(true)}>添加账户</DialogButton>
              </div>}
              {antigravitySelected && client.launcher?.ready && <DialogButton disabled={!!busy} icon={<Plus />}
                onClick={() => setAddingAgy(true)}>添加 Google 账户</DialogButton>}
              {["kimi", "zcode"].includes(client.id) && <DialogButton className="client-icon-action" disabled={!!busy}
                aria-label={"登录 " + client.name + " 账户"} title="登录账户"
                icon={<LogIn aria-hidden="true" />}
                onClick={() => act("native-login-preview", async () => {
                  setLoggingIn(await api.call("native-login-preview", client.id));
                })} />}
            </header>
            {client.oauthHistoryError && <p className="error-box" role="alert">{client.oauthHistoryError}</p>}
            <div className="client-account-grid">
              {client.accounts.map((a) => (
                <AccountCard
                  key={a.id}
                  account={a}
                  {...{ client, state, act, busy, run, openProvider }}
                  editProvider={setEditor}
                  renameAgy={setRenamingAgy}
                  switchOAuth={(a) => act("oauth-switch-preview", async () => {
                    const preview = await api.call("oauth-switch-preview", client.id, a.oauthRecordId);
                    setSwitching({ ...preview, clientName: client.name });
                  })}
                />
              ))}
              {!client.accounts.length && (
                <div className="empty">
                  <KeyRound size={23} />
                  <p>
                    {antigravitySelected
                      ? client.credentialSources.some(source => source.status === "unreadable")
                        ? "暂时无法读取 Antigravity 登录状态。请点击刷新状态。"
                        : "未检测到 Google 登录。请添加 Google 账户，或在 Antigravity 中完成登录。"
                      : "暂无官方账户"}
                  </p>
                </div>
              )}
            </div>
            {antigravitySelected && <AntigravityPanel {...{ client, act, busy }} />}
            {client.id === "pi" && (
              <details className="pi-import">
                <summary>
                  从其他客户端导入 OAuth{" "}
                  <span className="count">
                    {state.harnesses.oauthSources.length}
                  </span>
                </summary>
                <p className="hint">
                  {state.harnesses.piOAuthProviders.length
                    ? "本机 pi 支持：" +
                      state.harnesses.piOAuthProviders
                        .map((p) => p.name)
                        .join("、")
                    : "未确认本机 pi 的 OAuth 能力，请选择 pi 程序后刷新。"}
                </p>
                {state.harnesses.oauthSources.map((s) => (
                  <div className="oauth-source" key={s.id}>
                    <div>
                      <strong>{s.label}</strong>
                      <small>
                        {!s.compatible && s.reason ? s.reason : s.provider + (s.expired ? ' · 需客户端刷新' : '')}
                      </small>
                    </div>
                    <DialogButton
                      disabled={!s.compatible || !!busy}
                      title={!s.compatible ? s.reason : s.warning}
                      onClick={() =>
                        act("pi-import", () =>
                          api.call("pi-import-oauth", s.id, s.label + " → pi"),
                        )
                      }
                    >
                      {s.compatible ? "导入到 pi" : "未确认兼容"}
                    </DialogButton>
                  </div>
                ))}
                <p className="hint">
                  当前支持 Codex、Claude Code、OpenCode → pi 单向导入；不支持 pi → OpenCode 或 OpenCode OAuth 历史切号。
                  导入会新建独立账户，不覆盖来源。仅核对格式，未验证刷新或订阅权益；两端共享 refresh grant，分别刷新或撤销可能使另一端失效。
                </p>
              </details>
            )}
            {notice && (
              <p className="client-notice" role="status">
                {notice}
              </p>
            )}
          </section>
        )}
      </div>
      <ConnectionService {...{ state, busy, onManage }} />
      {codexLoginOpen && <CodexLoginDialog
        onClose={() => setCodexLoginOpen(false)}
        onDone={(message) => { setCodexLoginOpen(false); setNotice(message); }}
        fallbackFocus={() => codexLoginButton.current} />}
      {switching && <OAuthSwitchDialog
        preview={switching}
        onClose={() => setSwitching(null)}
        onDone={(message) => { setSwitching(null); setNotice(message); }}
      />}
      {loggingIn && <NativeLoginDialog preview={loggingIn}
        onClose={() => setLoggingIn(null)}
        onDone={(message) => { setLoggingIn(null); setNotice(message); }} />}
      {addingAgy && <AntigravityAddDialog
        onClose={() => setAddingAgy(false)}
        onDone={() => { setAddingAgy(false); setNotice("完成 Google 登录后，ASS 会自动保存此账户。"); }} />}
      {renamingAgy && <AntigravityRenameDialog account={renamingAgy} onClose={() => setRenamingAgy(null)} />}
      {adding && (
        <AddAccount
          key={client.id}
          client={client}
          state={state}
          onClose={closeAdding}
          onOAuth={() => {
            setAdding(false);
            if (client.id === "codex") {
              setNotice("");
              setCodexLoginOpen(true);
            } else setOAuth(true);
          }}
        />
      )}
      {editor && (
        <OfficialApiForm
          client={client}
          profiles={[]}
          provider={editor}
          onClose={() => setEditor(null)}
        />
      )}
      {nativeKey && (
        <NativeKeyForm service={nativeKey} onClose={() => setNativeKey(null)} />
      )}
      {oauth && (
        <AccountForm
          client={client}
          onClose={closeOAuth}
          onSave={async (label, provider) => {
            await api.call("account-add", client.id, label, provider);
            await act("account-refresh", () => api.call("snapshot"));
          }}
        />
      )}
    </>
  );
}

function NativeLoginDialog({ preview, onClose, onDone }) {
  const [choice, setChoice] = useState(preview.selected);
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  return <Modal title={"登录 " + preview.clientName} className="oauth-switch-dialog"
    onClose={onClose} dismissible={!pending}
    fallbackFocus={() => document.querySelector('.client-accounts-heading button')}>
    <div className="native-login-options" role="group" aria-label="登录区域或供应商">
      {preview.choices.map((item) => <DialogButton key={item.id} primary={item.id === choice}
        aria-pressed={item.id === choice} disabled={pending} onClick={() => setChoice(item.id)}>{item.label}</DialogButton>)}
    </div>
    <p>请先结束客户端内的任务。登录会更新当前账户，可能调整默认模型；旧账户先保存，不自动重启客户端。</p>
    <details className="account-origin"><summary>登录位置</summary><code>{preview.target}</code></details>
    {error && <p className="error-box" role="alert">{error}</p>}
    <footer>
      <DialogButton disabled={pending} onClick={onClose} data-autofocus>取消</DialogButton>
      <DialogButton primary busy={pending} onClick={async () => {
        setPending(true); setError("");
        try { const result = await api.call("native-login-apply", preview.ticket, choice, true); onDone(result.message); }
        catch (e) { setError(e.message); }
        finally { setPending(false); }
      }}>{pending ? "打开中…" : "确定"}</DialogButton>
    </footer>
  </Modal>;
}

function OAuthSwitchDialog({ preview, onClose, onDone }) {
  const [pending, setPending] = useState(false), [error, setError] = useState(""), [mode, setMode] = useState("none");
  return <Modal title={"切换 " + preview.clientName + " 账户"} className="oauth-switch-dialog"
    onClose={onClose} dismissible={!pending}
    fallbackFocus={() => document.querySelector('.client-heading .action-menu button, .client-heading button[aria-label="刷新状态"]')}>
    <p>切换到 <strong>{preview.label}</strong>？当前登录与本地对话会保留。</p>
    {preview.harness === "antigravity" && <p>下次启动 AGY 时使用此账户。共用 Windows 凭据的 Antigravity App 和 IDE 也会读取这次选择。</p>}
    <ClientProcessChoice plan={preview.lifecycle} value={mode} onChange={setMode} disabled={pending} actionLabel="仅切换账户" />
    <details className="account-origin"><summary>目标凭据位置</summary><code>{preview.target}</code></details>
    {error && <p className="error-box" role="alert">{error}</p>}
    <footer>
      <DialogButton disabled={pending} onClick={onClose} data-autofocus>取消</DialogButton>
      <DialogButton primary busy={pending} onClick={async () => {
        setPending(true); setError("");
        try { const result = await api.call("oauth-switch-apply", preview.ticket, true, mode); onDone(result.message); }
        catch (e) { setError(e.message); }
        finally { setPending(false); }
      }}>{pending ? "切换中…" : "确定"}</DialogButton>
    </footer>
  </Modal>;
}

function AntigravityAddDialog({ onClose, onDone }) {
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  return <Modal title="添加 Antigravity Google 账户" className="oauth-switch-dialog"
    onClose={onClose} dismissible={!pending}
    fallbackFocus={() => document.querySelector(".client-accounts-heading button")}>
    <p>ASS 会先加密保存当前账户，再打开 AGY。若终端已经登录，请输入 <code>/logout</code>，然后在登录流程中选择要添加的 Google 账户。</p>
    <p>完成后，这个账户会出现在列表中。退出 AGY 后可以切换回之前保存的账户。</p>
    {error && <p className="error-box" role="alert">{error}</p>}
    <footer>
      <DialogButton disabled={pending} onClick={onClose} data-autofocus>取消</DialogButton>
      <DialogButton primary busy={pending} onClick={async () => {
        setPending(true); setError("");
        try { await api.call("antigravity-add-account"); onDone(); }
        catch (e) { setError(e.message); }
        finally { setPending(false); }
      }}>{pending ? "打开中…" : "打开 AGY 登录"}</DialogButton>
    </footer>
  </Modal>;
}

function AntigravityRenameDialog({ account, onClose }) {
  const [alias, setAlias] = useState(account.oauthAlias || "");
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  return <Modal title="Antigravity 账户备注" className="oauth-switch-dialog" onClose={onClose} dismissible={!pending}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      setPending(true); setError("");
      try { await api.call("antigravity-account-rename", account.oauthRecordId, alias); onClose(); }
      catch (e) { setError(e.message); }
      finally { setPending(false); }
    }}>
      <label className="field">本机显示名称
        <GlassTextField value={alias} onChange={(event) => setAlias(event.target.value)} disabled={pending}
          placeholder={account.label} maxLength={48} data-autofocus />
      </label>
      {error && <p className="error-box" role="alert">{error}</p>}
      <footer>
        <DialogButton disabled={pending} onClick={onClose}>取消</DialogButton>
        <DialogButton type="submit" primary busy={pending}>{pending ? "保存中…" : "保存"}</DialogButton>
      </footer>
    </form>
  </Modal>;
}
