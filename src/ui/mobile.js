// The phone app (Android WebView): connect to a desk, then drive it by touch, as a trackpad,
// or with a mouse plugged into the phone.
//
//   tap               left click            long press        right click
//   drag              move the pointer      double-tap, drag  hold the left button and drag
//   two-finger drag   scroll                pinch             zoom and pan the picture

import { Transport } from '../shared/transport';
import { normalizeDeskId } from '../shared/viewer-link';
import { textChange } from '../shared/text-change';
import { NET_SERVERS } from '../shared/netkind';
import { Viewer, fitVideo, pointOf, errorText } from './lib/viewer';
import { icon, hydrateIcons } from './lib/icons';

const $ = (id) => document.getElementById(id);
hydrateIcons();
const spaced = (id) => String(id).replace(/(\d{3})(?=\d)/g, '$1 ');
const native = window.PerchNative || null; // provided by the Android shell

const PHASES = {
  finding: 'Finding the desk',
  checking: 'Checking the password',
  waiting: 'Waiting to be let in',
  opening: 'Opening the screen',
  lane: 'Starting through the meeting servers',
};
const QUALITIES = [['fast', 'Fastest response'], ['balanced', 'Balanced'], ['sharp', 'Sharpest picture'], ['saver', 'Data saver']];
const SPEEDS = [['slow', 'Slow', 0.8], ['normal', 'Normal', 1.4], ['fast', 'Fast', 2.2]];

const prefs = {
  get(key, fallback) {
    try {
      return localStorage.getItem('perch.' + key) || fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem('perch.' + key, value);
    } catch {}
  },
};
const MODS = [['Ctrl', 'ControlLeft'], ['Alt', 'AltLeft'], ['Shift', 'ShiftLeft'], ['Win', 'MetaLeft']];
const KEYS = [
  ['Esc', 'Escape'], ['Tab', 'Tab'], ['←', 'ArrowLeft'], ['↑', 'ArrowUp'], ['↓', 'ArrowDown'], ['→', 'ArrowRight'],
  ['Del', 'Delete'], ['Home', 'Home'], ['End', 'End'], ['PgUp', 'PageUp'], ['PgDn', 'PageDown'],
  ['F2', 'F2'], ['F4', 'F4'], ['F5', 'F5'], ['F11', 'F11'],
];

// ---- saved desks (kept in the app's private storage) -----------------------------------

const recents = {
  list() {
    try {
      return JSON.parse(localStorage.getItem('perch.recents')) || [];
    } catch {
      return [];
    }
  },
  save(list) {
    localStorage.setItem('perch.recents', JSON.stringify(list.slice(0, 12)));
  },
  remember({ id, name, password }) {
    const list = this.list();
    const old = list.find((r) => r.id === id) || {};
    const entry = { id, name: name || old.name || '', at: Date.now() };
    if (password) entry.pw = password;
    else if (password === undefined && old.pw) entry.pw = old.pw;
    this.save([entry, ...list.filter((r) => r.id !== id)]);
  },
  forget(id) {
    this.save(this.list().filter((r) => r.id !== id));
  },
};

