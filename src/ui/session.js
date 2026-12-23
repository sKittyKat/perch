// The viewer window on Windows: shows another desk's screen, sends it this PC's mouse and
// keyboard, and moves files between the two.

import { Transport } from '../shared/transport';
import { Viewer, fitVideo, pointOf, errorText } from './lib/viewer';
import { createFiles, sizeText, why } from './session-files';

const perch = window.perch;
const $ = (id) => document.getElementById(id);
const spaced = (id) => String(id).replace(/(\d{3})(?=\d)/g, '$1 ');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const PHASES = {
  finding: ['Finding the desk', ''],
  checking: ['Checking the password', ''],
  waiting: ['Waiting to be let in', 'Someone at that desk has to allow the connection'],
  opening: ['Opening the screen', ''],
  lane: ['Starting through the meeting servers', 'No direct path yet. The session starts this way and moves to a direct path when one opens'],
};
const QUALITIES = [
  ['fast', 'Fastest response'],
  ['balanced', 'Balanced'],
  ['sharp', 'Sharpest picture'],
  ['saver', 'Data saver'],
];
const KEY_ACTIONS = [
  ['Start menu', { chord: ['MetaLeft'] }],
  ['Switch window  (Alt+Tab)', { chord: ['AltLeft', 'Tab'] }],
  ['Show desktop  (Win+D)', { chord: ['MetaLeft', 'KeyD'] }],
  ['Task Manager  (Ctrl+Shift+Esc)', { chord: ['ControlLeft', 'ShiftLeft', 'Escape'] }],
  ['Close window  (Alt+F4)', { chord: ['AltLeft', 'F4'] }],
  ['Run  (Win+R)', { chord: ['MetaLeft', 'KeyR'] }],
  ['Print screen', { chord: ['PrintScreen'] }],
  ['Type my clipboard', { typeClipboard: true }],
  ['Lock that desk', { action: 'lock' }],
];
// Files copied on the desk are brought over on their own when they are this small.
const AUTO_CLIP_BYTES = 64 * 1024 * 1024;

const saved = (key, fallback) => {
  try {
    return localStorage.getItem('perch.' + key) || fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem('perch.' + key, value);
  } catch {}
};

