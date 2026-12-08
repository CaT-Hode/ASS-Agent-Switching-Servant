import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import {
  Network,
  Activity,
  ChevronRight,
  X,
  Monitor,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Play,
  Square,
} from "./icons.jsx";
import "./style.css";
import "./controls.css";
import "./polish.css";
import "./clients.css";
import "./sidebar.css";
import { useIconMotion } from "./icon-motion.jsx";
import { modelKey, ModelCheckButton } from "./model-inspection.jsx";
import { DiagnosticTime } from "./diagnostic-time.jsx";
import { Overview } from "./overview.jsx";
import { latestSnapshot } from "./state-snapshot.mjs";
import { transitionUI, Presence } from './surface-motion.jsx';
import { usageModelName } from './usage-view.mjs';
import { applyTheme, useSystemTheme } from "./theme.jsx";
import { InteractiveBrand } from "./interactive-brand.jsx";
import { AssLogo } from "./ass-logo.jsx";
import { RustChrome } from "./rust-chrome.jsx";
import { DiagnosticDetails } from "./diagnostic-details.jsx";
import { getRustFrontend, loadRustFrontend } from "./rust-frontend.mjs";
import "./theme.css";
import "./motion.css";
import "./disclosures.css";
import "./glass-controls.css";
const api = window.ass;
const Clients = lazy(() => import("./clients.jsx").then(({ Clients }) => ({ default: Clients })));
const Settings = lazy(() => import("./settings.jsx").then(({ Settings }) => ({ default: Settings })));
const UpdateBanner = lazy(() => import("./updates.jsx").then(({ UpdateBanner }) => ({ default: UpdateBanner })));
const ConnectionDialog = lazy(() => import("./connections.jsx").then(({ ConnectionDialog }) => ({ default: ConnectionDialog })));
const Conversations = lazy(() => import("./conversations.jsx").then((m) => ({ default: m.Conversations })));
const Providers = lazy(() => import("./providers.jsx").then((m) => ({ default: m.Providers })));
const RequestMonitor = lazy(() => import('./request-monitor.jsx').then(module => ({ default: module.RequestMonitor })));
const pageMotion = (from, to) => getRustFrontend()?.navigationMotion(from, to) || 'fade';
const date = (value) =>
  new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
