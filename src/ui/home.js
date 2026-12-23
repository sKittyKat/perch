// The home window: this desk's ID and password, connecting to another desk, and settings.

import { icon, hydrateIcons } from './lib/icons.js';

const perch = window.perch;
const $ = (id) => document.getElementById(id);
const spaced = (id) => String(id).replace(/(\d{3})(?=\d)/g, '$1 ');

let state = null;
hydrateIcons();

function minutes(seconds) {
  const n = Math.max(1, Math.ceil(seconds / 60));
  return n === 1 ? 'minute' : n + ' minutes';
}

function ago(at) {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 2) return 'just now';
  if (minutes < 60) return minutes + ' minutes ago';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? 'an hour ago' : hours + ' hours ago';
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : days + ' days ago';
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// ---- this desk ------------------------------------------------------------------------

function renderDesk() {
  const s = state.settings;
  $('deskName').textContent = s.name;
  $('routeFrom').textContent = s.name;
  $('deskId').textContent = spaced(state.deskId);
  $('deskPw').textContent = state.oncePassword;

  let word;
  let tone;
  let text;
  const live = state.sessions.filter((v) => v.state === 'live');
  if (!s.hosting) {
    [word, tone, text] = ['Not accepting connections', 'bad', 'Nobody can reach this desk until you turn it back on in Settings'];
  } else if (!state.online) {
    [word, tone, text] = ['Offline', 'bad', 'Perch cannot reach the meeting servers. It keeps trying.'];
  } else if (state.blockedFor > 0) {
    [word, tone, text] = ['Paused after wrong passwords', 'wait', 'New attempts are refused for another ' + minutes(state.blockedFor)];
  } else if (live.length) {
    [word, tone, text] = ['In use', 'good', 'Someone is connected to this desk right now'];
  } else {
    [word, tone, text] = ['Ready', 'good', 'Give the ID and the password to the device you want to connect from'];
  }
  $('statusWord').textContent = word;
  $('statusWord').dataset.tone = tone;
  $('statusText').textContent = text;

  $('fixedState').textContent = !state.canProtect
    ? 'Not available on this PC'
    : state.hasFixed
      ? 'Set. It never changes by itself.'
      : 'Not set. For reaching this PC when nobody is here.';
  $('fixedGo').textContent = state.hasFixed ? 'Change' : 'Set up';
  $('fixedGo').hidden = !state.canProtect;

  const rows = state.sessions.map((v) => {
    const what =
      v.state === 'live'
        ? (v.control ? 'Seeing and controlling' : 'Watching') + ' since ' + new Date(v.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : v.state === 'asking'
          ? 'Waiting for you to allow it'
          : 'Connecting';
    const end = el('button', { className: 'btn btn-small', textContent: 'End' });
    end.addEventListener('click', () => perch.invoke('sessions:end', v.sid));
    const row = el(
      'li',
      { className: 'prow' },
      el('span', { className: 'prow-ic' }, icon(v.platform === 'android' ? 'phone' : 'monitor')),
      el('span', { className: 'prow-text' }, el('b', { textContent: v.name }), el('span', { textContent: what })),
      el('span', { className: 'prow-tools' }, end)
    );
    row.dataset.tone = v.state === 'asking' ? 'coral' : v.state === 'live' && v.control ? 'teal' : 'grey';
    return row;
  });
  // the drifting colours hold still while somebody is watching this screen
  document.body.classList.toggle('calm', rows.length > 0);
  if (!rows.length) {
    const none = el(
      'li',
      { className: 'prow' },
      el('span', { className: 'prow-ic' }, icon('users')),
      el('span', { className: 'prow-text' }, el('b', { textContent: 'Nobody is connected' }), el('span', { textContent: 'Visitors show up here, and you can end a session at any time' }))
    );
    none.dataset.tone = 'grey';
    rows.push(none);
  }
  $('visitors').replaceChildren(...rows);
}

function flash(button, text) {
  const original = button.dataset.label || (button.dataset.label = button.textContent);
  button.textContent = text;
  clearTimeout(button.flashTimer);
  button.flashTimer = setTimeout(() => (button.textContent = original), 1400);
}

function copy(button, text) {
  navigator.clipboard.writeText(text).then(
    () => flash(button, 'Copied'),
    () => flash(button, 'Could not copy')
  );
}

const both = () => `Perch desk ID: ${spaced(state.deskId)}\nPassword: ${state.oncePassword}`;

$('copyId').addEventListener('click', (e) => copy(e.currentTarget, state.deskId));
$('copyPw').addEventListener('click', (e) => copy(e.currentTarget, state.oncePassword));
$('copyBoth').addEventListener('click', (e) => copy(e.currentTarget, both()));
$('newPw').addEventListener('click', () => perch.invoke('password:new'));
$('fixedGo').addEventListener('click', () => showSetting('setWho', 'fixedPw'));

// The pill in the top bar: this desk's name, and the things done to it most often.
function closeDeskMenu() {
  $('deskMenu').hidden = true;
  $('deskBtn').setAttribute('aria-expanded', 'false');
}

$('deskBtn').addEventListener('click', () => {
  if (!$('deskMenu').hidden) return closeDeskMenu();
  const items = [
    ['Copy ID and password', () => navigator.clipboard.writeText(both())],
    ['New password', () => perch.invoke('password:new')],
    [state.settings.hosting ? 'Stop accepting connections' : 'Accept connections', () => perch.invoke('app:set', { hosting: !state.settings.hosting })],
    ['Rename this desk', () => showSetting('setPc', 'nameInput')],
  ];
  $('deskMenu').replaceChildren(
    ...items.map(([label, run]) => {
      const item = el('button', { className: 'menu-item', type: 'button', textContent: label });
      item.setAttribute('role', 'menuitem');
      item.addEventListener('click', () => {
        closeDeskMenu();
        run();
      });
      return item;
    })
  );
  $('deskMenu').hidden = false;
  $('deskBtn').setAttribute('aria-expanded', 'true');
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-wrap')) closeDeskMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('deskMenu').hidden) {
    closeDeskMenu();
    $('deskBtn').focus();
  }
});