// Meeting servers: the built-in ones, unless this phone was given its own list.
function customBrokers() {
  const fromLink = new URLSearchParams(location.search).get('brokers');
  const text = fromLink || localStorage.getItem('perch.brokers') || '';
  return text.split(/[\s,]+/).filter((u) => /^wss?:\/\//.test(u));
}

const transport = new Transport({ urls: customBrokers() });
transport.start();

const video = $('video');
const stage = $('stage');
// A phone on mobile data often sits behind a network that hides the port it writes from. The
// Android shell can then write to the desk's door from many ports at once (Fan.java); it
// answers through window.perchFan.
const fan = native && native.fanOpen
  ? {
      open: ({ ip, port, token, n, inner }) =>
        new Promise((resolve) => {
          const give = setTimeout(() => resolve({ ok: false }), 6000);
          window.perchFan = (result) => {
            clearTimeout(give);
            resolve(result && typeof result === 'object' ? result : { ok: false });
          };
          native.fanOpen(String(ip), Number(port), String(token), Number(n), (inner || []).join(','));
        }),
      close: () => native.fanClose && native.fanClose(),
      // what this phone's network does with its ports (NetCheck.java answers through window.perchNet)
      probe: () =>
        native.netCheck
          ? new Promise((resolve) => {
              const give = setTimeout(() => resolve(null), 3000);
              window.perchNet = (rows) => {
                clearTimeout(give);
                resolve(Array.isArray(rows) ? rows : null);
              };
              native.netCheck(NET_SERVERS.join(','));
            })
          : null,
    }
  : null;

const viewer = new Viewer({
  transport,
  video,
  name: (native && native.deviceName && native.deviceName()) || 'Phone',
  platform: 'android',
  addresses: () => (native && native.localAddresses ? String(native.localAddresses()).split(',').filter(Boolean) : []),
  fan,
});

let current = null; // { deskId, password, remember }
let zoom = 1;
const pan = { x: 0, y: 0 };
let pointerMode = prefs.get('pointer', 'touch') === 'trackpad' ? 'trackpad' : 'touch';
let pointerSpeed = prefs.get('speed', 'normal');
let mouseBar = prefs.get('buttons', 'off') === 'on';
const aim = { x: 0.5, y: 0.5 }; // where the desk's pointer is, 0..1 across its screen

// ---- home ------------------------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// A saved password opens the desk straight away; otherwise its ID is filled in for you.
function openRecent(r) {
  if (r.pw) return start(r.id, r.pw, true);
  $('toId').value = spaced(r.id);
  $('toPw').value = '';
  $('toPw').focus();
}

const newTile = el('li', { className: 'tile' });
{
  const button = el('button', { className: 'tile-new', type: 'button' }, el('span', { className: 'chip' }, icon('plus')));
  button.setAttribute('aria-label', 'New desk');
  button.addEventListener('click', () => {
    $('toId').value = '';
    $('toPw').value = '';
    $('toId').focus();
  });
  newTile.append(button);
}

function renderRecents() {
  const list = recents.list();
  $('recentsCount').textContent = list.length === 0 ? 'None yet' : list.length === 1 ? '1 desk' : list.length + ' desks';
  $('noRecents').hidden = list.length > 0;
  $('recents').replaceChildren(
    newTile,
    ...list.map((r) => {
      const name = r.name || 'Desk ' + spaced(r.id);
      const open = el(
        'button',
        { className: 'tile-open', type: 'button' },
        icon('monitor'),
        el('b', { className: 'tile-name', textContent: name }),
        el('span', { className: 'tile-sub', textContent: spaced(r.id) })
      );
      open.addEventListener('click', () => openRecent(r));
      const forget = el('button', { className: 'tile-x', type: 'button' }, icon('trash'));
      forget.setAttribute('aria-label', 'Forget ' + name);
      forget.addEventListener('click', () => {
        recents.forget(r.id);
        renderRecents();
      });
      // teal opens straight away (the password is saved), coral asks for the password
      return el('li', { className: 'tile ' + (r.pw ? 'tile-teal' : 'tile-coral') }, open, forget);
    })
  );

  // The wide pill at the top is the desk used last, one tap away.
  const last = list[0];
  $('featureText').classList.toggle('wraps', !last);
  $('featureTitle').textContent = last ? last.name || 'Desk ' + spaced(last.id) : 'Reach your desk';
  $('featureSub').textContent = last
    ? spaced(last.id) + (last.pw ? '  ·  password saved' : '')
    : 'Open Perch on the PC, then enter the ID and password it shows';
  $('featureOpen').hidden = !last;
}
$('featureOpen').addEventListener('click', () => {
  const last = recents.list()[0];
  if (last) openRecent(last);
});

function showNet() {
  const own = customBrokers().length > 0;
  $('net').textContent = (own ? 'Your own' : 'Built-in') + (transport.connected ? ', connected' : ', not connected yet');
}
transport.on('status', showNet);

for (const [head, body] of [['recentsHead', 'recentsBody'], ['serversHead', 'serversBody']]) {
  $(head).addEventListener('click', () => {
    const open = $(head).getAttribute('aria-expanded') !== 'true';
    $(head).setAttribute('aria-expanded', String(open));
    $(body).hidden = !open;
  });
}
$('serversBtn').addEventListener('click', () => {
  if ($('serversHead').getAttribute('aria-expanded') !== 'true') $('serversHead').click();
  $('brokersInput').scrollIntoView({ block: 'center' });
  $('brokersInput').focus({ preventScroll: true });
});

$('toId').addEventListener('input', (e) => {
  e.target.value = spaced(e.target.value.replace(/\D/g, '').slice(0, 9));
});
$('showPw').addEventListener('click', (e) => {
  const button = e.currentTarget;
  const show = button.getAttribute('aria-pressed') !== 'true';
  button.setAttribute('aria-pressed', String(show));
  button.setAttribute('aria-label', show ? 'Hide the password' : 'Show the password');
  button.replaceChildren(icon(show ? 'eye-off' : 'eye'));
  $('toPw').type = show ? 'text' : 'password';
});
$('connectForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const deskId = normalizeDeskId($('toId').value);
  const password = $('toPw').value.trim();
  if (deskId.length !== 9) return ($('connectError').textContent = 'A desk ID has 9 digits');
  if (!password) return ($('connectError').textContent = 'Enter the password shown on that desk');
  start(deskId, password, $('remember').checked);
});

