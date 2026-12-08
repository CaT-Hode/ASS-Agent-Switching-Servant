import React, { useEffect, useRef, useState } from "react";
import { DialogButton, Field, Modal } from "./editors.jsx";
import { GlassTextField } from "./glass-text-field.jsx";

export function CodexLoginDialog({ onClose, onDone, fallbackFocus }) {
  const [label, setLabel] = useState("");
  const [pending, setPending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef(null);

  useEffect(() => () => {
    const active = attempt.current;
    attempt.current = null;
    if (active && !active.cancelling) void window.ass.call("codex-login-cancel").catch(() => {});
  }, []);

  function finish(active) {
    if (attempt.current !== active || active.cancelling || !active.outcome) return;
    attempt.current = null;
    setPending(false);
    if (active.outcome.ok) onDone(active.outcome.message || "已保存 Codex 账户。");
    else setError(active.outcome.message || "Codex 登录失败，请重试。");
  }

  async function start(event) {
    event.preventDefault();
    if (attempt.current) return;
    const active = { cancelling: false, outcome: null };
    attempt.current = active;
    setError("");
    setPending(true);
    try {
      const result = await window.ass.call("codex-login-start", label.trim());
      active.outcome = { ok: true, message: result?.message };
    } catch (error) {
      active.outcome = { ok: false, message: error?.message };
    }
    finish(active);
  }

  async function cancel() {
    const active = attempt.current;
    if (!active) { onClose(); return; }
    if (active.cancelling) return;
    active.cancelling = true;
    setCancelling(true);
    try {
      await window.ass.call("codex-login-cancel");
      if (attempt.current !== active) return;
      attempt.current = null;
      onClose();
    } catch {
      if (attempt.current !== active) return;
      active.cancelling = false;
      setCancelling(false);
      if (active.outcome) finish(active);
      else setError("暂时无法取消授权，请重试。");
    }
  }

  return <Modal title="登录 ChatGPT 账户" className="oauth-switch-dialog"
    description="在系统浏览器选择要授权的 ChatGPT 账户。授权完成后，账户会保存在 ASS 中。"
    onClose={onClose} dismissible={!pending} fallbackFocus={fallbackFocus}>
    <form onSubmit={start}>
      <Field label="本机账户名称（选填）">
        <GlassTextField value={label} onValueChange={setLabel} maxLength={60} disabled={pending}
          placeholder="例如 工作账户" />
      </Field>
      {pending && <p className="hint" role="status">
        {cancelling ? "正在取消本次授权…" : "正在等待浏览器授权。请在浏览器确认账号，完成后返回 ASS。"}
      </p>}
      {error && <p className="error-box" role="alert">{error}</p>}
      <footer>
        <DialogButton type="button" disabled={cancelling} onClick={cancel}>
          {pending ? "取消授权" : "取消"}
        </DialogButton>
        <DialogButton type="submit" primary busy={pending}>
          {pending ? "等待授权…" : "在浏览器登录"}
        </DialogButton>
      </footer>
    </form>
  </Modal>;
}
