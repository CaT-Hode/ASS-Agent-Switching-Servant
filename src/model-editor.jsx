import React, { useState, useRef, useEffect, useId } from "react";
import { Loader2, RotateCcw, Settings2, ScanSearch, ChevronDown } from "./icons.jsx";
import { Field, Modal, protocols } from "./editors.jsx";
import { GlassButton } from "./vendor/liquid-glass/glass-button";
import { GlassTextField } from "./glass-text-field.jsx";
import { GlassSelect } from "./vendor/liquid-glass/glass-select";
import { GlassCheckbox } from "./glass-checkbox.jsx";
import { GlassSwitch } from "./glass-switch.jsx";
import { isDecisionModel } from "../core/decision.mjs";

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
const initialProtocols = Object.entries(protocols).map(([value, label]) => ({ value, label }));
export const generationDefaults = {
  contextWindow: 272000,
  contextSource: "输入模型名称后自动匹配",
  efforts: efforts.slice(0, 5),
  defaultEffort: "medium",
  maxOutputTokens: 131072,
};

export function protocolForId(provider, id, directory, previous) {
  const metadata = directory?.models.find(m => m.model === id.trim());
  if (isDecisionModel(provider, id, metadata)) return "systemone";
  if (previous && previous !== "systemone") return previous;
  return provider.wireApi || "openai-responses";
}
const thinkingModes = [
  { value: "auto", label: "自动匹配（Claude 4.6+ 自适应 / 旧版 budget）" },
  { value: "adaptive", label: "Adaptive + Effort" },
  { value: "budget", label: "显式 thinking.budget_tokens" },
  { value: "effort-only", label: "仅传 output_config.effort" },
  { value: "off", label: "关闭思考参数" },
];
const rectifierModes = [
  { value: "auto", label: "自动清洗无效/缺失签名（推荐）" },
  { value: "strip", label: "始终移除历史 thinking 块" },
  { value: "off", label: "关闭整流（原样保留）" },
];
const promptCacheModes = [
  { value: "auto", label: "自动注入 ephemeral 缓存断点（推荐）" },
  { value: "off", label: "关闭 Prompt Cache 注入" },
];
const reasoningReplayModes = [
  { value: "auto", label: "自动（DeepSeek/Kimi/Qwen 推理模型回传）" },
  { value: "always", label: "始终回传 reasoning_content" },
  { value: "never", label: "不回传历史思考内容" },
];

