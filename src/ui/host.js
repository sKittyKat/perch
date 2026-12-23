// Hidden worker page on the desk being reached. It captures the chosen screen, sends it to
// the visitor over an encrypted peer-to-peer connection, and passes what the visitor does
// (pointer, keys, clipboard, files) to the main process, which decides whether to act on it.
// Where the two networks refuse every direct connection, the same session goes through the
// meeting servers instead (shared/lane.js): slower, without sound, but from any network.

import { Lane } from '../shared/lane';
import { Transport } from '../shared/transport';
import { ScreenSender } from './lib/lane-video';
import { parseCandidate, Detours, Handover, Doorway, withoutOutside, takeFar, isPublicV4, isV4, describeCandidate, diagnose, usesRelay } from '../shared/paths';

const perch = window.perch;
const sessions = new Map();

// keep: what gives way first when the network or this PC cannot keep up.
const QUALITY = {
  saver: { bitrate: 1_500_000, fps: 20, scale: 1.5, hint: 'detail', keep: 'maintain-resolution' },
  balanced: { bitrate: 8_000_000, fps: 60, scale: 1, hint: 'detail', keep: 'balanced' },
  sharp: { bitrate: 20_000_000, fps: 30, scale: 1, hint: 'detail', keep: 'maintain-resolution' },
  fast: { bitrate: 12_000_000, fps: 60, scale: 1, hint: 'motion', keep: 'maintain-framerate' },
};
const qualityName = (name) => (name === 'smooth' ? 'fast' : QUALITY[name] ? name : 'balanced'); // "smooth" is the old name
const CODEC_ORDER = ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1'];
const INPUT_TYPES = new Set(['mm', 'mb', 'mw', 'k', 'txt', 'chord', 'release', 'act', 'clip', 'curpos']);
const FILE_CHUNK = 60 * 1024;
// When a session stops waiting for a direct path and goes through the meeting servers, counted
// from the visitor's answer. A direct path that works shows a sign of life within a second or two.
const LANE_GRACE_MS = 700; // no direct path this soon after the answer: start through the meeting servers
const LANE_NEAR_MS = 1500; // something has come back from the visitor: a direct path is close, it gets this long
const LANE_RELAY_MS = 3000; // a relay is set up: it gets this long to carry the session
const LANE_UNANSWERED_MS = 8000; // the visitor never answered the offer
const LANE_NOTE_MS = 2500; // the log entry about such a start waits this long, to say what the direct attempt went on to try
// Before that, a visitor whose network hides the port it writes from gets the door swept open
// (main/door.js): that gives a direct path at full speed where the meeting servers give a slow one.
const FAN_CERTAIN_MS = 800; // the visitor's network gives every destination its own port: no use waiting
const FAN_QUIET_MS = 2500; // nothing has come back from any of the visitor's addresses
const FAN_ROUND_MS = 4500; // a round that let none of the visitor's ports in by then has failed
const FAN_LIVE_MS = 6000; // a port got in: the connection has this long to come up over it
const FAN_ROUNDS = 2;
// With the session running through the meeting servers nobody is waiting, so the sweeps go on:
const FAN_ROUNDS_LANE = 6;
const FAN_LATER_MS = 30000; // apart, so that this PC's router is never kept busy with them
const FAN_ANYWAY_MS = 6000; // this long on the meeting servers: sweep, whatever has been heard

// Screen captures are asked for one at a time, because the main process hands out the
// "which screen" answer for exactly one request.
let captureQueue = Promise.resolve();
// The screen is always captured at up to 60 frames a second; the chosen picture setting then
// decides how many of them are sent. Sound is taken as it is, with no voice processing.
function capture(sid, displayId, sound) {
  const run = async () => {
    await perch.invoke('host:prepare-capture', { sid, displayId, sound });
    const video = { frameRate: { ideal: 60, max: 60 } };
    try {
      const audio = sound ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false;
      return await navigator.mediaDevices.getDisplayMedia({ video, audio });
    } catch (err) {
      if (!sound) throw err;
      await perch.invoke('host:prepare-capture', { sid, displayId, sound: false });
      return navigator.mediaDevices.getDisplayMedia({ video, audio: false });
    }
  };
  captureQueue = captureQueue.then(run, run);
  return captureQueue;
}

function tell(s, message) {
  if (s.ctl.readyState === 'open') s.ctl.send(JSON.stringify(message));
}

// What the visitor is told it may do. Sound does not travel through the meeting servers.
const shown = (s) => (s.lane ? { ...s.perms, sound: false } : s.perms);

function hello(s) {
  tell(s, { t: 'hello', displays: s.displays, display: s.displayId, perms: shown(s), quality: s.quality });
}

function wire(s) {
  const ctl = s.ctl;
  // the connection's own channel opening under a session on the meeting servers is the direct path arriving
  ctl.onopen = () => (s.ctl === ctl ? hello(s) : lift(s));
  s.ctl.onmessage = (e) => onControl(s, e.data);
  s.ptr.onmessage = (e) => onControl(s, e.data);
  s.fs.onmessage = (e) => onFiles(s, e.data);
}

