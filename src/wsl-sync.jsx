import React, { useState } from 'react';
import { RefreshCw } from './icons.jsx';
import { GlassFormSelect } from './glass-form-select.jsx';
import { GlassCheckbox } from './glass-checkbox.jsx';
import { GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupSeparator } from './vendor/liquid-glass/glass-button-group';
import './liquid-glass.css';
const api = window.ass;

export function WslSyncCheckbox({ clientId, providerId, label, hint, checked, disabled, act }) {
  const [pending, setPending] = useState(null);

  async function configure(enabled) {
    setPending(enabled);
    try {
      await act('wsl-configure', () => api.call('wsl-configure', clientId, { providerId, enabled }));
    } finally {
      setPending(null);
    }
  }

  return <GlassCheckbox className={hint ? 'wsl-checkbox wsl-provider-choice' : 'wsl-checkbox'} title={hint}
    label={<><span className="sr-only">{label}{hint && `。${hint}`}</span>{hint && <span aria-hidden="true">WSL</span>}</>}
    checked={pending ?? checked} disabled={disabled} onChange={configure} />;
}

export function WslSyncControl({ client, state, act, busy }) {
  const wsl = state.wslSync, item = wsl?.clients[client.id];
  if (!item) return null;
  const working = !!busy || wsl.busy || state.connections.busy;
  const detectedStatus = !item.binary ? '未检测到 ' + client.name : item.enabled ? '尚未同步' : '尚未开启';
  return <section className="wsl-sync" aria-label={client.name + ' WSL 同步'}>
    <header><div><strong>WSL 自动同步</strong><small>{client.wslOnly
      ? '将 ASS 中可用的供应商模型同步到 WSL 内的 ' + client.name + '。'
      : '继承 Windows 已应用的模型和路由，保留 WSL 会话与其他设置。'}</small></div>
      <WslSyncCheckbox clientId={client.id} label={client.name + ' WSL 自动同步'}
        checked={item.enabled} disabled={working} act={act} />
    </header>
    <div className="wsl-sync-actions">
      <div className="wsl-distro"><span>发行版</span><GlassFormSelect label="WSL 发行版" value={wsl.distro}
        disabled={working || Object.values(wsl.clients).some(c => c.configured)}
        options={[
          ...(!wsl.distro ? [{ value: '', label: '未检测到发行版', disabled: true }] : []),
          ...[...new Set([wsl.distro, ...wsl.distros])].filter(Boolean).map(name => ({ value: name, label: name })),
        ]}
        onValueChange={distro => act('wsl-configure', () => api.call('wsl-configure', client.id, { distro }))} /></div>
      <GlassButtonGroup className="ass-glass-actions" aria-label="WSL 同步操作" material="clear" tint={0.12} size="sm" tempo="quick">
        <GlassButtonGroupItem disabled={working} onClick={() => act('wsl-detect', () => api.call('wsl-detect'))}>
          检测 WSL
        </GlassButtonGroupItem>
        <GlassButtonGroupSeparator />
        <GlassButtonGroupItem className="ass-glass-primary" disabled={working || !item.enabled}
          onClick={() => act('wsl-sync', () => api.call('wsl-sync', client.id))}>
          <RefreshCw size={14} />立即同步
        </GlassButtonGroupItem>
      </GlassButtonGroup>
    </div>
    <p role="status">{wsl.error || item.error || (wsl.busy ? '正在同步…' : item.status || (client.wslOnly ? detectedStatus : '尚未开启'))}
      {item.lastSync && <small>最近同步：{new Date(item.lastSync).toLocaleString()}</small>}</p>
    {item.binary && <code>{item.binary}</code>}
    {client.wslOnly ? <small>关闭自动同步后，ASS 会撤回受管配置。</small> : <small>{client.id === 'pi' ? '继承 Windows 已接入的 API 模型，自动转接 Windows 本机 HTTP 地址；官方登录独立保留。' : '通过 WSL 本地转接连接 ASS，支持 NAT；无需重启 WSL 或修改网络模式。'}
      {client.id === 'codex' && '使用本地网关凭据，原 WSL 登录字段加密备份。'}取消勾选后恢复同步前的受管字段，也可在供应商接入区单独取消某个供应商。</small>
    }
  </section>;
}
