const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { credentials } = require('./credentials.cjs');
const session = require('./network.cjs');

const host = new EventEmitter();
const callbacks = new Map();
const handlers = new Map();
const windowEvents = new EventEmitter();
const visibleWindows = new Map();
const nativeLog = new console.Console(process.stderr);
let hostSequence = 0;
let init;
let quitting = false;
let exitCode = 0;

function send(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function operation(method, payload = {}) {
  const hostRequest = ++hostSequence;
  return new Promise((resolve, reject) => {
    callbacks.set(hostRequest, { resolve, reject });
    send({ hostRequest, method, args: [payload] });
  });
}

function notify(method, payload) {
  operation(method, payload).catch(error => nativeLog.error(method, error.message));
}

function emitWindow(label, event, payload) {
  send({ event, target: label, payload });
}

const app = new EventEmitter();
const files = new Map([['appData', process.env.APPDATA || os.homedir()]]);
app.getPath = key => files.get(key);
app.setPath = (key, value) => files.set(key, value);
app.getVersion = () => init.version;
app.requestSingleInstanceLock = () => true;
app.whenReady = () => Promise.resolve();
app.exit = (code = 0) => {
  if (quitting) return;
  quitting = true;
  exitCode = code;
  operation('app-quit', { code }).catch(() => process.exit(code));
};
app.quit = () => {
  let prevented = false;
  app.emit('before-quit', { preventDefault: () => { prevented = true; } });
  if (!prevented) app.exit(0);
};
app.setLoginItemSettings = async ({ openAtLogin }) => {
  const { execFile } = require('node:child_process');
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const value = 'local.ass.desktop';
  await new Promise((resolve, reject) => execFile('reg.exe', openAtLogin
    ? ['add', key, '/v', value, '/t', 'REG_SZ', '/d', `"${init.executable}" --hidden`, '/f']
    : ['delete', key, '/v', value, '/f'], { windowsHide: true }, error => {
    if (!error || (!openAtLogin && error.code === 1)) resolve();
    else reject(Error('无法更新 Windows 开机启动项'));
  }));
};
Object.defineProperty(app, 'isPackaged', { get: () => init.packaged === true });
Object.defineProperty(app, 'desktopExecutable', { get: () => init.executable });

const nativeTheme = new EventEmitter();
let themeSource = 'system';
Object.defineProperties(nativeTheme, {
  shouldUseDarkColors: { get: () => themeSource === 'dark' || (themeSource === 'system' && !!init.systemDark) },
  prefersReducedMotion: { get: () => !!init.reducedMotion },
  themeSource: { get: () => themeSource, set: theme => {
    themeSource = theme;
    nativeTheme.emit('updated');
  } },
});
const powerMonitor = new EventEmitter();
const screen = {
  getPrimaryDisplay: () => init.monitors.find(monitor => monitor.primary) || init.monitors[0],
  getDisplayNearestPoint({ x, y }) {
    let nearest = this.getPrimaryDisplay(), min = Infinity;
    for (const monitor of init.monitors) {
      const area = monitor.workArea;
      const dx = Math.max(area.x - x, x - (area.x + area.width), 0);
      const dy = Math.max(area.y - y, y - (area.y + area.height), 0);
      const distance = dx * dx + dy * dy;
      if (distance < min) { min = distance; nearest = monitor; }
    }
    return nearest;
  },
};

class BrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    this.label = options.skipTaskbar ? 'widget' : 'main';
    this.options = options;
    this.state = {
      x: options.x || 0, y: options.y || 0, width: options.width, height: options.height,
      visible: options.show !== false, focused: false, maximized: false, minimized: false,
    };
    this.loading = true;
    this.destroyed = false;
    visibleWindows.set(this.label, this);
    this.webContents = Object.assign(new EventEmitter(), {
      send: (channel, value) => emitWindow(this.label, channel, value),
      isLoading: () => this.loading,
      setWindowOpenHandler() {},
    });
  }
  loadFile(file) {
    const { webPreferences, ...options } = this.options;
    return operation('window-create', { label: this.label, page: path.basename(file), ...options })
      .then(state => {
        if (state) Object.assign(this.state, state);
        this.emit('ready-to-show');
      }).catch(error => {
        nativeLog.error('window-create', error.message);
        this.destroy();
      });
  }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setBackgroundColor(color) { this.#apply('background', { color }); }
  setContentSize(width, height) { this.#apply('resize', { width, height }, { width, height }); }
  startDragging() { this.#apply('drag'); }
  getPosition() { return [this.state.x, this.state.y]; }
  getContentSize() { return [this.state.width, this.state.height]; }
  show() { this.#apply('show', { focus: true }, { visible: true }); }
  showInactive() { this.#apply('show', { focus: false }, { visible: true }); }
  focus() { this.#apply('focus'); }
  hide() { this.#apply('hide', {}, { visible: false, focused: false }); }
  minimize() { this.#apply('minimize', {}, { minimized: true }); }
  maximize() { this.#apply('maximize', {}, { maximized: true }); }
  unmaximize() { this.#apply('restore', {}, { maximized: false }); }
  close() {
    let prevented = false;
    this.emit('close', { preventDefault: () => { prevented = true; } });
    if (!prevented) this.destroy();
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    visibleWindows.delete(this.label);
    this.#apply('destroy');
    this.emit('closed');
  }
  park() {
    if (this.parking) return this.parking;
    let acknowledge;
    const closed = new Promise(resolve => { acknowledge = resolve; });
    this.once('native-closed', acknowledge);
    this.parking = operation('window-destroy', { label: this.label }).then(() => closed).then(() => {
      this.destroyed = true;
      visibleWindows.delete(this.label);
      this.emit('closed');
    }).finally(() => {
      this.removeListener('native-closed', acknowledge);
      this.parking = null;
    });
    return this.parking;
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.state.visible; }
  isFocused() { return this.state.focused; }
  isMaximized() { return this.state.maximized; }
  isMinimized() { return this.state.minimized; }
  #apply(action, payload = {}, state = {}) {
    Object.assign(this.state, state);
    notify('window-' + action, { label: this.label, ...payload });
  }
  receive(event, payload) {
    const before = { ...this.state };
    Object.assign(this.state, payload.state || payload);
    if (typeof this.state.active === 'boolean') this.state.focused = this.state.active;
    if (event === 'close') return this.close();
    if (event === 'destroyed' || event === 'closed') {
      if (this.parking) { this.emit('native-closed');return; }
      this.destroyed = true;
      visibleWindows.delete(this.label);
      this.emit('closed');
      return;
    }
    if (event && event !== 'state') this.emit(event);
    for (const [key, on, off] of [
      ['maximized', 'maximize', 'unmaximize'], ['minimized', 'minimize', 'restore'],
      ['focused', 'focus', 'blur'], ['visible', 'show', 'hide'],
    ]) {
      const next = this.state[key] ? on : off;
      if (before[key] !== this.state[key] && event !== next) this.emit(next);
    }
  }
}

const windowArgument = (window, options) => ({ ...options, label: window?.label || 'main' });
const dialog = {
  showErrorBox: (title, message) => operation('dialog-error', { title, message }),
  showMessageBox: (window, options) => operation('dialog-message', windowArgument(window, options)),
  showOpenDialog: (window, options) => operation('dialog-open', windowArgument(window, options)),
  showSaveDialog: (window, options) => operation('dialog-save', windowArgument(window, options)),
};
const clipboard = {
  writeText: text => operation('clipboard-write', { text }),
  readText: () => operation('clipboard-read'),
  clear: () => operation('clipboard-clear'),
};
const shell = {
  openExternal: value => operation('shell-open-external', { value }),
  openPath: value => operation('shell-open-path', { value }),
  showItemInFolder: value => notify('shell-reveal', { value }),
};
const ipcMain = {
  handle: (channel, handler) => handlers.set(channel, handler),
  on: (...args) => windowEvents.on(...args),
};
const Menu = { buildFromTemplate: template => template };
class Tray extends EventEmitter {
  setToolTip() {}
  setContextMenu(menu) {
    this.listener?.();
    const listener = ({ action }) => menu[action === 'open' ? 0 : 2]?.click();
    host.on('desktop:tray', listener);
    this.listener = () => host.off('desktop:tray', listener);
  }
}

function nativeGlass() {
  let reading = false, running = false, cached;
  const args = { label: 'widget' };
  return {
    options: options => notify('glass-options', { ...args, ...options }),
    start: onError => {
      running = true;
      operation('glass-start', args).catch(error => {
        running = false;
        onError(error);
      });
    },
    stop: () => {
      running = false;
      cached = undefined;
      notify('glass-stop', args);
    },
    drag: () => notify('glass-drag', args),
    endDrag: () => notify('glass-end-drag', args),
    stats() {
      if (running && !reading) {
        reading = true;
        operation('glass-stats', args).then(result => { if (running) cached = result; }, () => {})
          .finally(() => { reading = false; });
      }
      return cached;
    },
  };
}

async function dispatch({ id, method, args = [], sender }) {
  const window = visibleWindows.get(sender);
  if (!window) throw Error('Invalid window');
  if (method === 'frontend:ready') {
    if (window.loading) {
      window.loading = false;
      setImmediate(() => window.webContents.emit('did-finish-load'));
    }
    return null;
  }
  const prefix = sender === 'main' ? 'ass:' : 'ass-widget:';
  if (typeof method !== 'string' || !method.startsWith(prefix) || !Array.isArray(args))
    throw Error('Invalid window action');
  const event = { sender: window.webContents };
  const handler = handlers.get(method);
  if (handler) return handler(event, ...args);
  if (windowEvents.emit(method, event, ...args)) return null;
  throw Error('Unsupported action');
}

function start(entry) {
  console.log = nativeLog.log.bind(nativeLog);
  process.stdin.setEncoding('utf8');
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', line => {
    let value;
    try { value = JSON.parse(line); }
    catch { return; }
    if (value.event) {
      host.emit(value.event, value.payload);
    } else if (value.hostResponse != null) {
      const pending = callbacks.get(value.hostResponse);
      callbacks.delete(value.hostResponse);
      if (value.error) pending?.reject(Error(value.error));
      else pending?.resolve(value.result);
    } else if (value.id != null) {
      dispatch(value).then(
        result => send({ id: value.id, result: result ?? null }),
        error => send({ id: value.id, error: error.message }),
      );
    }
  });
  input.on('close', () => process.exit(exitCode));
  host.once('desktop:init', data => {
    init = data;
    process.resourcesPath = data.resources;
    process.argv = [process.execPath, entry, ...(data.argv || [])];
    session.setNativeProxyResolver(origin => operation('network-proxy', { origin }));
    require(entry);
  });
  host.on('desktop:window', message => visibleWindows.get(message.label)?.receive(message.event, message));
  host.on('desktop:monitors', monitors => { init.monitors = monitors; });
  host.on('desktop:theme', theme => {
    Object.assign(init, theme);
    nativeTheme.emit('updated');
  });
  host.on('desktop:power', ({ event }) => { if (event) powerMonitor.emit(event); });
  host.on('desktop:second-instance', () => app.emit('second-instance'));
}

module.exports = { start, app, BrowserWindow, ipcMain, dialog, clipboard, session, screen, powerMonitor,
  safeStorage: credentials(() => app.getPath('userData')), shell, Menu, Tray, nativeTheme, nativeGlass };
