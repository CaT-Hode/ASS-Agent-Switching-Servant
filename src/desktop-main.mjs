import { installDesktopBridge } from './desktop-bridge.mjs';

try {
  await installDesktopBridge('main');
  await import('./main.jsx');
} catch (error) {
  const root = document.getElementById('root');
  root.setAttribute('role', 'alert');
  root.textContent = `ASS 界面启动失败：${error.message}`;
}
