// The visiting side of a session: pair with a desk, receive its screen, send input.
// The Windows viewer window and the Android app both drive this one class.

import { Emitter } from '../../shared/emitter';
import { connectToDesk } from '../../shared/viewer-link';
import { parseCandidate, Detours, revealCandidates, usesRelay, ROUTE_TEXT } from '../../shared/paths';
import { Lane, laneKeys, laneTopics } from '../../shared/lane';
import { ScreenReceiver, laneCodecs } from './lane-video';

const OPEN_TIMEOUT_MS = 75000;
const LANE_ASK_MS = 12000; // no direct path by then: ask the desk for the way through the meeting servers
const LANE_OPEN_MS = 25000;
const FILE_CHUNK = 60 * 1024;
const MOVE_GAP_MS = 8; // pointer positions go out at once, at most 125 a second
const WHEEL_GAP_MS = 16;

// Desk sound is music and video as often as speech: ask for stereo at a bitrate that suits it.
function stereoSound(sdp) {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
  if (!m) return sdp;
  return sdp.replace(new RegExp('a=fmtp:' + m[1] + ' ([^\\r\\n]*)'), (line, params) =>
    /stereo=1/.test(params) ? line : line + ';stereo=1;sprop-stereo=1;maxaveragebitrate=128000'
  );
}

// A file picked or dropped in a page, as something upload() can read piece by piece.
export function fileSource(file) {
  let offset = 0;
  return {
    name: file.name,
    size: file.size,
    async read() {
      if (offset >= file.size) return null;
      const piece = new Uint8Array(await file.slice(offset, offset + 4 * FILE_CHUNK).arrayBuffer());
      offset += piece.length;
      return piece;
    },
  };
}

const round = (n) => Math.round(n * 100000) / 100000;

// Self-test only: pretend this device sits behind a router the desk cannot see through, so the
// only way in is the desk writing to a device near it (see detourCandidates).
function behindRouter(c) {
  const p = parseCandidate(c);
  if (!p || p.type !== 'host' || p.protocol !== 'udp' || p.address.includes(':')) return null;
  const t = c.candidate.split(' ');
  t[4] = '192.0.2.77';
  return { ...c, candidate: t.join(' ') };
}
// Self-test only: pretend this device is on another network, known by its outside address alone.
function farAway(c) {
  const p = parseCandidate(c);
  return p && p.type === 'srflx' && p.protocol === 'udp' ? c : null;
}
const withoutCandidates = (sdp) => sdp.replace(/^a=candidate:.*\r?\n/gm, '');

export class Viewer extends Emitter {
  // A session that finds no direct path goes through the meeting servers (shared/lane.js);
  // "via" then reads 'lane', and the phase 'lane' is announced before 'live'.
  // events: phase(name)  error({code, detail})  ended({reason})  hello()  display(id)
  //         perms(perms)  quality(name)  clip(text)  unstable(bool)
  //         cursor({c: shape, x, y})  clipfiles({items, count})
  // addresses(): this device's own network addresses, where the app shell knows them.
  // nearby(address): devices near this one to try when the desk's address cannot be reached.
  // natKind(): how this device's network treats a stranger, where the app shell can measure it.
  // fan: { open({ ip, port, token, n, inner }), close() } where the app shell can write to a
  //      desk's door from many ports at once (main/fan.js, the phone's Fan.java). That gets a
  //      device whose network hides its port a direct path all the same.
  constructor({ transport, video, name, platform, addresses, nearby, natKind, fan, testDetour, relayOnly, slowFrame }) {
    super();
    this.slowFrame = !!slowFrame; // self-test: the first-frame probe takes its whole time, as on some phones
    this.transport = transport;
    this.video = video;
    this.name = name;
    this.platform = platform;
    this.addresses = addresses || null;
    this.nearby = nearby || null;
    this.natKind = natKind || null;
    this.fanShell = fan && typeof fan.open === 'function' ? fan : null;
    this.detours = null;
    this.testDetour = testDetour === 'far' ? 'far' : !!testDetour;
    this.relayOnly = !!relayOnly; // self-test: nothing but the relay may carry the session
    this.mine = []; // the addresses this device offered, and the desk's
    this.theirs = [];
    this.relay = false;
    this.state = 'idle'; // idle | connecting | live
    this.hostName = '';
    this.displays = [];
    this.display = '';
    this.perms = { control: false, clipboard: false, files: false, manage: false, sound: false };
    this.quality = 'balanced';
    this.pc = null;
    this.lane = null;
    this.laneOld = null; // a lane the session has left, kept while a file is still on its way through it
    this.laneIdle = 0;
    this.peerStream = null; // the picture and sound of the direct connection
    this.lifting = false;
    this.screen = null;
    this.via = 'direct'; // or 'lane'
    this.deskLane = false; // the desk can take a session through the meeting servers
    this.askedLane = false;
    this.ctl = null;
    this.ptr = null;
    // the channels by the way they belong to: the connection's own, and the same names on the
    // way through the meeting servers. ctl, ptr and fs are whichever set the session is on.
    this.own = {};
    this.onLane = {};
    this.channel = null;
    this.abort = null;
    this.timers = [];
    this.fs = null;
    this.fsSeq = 0;
    this.fsWaiting = new Map();
    this.pendingMove = null;
    this.pendingWheel = null;
    this.moveTimer = 0;
    this.wheelTimer = 0;
    this.lastMoveAt = 0;
    this.lastWheelAt = 0;
    this.last = null; // counters from the previous stats() call
  }

