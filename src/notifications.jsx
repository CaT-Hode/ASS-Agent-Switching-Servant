import React, { useSyncExternalStore } from "react";
import { createToaster, GlassToast, GlassToastTitle, GlassToaster } from "./vendor/liquid-glass/glass-toast";
import { glassNotificationRipple, subscribeGlassEffects } from "./vendor/liquid-glass/glass-effects";
import "./liquid-glass.css";
import "./notifications.css";

const toaster = createToaster({ duration: 7000 });
const labels = { less: "收起", clear: "清空", close: "关闭通知" };

export function notify({ message, error }) {
  if (typeof message !== "string" || !message.trim()) return;
  if (error) toaster.error(message);
  else toaster.success(message);
}

export function Notifications() {
  const gather = useSyncExternalStore(subscribeGlassEffects, glassNotificationRipple);
  return <GlassToaster toaster={toaster} side="bottom" align="end" offset={24} gather={gather}
    title="通知" aria-label="通知" labels={labels}>
    {() => <GlassToast className="ass-notification">
      <GlassToastTitle className="ass-notification-message" />
    </GlassToast>}
  </GlassToaster>;
}