function fileChannel(s, channel) {
  if (channel.label.startsWith('file:')) receiveFile(s, channel);
  else if (channel.label.startsWith('get:')) sendFile(s, channel);
}

// Sessions on the lane share one set of connections to the meeting servers, kept only while
// such a session runs.
let laneServers = null;
let laneUsers = 0;
function laneLink(urls) {
  if (!laneServers) {
    laneServers = new Transport({ urls });
    laneServers.start();
  }
  laneUsers += 1;
  return laneServers;
}
function laneDone() {
  laneUsers -= 1;
  if (laneUsers > 0 || !laneServers) return;
  const servers = laneServers;
  laneServers = null;
  laneUsers = 0;
  setTimeout(() => servers.stop(), 800); // after the goodbye has left
}

// The visitor's outside address, and the ports it was seen at there.
function fanTarget(s) {
  if (s.door && s.door.test) return { ip: s.door.local, ports: [] }; // self-test: the visitor is on this PC
  const far = s.theirs.filter((c) => c && c.type === 'srflx' && c.protocol === 'udp' && isPublicV4(c.address));
  if (!far.length) return null;
  return { ip: far[0].address, ports: far.filter((c) => c.address === far[0].address).map((c) => c.port) };
}

// Whether the door should be swept open for the visitor now.
function fanDue(s) {
  const f = s.fan;
  const now = performance.now();
  if (!s.fanInfo || (s.live && !s.lane) || !s.remoteSet || f.busy || f.off || f.rounds >= (s.lane ? FAN_ROUNDS_LANE : FAN_ROUNDS) || !fanTarget(s)) return false;
  // self-test: only once the session has run through the meeting servers for a while
  if (s.fanInfo.late) return !!s.lane && s.live && now - s.laneLiveAt > 4000;
  if (f.rounds >= FAN_ROUNDS) return now - f.lastAt > FAN_LATER_MS;
  if (s.fanInfo.now || f.rounds > 0) return true; // a round that missed is followed by another at once
  if (s.relay) return false;
  if (s.lane && now - s.laneAt > FAN_ANYWAY_MS) return true;
  if ([...s.pairs.values()].some((r) => r.answered > 0 || r.heard > 0)) return false;
  const waited = now - s.answeredAt;
  if (waited > FAN_QUIET_MS) return true;
  if (waited < FAN_CERTAIN_MS) return false;
  return s.visitorNat === 'strict' || diagnose({ mine: s.theirs, theirs: s.mine }) === 'visitor-strict';
}

// One round: the desk opens its side for a few thousand ports of the visitor's address, then
// the visitor writes to the door from a few hundred ports of its own.
async function startFan(s) {
  const f = s.fan;
  const target = fanTarget(s);
  f.busy = true;
  f.rounds += 1;
  if (f.rounds === 1) f.after = Math.round(performance.now() - s.answeredAt);
  f.lastAt = performance.now();
  const r = await perch.invoke('fan:sweep', { sid: s.sid, ip: target.ip, near: target.ports }).catch(() => null);
  if (sessions.get(s.sid) !== s || (s.live && !s.lane)) return;
  if (!r || !r.ok) {
    f.busy = false;
    f.off = true; // this desk cannot sweep
    return;
  }
  f.ports += r.ports;
  f.outside = String(r.outside || '');
  clearTimeout(f.timer);
  f.timer = setTimeout(() => (f.busy = false), FAN_ROUND_MS);
}

// One of the visitor's ports got in at the door: a local port of the door stands for it, and
// the connection is told that the visitor lives there.
function onFanHit(s, { ip, port, address, local }) {
  local = Number(local);
  if ((s.live && !s.lane) || !Number.isInteger(local) || !isV4(address)) return;
  const f = s.fan;
  f.hits += 1;
  f.peers.set(local, ip + ':' + port);
  clearTimeout(f.timer);
  f.timer = setTimeout(() => (f.busy = false), FAN_LIVE_MS);
  const mid = (/^a=mid:(\S+)/m.exec((s.pc.localDescription && s.pc.localDescription.sdp) || '') || [])[1] || '0';
  s.pc.addIceCandidate({ candidate: `candidate:4078 1 udp 2122260223 ${address} ${local} typ host`, sdpMid: mid, sdpMLineIndex: 0 }).catch(() => {});
}

// Whether it is time to start through the meeting servers. Nobody waits for the direct path
// any more: its attempt goes on beside the session, which moves up when it opens.
function laneDue(s) {
  const now = performance.now();
  if (s.laneInfo.now || s.laneInfo.race || s.laneAsked) return true;
  if (!s.remoteSet) return now - s.offeredAt > LANE_UNANSWERED_MS;
  const waited = now - s.answeredAt;
  if (s.relay) return waited > LANE_RELAY_MS;
  const near = [...s.pairs.values()].some((r) => r.answered > 0 || r.heard > 0);
  return waited > (near ? LANE_NEAR_MS : LANE_GRACE_MS);
}

