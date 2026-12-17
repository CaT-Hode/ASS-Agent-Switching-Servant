import { installDesktopBridge } from './desktop-bridge.mjs';
import { loadRustFrontend } from './rust-frontend.mjs';
import { widgetPlatform } from './widget-platform.mjs';
import './menus.css';
import './request-widget.css';

const root = document.getElementById('root');

try {
  await installDesktopBridge('widget');
  const api = window.requestWidget;
  const { RustWidgetSurface } = await loadRustFrontend();
  const widget = new RustWidgetSurface(root, widgetPlatform, false);
  const receive = frame => {
    root.toggleAttribute('data-clear-glass', frame.clearGlass === true);
    widget.receive(frame);
  };
  const unsubscribe = api.subscribe(receive);
  const unsubscribeTheme = api.subscribeTheme?.(theme => widget.receiveTheme(theme));
  let active = true;
  api.ready().then(frame => { if (active) receive(frame); }).catch(console.error);
  window.addEventListener('pagehide', () => {
    active = false;
    unsubscribe();
    unsubscribeTheme?.();
    widget.free();
  }, { once: true });
} catch (error) {
  const message = document.createElement('p');
  message.setAttribute('role', 'alert');
  message.textContent = '请求悬浮窗加载失败';
  root.replaceChildren(message);
  console.error(error);
}