  async connect(deskId, password) {
    this.close();
    this.state = 'connecting';
    const abort = (this.abort = new AbortController());
    this.emit('phase', 'finding');
    // asked now, so the answer is there by the time the desk wants it
    const nat = Promise.resolve()
      .then(() => (this.natKind ? this.natKind() : ''))
      .then((k) => String(k || ''), () => '');
    const pictures = laneCodecs().catch(() => []);
    // what this device's network does with its ports, for a desk that may have to sweep its door open
    const net = Promise.resolve()
      .then(() => (this.fanShell && typeof this.fanShell.probe === 'function' ? this.fanShell.probe() : null))
      .then((rows) => (Array.isArray(rows) ? rows : null))
      .catch(() => null);
    this.via = 'direct';
    this.deskLane = this.askedLane = false;
    this.own = {};
    this.onLane = {};

    let link;
    try {
      link = await connectToDesk({
        transport: this.transport,
        deskId,
        password,
        signal: abort.signal,
        onStep: () => this.emit('phase', 'checking'),
      });
    } catch (err) {
      if (abort.signal.aborted) return;
      this._fail(err.code || 'no-answer', err.detail);
      return;
    }
    if (abort.signal.aborted) return link.channel.close();

    const channel = (this.channel = link.channel);
    this.mine = [];
    this.theirs = [];
    const pendingIce = [];
    let remoteSet = false;
    this.emit('phase', 'opening');
    this._later(() => this.state === 'connecting' && !this.pc && this.emit('phase', 'waiting'), 2500);
    this._later(() => this.state === 'connecting' && this._noRoute(), OPEN_TIMEOUT_MS);

    channel.on('message', async (m) => {
      if (this.channel !== channel || !m) return;
      try {
        if (m.k === 'welcome' && !this.pc) {
          this.hostName = String(m.name || '');
          this.displays = Array.isArray(m.displays) ? m.displays : [];
          this.display = String(m.display || '');
          this.perms = { ...this.perms, ...m.perms };
          this.deskLane = !!m.lane;
          this._openPeer(Array.isArray(m.iceServers) ? m.iceServers : [], channel);
          this.emit('phase', 'opening');
        } else if (m.k === 'deny') {
          this._fail(m.reason === 'declined' ? 'declined' : 'desk-busy');
        } else if (m.k === 'offer' && this.pc && !remoteSet) {
          // the session may move onto the lane while this is under way: the peer is then gone
          const pc = this.pc;
          await pc.setRemoteDescription({ type: 'offer', sdp: String(m.sdp) });
          if (this.pc !== pc) return;
          remoteSet = true;
          for (const c of pendingIce.splice(0)) await this._addRemote(c);
          const answer = await pc.createAnswer();
          if (this.pc !== pc) return;
          try {
            await pc.setLocalDescription({ type: 'answer', sdp: stereoSound(answer.sdp) });
          } catch {
            if (this.pc !== pc) return;
            await pc.setLocalDescription(answer); // as the browser wrote it
          }
          if (this.pc !== pc) return;
          const sdp = pc.localDescription.sdp;
          channel.send({ k: 'answer', sdp: this.testDetour ? withoutCandidates(sdp) : sdp });
        } else if (m.k === 'ice' && m.c) {
          if (!this.pc) return;
          if (remoteSet) await this._addRemote(m.c);
          else pendingIce.push(m.c);
        } else if (m.k === 'fan') {
          this._fan(channel, m);
        } else if (m.k === 'lane') {
          this._openLane(channel);
        } else if (m.k === 'bye' && this.state === 'connecting') {
          // the desk gave up on finding a path before this side did
          if ((this.pc || this.lane) && (m.reason === 'ended' || m.reason === 'timeout')) this._noRoute();
          else this._fail('desk-busy');
        }
      } catch (err) {
        if (this.lane || this.channel !== channel) return; // the peer was dropped for the lane
        console.error('[perch] could not open the session:', err);
        this._fail('no-route');
      }
    });
    const kind = await Promise.race([nat, new Promise((r) => setTimeout(() => r(''), 2000))]);
    const lane = await Promise.race([pictures, new Promise((r) => setTimeout(() => r(['jpeg']), 1500))]);
    if (this.channel !== channel || abort.signal.aborted) return;
    // lane: the kinds of picture this device can show, should the session need the meeting servers
    const seen = await Promise.race([net, new Promise((r) => setTimeout(() => r(undefined), 600))]);
    if (this.channel !== channel || abort.signal.aborted) return;
    channel.send({ k: 'intro', name: this.name, platform: this.platform, nat: kind, lane, fan: this.fanShell ? 1 : 0, ...(seen ? { net: seen } : {}) });
    // a measurement that took longer follows by itself
    if (seen === undefined) net.then((rows) => rows && this.channel === channel && !channel.closed && channel.send({ k: 'net', rows }));
  }