// No direct path yet: the session starts through the meeting servers. The picture is encoded
// here and everything else keeps its channels, which the lane provides under the same names.
// The connection stays as it is: its attempt and the sweeps go on, and the session moves up
// to the direct path when one opens (see lift).
function goLane(s) {
  if (s.lane || s.lifted || s.live || !s.laneInfo || !s.stream || sessions.get(s.sid) !== s) return false;
  const info = s.laneInfo;
  clearTimeout(s.lostTimer);
  clearInterval(s.pairTimer);
  // what the direct attempt had tried by now, for the log
  s.direct = { why: diagnose({ mine: s.theirs, theirs: s.mine, relay: s.relay }), after: Math.round(performance.now() - s.startedAt) };
  s.laneAt = performance.now();
  perch.send('host:signal', { sid: s.sid, msg: { k: 'lane' } });
  perch.send('host:state', { sid: s.sid, state: 'lane' });
  const lane = (s.lane = new Lane({
    transport: s.laneLink || (s.laneLink = laneLink(info.brokers)),
    sendTopic: info.sendTopic,
    recvTopic: info.recvTopic,
    sendKey: info.sendKey,
    recvKey: info.recvKey,
    lead: true,
  }));
  s.ctl = lane.channel('ctl');
  s.ptr = lane.channel('ptr', { loose: true });
  s.fs = lane.channel('fs');
  wire(s);
  lane.on('channel', (channel) => fileChannel(s, channel));
  lane.on('open', () => {
    if (s.lane !== lane || s.live || sessions.get(s.sid) !== s) return;
    s.live = true;
    s.laneLiveAt = performance.now();
    perch.send('host:state', { sid: s.sid, state: 'live', displayId: s.displayId });
    const name = 'the meeting server ' + (lane.lineName() || 'of this session');
    // written once, a moment later or when the session moves up or ends, whichever is first
    s.laneNote = () => {
      clearTimeout(s.laneNoteTimer);
      s.laneNote = null;
      trace(s, name, [...s.pairs.values()], 'lane');
    };
    s.laneNoteTimer = setTimeout(() => notePairs(s).then(() => s.laneNote && s.laneNote(), () => s.laneNote && s.laneNote()), LANE_NOTE_MS);
  });
  // once the session has moved up, the lane closing only means its last file is through
  const gone = () => (s.lane === lane ? end(s.sid, true) : dropLane(s, lane));
  lane.on('bye', gone);
  lane.on('lost', gone);
  s.laneTrack = (s.videoSender && s.videoSender.track) || s.stream.getVideoTracks()[0];
  s.sender = new ScreenSender({ lane, track: s.laneTrack, codecs: info.codecs, quality: s.quality, force: info.codec });
  // self-test: the meeting servers take their time, so the direct path opens while this way starts
  if (info.race) setTimeout(() => lane.closed || lane.start(), 900);
  else lane.start();
  return true;
}

// A direct path opened under a session that runs through the meeting servers: picture, sound
// and channels move over to it. A file on its way keeps the channel it started on, so the
// lane stays until the last of them is through.
function lift(s) {
  const lane = s.lane;
  if (!lane || sessions.get(s.sid) !== s || s.pc.connectionState !== 'connected' || s.own.ctl.readyState !== 'open') return;
  const seen = s.live; // the visitor already has a picture, from the meeting servers
  clearInterval(s.laneTimer);
  clearTimeout(s.fan.timer);
  s.detours.stop();
  s.lane = null;
  s.lifted = { after: Math.round(performance.now() - (s.laneLiveAt || s.laneAt)) };
  const eased = s.sender.eased;
  s.sender.stop();
  s.sender = s.laneTrack = null;
  const track = s.videoSender && s.videoSender.track;
  if (track && eased) track.applyConstraints({ frameRate: { ideal: 60, max: 60 } }).catch(() => {}); // the lane had asked for half
  s.ctl = s.own.ctl;
  s.ptr = s.own.ptr;
  s.fs = s.own.fs;
  s.live = true;
  hello(s); // what the visitor may do includes sound again
  applyQuality(s, s.quality);
  if (!seen) {
    s.direct = null; // the direct path won before the other way had started: an ordinary session
    perch.send('host:state', { sid: s.sid, state: 'live', displayId: s.displayId });
  }
  perch.send('host:state', { sid: s.sid, state: 'direct' });
  if (s.laneNote) s.laneNote(); // the log has the start before the move
  const on = seen ? 'lifted' : '';
  pathOf(s.pc, s).then((path) => trace(s, path, [], on), () => trace(s, '', [], on));
  s.laneOld = lane;
  // that way had not opened yet: nothing is on it, and it is closed before it can open, so
  // that no channel of it is ever taken for the session's own
  if (!seen) return dropLane(s, lane);
  const since = performance.now();
  s.laneIdle = setInterval(() => {
    if (!lane.carrying() && performance.now() - since > 5000) dropLane(s, lane);
  }, 1000);
}