// ---- session ---------------------------------------------------------------------------

function start(deskId, password, remember) {
  current = { deskId, password, remember };
  $('connectError').textContent = '';
  if (document.activeElement) document.activeElement.blur();
  $('home').hidden = true;
  $('session').hidden = false;
  $('overlay').hidden = false;
  $('handle').hidden = true;
  zoom = 1;
  pan.x = pan.y = 0;
  viewer.connect(deskId, password);
}

// While a desk is shown the phone keeps its screen on and hides the system bars.
function nativeSession(on) {
  if (!native) return;
  if (native.keepAwake) native.keepAwake(on);
  if (native.immersive) native.immersive(on);
}

function backHome(message) {
  hideKeyboard();
  $('aim').hidden = true;
  $('mousebar').hidden = true;
  $('sheet').hidden = true;
  $('session').hidden = true;
  $('home').hidden = false;
  $('connectError').textContent = message || '';
  nativeSession(false);
  renderRecents();
}

viewer.on('phase', (phase) => {
  if (phase !== 'live') {
    $('overlayTitle').textContent = PHASES[phase] || PHASES.finding;
    $('overlayText').textContent =
      phase === 'finding' ? 'Looking for desk ' + spaced(current.deskId) : phase === 'lane' ? 'No direct path yet. The session starts this way and moves to a direct path when one opens' : '';
    return;
  }
  $('overlay').hidden = true;
  $('handle').hidden = false;
  recents.remember({ id: current.deskId, name: viewer.hostName, password: current.remember ? current.password : undefined });
  nativeSession(true);
  aim.x = aim.y = 0.5;
  pointerChanged();
  if (viewer.via === 'lane') toast('Started through the meeting servers. The session moves to a direct path when one opens', 6000);
  else toast(viewer.perms.control ? 'Connected to ' + (viewer.hostName || 'the desk') : 'Connected, view only');
});

// the session started through the meeting servers and has now moved up to a direct path
viewer.on('lifted', () => toast('Direct path found: full speed, with sound', 5000));

viewer.on('error', ({ code, detail }) => {
  const [title, text] = errorText(code, detail);
  const extra = code === 'busy' && detail ? '. Try again in about ' + (detail > 60 ? Math.ceil(detail / 60) + ' minutes' : 'a minute') : '';
  if (current) {
    $('toId').value = spaced(current.deskId);
    if (code !== 'wrong-password') $('toPw').value = current.password;
  }
  backHome([title, text].filter(Boolean).join('. ') + extra);
});

// A dropped connection keeps the password in the form for a quick retry; a session that was
// ended on purpose, by either side, does not leave it there.
viewer.on('ended', ({ reason }) => {
  if (reason !== 'lost') $('toPw').value = '';
  backHome(reason === 'lost' ? 'The connection to the desk dropped' : 'The desk ended the session');
});

function disconnect() {
  const wasLive = viewer.state === 'live';
  viewer.close();
  if (wasLive) $('toPw').value = '';
  backHome('');
}
$('cancelBtn').addEventListener('click', disconnect);

const layout = () => {
  fitVideo(video, stage, zoom, pan);
  placeAim();
};
new ResizeObserver(layout).observe(stage);
video.addEventListener('resize', layout);
video.addEventListener('loadedmetadata', layout);

let toastTimer = null;
function toast(text, ms = 2600) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), ms);
}

// ---- pointer ---------------------------------------------------------------------------
//
// Two ways to point with a finger, chosen under Controls:
//   touch     the pointer goes where the finger is
//   trackpad  the whole screen is a trackpad, the dark space around the picture included:
//             the finger pushes the pointer from wherever it is, and a tap clicks where the
//             pointer is, not where the finger is
// A mouse plugged into the phone, or paired with it, always works like a mouse.

const TAP_MS = 280;
const DOUBLE_MS = 360;
const LONG_MS = 560;
const SLOP = 12;
const BUTTON_OF_BIT = [0, 2, 1, 3, 4]; // PointerEvent.buttons bit -> mouse button

