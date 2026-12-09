import React, { useEffect, useState } from "react";
import { ExternalLink } from "./icons.jsx";
import { AssRefreshButton } from "./ass-refresh-button.jsx";
import { ElapsedTime, QuotaResetTime } from "./diagnostic-time.jsx";
import { exactTime } from "./relative-time.mjs";
import { UsageMeter } from './usage-meter.jsx';
import { AccountPlan } from './account-profile.jsx';
import { GlassFormSelect } from './glass-form-select.jsx';
import { groupQuotaWindows, quotaAmounts, quotaAmountText } from './usage-view.mjs';
const api = window.ass;
export const quotaAccountCaption = (account) =>
  account.oauthAlias || account.profile?.fields?.find((field) => field.id === "email")?.value ||
  account.profile?.fields?.find((field) => field.id === "name")?.value || account.label;

export function useSupplierQuota(p, state) {
  const [loading, setLoading] = useState(false),
    [error, setError] = useState("");
  const clientId =
    p.id === "official"
      ? "codex"
      : p.id.startsWith("native-")
        ? p.id.slice(7)
        : null;
  const client = state.harnesses.clients.find((c) => c.id === clientId);
  const accounts =
    client?.accounts.filter(
      (a) => p.nativeAccountId
        ? a.id === p.nativeAccountId
        : a.kind !== "api" && (a.quota?.canRefresh || a.profile?.canRefresh),
    ) || [];
  const selected = state.preferences.quotaAccounts?.[p.id];
  const account =
    accounts.find((a) => a.id === selected) ||
    accounts.find((a) => a.id === client?.selected) ||
    accounts[0];
  const profile = clientId
    ? account?.quota || account?.profile
    : state.providerInfo?.[p.id];
  const consoleOnly = profile?.quotaMode === 'console';
  const balance =
    !clientId && !profile?.canRefresh && !consoleOnly ? state.balances[p.id] : null;
  const queryable = clientId
    ? !!(account?.quota?.canRefresh || account?.profile?.canRefresh)
    : p.hasKey && p.enabled !== false && profile?.balanceQueryable !== false;
  useEffect(() => {
    setError("");
    if (!queryable) return;
    let mounted = true;
    const refresh = async () => {
      if (document.hidden) return;
      setLoading(true);
      try {
        const result = await api.call("supplier-refresh", p.id, account?.id, true);
        if (mounted) setError(result?.ok === false ? result.message || "额度暂不可用" : "");
      } catch {
        if (mounted) setError("额度暂不可用");
      } finally {
        if (mounted) setLoading(false);
      }
    };
    refresh();
    const timer = setInterval(refresh, 5 * 60000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [
    p.id,
    queryable,
    account?.id,
    state.modelDirectoryRevisions?.[p.id],
  ]);
  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const result = await api.call("supplier-refresh", p.id, account?.id);
      if (result?.ok === false) setError(result.message || "额度查询失败");
    } catch {
      setError("额度查询失败");
    } finally {
      setLoading(false);
    }
  }
  return { clientId, client, account, accounts, profile, consoleOnly, balance, queryable, loading, error, setError, refresh };
}

export function SupplierQuotaRefresh({ name, quota, size = 26, className = "", ...glass }) {
  return quota.queryable && <AssRefreshButton
    {...glass}
    className={`supplier-quota-refresh ${className}`}
    size={size}
    iconSize={14}
    aria-label={name + " 刷新额度"}
    title="刷新额度"
    busy={quota.loading}
    onClick={quota.refresh}
  />;
}