// The lane a session has left is closed: no file is on its way through it any more.
function dropLane(s, lane) {
  if (s.laneOld !== lane) return;
  s.laneOld = null;
  clearInterval(s.laneIdle);
  lane.close(); // its last message carries the goodbye
  if (s.laneLink) laneDone();
  s.laneLink = null;
}

function preferCodecs(transceiver) {
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps || !transceiver.setCodecPreferences) return;
  const rank = (codec) => {
    const i = CODEC_ORDER.indexOf(codec.mimeType);
    return i < 0 ? CODEC_ORDER.length : i;
  };
  try {
    transceiver.setCodecPreferences([...caps.codecs].sort((a, b) => rank(a) - rank(b)));
  } catch {
    // keep the browser's own order
  }
}

// Without this the picture starts blurry and takes seconds to sharpen: the sender begins at a
// few hundred kilobits and feels its way up. The visitor's answer is given a starting bitrate.
function startHigh(sdp, kbps) {
  const lines = sdp.split('\r\n');
  const codecs = new Set();
  let inVideo = false;
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    const m = inVideo && /^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//i.exec(line);
    if (m) codecs.add(m[1]);
  }
  const extra = `x-google-start-bitrate=${kbps};x-google-min-bitrate=600`;
  const tuned = new Set();
  const out = lines.map((line) => {
    const m = /^a=fmtp:(\d+) /.exec(line);
    if (!m || !codecs.has(m[1])) return line;
    tuned.add(m[1]);
    return line + ';' + extra;
  });
  return out
    .flatMap((line) => {
      const m = /^a=rtpmap:(\d+) /.exec(line);
      return m && codecs.has(m[1]) && !tuned.has(m[1]) ? [line, `a=fmtp:${m[1]} ${extra}`] : [line];
    })
    .join('\r\n');
}

async function applyQuality(s, name) {
  s.quality = qualityName(name);
  if (s.lane) return s.sender && s.sender.setQuality(s.quality);
  const q = QUALITY[s.quality];
  const track = s.videoSender && s.videoSender.track;
  if (!track) return;
  track.contentHint = q.hint;
  const params = s.videoSender.getParameters();
  if (!params.encodings || !params.encodings.length) params.encodings = [{}];
  params.encodings[0].maxBitrate = q.bitrate;
  params.encodings[0].maxFramerate = q.fps;
  params.encodings[0].scaleResolutionDownBy = q.scale;
  params.encodings[0].priority = 'high';
  params.encodings[0].networkPriority = 'high';
  params.degradationPreference = q.keep;
  try {
    await s.videoSender.setParameters(params);
  } catch (err) {
    console.warn('quality not applied:', err.message);
  }
}

// Every pair of addresses the connection has tried, with what was sent and heard on it.
async function pairRows(pc) {
  const stats = await pc.getStats();
  const rows = [];
  stats.forEach((r) => {
    if (r.type !== 'candidate-pair') return;
    const local = stats.get(r.localCandidateId);
    const remote = stats.get(r.remoteCandidateId);
    if (!local || !remote) return;
    rows.push({
      base: local.relatedPort || local.port,
      type: remote.candidateType,
      address: remote.address || remote.ip || '',
      port: remote.port,
      sent: r.requestsSent || 0,
      answered: r.responsesReceived || 0,
      heard: r.requestsReceived || 0,
    });
  });
  return rows;
}

// A connection that gave up forgets its pairs, so the counts are noted while it is still trying.
async function notePairs(s) {
  const rows = await pairRows(s.pc).catch(() => []);
  for (const r of rows) {
    const key = r.base + '>' + r.type + ' ' + r.address + ':' + r.port;
    const old = s.pairs.get(key);
    s.pairs.set(key, old ? { ...r, sent: Math.max(r.sent, old.sent), answered: Math.max(r.answered, old.answered), heard: Math.max(r.heard, old.heard) } : r);
  }
}

// The same, as the handover wants it: which of this PC's ports has written to which address.
const writtenBy = async (pc) => new Set((await pairRows(pc)).filter((r) => r.sent > 0).map((r) => r.base + '>' + r.address + ':' + r.port));

// What became of the attempts to reach the visitor beyond its own network, for the log.
function triedList(rows) {
  const by = new Map();
  for (const r of rows) {
    if (r.type === 'host' && !isPublicV4(r.address)) continue;
    const name = r.address ? describeCandidate({ type: r.type, address: r.address, port: r.port, protocol: 'udp' }) : 'an address the visitor did not name, port ' + r.port;
    const t = by.get(name) || { name, sent: 0, answered: 0, heard: 0 };
    t.sent += r.sent;
    t.answered += r.answered;
    t.heard += r.heard;
    by.set(name, t);
  }
  return [...by.values()].slice(0, 6);
}