const touches = new Map();
let gesture = null; // { kind: 'one' | 'two', ... }
let lastTap = { at: 0, x: 0, y: 0 };
let markTimer = null;
let fingerAt = 0; // when a finger last moved the pointer
let mouseButtons = 0; // buttons a real mouse is holding
const barHeld = new Set(); // buttons held from the on-screen bar

const ready = () => viewer.state === 'live' && $('overlay').hidden;
const unit = (n) => Math.max(0, Math.min(1, n));
const trackpad = () => pointerMode === 'trackpad';

function showMark(clientX, clientY) {
  const box = stage.getBoundingClientRect();
  const m = $('mark');
  m.style.left = clientX - box.left + 'px';
  m.style.top = clientY - box.top + 'px';
  m.hidden = false;
  clearTimeout(markTimer);
  markTimer = setTimeout(() => (m.hidden = true), 700);
}

// The dot that shows where the desk's pointer is while the picture is used as a trackpad. It
// moves with the finger at once; the pointer in the picture follows a moment later.
function placeAim() {
  const dot = $('aim');
  const show = trackpad() && ready() && viewer.perms.control;
  dot.hidden = !show;
  if (!show) return;
  const v = video.getBoundingClientRect();
  const box = stage.getBoundingClientRect();
  dot.style.transform = `translate(${v.left - box.left + aim.x * v.width}px, ${v.top - box.top + aim.y * v.height}px)`;
}

function setAim(x, y) {
  aim.x = unit(x);
  aim.y = unit(y);
  placeAim();
}

// While the picture is zoomed in it slides along, so the pointer stays in view.
function follow() {
  if (zoom <= 1) return;
  const v = video.getBoundingClientRect();
  const box = stage.getBoundingClientRect();
  const x = v.left + aim.x * v.width;
  const y = v.top + aim.y * v.height;
  const edge = 56;
  const dx = x < box.left + edge ? box.left + edge - x : x > box.right - edge ? box.right - edge - x : 0;
  const dy = y < box.top + edge ? box.top + edge - y : y > box.bottom - edge ? box.bottom - edge - y : 0;
  if (!dx && !dy) return;
  pan.x += dx;
  pan.y += dy;
  layout();
}

// A finger moved by dx, dy on the glass: the pointer moves that far, more when the finger is quick.
function nudge(dx, dy, ms) {
  const v = video.getBoundingClientRect();
  if (!v.width || !v.height) return;
  const quick = Math.hypot(dx, dy) / Math.max(1, ms); // pixels per millisecond
  const speed = (SPEEDS.find(([id]) => id === pointerSpeed) || SPEEDS[1])[2];
  const gain = speed * (1 + Math.min(1.5, Math.max(0, quick - 0.25) * 1.1));
  setAim(aim.x + (dx * gain) / v.width, aim.y + (dy * gain) / v.height);
  fingerAt = performance.now();
  viewer.move(aim.x, aim.y);
  follow();
}

// A click where the finger is (touch) or where the pointer is (trackpad).
function click(button, clientX, clientY) {
  if (trackpad()) {
    const v = video.getBoundingClientRect();
    clientX = v.left + aim.x * v.width;
    clientY = v.top + aim.y * v.height;
  } else {
    const p = pointOf(video, clientX, clientY);
    setAim(p.x, p.y);
  }
  viewer.button(button, true, aim.x, aim.y);
  viewer.button(button, false, aim.x, aim.y);
  showMark(clientX, clientY);
}

// The left button for a drag: pressed where the drag began, released where it ended.
function hold(down, clientX, clientY) {
  if (!trackpad()) {
    const p = pointOf(video, clientX, clientY);
    setAim(p.x, p.y);
  }
  viewer.button(0, down, aim.x, aim.y);
}

function twoFinger() {
  const [a, b] = [...touches.values()];
  return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) };
}

// A real mouse: the pointer goes where it points, and each of its buttons is passed on.
function mouse(e) {
  const p = pointOf(video, e.clientX, e.clientY);
  setAim(p.x, p.y);
  const changed = e.buttons ^ mouseButtons;
  mouseButtons = e.buttons;
  if (!changed) return viewer.move(p.x, p.y);
  for (let bit = 0; bit < BUTTON_OF_BIT.length; bit++) {
    if (changed & (1 << bit)) viewer.button(BUTTON_OF_BIT[bit], (e.buttons & (1 << bit)) !== 0, p.x, p.y);
  }
}

