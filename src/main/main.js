'use strict';
// Perch: the Windows app. One process owns settings, pairing for this desk, input injection
// and the windows; the pages in ui-dist/ are local files with no access to Node.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, screen, session, clipboard,
  desktopCapturer, shell, powerSaveBlocker, net,
} = require('electron');

const { Store, EDITABLE } = require('./store');
const { DeskHost, defaultFilesDir, LOG_HEAD } = require('./desk-host');
const neighbours = require('./neighbours');
const natcheck = require('./natcheck');
const { Door } = require('./door');
const { Fan, netCheck } = require('./fan');
const { Relay, validKey, DASHBOARD } = require('./relay');
const files = require('./files');
const winShell = require('./win-shell');
const { Transport, DEFAULT_BROKERS } = require('../shared/transport');
const { normalizeDeskId } = require('../shared/viewer-link');

const TEST = process.env.PERCH_TEST === '1';
const ROOT = path.join(__dirname, '..', '..');
const UI = path.join(ROOT, 'ui-dist');
const ASSETS = path.join(ROOT, 'assets');
const START_HIDDEN = process.argv.includes('--hidden');

if (process.env.PERCH_PROFILE) app.setPath('userData', process.env.PERCH_PROFILE);

// Let two PCs on the same network find each other directly, and let video start by itself.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// A self-test's windows are often covered by the window the person is working in. Covered
// windows run their timers slowly, which turns a made-up tap into a long press.
if (TEST) app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let store;
let transport;
let deskHost;
let relay;
let tray = null;
let home = null;
let worker = null;
let indicator = null;
let quitting = false;
const viewers = new Map(); // webContents id -> { win, deskId, password, remember, grab }
const fans = new Map(); // webContents id -> the ports a viewer window writes from to a swept door (main/fan.js)
function closeFan(id) {
  const fan = fans.get(id);
  fans.delete(id);
  if (fan) fan.close();
}
const localTransfers = new files.Transfers(); // files a viewer window reads or writes on this PC
let grabFor = null; // the viewer window whose desk gets the Windows key right now

// A test run leaves the real clipboard alone unless it is told to use it.
function setClipboardFiles(paths) {
  if (TEST && process.env.PERCH_TEST_CLIPBOARD !== '1') return paths.length > 0;
  return winShell.setClipboardFiles(paths);
}

// Deleting goes to the Recycle Bin. A test run may remove its own files in the temp folder
// directly, so tests leave nothing behind there.
function trashItem(target) {
  const temp = os.tmpdir().toLowerCase() + path.sep;
  if (TEST && String(target).toLowerCase().startsWith(temp)) return fs.promises.rm(target, { recursive: true, force: true });
  return shell.trashItem(target);
}

function report(event, data = {}) {
  if (TEST) console.log('PERCH ' + JSON.stringify({ event, ...data }));
}

function brokers() {
  if (process.env.PERCH_BROKERS) return process.env.PERCH_BROKERS.split(',').map((s) => s.trim()).filter(Boolean);
  const custom = (store.get('brokers') || []).filter((u) => /^(wss?|mqtts?):\/\//.test(u));
  return custom.length ? custom : DEFAULT_BROKERS;
}

// This desk's Cloudflare TURN key (Settings, Network), when one is saved and Windows can read it.
function relayKey() {
  if (TEST && process.env.PERCH_TEST_RELAY_KEY) {
    const [keyId, secret] = process.env.PERCH_TEST_RELAY_KEY.split(':');
    return { keyId, secret };
  }
  const saved = store.get('relayKey') || {};
  const secret = saved.id ? store.reveal(saved.box) : '';
  return secret ? { keyId: String(saved.id), secret } : null;
}

const relayOptions = () => ({
  fetch: (url, init) => net.fetch(url, init),
  ...(TEST && process.env.PERCH_TEST_RELAY_API ? { api: process.env.PERCH_TEST_RELAY_API } : {}),
});

// What the settings screen may know about the relay: never the secret.
function relayState() {
  const saved = store.get('relayKey') || {};
  const status = relay.status();
  const id = status.keyId;
  return {
    set: status.set,
    ok: status.ok,
    why: status.why,
    keyId: id.length > 10 ? id.slice(0, 4) + '…' + id.slice(-4) : id,
    lost: !!saved.id && !status.set, // saved under another Windows account: it has to be entered again
  };
}

// The servers both sides of a session use to find a path: two that tell a device its outside
// address, and the relays that carry a session no direct path can. Both sides get this list.
async function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  const turn = store.get('turn') || {};
  const urls = String(turn.url || '').split(/[\s,]+/).filter((u) => /^turns?:/i.test(u));
  if (urls.length) list.push({ urls, username: turn.username || '', credential: turn.credential || '' });
  try {
    list.push(...(await relay.servers()));
  } catch {
    // a session starts without the relay rather than not at all
  }
  return list;
}

const logFile = () => path.join(app.getPath('userData'), 'connections.log');

function page(name) {
  return path.join(UI, name);
}