async function main() {
  const config = await perch.invoke('viewer:config');
  if (!config) return;
  const transport = new Transport({ urls: config.brokers });
  transport.start();

  const video = $('video');
  const stage = $('stage');
  const viewer = new Viewer({
    transport,
    video,
    name: config.name,
    platform: config.platform,
    nearby: (address) => perch.invoke('net:detours', { address }),
    natKind: () => perch.invoke('net:nat'),
    fan: { open: (options) => perch.invoke('fan:open', options), close: () => perch.invoke('fan:close'), probe: () => perch.invoke('fan:probe') },
    testDetour: config.testDetour,
    relayOnly: config.relayOnly,
    slowFrame: config.slowFrame,
  });
  let password = config.password;
  let lastClip = '';
  let statsTimer = null;
  let sysKeys = saved('syskeys', 'on') === 'on';
  let grabbing = false;

  $('deskName').textContent = config.knownName || spaced(config.deskId);
  video.muted = !!config.test || saved('sound', 'on') === 'off';

  // ---- overlay ------------------------------------------------------------------------

  function showOverlay(title, text, { form = false, focusPassword = false } = {}) {
    $('overlay').hidden = false;
    $('overlayTitle').textContent = title;
    $('overlayText').textContent = text;
    $('overlayText').hidden = !text;
    $('retryForm').hidden = !form;
    if (form) {
      $('retryPassword').value = password;
      if (focusPassword) $('retryPassword').select();
      else $('retryBtn').focus();
    }
    updateGrab();
  }

  function setState(word, tone) {
    $('state').textContent = word;
    $('state').dataset.tone = tone || '';
  }

  function connect() {
    if (!password) {
      setState('', '');
      showOverlay('Password needed', 'Enter the password shown on desk ' + spaced(config.deskId), { form: true, focusPassword: true });
      $('retryBtn').textContent = 'Connect';
      return;
    }
    $('retryBtn').textContent = 'Try again';
    setState('connecting', 'wait');
    viewer.connect(config.deskId, password);
  }

  viewer.on('phase', (phase) => {
    if (phase === 'live') {
      $('overlay').hidden = true;
      $('tools').hidden = false;
      setState('connected', 'good');
      $('deskName').textContent = viewer.hostName || spaced(config.deskId);
      files.setDeskName(viewer.hostName);
      perch.invoke('viewer:live', { hostName: viewer.hostName, password });
      refreshTools();
      clearInterval(statsTimer);
      statsTimer = setInterval(showStats, 1000);
      syncClipboard();
      if (viewer.via === 'lane') toast('Started through the meeting servers: a slower picture, no sound yet. The session moves to a direct path by itself when one opens.', { ms: 9000 });
      if (config.test) selfTest();
      return;
    }
    const [title, text] = PHASES[phase] || PHASES.finding;
    showOverlay(title, phase === 'finding' ? 'Looking for desk ' + spaced(config.deskId) : text);
  });

  function stopped() {
    clearInterval(statsTimer);
    $('tools').hidden = true;
    $('stats').textContent = '';
    $('toast').hidden = true;
    closeMenus();
    files.close();
    video.style.cursor = '';
    if (document.fullscreenElement) document.exitFullscreen();
  }

  viewer.on('error', ({ code, detail }) => {
    stopped();
    setState('not connected', 'bad');
    let [title, text] = errorText(code, detail);
    if (!text) text = 'Something went wrong while connecting';
    if (code === 'busy' && detail) text = 'That desk is refusing attempts for about ' + (detail > 60 ? Math.ceil(detail / 60) + ' more minutes' : 'a minute');
    showOverlay(title, text, { form: true, focusPassword: code === 'wrong-password' });
    if (config.test) perch.send('test:report', { step: 'error', code, detail });
  });

  viewer.on('ended', ({ reason }) => {
    stopped();
    setState('ended', '');
    showOverlay(
      reason === 'lost' ? 'Connection lost' : 'Session ended',
      reason === 'lost' ? 'The link to the desk dropped' : 'The desk ended the session',
      { form: true }
    );
  });

  viewer.on('unstable', (unstable) => {
    if (viewer.state === 'live') setState(unstable ? 'reconnecting' : 'connected', unstable ? 'wait' : 'good');
  });

  $('retryForm').addEventListener('submit', (e) => {
    e.preventDefault();
    password = $('retryPassword').value.trim();
    connect();
  });
  $('closeBtn').addEventListener('click', () => perch.invoke('viewer:close'));

  // ---- notices ------------------------------------------------------------------------

  let toastTimer = null;
  // options: sticky (stays until replaced), action: [label, run], ms: how long it stays
  function toast(text, { sticky = false, action = null, ms = 4000 } = {}) {
    const box = $('toast');
    box.replaceChildren(text);
    if (action) {
      const button = document.createElement('button');
      button.className = 'toast-act';
      button.type = 'button';
      button.textContent = action[0];
      button.addEventListener('click', () => {
        box.hidden = true;
        action[1]();
      });
      box.append(button);
    }
    box.hidden = false;
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(() => (box.hidden = true), action ? Math.max(ms, 12000) : ms);
  }

  // ---- files --------------------------------------------------------------------------

  const files = createFiles({
    viewer,
    perch,
    root: $('files'),
    toast,
    onOpenChange: (open) => {
      $('fileBtn').setAttribute('aria-pressed', String(open));
      if (open) viewer.release();
      updateGrab();
    },
  });

  // ---- layout -------------------------------------------------------------------------

  const layout = () => fitVideo(video, stage);
  new ResizeObserver(layout).observe(stage);
  video.addEventListener('resize', layout);
  video.addEventListener('loadedmetadata', layout);

  // ---- mouse --------------------------------------------------------------------------

  const live = () => viewer.state === 'live' && $('overlay').hidden && !files.opened;

  video.addEventListener('pointermove', (e) => {
    if (!live()) return;
    const p = pointOf(video, e.clientX, e.clientY);
    viewer.move(p.x, p.y);
  });
  video.addEventListener('pointerdown', (e) => {
    if (!live()) return;
    e.preventDefault();
    closeMenus();
    video.setPointerCapture(e.pointerId);
    const p = pointOf(video, e.clientX, e.clientY);
    viewer.button(e.button, true, p.x, p.y);
  });
  video.addEventListener('pointerup', (e) => {
    if (!live()) return;
    const p = pointOf(video, e.clientX, e.clientY);
    viewer.button(e.button, false, p.x, p.y);
  });
  video.addEventListener('contextmenu', (e) => e.preventDefault());
  // the two extra buttons on a mouse would otherwise go back and forward in this window
  video.addEventListener('auxclick', (e) => e.preventDefault());
  stage.addEventListener(
    'wheel',
    (e) => {
      if (!live()) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1.2;
      viewer.wheel(e.deltaX * unit, e.deltaY * unit);
    },
    { passive: false }
  );

  // The desk says which shape its pointer has; this PC's pointer takes it at once, without
  // waiting for the picture.
  viewer.on('cursor', (m) => {
    if (m.c) video.style.cursor = viewer.perms.control ? m.c : 'default';
  });

  // ---- keyboard -----------------------------------------------------------------------

  // Ctrl+Alt+Shift with a letter is for this window; everything else goes to the desk.
  const LOCAL_KEYS = { KeyF: () => toggleFull(), KeyS: () => nextScreen(), KeyE: () => openFiles() };
  const keptHere = new Set();
  const typingLocally = (e) => e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement;

  window.addEventListener('keydown', (e) => {
    if (viewer.state === 'live' && e.ctrlKey && e.altKey && e.shiftKey && LOCAL_KEYS[e.code]) {
      e.preventDefault();
      if (e.repeat) return;
      keptHere.add(e.code);
      viewer.release();
      LOCAL_KEYS[e.code]();
      return;
    }
    if (!live() || typingLocally(e) || openMenu) return;
    e.preventDefault();
    // Ctrl+V with files copied on this PC: they are sent over first, then pasted there
    if (e.code === 'KeyV' && e.ctrlKey && !e.altKey && !e.shiftKey && localClip && canShareFiles()) {
      keptHere.add(e.code);
      if (!e.repeat) pasteFilesOnDesk();
      return;
    }
    viewer.key(e.code, true);
  });
  window.addEventListener('keyup', (e) => {
    if (keptHere.delete(e.code)) return e.preventDefault();
    if (!live() || typingLocally(e) || openMenu) return;
    e.preventDefault();
    viewer.key(e.code, false);
  });
  window.addEventListener('blur', () => viewer.release());

  // The Windows key, Alt+Tab and their like never reach a web page. While this window is in
  // front the app takes them before Windows does and hands them over here.
  function updateGrab() {
    const on = sysKeys && viewer.state === 'live' && viewer.perms.control && $('overlay').hidden && !files.opened && !openMenu;
    if (on === grabbing) return;
    grabbing = on;
    perch.send('viewer:grab', on);
  }
  perch.on('viewer:syskey', ({ code, down }) => {
    if (grabbing && live()) viewer.key(code, down);
  });

  // ---- clipboard ----------------------------------------------------------------------

  let localClip = null; // files copied on this PC and not yet pasted on the desk
  let localSeq = -1;
  let deskClip = null; // files copied on the desk
  let pasting = false;
  const canShareFiles = () => viewer.state === 'live' && viewer.perms.manage && viewer.perms.clipboard;

  async function syncClipboard() {
    if (viewer.state !== 'live' || !viewer.perms.clipboard) return;
    if (viewer.perms.manage) {
      const res = await perch.invoke('local:clip-read');
      if (res.ok && res.seq !== localSeq) {
        localSeq = res.seq;
        localClip = res.items.length ? { seq: res.seq, items: res.items, sent: false } : null;
      }
    }
    const text = await perch.invoke('clip:read');
    if (!text || text === lastClip) return;
    lastClip = text;
    viewer.sendClipboard(text);
  }
  window.addEventListener('focus', syncClipboard);
  viewer.on('clip', (text) => {
    lastClip = text;
    perch.invoke('clip:write', text);
  });

  const countText = (items) => (items.length === 1 ? `“${items[0].n}”` : plural(items.length, 'item'));

  async function pasteFilesOnDesk() {
    const clip = localClip;
    const paste = () => {
      viewer.release();
      viewer.chord(['ControlLeft', 'KeyV']);
    };
    if (clip.sent) return paste(); // already on the desk's clipboard
    if (pasting) return;
    pasting = true;
    try {
      const begin = await viewer.filesCall('clip-begin');
      if (!begin.ok) return toast('Not pasted: ' + why(begin.reason));
      const job = await files.upload(clip.items, { clip: begin.token }, null, { doneText: `Pasting ${countText(clip.items)} on the desk` });
      if (job.state !== 'done') return;
      const done = await viewer.filesCall('clip-commit', { token: begin.token });
      if (!done.ok) return toast('The files reached the desk but could not be put on its clipboard');
      clip.sent = true;
      paste();
      if (config.test) perch.send('test:report', { step: 'paste', ok: true, count: done.count });
    } finally {
      pasting = false;
    }
  }

  async function bringClipboard(clip, quiet) {
    const begin = await perch.invoke('local:clip-begin');
    if (!begin.ok) return;
    const job = await files.download(clip.items, { clip: begin.token }, null, { quiet });
    if (job.state !== 'done' || deskClip !== clip) return;
    const done = await perch.invoke('local:clip-commit', { token: begin.token });
    if (!done.ok) return toast('The files arrived but could not be put on the clipboard');
    localSeq = done.seq; // our own change
    localClip = null;
    if (config.test) perch.send('test:report', { step: 'brought', ok: true, count: clip.items.length });
    toast(`${countText(clip.items)} copied on the desk: paste on this PC with Ctrl+V`);
  }

  viewer.on('clipfiles', ({ items, count }) => {
    if (!canShareFiles()) return;
    deskClip = items.length ? { items, count } : null;
    if (!deskClip) return;
    const bytes = items.reduce((sum, item) => sum + (item.s || 0), 0);
    const small = count === items.length && items.every((item) => !item.d) && bytes <= AUTO_CLIP_BYTES;
    if (config.test) perch.send('test:report', { step: 'clipfiles', count, small });
    if (small) return bringClipboard(deskClip, true);
    const clip = deskClip;
    toast(`${countText(items)} copied on the desk` + (bytes ? ` · ${sizeText(bytes)}` : ''), { action: ['Bring to this PC', () => bringClipboard(clip, false)] });
  });

  // ---- toolbar ------------------------------------------------------------------------

  let openMenu = null;
  function closeMenus() {
    if (!openMenu) return;
    openMenu.menu.hidden = true;
    openMenu.button.setAttribute('aria-expanded', 'false');
    openMenu = null;
    updateGrab();
  }
  function toggleMenu(button, menu, items) {
    const wasOpen = openMenu && openMenu.menu === menu;
    closeMenus();
    if (wasOpen) return;
    menu.replaceChildren(
      ...items.map(([label, run, checked, kind]) => {
        const item = document.createElement('button');
        item.className = 'menu-item';
        item.setAttribute('role', checked === undefined ? 'menuitem' : kind === 'check' ? 'menuitemcheckbox' : 'menuitemradio');
        if (checked !== undefined) item.setAttribute('aria-checked', String(checked));
        item.textContent = label;
        item.addEventListener('click', () => {
          closeMenus();
          run();
        });
        return item;
      })
    );
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    openMenu = { button, menu };
    viewer.release();
    updateGrab();
    menu.firstElementChild.focus();
  }
  window.addEventListener('keydown', (e) => {
    if (openMenu && e.key === 'Escape') {
      const { button } = openMenu;
      closeMenus();
      button.focus();
    }
  });
  stage.addEventListener('pointerdown', closeMenus);

  function refreshTools() {
    const p = viewer.perms;
    $('displayBtn').parentElement.hidden = viewer.displays.length < 2;
    $('fileBtn').hidden = !p.files;
    $('fileBtn').textContent = p.manage ? 'Files' : 'Send file';
    $('fileBtn').title = p.manage ? 'Browse and copy files (Ctrl+Alt+Shift+E)' : "Send a file to that desk's Downloads\\Perch folder";
    $('soundBtn').hidden = !p.sound;
    $('keysBtn').parentElement.hidden = !p.control;
    $('soundBtn').textContent = video.muted ? 'Sound off' : 'Sound on';
    $('soundBtn').setAttribute('aria-pressed', String(!video.muted));
    setState(p.control ? 'connected' : 'view only', 'good');
    if (!p.control) video.style.cursor = 'default';
    if (!p.manage) files.close();
    updateGrab();
  }
  viewer.on('hello', refreshTools);
  // the session started through the meeting servers and has now moved up to a direct path
  viewer.on('lifted', () => {
    refreshTools();
    toast('Direct path found. The session now runs at full speed, with sound.', { ms: 6000 });
    if (config.test) liftedTest();
  });
  viewer.on('perms', refreshTools);

  function nextScreen() {
    const all = viewer.displays;
    if (all.length < 2) return;
    const at = all.findIndex((d) => d.id === viewer.display);
    viewer.setDisplay(all[(at + 1) % all.length].id);
  }

  $('displayBtn').addEventListener('click', () =>
    toggleMenu($('displayBtn'), $('displayMenu'), [
      ...viewer.displays.map((d, i) => [
        `${d.label || 'Screen ' + (i + 1)}  ${d.width}×${d.height}`,
        () => viewer.setDisplay(d.id),
        d.id === viewer.display,
      ]),
      ['Next screen  (Ctrl+Alt+Shift+S)', nextScreen],
    ])
  );
  $('qualityBtn').addEventListener('click', () => {
    const current = viewer.quality === 'smooth' ? 'fast' : viewer.quality;
    toggleMenu(
      $('qualityBtn'),
      $('qualityMenu'),
      QUALITIES.map(([id, label]) => [label, () => viewer.setQuality(id), id === current])
    );
  });
  $('keysBtn').addEventListener('click', () =>
    toggleMenu($('keysBtn'), $('keysMenu'), [
      [
        'Windows shortcuts go to the desk',
        () => {
          sysKeys = !sysKeys;
          save('syskeys', sysKeys ? 'on' : 'off');
          updateGrab();
          toast(sysKeys ? 'The Windows key and Alt+Tab now go to the desk while this window is in front' : 'The Windows key and Alt+Tab stay on this PC');
        },
        sysKeys,
        'check',
      ],
      ...KEY_ACTIONS.map(([label, what]) => [
        label,
        async () => {
          if (what.chord) viewer.chord(what.chord);
          else if (what.action === 'lock') {
            // The Windows sign-in screen cannot be seen or typed into from here, so locking is one-way.
            if (confirm('Lock that desk? Someone at the PC will have to sign in again before you can use it from here.')) viewer.action('lock');
          } else if (what.action) viewer.action(what.action);
          else if (what.typeClipboard) viewer.text(await perch.invoke('clip:read'));
        },
      ]),
    ])
  );
  $('soundBtn').addEventListener('click', () => {
    video.muted = !video.muted;
    save('sound', video.muted ? 'off' : 'on');
    refreshTools();
  });
  $('endBtn').addEventListener('click', () => {
    if (files.busy && !confirm('Files are still being copied. Disconnect anyway?')) return;
    viewer.close();
    perch.invoke('viewer:close');
  });

  async function toggleFull() {
    if (document.fullscreenElement) return document.exitFullscreen();
    await document.documentElement.requestFullscreen();
    if (navigator.keyboard && navigator.keyboard.lock) navigator.keyboard.lock().catch(() => {});
  }
  $('fullBtn').addEventListener('click', toggleFull);
  document.addEventListener('fullscreenchange', () => {
    const on = !!document.fullscreenElement;
    document.body.classList.toggle('full', on);
    $('fullBtn').textContent = on ? 'Exit full screen' : 'Full screen';
    if (!on && navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock();
  });
  // In full screen the bar slides away; touching the top edge brings it back.
  window.addEventListener('mousemove', (e) => {
    if (!document.fullscreenElement) return;
    if (e.clientY <= 2) document.body.classList.add('peek');
    else if (e.clientY > 60 && !openMenu) document.body.classList.remove('peek');
  });

  // ---- sending files ------------------------------------------------------------------

  function openFiles() {
    if (viewer.state !== 'live' || !viewer.perms.files) return;
    if (!viewer.perms.manage) return $('filePick').click();
    closeMenus();
    if (files.opened) files.close();
    else files.open();
  }
  $('fileBtn').addEventListener('click', openFiles);

  // Without the right to browse the desk, a file can still be sent to its received folder.
  async function sendFiles(list) {
    for (const file of list) {
      toast('Sending ' + file.name, { sticky: true });
      const result = await viewer.sendFile(file, (done) => toast(`Sending ${file.name} · ${Math.round(done * 100)}%`, { sticky: true }));
      toast(result.ok ? `${file.name} is in that desk's Downloads\\Perch folder` : `${file.name} was not sent: ${why(result.reason)}`);
      if (!result.ok) break;
    }
  }
  $('filePick').addEventListener('change', () => {
    sendFiles([...$('filePick').files]);
    $('filePick').value = '';
  });

  // Files dropped on the picture go to the desk's received folder, folders included.
  async function dropOnDesk(list) {
    if (!viewer.perms.manage) return sendFiles(list.filter((f) => f.size || f.type));
    const inbox = await viewer.filesCall('inbox');
    if (!inbox.ok) return toast('Not sent: ' + why(inbox.reason));
    const names = list.length === 1 ? list[0].name : plural(list.length, 'item');
    files.uploadDropped(list, { dir: inbox.path }, null, { doneText: `${names} is in that desk's Downloads\\Perch folder`.replace('items is', 'items are') });
  }
  let dragDepth = 0;
  const canDrop = (e) => live() && viewer.perms.files && e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!canDrop(e)) return;
    dragDepth++;
    $('drop').hidden = false;
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('drop').hidden = true;
  });
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!canDrop(e)) e.dataTransfer.dropEffect = 'none';
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('drop').hidden = true;
    if (canDrop(e)) dropOnDesk([...e.dataTransfer.files]);
  });

  // ---- status line --------------------------------------------------------------------

  async function showStats() {
    const s = await viewer.stats();
    if (!s) return;
    const parts = [`${s.fps} fps`, `${(s.kbps / 1000).toFixed(1)} Mbps`];
    if (s.delayMs != null) parts.push(`${s.delayMs} ms delay`);
    else if (s.rttMs != null) parts.push(`${s.rttMs} ms`);
    parts.push(s.route);
    $('stats').textContent = parts.join('  ·  ');
    $('stats').title =
      `${s.width}×${s.height} ${s.codec}` +
      (s.rttMs != null ? ` · there and back on the network ${s.rttMs} ms` : '') +
      (s.bufferMs != null ? ` · waiting and decoding here ${s.bufferMs} ms` : '');
  }

  // ---- automated check (npm run selftest) ---------------------------------------------

  // A pointer move, sent a few times as a hand would: moves travel on a channel that may lose
  // one, because the next replaces it.
  async function point(x, y) {
    for (let i = 0; i < 3; i++) {
      viewer.move(x, y);
      await new Promise((r) => setTimeout(r, 180));
    }
  }

  // What the session looks like a few seconds after it moved up to the direct path.
  let liftedSeen = null; // the rest of the self-test waits for it before it changes the screen
  function liftedTest() {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    liftedSeen = (async () => {
      await wait(1200);
      await viewer.stats();
      await wait(1000);
      const stats = await viewer.stats();
      perch.send('test:report', { step: 'lifted', ...stats, sound: viewer.perms.sound, track: !!(video.srcObject && video.srcObject.getAudioTracks().length) });
      await point(0.6, 0.4);
    })();
  }

  async function selfTest() {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const say = (step, data) => perch.send('test:report', { step, ...data });
    await wait(3500);
    await viewer.stats();
    await wait(1000);
    const stats = await viewer.stats();
    say('video', { ...stats, displays: viewer.displays.length, control: viewer.perms.control, manage: viewer.perms.manage, input: viewer.inputVia() });
    say('sound', { allowed: viewer.perms.sound, track: !!(video.srcObject && video.srcObject.getAudioTracks().length), packets: stats.soundPackets });
    await point(0.25, 0.75);
    await wait(200);
    const body = 'perch selftest ' + 'x'.repeat(200000);
    const sent = await viewer.sendFile(new File([body], 'perch-selftest.txt'));
    say('file', { ok: sent.ok, size: body.length, reason: sent.reason });
    if (viewer.perms.manage) say('files', await filesTest().catch((err) => ({ ok: false, error: String(err && err.message) })));
    if (viewer.perms.manage && config.shots) {
      // a picture of the file manager with a folder open and one copy made
      const inbox = await viewer.filesCall('inbox');
      const listed = await viewer.filesCall('list', { path: inbox.path });
      const begin = await perch.invoke('local:clip-begin');
      await files.open();
      await files.show('remote', inbox.path);
      const item = listed.entries.find((entry) => !entry.d);
      if (item) await files.download([{ p: inbox.path + '\\' + item.n, n: item.n, d: 0, s: item.s }], { clip: begin.token });
      await wait(700);
      await perch.invoke('test:shot', 'viewer-files');
      files.close();
    }
    if (config.clipTest && viewer.perms.manage) {
      // a file "copied on this PC" is pasted on the desk: it travels, lands on the desk's
      // clipboard, and Ctrl+V is pressed there
      const begin = await perch.invoke('local:clip-begin');
      const id = 'clip-sample';
      await perch.invoke('local:write-open', { id, size: 5, clip: begin.token, rel: [], name: 'pasted by perch.txt' });
      perch.send('local:write-chunk', { id, data: new TextEncoder().encode('hello') });
      const made = await perch.invoke('local:write-close', { id, ok: true });
      localClip = { seq: -2, items: [{ p: made.path, n: 'pasted by perch.txt', d: 0, s: 5 }], sent: false };
      await pasteFilesOnDesk();
      await wait(6000); // time for the other direction, which the test script starts
    }
    if (liftedSeen) await liftedSeen;
    // a late pointer move, long after any way the session started on has been closed
    await point(0.35, 0.65);
    say('input', { via: viewer.inputVia(), ...(await viewer.stats()) });
    await wait(400);
    if (viewer.displays.length > 1) {
      const other = viewer.displays.find((d) => d.id !== viewer.display);
      viewer.setDisplay(other.id);
      await wait(3000);
      const after = await viewer.stats();
      say('display', { switched: viewer.display === other.id, width: after.width, height: after.height, expect: other });
    }
    say('done', {});
  }

  // Browse, make a folder, send a file into it, rename it, fetch it back, compare, delete.
  async function filesTest() {
    const out = {};
    const places = await viewer.filesCall('places');
    out.places = places.ok ? places.entries.length : 0;
    const inbox = await viewer.filesCall('inbox');
    const folder = 'selftest ' + Math.random().toString(36).slice(2, 8);
    const made = await viewer.filesCall('mkdir', { path: inbox.path, name: folder });
    out.mkdir = made.ok;
    const bytes = new Uint8Array(700001);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 255;
    let given = false;
    const source = { name: 'a.bin', size: bytes.length, read: async () => (given ? null : ((given = true), bytes)) };
    const up = await viewer.upload(source, { dir: made.path, rel: ['inner'] });
    out.upload = up.ok;
    const renamed = await viewer.filesCall('rename', { path: up.path, name: 'b.bin' });
    out.rename = renamed.ok;
    const listed = await viewer.filesCall('list', { path: made.path + '\\inner' });
    out.listed = listed.ok && listed.entries.length === 1 && listed.entries[0].n === 'b.bin' && listed.entries[0].s === bytes.length;
    // fetch it back into a waiting folder on this PC and read what arrived
    const begin = await perch.invoke('local:clip-begin');
    const id = 'selftest';
    const sink = {
      open: (size) => perch.invoke('local:write-open', { id, size, clip: begin.token, rel: [], name: 'back.bin' }),
      write: (piece) => perch.send('local:write-chunk', { id, data: piece }),
      close: (ok) => perch.invoke('local:write-close', { id, ok }),
    };
    const down = await viewer.download(renamed.path, sink);
    out.download = down.ok;
    let same = down.ok;
    if (down.ok) {
      const opened = await perch.invoke('local:read-open', { id: 'check', path: down.path });
      let at = 0;
      for (;;) {
        const piece = await perch.invoke('local:read', 'check');
        if (!piece || !piece.byteLength) break;
        for (let i = 0; i < piece.byteLength && same; i++) same = piece[i] === bytes[at + i];
        at += piece.byteLength;
      }
      same = same && opened.ok && at === bytes.length;
      await perch.invoke('local:trash', { paths: [down.path] });
    }
    out.same = same;
    const gone = await viewer.filesCall('trash', { paths: [made.path] });
    const after = await viewer.filesCall('list', { path: made.path });
    out.trash = gone.ok && gone.done === 1 && !after.ok;
    const outside = await viewer.filesCall('list', { path: '..\\..' });
    out.refusesRelative = !outside.ok && outside.reason === 'bad-path';
    out.ok = out.places > 0 && out.mkdir && out.upload && out.rename && out.listed && out.download && out.same && out.trash && out.refusesRelative;
    return out;
  }

  connect();
}

main();