stage.addEventListener('pointerdown', (e) => {
  if (!ready()) return;
  $('sheet').hidden = true;
  try {
    stage.setPointerCapture(e.pointerId);
  } catch {}
  if (e.pointerType === 'mouse') return mouse(e);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (touches.size === 1) {
    const now = performance.now();
    const near = trackpad() || Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40;
    const g = { kind: 'one', x0: e.clientX, y0: e.clientY, at: now, moved: false, second: near && now - lastTap.at < DOUBLE_MS, dragging: false, done: false, long: null, px: e.clientX, py: e.clientY, pt: e.timeStamp };
    g.long = setTimeout(() => {
      if (gesture !== g || g.moved) return;
      g.done = true;
      click(2, g.x0, g.y0);
      if (navigator.vibrate) navigator.vibrate(12);
    }, LONG_MS);
    gesture = g;
  } else if (touches.size === 2) {
    if (gesture && gesture.kind === 'one') {
      clearTimeout(gesture.long);
      if (gesture.dragging) hold(false, e.clientX, e.clientY);
    }
    const t = twoFinger();
    gesture = { kind: 'two', mode: '', at: performance.now(), start: t, last: t, zoom0: zoom };
  }
});

stage.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') {
    if (ready()) mouse(e);
    return;
  }
  const touch = touches.get(e.pointerId);
  if (!touch || !gesture) return;
  touch.x = e.clientX;
  touch.y = e.clientY;

  if (gesture.kind === 'one' && !gesture.done) {
    if (!gesture.moved) {
      if (Math.hypot(e.clientX - gesture.x0, e.clientY - gesture.y0) < SLOP) return;
      gesture.moved = true;
      clearTimeout(gesture.long);
      if (gesture.second) {
        hold(true, gesture.x0, gesture.y0);
        gesture.dragging = true;
      }
    }
    if (trackpad()) {
      nudge(e.clientX - gesture.px, e.clientY - gesture.py, e.timeStamp - gesture.pt);
    } else {
      const p = pointOf(video, e.clientX, e.clientY);
      setAim(p.x, p.y);
      viewer.move(p.x, p.y);
      showMark(e.clientX, e.clientY);
    }
    gesture.px = e.clientX;
    gesture.py = e.clientY;
    gesture.pt = e.timeStamp;
  } else if (gesture.kind === 'two' && touches.size === 2) {
    const t = twoFinger();
    if (!gesture.mode) {
      const spread = Math.abs(t.dist - gesture.start.dist);
      const travel = Math.hypot(t.cx - gesture.start.cx, t.cy - gesture.start.cy);
      if (spread < SLOP && travel < SLOP) return;
      gesture.mode = spread > travel ? 'pinch' : 'scroll';
    }
    if (gesture.mode === 'pinch') {
      zoom = Math.max(1, Math.min(6, gesture.zoom0 * (t.dist / gesture.start.dist)));
      pan.x += t.cx - gesture.last.cx;
      pan.y += t.cy - gesture.last.cy;
      layout();
    } else {
      viewer.wheel((gesture.last.cx - t.cx) * 3, (gesture.last.cy - t.cy) * 3);
    }
    gesture.last = t;
  }
});

function touchEnd(e) {
  if (e.pointerType === 'mouse') {
    if (ready()) mouse(e);
    return;
  }
  if (!touches.has(e.pointerId)) return;
  touches.delete(e.pointerId);
  if (!gesture) return;

  if (gesture.kind === 'one') {
    clearTimeout(gesture.long);
    if (gesture.dragging) {
      hold(false, e.clientX, e.clientY);
    } else if (!gesture.moved && !gesture.done) {
      click(0, gesture.x0, gesture.y0);
      lastTap = { at: performance.now(), x: gesture.x0, y: gesture.y0 };
    }
    gesture = null;
  } else if (touches.size === 0) {
    if (!gesture.mode && performance.now() - gesture.at < TAP_MS) click(2, gesture.start.cx, gesture.start.cy);
    gesture = null;
  }
}
stage.addEventListener('pointerup', touchEnd);
stage.addEventListener('pointercancel', touchEnd);
stage.addEventListener('contextmenu', (e) => e.preventDefault());
stage.addEventListener(
  'wheel',
  (e) => {
    if (!ready()) return;
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1.2;
    viewer.wheel(e.deltaX * scale, e.deltaY * scale);
  },
  { passive: false }
);

// The desk reports where its pointer is. Between strokes that is the truth: something on the
// desk may have moved it, or a screen edge stopped it.
viewer.on('cursor', (m) => {
  if (!trackpad() || typeof m.x !== 'number' || touches.size || performance.now() - fingerAt < 400) return;
  setAim(m.x, m.y);
});