// ---- reach another desk ---------------------------------------------------------------

const newTile = el('li', { className: 'tile' });
{
  const button = el('button', { className: 'tile-new', type: 'button', title: 'Reach a desk you have not used before' }, el('span', { className: 'chip' }, icon('plus')));
  button.setAttribute('aria-label', 'New desk');
  button.addEventListener('click', () => {
    $('toId').value = '';
    $('toPw').value = '';
    $('toId').focus();
  });
  newTile.append(button);
}

function renderRecents() {
  const n = state.recents.length;
  $('recentsCount').textContent = n === 0 ? 'None yet' : n === 1 ? '1 desk' : n + ' desks';
  $('noRecents').hidden = n > 0;
  $('recents').replaceChildren(
    newTile,
    ...state.recents.map((r) => {
      const name = r.name || 'Desk ' + spaced(r.id);
      const open = el(
        'button',
        { className: 'tile-open', type: 'button', title: `${r.saved ? 'Password saved: opens straight away' : 'Asks for the password'}  ·  used ${ago(r.at)}` },
        icon('monitor'),
        el('b', { className: 'tile-name', textContent: name }),
        el('span', { className: 'tile-sub', textContent: spaced(r.id) })
      );
      open.addEventListener('click', () => {
        if (r.saved) return openDesk(r.id, '', true);
        $('toId').value = spaced(r.id);
        $('toPw').value = '';
        $('toPw').focus();
      });
      const forget = el('button', { className: 'tile-x', type: 'button', title: 'Forget this desk' }, icon('trash'));
      forget.setAttribute('aria-label', 'Forget ' + name);
      forget.addEventListener('click', () => perch.invoke('recents:forget', r.id));
      // teal opens straight away (the password is saved), coral asks for the password
      return el('li', { className: 'tile ' + (r.saved ? 'tile-teal' : 'tile-coral') }, open, forget);
    })
  );
}

async function openDesk(deskId, password, remember) {
  $('connectError').textContent = '';
  const result = await perch.invoke('connect:open', { deskId, password, remember });
  if (!result.ok) $('connectError').textContent = result.error || 'Could not open that desk';
  return result.ok;
}

$('toId').addEventListener('input', (e) => {
  const digits = e.target.value.replace(/\D/g, '').slice(0, 9);
  e.target.value = spaced(digits);
});

$('connectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const ok = await openDesk($('toId').value, $('toPw').value.trim(), $('remember').checked);
  if (ok) $('toPw').value = '';
});

$('recentsHead').addEventListener('click', (e) => {
  const head = e.currentTarget;
  const open = head.getAttribute('aria-expanded') !== 'true';
  head.setAttribute('aria-expanded', String(open));
  $('recentsBody').hidden = !open;
});

// ---- settings -------------------------------------------------------------------------