  _openPeer(iceServers, channel) {
    const pc = (this.pc = new RTCPeerConnection({ iceServers, ...(this.relayOnly ? { iceTransportPolicy: 'relay' } : {}) }));
    this.relay = usesRelay(iceServers);
    // A desk this device cannot write to directly is also tried at each device near this one,
    // at the desk's port: one of them may be the router the desk is behind.
    const detours = (this.detours = this.nearby
      ? new Detours({ lookup: this.nearby, add: (c) => this.pc === pc && (this.state === 'connecting' || !!this.lane) && pc.addIceCandidate(c).catch(() => {}) })
      : null);
    pc.onicecandidate = (e) => {
      if (!e.candidate || channel.closed) return;
      let c = e.candidate.toJSON();
      if (this.testDetour) c = this.testDetour === 'far' ? farAway(c) : behindRouter(c);
      if (!c) return;
      const own = parseCandidate(c);
      this.mine.push(own);
      if (detours) detours.local(own);
      channel.send({ k: 'ice', c });
      // a hidden address is offered again as the real one, when the app shell knows it
      for (const real of revealCandidates(c, this.addresses ? this.addresses() : [])) channel.send({ k: 'ice', c: real });
    };
    pc.ontrack = (e) => {
      const receiver = e.receiver;
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
      else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0;
      const stream = e.streams[0] || new MediaStream([e.track]);
      this.peerStream = stream;
      if (!this.lane) this._show(stream); // on the meeting servers it is shown once the session moves up
    };
    pc.ondatachannel = (e) => this._adopt(e.channel);
    // the desk moves a session without a direct path onto the lane by itself; this is for a
    // desk that has not noticed
    this._later(() => this.pc === pc && this.state === 'connecting' && this._askLane(channel), LANE_ASK_MS);
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        if (this.lane) return void this._lift(); // the direct path opened under a session on the meeting servers
        if (this.state === 'connecting') {
          this.state = 'live';
          this._clearTimers();
          if (detours) detours.stop();
          this._later(() => channel.close(), 10000);
          this.emit('phase', 'live');
        }
        this.emit('unstable', false);
      } else if (this.lane) {
        // the session runs through the meeting servers: the direct attempt may give up and be taken up again
      } else if (state === 'disconnected') {
        this.emit('unstable', true);
      } else if (state === 'failed') {
        if (this.state === 'live') this._end('lost');
        else if (!this._askLane(channel)) this._noRoute();
      }
    };
  }

  // A channel the desk opened, on the peer connection or on the lane.
  _adopt(ch, lane = null) {
    if (ch.label !== 'ctl' && ch.label !== 'ptr' && ch.label !== 'fs') return;
    if (ch.label === 'ctl') ch.onmessage = (ev) => this._onControl(ev.data);
    else if (ch.label === 'fs') ch.onmessage = (ev) => this._onFiles(ev.data);
    (lane ? this.onLane : this.own)[ch.label] = ch;
    this._pick();
  }

  // Pointer, keys and file requests travel the way the session is on: the lane's channels while
  // it runs through the meeting servers, the connection's own otherwise. Both sets can open at
  // nearly the same moment, and which one opened last must not decide it.
  _pick() {
    const set = this.lane ? this.onLane : this.own;
    this.ctl = set.ctl || null;
    this.ptr = set.ptr || null;
    this.fs = set.fs || null;
  }

  _show(stream) {
    if (this.video.srcObject === stream) return;
    this.video.srcObject = stream;
    this.video.play().catch(() => {
      this.video.muted = true; // sound needs a tap first on some devices
      this.video.play().catch(() => {});
    });
  }

  // A channel of this side's making, for one file.
  _data(label) {
    return this.lane ? this.lane.channel(label) : this.pc.createDataChannel(label);
  }

  // The desk has opened its door for many ports of this device's address: write to the door
  // from many ports at once. Where one gets in, a local port stands for the desk from then on.
  async _fan(channel, m) {
    const pc = this.pc;
    const to = m && m.to;
    const trying = () => this.state === 'connecting' || !!this.lane; // also beside a session on the meeting servers
    if (!pc || !this.fanShell || !to || !trying()) return;
    const inner = [...new Set(this.mine.filter((c) => c && c.type === 'host' && c.protocol === 'udp').map((c) => c.port))].slice(0, 8);
    let r = null;
    try {
      r = await this.fanShell.open({ ip: String(to.ip || ''), port: Number(to.port), token: String(m.token || ''), n: Math.max(1, Math.min(512, Number(m.n) || 256)), inner });
    } catch {}
    if (this.pc !== pc || !trying() || channel.closed) return;
    const port = r && r.ok ? Number(r.port) : 0;
    if (!port || !/^\d{1,3}(\.\d{1,3}){3}$/.test(String(r.address))) return channel.send({ k: 'fan-miss' });
    channel.send({ k: 'fan-ok' });
    const mid = (/^a=mid:(\S+)/m.exec((pc.remoteDescription && pc.remoteDescription.sdp) || '') || [])[1] || '0';
    await pc.addIceCandidate({ candidate: `candidate:4078 1 udp 2122260223 ${r.address} ${port} typ host`, sdpMid: mid, sdpMLineIndex: 0 }).catch(() => {});
  }

  // This side found no direct path: ask the desk for the way through the meeting servers.
  _askLane(channel) {
    if (!this.deskLane || this.lane || channel.closed) return false;
    if (!this.askedLane) {
      this.askedLane = true;
      channel.send({ k: 'lane-ask' });
      this._later(() => this.state === 'connecting' && !this.lane && this._noRoute(), 10000);
    }
    return true;
  }

  // The desk moved the session onto the meeting servers: the picture is decoded here, and the
  // channels come from the lane under the names they have on a direct connection.
  _openLane(channel) {
    if (this.lane || this.state !== 'connecting' || this.channel !== channel) return;
    // The connection stays: its attempt goes on beside the session, which moves up to the
    // direct path when one opens (see _lift). One that is up already needs no other way.
    if (this.pc && this.pc.connectionState === 'connected') return;
    this.video.srcObject = null;
    this.via = 'lane';
    const lane = (this.lane = new Lane({ transport: this.transport, ...laneTopics(channel), ...laneKeys(channel) }));
    this.onLane = {};
    this._pick();
    this.screen = new ScreenReceiver({ lane, video: this.video });
    lane.on('channel', (ch) => this.lane === lane && this._adopt(ch, lane));
    lane.on('open', () => {
      if (this.lane !== lane || this.state !== 'connecting') return;
      this.state = 'live';
      this._clearTimers(); // the pairing channel stays: the direct attempt still needs it
      this.emit('phase', 'live');
    });
    lane.on('unstable', (shaky) => this.lane === lane && this.emit('unstable', shaky));
    // once the session has moved up, the lane closing only means its last file is through
    const gone = (reason) => (this.lane !== lane ? this._dropLane(lane) : this.state === 'live' ? this._end(reason) : this._noRoute());
    lane.on('bye', () => gone('desk-ended'));
    lane.on('lost', () => gone('lost'));
    this._clearTimers();
    this._later(() => this.state === 'connecting' && this._noRoute(), LANE_OPEN_MS);
    // said only if it takes a moment: a direct path often opens before this way has started
    this._later(() => this.lane === lane && this.state === 'connecting' && this.emit('phase', 'lane'), 600);
    lane.start();
  }

  // The direct path opened under a session on the meeting servers. The picture changes over
  // once the direct one has its first frame, so the screen never goes dark; a file on its way
  // keeps the channel it started on, and the lane closes after the last of them.
  _lift() {
    const lane = this.lane;
    const pc = this.pc;
    if (!lane || !pc || this.lifting) return;
    this.lifting = true;
    const stream = this.peerStream;
    const go = () => {
      this.lifting = false;
      if (this.lane !== lane || this.pc !== pc || pc.connectionState !== 'connected') return;
      const screen = this.screen;
      const first = this.state === 'connecting'; // the direct path won before the other way had started
      this.lane = this.screen = null;
      this.onLane = {};
      this._pick(); // pointer, keys and file requests go over the connection's own channels from here on
      this.via = 'direct';
      this.last = null;
      if (stream) this._show(stream);
      if (screen) screen.close();
      if (this.detours) this.detours.stop();
      this.detours = null;
      this.state = 'live';
      this._clearTimers();
      const channel = this.channel;
      this._later(() => channel && !channel.closed && channel.close(), 10000);
      this.laneOld = lane;
      const since = performance.now();
      this.laneIdle = setInterval(() => {
        if (!lane.carrying() && performance.now() - since > 3000) this._dropLane(lane);
      }, 1000);
      this.emit('unstable', false);
      if (first) this.emit('phase', 'live');
      else this.emit('lifted');
    };
    // with nothing on the screen yet there is no picture to keep up: the session is direct at once
    if (this.state === 'connecting') return go();
    firstFrame(pc, stream, this.slowFrame).then(go, go);
  }

  // The lane the session has left is closed: no file is on its way through it any more.
  _dropLane(lane) {
    if (this.laneOld !== lane) return;
    this.laneOld = null;
    clearInterval(this.laneIdle);
    lane.close();
  }

  // An address the desk offered.
  async _addRemote(c) {
    const pc = this.pc;
    if (!pc) return;
    await pc.addIceCandidate(c).catch(() => {});
    const parsed = parseCandidate(c);
    if (!parsed) return;
    this.theirs.push(parsed);
    if (this.detours && this.pc === pc) this.detours.remote(c, parsed);
  }

  // No path was found: say which of the usual reasons it was.
  _noRoute() {
    this._fail('no-route', this.deskLane ? 'lane' : 'old-desk');
  }

  _onControl(data) {
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m.t === 'hello') {
      this.displays = m.displays || this.displays;
      this.display = m.display || this.display;
      this.perms = { ...this.perms, ...m.perms };
      this.quality = m.quality || this.quality;
      this.emit('hello');
    } else if (m.t === 'display') {
      this.display = String(m.id);
      this.emit('display', this.display);
    } else if (m.t === 'perms') {
      this.perms = { ...this.perms, ...m.perms };
      this.emit('perms', this.perms);
    } else if (m.t === 'quality') {
      this.quality = String(m.q);
      this.emit('quality', this.quality);
    } else if (m.t === 'clip' && typeof m.s === 'string') {
      this.emit('clip', m.s);
    } else if (m.t === 'cur') {
      this.emit('cursor', m);
    } else if (m.t === 'clipfiles') {
      this.emit('clipfiles', { items: Array.isArray(m.items) ? m.items : [], count: Number(m.count) || 0 });
    } else if (m.t === 'bye') {
      this._end('desk-ended');
    }
  }

  // ---- input ----------------------------------------------------------------------------

  _send(ev, fast) {
    if (this.state !== 'live') return;
    const ch = fast && this.ptr && this.ptr.readyState === 'open' ? this.ptr : this.ctl;
    if (ch && ch.readyState === 'open') ch.send(JSON.stringify(ev));
  }

  // Which way pointer and keys travel now: 'direct', 'meeting servers' or 'none'.
  inputVia() {
    const ch = this.ptr || this.ctl;
    if (!ch || ch.readyState !== 'open') return 'none';
    return typeof RTCDataChannel !== 'undefined' && ch instanceof RTCDataChannel ? 'direct' : 'meeting servers';
  }

  _input(ev, fast) {
    if (this.perms.control) this._send(ev, fast);
  }

  _sendMove() {
    this.moveTimer = 0;
    const p = this.pendingMove;
    if (!p) return;
    this.pendingMove = null;
    this.lastMoveAt = performance.now();
    this._input({ t: 'mm', x: round(p.x), y: round(p.y) }, true);
  }

  _sendWheel() {
    this.wheelTimer = 0;
    const w = this.pendingWheel;
    if (!w) return;
    this.pendingWheel = null;
    this.lastWheelAt = performance.now();
    this._input({ t: 'mw', dx: Math.round(w.dx), dy: Math.round(w.dy) });
  }

  // x and y are 0..1 across the shared screen. The first move after a pause leaves at once;
  // while the pointer keeps moving, the newest position leaves every few milliseconds.
  move(x, y) {
    this.pendingMove = { x, y };
    if (this.moveTimer) return;
    const wait = MOVE_GAP_MS - (performance.now() - this.lastMoveAt);
    if (wait <= 0) this._sendMove();
    else this.moveTimer = setTimeout(() => this._sendMove(), wait);
  }

  button(index, down, x, y) {
    clearTimeout(this.moveTimer);
    this.moveTimer = 0;
    this.pendingMove = null; // the click carries its own position
    this._sendWheel();
    this._input({ t: 'mb', b: index, d: down ? 1 : 0, x: round(x), y: round(y) });
  }

  // in wheel units: 120 is one notch, positive dy scrolls down
  wheel(dx, dy) {
    const w = this.pendingWheel || (this.pendingWheel = { dx: 0, dy: 0 });
    w.dx += dx;
    w.dy += dy;
    if (this.wheelTimer) return;
    const wait = WHEEL_GAP_MS - (performance.now() - this.lastWheelAt);
    if (wait <= 0) this._sendWheel();
    else this.wheelTimer = setTimeout(() => this._sendWheel(), wait);
  }

  key(code, down) {
    this._input({ t: 'k', c: code, d: down ? 1 : 0 });
  }

  text(s) {
    if (s) this._input({ t: 'txt', s });
  }

  chord(keys) {
    this._input({ t: 'chord', keys });
  }

  release() {
    this._input({ t: 'release' });
  }

  action(name) {
    this._input({ t: 'act', a: name });
  }

  sendClipboard(text) {
    if (this.perms.clipboard && text && text.length <= 256 * 1024) this._send({ t: 'clip', s: text });
  }

  setDisplay(id) {
    this._send({ t: 'display', id });
  }

  setQuality(q) {
    this._send({ t: 'quality', q });
  }

  // Ask the desk to keep reporting where its pointer is (a phone used as a trackpad needs it).
  wantCursor(on) {
    this._send({ t: 'curpos', on: !!on });
  }

  // ---- files ----------------------------------------------------------------------------

  // One request to the desk's file manager: places, list, mkdir, mkdirs, rename, trash, open,
  // clip-begin, clip-commit. Resolves with { ok, reason, ... }; never rejects.
  filesCall(op, args = {}, timeoutMs = 30000) {
    return new Promise((resolve) => {
      if (this.state !== 'live' || !this.fs || this.fs.readyState !== 'open') return resolve({ ok: false, reason: 'closed' });
      const id = ++this.fsSeq;
      const timer = setTimeout(() => {
        this.fsWaiting.delete(id);
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      this.fsWaiting.set(id, { resolve, timer, res: null });
      this.fs.send(JSON.stringify({ id, op, args }));
    });
  }

  // A long folder listing arrives in several messages; they are joined before the answer.
  _onFiles(data) {
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    const waiting = m && this.fsWaiting.get(m.id);
    if (!waiting) return;
    if (!waiting.res) waiting.res = m;
    else if (Array.isArray(m.entries)) for (const entry of m.entries) waiting.res.entries.push(entry);
    if (!m.last) return;
    clearTimeout(waiting.timer);
    this.fsWaiting.delete(m.id);
    const { id, last, ...res } = waiting.res;
    waiting.resolve(res);
  }

  // Sends one file to the desk over its own data channel: a JSON header, the bytes, "eof".
  //   source: { name, size, read() -> Promise<Uint8Array | null> }
  //   target: {} for the desk's received-files folder, { dir, rel } for a folder chosen in the
  //           file manager, { clip, rel } for files on their way to the desk's clipboard
  upload(source, target = {}, onProgress = () => {}, signal = null) {
    return new Promise((resolve) => {
      const chosen = !!(target.dir || target.clip);
      if (this.state !== 'live' || !(chosen ? this.perms.manage : this.perms.files)) return resolve({ ok: false, reason: 'not-allowed' });
      const id = Math.random().toString(36).slice(2, 10);
      const ch = this._data('file:' + id);
      ch.binaryType = 'arraybuffer';
      ch.bufferedAmountLowThreshold = 1024 * 1024;
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
        try {
          ch.close();
        } catch {}
      };
      const pump = async () => {
        let sent = 0;
        for (;;) {
          const piece = await source.read();
          if (!piece || !piece.byteLength) break;
          for (let at = 0; at < piece.byteLength; at += FILE_CHUNK) {
            if (settled || ch.readyState !== 'open') return;
            ch.send(piece.subarray(at, at + FILE_CHUNK));
            if (ch.bufferedAmount > (ch.highWater || 4 * 1024 * 1024)) {
              await new Promise((r) => ch.addEventListener('bufferedamountlow', r, { once: true }));
            }
          }
          sent += piece.byteLength;
          onProgress(sent, source.size);
        }
        if (ch.readyState === 'open') ch.send('eof');
      };
      ch.onopen = () => ch.send(JSON.stringify({ name: source.name, size: source.size, dir: target.dir, rel: target.rel, clip: target.clip }));
      ch.onmessage = (e) => {
        let m;
        try {
          m = JSON.parse(e.data);
        } catch {
          return;
        }
        if (m.ready) pump().catch(() => settle({ ok: false, reason: 'failed' }));
        if (m.done) settle({ ok: !!m.ok, reason: m.reason, path: m.path });
      };
      ch.onclose = () => settle({ ok: false, reason: 'closed' });
      ch.onerror = () => settle({ ok: false, reason: 'failed' });
      if (signal) signal.addEventListener('abort', () => settle({ ok: false, reason: 'cancelled' }), { once: true });
    });
  }

  sendFile(file, onProgress = () => {}) {
    return this.upload(fileSource(file), {}, (sent, size) => onProgress(size ? Math.min(1, sent / size) : 1));
  }

  // Fetches one file from the desk: we name it, the desk answers with its size, then the
  // bytes, then "eof".
  //   sink: { open(size) -> Promise<{ok, reason}>, write(Uint8Array), close(ok) -> Promise<{ok, path}> }
  download(remotePath, sink, onProgress = () => {}, signal = null) {
    return new Promise((resolve) => {
      if (this.state !== 'live' || !this.perms.manage) return resolve({ ok: false, reason: 'not-allowed' });
      const ch = this._data('get:' + Math.random().toString(36).slice(2, 10));
      ch.binaryType = 'arraybuffer';
      let size = -1;
      let got = 0;
      let opened = false;
      let settled = false;
      let chain = Promise.resolve();
      const settle = async (ok, reason) => {
        if (settled) return;
        settled = true;
        const closed = opened ? await sink.close(ok) : { ok: false };
        resolve({ ok: ok && !!closed.ok, reason: ok && !closed.ok ? 'local' : reason, path: closed.path, size: got });
        try {
          ch.close();
        } catch {}
      };
      ch.onopen = () => ch.send(JSON.stringify({ path: remotePath }));
      ch.onmessage = (e) => {
        chain = chain.then(async () => {
          if (settled) return;
          if (typeof e.data !== 'string') {
            if (!opened) return;
            const piece = new Uint8Array(e.data);
            got += piece.length;
            sink.write(piece);
            onProgress(got, size);
            return;
          }
          if (e.data === 'eof') return settle(got === size, 'failed');
          if (size >= 0) return;
          let m = null;
          try {
            m = JSON.parse(e.data);
          } catch {}
          if (!m || !m.ok) return settle(false, (m && m.reason) || 'failed');
          const ready = await sink.open(m.size);
          if (!ready.ok) return settle(false, ready.reason || 'local');
          size = m.size;
          opened = true;
        });
      };
      ch.onclose = () => {
        chain = chain.then(() => settle(false, 'closed'));
      };
      if (signal) signal.addEventListener('abort', () => settle(false, 'cancelled'), { once: true });
    });
  }

  // ---- numbers for the status line --------------------------------------------------------

  // delayMs adds up what can be measured here: half the round trip on the network, plus the
  // time a frame waits in the buffer and in the decoder. Capturing and encoding on the desk
  // and this screen's refresh come on top and are not in it.
  // The same numbers for a session on the lane, counted here: there is no peer to ask.
  _laneStats() {
    const screen = this.screen;
    if (!screen || this.state !== 'live') return null;
    const now = performance.now();
    const real = screen.canvas.width > 16;
    const out = {
      width: real ? screen.canvas.width : 0,
      height: real ? screen.canvas.height : 0,
      fps: 0,
      frames: screen.frames,
      kbps: 0,
      rttMs: this.lane.rtt ? Math.round(this.lane.rtt) : null,
      bufferMs: screen.frames ? Math.round(screen.decodeMs) : null,
      delayMs: null,
      route: 'meeting servers',
      codec: screen.codec.toUpperCase(),
      hardware: '',
      soundPackets: 0,
    };
    const last = this.last;
    if (last && now > last.at) {
      out.kbps = Math.round(((screen.bytes - last.bytes) * 8) / (now - last.at));
      out.fps = Math.round(((screen.frames - last.frames) * 1000) / (now - last.at));
    }
    if (out.rttMs != null) out.delayMs = Math.round(out.rttMs / 2) + (out.bufferMs || 0);
    this.last = { bytes: screen.bytes, at: now, frames: screen.frames, processing: 0 };
    return out;
  }

  async stats() {
    if (this.lane) return this._laneStats();
    if (!this.pc || this.state !== 'live') return null;
    const report = await this.pc.getStats();
    let inbound = null;
    let sound = null;
    let pair = null;
    report.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') inbound = r;
      if (r.type === 'inbound-rtp' && r.kind === 'audio') sound = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
    });
    if (!inbound) return null;
    const out = {
      width: inbound.frameWidth || 0,
      height: inbound.frameHeight || 0,
      fps: Math.round(inbound.framesPerSecond || 0),
      frames: inbound.framesDecoded || 0,
      kbps: 0,
      rttMs: pair && pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
      bufferMs: null,
      delayMs: null,
      route: 'direct',
      codec: '',
      hardware: inbound.decoderImplementation || '',
      soundPackets: sound ? sound.packetsReceived || 0 : 0,
    };
    const last = this.last;
    if (last && inbound.timestamp > last.at) {
      out.kbps = Math.round(((inbound.bytesReceived - last.bytes) * 8) / (inbound.timestamp - last.at));
      const frames = (inbound.framesDecoded || 0) - last.frames;
      if (frames > 0 && inbound.totalProcessingDelay != null) {
        out.bufferMs = Math.max(0, Math.round(((inbound.totalProcessingDelay - last.processing) / frames) * 1000));
        out.delayMs = out.bufferMs + (out.rttMs != null ? Math.round(out.rttMs / 2) : 0);
      }
    }
    this.last = {
      bytes: inbound.bytesReceived,
      at: inbound.timestamp,
      frames: inbound.framesDecoded || 0,
      processing: inbound.totalProcessingDelay || 0,
    };
    const codec = inbound.codecId && report.get(inbound.codecId);
    if (codec) out.codec = String(codec.mimeType || '').replace('video/', '');
    if (pair) {
      const ends = [report.get(pair.localCandidateId), report.get(pair.remoteCandidateId)];
      if (ends.some((c) => c && c.candidateType === 'relay')) out.route = 'relayed';
    }
    return out;
  }

  // ---- endings --------------------------------------------------------------------------

  _later(fn, ms) {
    this.timers.push(setTimeout(fn, ms));
  }

  _clearTimers() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }

  _teardown() {
    this._clearTimers();
    clearTimeout(this.moveTimer);
    clearTimeout(this.wheelTimer);
    this.moveTimer = this.wheelTimer = 0;
    this.pendingMove = this.pendingWheel = this.last = null;
    for (const waiting of this.fsWaiting.values()) {
      clearTimeout(waiting.timer);
      waiting.resolve({ ok: false, reason: 'closed' });
    }
    this.fsWaiting.clear();
    if (this.abort) this.abort.abort();
    this.abort = null;
    if (this.detours) this.detours.stop();
    this.detours = null;
    if (this.pc) {
      const pc = this.pc;
      this.pc = null;
      pc.onconnectionstatechange = null;
      setTimeout(() => pc.close(), 120);
    }
    if (this.fanShell) {
      try {
        this.fanShell.close();
      } catch {}
    }
    if (this.screen) this.screen.close();
    if (this.lane) this.lane.close(); // its last message carries the goodbye
    this.screen = this.lane = null;
    clearInterval(this.laneIdle);
    if (this.laneOld) this.laneOld.close();
    this.laneOld = this.peerStream = null;
    this.lifting = false;
    if (this.channel && !this.channel.closed) this.channel.close();
    this.channel = this.ctl = this.ptr = this.fs = null;
    this.own = {};
    this.onLane = {};
    this.video.srcObject = null;
    this.state = 'idle';
  }

  _fail(code, detail) {
    if (this.state === 'idle') return;
    this._teardown();
    this.emit('error', { code, detail });
  }

  _end(reason) {
    if (this.state === 'idle') return;
    this._teardown();
    this.emit('ended', { reason });
  }

  // Leave on purpose. Emits nothing.
  close() {
    if (this.state === 'idle') return;
    if (this.state === 'live') {
      this._send({ t: 'release' });
      this._send({ t: 'bye' });
    } else if (this.channel && !this.channel.closed) {
      this.channel.send({ k: 'bye' });
    }
    this._teardown();
  }
}