// On-screen mouse buttons. Each is held for as long as it is pressed, so one finger can keep
// "Left" down while another drags; "Hold" keeps the left button down until it is tapped again.
function buildMouseBar() {
  const press = (index, down, button) => {
    if (down === barHeld.has(index)) return;
    if (down) barHeld.add(index);
    else barHeld.delete(index);
    button.setAttribute('aria-pressed', String(down));
    viewer.button(index, down, aim.x, aim.y);
  };
  const buttons = [['Left', 0], ['Middle', 1], ['Right', 2]].map(([label, index]) => {
    const b = el('button', { className: 'key', type: 'button', textContent: label });
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try {
        b.setPointerCapture(e.pointerId);
      } catch {}
      if (index === 0 && lock.getAttribute('aria-pressed') === 'true') lock.setAttribute('aria-pressed', 'false');
      press(index, true, b);
    });
    const up = () => press(index, false, b);
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
    return b;
  });
  const lock = el('button', { className: 'key', type: 'button', textContent: 'Hold' });
  lock.setAttribute('aria-pressed', 'false');
  lock.addEventListener('click', () => {
    const on = lock.getAttribute('aria-pressed') !== 'true';
    lock.setAttribute('aria-pressed', String(on));
    press(0, on, buttons[0]);
  });
  $('mousebar').replaceChildren(...buttons, lock);
}

function releaseBar() {
  if (!barHeld.size && !mouseButtons) return;
  barHeld.clear();
  mouseButtons = 0;
  for (const b of $('mousebar').children) b.setAttribute('aria-pressed', 'false');
}

// Called when the session starts and whenever a pointer setting changes.
function pointerChanged() {
  const control = viewer.state === 'live' && viewer.perms.control;
  viewer.wantCursor(control && trackpad());
  $('mousebar').hidden = !(control && mouseBar && $('dock').hidden);
  placeAim();
}
viewer.on('perms', pointerChanged);

function setPointerMode(mode) {
  pointerMode = mode;
  prefs.set('pointer', mode);
  if (mode === 'trackpad' && !prefs.get('buttons', '')) setMouseBar(true); // a trackpad wants buttons
  pointerChanged();
  toast(mode === 'trackpad' ? 'Trackpad: drag to move the pointer, tap to click' : 'Touch: tap where you want to click');
}

function setMouseBar(on) {
  mouseBar = on;
  prefs.set('buttons', on ? 'on' : 'off');
  if (!on && barHeld.size) {
    for (const index of barHeld) viewer.button(index, false, aim.x, aim.y);
    releaseBar();
  }
  pointerChanged();
}

// ---- keyboard --------------------------------------------------------------------------

// The phone's keyboard types into a hidden field, and every change to that field is replayed
// on the desk: characters that went away become Backspace, characters that appeared are typed.
// The field starts out padded, so Backspace has something to delete before anything is typed.
const ghost = $('ghost');
const PAD = ' '.repeat(32);
const PAD_LOW = 16; // refill below this, so Backspace never runs out
const PAD_HIGH = 256; // start again above this, so typed text does not pile up in the field
const latched = new Set();
let mirror = PAD; // what the field held after its last change
let padLeft = PAD.length; // how much of its start is still padding
let composing = false;
let tidyTimer = 0;
let lopsided = false; // a key went in with padding behind the caret

function resetGhost() {
  clearTimeout(tidyTimer);
  tidyTimer = 0;
  ghost.value = PAD;
  mirror = PAD;
  padLeft = PAD.length;
  lopsided = false;
  ghost.setSelectionRange(PAD.length, PAD.length);
}

// Android finishes a delete by putting the caret back where it expects it, after the page has
// seen the change. A refill done while handling the change left the caret one place short, and
// the next key then landed inside the padding. So the refill waits until the change is over,
// and it only happens when the field has run low, grown long, or ended up with padding behind
// the caret, which a later Backspace would mistake for typed text.
function tidySoon() {
  if (tidyTimer) return;
  tidyTimer = setTimeout(() => {
    tidyTimer = 0;
    if (composing) return;
    if (lopsided || mirror.length < PAD_LOW || mirror.length > PAD_HIGH) resetGhost();
  }, 0);
}

function withMods(send) {
  const mods = [...latched];
  for (const code of mods) viewer.key(code, true);
  send();
  for (const code of mods.reverse()) viewer.key(code, false);
  if (mods.length) {
    latched.clear();
    renderMods();
  }
}