const webPreferences = (extra = {}) => ({
  preload: path.join(__dirname, '..', 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  spellcheck: false,
  ...extra,
});

// The window frame matches the page: pale glass, dark symbols, whatever Windows is set to.
const GROUND = '#e9eeed';
const INK = '#1c2b2d';

// ---- state shown on the home screen ---------------------------------------------------

function appState() {
  return {
    version: app.getVersion(),
    deskId: store.get('deskId'),
    oncePassword: store.get('oncePassword'),
    hasFixed: !!store.get('fixedPrs'),
    canProtect: store.canProtect,
    online: transport.connected,
    brokerCount: transport.urls.length,
    blockedFor: deskHost.limiter.blockedFor(),
    relay: relayState(),
    sessions: deskHost.summary(),
    filesDir: defaultFilesDir(),
    defaultBrokers: DEFAULT_BROKERS,
    recents: store.get('recents').map((r) => ({ id: r.id, name: r.name, at: r.at, saved: !!r.secret })),
    settings: Object.fromEntries([...EDITABLE].map((k) => [k, store.get(k)])),
  };
}

function pushState() {
  if (home && !home.isDestroyed()) home.webContents.send('app:changed', appState());
  updateTray();
  updateIndicator();
}

// ---- windows --------------------------------------------------------------------------

function createHome() {
  if (home && !home.isDestroyed()) {
    if (home.isMinimized()) home.restore();
    home.show();
    home.focus();
    return;
  }
  home = new BrowserWindow({
    width: 1060,
    height: 760,
    minWidth: 840,
    minHeight: 600,
    show: false,
    backgroundColor: GROUND,
    title: 'Perch',
    icon: path.join(ASSETS, 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: GROUND, symbolColor: INK, height: 68 },
    webPreferences: webPreferences(),
  });
  home.removeMenu();
  home.loadFile(page('home.html'));
  home.once('ready-to-show', () => home.show());
  home.on('close', (e) => {
    if (quitting || TEST || !store.get('hosting')) return;
    e.preventDefault();
    home.hide();
    if (!store.get('trayHintShown') && tray) {
      store.set({ trayHintShown: true });
      tray.displayBalloon({
        title: 'Perch is still running',
        content: 'This desk stays reachable while Perch sits in the tray. Right-click the icon to quit.',
        iconType: 'info',
      });
    }
  });
  home.on('closed', () => {
    home = null;
  });
}

function createWorker() {
  worker = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: webPreferences({ backgroundThrottling: false }),
  });
  worker.loadFile(page('host.html'));
  worker.webContents.on('render-process-gone', () => {
    deskHost.endAll('worker-crashed');
    if (!quitting) setTimeout(createWorker, 500);
  });
}

function openViewer({ deskId, password, remember }) {
  const known = store.get('recents').find((r) => r.id === deskId);
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 320,
    backgroundColor: GROUND,
    title: (known && known.name ? known.name : deskId) + ' · Perch',
    icon: path.join(ASSETS, 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: GROUND, symbolColor: INK, height: 52 },
    webPreferences: webPreferences({ backgroundThrottling: false }),
  });
  win.removeMenu();
  const id = win.webContents.id;
  viewers.set(id, { win, deskId, password, remember: !!remember, grab: false });
  win.loadFile(page('session.html'));
  win.on('focus', updateGrab);
  win.on('blur', updateGrab);
  win.on('closed', () => {
    viewers.delete(id);
    closeFan(id);
    localTransfers.closeAll('w' + id + ':');
    updateGrab();
  });
  return win;
}

// While a viewer window is in front and its desk may be controlled, the Windows key, Alt+Tab
// and the like are taken before Windows sees them and passed to that desk.
function updateGrab() {
  // A test run cannot count on being in front, and uses a key that does nothing (F15).
  const probe = TEST && process.env.PERCH_TEST_SYSKEYS === '1';
  const focused = BrowserWindow.getFocusedWindow();
  const v = probe ? [...viewers.values()].find((x) => x.grab) : focused && !focused.isDestroyed() ? viewers.get(focused.webContents.id) : null;
  const want = v && v.grab ? v : null;
  if (want === grabFor) return;
  if (grabFor) winShell.releaseSystemKeys();
  grabFor = want;
  let active = false;
  if (want) {
    active = winShell.grabSystemKeys(
      (code, down) => {
        if (!want.win.isDestroyed()) want.win.webContents.send('viewer:syskey', { code, down });
      },
      probe ? { injected: true, extra: { 0x7e: 'F15' } } : {}
    );
  }
  report('syskeys', { active });
}

