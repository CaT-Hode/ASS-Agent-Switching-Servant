export async function installDesktopBridge(label) {
  // The legacy distribution supplies its isolated preload before this script.
  if (!window.__TAURI__) return;
  const { core, event } = window.__TAURI__;
  const callbacks = new Map();
  const receive = (name, payload) => {
    for (const callback of callbacks.get(name) || []) {
      try { callback(payload); }
      catch (error) { queueMicrotask(() => { throw error; }); }
    }
  };
  const subscribe = (name, callback) => {
    if (!callbacks.has(name)) callbacks.set(name, new Set());
    const listeners = callbacks.get(name);
    listeners.add(callback);
    return () => listeners.delete(callback);
  };
  const call = (method, args = []) => {
    // JSON turns undefined array entries into null. Omit unused trailing
    // arguments so native handlers still receive their JavaScript defaults.
    const last = args.findLastIndex(value => value !== undefined);
    const payload = last + 1 === args.length ? args : args.slice(0, last + 1);
    return core.invoke('ass_call', { method, args: payload })
      .catch(error => { throw new Error(typeof error === 'string' ? error : error?.message || '本机通信失败'); });
  };
  const send = (method, args) => call(method, args).catch(error => console.error(error.message));

  if (label === 'main') {
    const state = 'ass:state';
    const push = ['ass:window-state', 'ass:manage', state, 'ass:request-activity', 'ass:state-error'];
    await Promise.all(push.map(name => event.listen(name, value => receive(name, value.payload))));
    window.ass = Object.freeze({
      windowChrome: true,
      onWindowState: callback => subscribe('ass:window-state', callback),
      onManage: callback => subscribe('ass:manage', callback),
      subscribe: callback => subscribe(state, callback),
      onRequestActivity: callback => subscribe('ass:request-activity', callback),
      onStateError: callback => subscribe('ass:state-error', callback),
      call: async (name, ...args) => {
        const reply = await call('ass:' + name, args);
        if (name === 'snapshot' && reply?.sequence) receive(state, reply);
        return reply;
      },
    });
  } else if (label === 'widget') {
    const data = 'ass-widget:data', theme = 'ass-widget:theme';
    await Promise.all([data, theme].map(name => event.listen(name, value => receive(name, value.payload))));
    window.requestWidget = Object.freeze({
      ready: () => call('ass-widget:ready'),
      drag: () => send('ass-widget:drag'),
      endDrag: () => send('ass-widget:drag-end'),
      hide: () => send('ass-widget:hide'),
      layout: count => send('ass-widget:layout', [count]),
      subscribe: callback => subscribe(data, callback),
      subscribeTheme: callback => subscribe(theme, callback),
    });
  }
  await call('frontend:ready');
}