function press(code) {
  withMods(() => {
    viewer.key(code, true);
    viewer.key(code, false);
  });
}

function codeFor(char) {
  if (/^[a-z]$/i.test(char)) return 'Key' + char.toUpperCase();
  if (/^[0-9]$/.test(char)) return 'Digit' + char;
  return { ' ': 'Space', '\n': 'Enter' }[char] || null;
}

function typed(text) {
  if (!latched.size) return viewer.text(text);
  for (const char of text) {
    const code = codeFor(char);
    if (code) press(code);
    else viewer.text(char);
  }
}

ghost.addEventListener('compositionstart', () => (composing = true));
ghost.addEventListener('compositionend', () => {
  composing = false;
  tidySoon();
});
ghost.addEventListener('input', (e) => {
  const now = ghost.value;
  const change = textChange(mirror, now, ghost.selectionEnd, padLeft);
  mirror = now;
  padLeft = change.pad;
  if (change.behind) lopsided = true;
  for (let i = change.removed; i > 0; i--) press('Backspace');
  // Padding went as well: the keyboard deleted and nothing typed here was left to take. The
  // desk gets one delete for that however much padding it was, a whole word if that is what
  // the keyboard asked for. Never one Backspace per character of padding.
  if (change.padRemoved) {
    if (e.inputType === 'deleteWordBackward') viewer.chord(['ControlLeft', 'Backspace']);
    else press('Backspace');
  }
  if (change.added) typed(change.added);
  tidySoon();
});

// Keys that are not text: a keyboard plugged into the phone, or the on-screen keyboard's own
// cursor keys. They go to the desk instead of moving the caret in the hidden field.
const PASS_KEYS = new Set([
  'Escape', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);
const HELD = [['ctrlKey', 'ControlLeft'], ['altKey', 'AltLeft'], ['shiftKey', 'ShiftLeft'], ['metaKey', 'MetaLeft']];
// Backspace and Enter are left out on purpose. The on-screen keyboard sends those two as key
// presses too, and after a plugged-in keyboard's Ctrl it can go on reporting Ctrl as held. They
// go through the hidden field like any other typing, where a stale Ctrl cannot reach the desk.
const SHORTCUT_KEY = /^(Key[A-Z]|Digit[0-9]|Space)$/;

// Some keyboards report which key it was only by name, with no position code.
function codeOf(e) {
  if (e.code) return e.code;
  const key = e.key || '';
  if (PASS_KEYS.has(key) || key === 'Enter' || key === 'Backspace') return key;
  return codeFor(key) || '';
}

ghost.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return; // the on-screen keyboard's text keys
  const code = codeOf(e);
  const shortcut = (e.ctrlKey || e.altKey || e.metaKey) && SHORTCUT_KEY.test(code);
  if (!PASS_KEYS.has(code) && !shortcut) return;
  e.preventDefault();
  const held = HELD.filter(([flag]) => e[flag]).map(([, mod]) => mod);
  if (held.length) viewer.chord([...held, code]);
  else press(code);
});

// The caret belongs at the end. If something moves it, such as a cursor swipe on the space
// bar, it goes back, so Backspace always has the padding to work on.
document.addEventListener('selectionchange', () => {
  if (document.activeElement !== ghost || composing) return;
  const end = ghost.value.length;
  if (ghost.selectionStart !== end || ghost.selectionEnd !== end) ghost.setSelectionRange(end, end);
});

function renderMods() {
  for (const button of $('modRow').querySelectorAll('[data-mod]')) {
    button.setAttribute('aria-pressed', String(latched.has(button.dataset.mod)));
  }
}

function buildDock() {
  const mods = MODS.map(([label, code]) => {
    const b = el('button', { className: 'key', type: 'button', textContent: label });
    b.dataset.mod = code;
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => {
      if (latched.has(code)) latched.delete(code);
      else latched.add(code);
      renderMods();
      ghost.focus();
    });
    return b;
  });
  const hide = el('button', { className: 'key key-end', type: 'button', textContent: 'Hide keys' });
  hide.addEventListener('click', hideKeyboard);
  $('modRow').replaceChildren(...mods, hide);
  $('keyRow').replaceChildren(
    ...KEYS.map(([label, code]) => {
      const b = el('button', { className: 'key', type: 'button', textContent: label });
      b.addEventListener('click', () => {
        press(code);
        ghost.focus();
      });
      return b;
    })
  );
}

function showKeyboard() {
  $('sheet').hidden = true;
  $('dock').hidden = false;
  $('handle').hidden = true;
  $('mousebar').hidden = true;
  resetGhost();
  ghost.focus();
}

