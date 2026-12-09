import React from "react";
import { Menu as MenuIcon } from "lucide-react";
import {
  GlassDropdownMenu,
  GlassDropdownMenuTrigger,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
} from "./vendor/liquid-glass/glass-dropdown-menu";
import "./liquid-glass.css";

export default function GlassActionMenu({ label, items, disabled = false, triggerRef, container, compact, host, renderGlass, fillFromCss, onOpenChange, onOpenChangeComplete, className, providerGlass }) {
  return <GlassDropdownMenu tempo="quick" {...{ onOpenChange, onOpenChangeComplete }}>
    <GlassDropdownMenuTrigger
      ref={triggerRef}
      className={(compact ? "icon-button ass-compact-menu-trigger ass-glass-menu-trigger" : "w-10 !px-0 ass-glass-menu-trigger") + " " + className}
      data-provider-glass={providerGlass}
      aria-label={label}
      title={label}
      disabled={disabled}
      renderGlass={renderGlass}
      data-glass-fill={fillFromCss ? "" : undefined}
    >
      <MenuIcon size={18} aria-hidden="true" />
    </GlassDropdownMenuTrigger>
    <GlassDropdownMenuContent container={container ?? undefined} align="end" className="ass-glass-menu-popup" aria-label={label}>
      {items.map(item => <GlassDropdownMenuItem
        key={item.label}
        value={item.label}
        label={item.label}
        disabled={item.disabled}
        destructive={item.danger}
        onSelect={() => item.action(host?.querySelector("button"))}
      >
        {item.icon && <item.icon size={15} aria-hidden="true" />}{item.label}
      </GlassDropdownMenuItem>)}
    </GlassDropdownMenuContent>
  </GlassDropdownMenu>;
}