export function ModelImageSwitch({ model, templateSupportsImages, disabled, onChange }) {
  const gpt = model.wireApi === "openai-responses" && model.model.split("/").at(-1).toLowerCase().startsWith("gpt");
  const checked = model.supportsImages ?? model.nativeSupportsImages ?? (gpt && templateSupportsImages);
  return <GlassSwitch className="model-image-switch" size="sm" visibleLabel label="图片输入"
    checked={!!checked} disabled={disabled} onChange={onChange} />;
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
  directory,
}) {
  const [section, setSection] = useState("configuration");
  const [draft, setDraft] = useState(() =>
    model
      ? structuredClone(model)
      : {
          model: "",
          displayName: "",
          wireApi: provider.wireApi || "openai-responses",
          ...generationDefaults,
          enabled: true,
        },
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [extraBodyText, setExtraBodyText] = useState(() =>
      model?.extraBody ? JSON.stringify(model.extraBody, null, 2) : "",
    ),
    [stripFieldsText, setStripFieldsText] = useState(() =>
      Array.isArray(model?.stripFields) ? model.stripFields.join(", ") : "",
    ),
    [allowUltra, setAllowUltra] = useState(
      () => model?.efforts?.includes("ultra") || false,
    );
  const pending = useRef(0);
  const previousProtocol = useRef(model?.wireApi === "systemone" ? provider.wireApi : draft.wireApi);
  const manualProtocol = useRef(false);
  useEffect(() => () => { pending.current++; }, []);
  const dirty = !!model && JSON.stringify(draft) !== JSON.stringify(model);
  const gpt = draft.model.split("/").at(-1).toLowerCase().startsWith("gpt");
  const ceiling = gpt || allowUltra ? 5 : 4;
  const decision = draft.wireApi === "systemone";
  const indexes = (draft.efforts || generationDefaults.efforts).map((e) => efforts.indexOf(e)),
    low = Math.min(...indexes),
    high = Math.max(...indexes);
  const set = (key, value) => { pending.current++; setError(''); setDraft((d) => ({ ...d, [key]: value })); };
  function selectProtocol(wireApi) {
    if (!wireApi) return;
    if (!decision) previousProtocol.current = draft.wireApi;
    pending.current++;
    manualProtocol.current = true;
    setError("");
    setDraft(d => ({ ...generationDefaults, ...d, wireApi }));
  }
  function changeId(id) {
    pending.current++;
    setError("");
    const wireApi = manualProtocol.current ? draft.wireApi
      : protocolForId(provider, id, directory, draft.wireApi);
    setDraft(d => ({ ...generationDefaults, ...d, model: id, wireApi,
      displayName: d.displayName === d.model ? "" : d.displayName }));
  }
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
          enabled: old.enabled,
          wireApi: manualProtocol.current ? old.wireApi : d.wireApi,
          displayName: old.displayName || d.displayName,
        }));
        setAllowUltra(d.efforts?.includes("ultra") || false);
      }
    } catch (e) {
      if (request === pending.current) setError(e.message);
    }
  }
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave({
        ...draft,
        displayName: draft.displayName || draft.model,
        extraBody: extraBodyText.trim() || undefined,
        stripFields: stripFieldsText.trim() || undefined,
      });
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
                onValueChange={changeId}
                onBlur={() => {
                  if (!model && !decision) reset();
                }}
                placeholder={decision ? "例如 bocha/bocha-jev-v1" : "例如 xiaomi/mimo-x-pro-preview"}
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
                label="请求协议"
                options={initialProtocols}
                className="w-full model-protocol-select"
                tempo="quick"
                value={draft.wireApi}
                disabled={busy || provider.id === "official"}
                onValueChange={selectProtocol}
              />
            </div>
            {decision ? <Field label="上游请求地址" hint="可填站内路径或完整 HTTPS 地址。留空继承供应商的决策接口。">
              <GlassTextField value={draft.requestPath || ""} disabled={busy}
                placeholder={provider.protocolPaths?.systemone || "/v1/systemone"}
                onValueChange={value => set("requestPath", value)} />
            </Field> : <Field label="最大输出 tokens（默认 128K）">
              <GlassTextField
                type="number"
                min="1024"
                max={draft.contextWindow}
                value={String(draft.maxOutputTokens)}
                onValueChange={(value) => set("maxOutputTokens", Number(value))}
              />
            </Field>}
          </div>
          <div className="form-section model-switches">
            {provider.id !== "official" && <GlassSwitch size="sm" visibleLabel label="决策模型"
              checked={decision} disabled={busy}
              onChange={enabled => selectProtocol(enabled ? "systemone" :
                previousProtocol.current && previousProtocol.current !== "systemone" ? previousProtocol.current : "openai-chat")} />}
            {!decision && <ModelImageSwitch model={draft} templateSupportsImages={templateSupportsImages} disabled={busy}
              onChange={enabled => set("supportsImages", enabled)} />}
          </div>
          {decision ? <div className="form-section">
            <h3>本机调用路径</h3>
            <code className="decision-route">POST /clients/ASS/harness/{provider.id}/v1/systemone</code>
            <p className="hint">提交上下文 state 和问题 questions，从 answers 读取选择、评分或判断概率。</p>
          </div> : <>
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
              <GlassCheckbox className="ultra-opt" label="允许非 GPT 模型使用 ultra（默认关闭，需上游支持）"
                checked={allowUltra} onChange={checked => {
                  pending.current++;
                  setAllowUltra(checked);
                  if (!checked)
                    selected(
                      draft.efforts.filter((x) => x !== "ultra").length
                        ? draft.efforts.filter((x) => x !== "ultra")
                        : ["max"],
                    );
                }} />
            )}
            <details className="effort-details">
              <summary>逐项选择（非连续范围）</summary>
              <div className="effort-options">
                {efforts.map((e, i) => (
                  <GlassCheckbox key={e} className={draft.efforts.includes(e) ? "selected" : ""}
                    label={e} disabled={i > ceiling} checked={draft.efforts.includes(e)}
                    onChange={() =>
                      selected(
                        draft.efforts.includes(e)
                          ? draft.efforts.filter((x) => x !== e)
                          : efforts.filter(
                              (x) => draft.efforts.includes(x) || x === e,
                            ),
                      )
                    } />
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
          {provider.id !== "official" && (
            <details className="effort-details">
              <summary>协议转换高级选项（思考 / 缓存 / 参数覆写）</summary>
              <div className="form-grid" style={{ marginTop: 10 }}>
                <div className="field">
                  <GlassSelect
                    label="思考/推理转换模式"
                    options={thinkingModes}
                    className="w-full"
                    tempo="quick"
                    value={draft.thinkingMode || "auto"}
                    disabled={busy}
                    onValueChange={(value) => { if (value) set("thinkingMode", value); }}
                  />
                </div>
                <div className="field">
                  <GlassSelect
                    label="Claude 思考签名整流"
                    options={rectifierModes}
                    className="w-full"
                    tempo="quick"
                    value={draft.thinkingRectifier || "auto"}
                    disabled={busy}
                    onValueChange={(value) => { if (value) set("thinkingRectifier", value); }}
                  />
                </div>
                <div className="field">
                  <GlassSelect
                    label="Anthropic Prompt Cache"
                    options={promptCacheModes}
                    className="w-full"
                    tempo="quick"
                    value={draft.promptCache || "auto"}
                    disabled={busy}
                    onValueChange={(value) => { if (value) set("promptCache", value); }}
                  />
                </div>
                <div className="field">
                  <GlassSelect
                    label="Chat 历史思考回传"
                    options={reasoningReplayModes}
                    className="w-full"
                    tempo="quick"
                    value={draft.reasoningReplay || "auto"}
                    disabled={busy}
                    onValueChange={(value) => { if (value) set("reasoningReplay", value); }}
                  />
                </div>
              </div>
              <GlassCheckbox className="check-field parse-think-tags-check"
                label="自动解析 Chat 正文中的 <think>…</think> 标签为思考块"
                checked={draft.parseThinkTags !== false} disabled={busy}
                onChange={checked => set("parseThinkTags", checked)} />
              <div className="form-grid" style={{ marginTop: 8 }}>
                <Field label="额外请求体（JSON，可选）" hint='例如 {"enable_thinking":true}'>
                  <GlassTextField
                    disabled={busy}
                    placeholder='{"enable_thinking":true}'
                    value={extraBodyText}
                    onValueChange={(value) => { setError(""); setExtraBodyText(value); }}
                  />
                </Field>
                <Field label="禁用请求字段（逗号分隔，可选）" hint="例如 temperature, parallel_tool_calls">
                  <GlassTextField
                    disabled={busy}
                    placeholder="temperature, parallel_tool_calls"
                    value={stripFieldsText}
                    onValueChange={(value) => { setError(""); setStripFieldsText(value); }}
                  />
                </Field>
              </div>
            </details>
          )}
          </>}
          <GlassCheckbox className="check-field" label="启用模型"
            checked={draft.enabled} onChange={checked => set("enabled", checked)} />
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