async function start({ sid, displayId, displays, iceServers, relayOnly, quality, sound, perms, order, nat, visitorNat, door, lane, fan }) {
  const pc = new RTCPeerConnection({ iceServers, ...(relayOnly ? { iceTransportPolicy: 'relay' } : {}) });
  // self-test: two networks that refuse every direct connection, so neither side learns the other's addresses
  const blind = !!(lane && lane.now && !(door && door.test));
  const send = (c) => blind || perch.send('host:signal', { sid, msg: { k: 'ice', c } });
  const add = (c) => (sessions.has(sid) ? pc.addIceCandidate(c).catch(() => {}) : undefined);
  const s = {
    sid, pc, displayId, displays, perms, quality: qualityName(quality), sound,
    ctl: pc.createDataChannel('ctl'),
    ptr: pc.createDataChannel('ptr', { ordered: false, maxRetransmits: 0 }),
    fs: pc.createDataChannel('fs'),
    stream: null, videoSender: null, remoteSet: false, pendingIce: [], live: false, lostTimer: null,
    // the way through the meeting servers, where the visitor can take it (see goLane)
    laneInfo: lane || null, lane: null, sender: null, laneTrack: null, laneTimer: null, direct: null, startedAt: performance.now(),
    // the same session after it has moved up to the direct path (see lift)
    lifted: null, laneOld: null, laneIdle: null, laneAt: 0, laneLiveAt: 0, lookedAt: 0, own: null, blind, laneNote: null, laneNoteTimer: null,
    fanInfo: fan || null, laneAsked: false,
    fan: { busy: false, off: false, rounds: 0, ports: 0, hits: 0, after: 0, lastAt: 0, outside: '', peers: new Map(), timer: null },
    // its connections to the meeting servers are opened now, so that going over takes no time
    laneLink: lane ? laneLink(lane.brokers) : null, offeredAt: 0, answeredAt: 0,
    mine: [], theirs: [], relay: usesRelay(iceServers),
    nat: String(nat || ''), visitorNat: String(visitorNat || ''),
    pairs: new Map(), pairTimer: null,
    // Which side writes to the other's outside address first matters on networks that move a
    // device's outside port when a stranger writes first; the handover keeps to that order.
    // Where both networks need to be the one that writes first, the desk opens a door of its
    // own and the visitor writes to that (see main/door.js).
    door: door || null,
    handover: door
      ? new Doorway({
          send,
          add,
          peer: (ip, port, inner) => perch.invoke('door:peer', { sid, ip, port, inner }),
          local: door.local,
          outside: door.outside,
          ...(door.test ? { alone: true, far: (c) => !!c && c.protocol === 'udp' && isV4(c.address) } : {}),
        })
      : new Handover({ order, send, add, written: () => writtenBy(pc) }),
    // A visitor this PC cannot write to directly is also tried at each device near this PC,
    // at the visitor's port: one of them may be the router the visitor is behind.
    detours: new Detours({
      lookup: (address) => perch.invoke('net:detours', { address }),
      add: (c) => sessions.has(sid) && (!s.live || s.lane) && pc.addIceCandidate(c).catch(() => {}),
    }),
  };
  s.own = { ctl: s.ctl, ptr: s.ptr, fs: s.fs }; // the connection's own channels, used again once it is up
  sessions.set(sid, s);
  s.pairTimer = setInterval(() => notePairs(s), 1000);

  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    const own = parseCandidate(e.candidate);
    s.mine.push(own);
    s.detours.local(own);
    s.handover.local(e.candidate.toJSON(), own);
  };
  pc.onconnectionstatechange = () => {
    clearTimeout(s.lostTimer);
    const state = pc.connectionState;
    if (state === 'connected' && s.lane) {
      lift(s);
    } else if (state === 'connected' && !s.live) {
      s.live = true;
      clearInterval(s.pairTimer);
      clearInterval(s.laneTimer);
      clearTimeout(s.fan.timer);
      if (s.laneLink) laneDone(); // a direct path: the meeting servers are not needed
      s.laneLink = null;
      s.detours.stop();
      perch.send('host:state', { sid, state: 'live', displayId: s.displayId });
      pathOf(pc, s).then((path) => trace(s, path, []), () => trace(s, '', []));
    } else if (state === 'failed' || state === 'closed') {
      // under a session on the meeting servers the direct attempt may give up and be taken up again
      if (!s.lane && !goLane(s)) end(sid, true);
    } else if (state === 'disconnected') {
      if (!s.lane) s.lostTimer = setTimeout(() => end(sid, true), 15000);
    }
  };
  wire(s);
  pc.ondatachannel = (e) => fileChannel(s, e.channel);

  try {
    s.stream = await capture(sid, displayId, sound);
    if (!sessions.has(sid)) return stopStream(s.stream);
    for (const track of s.stream.getTracks()) {
      const sender = pc.addTrack(track, s.stream);
      if (track.kind === 'video') s.videoSender = sender;
    }
    const transceiver = pc.getTransceivers().find((t) => t.sender === s.videoSender);
    if (transceiver) preferCodecs(transceiver);
    await pc.setLocalDescription(await pc.createOffer());
    await applyQuality(s, quality);
    // unless the visitor is to write first to them, this desk's outside addresses are not in the offer
    const sdp = pc.localDescription.sdp;
    const offered = (door && door.test) || blind ? sdp.replace(/^a=candidate:.*\r?\n/gm, '') : s.handover.order === 'visitor' ? sdp : withoutOutside(sdp);
    perch.send('host:signal', { sid, msg: { k: 'offer', sdp: offered } });
    s.offeredAt = performance.now();
    if ((s.laneInfo || s.fanInfo) && sessions.get(sid) === s && !s.live) {
      const look = () => {
        // once the session runs through the meeting servers nothing presses: one look a second
        const now = performance.now();
        if (sessions.get(sid) !== s || (s.live && !s.lane) || (s.lane && now - s.lookedAt < 1000)) return;
        s.lookedAt = now;
        notePairs(s).then(() => {
          if (sessions.get(sid) !== s || (s.live && !s.lane)) return;
          if (fanDue(s)) startFan(s);
          else if (!s.lane && s.laneInfo && laneDue(s)) goLane(s);
        });
      };
      s.laneTimer = setInterval(look, 250);
      if (s.laneInfo && (s.laneInfo.now || s.laneInfo.race)) look();
    }
  } catch (err) {
    console.error('could not start sharing:', err);
    end(sid, true);
  }
}

