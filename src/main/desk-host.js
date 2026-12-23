'use strict';
// Everything this PC does when someone connects to it: pairing, permission checks,
// injecting their mouse and keyboard, clipboard, incoming files, and ending sessions.
// The screen itself is captured and sent by a hidden worker window (ui/host.js).

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { app, screen, clipboard, dialog, shell, powerSaveBlocker, Notification } = require('electron');

const pake = require('../shared/pake');
const { HostLink, Limiter } = require('../shared/host-link');
const input = require('./input-win');
const winShell = require('./win-shell');
const files = require('./files');
const { newPassword } = require('./store');
const { ROUTE_LOG, NAT_LOG, chooseOrder, usesRelay } = require('../shared/paths');
const crypto = require('crypto');
const { laneKeys, laneTopics } = require('../shared/lane');
const { sweepPorts, FAN_TOKEN, FAN_SOCKETS, SWEEP_PORTS, SWEEP_ROW } = require('./door');
const { netKind, spanOf } = require('../shared/netkind');

const INTRO_TIMEOUT_MS = 12000;
const ASK_TIMEOUT_MS = 45000;
const MAX_SESSIONS = 4;
const MAX_CLIPBOARD = 256 * 1024;
const CURSOR_MS = 33;
const LOG_HEAD = 'Perch connection log: each attempt to reach this desk and how it got through. Kept on this PC only.';
const LOG_LINES = 400;

const two = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

// Add lines to the connection log, keeping its first line and the newest few hundred.
function appendLog(file, lines) {
  try {
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l && l !== LOG_HEAD) : [];
    fs.writeFileSync(file, [LOG_HEAD, ...old.concat(lines).slice(-LOG_LINES)].join('\n') + '\n');
  } catch (err) {
    console.error('[perch] connection log not written:', err.message);
  }
}

const LANE_PICTURES = ['vp9', 'vp8', 'jpeg']; // the kinds of picture a visitor may ask for on the lane

const FAN_ROUNDS_MOST = 6; // two at once, the others half a minute apart beside a session on the meeting servers

class DeskHost extends EventEmitter {
  constructor({ store, transport, getWorker, iceServers, filesDir, testMode, dryInput, trashItem, setClipboardFiles, logFile, testDetour, nat, door, doorTest, relayOnly, relayWhy, laneNow, laneRace, laneCodec, fanNow, fanLate }) {
    super();
    this.store = store;
    this.transport = transport;
    this.getWorker = getWorker;
    this.iceServers = iceServers;
    this.logFile = logFile || '';
    this.testDetour = !!testDetour;
    this.nat = nat || null; // how this PC's network treats a stranger (main/natcheck.js)
    this.makeDoor = door || null; // opens a port of this app's own for a session (main/door.js)
    this.doorTest = !!testMode && !!doorTest;
    this.relayOnly = !!testMode && !!relayOnly; // self-test: nothing but the relay may carry the session
    this.relayWhy = relayWhy || null; // why the relay that is set up could not be offered
    // self-test: go through the meeting servers at once, and with this kind of picture only
    this.fanNow = !!testMode && !!fanNow; // self-test: only a swept door lets the visitor in, and it is swept at once
    this.laneNow = !!testMode && !!laneNow;
    this.laneRace = !!testMode && !!laneRace; // self-test: that way is started at once, and the direct path opens while it starts
    this.fanLate = !!testMode && !!fanLate; // self-test: the sweep waits until the session runs through the meeting servers
    this.laneCodec = testMode && LANE_PICTURES.includes(laneCodec) ? laneCodec : '';
    this.ended = new Map(); // sid -> who it was, for an attempt that ended before its trace arrived
    this.filesDir = filesDir;
    this.testMode = !!testMode;
    this.dryInput = !!testMode && !!dryInput;
    this.trashItem = trashItem || ((p) => shell.trashItem(p));
    this.setClipboardFiles = setClipboardFiles || winShell.setClipboardFiles;
    this.sessions = new Map();
    this.transfers = new files.Transfers();
    this.inbox = new Set(); // uploads going to the received-files folder
    this.cursorTimer = null;
    this.lastCursor = null;
    this.lastShape = null;
    this.clipSeq = 0;
    this.clipHadFiles = false;
    this.limiter = new Limiter();
    this.oncePrs = null;
    this.fixedPrs = null;
    this.link = null;
    this.blocker = null;
    this.clipTimer = null;
    this.lastClip = '';
    this.pendingCapture = null;
  }

  get deskId() {
    return this.store.get('deskId');
  }

  async init() {
    this.oncePrs = await pake.derivePrs(this.store.get('oncePassword'), this.deskId);
    const saved = this.store.reveal(this.store.get('fixedPrs'));
    this.fixedPrs = saved ? Uint8Array.from(Buffer.from(saved, 'base64')) : null;
    this.link = new HostLink({
      transport: this.transport,
      deskId: this.deskId,
      secrets: () => [this.oncePrs, this.fixedPrs],
      limiter: this.limiter,
    });
    this.link.on('session', (s) => this._onPaired(s));
    this.link.on('rejected', () => this.emit('changed'));
    this.applyHosting();
  }

