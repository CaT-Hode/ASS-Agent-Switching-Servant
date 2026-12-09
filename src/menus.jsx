import React, { lazy, Suspense, useLayoutEffect, useState } from "react";
import { Menu as MenuIcon } from "lucide-react";
import { AssButton } from "./ass-button.jsx";
import "./menus.css";

const GlassActionMenu = lazy(() => import("./glass-action-menu.jsx"));

export function ActionMenu({ label, items, disabled = false, triggerRef, compact = false, renderGlass = true, fillFromCss = false, onOpenChange, onOpenChangeComplete, className = "", "data-provider-glass": providerGlass }) {
  const actions = items.filter(Boolean);
  const [container, setContainer] = useState(null);
  const [host, setHost] = useState(null);

  useLayoutEffect(() => {
    setContainer(host?.closest("dialog, [aria-modal='true']") ?? null);
  }, [host]);

  if (!actions.length) return null;
  if (actions.length === 1) {
    const [{ label: actionLabel, icon: Icon, action, disabled: itemDisabled, danger }] = actions;
    return <AssButton ref={triggerRef} type="button" className={`button${danger ? " danger" : ""} ${className}`}
      renderGlass={renderGlass} data-provider-glass={providerGlass}
      aria-label={actionLabel} disabled={disabled || itemDisabled} onClick={event => action(event.currentTarget)}
      icon={Icon && <Icon size={15} aria-hidden="true" />}>{actionLabel}</AssButton>;
  }

  return <div className="action-menu" ref={setHost}>
    <Suspense fallback={<button type="button" className="icon-button" disabled aria-label={label}>
      <MenuIcon size={18} aria-hidden="true" />
    </button>}>
      <GlassActionMenu {...{ label, items: actions, disabled, triggerRef, container, compact, host, renderGlass, fillFromCss, onOpenChange, onOpenChangeComplete, className, providerGlass }} />
    </Suspense>
  </div>;
}