// Resolves when a stream's picture has its first frame, or after a moment if it never says.
function firstFrame(pc, stream, slow) {
  return new Promise((resolve) => {
    if (!stream || !stream.getVideoTracks().length) return resolve();
    const probe = document.createElement('video');
    probe.muted = true;
    probe.playsInline = true;
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      clearInterval(poll);
      probe.onloadeddata = null;
      probe.srcObject = null;
      resolve();
    };
    const timer = setTimeout(done, 1500);
    if (!slow) probe.onloadeddata = done;
    probe.srcObject = stream;
    probe.play().catch(() => {});
    // an element that is not on the page does not play on every device: the connection itself
    // also says when frames have come, decoded or, where nothing decodes them yet, received
    let arrivedAt = 0;
    const poll = slow
      ? 0
      : setInterval(async () => {
          const stats = await pc.getStats().catch(() => null);
          if (over || !stats) return;
          stats.forEach((r) => {
            if (r.type !== 'inbound-rtp' || r.kind !== 'video') return;
            if (r.framesDecoded > 0) done();
            else if (r.framesReceived > 0 && !arrivedAt) arrivedAt = performance.now();
          });
          if (arrivedAt && performance.now() - arrivedAt > 300) done();
        }, 80);
  });
}

// Size and place the video so its box is exactly the picture (no letterbox inside it).
export function fitVideo(video, stage, zoom = 1, pan = { x: 0, y: 0 }) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const sw = stage.clientWidth;
  const sh = stage.clientHeight;
  if (!vw || !vh || !sw || !sh) return null;
  const base = Math.min(sw / vw, sh / vh);
  const w = vw * base * zoom;
  const h = vh * base * zoom;
  // keep the picture inside the stage, or centred when it is smaller than the stage
  const slackX = Math.max(0, (w - sw) / 2);
  const slackY = Math.max(0, (h - sh) / 2);
  pan.x = Math.max(-slackX, Math.min(slackX, pan.x));
  pan.y = Math.max(-slackY, Math.min(slackY, pan.y));
  video.style.width = w + 'px';
  video.style.height = h + 'px';
  video.style.left = (sw - w) / 2 + pan.x + 'px';
  video.style.top = (sh - h) / 2 + pan.y + 'px';
  return { width: w, height: h, scale: base * zoom };
}