  applyHosting() {
    if (!this.link) return;
    if (this.store.get('hosting')) {
      this.link.start();
      if (this.nat) this.nat.refresh().catch(() => {});
    } else {
      this.link.stop();
      this.endAll('This desk stopped accepting connections.');
    }
  }

  async regeneratePassword() {
    const password = newPassword();
    this.oncePrs = await pake.derivePrs(password, this.deskId);
    this.store.set({ oncePassword: password });
    this.emit('changed');
  }

  async setFixedPassword(password) {
    if (!password) {
      this.fixedPrs = null;
      this.store.set({ fixedPrs: '' });
    } else {
      if (!this.store.canProtect) throw new Error('This PC cannot protect a stored password');
      this.fixedPrs = await pake.derivePrs(password, this.deskId);
      this.store.set({ fixedPrs: this.store.protect(Buffer.from(this.fixedPrs).toString('base64')) });
    }
    this.emit('changed');
  }

  summary() {
    return [...this.sessions.values()]
      .filter((s) => s.state !== 'pairing')
      .map((s) => ({ sid: s.sid, name: s.name, platform: s.platform, since: s.since, state: s.state, control: s.control }));
  }

  displays() {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, i) => ({
      id: String(d.id),
      label: d.label || 'Display ' + (i + 1),
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
      primary: d.id === primary,
    }));
  }

  // ---- pairing -> session -------------------------------------------------------------

  _onPaired({ sid, slot, channel }) {
    if (this.sessions.size >= MAX_SESSIONS || !this.store.get('hosting')) {
      channel.send({ k: 'deny', reason: 'busy' });
      setTimeout(() => channel.close(), 2000);
      return;
    }
    const session = {
      sid, slot, channel, state: 'pairing', name: 'Someone', platform: '', since: Date.now(),
      control: false, displayId: '', pressedKeys: new Set(), pressedButtons: new Set(), timer: null, wantCursor: false,
    };
    this.sessions.set(sid, session);
    if (this.nat) this.nat.refresh().catch(() => {}); // fresh by the time the session starts
    session.timer = setTimeout(() => this.end(sid, 'timeout'), INTRO_TIMEOUT_MS);
    channel.on('message', (m) => this._onChannelMessage(session, m));
    channel.on('close', () => {
      if (session.state === 'pairing' || session.state === 'asking') this.end(sid, 'closed');
    });
  }

  async _onChannelMessage(session, m) {
    if (!m || typeof m.k !== 'string') return;
    if (m.k === 'intro' && session.state === 'pairing') {
      clearTimeout(session.timer);
      session.name = String(m.name || 'Someone').slice(0, 60);
      session.platform = String(m.platform || '').slice(0, 20);
      session.visitorNat = Object.prototype.hasOwnProperty.call(NAT_LOG, m.nat) ? m.nat : '';
      // a visitor that can take the session through the meeting servers names the pictures it can show
      session.laneCodecs = Array.isArray(m.lane) ? LANE_PICTURES.filter((k) => m.lane.includes(k)) : [];
      // ...and one that can write from many ports at once says so (see main/door.js, the sweep)
      session.fanOK = m.fan === 1;
      if (m.net) this._net(session, m.net);
      if (this.store.get('askFirst')) {
        session.state = 'asking';
        this.emit('changed');
        const allowed = await this._ask(session);
        if (!this.sessions.has(session.sid)) return;
        if (!allowed) {
          session.channel.send({ k: 'deny', reason: 'declined' });
          setTimeout(() => this.end(session.sid, 'declined'), 1500);
          return;
        }
      }
      await this._start(session);
    } else if ((m.k === 'answer' || m.k === 'ice') && session.state !== 'pairing') {
      this._toWorker('host:signal', { sid: session.sid, msg: m });
    } else if ((m.k === 'lane-ask' || m.k === 'fan-miss' || m.k === 'fan-ok') && (session.state === 'connecting' || session.lane)) {
      this._toWorker('host:signal', { sid: session.sid, msg: { k: m.k } });
    } else if (m.k === 'net' && (session.state !== 'live' || session.lane)) {
      this._net(session, m.rows);
    } else if (m.k === 'bye') {
      this.end(session.sid, 'viewer-left');
    }
  }

  // What the visitor's app measured about its own network (see shared/netkind.js). A network
  // that hides its ports is the kind the sweep is for, so the desk does not wait to find out.
  _net(session, rows) {
    if (session.visitorNet) return;
    const net = netKind(rows);
    if (!net) return;
    session.visitorNet = net;
    if (net.hides === true && !session.visitorNat) session.visitorNat = 'strict';
    if (session.state === 'connecting' || session.lane) this._toWorker('host:signal', { sid: session.sid, msg: { k: 'net', hides: net.hides } });
  }

  _ask(session) {
    return new Promise((resolve) => {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), ASK_TIMEOUT_MS);
      dialog
        .showMessageBox({
          type: 'question',
          title: 'Perch',
          message: session.name + ' wants to connect to this desk',
          detail: 'They entered the right password. Allow them to see' + (this.store.get('allowControl') ? ' and control' : '') + ' this screen?',
          buttons: ['Allow', 'Decline'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          signal: abort.signal,
        })
        .then((r) => resolve(r.response === 0), () => resolve(false))
        .finally(() => clearTimeout(timer));
    });
  }

  async _start(session) {
    session.state = 'connecting';
    // the relay's details are fetched while the network is being measured; both sides get the same list
    const [info, iceServers] = await Promise.all([
      this.nat ? this.nat.readyInfo(4000).catch(() => null) : null,
      Promise.resolve().then(() => this.iceServers()).catch(() => []),
    ]);
    if (!this.sessions.has(session.sid)) return;
    session.relay = usesRelay(iceServers);
    session.noRelay = session.relay ? '' : String((this.relayWhy && this.relayWhy()) || '').slice(0, 120);
    const nat = info ? info.kind : '';
    session.reach = info ? Number(info.reach) || 0 : 0;
    let order = chooseOrder(nat, session.visitorNat);
    let door = null;
    // On a network that moves this PC's outside port when the visitor writes first, the desk
    // would have to write first; a visitor on a network that blocks whoever writes to it first
    // then never gets through. A door of the desk's own lets the visitor write first after all.
    session.noDoor = '';
    if (this.makeDoor && nat === 'moves' && !(info.reach > 0)) {
      session.noDoor = info.reach === 0
        ? "short-lived packets do not open this desk's network"
        : 'how many hops its opening packet needs could not be measured (no server answered in time)';
    } else if (this.makeDoor && nat === 'moves') {
      // a second try on a new port, should the first not get its outside address
      for (let attempt = 0; attempt < 2 && !door; attempt += 1) {
        const opening = this.makeDoor({ hops: info.reach + 1, pretend: this.doorTest || this.relayOnly, fanOnly: this.fanNow });
        const opened = await opening.open().catch((err) => ({ ok: false, why: String((err && err.message) || err) }));
        if (!this.sessions.has(session.sid)) return opening.close();
        if (opened.ok) {
          session.door = opening;
          session.noDoor = '';
          order = 'door';
          door = { local: opened.local, outside: opened.outside, test: this.doorTest };
        } else {
          opening.close();
          session.noDoor = String(opened.why || 'it could not be opened').slice(0, 120);
        }
      }
    }
    // Where no direct path opens, the session goes through the meeting servers (shared/lane.js),
    // sealed with keys of its own. The worker window gets what it needs for that up front.
    const lane = session.laneCodecs && session.laneCodecs.length && !session.channel.closed
      ? { codecs: session.laneCodecs, ...laneKeys(session.channel), ...laneTopics(session.channel), brokers: this.transport.urls, now: this.laneNow, race: this.laneRace, codec: this.laneCodec }
      : null;
    const displays = this.displays();
    const first = displays.find((d) => d.primary) || displays[0];
    session.state = 'connecting';
    session.control = !!this.store.get('allowControl');
    session.displayId = first ? first.id : '';
    session.channel.send({
      k: 'welcome',
      name: this.store.get('name'),
      displays,
      display: session.displayId,
      perms: this._perms(session),
      iceServers,
      lane: lane ? 1 : 0,
    });
    this._toWorker('host:start', {
      sid: session.sid,
      displayId: session.displayId,
      displays,
      iceServers,
      relayOnly: this.relayOnly,
      quality: this.store.get('quality'),
      sound: !!this.store.get('shareSound'),
      perms: this._perms(session),
      order,
      door,
      nat,
      visitorNat: session.visitorNat,
      lane,
      fan: session.fanOK && this.makeDoor ? { now: this.fanNow && !this.fanLate, late: this.fanLate } : null,
    });
    session.timer = setTimeout(() => {
      if (session.state === 'connecting') this.end(session.sid, 'timeout');
    }, 40000);
    this.emit('changed');
  }

  // files: may send files to this desk's received-files folder.
  // manage: may browse this PC's folders and copy, rename and delete in them. That is as much
  // power as the mouse and keyboard give, so it needs control as well as the Files switch.
  _perms(session) {
    const files = !!this.store.get('allowFiles');
    return {
      control: session.control,
      clipboard: !!this.store.get('allowClipboard'),
      files,
      manage: files && session.control && !!this.store.get('allowControl'),
      sound: !!this.store.get('shareSound'),
    };
  }

  _canManage(session) {
    return !!session && session.state === 'live' && this._perms(session).manage;
  }

  _toWorker(channel, payload) {
    const worker = this.getWorker();
    if (worker && !worker.isDestroyed()) worker.webContents.send(channel, payload);
  }

  // ---- messages from the worker window ------------------------------------------------

  // Which screen the next getDisplayMedia call from the worker should get.
  prepareCapture({ sid, displayId, sound }) {
    const session = this.sessions.get(sid);
    if (!session) return false;
    this.pendingCapture = { displayId: String(displayId), sound: !!sound && !!this.store.get('shareSound') };
    return true;
  }

  takePendingCapture() {
    const pending = this.pendingCapture;
    this.pendingCapture = null;
    return pending;
  }

  // The visitor's network hides the port it will write from: the session's door is swept open
  // for a few thousand ports of the visitor's address, and the visitor is told to write to the
  // door from many ports at once. A session without a door gets one for this.
  async fanSweep({ sid, ip, near }) {
    const session = this.sessions.get(sid);
    // also beside a session that runs through the meeting servers, which moves up when a round gets through
    const trying = () => this.sessions.get(sid) === session && (session.state === 'connecting' || (session.state === 'live' && !!session.lane)) && !session.channel.closed;
    if (!session || !trying() || !session.fanOK || !this.makeDoor) return { ok: false };
    if ((session.fanRounds || 0) >= FAN_ROUNDS_MOST) return { ok: false };
    session.fanRounds = (session.fanRounds || 0) + 1;
    if (!session.door || typeof session.door.sweep !== 'function') {
      const opening = this.makeDoor({ hops: session.reach > 0 ? session.reach + 1 : 0, pretend: this.doorTest, fanOnly: this.fanNow });
      const opened = await opening.open().catch(() => ({ ok: false }));
      if (!trying() || session.door || !opened.ok) {
        opening.close();
        if (!session.door || typeof session.door.sweep !== 'function') return { ok: false };
      } else {
        session.door = opening;
        session.noDoor = '';
      }
    }
    const door = session.door;
    door.onFan = (hit) => this.sessions.get(sid) === session && this._toWorker('host:signal', { sid, msg: { k: 'fan-hit', ...hit } });
    const token = crypto.randomBytes(FAN_TOKEN);
    // Aimed with what the visitor's app measured, where it did: a network that hands its ports
    // out in a row gets the ports ahead of the last one it was seen at, one that keeps them
    // close together (a block of ports for each customer) gets that range, and one that uses a
    // second outside address has part of the round spent there. Every round also opens ports
    // picked at random, and a second round is not aimed at a range again.
    const net = this.fanNow ? null : session.visitorNet;
    const first = String(ip || '');
    const second = (net && net.ips.find((a) => a !== first)) || '';
    const count = second ? Math.round(SWEEP_PORTS * 0.6) : SWEEP_PORTS;
    const seen = [...(Array.isArray(near) ? near.map(Number) : []), ...(net ? net.ports : [])];
    const span = session.fanRounds === 1 && !this.fanNow ? spanOf(seen) : null;
    const ports = net && net.row ? sweepPorts({ near: [Math.max(...net.ports)], ahead: SWEEP_ROW, count }) : sweepPorts({ near: seen.slice(-3), span, count });
    const also = second ? { ip: second, ports: sweepPorts({ count }) } : null;
    // A second round lets its packets live a little longer: on the way to some networks a
    // provider translates addresses further out than the reach that was measured.
    const hops = session.fanRounds > 1 && session.reach > 0 ? Math.min(session.reach + 3, 16) : undefined;
    const swept = await door.sweep({ ip: first, ports, also, token, hops }).catch(() => ({ ok: false }));
    if (!swept.ok || !trying()) return { ok: false };
    session.channel.send({ k: 'fan', to: door.outside, token: token.toString('base64'), n: FAN_SOCKETS, round: session.fanRounds });
    return { ok: true, ports: swept.ports, round: session.fanRounds, outside: door.outside.ip + ':' + door.outside.port };
  }

  // One outside address of the visitor, to open the session's door for.
  doorPeer({ sid, ip, port, inner }) {
    const session = this.sessions.get(sid);
    if (!session || !session.door || typeof session.door.peer !== 'function') return { ok: false };
    const where = inner && typeof inner === 'object' ? { address: String(inner.address || ''), port: Number(inner.port) } : null;
    return session.door.peer(String(ip || ''), Number(port), where).catch(() => ({ ok: false }));
  }

  onWorkerSignal({ sid, msg }) {
    const session = this.sessions.get(sid);
    if (!session || !msg) return;
    if (msg.k === 'lane') return void session.channel.send({ k: 'lane' }); // the session moves onto the meeting servers
    if (msg.k !== 'offer' && msg.k !== 'ice') return;
    if (this.testDetour) {
      // self-test: this desk keeps its own addresses to itself, so only a detour can connect
      if (msg.k === 'ice') return;
      msg = { ...msg, sdp: String(msg.sdp).replace(/^a=candidate:.*\r?\n/gm, '') };
    }
    session.channel.send(msg);
  }

  // What an attempt tried and how it ended, for the connection log on this PC.
  onWorkerTrace({ sid, live, lane, lifted, path: used, why, mine, theirs, detours, order, nat, visitorNat, hold, tried }) {
    const who = this.sessions.get(sid) || this.ended.get(sid);
    if (!who) return;
    this.ended.delete(sid);
    detours = Number(detours) || 0;
    order = order === 'visitor' || order === 'door' ? order : 'desk';
    hold = hold && typeof hold === 'object' ? { held: Number(hold.held) || 0, after: Number(hold.after), by: String(hold.by || '') } : { held: 0, after: -1, by: '' };
    why = String(why || '');
    const opened = who.door ? (typeof who.door.summary === 'function' ? who.door.summary() : who.door) : null;
    const door = opened && (order === 'door' || opened.sweep) ? opened : null; // a door of the first hour, or one opened for a sweep
    const peers = door && Array.isArray(door.peers) ? door.peers : [];
    const sweep = door && door.sweep ? door.sweep : null;
    const sweptIn = !!sweep && peers.some((p) => p.fan && p.in > 0);
    // the door was open and still no path: say which half of the way failed
    if (!live && door && why === 'unknown' && peers.length) why = peers.some((p) => p.heardAfter >= 0) ? 'door-deaf' : 'door-quiet';
    const viaRelay = /(^| )relay /.test(String(used || ''));
    lane = lane && typeof lane === 'object' ? { after: Number(lane.after) || 0 } : null;
    lifted = lifted && typeof lifted === 'object' ? { after: Number(lifted.after) || 0 } : null;
    this.emit('trace', { live: !!live, lane: !!lane, lifted: !!lifted, why, detours, path: String(used || ''), order, nat: String(nat || ''), hold, door, noDoor: who.noDoor || '', relay: !!who.relay, viaRelay, left: who.reason === 'viewer-left', net: who.visitorNet ? { hides: who.visitorNet.hides, row: who.visitorNet.row, ips: who.visitorNet.ips.length } : null });
    if (!this.logFile) return;
    const clean = (list, max = 12, width = 80) => (Array.isArray(list) ? list.slice(0, max).map((s) => String(s).slice(0, width)) : []);
    const head = `${stamp()}  ${who.name}${who.platform ? ' (' + who.platform + ')' : ''}  `;
    const viaDoor = !!door && /^door /.test(String(used || ''));
    const bySweep = viaDoor && sweptIn ? `through this desk's own door, which a sweep of ${sweep.ports} ports opened for a visitor whose network hides its port (round ${sweep.rounds})` : '';
    const first = bySweep || (viaRelay ? 'through the relay server' : order === 'door' ? (viaDoor ? "through this desk's own door" : used ? "this desk's own door was open and not needed" : "this desk's own door was open") : order === 'desk' ? 'this desk wrote first' : 'the visitor wrote first');
    const how = lifted ? `moved up from the meeting servers to a direct path after ${(lifted.after / 1000).toFixed(1)} s there: ` : 'connected: ';
    if (live && !lane) return appendLog(this.logFile, [head + how + (String(used || '').slice(0, 160) || 'path not known') + ', ' + first]);
    // a session the meeting servers carry: the log also says what the direct attempt tried
    const carried = live
      ? `connected: through ${String(used || 'the meeting servers').slice(0, 160)} for a start, because no direct path had opened after ${(lane.after / 1000).toFixed(1)} s: ${ROUTE_LOG[why] || ROUTE_LOG.unknown}`
      : '';
    const lines = [
      head + (carried || (who.reason === 'viewer-left' ? 'the visitor left before a path was found' : 'no path: ' + (ROUTE_LOG[why] || ROUTE_LOG.unknown))),
      '    this desk: ' + (clean(mine).join(', ') || 'no addresses'),
      '    visitor:   ' + (clean(theirs).join(', ') || 'no addresses'),
    ];
    if (who.reason !== 'viewer-left') {
      const kind = (k) => NAT_LOG[Object.prototype.hasOwnProperty.call(NAT_LOG, k) ? k : ''];
      if (who.visitorNet) lines.push("    the visitor's network, as its app measured it: " + who.visitorNet.text);
      const ownDoor = !!door && order === 'door'; // the door was there from the start, not opened for a sweep
      const usual = peers.filter((p) => !p.fan);
      if (ownDoor) {
        lines.push(`    order:     the visitor was to write first, to a door this desk opened at outside ${door.outside}; this desk's network ${kind(nat)}`);
        for (const p of usual.slice(0, 6)) {
          const heard = p.heardAfter >= 0 ? `heard from it after ${p.heardAfter} ms` : 'never heard from it';
          lines.push(`    outside ${p.address}: opened with ${p.knocks} short-lived packet${p.knocks === 1 ? '' : 's'}, ${heard}, passed on ${p.in} in and ${p.out} out`);
        }
        if (!usual.length) lines.push('    the visitor named no outside address to open the door for');
      } else {
        lines.push(`    order:     ${first}; this desk's network ${kind(nat)}${visitorNat ? ", the visitor's " + kind(visitorNat) : ''}`);
        if (who.noDoor) lines.push('    this desk opened no door of its own: ' + who.noDoor);
        if (order === 'desk' && hold.held) {
          lines.push(
            hold.by === 'written'
              ? `    this desk kept its outside address back for ${hold.after} ms, until it had written to the visitor's`
              : hold.by === 'time'
                ? `    this desk kept its outside address back for ${hold.after} ms, then stopped waiting for proof that it had written`
                : live
                  ? "    this desk had not named its outside address yet when the session started: it does so once it has written to the visitor's"
                  : '    this desk never named its outside address: the attempt ended first'
          );
        }
      }
      if (sweep) {
        lines.push(`    sweep:     ${ownDoor ? 'the door' : 'a door at outside ' + door.outside} was opened for ${sweep.ports} ports of the visitor's address in ${sweep.rounds} round${sweep.rounds === 1 ? '' : 's'} (${(sweep.hops || []).map((h) => (h ? 'hop limit ' + h : 'sent in full')).join(', then ')}); ${sweep.hits ? sweep.hits + " of the visitor's ports got in" : "none of the visitor's ports came out on one of them"}`);
        for (const p of peers.filter((q) => q.fan).slice(0, 3)) lines.push(`    outside ${p.address}: one of the visitor's many ports, let in by the sweep, passed on ${p.in} in and ${p.out} out`);
      }
      for (const t of clean(tried, 6, 160)) lines.push('    ' + t);
      lines.push(who.relay ? '    relay:     one was offered to both sides, and it did not carry the session either' : '    relay:     none was offered: ' + (who.noRelay || 'none is set up on this desk'));
      if (lane && !live) lines.push('    meeting servers: the session was moved onto them and did not start there either');
    }
    if (detours > 0) lines.push(`    also tried the visitor's port at ${detours} address${detours === 1 ? '' : 'es'} near this PC`);
    appendLog(this.logFile, lines);
  }

  onWorkerState({ sid, state, displayId }) {
    const session = this.sessions.get(sid);
    if (!session) return;
    if (displayId) session.displayId = String(displayId);
    if (state === 'lane') {
      // no direct path: the session goes through the meeting servers and gets time to start there
      session.lane = true;
      clearTimeout(session.timer);
      session.timer = setTimeout(() => {
        if (session.state === 'connecting') this.end(sid, 'timeout');
      }, 30000);
      return; // its door stays: the direct attempt goes on beside the session
    }
    if (state === 'direct') {
      // the direct path opened: the session has moved up from the meeting servers
      session.lane = false;
      session.lifted = true;
      setTimeout(() => session.channel.close(), 15000); // pairing channel is no longer needed
      this.emit('changed');
      return;
    }
    if (state === 'live' && session.state !== 'live') {
      clearTimeout(session.timer);
      session.state = 'live';
      session.since = Date.now();
      // the pairing channel is no longer needed, except by a direct attempt that goes on beside the session
      if (!session.lane) setTimeout(() => session.channel.close(), 15000);
      this._liveChanged();
      this.emit('session-live', session);
    } else if (state === 'ended') {
      this.end(sid, 'ended');
    }
    this.emit('changed');
  }

  onWorkerInput({ sid, ev }) {
    const session = this.sessions.get(sid);
    if (!session || session.state !== 'live' || !ev) return;
    if (ev.t === 'clip') {
      if (this.store.get('allowClipboard') && typeof ev.s === 'string' && ev.s.length <= MAX_CLIPBOARD) {
        this.lastClip = ev.s;
        clipboard.writeText(ev.s);
        this.clipSeq = winShell.clipboardSequence();
      }
      return;
    }
    if (ev.t === 'curpos') {
      // a phone used as a trackpad asks where the pointer is
      session.wantCursor = !!ev.on;
      this.lastCursor = null;
      return;
    }
    if (!session.control || !this.store.get('allowControl')) return;
    try {
      this._inject(session, ev);
    } catch (err) {
      console.error('[perch] input failed:', err.message);
    }
  }

  _displayRect(session) {
    const display = screen.getAllDisplays().find((d) => String(d.id) === session.displayId) || screen.getPrimaryDisplay();
    return screen.dipToScreenRect(null, display.bounds);
  }

  _point(session, ev) {
    const rect = this._displayRect(session);
    const clamp = (n) => Math.max(0, Math.min(1, Number(n) || 0));
    return {
      x: rect.x + clamp(ev.x) * (rect.width - 1),
      y: rect.y + clamp(ev.y) * (rect.height - 1),
    };
  }

  _inject(session, ev) {
    // A test run can ask for a dry run: each event is reported and nothing reaches Windows,
    // so a phone can be tried against a desk without clicking or typing in real windows.
    if (this.dryInput) {
      const p = 'x' in ev ? this._point(session, ev) : null;
      this.emit('test-dry', p ? { ...ev, px: Math.round(p.x), py: Math.round(p.y) } : ev);
      return;
    }
    switch (ev.t) {
      case 'mm': {
        const p = this._point(session, ev);
        input.move(p.x, p.y);
        if (this.testMode) this.emit('test-input', { ...input.cursorPosition(), expected: p });
        break;
      }
      case 'mb': {
        const index = Number(ev.b);
        const p = this._point(session, ev);
        if (ev.d) session.pressedButtons.add(index);
        else session.pressedButtons.delete(index);
        input.button(index, !!ev.d, p.x, p.y);
        break;
      }
      case 'mw':
        input.wheel(Number(ev.dx) || 0, Number(ev.dy) || 0);
        break;
      case 'k': {
        const code = String(ev.c);
        if (ev.d) session.pressedKeys.add(code);
        else session.pressedKeys.delete(code);
        input.keyEvent(code, !!ev.d);
        break;
      }
      case 'txt':
        input.typeText(String(ev.s || ''));
        break;
      case 'chord':
        if (Array.isArray(ev.keys) && ev.keys.length <= 6) input.chord(ev.keys.map(String));
        break;
      case 'release':
        this._releaseAll(session);
        break;
      case 'act':
        if (ev.a === 'lock') input.lockWorkstation();
        break;
      default:
    }
  }

  _releaseAll(session) {
    for (const code of session.pressedKeys) input.keyEvent(code, false);
    for (const index of session.pressedButtons) input.button(index, false);
    session.pressedKeys.clear();
    session.pressedButtons.clear();
  }

  // ---- files ----------------------------------------------------------------------------

  // A visitor sends a file. Without a folder it lands in the received-files folder; the file
  // manager names a folder, and a clipboard copy goes to a waiting folder until it is pasted.
  async fileOpen({ sid, id, name, size, dir, rel, clip }) {
    const session = this.sessions.get(sid);
    if (!session || session.state !== 'live' || !this.store.get('allowFiles')) return { ok: false, reason: 'not-allowed' };
    const key = sid + ':' + id;
    try {
      const chosen = !!(dir || clip);
      if (chosen && !this._canManage(session)) return { ok: false, reason: 'not-allowed' };
      const target = clip ? files.clipDir(clip) : dir ? files.absolute(dir) : this.filesDir();
      await this.transfers.openWrite(key, { dir: target, rel: chosen ? rel : [], name, size });
      if (chosen) this.inbox.delete(key);
      else this.inbox.add(key);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: files.reasonOf(err) };
    }
  }

  fileChunk({ sid, id, data }) {
    this.transfers.write(sid + ':' + id, data);
  }

  async fileClose({ sid, id, ok }) {
    const key = sid + ':' + id;
    const toInbox = this.inbox.delete(key);
    const result = await this.transfers.closeWrite(key, ok);
    if (result.ok) {
      this.emit('file-received', { path: result.path, size: result.size, inbox: toInbox });
      if (toInbox && !this.testMode && Notification.isSupported()) {
        new Notification({ title: 'Perch', body: 'Received ' + path.basename(result.path) + ' in ' + path.dirname(result.path) }).show();
      }
    }
    return { ok: result.ok, path: result.path };
  }

  // The visitor's file manager: one request, one answer.
  async fsRequest({ sid, op, args }) {
    const session = this.sessions.get(sid);
    if (!this._canManage(session)) return { ok: false, reason: 'not-allowed' };
    const a = args && typeof args === 'object' ? args : {};
    try {
      switch (op) {
        case 'places':
          return { ok: true, entries: files.places((key) => app.getPath(key), winShell.drives()) };
        case 'inbox': {
          const dir = this.filesDir();
          await fs.promises.mkdir(dir, { recursive: true });
          return { ok: true, path: dir };
        }
        case 'list':
          return { ok: true, ...(await files.list(a.path)) };
        case 'mkdir':
          return { ok: true, path: await files.makeFolder(a.path, a.name) };
        case 'mkdirs': {
          // an empty folder inside something that is being copied over
          const base = a.clip ? files.clipDir(a.clip) : files.absolute(a.path);
          const parts = [].concat(a.rel || []).slice(0, 32).map(files.safeName);
          await fs.promises.mkdir(path.join(base, ...parts), { recursive: true });
          return { ok: true };
        }
        case 'rename':
          return { ok: true, path: await files.rename(a.path, a.name) };
        case 'trash':
          return { ok: true, ...(await files.trash(a.paths, this.trashItem)) };
        case 'open': {
          const target = files.absolute(a.path);
          if (this.testMode) return { ok: true, path: target };
          return (await shell.openPath(target)) ? { ok: false, reason: 'failed' } : { ok: true };
        }
        case 'clip-begin':
          if (!this.store.get('allowClipboard')) return { ok: false, reason: 'not-allowed' };
          return { ok: true, token: files.newClipDir().token };
        case 'clip-commit': {
          if (!this.store.get('allowClipboard')) return { ok: false, reason: 'not-allowed' };
          const dir = files.clipDir(a.token);
          const names = await fs.promises.readdir(dir);
          const ok = names.length > 0 && this.setClipboardFiles(names.map((n) => path.join(dir, n)));
          if (ok) {
            this.clipSeq = winShell.clipboardSequence(); // our own change: nothing to announce
            this.lastClip = clipboard.readText();
          }
          return { ok, count: names.length };
        }
        default:
          return { ok: false, reason: 'unknown' };
      }
    } catch (err) {
      return { ok: false, reason: files.reasonOf(err) };
    }
  }

  // A visitor fetches a file from this desk, a piece at a time.
  async readOpen({ sid, id, path: file }) {
    if (!this._canManage(this.sessions.get(sid))) return { ok: false, reason: 'not-allowed' };
    try {
      return await this.transfers.openRead(sid + ':' + id, file);
    } catch (err) {
      return { ok: false, reason: files.reasonOf(err) };
    }
  }

  async read({ sid, id }) {
    if (!this._canManage(this.sessions.get(sid))) return null;
    try {
      return await this.transfers.read(sid + ':' + id);
    } catch {
      return null;
    }
  }

  readClose({ sid, id }) {
    this.transfers.closeRead(sid + ':' + id);
  }

  // ---- lifecycle ----------------------------------------------------------------------

  _liveChanged() {
    const live = [...this.sessions.values()].some((s) => s.state === 'live');
    if (live && this.blocker === null) this.blocker = powerSaveBlocker.start('prevent-display-sleep');
    if (!live && this.blocker !== null) {
      powerSaveBlocker.stop(this.blocker);
      this.blocker = null;
    }
    if (live && !this.clipTimer) {
      this.lastClip = clipboard.readText();
      this.clipSeq = winShell.clipboardSequence();
      this.clipTimer = setInterval(() => this._pollClipboard(), 900);
    }
    if (!live && this.clipTimer) {
      clearInterval(this.clipTimer);
      this.clipTimer = null;
    }
    if (live && !this.cursorTimer) this.cursorTimer = setInterval(() => this._cursorTick(), CURSOR_MS);
    if (!live && this.cursorTimer) {
      clearInterval(this.cursorTimer);
      this.cursorTimer = null;
    }
    this.lastShape = null; // whoever just arrived gets the pointer's shape on the next tick
  }

  // Tells visitors which shape the pointer has, so their own pointer can show it without
  // waiting for the picture, and where it is for those who asked.
  _cursorTick() {
    const c = winShell.cursor();
    if (!c) return;
    const shape = c.shown ? c.shape : 'default';
    const moved = !this.lastCursor || c.x !== this.lastCursor.x || c.y !== this.lastCursor.y;
    const reshaped = shape !== this.lastShape;
    if (!moved && !reshaped) return;
    this.lastCursor = c;
    this.lastShape = shape;
    for (const s of this.sessions.values()) {
      if (s.state !== 'live') continue;
      // on a dry run the real pointer never moves, so there is no position worth sending
      if (s.wantCursor && !this.dryInput) {
        const rect = this._displayRect(s);
        const part = (n) => Math.round(n * 100000) / 100000;
        this._toWorker('host:cursor', {
          sid: s.sid,
          c: shape,
          x: part((c.x - rect.x) / Math.max(1, rect.width - 1)),
          y: part((c.y - rect.y) / Math.max(1, rect.height - 1)),
        });
      } else if (reshaped) {
        this._toWorker('host:cursor', { sid: s.sid, c: shape });
      }
    }
  }

  // Files copied in Explorer on this desk: visitors who may manage files are told, so they can
  // bring them over and paste them on their own PC.
  async _pollClipboardFiles() {
    const seq = winShell.clipboardSequence();
    if (seq === this.clipSeq) return;
    this.clipSeq = seq;
    if (!this.store.get('allowClipboard')) return;
    const watchers = [...this.sessions.values()].filter((s) => this._canManage(s));
    if (!watchers.length) return;
    const all = winShell.clipboardFiles();
    if (!all.length && !this.clipHadFiles) return;
    this.clipHadFiles = all.length > 0;
    const items = await files.describe(all.slice(0, 100));
    for (const s of watchers) this._toWorker('host:clipfiles', { sid: s.sid, items, count: all.length });
  }

  _pollClipboard() {
    this._pollClipboardFiles().catch(() => {});
    if (!this.store.get('allowClipboard')) return;
    const text = clipboard.readText();
    if (text === this.lastClip) return;
    this.lastClip = text;
    if (!text || text.length > MAX_CLIPBOARD) return;
    for (const s of this.sessions.values()) {
      if (s.state === 'live') this._toWorker('host:clip', { sid: s.sid, text });
    }
  }

  setControl(sid, allowed) {
    const session = this.sessions.get(sid);
    if (!session) return;
    session.control = !!allowed && !!this.store.get('allowControl');
    if (!session.control) this._releaseAll(session);
    this._toWorker('host:perms', { sid, perms: this._perms(session) });
    this.emit('changed');
  }

  // Push changed permission switches to everyone connected.
  refreshPerms() {
    for (const s of this.sessions.values()) {
      if (!this.store.get('allowControl')) {
        s.control = false;
        this._releaseAll(s);
      }
      this._toWorker('host:perms', { sid: s.sid, perms: this._perms(s) });
    }
  }

  end(sid, reason) {
    const session = this.sessions.get(sid);
    if (!session) return;
    this.sessions.delete(sid);
    clearTimeout(session.timer);
    const wasLive = session.state === 'live';
    try {
      this._releaseAll(session);
    } catch {}
    this.transfers.closeAll(sid + ':');
    for (const key of [...this.inbox]) if (key.startsWith(sid + ':')) this.inbox.delete(key);
    // the session's door closes with it; what passed through is kept for the log
    const open = !!session.door && typeof session.door.close === 'function';
    const door = open ? session.door.summary() : session.door || null;
    if (open) session.door.close();
    if (door && this.testMode) this.emit('door', door);
    if (session.state === 'connecting') {
      this.ended.set(sid, { name: session.name, platform: session.platform, reason, door, noDoor: session.noDoor, relay: session.relay, noRelay: session.noRelay, lane: !!session.lane, visitorNet: session.visitorNet || null });
      setTimeout(() => this.ended.delete(sid), 5000);
    }
    this._toWorker('host:end', { sid, reason });
    if (!session.channel.closed) {
      session.channel.send({ k: 'bye', reason });
      setTimeout(() => session.channel.close(), 800);
    }
    this._liveChanged();
    if (wasLive && this.store.get('rotatePassword') && session.slot === 0) this.regeneratePassword();
    this.emit('session-ended', { session, reason, wasLive });
    this.emit('changed');
  }

  endAll(reason) {
    for (const sid of [...this.sessions.keys()]) this.end(sid, reason);
  }

  shutdown() {
    this.endAll('quit');
    if (this.link) this.link.stop();
  }
}

module.exports = { DeskHost, defaultFilesDir: () => path.join(app.getPath('downloads'), 'Perch'), LOG_HEAD };
