import React, { useId, useState } from "react";
import { Play } from "./icons.jsx";
import { DialogButton } from "./editors.jsx";

export function CodexDesktopLaunch({ desktop, connection, busy, onLaunch }) {
  const tooltipId = useId();
  const [hovered, setHovered] = useState(false), [focused, setFocused] = useState(false),
    [dismissed, setDismissed] = useState(false);
  const showTip = (hovered || focused) && !dismissed;
  const officialRelay = connection?.enabled && !connection.accountless;
  const opening = busy === "client-open-desktop";
  const unavailable = connection?.accountless && !connection.accountlessAvailable;
  return <div className="codex-desktop-launch" role="group" aria-label="启动 Codex 桌面端"
    onMouseEnter={() => { setHovered(true); setDismissed(false); }} onMouseLeave={() => setHovered(false)}
    onFocusCapture={() => { setFocused(true); setDismissed(false); }} onBlurCapture={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
    }} onKeyDown={(event) => { if (event.key === "Escape") setDismissed(true); }}>
    <DialogButton primary className="codex-launch-button" busy={opening}
      disabled={!!busy || unavailable} icon={<Play fill="currentColor" aria-hidden="true" />}
      aria-label={opening ? "正在打开 Codex…" : "通过 ASS 启动 Codex"}
      aria-describedby={tooltipId} onClick={onLaunch}>
      {opening ? "正在打开…" : "启动 Codex"}
    </DialogButton>
    <div id={tooltipId} role="tooltip" className="codex-launch-tooltip" hidden={!showTip}>
    <div className="codex-launch-copy">
      <h3>启动 Codex 桌面端</h3>
      <p>{officialRelay
        ? "通过 ASS 启动 Codex，启用本机额度中转，避免官方订阅额度耗尽时锁死三方模型输入。"
        : connection?.accountless
          ? "按已注入的无账号配置启动，模型推理使用供应商 API。"
          : "打开本机 Codex 桌面端。"}</p>
    </div>
    {unavailable && <p className="codex-launch-detection">请先同步无账号接入配置。</p>}
    {!desktop && <p className="codex-launch-detection">尚未识别到 Codex 桌面端；点击启动会重新识别，也可在客户端设置中指定安装目录。</p>}
    <p className="codex-launch-guidance">
      已有窗口会直接唤起；新接入配置需在任务结束后完全退出再启动，不会自动关闭任务。
    </p>
    </div>
  </div>;
}