// An address the visitor offered. The handover decides when it is put to use.
async function addRemote(s, c) {
  const parsed = parseCandidate(c);
  if (!parsed) return s.pc.addIceCandidate(c).catch(() => {});
  s.theirs.push(parsed);
  await s.handover.remote(c, parsed);
  s.detours.remote(c, parsed);
}

// Which pair of addresses the session ended up using. Right after the connection comes up the
// browser has not always named the pair it chose, so it is asked a few times before giving up.
async function pathOf(pc, s) {
  let why = '';
  for (let turn = 0; turn < 6; turn++) {
    if (turn) await new Promise((done) => setTimeout(done, 120 * turn));
    try {
      const path = await pathNow(pc, s);
      if (path) return path;
      why = 'no pair chosen yet';
    } catch (e) {
      why = String((e && e.message) || e).slice(0, 80);
    }
    if (pc.connectionState !== 'connected') break;
  }
  console.warn('path not known:', why);
  return '';
}

async function pathNow(pc, s) {
  const stats = await pc.getStats();
  let pair = null;
  stats.forEach((r) => {
    if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId) || pair;
  });
  if (!pair) return '';
  // a local port of the door stands for the visitor's outside address
  const far = stats.get(pair.remoteCandidateId);
  const fanned = s && far ? s.fan.peers.get(Number(far.port)) : '';
  if (fanned) return `door ${s.fan.outside} to outside ${fanned}`;
  const behind = s && s.door && far && (far.address || far.ip) === s.door.local ? s.handover.farOf(far.port) : '';
  if (behind) return `door ${s.door.outside.ip}:${s.door.outside.port} to outside ${behind}`;
  const say = (c) => (c ? describeCandidate({ type: c.candidateType, address: c.address || c.ip, port: c.port, protocol: c.protocol }) : 'unknown');
  return say(stats.get(pair.localCandidateId)) + ' to ' + say(stats.get(pair.remoteCandidateId));
}

// What this attempt tried, for the desk's connection log.
function trace(s, path, rows, on = '') {
  // one line per address: the three parts of a session each offer the same ones
  const list = (items) => {
    const seen = new Map();
    for (const c of items) {
      if (!c || (c.protocol !== 'udp' && c.type !== 'relay')) continue;
      if (!seen.has(c.type + c.address)) seen.set(c.type + c.address, describeCandidate(c));
    }
    return [...seen.values()].slice(0, 12);
  };
  const tried = triedList(rows || []);
  const hold = s.handover.summary();
  let why = s.direct ? s.direct.why : s.live ? '' : diagnose({ mine: s.theirs, theirs: s.mine, relay: s.relay });
  // this desk wrote first, as its network needs, and still heard nothing: the visitor's side moved
  const wrote = tried.reduce((n, t) => n + t.sent, 0);
  const back = tried.reduce((n, t) => n + t.answered + t.heard, 0);
  if (why === 'unknown' && hold.order === 'desk' && wrote > 0 && back === 0) why = 'visitor-quiet';
  perch.send('host:trace', {
    sid: s.sid,
    live: s.live,
    lane: on === 'lane' ? { after: s.direct ? s.direct.after : 0 } : null,
    lifted: on === 'lifted' && s.lifted ? { after: s.lifted.after } : null,
    fan: s.fan.rounds ? { rounds: s.fan.rounds, ports: s.fan.ports, hits: s.fan.hits, after: s.fan.after } : null,
    path,
    why,
    mine: list(s.mine),
    theirs: list(s.theirs),
    detours: s.detours.count,
    order: hold.order,
    nat: s.nat,
    visitorNat: s.visitorNat,
    hold,
    tried: tried.map((t) => `${t.name}: wrote ${t.sent} times, ${t.answered} answered, heard from it ${t.heard} times`),
  });
}