function Button({
  children,
  primary = false,
  icon: Icon,
  busy = false,
  ...props
}) {
  return (
    <button
      className={"button" + (primary ? " primary" : "")}
      {...props}
      disabled={props.disabled || busy}
    >
      {busy ? (
        <Loader2 className="spin" size={16} />
      ) : Icon ? (
        <Icon size={16} />
      ) : null}
      {children}
    </button>
  );
}
function ProviderIcon({ p }) {
  return (
    <span
      className={"provider-icon " + (p.id === "official" ? "official" : "")}
    >
      <span>
        {p.id === "official" ? (
          <Network size={23} />
        ) : (
          p.name.slice(0, 1).toUpperCase()
        )}
      </span>
    </span>
  );
}
function RequestTable({ rows }) {
  return (
    <div className="request-table">
      <div className="table-head request-row">
        <span>时间</span>
        <span>模型</span>
        <span>来源</span>
        <span>状态</span>
        <span>耗时</span>
      </div>
      {!rows.length ? (
        <div className="empty">
          <Activity size={26} />
          <p>等待第一个请求</p>
        </div>
      ) : (
        rows.slice(0, 8).map((r, i) => (
          <div className="request-row" key={r.time + i}>
            <span className="muted mono">{date(r.time)}</span>
            <span className="ellipsis" title={r.model}>
              {usageModelName(r.model, r.client)}
            </span>
            <span className="muted">{r.source}</span>
            <span className={r.ok ? "success" : "danger"} title={r.diagnostic?.failure ?
              `${r.diagnostic.failure.label} · ${r.diagnostic.failure.code || ""} · 上游 HTTP ${r.httpStatus || "未收到"} · ASS 本地 HTTP ${r.status}` : r.error}>
              {r.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}{" "}
              <span className="ellipsis">{r.diagnostic?.failure?.label || (r.taskOk === false && r.httpOk ? `任务失败 · HTTP ${r.httpStatus}` : r.ok ? "成功" : r.status)}</span>
            </span>
            <span className="muted mono">{(r.ms / 1000).toFixed(2)} s</span>
          </div>
        ))
      )}
    </div>
  );
}
function Diagnostics({ state, providers, act, busy }) {
  const batch = state.diagnosticBatch;
  const results = new Map((batch?.entries || []).map((e) => [e.key, e]));
  const available = providers.flatMap((p) =>
    p.enabled !== false && (p.id === "official" ? state.authReady : p.hasKey)
      ? p.models.filter((m) => m.enabled !== false)
      : [],
  ).length;
  return (
    <>
      <div className="diagnostic-toolbar page-action-bar">
        <div>
          <h2>
            模型连接测试 <span className="count">{available}</span>
          </h2>
          <p className="muted">
            每个模型最多测试 30 秒，可单独取消。测试可能产生 API 费用。
          </p>
        </div>
        <div className="page-actions">{batch?.running ? (
          <Button
            icon={Square}
            disabled={batch.stopping}
            onClick={() =>
              act("diag-cancel", () => api.call("diagnose-cancel"))
            }
          >
            {batch.stopping ? "正在取消…" : "取消测试"}
          </Button>
        ) : (
          <Button
            icon={Play}
            primary
            disabled={!!busy || !available || state.connections.busy}
            onClick={() => act("diag-all", () => api.call("diagnose-all"))}
          >
            一键测试
          </Button>
        )}</div>
      </div>
      {state.diagnosticHistoryError && (
        <p className="danger" role="alert">
          {state.diagnosticHistoryError}
        </p>
      )}
      {!!batch?.entries.length && (
        <div className="diagnostic-progress" role="status" aria-live="polite">
          <div>
            <strong>
              {batch.restored ? "上次测试" : batch.running
                ? "测试中"
                : batch.cancelled
                  ? "测试已取消"
                  : "测试完成"}{" "}
              · {batch.completed} / {batch.total}
            </strong>
            <span>
              通过 {batch.passed} · 失败 {batch.failed} · 跳过 {batch.skipped}
              {batch.cancelled ? " · 取消 " + batch.cancelled : ""}
            </span>
          </div>
          <progress
            aria-label="一键测试进度"
            value={batch.completed}
            max={batch.total || 1}
          />
          {batch.startedAt && <DiagnosticTime result={{ time: batch.finishedAt || batch.startedAt }} />}
          {batch.interrupted && <small className="muted">上次关闭时测试未完成，可重新测试。</small>}
        </div>
      )}
      <div className="diagnostic-list">
        {providers.flatMap((p) =>
          p.models.map((m) => {
            const d = state.diagnostics[modelKey(p.id, m.model)];
            const entry = results.get(modelKey(p.id, m.model));
            const run =
              batch?.running ||
              !d ||
              !batch?.finishedAt ||
              d.time <= batch.finishedAt
                ? entry
                : null;
            const showResult =
              d && (!run || ["passed", "failed"].includes(run.status));
            return (
              <div className="diagnostic" key={modelKey(p.id, m.model)}>
                <ProviderIcon p={p} />
                <div className="diagnostic-content">
                  <h3>
                    {p.name} / {m.displayName}
                  </h3>
                  <p
                    className={
                      (run ? run.status === "failed" : d && !d.ok)
                        ? "danger"
                        : "muted"
                    }
                  >
                    {run?.message || d?.message || "尚未执行连接检测"}
                  </p>
                  {d && (
                    <small>
                      {showResult
                        ? `${d.model} · ${(d.ms / 1000).toFixed(2)} s · `
                        : ""}
                      <DiagnosticTime result={d} />
                    </small>
                  )}
                  {showResult && <DiagnosticDetails result={run?.failure && d.time < batch.startedAt ? run : d} />}
                  {!d && run?.failure && <DiagnosticDetails result={run} />}
                </div>
                <ModelCheckButton
                  provider={p}
                  model={m}
                  {...{ state, act, busy }}
                />
              </div>
            );
          }),
        )}
      </div>
      <div className="diagnostic-settings">
        <h2>本机状态</h2>
        <dl>
          <div>
            <dt>路由入口</dt>
            <dd className="mono">
              http://127.0.0.1:{state.service.port}/clients/ASS/v1
            </dd>
          </div>
          <div>
            <dt>Codex 接入</dt>
            <dd>{state.codex.attached ? "已接入 ASS" : "未接入"}</dd>
          </div>
          <div>
            <dt>TLS 校验</dt>
            <dd>已开启 · Windows 系统证书</dd>
          </div>
        </dl>
      </div>
      <section className="recent-section">
        <h2>最近请求</h2>
        <RequestTable rows={state.recent} />
      </section>
    </>
  );
}
function App() {
  useIconMotion();
  useSystemTheme();
  const [snapshot, setState] = useState(null),
    [view, setViewLocal] = useState("overview"),
    [clientTarget, setClientTargetLocal] = useState("codex"),
    [busy, setBusy] = useState(""),
    [toast, setToast] = useState(null);
  const [requestActivity, setRequestActivity] = useState(null);
  const [frontend, setFrontend] = useState(getRustFrontend);
  const [frontendError, setFrontendError] = useState("");
  const [settingsSection, setSettingsSection] = useState('general');
  const state = useMemo(() => {
    if (!snapshot || !requestActivity || requestActivity.sequence <= snapshot.sequence) return snapshot;
    const { clients, active, recent, requestRevision } = requestActivity;
    return { ...snapshot, recent, requestRevision, service: { ...snapshot.service, active },
      connections: { ...snapshot.connections, clients: Object.fromEntries(
        Object.entries(snapshot.connections.clients).map(([id, status]) => [id, { ...status, active: clients[id] ?? status.active }])) } };
  }, [snapshot, requestActivity]);
  const theme = state?.preferences.theme;
  useLayoutEffect(() => {
    if (theme && document.documentElement.dataset.theme !== theme) applyTheme(theme);
  }, [theme]);
  const [connectionRequest, setConnectionRequest] = useState(null);
  const [providerDetail, setProviderDetail] = useState(null);
  const [conversationTarget, setConversationTarget] = useState(null);
  const [usageConversationTarget, setUsageConversationTarget] = useState(null);
  const viewTarget = useRef('overview');
  const shownView = useRef('overview');
  const resumedScroll = useRef(null);
  const canPark = ['overview', 'diagnostics'].includes(view) ||
    (view === 'settings' && ['general', 'widget', 'updates'].includes(settingsSection));
  function remember(input) {
    api
      .call("ui-preferences", input)
      .catch((e) =>
        setToast({ error: true, message: "设置保存失败：" + e.message }),
      );
  }
  function setView(next) {
    if (viewTarget.current !== next || providerDetail) {
      viewTarget.current = next;
      const direction = next === shownView.current && providerDetail ? 'back' : pageMotion(shownView.current, next);
      transitionUI(() => { setProviderDetail(null); setViewLocal(next); shownView.current = next; }, { direction });
    }
    remember({ view: next });
  }
  function setClientTarget(next) {
    setClientTargetLocal(next);
    remember({ client: next });
  }
  function setProviderTarget(next) {
    remember({ provider: next });
  }
  function openProvider(id) {
    setProviderTarget(id);
    viewTarget.current = 'providers';
    setViewLocal('providers');
    setProviderDetail(id);
    shownView.current = 'providers';
    remember({ view: 'providers' });
  }
  useEffect(
    () =>
      api?.onManage((request) => {
        setView("clients");
        setConnectionRequest((previous) => previous || request);
      }),
    [],
  );
  useEffect(() => {
    if (!state) return;
    window.scrollTo({ top: resumedScroll.current ?? 0, behavior: "instant" });
    resumedScroll.current = null;
  }, [!!state, view, settingsSection]);
  useEffect(() => {
    if (!api || !canPark || busy || connectionRequest) return;
    let timer;
    const stop = api.onWindowState(next => {
      clearTimeout(timer);
      if (!next.visible && !next.minimized) {
        timer = setTimeout(() => {
          if (!document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) {
            void api.call('window-park', { view, settingsSection, scrollTop: window.scrollY }).catch(() => {});
          }
        }, 1200);
      }
    });
    return () => { stop();clearTimeout(timer); };
  }, [canPark, busy, connectionRequest, view, settingsSection]);
  useEffect(() => {
    if (!api) return;
    loadRustFrontend().then(setFrontend, error => setFrontendError(error.message));
    api
      .call("snapshot")
      .then((next) => {
        const resume = next.resumeWindow;
        const firstView = resume?.view || 'overview';
        resumedScroll.current = resume?.scrollTop ?? null;
        setState((current) => latestSnapshot(current, next));
        setViewLocal(firstView);
        if (resume?.settingsSection) setSettingsSection(resume.settingsSection);
        shownView.current = viewTarget.current = firstView;
        setClientTargetLocal(next.preferences.client);
      })
      .catch((e) => setToast({ error: true, message: e.message }));
    const unsubscribe = api.subscribe((next) => setState((current) => latestSnapshot(current, next)));
    const unsubscribeActivity = api.onRequestActivity(setRequestActivity);
    const unsubscribeError = api.onStateError((message) => setToast({ error: true, message }));
    return () => { unsubscribe(); unsubscribeActivity(); unsubscribeError(); };
  }, []);
  useEffect(() => {
    if (toast) {
      const id = setTimeout(() => setToast(null), 7000);
      return () => clearTimeout(id);
    }
  }, [toast]);
  async function act(key, fn, success, blocking = true) {
    if (blocking) setBusy(key);
    try {
      const r = await fn();
      if (r?.ok === false) setToast({ error: true, message: r.message });
      else if (success) setToast({ message: success });
      else if (key === "import" && r)
        setToast({
          message: `已导入 ${r.providers} 个供应商、${r.models} 个模型`,
        });
      const next = await api.call("snapshot");
      setState((current) => latestSnapshot(current, next));
      return r;
    } catch (e) {
      setToast({
        error: true,
        message: e.message.replace(
          /^Error invoking remote method '[^']+': Error: /,
          "",
        ),
      });
    } finally {
      if (blocking) setBusy("");
    }
  }
  if (!api)
    return (
      <div className="loading">
        <Monitor size={32} />
        <h2>请从 ASS 桌面应用打开</h2>
        <p>此界面通过本机桌面通道管理路由，不提供网页管理入口。</p>
      </div>
    );
  if (frontendError)
    return (
      <div className="loading" role="alert">
        <AlertCircle size={26} />
        <h2>ASS 界面组件加载失败</h2>
        <p>{frontendError}</p>
      </div>
    );
  if (!state || !frontend)
    return (
      <div className="loading">
        <Loader2 className="spin" />
        <p>正在加载本机路由…</p>
      </div>
    );
  const officialSource = state.modelSources?.find(source => source.id === 'official');
  const providers = officialSource ? [officialSource, ...state.providers] : state.providers;
  const title = frontend.navigationLabel(view);
  const brand = <InteractiveBrand>
    <AssLogo interactive />
    <div><div className="brand-title"><strong className="brand-wordmark" aria-label="ASS"><span className="brand-letter" data-letter="A">A</span><span className="brand-letter" data-letter="S">S</span><span className="brand-letter" data-letter="S">S</span></strong>
      <span className="version-button" title={`ASS v${state.version}`}>
        {state.updates.available && <span className="update-dot" />}<span className="brand-version-label" data-version={`v${state.version}`}>v{state.version}</span>
      </span>
    </div><small>AI 路由</small></div>
  </InteractiveBrand>;
  return (
    <div
      className="app-shell"
      data-window-chrome={api.windowChrome || undefined}
      data-input="keyboard"
      onPointerDownCapture={(e) => {
        e.currentTarget.dataset.input = "pointer";
      }}
      onPointerMoveCapture={(e) => {
        if (e.pointerType === "mouse")
          e.currentTarget.dataset.input = "pointer";
      }}
      onKeyDownCapture={(e) => {
        e.currentTarget.dataset.input = "keyboard";
      }}
    >
      <RustChrome runtime={frontend} windowChrome={!!api.windowChrome} brand={brand} view={view} service={state.service}
        onNavigate={id => {
          if (id === 'conversations' && view !== id) setUsageConversationTarget(null);
          setView(id);
        }}
        onManage={() => setView('clients')}
        onError={message => setToast({ error: true, message })} />
      <main>
        <h1 className="page-heading-accessible">{title}</h1>
        {state.startupError && (
          <div className="error-box">{state.startupError}</div>
        )}
        {state.nativeScanError && <div role="status" className="error-box">{state.nativeScanError}</div>}
        {view !== "settings" && state.updates.notify && (
          <Suspense fallback={null}>
          <UpdateBanner
            updates={state.updates}
            act={act}
            onView={() => { setSettingsSection('updates'); setView('settings'); }}
          />
          </Suspense>
        )}
        <div className="page-content">{view === "overview" ? (
          <Overview
            {...{ state, act, setView, setClientTarget }}
            onOpenUsageConversation={target => {
              setUsageConversationTarget(target);
              setView("conversations");
            }}
          />
        ) : view === 'monitor' ? (
          <Suspense fallback={<div className="empty"><Loader2 className="spin" /><p>读取请求监控…</p></div>}>
            <RequestMonitor state={state} onPreferences={requestMonitor => remember({ requestMonitor })} />
          </Suspense>
        ) : view === "providers" ? (
          <Suspense fallback={<div className="empty"><Loader2 className="spin" /><p>读取供应商与模型…</p></div>}>
            <Providers
              {...{ state, providers, act, busy }}
              activeProvider={providerDetail}
              onOpenProvider={(id) => {
                setProviderTarget(id);
                setProviderDetail(id);
              }}
              onBack={() => setProviderDetail(null)}
            />
          </Suspense>
        ) : view === "clients" ? (
          <Suspense fallback={<div className="empty" role="status">读取客户端与账户…</div>}>
          <Clients
            {...{ state, act, busy }}
            onManage={setConnectionRequest}
            initialClient={clientTarget}
            onSelectClient={setClientTarget}
            openProvider={openProvider}
            onConversations={(id) => {
              setUsageConversationTarget(null);
              setConversationTarget(id);
              setView("conversations");
            }}
          />
          </Suspense>
        ) : view === "conversations" ? (
          <Suspense fallback={<div className="empty"><Loader2 className="spin" /><p>读取对话管理…</p></div>}>
            <Conversations state={state} initialHarness={conversationTarget} initialSelection={usageConversationTarget}
              onNotify={(message, error = false) => setToast({ message, error })}
              onClient={(id) => { setClientTarget(id); setView("clients"); }} />
          </Suspense>
        ) : view === "settings" ? (
          <Suspense fallback={<div className="empty" role="status">读取设置…</div>}>
          <Settings {...{ state, act, busy, remember }} section={settingsSection} setSection={setSettingsSection} />
          </Suspense>
        ) : (
          <Diagnostics {...{ state, providers, act, busy }} />
        )}</div>
      </main>
      {connectionRequest && (
        <Suspense fallback={null}>
        <ConnectionDialog
          state={state}
          request={connectionRequest}
          onClose={() => setConnectionRequest(null)}
          onComplete={(message, error = false) => {
            setToast({ message, error });
            api
              .call("snapshot")
              .then((next) => setState((current) => latestSnapshot(current, next)))
              .catch(() => {});
          }}
        />
        </Suspense>
      )}
      <Presence show={!!toast}>
      {toast && (
        <div role="status" aria-live={toast.error ? "assertive" : "polite"} aria-atomic="true" className={"toast " + (toast.error ? "error" : "")}>
          {toast.error ? <AlertCircle size={18} /> : <CheckCircle2 size={18} />}
          <span>{toast.message}</span>
          <button onClick={() => setToast(null)} aria-label="关闭通知">
            <X size={16} />
          </button>
        </div>
      )}
      </Presence>
    </div>
  );
}
createRoot(document.getElementById("root")).render(<App />);