function hideKeyboard() {
  ghost.blur();
  resetGhost(); // nothing typed for the desk stays behind in the hidden field
  $('dock').hidden = true;
  $('handle').hidden = viewer.state !== 'live';
  latched.clear();
  renderMods();
  $('mousebar').hidden = !(viewer.state === 'live' && viewer.perms.control && mouseBar);
}

// Android's back gesture closes the on-screen keyboard without telling the page. The page only
// sees itself grow taller, so that is the cue to put the key row away as well.
let keyboardSize = null; // the page's size while the keyboard is open
window.addEventListener('resize', () => {
  if ($('dock').hidden) {
    keyboardSize = null;
    return;
  }
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (!keyboardSize || keyboardSize.w !== w || h < keyboardSize.h) keyboardSize = { w, h };
  else if (h - keyboardSize.h > 120) hideKeyboard();
});

// ---- controls sheet --------------------------------------------------------------------

function openSheet() {
  const items = [];
  const add = (label, run, checked) => {
    const b = el('button', { className: 'menu-item', type: 'button', textContent: label });
    b.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
    if (checked !== undefined) b.setAttribute('aria-checked', String(checked));
    b.addEventListener('click', () => {
      $('sheet').hidden = true;
      run();
    });
    items.push(b);
  };
  const heading = (text) => items.push(el('h2', { textContent: text }));

  if (viewer.perms.control) {
    add('Keyboard', showKeyboard);
    add('Start menu', () => viewer.chord(['MetaLeft']));
    add('Switch window', () => viewer.chord(['AltLeft', 'Tab']));
  }
  if (zoom > 1) {
    add('Show the whole screen', () => {
      zoom = 1;
      pan.x = pan.y = 0;
      layout();
    });
  }
  if (viewer.perms.sound) {
    add(video.muted ? 'Turn sound on' : 'Turn sound off', () => {
      video.muted = !video.muted;
      if (!video.muted) video.play().catch(() => {});
    });
  }
  if (viewer.perms.control) {
    heading('Pointer');
    add('Touch: the pointer goes where the finger is', () => setPointerMode('touch'), pointerMode === 'touch');
    add('Trackpad: the finger pushes the pointer', () => setPointerMode('trackpad'), pointerMode === 'trackpad');
    add(mouseBar ? 'Hide the mouse buttons' : 'Show the mouse buttons', () => setMouseBar(!mouseBar));
    if (trackpad()) {
      heading('Pointer speed');
      SPEEDS.forEach(([id, label]) =>
        add(label, () => {
          pointerSpeed = id;
          prefs.set('speed', id);
        }, id === pointerSpeed)
      );
    }
  }
  if (viewer.displays.length > 1) {
    heading('Screen');
    viewer.displays.forEach((d, i) =>
      add(`${d.label || 'Screen ' + (i + 1)}  ${d.width}×${d.height}`, () => viewer.setDisplay(d.id), d.id === viewer.display)
    );
  }
  heading('Picture');
  const quality = viewer.quality === 'smooth' ? 'fast' : viewer.quality;
  QUALITIES.forEach(([id, label]) => add(label, () => viewer.setQuality(id), id === quality));
  heading('Session');
  add('Disconnect', disconnect);
  $('sheet').replaceChildren(...items);
  $('sheet').hidden = false;
}

$('handle').addEventListener('click', () => {
  if ($('sheet').hidden) openSheet();
  else $('sheet').hidden = true;
});

// The Android back button: close what is open, then leave the session. Leaving takes two
// presses, because a drag that starts at the edge of the screen also counts as "back".
let backAskedAt = 0;
window.perchBack = () => {
  if ($('session').hidden) return false;
  if (!$('sheet').hidden) $('sheet').hidden = true;
  else if (!$('dock').hidden) hideKeyboard();
  else if (Date.now() - backAskedAt < 2500) disconnect();
  else {
    backAskedAt = Date.now();
    toast('Press back again to disconnect');
  }
  return true;
};

document.addEventListener('visibilitychange', () => {
  if (!document.hidden || viewer.state !== 'live') return;
  viewer.release();
  releaseBar();
});

$('brokersInput').value = (localStorage.getItem('perch.brokers') || '').split(/[\s,]+/).filter(Boolean).join('\n');
$('brokersInput').addEventListener('change', (e) => {
  localStorage.setItem('perch.brokers', e.target.value.trim());
  location.reload();
});

buildDock();
buildMouseBar();
renderRecents();
showNet();
