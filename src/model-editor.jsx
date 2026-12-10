import React, { useState, useRef, useEffect, useId } from "react";
import { Loader2, RotateCcw, Settings2, ScanSearch, ChevronDown } from "./icons.jsx";
import { Field, Modal, protocols } from "./editors.jsx";
import { GlassButton } from "./vendor/liquid-glass/glass-button";
import { GlassTextField } from "./glass-text-field.jsx";
import { GlassSelect } from "./vendor/liquid-glass/glass-select";

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
const initialProtocols = Object.entries(protocols).map(([value, label]) => ({ value, label }));

export function ModelImageSwitch({ model, templateSupportsImages, disabled, onChange }) {
  const gpt = model.wireApi === "openai-responses" && model.model.split("/").at(-1).toLowerCase().startsWith("gpt");
  const checked = model.supportsImages ?? model.nativeSupportsImages ?? (gpt && templateSupportsImages);
  return (
    <label className="check-field small">
      <input type="checkbox" role="switch" aria-label={[model.model, "图片输入"].filter(Boolean).join(" ")}
        checked={!!checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      图片输入
    </label>
  );
}

function Stops({ selected }) {
  return (
    <div className="effort-stops">
      {efforts.map((e, i) => (
        <span key={e} className={selected.includes(e) ? "active" : ""}>
          <i />
          {e}
        </span>
      ))}
    </div>
  );
}
function ModelDetailSection({
  title,
  icon: Icon,
  open,
  onToggle,
  disabled,
  children,
}) {
  const id = useId();
  if (!title) return children;
  return (
    <section className="model-detail-section">
      <h3>
        <button
          type="button"
          className="model-section-toggle"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
          disabled={disabled}
        >
          <Icon size={17} aria-hidden="true" />
          <span>{title}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </h3>
      <div id={id} hidden={!open}>
        {children}
      </div>
    </section>
  );
}
export function ModelEditor({
  provider,
  model,
  onSave,
  onClose,
  className,
  capabilities,
  templateSupportsImages,
}) {
  const [section, setSection] = useState("configuration");
  const [draft, setDraft] = useState(() =>
    model
      ? structuredClone(model)
      : {
          model: "",
          displayName: "",
          wireApi: provider.wireApi || "openai-responses",
          contextWindow: 272000,
          contextSource: "输入模型名称后自动匹配",
          efforts: efforts.slice(0, 5),
          defaultEffort: "medium",
          maxOutputTokens: 131072,
          enabled: true,
        },
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [allowUltra, setAllowUltra] = useState(
      () => model?.efforts.includes("ultra") || false,
    );
  const pending = useRef(0);
  useEffect(() => () => { pending.current++; }, []);
  const dirty = !!model && JSON.stringify(draft) !== JSON.stringify(model);
  const gpt = draft.model.split("/").at(-1).toLowerCase().startsWith("gpt");
  const ceiling = gpt || allowUltra ? 5 : 4;
  const indexes = draft.efforts.map((e) => efforts.indexOf(e)),
    low = Math.min(...indexes),
    high = Math.max(...indexes);
  const set = (key, value) => { pending.current++; setError(''); setDraft((d) => ({ ...d, [key]: value })); };
  function selected(list) {
    if (!list.length) return;
    pending.current++;
    setDraft((d) => ({
      ...d,
      efforts: list,
      defaultEffort: list.includes(d.defaultEffort) ? d.defaultEffort : list[0],
    }));
  }
  function range(from, to) {
    selected(efforts.slice(from, to + 1));
  }
  async function reset() {
    if (!draft.model.trim()) return;
    const request = ++pending.current;
    try {
      const d = await window.ass.call("model-defaults", provider, draft.model);
      if (request === pending.current) {
        setDraft((old) => ({
          ...old,
          ...d,
          displayName: old.displayName || d.displayName,
        }));
        setAllowUltra(d.efforts.includes("ultra"));
      }
    } catch (e) {
      if (request === pending.current) setError(e.message);
    }
  }
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave({ ...draft, displayName: draft.displayName || draft.model });
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={model ? "模型详情" : "添加模型"}
      description={provider.name + (model ? " / " + model.model : "")}
      className={className + " model-glass-editor"}
      dismissible={!busy}
      onClose={onClose}
    >
      <ModelDetailSection
        title={capabilities ? "配置" : undefined}
        icon={Settings2}
        open={section === "configuration"}
        onToggle={() =>
          setSection(section === "configuration" ? null : "configuration")
        }
        disabled={busy}
      >
        <form onSubmit={save}>
          <div className="form-grid">
            <Field label="模型 ID">
              <GlassTextField
                required
                data-autofocus
                disabled={busy}
                clearable
                clearLabel="清除模型 ID"
                value={draft.model}
                onValueChange={(value) => set("model", value)}
                onBlur={() => {
                  if (!model) reset();
                }}
                placeholder="例如 xiaomi/mimo-x-pro-preview"
              />
            </Field>
            <Field label="显示名称">
              <GlassTextField
                disabled={busy}
                clearable
                clearLabel="清除显示名称"
                value={draft.displayName}
                onValueChange={(value) => set("displayName", value)}
              />
            </Field>
            <div className="field model-protocol-field">
              <GlassSelect
                label="初始接口（注入时自动检测）"
                options={initialProtocols}
                className="w-full model-protocol-select"
                tempo="quick"
                value={draft.wireApi}
                disabled={busy || provider.id === "official"}
                onValueChange={(value) => { if (value) set("wireApi", value); }}
              />
            </div>
            <Field label="最大输出 tokens（默认 128K）">
              <GlassTextField
                type="number"
                min="1024"
                max={draft.contextWindow}
                value={String(draft.maxOutputTokens)}
                onValueChange={(value) => set("maxOutputTokens", Number(value))}
              />
            </Field>
          </div>
          <div className="form-section">
            <ModelImageSwitch model={draft} templateSupportsImages={templateSupportsImages} disabled={busy}
              onChange={enabled => set("supportsImages", enabled)} />
          </div>
          <div className="form-section">
            <div className="section-heading">
              <h3>上下文窗口</h3>
              <button
                type="button"
                className="text-button"
                disabled={!draft.model}
                onClick={reset}
              >
                <RotateCcw size={13} />
                {provider.id === "official"
                  ? "恢复本机目录默认"
                  : "恢复模型默认值"}
              </button>
            </div>
            <div className="context-input">
              <GlassTextField
                className="max-w-[220px]"
                aria-label="上下文 tokens"
                type="number"
                min="4096"
                max="10000000"
                value={String(draft.contextWindow)}
                onValueChange={(value) => {
                  const contextWindow = Number(value);
                  pending.current++;
                  setDraft((d) => ({
                    ...d,
                    contextWindow,
                    maxOutputTokens: Math.min(d.maxOutputTokens, contextWindow || d.maxOutputTokens),
                    contextSource: "手动配置",
                  }));
                }}
              />
              <span>tokens</span>
            </div>
            <p className="hint">
              来源：{draft.contextSource}。默认规则不是上游能力承诺。
            </p>
          </div>
          <div className="form-section">
            <div className="section-heading">
              <h3>可选思维强度范围</h3>
              <span className="range-value">
                {efforts[low]} — {efforts[high]}
              </span>
            </div>
            <p className="hint">
              拖动两端选择进入 Codex 菜单的范围；实际支持以供应商响应为准。
            </p>
            <div className="range-control">
              <div className="range-rail">
                <i
                  style={{
                    left: (low / 5) * 100 + "%",
                    width: ((high - low) / 5) * 100 + "%",
                  }}
                />
              </div>
              <input
                type="range"
                min="0"
                max="5"
                step="1"
                value={low}
                aria-label="最低可选强度"
                aria-valuetext={efforts[low]}
                onChange={(e) =>
                  range(Math.min(Number(e.target.value), high), high)
                }
              />
              <input
                type="range"
                min="0"
                max="5"
                step="1"
                value={high}
                aria-label="最高可选强度"
                aria-valuetext={efforts[high]}
                onChange={(e) =>
                  range(
                    low,
                    Math.max(low, Math.min(Number(e.target.value), ceiling)),
                  )
                }
              />
            </div>
            <Stops selected={draft.efforts} />
            {!gpt && (
              <label className="check-field ultra-opt">
                <input
                  type="checkbox"
                  checked={allowUltra}
                  onChange={(e) => {
                    pending.current++;
                    setAllowUltra(e.target.checked);
                    if (!e.target.checked)
                      selected(
                        draft.efforts.filter((x) => x !== "ultra").length
                          ? draft.efforts.filter((x) => x !== "ultra")
                          : ["max"],
                      );
                  }}
                />
                允许非 GPT 模型使用 ultra（默认关闭，需上游支持）
              </label>
            )}
            <details className="effort-details">
              <summary>逐项选择（非连续范围）</summary>
              <div className="effort-options">
                {efforts.map((e, i) => (
                  <label
                    key={e}
                    className={draft.efforts.includes(e) ? "selected" : ""}
                  >
                    <input
                      type="checkbox"
                      aria-label={"启用 " + e}
                      disabled={i > ceiling}
                      checked={draft.efforts.includes(e)}
                      onChange={() =>
                        selected(
                          draft.efforts.includes(e)
                            ? draft.efforts.filter((x) => x !== e)
                            : efforts.filter(
                                (x) => draft.efforts.includes(x) || x === e,
                              ),
                        )
                      }
                    />
                    {e}
                  </label>
                ))}
              </div>
            </details>
            <div className="default-effort-heading">
              <label htmlFor="default-effort">默认思维强度</label>
              <strong>{draft.defaultEffort}</strong>
            </div>
            <input
              id="default-effort"
              className="single-range"
              type="range"
              min="0"
              max={draft.efforts.length - 1}
              step="1"
              value={Math.max(0, draft.efforts.indexOf(draft.defaultEffort))}
              aria-valuetext={draft.defaultEffort}
              onChange={(e) =>
                set("defaultEffort", draft.efforts[Number(e.target.value)])
              }
            />
          </div>
          <label className="check-field">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => set("enabled", e.target.checked)}
            />
            在模型菜单中启用
          </label>
          {error && <p className="error-box">{error}</p>}
          <footer>
            <GlassButton className="ass-glass-button" material="clear" tint={0.12} disabled={busy}
              onClick={(event) => event.currentTarget.closest("dialog").requestClose()}>
              取消
            </GlassButton>
            <GlassButton className="ass-glass-button ass-glass-primary" material="clear" tint={0.12}
              iconPosition="start" icon={busy ? <Loader2 className="spin" aria-hidden="true" /> : undefined}
              disabled={busy} type="submit">
              保存模型
            </GlassButton>
          </footer>
        </form>
      </ModelDetailSection>
      {capabilities && (
        <ModelDetailSection
          title="能力与检测"
          icon={ScanSearch}
          open={section === "capabilities"}
          onToggle={() =>
            setSection(section === "capabilities" ? null : "capabilities")
          }
          disabled={busy}
        >
          {dirty && (
            <p className="hint" role="status">
              修改尚未保存；检测仍使用已保存的 {model.model} 配置。
            </p>
          )}
          {capabilities}
        </ModelDetailSection>
      )}
    </Modal>
  );
}