function renderSettings() {
  const s = state.settings;
  for (const input of document.querySelectorAll('.switch input[data-key]')) {
    input.checked = !!s[input.dataset.key];
    input.parentElement.querySelector('em').textContent = input.checked ? 'On' : 'Off';
  }
  for (const button of $('qualitySeg').children) button.setAttribute('aria-pressed', String(button.dataset.q === s.quality));
  if (document.activeElement !== $('nameInput')) $('nameInput').value = s.name;
  if (document.activeElement !== $('brokersInput')) $('brokersInput').value = (s.brokers || []).join('\n');
  $('brokersInput').placeholder = state.defaultBrokers.join('\n');
  const turn = s.turn || {};
  for (const [id, key] of [['turnUrl', 'url'], ['turnUser', 'username'], ['turnPass', 'credential']]) {
    if (document.activeElement !== $(id)) $(id).value = turn[key] || '';
  }
  $('fixedNote').textContent = !state.canProtect
    ? 'Not available: this PC cannot store a password safely'
    : state.hasFixed
      ? 'Set. It works alongside the password on the Desks tab and never changes by itself.'
      : 'A password that never changes, for reaching this PC when nobody is here to read out a new one';
  $('fixedSave').textContent = state.hasFixed ? 'Change password' : 'Set password';
  $('fixedRemove').hidden = !state.hasFixed;
  $('fixedPw').disabled = $('fixedSave').disabled = !state.canProtect;
  renderRelay();
  $('about').textContent = `version ${state.version}  ·  ${state.online} of ${state.brokerCount} meeting servers connected`;
}

document.addEventListener('change', (e) => {
  const key = e.target.dataset && e.target.dataset.key;
  if (key) perch.invoke('app:set', { [key]: e.target.checked });
});
$('qualitySeg').addEventListener('click', (e) => {
  if (e.target.dataset.q) perch.invoke('app:set', { quality: e.target.dataset.q });
});
$('nameInput').addEventListener('change', (e) => perch.invoke('app:set', { name: e.target.value }));
$('brokersInput').addEventListener('change', (e) => perch.invoke('app:set', { brokers: e.target.value.split(/\s+/).filter(Boolean) }));
for (const id of ['turnUrl', 'turnUser', 'turnPass']) {
  $(id).addEventListener('change', () =>
    perch.invoke('app:set', {
      turn: { url: $('turnUrl').value.trim(), username: $('turnUser').value.trim(), credential: $('turnPass').value },
    })
  );
}
$('openFiles').addEventListener('click', () => perch.invoke('files:reveal'));
$('openLog').addEventListener('click', () => perch.invoke('log:open'));

// Asks a relay for an address the way a session would. Nothing is sent through it.
// Answers 'works', 'refused' (the relay said no to the user or password) or 'silent'.
async function probeRelay(iceServers) {
  let found = false;
  let refused = false;
  let pc = null;
  try {
    pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
    const done = new Promise((resolve) => {
      pc.onicecandidate = (e) => {
        if (e.candidate && e.candidate.type === 'relay') found = true;
        if (found || !e.candidate) resolve();
      };
      // a code below 700 is the relay's own "no"; 701 means it could not be reached at all
      pc.onicecandidateerror = (e) => {
        if (e.errorCode < 300 || e.errorCode >= 700 || refused) return;
        refused = true;
        setTimeout(resolve, 1500); // another address in the list may still answer
      };
      setTimeout(resolve, 12000);
    });
    pc.createDataChannel('test');
    await pc.setLocalDescription(await pc.createOffer());
    await done;
  } catch {
    // an address the browser cannot read counts as "did not answer"
  }
  if (pc) pc.close();
  return found ? 'works' : refused ? 'refused' : 'silent';
}

async function testRelay() {
  const state = $('turnState');
  const say = (tone, text) => {
    state.dataset.tone = tone;
    state.textContent = text;
  };
  const urls = $('turnUrl').value.trim().split(/[\s,]+/).filter((u) => /^turns?:/i.test(u));
  if (!urls.length) return say('bad', 'Enter an address that starts with turn: or turns:');
  $('turnTest').disabled = true;
  say('wait', 'Asking the relay');
  const got = await probeRelay([{ urls, username: $('turnUser').value.trim(), credential: $('turnPass').value }]);
  $('turnTest').disabled = false;
  if (got === 'works') say('good', 'The relay works');
  else say('bad', got === 'refused' ? 'The relay answered, but refused this user or password' : 'The relay did not answer');
}
$('turnTest').addEventListener('click', testRelay);

// ---- the relay: Cloudflare's, with this desk's own key ----------------------------------

let relayBusy = '';
let relayNote = null; // { tone, text }: the answer to the last thing asked here