// A point on the page -> 0..1 across the shared screen.
export function pointOf(video, clientX, clientY) {
  const r = video.getBoundingClientRect();
  if (!r.width || !r.height) return { x: 0, y: 0, inside: false };
  const x = (clientX - r.left) / r.width;
  const y = (clientY - r.top) / r.height;
  return {
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
    inside: x >= 0 && x <= 1 && y >= 0 && y <= 1,
  };
}

export const ERROR_TEXT = {
  offline: ['No connection', 'This device cannot reach the meeting servers. Check the internet connection and try again.'],
  'no-answer': ['No desk answered', 'Either the ID is wrong, or Perch is not running on that PC right now'],
  busy: ['Too many wrong passwords', 'That desk is refusing attempts for a while'],
  'wrong-password': ['Wrong password', 'Check the password shown on that desk and try again'],
  impostor: ['Could not verify the desk', 'Something answered for that ID but did not prove it knows the password. Nothing was shared.'],
  declined: ['Declined', 'The person at that desk declined the connection'],
  'desk-busy': ['Desk unavailable', 'That desk is not accepting another connection right now'],
  'no-route': ['Could not reach the desk', ROUTE_TEXT.unknown],
};

// Title and text for a failed attempt. A missing path comes with the reason that was found.
export function errorText(code, detail) {
  const [title, text] = ERROR_TEXT[code] || ['Could not connect', ''];
  return [title, (code === 'no-route' && ROUTE_TEXT[detail]) || text];
}