export function SupplierQuota({ p, quota, accountInHeader, name = p.name, selectGlass, refreshGlass }) {
  const { className: triggerClassName, ...selectProps } = selectGlass || {};
  const { clientId, account, accounts, profile, consoleOnly, balance, queryable, loading, error, setError } = quota;
  const codexSubscription = p.id === "official";
  const infoLinks = profile?.infoLinks || [];
  const fields = profile?.fields || [];
  const quotas = fields.filter((f) => f.kind === "quota");
  const subscription = ["codex", "claude", "antigravity"].includes(clientId);
  const amounts = quotaAmounts(fields, clientId, !!profile?.remote);
  const rows = amounts.length ? amounts : balance?.ok ? balance.rows || [balance] : [];
  const time = profile?.updatedAt || balance?.time;
  const warning = !consoleOnly && (error || profile?.error || balance?.error);
  if (!account && !queryable && !time && !infoLinks.length) return null;
  return (
    <div className="supplier-quota" aria-label={name + " 额度"}>
      {!accountInHeader && <div className="supplier-quota-heading">
        {account && <AccountPlan account={account} clientId={codexSubscription ? "codex" : undefined} />}
        {accounts.length > 1 ? (
          <GlassFormSelect
            className="supplier-quota-select"
            label={name + " 额度账户"}
            value={account.id}
            fillFromCss={codexSubscription}
            {...selectProps}
            triggerClassName={triggerClassName}
            title={codexSubscription
              ? quotaAccountCaption(account) + "\n仅选择展示额度的账户，不切换客户端登录"
              : "仅选择展示额度的账户，不切换客户端登录"}
            options={accounts.map(a => ({ value: a.id, label: quotaAccountCaption(a) }))}
            onValueChange={async (value) => {
              try {
                await api.call("ui-preferences", {
                  quotaAccounts: { [p.id]: value },
                });
              } catch {
                setError("账户展示选择保存失败");
              }
            }}
          />
        ) : (
          <span
            className="quota-account"
            title={account ? quotaAccountCaption(account) : "当前接口返回的额度"}
          >
            {account
              ? quotaAccountCaption(account)
              : consoleOnly
                ? "OpenAI API"
              : quotas.length || rows.some((r) => r.unit === "%")
                ? "剩余额度"
                : "可用余额"}
          </span>
        )}
        <SupplierQuotaRefresh name={name} quota={quota} size={codexSubscription ? 32 : undefined} {...refreshGlass} />
      </div>}
      <div className="supplier-quota-content">
      {consoleOnly && <span className="muted tiny">{profile.note}</span>}
      {infoLinks.map((link) => (
        <button key={link.id} className="text-button" onClick={() => api.call('account-info-doc', link.id)}>
          {link.label}<ExternalLink size={12} />
        </button>
      ))}
      {!!quotas.length && (
        <div className="supplier-quota-groups">
          {(p.nativeAccountId || subscription ? groupQuotaWindows(quotas) : [["", quotas]]).map(([group, windows]) => (
            <div key={group} role={group ? "group" : undefined} aria-label={group || undefined}>
              {group ? <h3 className="quota-group-title">{group}</h3> : null}
              <div className="supplier-quota-windows">
                {windows.map((q) => (
                  <div
                    key={q.id}
                    title={q.resetsAt ? "重置：" + exactTime(q.resetsAt) : "未返回重置时间"}
                  >
                    <div>
                      <span>{q.label}</span>
                      <strong>
                        {q.remainingPercent.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}
                        % 剩余
                      </strong>
                    </div>
                    <UsageMeter
                      label={[name, group, q.label, "剩余额度"].filter(Boolean).join(" ")}
                      value={q.remainingPercent}
                      quota={q}
                    />
                    {subscription && <small className="muted">
                      {q.resetsAt ? <QuotaResetTime value={q.resetsAt} /> : "重置时间未知"}
                    </small>}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      {!!rows.length && (
        <div className="supplier-amount">
          {rows.map((r, i) => (
            <span key={r.id || i} title={r.unknown ? "接口未返回可确认的数值" : r.label}>
              {(p.nativeAccountId || r.quotaDetail) && <small>{r.label} </small>}
              {r.quotaDetail ? quotaAmountText(r) : <>{r.value} <small>{r.unit}</small></>}
            </span>
          ))}
        </div>
      )}
      {!consoleOnly && !quotas.length && !rows.length && (
        <span className="muted tiny">
          {!queryable && account
            ? account.message || "已检测到 OAuth 账户"
            : loading
              ? "查询中…"
              : warning
                ? "额度暂不可用"
                : time
                  ? "未返回额度"
                  : "尚未查询"}
        </span>
      )}
      </div>
      <div className="supplier-quota-time">
        {!accountInHeader && subscription && profile?.remote && profile.source && <span>{profile.source.replace(" · 上次查询", "")}</span>}
        {time && <ElapsedTime value={time} />}
        {warning && (
          <span className="danger" title={warning}>
            {time ? "刷新失败 · 保留上次" : "查询失败"}
          </span>
        )}
        {!warning && profile?.warning && <span className="muted" title={profile.warning}>更新成功 · 未保存</span>}
      </div>
    </div>
  );
}