async function onSignal({ sid, msg }) {
  const s = sessions.get(sid);
  if (!s || !msg) return;
  try {
    if (msg.k === 'answer' && !s.remoteSet) {
      let sdp = String(msg.sdp);
      if (s.blind) sdp = sdp.replace(/^a=candidate:.*\r?\n/gm, '');
      // with a door, the visitor's outside addresses go through it, also those inside the answer
      const inside = s.door ? takeFar(sdp, s.handover.far) : null;
      if (inside) sdp = inside.sdp;
      const start = Math.min(5000, Math.round(QUALITY[s.quality].bitrate / 1600));
      try {
        await s.pc.setRemoteDescription({ type: 'answer', sdp: startHigh(sdp, start) });
      } catch {
        await s.pc.setRemoteDescription({ type: 'answer', sdp }); // as it was sent
      }
      s.remoteSet = true;
      s.answeredAt = performance.now();
      for (const c of (inside ? inside.candidates : []).concat(s.pendingIce.splice(0))) await addRemote(s, c);
    } else if (msg.k === 'ice' && msg.c) {
      if (s.blind) return;
      if (s.remoteSet) await addRemote(s, msg.c);
      else s.pendingIce.push(msg.c);
    } else if (msg.k === 'lane-ask') {
      s.laneAsked = true; // the visitor's side gave up on a direct path first
      goLane(s);
    } else if (msg.k === 'net') {
      if (msg.hides === true && !s.visitorNat) s.visitorNat = 'strict'; // the visitor's app measured its network
    } else if (msg.k === 'fan-hit') {
      onFanHit(s, msg);
    } else if (msg.k === 'fan-miss' && !s.fan.hits) {
      clearTimeout(s.fan.timer);
      s.fan.busy = false; // none of the visitor's ports got in: another round, or the meeting servers
    }
  } catch (err) {
    if (s.lane || s.lifted) return;
    console.error('signal failed:', err);
    end(sid, true);
  }
}

function onControl(s, data) {
  if (typeof data !== 'string' || data.length > 400000) return;
  let ev;
  try {
    ev = JSON.parse(data);
  } catch {
    return;
  }
  if (!ev || typeof ev.t !== 'string') return;
  if (INPUT_TYPES.has(ev.t)) perch.send('host:input', { sid: s.sid, ev });
  else if (ev.t === 'display') switchDisplay(s, String(ev.id));
  else if (ev.t === 'quality') applyQuality(s, String(ev.q)).then(() => tell(s, { t: 'quality', q: s.quality }));
  else if (ev.t === 'bye') end(s.sid, true);
}

async function switchDisplay(s, displayId) {
  if (displayId === s.displayId || !s.displays.some((d) => d.id === displayId)) return;
  try {
    const next = await capture(s.sid, displayId, false);
    const [track] = next.getVideoTracks();
    if (s.lane) {
      s.sender.setTrack(track);
      const old = s.videoSender.track;
      s.laneTrack = track;
      await s.videoSender.replaceTrack(track); // the connection keeps to the same screen, for when it takes over
      if (old) old.stop();
    } else {
      const old = s.videoSender.track;
      await s.videoSender.replaceTrack(track);
      if (old) old.stop();
    }
    s.displayId = displayId;
    await applyQuality(s, s.quality);
    perch.send('host:state', { sid: s.sid, state: 'display', displayId });
    tell(s, { t: 'display', id: displayId });
  } catch (err) {
    console.error('could not switch screen:', err);
    tell(s, { t: 'display', id: s.displayId });
  }
}

// The visitor's file manager asks over the "fs" channel; the main process answers. A long
// folder listing goes back in several messages so none of them is too big for the channel.
async function onFiles(s, data) {
  if (typeof data !== 'string' || data.length > 200000) return;
  let req;
  try {
    req = JSON.parse(data);
  } catch {
    return;
  }
  if (!req || typeof req.op !== 'string' || !Number.isFinite(req.id)) return;
  let res;
  try {
    res = await perch.invoke('host:fs', { sid: s.sid, op: req.op, args: req.args });
  } catch {
    res = { ok: false, reason: 'failed' };
  }
  if (s.fs.readyState !== 'open') return;
  const entries = res && Array.isArray(res.entries) ? res.entries : null;
  if (!entries) return s.fs.send(JSON.stringify({ ...res, id: req.id, last: 1 }));
  let batch = [];
  let bytes = 0;
  let first = true;
  const flush = (last) => {
    s.fs.send(JSON.stringify({ ...(first ? res : {}), id: req.id, entries: batch, last: last ? 1 : 0 }));
    first = false;
    batch = [];
    bytes = 0;
  };
  for (const entry of entries) {
    batch.push(entry);
    bytes += 64 + (String(entry.n || '').length + String(entry.p || '').length) * 3;
    if (bytes > 40000) flush(false);
  }
  flush(true);
}