function updateIndicator() {
  const live = deskHost.summary().filter((s) => s.state === 'live');
  if (!live.length) {
    if (indicator && !indicator.isDestroyed()) indicator.close();
    indicator = null;
    return;
  }
  if (!indicator || indicator.isDestroyed()) {
    const area = screen.getPrimaryDisplay().workArea;
    const width = 400;
    const height = 72;
    indicator = new BrowserWindow({
      width,
      height,
      x: area.x + area.width - width - 16,
      y: area.y + area.height - height - 16,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      show: false,
      backgroundColor: GROUND,
      webPreferences: webPreferences(),
    });
    indicator.setAlwaysOnTop(true, 'screen-saver');
    indicator.setContentProtection(true); // the person at the desk sees it; the visitor's picture does not
    indicator.loadFile(page('indicator.html'));
    indicator.once('ready-to-show', () => indicator && indicator.showInactive());
    indicator.webContents.on('did-finish-load', () => {
      if (!indicator) return;
      indicator.webContents.send('indicator:update', live);
      setTimeout(() => shot(indicator, 'notice'), 800);
    });
  } else {
    indicator.webContents.send('indicator:update', live);
  }
}

// ---- tray -----------------------------------------------------------------------------

function updateTray() {
  if (!tray) return;
  const live = deskHost.summary().filter((s) => s.state === 'live');
  const id = store.get('deskId').replace(/(\d{3})(?=\d)/g, '$1 ');
  tray.setToolTip(live.length ? `Perch: ${live.map((s) => s.name).join(', ')} connected` : `Perch: desk ${id}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Perch', click: createHome },
      { label: 'Desk ID  ' + id, click: () => clipboard.writeText(store.get('deskId')) },
      { type: 'separator' },
      {
        label: 'Accept connections',
        type: 'checkbox',
        checked: !!store.get('hosting'),
        click: (item) => {
          store.set({ hosting: item.checked });
          deskHost.applyHosting();
          applyStayAwake();
          pushState();
        },
      },
      { label: 'End all sessions', enabled: live.length > 0, click: () => deskHost.endAll('ended-by-desk') },
      { type: 'separator' },
      { label: 'Quit Perch', click: () => app.quit() },
    ])
  );
}

function createTray() {
  const image = nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));
  if (image.isEmpty()) return;
  tray = new Tray(image);
  tray.on('click', createHome);
  updateTray();
}

// ---- IPC ------------------------------------------------------------------------------

const fromHome = (e) => home && !home.isDestroyed() && e.sender === home.webContents;
const fromWorker = (e) => worker && !worker.isDestroyed() && e.sender === worker.webContents;
const fromIndicator = (e) => indicator && !indicator.isDestroyed() && e.sender === indicator.webContents;
const viewerOf = (e) => viewers.get(e.sender.id);

function wireIpc() {
  ipcMain.handle('app:state', (e) => (fromHome(e) ? appState() : null));

  ipcMain.handle('app:set', (e, patch) => {
    if (!fromHome(e) || !patch || typeof patch !== 'object') return;
    const clean = {};
    for (const [key, value] of Object.entries(patch)) if (EDITABLE.has(key)) clean[key] = value;
    if (typeof clean.name === 'string') clean.name = clean.name.trim().slice(0, 40) || store.get('name');
    if (clean.brokers) clean.brokers = [].concat(clean.brokers).map((s) => String(s).trim()).filter(Boolean).slice(0, 6);
    store.set(clean);
    if ('hosting' in clean) deskHost.applyHosting();
    if ('hosting' in clean || 'stayAwake' in clean) applyStayAwake();
    if ('startWithWindows' in clean && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: !!clean.startWithWindows, args: ['--hidden'] });
    }
    if ('allowControl' in clean || 'allowClipboard' in clean || 'allowFiles' in clean) deskHost.refreshPerms();
    if ('brokers' in clean) restartTransport();
    pushState();
  });

  ipcMain.handle('password:new', (e) => fromHome(e) && deskHost.regeneratePassword());
  ipcMain.handle('password:fixed', async (e, password) => {
    if (!fromHome(e)) return { ok: false };
    if (password && String(password).trim().length < 8) return { ok: false, error: 'Use at least 8 characters' };
    try {
      await deskHost.setFixedPassword(password ? String(password) : '');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // The relay key is tried at Cloudflare before it is stored, so a key that is refused is never kept.
  ipcMain.handle('relay:set', async (e, { keyId, secret } = {}) => {
    if (!fromHome(e)) return { ok: false };
    keyId = String(keyId || '').trim();
    secret = String(secret || '').trim();
    if (!validKey(keyId, secret)) return { ok: false, error: 'Paste both values the way Cloudflare shows them: the TURN key ID and the secret' };
    if (!store.canProtect) return { ok: false, error: 'This PC cannot store a key safely, so it is not kept' };
    const trial = new Relay({ key: () => ({ keyId, secret }), ...relayOptions() });
    const result = await trial.test();
    if (!result.ok) return { ok: false, error: result.why };
    store.set({ relayKey: { id: keyId, box: store.protect(secret) } });
    relay.adopt(trial);
    pushState();
    return { ok: true };
  });
  ipcMain.handle('relay:remove', (e) => {
    if (!fromHome(e)) return;
    store.set({ relayKey: { id: '', box: '' } });
    relay.forget();
    pushState();
  });
  ipcMain.handle('relay:test', async (e) => {
    if (!fromHome(e)) return { ok: false };
    const result = await relay.test();
    pushState();
    return result;
  });
  ipcMain.handle('relay:open', (e) => fromHome(e) && shell.openExternal(DASHBOARD));

  ipcMain.handle('connect:open', (e, { deskId, password, remember } = {}) => {
    if (!fromHome(e)) return { ok: false };
    const id = normalizeDeskId(deskId);
    if (id.length !== 9) return { ok: false, error: 'A desk ID has 9 digits' };
    if (id === store.get('deskId')) return { ok: false, error: 'That is this desk' };
    openViewer({ deskId: id, password: String(password || '') || store.savedPassword(id), remember });
    return { ok: true };
  });
  ipcMain.handle('recents:forget', (e, id) => {
    if (!fromHome(e)) return;
    store.forgetDesk(String(id));
    pushState();
  });
  ipcMain.handle('sessions:end', (e, sid) => (fromHome(e) || fromIndicator(e)) && deskHost.end(String(sid), 'ended-by-desk'));
  ipcMain.handle('sessions:endAll', (e) => (fromHome(e) || fromIndicator(e)) && deskHost.endAll('ended-by-desk'));
  ipcMain.handle('sessions:control', (e, { sid, allowed }) => fromHome(e) && deskHost.setControl(String(sid), !!allowed));
  ipcMain.handle('files:reveal', (e) => fromHome(e) && shell.openPath(defaultFilesDir()));
  ipcMain.handle('log:open', (e) => {
    if (!fromHome(e)) return false;
    if (!fs.existsSync(logFile())) fs.writeFileSync(logFile(), LOG_HEAD + '\n');
    return shell.openPath(logFile());
  });
  // devices near this PC to try when the other side's own address cannot be reached
  ipcMain.handle('net:detours', (e, { address } = {}) => (fromWorker(e) || viewerOf(e) ? neighbours.detoursFor(String(address || '')) : []));
  // how this PC's network treats a stranger, for a desk that has to decide who writes first
  ipcMain.handle('net:nat', (e) => (viewerOf(e) ? natcheck.ready(1500).catch(() => '') : ''));

  // viewer windows
  ipcMain.handle('viewer:config', (e) => {
    const v = viewerOf(e);
    if (!v) return null;
    natcheck.refresh().catch(() => {}); // the desk will ask how this network treats a stranger
    const known = store.get('recents').find((r) => r.id === v.deskId);
    return {
      deskId: v.deskId,
      password: v.password,
      name: store.get('name'),
      platform: 'windows',
      brokers: brokers(),
      knownName: known ? known.name : '',
      test: TEST,
      shots: TEST && !!process.env.PERCH_SHOT,
      clipTest: TEST && process.env.PERCH_TEST_CLIPBOARD === '1',
      testDetour: TEST && (process.env.PERCH_TEST_DETOUR === 'far' ? 'far' : process.env.PERCH_TEST_DETOUR === '1'),
      relayOnly: TEST && process.env.PERCH_TEST_RELAY_ONLY === '1',
      slowFrame: TEST && process.env.PERCH_TEST_SLOW_FRAME === '1',
    };
  });
  ipcMain.handle('viewer:live', (e, { hostName, password } = {}) => {
    const v = viewerOf(e);
    if (!v) return;
    if (password) v.password = String(password);
    store.rememberDesk({ id: v.deskId, name: String(hostName || '').slice(0, 60), password: v.remember ? v.password : undefined });
    v.win.setTitle((hostName || v.deskId) + ' · Perch');
    setTimeout(() => shot(v.win, 'viewer'), 3000);
    pushState();
  });
  ipcMain.handle('viewer:close', (e) => {
    const v = viewerOf(e);
    if (v) v.win.close();
  });
  ipcMain.handle('clip:read', (e) => (viewerOf(e) ? clipboard.readText() : ''));
  ipcMain.handle('clip:write', (e, text) => {
    if (viewerOf(e) && typeof text === 'string') clipboard.writeText(text);
  });
  ipcMain.on('viewer:grab', (e, on) => {
    const v = viewerOf(e);
    if (!v) return;
    v.grab = !!on;
    updateGrab();
  });
  ipcMain.on('test:report', (e, data) => report('viewer', data));
  ipcMain.handle('test:shot', async (e, name) => {
    const v = viewerOf(e);
    if (v) await shot(v.win, String(name).replace(/[^a-z-]/g, ''));
  });

  // the "This PC" side of a viewer window's file manager
  const denied = { ok: false, reason: 'not-allowed' };
  const key = (e, id) => 'w' + e.sender.id + ':' + String(id);
  const local = (name, fn) =>
    ipcMain.handle('local:' + name, async (e, arg) => {
      if (!viewerOf(e)) return denied;
      try {
        return await fn(arg || {}, e);
      } catch (err) {
        return { ok: false, reason: files.reasonOf(err) };
      }
    });
  local('places', () => ({ ok: true, entries: files.places((k) => app.getPath(k), winShell.drives()) }));
  local('list', async ({ path: dir }) => ({ ok: true, ...(await files.list(dir)) }));
  local('mkdir', async ({ path: dir, name, rel, clip }) => {
    if (name) return { ok: true, path: await files.makeFolder(dir, name) };
    const base = clip ? files.clipDir(clip) : files.absolute(dir);
    await fs.promises.mkdir(path.join(base, ...[].concat(rel || []).slice(0, 32).map(files.safeName)), { recursive: true });
    return { ok: true };
  });
  local('rename', async ({ path: file, name }) => ({ ok: true, path: await files.rename(file, name) }));
  local('trash', async ({ paths }) => ({ ok: true, ...(await files.trash(paths, trashItem)) }));
  local('reveal', ({ path: file }) => {
    shell.showItemInFolder(files.absolute(file));
    return { ok: true };
  });
  local('read-open', ({ id, path: file }, e) => localTransfers.openRead(key(e, id), file));
  ipcMain.handle('local:read', (e, id) => (viewerOf(e) ? localTransfers.read(key(e, id)).catch(() => null) : null));
  ipcMain.on('local:read-close', (e, id) => viewerOf(e) && localTransfers.closeRead(key(e, id)));
  local('write-open', ({ id, dir, rel, name, size, clip }, e) =>
    localTransfers.openWrite(key(e, id), { dir: clip ? files.clipDir(clip) : files.absolute(dir), rel, name, size })
  );
  ipcMain.on('local:write-chunk', (e, { id, data } = {}) => viewerOf(e) && localTransfers.write(key(e, id), data));
  local('write-close', ({ id, ok }, e) => localTransfers.closeWrite(key(e, id), ok));
  local('describe', async ({ paths }) => ({ ok: true, items: await files.describe([].concat(paths || []).slice(0, 500).map(files.absolute)) }));
  local('clip-read', async () => ({ ok: true, seq: winShell.clipboardSequence(), items: await files.describe(winShell.clipboardFiles().slice(0, 100)) }));
  local('clip-begin', () => ({ ok: true, token: files.newClipDir().token }));
  local('clip-commit', async ({ token }) => {
    const dir = files.clipDir(token);
    const names = await fs.promises.readdir(dir);
    const ok = names.length > 0 && setClipboardFiles(names.map((n) => path.join(dir, n)));
    return { ok, seq: winShell.clipboardSequence() };
  });

  // the hidden worker that captures and sends this screen
  ipcMain.handle('host:prepare-capture', (e, args) => fromWorker(e) && deskHost.prepareCapture(args || {}));
  ipcMain.handle('door:peer', (e, args) => (fromWorker(e) ? deskHost.doorPeer(args || {}) : { ok: false }));
  ipcMain.handle('fan:sweep', (e, args) => (fromWorker(e) ? deskHost.fanSweep(args || {}) : { ok: false }));
  // a viewer window whose network hides its port writes to the desk's door from many ports at once
  ipcMain.handle('fan:open', async (e, { ip, port, token, n, inner } = {}) => {
    if (!viewerOf(e)) return { ok: false };
    const id = e.sender.id;
    closeFan(id);
    const fan = new Fan();
    fans.set(id, fan);
    const opened = await fan
      .open({ ip: String(ip || ''), port: Number(port), token: String(token || ''), n: Number(n) || 256, inner: Array.isArray(inner) ? inner.map(Number) : [] })
      .catch(() => ({ ok: false }));
    if (!opened.ok && fans.get(id) === fan) closeFan(id);
    if (TEST) report('fan', { ok: !!opened.ok, ports: fan.counts.ports });
    return opened;
  });
  // what this device's network does with its ports, for a desk that may have to sweep
  ipcMain.handle('fan:probe', (e) => {
    if (!viewerOf(e)) return null;
    if (TEST) {
      // self-test: a made-up answer (documentation addresses), or none; "real" asks the servers
      const want = process.env.PERCH_TEST_NET || '';
      const at = (p, q) => [['203.0.113.7', p], ['203.0.113.7', q]];
      if (want === 'hides') return [at(25041, 31877), at(9021, 40112), at(51200, 17733)];
      if (want === 'same') return [at(25041, 25041), at(9021, 9021), at(51200, 51200)];
      if (want !== 'real') return null;
    }
    return netCheck().catch(() => null);
  });
  ipcMain.handle('fan:close', (e) => {
    if (viewerOf(e)) closeFan(e.sender.id);
    return true;
  });
  ipcMain.on('host:signal', (e, payload) => fromWorker(e) && deskHost.onWorkerSignal(payload));
  ipcMain.on('host:state', (e, payload) => fromWorker(e) && deskHost.onWorkerState(payload));
  ipcMain.on('host:trace', (e, payload) => fromWorker(e) && deskHost.onWorkerTrace(payload || {}));
  ipcMain.on('host:input', (e, payload) => fromWorker(e) && deskHost.onWorkerInput(payload));
  ipcMain.handle('host:file-open', (e, args) => (fromWorker(e) ? deskHost.fileOpen(args) : { ok: false }));
  ipcMain.on('host:file-chunk', (e, args) => fromWorker(e) && deskHost.fileChunk(args));
  ipcMain.handle('host:file-close', (e, args) => (fromWorker(e) ? deskHost.fileClose(args) : { ok: false }));
  ipcMain.handle('host:fs', (e, args) => (fromWorker(e) ? deskHost.fsRequest(args || {}) : { ok: false }));
  ipcMain.handle('host:read-open', (e, args) => (fromWorker(e) ? deskHost.readOpen(args || {}) : { ok: false }));
  ipcMain.handle('host:read', (e, args) => (fromWorker(e) ? deskHost.read(args || {}) : null));
  ipcMain.on('host:read-close', (e, args) => fromWorker(e) && deskHost.readClose(args || {}));
}

// A sleeping PC cannot be reached. While this desk accepts connections Perch asks Windows not
// to go to sleep; the screen may still switch off.
let awakeBlocker = null;
function applyStayAwake() {
  const want = !!store.get('stayAwake') && !!store.get('hosting');
  if (want && awakeBlocker === null) awakeBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!want && awakeBlocker !== null) {
    powerSaveBlocker.stop(awakeBlocker);
    awakeBlocker = null;
  }
}

function restartTransport() {
  // New broker list: sessions already running are peer-to-peer and keep going.
  deskHost.link.stop();
  transport.stop();
  transport.urls = brokers();
  transport.start();
  deskHost.applyHosting();
}

// ---- test hooks (npm run selftest) ------------------------------------------------------

async function shot(win, name) {
  const dir = process.env.PERCH_SHOT;
  if (!TEST || !dir || !win || win.isDestroyed()) return;
  const image = await win.webContents.capturePage();
  fs.writeFileSync(path.join(dir, name + '.png'), image.toPNG());
}

// Desks shown in screenshots, so the pictures are not of an empty app.
const SAMPLE_DESKS = [
  { id: '204718365', name: 'Workshop PC', hoursAgo: 2, saved: true },
  { id: '518220947', name: 'Living room', hoursAgo: 26, saved: true },
  { id: '733905126', name: 'Front desk', hoursAgo: 96, saved: false },
];

// Loads the phone page in a phone-sized window and connects it like a person would.
function runPhonePage(target) {
  const [deskId, password] = target.split(':');
  // a test window often opens behind whatever the person is using; its timers must not slow down there
  const win = new BrowserWindow({ width: 412, height: 860, title: 'Perch phone page', webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.removeMenu();
  const run = (code) => win.webContents.executeJavaScript(code, true);
  win.loadFile(page('mobile.html'), { query: { brokers: brokers().join(',') } });
  win.webContents.once('did-finish-load', async () => {
    if (process.env.PERCH_SHOT) {
      const sample = SAMPLE_DESKS.map((d) => ({ id: d.id, name: d.name, at: Date.now() - d.hoursAgo * 3600e3, ...(d.saved ? { pw: 'sample' } : {}) }));
      await run(`localStorage.setItem('perch.recents', ${JSON.stringify(JSON.stringify(sample))})`);
      const again = new Promise((r) => win.webContents.once('did-finish-load', r));
      win.webContents.reload();
      await again;
    }
    await new Promise((r) => setTimeout(r, 1200));
    await shot(win, 'phone-home');
    await run(`document.getElementById('toId').value = ${JSON.stringify(deskId)};
      document.getElementById('toPw').value = ${JSON.stringify(password)};
      document.getElementById('connectForm').requestSubmit();`);
    let seen = { live: false };
    for (let i = 0; i < 60 && !seen.live; i++) {
      await new Promise((r) => setTimeout(r, 500));
      seen = await run(`({ live: document.getElementById('overlay').hidden && !document.getElementById('session').hidden,
        width: document.getElementById('video').videoWidth, height: document.getElementById('video').videoHeight,
        error: document.getElementById('connectError').textContent })`);
      if (seen.error) break;
    }
    await new Promise((r) => setTimeout(r, 2500));
    seen = { ...seen, ...(await run(`({ width: document.getElementById('video').videoWidth, height: document.getElementById('video').videoHeight })`)) };
    await shot(win, 'phone-session');
    await run(`document.getElementById('handle').click()`);
    await new Promise((r) => setTimeout(r, 300));
    await shot(win, 'phone-controls');
    report('phone', seen);
    if (process.env.PERCH_TEST_POINTER === '1' && seen.live) {
      await run(`document.getElementById('sheet').hidden = true`);
      const result = await run(PHONE_POINTER_TEST).catch((err) => ({ error: String(err && err.message) }));
      await shot(win, 'phone-trackpad');
      await run(`document.getElementById('handle').click()`);
      await new Promise((r) => setTimeout(r, 300));
      await shot(win, 'phone-pointer-settings');
      report('phone-pointer', result);
    }
  });
}

// Runs in the phone page against a desk on a dry run: made-up fingers and a made-up mouse
// touch the picture, and the desk reports what it was asked to do.
const PHONE_POINTER_TEST = `(async () => {
  const stage = document.getElementById('stage');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rect = () => document.getElementById('video').getBoundingClientRect();
  const at = (fx, fy) => ({ clientX: rect().left + fx * rect().width, clientY: rect().top + fy * rect().height });
  const fire = (target, type, where, more = {}) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, ...where, ...more }));
  const tap = async (fx, fy) => {
    fire(stage, 'pointerdown', at(fx, fy));
    await wait(40);
    fire(stage, 'pointerup', at(fx, fy));
    await wait(500);
  };
  const pick = async (label) => {
    document.getElementById('handle').click();
    await wait(150);
    const item = [...document.querySelectorAll('#sheet .menu-item')].find((b) => b.textContent.startsWith(label));
    if (item) item.click();
    await wait(200);
    return !!item;
  };
  // the real mouse of this PC may be resting on the window: only the made-up events count
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']) {
    window.addEventListener(type, (e) => e.isTrusted && e.stopImmediatePropagation(), true);
  }
  const out = {};
  await tap(0.5, 0.5); // touch: the click lands under the finger
  out.trackpad = await pick('Trackpad');
  out.aimShown = !document.getElementById('aim').hidden;
  out.barShown = !document.getElementById('mousebar').hidden;
  // the dark space around the picture takes a stroke too: the browser must leave it to the page
  out.padEverywhere = getComputedStyle(stage).touchAction === 'none';
  fire(stage, 'pointerdown', at(0.2, 0.8)); // trackpad: a stroke to the right, low on the glass
  for (let i = 1; i <= 10; i++) {
    await wait(16);
    fire(stage, 'pointermove', { clientX: at(0.2, 0.8).clientX + i * 10, clientY: at(0.2, 0.8).clientY });
  }
  fire(stage, 'pointerup', { clientX: at(0.2, 0.8).clientX + 100, clientY: at(0.2, 0.8).clientY });
  await wait(500);
  await tap(0.2, 0.8); // the click lands where the pointer is, not under the finger
  const right = [...document.querySelectorAll('#mousebar .key')].find((b) => b.textContent === 'Right');
  out.rightButton = !!right;
  if (right) {
    fire(right, 'pointerdown', {}, { pointerId: 8 });
    await wait(40);
    fire(right, 'pointerup', {}, { pointerId: 8 });
    await wait(300);
  }
  const mouse = { pointerId: 1, pointerType: 'mouse' }; // a mouse plugged into the phone
  fire(stage, 'pointermove', at(0.25, 0.25), { ...mouse, buttons: 0 });
  await wait(60);
  fire(stage, 'pointerdown', at(0.25, 0.25), { ...mouse, button: 1, buttons: 4 });
  await wait(40);
  fire(stage, 'pointerup', at(0.25, 0.25), { ...mouse, button: 1, buttons: 0 });
  await wait(400);
  out.done = true;
  return out;
})()`;

// ---- start ----------------------------------------------------------------------------

if (!process.env.PERCH_PROFILE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => createHome());

  app.whenReady().then(async () => {
    app.setAppUserModelId('app.perch.desktop');
    store = new Store(app.getPath('userData'));
    transport = new Transport({ urls: brokers() });
    relay = new Relay({ key: relayKey, ...relayOptions() });
    deskHost = new DeskHost({
      store,
      transport,
      getWorker: () => worker,
      iceServers,
      filesDir: () => (TEST ? path.join(app.getPath('userData'), 'received') : defaultFilesDir()),
      testMode: TEST,
      dryInput: TEST && process.env.PERCH_TEST_INPUT === 'dry',
      trashItem,
      setClipboardFiles,
      logFile: logFile(),
      testDetour: TEST && !!process.env.PERCH_TEST_NEIGHBOURS,
      nat: natcheck,
      door: (options) => new Door(options),
      doorTest: TEST && (process.env.PERCH_TEST_DOOR === '1' || process.env.PERCH_TEST_FAN === '1' || process.env.PERCH_TEST_FAN === 'late'),
      fanNow: TEST && (process.env.PERCH_TEST_FAN === '1' || process.env.PERCH_TEST_FAN === 'late'),
      fanLate: TEST && process.env.PERCH_TEST_FAN === 'late',
      relayOnly: TEST && process.env.PERCH_TEST_RELAY_ONLY === '1',
      relayWhy: () => relay.status().why,
      laneNow: TEST && process.env.PERCH_TEST_LANE === '1',
      laneRace: TEST && process.env.PERCH_TEST_LANE === 'race',
      laneCodec: TEST ? process.env.PERCH_TEST_LANE_CODEC : '',
    });
    deskHost.on('trace', (t) => {
      report('trace', t);
    });
    deskHost.on('door', (d) => report('door', d));

    // Pages are local files and may capture the screen only through the worker window.
    session.defaultSession.setPermissionRequestHandler((wc, permission, done) => {
      done(['media', 'display-capture', 'fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write'].includes(permission));
    });
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
      const pending = deskHost.takePendingCapture();
      const allowed = pending && worker && !worker.isDestroyed() && request.frame === worker.webContents.mainFrame;
      try {
        if (!allowed) return callback({});
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        const source = sources.find((s) => s.display_id === pending.displayId) || sources[0];
        if (!source) return callback({});
        callback(pending.sound ? { video: source, audio: 'loopback' } : { video: source });
      } catch (err) {
        console.error('[perch] screen capture refused:', err.message);
      }
    });

    wireIpc();
    transport.on('status', pushState);
    deskHost.on('changed', pushState);
    deskHost.on('session-live', (s) => report('session-live', { name: s.name, sid: s.sid }));
    deskHost.on('session-ended', ({ reason, wasLive }) => report('session-ended', { reason, wasLive }));
    deskHost.on('test-input', (data) => report('input', data));
    deskHost.on('test-dry', (ev) => report('dry-input', { ev }));
    deskHost.on('file-received', (data) => report('file', data));
    transport.start();
    await deskHost.init();
    relay.servers(8000).then(pushState, () => {}); // fetched ahead, so the first session does not wait for it
    if (!TEST) applyStayAwake();
    createWorker();
    createTray();
    if (!START_HIDDEN) createHome();
    if (TEST && process.env.PERCH_SHOT && home) {
      if (!store.get('recents').length) store.set({ recents: SAMPLE_DESKS.map((d) => ({ id: d.id, name: d.name, at: Date.now() - d.hoursAgo * 3600e3, ...(d.saved ? { secret: 'sample' } : {}) })) });
      home.webContents.once('did-finish-load', async () => {
        await new Promise((r) => setTimeout(r, 1500));
        await shot(home, 'home');
        await home.webContents.executeJavaScript("document.getElementById('tabSettings').click()");
        await new Promise((r) => setTimeout(r, 400));
        await shot(home, 'settings');
        await home.webContents.executeJavaScript("document.getElementById('setNet').scrollIntoView()");
        await new Promise((r) => setTimeout(r, 300));
        await shot(home, 'settings-network');
        await home.webContents.executeJavaScript("document.getElementById('turnTest').click()");
        await new Promise((r) => setTimeout(r, 200));
        await shot(home, 'settings-relay-test');
        await home.webContents.executeJavaScript("document.getElementById('turnState').textContent = ''");
        await home.webContents.executeJavaScript("document.getElementById('deskBtn').click()");
        await new Promise((r) => setTimeout(r, 300));
        await shot(home, 'home-menu');
        await home.webContents.executeJavaScript("document.getElementById('deskBtn').click()");
        await home.webContents.executeJavaScript("document.getElementById('tabDesks').click()");
      });
    }

    // Self-test: a relay key is typed into Settings the way a person would, first a wrong one.
    if (TEST && process.env.PERCH_TEST_RELAY_FORM && home) {
      const [keyId, secret] = process.env.PERCH_TEST_RELAY_FORM.split(':');
      home.webContents.once('did-finish-load', async () => {
        const typed = (value) => `(async () => {
          document.getElementById('tabSettings').click();
          document.getElementById('relayId').value = ${JSON.stringify(keyId)};
          document.getElementById('relaySecret').value = ${JSON.stringify(value)};
          document.getElementById('relayForm').requestSubmit();
          const note = document.getElementById('relayState');
          for (let i = 0; i < 300; i++) {
            await new Promise((r) => setTimeout(r, 100));
            if (note.dataset.tone && note.dataset.tone !== 'wait') break;
          }
          return { tone: note.dataset.tone || '', text: note.textContent, formHidden: document.getElementById('relayForm').hidden };
        })()`;
        await new Promise((r) => setTimeout(r, 1200));
        try {
          const refused = await home.webContents.executeJavaScript(typed(secret + 'x'), true);
          const keptAfterRefusal = !!(store.get('relayKey') || {}).id;
          const accepted = await home.webContents.executeJavaScript(typed(secret), true);
          const saved = store.get('relayKey') || {};
          const key = relayKey();
          report('relay-form', {
            refused,
            keptAfterRefusal,
            accepted,
            stored: saved.id === keyId && !!saved.box,
            plain: fs.readFileSync(store.file, 'utf8').includes(secret),
            read: !!key && key.secret === secret,
            state: relayState(),
          });
        } catch (err) {
          report('relay-form', { error: String((err && err.message) || err) });
        }
      });
    }

    transport.whenOnline(15000).then((online) => {
      report('ready', { online, deskId: store.get('deskId'), password: store.get('oncePassword') });
    });
    if (TEST && process.env.PERCH_TEST_PHONE) runPhonePage(process.env.PERCH_TEST_PHONE);
    if (process.env.PERCH_TEST_CONNECT) {
      const [deskId, password] = process.env.PERCH_TEST_CONNECT.split(':');
      openViewer({ deskId, password, remember: false });
    }
  });

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (e) => e.preventDefault());
    if (TEST) {
      contents.on('console-message', (e) => {
        if (e.level === 'warning' || e.level === 'error') report('console', { level: e.level, message: e.message, source: e.sourceId, line: e.lineNumber });
      });
    }
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  app.on('before-quit', () => {
    quitting = true;
    winShell.releaseSystemKeys();
    if (deskHost) deskHost.shutdown();
    if (transport) transport.stop();
  });

  // Closing every window keeps the app in the tray so the desk stays reachable.
  app.on('window-all-closed', () => {
    if (TEST || !tray) app.quit();
  });
}