function renderRelay() {
  const r = state.relay || {};
  $('relayForm').hidden = !!r.set;
  $('relayTools').hidden = !r.set;
  $('relayHelp').hidden = !!r.set;
  $('relayBox').classList.toggle('is-on', !!r.set && !!r.ok);
  $('relayId').disabled = $('relaySecret').disabled = $('relaySave').disabled = !state.canProtect || !!relayBusy;
  $('relayTest').disabled = $('relayRemove').disabled = !!relayBusy;
  let tone = '';
  let text = '';
  if (relayBusy) [tone, text] = ['wait', relayBusy];
  else if (relayNote) ({ tone, text } = relayNote);
  else if (r.set && r.why) [tone, text] = ['bad', `Key ${r.keyId} is saved, but the relay cannot be offered right now: ${r.why}`];
  else if (r.set && r.ok) [tone, text] = ['good', `On: a session that finds no direct path keeps its full speed through the relay. Key ${r.keyId} is saved on this PC.`];
  else if (r.set) [tone, text] = ['wait', `Key ${r.keyId} is saved. Asking Cloudflare.`];
  else if (r.lost) [tone, text] = ['bad', 'The saved key cannot be read by this Windows account. Enter it again.'];
  else if (!state.canProtect) [tone, text] = ['bad', 'Not available: this PC cannot store a key safely'];
  const note = $('relayState');
  note.textContent = text;
  if (tone) note.dataset.tone = tone;
  else delete note.dataset.tone;
}

// Cloudflare is asked for relay details, then the relay itself for an address.
async function testCloudRelay() {
  relayBusy = 'Asking Cloudflare';
  relayNote = null;
  renderRelay();
  const result = await perch.invoke('relay:test').catch(() => ({ ok: false }));
  let note = { tone: 'bad', text: (result && result.why) || 'Cloudflare could not be reached from this PC' };
  if (result && result.ok) {
    relayBusy = 'Asking the relay for an address';
    renderRelay();
    const got = await probeRelay(result.servers);
    note =
      got === 'works'
        ? { tone: 'good', text: 'The relay works' }
        : { tone: 'bad', text: got === 'refused' ? 'Cloudflare accepted the key, but its relay refused the details it gave' : 'Cloudflare accepted the key, but its relay did not answer from this network' };
  }
  relayBusy = '';
  relayNote = note;
  renderRelay();
}

$('relayForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (relayBusy) return;
  relayBusy = 'Asking Cloudflare';
  relayNote = null;
  renderRelay();
  const result = await perch.invoke('relay:set', { keyId: $('relayId').value, secret: $('relaySecret').value }).catch(() => null);
  relayBusy = '';
  if (!result || !result.ok) {
    relayNote = { tone: 'bad', text: (result && result.error) || 'The key could not be saved' };
    return renderRelay();
  }
  $('relayId').value = '';
  $('relaySecret').value = '';
  await testCloudRelay();
});
$('relayTest').addEventListener('click', () => !relayBusy && testCloudRelay());
$('relayRemove').addEventListener('click', async () => {
  if (relayBusy) return;
  relayNote = null;
  await perch.invoke('relay:remove');
});
$('relayOpen').addEventListener('click', () => perch.invoke('relay:open'));
for (const id of ['relayId', 'relaySecret']) {
  $(id).addEventListener('input', () => {
    if (!relayNote) return;
    relayNote = null;
    renderRelay();
  });
}

async function setFixed(password) {
  $('fixedError').textContent = '';
  const result = await perch.invoke('password:fixed', password);
  if (!result.ok) $('fixedError').textContent = result.error || 'Could not save the password';
  else $('fixedPw').value = '';
}
$('fixedForm').addEventListener('submit', (e) => {
  e.preventDefault();
  setFixed($('fixedPw').value);
});
$('fixedRemove').addEventListener('click', () => setFixed(''));

// ---- tabs -----------------------------------------------------------------------------

function showTab(name) {
  for (const id of ['desks', 'settings']) {
    $(id).hidden = id !== name;
    $('tab' + id[0].toUpperCase() + id.slice(1)).setAttribute('aria-selected', String(id === name));
  }
}
$('tabDesks').addEventListener('click', () => showTab('desks'));
$('tabSettings').addEventListener('click', () => showTab('settings'));

// Opens Settings at one group, and puts the cursor in a field there if one is named.
function showSetting(group, field) {
  showTab('settings');
  $(group).scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  if (field) $(field).focus({ preventScroll: true });
}
for (const button of document.querySelectorAll('[data-go]')) button.addEventListener('click', () => showSetting(button.dataset.go));

// ---- start ----------------------------------------------------------------------------

function render(next) {
  state = next;
  renderDesk();
  renderRecents();
  renderSettings();
}

perch.on('app:changed', render);
perch.invoke('app:state').then(render);
setInterval(() => state && renderRecents(), 60000);