// A visitor fetches a file over its own data channel: it names the file, gets the size back,
// then the bytes, then "eof".
function sendFile(s, channel) {
  const id = channel.label.slice(4);
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = 1024 * 1024;
  let started = false;
  let opened = false;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (opened) perch.send('host:read-close', { sid: s.sid, id });
  };
  channel.onmessage = async (e) => {
    if (started || typeof e.data !== 'string') return;
    started = true;
    let header = null;
    try {
      header = JSON.parse(e.data);
    } catch {}
    const result = header ? await perch.invoke('host:read-open', { sid: s.sid, id, path: header.path }) : { ok: false, reason: 'failed' };
    if (channel.readyState !== 'open') return;
    if (!result.ok) return channel.send(JSON.stringify({ ok: false, reason: result.reason }));
    opened = true;
    if (stopped) return perch.send('host:read-close', { sid: s.sid, id });
    channel.send(JSON.stringify({ ok: true, size: result.size }));
    for (;;) {
      if (stopped || channel.readyState !== 'open') break;
      const piece = await perch.invoke('host:read', { sid: s.sid, id });
      if (!piece || !piece.byteLength) break;
      for (let at = 0; at < piece.byteLength && channel.readyState === 'open'; at += FILE_CHUNK) {
        channel.send(piece.subarray(at, at + FILE_CHUNK));
        if (channel.bufferedAmount > (channel.highWater || 4 * 1024 * 1024)) {
          await new Promise((r) => channel.addEventListener('bufferedamountlow', r, { once: true }));
        }
      }
    }
    if (channel.readyState === 'open') channel.send('eof');
    stop();
  };
  channel.onclose = stop;
}

// A visitor sends a file over its own data channel: a JSON header, the bytes, then "eof".
function receiveFile(s, channel) {
  const id = channel.label.slice(5);
  channel.binaryType = 'arraybuffer';
  let opened = false;
  let closed = false;
  let chain = Promise.resolve();
  const reply = (message) => {
    if (channel.readyState === 'open') channel.send(JSON.stringify(message));
  };
  const finish = async (ok) => {
    if (closed) return;
    closed = true;
    const result = opened ? await perch.invoke('host:file-close', { sid: s.sid, id, ok }) : { ok: false };
    reply({ done: true, ok: !!result.ok, path: result.path });
  };
  channel.onmessage = (e) => {
    chain = chain.then(async () => {
      if (closed) return;
      if (typeof e.data !== 'string') {
        if (opened) perch.send('host:file-chunk', { sid: s.sid, id, data: new Uint8Array(e.data) });
        return;
      }
      if (e.data === 'eof') return finish(true);
      if (opened) return;
      let header;
      try {
        header = JSON.parse(e.data);
      } catch {
        return finish(false);
      }
      const result = await perch.invoke('host:file-open', {
        sid: s.sid, id, name: header.name, size: header.size, dir: header.dir, rel: header.rel, clip: header.clip,
      });
      if (!result.ok) {
        closed = true;
        return reply({ done: true, ok: false, reason: result.reason });
      }
      opened = true;
      reply({ ready: true });
    });
  };
  channel.onclose = () => {
    chain = chain.then(() => finish(false));
  };
}

function stopStream(stream) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
}

function end(sid, notify) {
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  clearTimeout(s.lostTimer);
  clearInterval(s.laneTimer);
  clearTimeout(s.fan.timer);
  s.detours.stop();
  s.handover.stop();
  // an attempt that found no path says what it tried, read off the connection before it closes
  clearInterval(s.pairTimer);
  if (s.laneNote) s.laneNote();
  const told = s.live
    ? Promise.resolve()
    : Promise.race([notePairs(s), new Promise((r) => setTimeout(r, 400))]).then(() => trace(s, '', [...s.pairs.values()], s.lane ? 'lane' : ''));
  try {
    tell(s, { t: 'bye' });
  } catch {}
  if (s.sender) s.sender.stop();
  if (s.lane) s.lane.close(); // its last message carries the goodbye
  clearInterval(s.laneIdle);
  if (s.laneOld) s.laneOld.close();
  if (s.laneLink) laneDone();
  s.laneLink = null;
  if (s.laneTrack) s.laneTrack.stop();
  if (s.videoSender && s.videoSender.track) s.videoSender.track.stop();
  stopStream(s.stream);
  const pause = new Promise((r) => setTimeout(r, 150)); // let the goodbye leave first
  Promise.all([told, pause]).then(() => s.pc.close(), () => s.pc.close());
  if (notify) perch.send('host:state', { sid, state: 'ended' });
}

perch.on('host:start', start);
perch.on('host:signal', onSignal);
perch.on('host:end', ({ sid }) => end(sid, false));
perch.on('host:clip', ({ sid, text }) => {
  const s = sessions.get(sid);
  if (s && s.perms.clipboard) tell(s, { t: 'clip', s: text });
});
perch.on('host:cursor', ({ sid, ...where }) => {
  const s = sessions.get(sid);
  if (s) tell(s, { t: 'cur', ...where });
});
perch.on('host:clipfiles', ({ sid, items, count }) => {
  const s = sessions.get(sid);
  if (s && s.perms.manage) tell(s, { t: 'clipfiles', items, count });
});
perch.on('host:perms', ({ sid, perms }) => {
  const s = sessions.get(sid);
  if (!s) return;
  s.perms = perms;
  tell(s, { t: 'perms', perms: shown(s) });
});
