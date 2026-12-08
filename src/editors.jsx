import React, { useState, useRef, useLayoutEffect, useId } from "react";
import {
  X,
  Wallet,
} from "./icons.jsx";
import { GlassButton } from "./vendor/liquid-glass/glass-button";
import { followGlass } from "./vendor/liquid-glass/glass-layer";
import { glassIsFast } from "./vendor/liquid-glass/glass-effects";
import { GlassSegments } from "./glass-segments.jsx";
import { GlassFormSelect } from "./glass-form-select.jsx";
import { GlassTextField } from "./glass-text-field.jsx";
import { AssButton as DialogButton } from "./ass-button.jsx";
import { glassSurfaceSpring } from "./surface-motion.jsx";
import "./liquid-glass.css";
export { DialogButton };
export const protocols = {
  "openai-responses": "Responses",
  "openai-chat": "Chat Completions",
  anthropic: "Anthropic Messages",
};
export function Field({ label, hint, children }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {React.cloneElement(children, {
        id,
        "aria-describedby": hint ? id + "-hint" : undefined,
      })}
      {hint && <small id={id + "-hint"}>{hint}</small>}
    </div>
  );
}
export function Modal({
  title,
  description,
  onClose,
  children,
  dismissible = true,
  className = "wide",
  closeButton = true,
  fallbackFocus,
  anchorRef,
  animate = true,
}) {
  const titleId = useId();
  const descriptionId = useId();
  const ref = useRef(null),
    closing = useRef(false),
    outsidePointer = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current,
      previous = document.activeElement;
    el.showModal();
    function position() {
      if (!anchorRef?.current) return;
      const anchor = anchorRef.current.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      const left = Math.max(
        12,
        Math.min(anchor.right - bounds.width, innerWidth - bounds.width - 12),
      );
      const top =
        anchor.bottom + bounds.height + 8 <= innerHeight - 12
          ? anchor.bottom + 8
          : Math.max(12, anchor.top - bounds.height - 8);
      el.style.left = left + "px";
      el.style.top = top + "px";
    }
    position();
    const observer = anchorRef ? new ResizeObserver(position) : null;
    observer?.observe(el);
    if (anchorRef) window.addEventListener("resize", position);
    const fadeOnly = matchMedia("(prefers-reduced-motion: reduce)").matches ||
      (el.classList.contains("provider-card-dialog") && glassIsFast());
    const side = el.classList.contains("provider-side-dialog");
    const fade = animate ? el.animate([{ opacity: 0 }, { opacity: 1 }],
      { duration: fadeOnly ? 100 : 200, easing: "ease-out" }) : null;
    const settle = animate && !fadeOnly ? el.animate(
      [{ transform: side ? "translateX(12px)" : "scale(.92)" }, { transform: "none" }],
      { duration: side ? 180 : 600, easing: side ? "cubic-bezier(0.23,1,0.32,1)" : glassSurfaceSpring }) : null;
    if (settle) followGlass(el);
    el.querySelector("[data-autofocus],input,select")?.focus({
      preventScroll: true,
    });
    return () => {
      fade?.cancel();
      settle?.cancel();
      observer?.disconnect();
      window.removeEventListener("resize", position);
      if (el.open) el.close();
      const target =
        previous?.isConnected && previous !== document.body
          ? previous
          : fallbackFocus?.();
      target?.focus?.({ preventScroll: true });
    };
  }, []);
  function close() {
    if (!dismissible) return;
    if (closing.current) return;
    closing.current = true;
    if (!animate) {
      onClose();
      return;
    }
    const el = ref.current,
      current = getComputedStyle(el);
    const from = { opacity: current.opacity, transform: current.transform };
    el.getAnimations().forEach((a) => a.cancel());
    el.dataset.closing = "";
    const fadeOnly = matchMedia("(prefers-reduced-motion: reduce)").matches ||
      (el.classList.contains("provider-card-dialog") && glassIsFast());
    const offset = el.classList.contains("provider-side-dialog")
      ? "translateX(12px)"
      : "scale(.97)";
    el.animate(
      [
        from,
        {
          opacity: 0,
          transform: fadeOnly ? "none" : offset,
        },
      ],
      {
        duration: fadeOnly ? 80 : 150,
        easing: "cubic-bezier(0.23,1,0.32,1)",
        fill: "forwards",
      },
    )
      .finished.then(onClose)
      .catch(() => {});
    if (!fadeOnly) followGlass(el);
  }
  function outside(e) {
    if (e.target !== ref.current) return false;
    const r = ref.current.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  }
  return (
    <dialog
      ref={ref}
      className={"modal " + className}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onPointerDown={(e) => {
        outsidePointer.current =
          e.button === 0 && outside(e) ? e.pointerId : null;
      }}
      onPointerCancel={() => {
        outsidePointer.current = null;
      }}
      onPointerUp={(e) => {
        const dismiss = outsidePointer.current === e.pointerId && outside(e);
        outsidePointer.current = null;
        if (!dismiss) return;
        // Keep the modal in the top layer until its exit finishes. This click
        // must not fall through to the parent dialog or close two levels.
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
    >
      <header>
        <div>
          <h2 id={titleId}>{title}</h2>
          {description && <p id={descriptionId}>{description}</p>}
        </div>
        {closeButton && (
          <GlassButton
            type="button"
            className="ass-glass-button w-8 !px-0"
            material="clear"
            tint={0.12}
            size="sm"
            aria-label="关闭"
            disabled={!dismissible}
            onClick={close}
          >
            <X size={19} aria-hidden="true" />
          </GlassButton>
        )}
      </header>
      {children}
    </dialog>
  );
}
export function ProviderEditor({
  provider,
  initialPreset,
  presets = [],
  balancePresets = [],
  onSave,
  onClose,
  className,
}) {
  const [draft, setDraft] = useState(() =>
    provider
      ? {
          ...provider,
          apiKey: "",
          extraHeaders: undefined,
          balance: { preset: "auto", ...provider.balance },
        }
      : {
          name: "",
          baseUrl: "",
          wireApi: "openai-chat",
          brand: "generic",
          network: "system",
          apiKey: "",
          models: [],
          enabled: true,
          balance: {
            preset: "auto",
            path: "",
            field: "",
            unit: "",
            scale: 1,
            auth: "bearer",
          },
          ...initialPreset,
          id: undefined,
        },
  );
  const [tab, setTab] = useState("general"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const bal = (k, v) =>
    setDraft((d) => ({ ...d, balance: { ...d.balance, [k]: v } }));
  const preset = balancePresets.find((x) => x.id === draft.balance.preset);
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const { balance } = draft;
      await onSave(typeof balance.scale === "string"
        ? { ...draft, balance: { ...balance, scale: Number(balance.scale) } }
        : draft);
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        provider ? "供应商设置" : initialPreset ? "添加 API 账户" : "添加供应商"
      }
      description="连接、凭据与余额接口"
      className={className}
      onClose={onClose}
      dismissible={!busy}
    >
      <GlassSegments label="供应商设置" value={tab} onChange={setTab}
        className="provider-editor-tabs" items={[["general", "连接配置"], ["balance", "余额接口"]]} />
      <form onSubmit={save}>
        {tab === "general" ? (
          <>
            {!provider && (
              <Field label="供应商预设">
                <GlassFormSelect label="供应商预设"
                  defaultValue={initialPreset?.id || ""}
                  options={[{ value: '', label: '自定义供应商' }, ...presets.map(p => ({ value: p.id, label: p.name }))]}
                  onValueChange={value => {
                    const p = presets.find(x => x.id === value);
                    if (p) setDraft((d) => ({ ...d, ...p, id: undefined }));
                  }} />
              </Field>
            )}
            <div className="form-grid">
              <Field label="供应商名称">
                <GlassTextField
                  required
                  value={draft.name}
                  onChange={(e) => set("name", e.target.value)}
                />
              </Field>
              <Field label="默认协议">
                <GlassFormSelect label="默认协议"
                  value={draft.wireApi}
                  options={Object.entries(protocols).map(([value, label]) => ({ value, label }))}
                  onValueChange={value => set('wireApi', value)} />
              </Field>
            </div>
            <Field
              label="API 基础地址"
              hint="远程地址必须使用 HTTPS；更改域名后需重新填写 Key。"
            >
              <GlassTextField
                type="url"
                required
                value={draft.baseUrl}
                onChange={(e) => set("baseUrl", e.target.value)}
              />
            </Field>
            <Field
              label="API Key"
              hint={
                provider?.hasKey
                  ? "已有密钥，留空保持不变。保存后由 Windows 加密。"
                  : "仅在本机加密保存，不写入请求日志。"
              }
            >
              <GlassTextField
                type="password"
                autoComplete="off"
                value={draft.apiKey}
                placeholder={provider?.hasKey ? "•••••••• 已保存" : ""}
                onChange={(e) => set("apiKey", e.target.value)}
              />
            </Field>
            <div className="form-grid">
              <Field label="网络出口">
                <GlassFormSelect label="网络出口"
                  value={draft.network}
                  options={[
                    { value: 'system', label: '跟随系统代理' },
                    { value: 'direct', label: '直接连接' },
                    { value: 'direct-doh', label: '直接连接 · HTTPS DNS（仅此供应商）' },
                  ]}
                  onValueChange={value => set('network', value)} />
              </Field>
              <Field
                label="额外请求头（JSON，可选）"
                hint="留空保留现有头；填 {} 清除。"
              >
                <GlassTextField
                  placeholder={'{"X-Custom":"value"}'}
                  value={
                    typeof draft.extraHeaders === "string"
                      ? draft.extraHeaders
                      : ""
                  }
                  onChange={(e) =>
                    set("extraHeaders", e.target.value || undefined)
                  }
                />
              </Field>
            </div>
            <label className="check-field">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => set("enabled", e.target.checked)}
              />
              启用此供应商
            </label>
          </>
        ) : (
          <>
            <div className="info-box">
              <Wallet size={20} />
              <div>
                余额 / 用量预设
                <small>
                  全部使用当前供应商同源 GET 请求；不跨域、不跟随重定向。
                </small>
              </div>
            </div>
            <Field label="余额接口预设">
              <GlassFormSelect label="余额接口预设"
                value={draft.balance.preset}
                options={balancePresets.map(p => ({ value: p.id, label: p.name }))}
                onValueChange={value => {
                  const p = balancePresets.find(x => x.id === value);
                  set("balance", {
                    preset: p.id,
                    path: p.path,
                    field: p.field,
                    unit: p.unit,
                    scale: p.scale || 1,
                    auth: "bearer",
                  });
                }} />
            </Field>
            {preset?.description && (
              <p className="hint">{preset.description}</p>
            )}
            {draft.balance.preset !== "auto" && (
              <>
                <Field label="余额接口路径">
                  <GlassTextField
                    readOnly={draft.balance.preset !== "custom"}
                    value={draft.balance.path}
                    onChange={(e) => bal("path", e.target.value)}
                  />
                </Field>
                <Field
                  label="余额字段路径"
                  hint="自定义支持点号嵌套和数组索引，例如 data.balance。"
                >
                  <GlassTextField
                    readOnly={draft.balance.preset !== "custom"}
                    value={draft.balance.field}
                    onChange={(e) => bal("field", e.target.value)}
                  />
                </Field>
              </>
            )}
            {draft.balance.preset === "custom" && (
              <div className="form-grid">
                <Field label="显示币种 / 单位">
                  <GlassTextField
                    value={draft.balance.unit}
                    onChange={(e) => bal("unit", e.target.value)}
                  />
                </Field>
                <Field label="换算系数">
                  <GlassTextField
                    type="number"
                    step="any"
                    min="0.000000001"
                    value={String(draft.balance.scale ?? "")}
                    onValueChange={(value) => bal("scale", value)}
                  />
                </Field>
              </div>
            )}
            <Field label="余额接口认证">
              <GlassFormSelect label="余额接口认证"
                value={draft.balance.auth || "bearer"}
                options={[{ value: 'bearer', label: 'Authorization: Bearer（默认）' }, { value: 'x-api-key', label: 'x-api-key' }]}
                onValueChange={value => bal('auth', value)} />
            </Field>
          </>
        )}
        {error && <p className="error-box">{error}</p>}
        <footer>
          <DialogButton type="button" onClick={onClose}>
            取消
          </DialogButton>
          <DialogButton primary busy={busy} type="submit">
            保存供应商
          </DialogButton>
        </footer>
      </form>
    </Modal>
  );
}
