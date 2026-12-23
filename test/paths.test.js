'use strict';
// Tests for the path logic: reading candidates, the extra addresses tried when a visitor is
// behind a second router, the reason given when no path is found, and the list of devices
// near this PC. Nothing here touches the network.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseCandidate, detourCandidates, revealCandidates, diagnose, changesPorts, usesRelay, describeCandidate, Detours, ROUTE_TEXT, ROUTE_LOG,
} = require('../src/shared/paths');
const { parseArp, localNets } = require('../src/main/neighbours');

const cand = (text) => ({ candidate: text, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'AbCd' });
const host = (ip, port, proto = 'udp') => cand(`candidate:1234 1 ${proto} 2122260223 ${ip} ${port} typ host generation 0 ufrag AbCd network-id 1`);
const srflx = (ip, port, base, basePort) => cand(`candidate:5678 1 udp 1686052607 ${ip} ${port} typ srflx raddr ${base} rport ${basePort} generation 0 ufrag AbCd`);
const parsed = (...list) => list.map(parseCandidate);

test('a candidate line is read into its parts', () => {
  assert.deepEqual(parseCandidate(srflx('203.0.113.7', 54321, '192.168.1.5', 50000)), {
    protocol: 'udp', address: '203.0.113.7', port: 54321, type: 'srflx', relatedAddress: '192.168.1.5', relatedPort: 50000,
  });
  assert.equal(parseCandidate(host('192.168.1.5', 50000, 'TCP')).protocol, 'tcp');
  assert.equal(parseCandidate('a=candidate:1 1 udp 1 10.0.0.2 9 typ host').address, '10.0.0.2');
  assert.equal(parseCandidate({ candidate: '' }), null);
  assert.equal(parseCandidate(cand('candidate:1 1 udp 1 10.0.0.2 notaport typ host')), null);
  assert.equal(parseCandidate(null), null);
});

test('a visitor behind a second router is tried at each device near this PC, at its own port', () => {
  const visitor = host('192.168.88.23', 40112);
  const extra = detourCandidates(visitor, ['192.168.1.1', '192.168.1.10']);
  assert.equal(extra.length, 2);
  const [first, second] = extra.map(parseCandidate);
  assert.deepEqual([first.address, first.port, first.type, first.protocol], ['192.168.1.1', 40112, 'host', 'udp']);
  assert.equal(second.address, '192.168.1.10');
  assert.equal(extra[0].usernameFragment, 'AbCd', 'the rest of the candidate is kept');
  assert.match(extra[0].candidate, /ufrag AbCd/);
  // tried after the visitor's own addresses, and told apart from them
  const priority = (c) => Number(c.candidate.split(' ')[3]);
  assert.ok(priority(extra[0]) < priority(visitor) && priority(extra[1]) < priority(extra[0]));
  assert.notEqual(extra[0].candidate.split(' ')[0], visitor.candidate.split(' ')[0]);
  assert.notEqual(extra[0].candidate.split(' ')[0], extra[1].candidate.split(' ')[0]);
});

test('no detour when the visitor answers by itself, or for addresses a router does not carry', () => {
  assert.deepEqual(detourCandidates(host('192.168.1.10', 40112), ['192.168.1.1', '192.168.1.10']), []);
  assert.deepEqual(detourCandidates(host('192.168.88.23', 40112, 'tcp'), ['192.168.1.1']), []);
  assert.deepEqual(detourCandidates(srflx('203.0.113.7', 54321, '192.168.88.23', 40112), ['192.168.1.1']), []);
  assert.deepEqual(detourCandidates(host('fe80::1', 40112), ['192.168.1.1']), []);
  assert.deepEqual(detourCandidates(host('192.168.88.23', 40112), []), []);
  assert.deepEqual(detourCandidates(host('192.168.88.23', 40112), null), []);
  assert.equal(detourCandidates(host('192.168.88.23', 40112), Array.from({ length: 60 }, (_, i) => '10.0.0.' + (i + 1))).length, 16);
});

test('a visitor whose address is hidden behind a name is also tried at each device nearby', () => {
  const hidden = host('3f1a2b4c-9d8e-4f70-a1b2-c3d4e5f60718.local', 40112);
  assert.deepEqual(detourCandidates(hidden, ['192.168.1.23']).map((c) => parseCandidate(c).address), ['192.168.1.23']);
});

test('a hidden address is offered again as the real one', () => {
  const hidden = host('3f1a2b4c-9d8e-4f70-a1b2-c3d4e5f60718.local', 40112);
  const real = revealCandidates(hidden, ['192.168.1.23', '10.20.30.40']);
  assert.deepEqual(real.map((c) => [parseCandidate(c).address, parseCandidate(c).port]), [['192.168.1.23', 40112], ['10.20.30.40', 40112]]);
  assert.deepEqual(revealCandidates(host('192.168.1.23', 40112), ['192.168.1.23']), [], 'an address in the open needs nothing');
  assert.deepEqual(revealCandidates(hidden, []), []);
  assert.deepEqual(revealCandidates(hidden, undefined), []);
});

// A Detours with a lookup that answers "the router at .10" and a list of what it handed out.
function detours(grace = 15) {
  const added = [];
  const asked = [];
  const d = new Detours({
    lookup: async (address) => {
      asked.push(address);
      return ['192.168.1.10'];
    },
    add: (c) => added.push(parseCandidate(c)),
    grace,
  });
  const offer = (c) => d.remote(c, parseCandidate(c));
  return { d, added, asked, offer };
}
const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('nearby addresses are tried as soon as both sides show the same outside address', async () => {
  const { d, added, asked, offer } = detours(10000);
  d.local(parseCandidate(srflx('203.0.113.2', 50000, '192.168.1.11', 50000)));
  offer(host('192.168.88.23', 40112));
  await settle();
  assert.deepEqual(asked, [], 'not before the visitor is known to share this connection');
  offer(srflx('203.0.113.2', 40112, '192.168.88.23', 40112));
  await settle();
  assert.deepEqual(asked, ['192.168.88.23']);
  assert.deepEqual(added.map((c) => c.address + ':' + c.port), ['192.168.1.10:40112']);
  offer(host('192.168.88.23', 40999));
  await settle();
  assert.deepEqual(added.map((c) => c.port), [40112, 40999], 'an address that arrives later is tried at once');
  assert.equal(d.count, 2);
  d.stop();
});

test('a visitor on another internet connection never causes a packet to a nearby device', async () => {
  const { d, added, asked, offer } = detours(15);
  d.local(parseCandidate(srflx('203.0.113.2', 50000, '192.168.1.11', 50000)));
  offer(host('10.44.1.9', 40112));
  offer(srflx('198.51.100.4', 20001, '10.44.1.9', 40112));
  await settle(60);
  assert.deepEqual(asked, []);
  assert.deepEqual(added, []);
  d.stop();
});

test('a side with no way out is tried nearby after a moment', async () => {
  const { d, added, offer } = detours(15);
  d.local(parseCandidate(srflx('203.0.113.2', 50000, '192.168.1.11', 50000)));
  offer(host('192.168.88.23', 40112));
  await settle(2);
  assert.deepEqual(added, [], 'the visitor may still show its outside address');
  await settle(60);
  assert.deepEqual(added.map((c) => c.address), ['192.168.1.10']);
  d.stop();
});

test('nothing more is handed out once the search is stopped', async () => {
  const { d, added, offer } = detours(15);
  offer(host('192.168.88.23', 40112));
  d.stop();
  await settle(60);
  offer(host('192.168.88.23', 40113));
  await settle();
  assert.deepEqual(added, []);
});

test('the reason for a missing path is named', () => {
  const desk = parsed(host('192.168.1.11', 50000), srflx('203.0.113.2', 50000, '192.168.1.11', 50000));
  const sameLine = parsed(host('192.168.88.23', 40112), srflx('203.0.113.2', 40112, '192.168.88.23', 40112));
  assert.equal(diagnose({ mine: sameLine, theirs: desk }), 'same-line');

  const mobile = parsed(host('10.44.1.9', 40112), srflx('198.51.100.4', 20001, '10.44.1.9', 40112), srflx('198.51.100.4', 20977, '10.44.1.9', 40112));
  assert.equal(diagnose({ mine: mobile, theirs: desk }), 'visitor-strict');
  assert.equal(diagnose({ mine: desk, theirs: mobile }), 'desk-strict');

  const steady = parsed(host('10.44.1.9', 40112), srflx('198.51.100.4', 20001, '10.44.1.9', 40112));
  assert.equal(diagnose({ mine: steady, theirs: desk }), 'unknown');
  assert.equal(diagnose({ mine: parsed(host('10.44.1.9', 40112)), theirs: desk }), 'visitor-blocked');
  assert.equal(diagnose({ mine: steady, theirs: parsed(host('192.168.1.11', 50000)) }), 'desk-blocked');
  assert.equal(diagnose({ mine: steady, theirs: [] }), 'unknown', 'nothing heard from the desk says nothing about its network');
  assert.equal(diagnose({ mine: sameLine, theirs: desk, relay: true }), 'relay');
  assert.equal(diagnose({ mine: [null, ...sameLine], theirs: [...desk, null] }), 'same-line', 'unreadable candidates are skipped');
  for (const why of ['same-line', 'visitor-strict', 'desk-strict', 'visitor-blocked', 'desk-blocked', 'relay', 'unknown']) {
    assert.ok(ROUTE_LOG[why], why + ' has words for the log');
  }
  // the visitor hears one of three things: a session with no direct path goes through the meeting servers
  for (const why of ['old-desk', 'lane', 'unknown']) assert.ok(ROUTE_TEXT[why], why + ' has words for the visitor');
  assert.ok(!Object.values(ROUTE_TEXT).some((text) => /relay/i.test(text)), 'nobody is told to set up a relay');
});

test('one socket seen outside under two addresses means the network changes ports', () => {
  assert.equal(changesPorts(parsed(srflx('198.51.100.4', 20001, '0.0.0.0', 0), srflx('198.51.100.4', 20002, '0.0.0.0', 0))), true);
  assert.equal(changesPorts(parsed(srflx('198.51.100.4', 20001, '10.0.0.2', 5), srflx('198.51.100.9', 30001, '172.20.0.2', 6))), false);
  assert.equal(changesPorts([]), false);
});

test('a relay is recognised in the list of servers', () => {
  assert.equal(usesRelay([{ urls: ['stun:stun.example.org:3478'] }]), false);
  assert.equal(usesRelay([{ urls: 'stun:a' }, { urls: ['turn:relay.example.org:3478', 'turns:relay.example.org:443'] }]), true);
  assert.equal(usesRelay([{ urls: 'TURNS:relay.example.org:443?transport=tcp' }]), true);
  assert.equal(usesRelay(undefined), false);
});

test('a candidate is put into plain words for the log', () => {
  assert.equal(describeCandidate(parseCandidate(host('192.168.1.11', 50000))), 'own 192.168.1.11:50000');
  assert.equal(describeCandidate(parseCandidate(srflx('203.0.113.2', 50000, '192.168.1.11', 50000))), 'outside 203.0.113.2:50000');
  assert.equal(describeCandidate({ type: 'prflx', address: '192.168.1.10', port: 40112, protocol: 'udp' }), 'seen 192.168.1.10:40112');
  assert.equal(describeCandidate({ type: 'relay', address: '203.0.113.9', port: 443, protocol: 'tcp' }), 'relay 203.0.113.9:443 tcp');
  assert.equal(describeCandidate(null), '');
});

const nets = localNets({
  Ethernet: [{ address: '192.168.1.11', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  'vEthernet (Default Switch)': [{ address: '172.29.16.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
  'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  Unplugged: [{ address: '169.254.7.7', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
});

test('only real networks of this PC count as "near"', () => {
  assert.equal(nets.length, 1);
  assert.equal(nets[0].address, '192.168.1.11');
});

test('the devices that answered are read from "arp -a" on Windows', () => {
  const windows = `
Interface: 192.168.1.11 --- 0x9
  Internet Address      Physical Address      Type
  192.168.1.1           78-91-e9-00-11-22     dynamic
  192.168.1.10          d4-ca-6d-33-44-55     dynamic
  192.168.1.11          aa-bb-cc-dd-ee-ff     dynamic
  192.168.1.77          00-00-00-00-00-00     invalid
  192.168.1.255         ff-ff-ff-ff-ff-ff     static
  224.0.0.22            01-00-5e-00-00-16     static

Interface: 172.29.16.1 --- 0x2f
  Internet Address      Physical Address      Type
  172.29.21.7           00-15-5d-01-02-03     dynamic
`;
  assert.deepEqual(parseArp(windows, nets, ['192.168.1.11']), ['192.168.1.1', '192.168.1.10']);
});

test('and from "arp -a" on macOS and Linux', () => {
  const unix = `? (192.168.1.1) at 78:91:e9:0:11:22 on en0 ifscope [ethernet]
? (192.168.1.10) at d4:ca:6d:33:44:55 on en0 ifscope [ethernet]
? (192.168.1.42) at (incomplete) on en0 ifscope [ethernet]
? (192.168.1.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]
? (10.9.9.9) at 0:1:2:3:4:5 on en5 ifscope [ethernet]
`;
  assert.deepEqual(parseArp(unix, nets), ['192.168.1.1', '192.168.1.10']);
  assert.deepEqual(parseArp('', nets), []);
});

// ---- who writes first ---------------------------------------------------------------------

const { Handover, chooseOrder, withoutOutside, isPublicV4 } = require('../src/shared/paths');

test('the side whose network moves its port writes first', () => {
  assert.equal(chooseOrder('moves', ''), 'desk');
  assert.equal(chooseOrder('moves', 'moves'), 'desk');
  assert.equal(chooseOrder('keeps', ''), 'visitor', 'a desk that keeps its port lets the visitor go first, in case the visitor is the moving kind');
  assert.equal(chooseOrder('open', 'keeps'), 'visitor');
  assert.equal(chooseOrder('', 'moves'), 'visitor');
  assert.equal(chooseOrder('', 'keeps'), 'desk');
  assert.equal(chooseOrder('', ''), 'desk', 'without a measurement the desk goes first');
});

test('public and private addresses are told apart', () => {
  for (const ip of ['198.51.100.4', '8.8.8.8', '172.32.0.1', '100.128.0.1']) assert.equal(isPublicV4(ip), true, ip);
  for (const ip of ['10.1.2.3', '192.168.15.28', '172.19.144.1', '100.72.0.9', '169.254.1.1', '127.0.0.1', 'fe80::1']) assert.equal(isPublicV4(ip), false, ip);
});

test('an offer can leave without the outside addresses', () => {
  const sdp = ['v=0', 'a=candidate:1 1 udp 2122260223 192.168.1.11 50060 typ host generation 0', 'a=candidate:2 1 udp 1686052607 203.0.113.7 50060 typ srflx raddr 192.168.1.11 rport 50060 generation 0', 'a=ice-ufrag:abcd', ''].join('\r\n');
  const out = withoutOutside(sdp);
  assert.ok(out.includes('typ host') && out.includes('a=ice-ufrag:abcd'));
  assert.ok(!out.includes('typ srflx'));
});

// A handover with lists of what it passed on and put to use, and a set of pairs "written".
function handover(order, more = {}) {
  const sent = [];
  const added = [];
  const done = new Set();
  const h = new Handover({
    order,
    send: (c) => sent.push(parseCandidate(c)),
    add: (c) => added.push(parseCandidate(c)),
    written: async () => done,
    every: 5, margin: 10, cap: 120, lead: 40, late: 70,
    ...more,
  });
  return { h, sent, added, done, own: (c) => h.local(c, parseCandidate(c)), theirs: (c) => h.remote(c, parseCandidate(c)) };
}

test('desk first: its outside address is kept back until the desk has written to the visitor', async () => {
  const { h, sent, added, done, own, theirs } = handover('desk');
  own(host('192.168.1.11', 50060));
  own(srflx('203.0.113.2', 50060, '192.168.1.11', 50060));
  assert.deepEqual(sent.map((c) => c.type), ['host'], 'the address inside the network goes at once');
  theirs(host('192.168.15.28', 51805));
  theirs(srflx('198.51.100.4', 51805, '192.168.15.28', 51805));
  assert.equal(added.length, 2, 'the visitor\'s addresses are put to use at once');
  await settle(40);
  assert.deepEqual(sent.map((c) => c.type), ['host'], 'nothing more while the desk has not written');
  done.add('50060>198.51.100.4:51805');
  await settle(50);
  assert.deepEqual(sent.map((c) => c.type + ' ' + c.address), ['host 192.168.1.11', 'srflx 203.0.113.2']);
  const s = h.summary();
  assert.equal(s.by, 'written');
  assert.equal(s.held, 1);
  h.stop();
});

test('desk first: every outside address of the visitor must have been written to, from the right port', async () => {
  const { h, sent, done, own, theirs } = handover('desk');
  own(srflx('203.0.113.2', 50060, '192.168.1.11', 50060));
  theirs(srflx('198.51.100.4', 51805, '192.168.15.28', 51805));
  theirs(srflx('198.51.100.4', 40001, '192.168.15.28', 51805));
  done.add('50060>198.51.100.4:51805');
  done.add('50061>198.51.100.4:40001'); // another port of this PC: does not count
  await settle(40);
  assert.equal(sent.length, 0);
  done.add('50060>198.51.100.4:40001');
  await settle(40);
  assert.equal(sent.length, 1);
  h.stop();
});

test('desk first: an outside address learned late still waits its turn, and is let go in the end', async () => {
  const { h, sent, own, theirs } = handover('desk');
  theirs(srflx('198.51.100.4', 51805, '192.168.15.28', 51805));
  await settle(20);
  own(srflx('203.0.113.2', 50060, '192.168.1.11', 50060));
  await settle(40);
  assert.equal(sent.length, 0, 'never written: still kept back');
  await settle(140);
  assert.equal(sent.length, 1, 'let go after the time limit, so an odd network is no worse off than before');
  assert.equal(h.summary().by, 'time');
  h.stop();
});

test('visitor first: the visitor\'s outside address is put to use a moment after the desk named its own', async () => {
  const { h, sent, added, own, theirs } = handover('visitor');
  own(srflx('203.0.113.2', 50060, '192.168.1.11', 50060));
  assert.equal(sent.length, 1, 'the desk names its outside address at once');
  theirs(host('192.168.15.28', 51805));
  theirs(srflx('198.51.100.4', 51805, '192.168.15.28', 51805));
  assert.deepEqual(added.map((c) => c.type), ['host']);
  await settle(15);
  assert.equal(added.length, 1);
  await settle(60);
  assert.deepEqual(added.map((c) => c.type), ['host', 'srflx']);
  theirs(srflx('198.51.100.4', 40001, '192.168.15.28', 51805));
  assert.equal(added.length, 3, 'later ones need no wait');
  h.stop();
});

test('visitor first: a desk with no outside address of its own does not wait for long', async () => {
  const { h, added, theirs } = handover('visitor');
  theirs(srflx('198.51.100.4', 51805, '192.168.15.28', 51805));
  await settle(30);
  assert.equal(added.length, 0);
  await settle(80);
  assert.equal(added.length, 1);
  h.stop();
});

test('a stopped handover passes nothing on', async () => {
  const { h, sent, added, done, own, theirs } = handover('desk');
  own(srflx('203.0.113.2', 50060, '192.168.1.11', 50060));
  theirs(srflx('198.51.100.4', 51805, '192.168.15.28', 51805));
  done.add('50060>198.51.100.4:51805');
  h.stop();
  await settle(60);
  assert.equal(sent.length, 0);
  assert.equal(added.length, 1);
});

// ---- the desk's own door ----

const { Doorway, indoors, doorCandidate, takeFar } = require('../src/shared/paths');

test('the visitor\'s outside address is shown to the connection as a local port of the door', () => {
  const c = indoors(srflx('198.51.100.4', 34631, '100.64.26.17', 34631), '192.168.1.11', 49596);
  assert.equal(c.candidate, 'candidate:5678 1 udp 1686052607 192.168.1.11 49596 typ host generation 0 ufrag AbCd');
  assert.equal(c.sdpMid, '0');
  assert.deepEqual(parseCandidate(c), { protocol: 'udp', address: '192.168.1.11', port: 49596, type: 'host', relatedAddress: '', relatedPort: 0 });
});

test('the door is named to the visitor as an outside address of this desk', () => {
  const c = doorCandidate(host('192.168.1.11', 63889), { ip: '203.0.113.2', port: 58820 });
  const p = parseCandidate(c);
  assert.equal(p.type, 'srflx');
  assert.equal(p.address + ':' + p.port, '203.0.113.2:58820');
  assert.match(c.candidate, / generation 0 ufrag AbCd network-id 1$/);
  assert.equal(c.usernameFragment, 'AbCd');
  const priority = Number(c.candidate.split(' ')[3]);
  assert.ok(priority < 2122260223 && priority > 1600000000, 'ranked as an outside address, below this desk\'s own ones');
});

test('outside addresses inside an answer are taken out, the rest stays as it was', () => {
  const sdp = [
    'v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 0.0.0.0',
    'a=candidate:1 1 udp 2122260223 100.64.26.17 34631 typ host generation 0',
    'a=candidate:2 1 udp 1686052607 198.51.100.4 34631 typ srflx raddr 100.64.26.17 rport 34631 generation 0',
    'a=ice-ufrag:AbCd', 'a=mid:0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=candidate:3 1 udp 1686052607 198.51.100.4 40001 typ srflx raddr 100.64.26.17 rport 40001 generation 0', 'a=mid:2', '',
  ].join('\r\n');
  const out = takeFar(sdp);
  assert.equal(out.candidates.length, 2);
  assert.deepEqual(out.candidates.map((c) => [c.sdpMLineIndex, c.sdpMid, parseCandidate(c).port]), [[0, '0', 34631], [1, '2', 40001]]);
  assert.ok(!/typ srflx/.test(out.sdp));
  assert.ok(/100\.64\.26\.17 34631 typ host/.test(out.sdp));
  assert.ok(out.sdp.endsWith('a=mid:2\r\n'));
  assert.deepEqual(takeFar('v=0\r\n'), { sdp: 'v=0\r\n', candidates: [] });
});

function doorway(options = {}) {
  const sent = [];
  const added = [];
  const opened = [];
  let nextPort = 49000;
  const d = new Doorway({
    send: (c) => sent.push(parseCandidate(c)),
    add: (c) => added.push(parseCandidate(c)),
    peer: async (ip, port, inner) => {
      opened.push({ ip, port, inner });
      await settle(options.peerTakes || 2);
      return options.refuse ? { ok: false } : { ok: true, port: (nextPort += 1) };
    },
    local: '192.168.1.11',
    outside: { ip: '203.0.113.2', port: 58820 },
    settle: 30, patience: 80, late: 120,
    ...options.with,
  });
  return { d, sent, added, opened, own: (c) => d.local(c, parseCandidate(c)), theirs: (c) => d.remote(c, parseCandidate(c)) };
}

test('door: the desk never names its own outside address, and its connection never writes to the visitor\'s', async () => {
  const { d, sent, added, opened, own, theirs } = doorway();
  own(host('172.29.144.1', 63890));
  own(host('192.168.1.11', 63889));
  own(srflx('203.0.113.2', 63889, '192.168.1.11', 63889));
  assert.deepEqual(sent.map((c) => c.type), ['host', 'host'], 'only this desk\'s own addresses went out');
  await theirs(host('100.64.26.17', 34631));
  await theirs(srflx('198.51.100.4', 34631, '100.64.26.17', 34631));
  assert.deepEqual(opened, [{ ip: '198.51.100.4', port: 34631, inner: { address: '192.168.1.11', port: 63889 } }], 'the door was opened for it, towards the port the connection listens on');
  assert.deepEqual(added.map((c) => c.address + ':' + c.port), ['100.64.26.17:34631', '192.168.1.11:49001']);
  assert.ok(!added.some((c) => c.address === '198.51.100.4'));
  assert.equal(sent.length, 2, 'the door is not named yet');
  await settle(50);
  assert.equal(sent.length, 3);
  assert.deepEqual([sent[2].type, sent[2].address, sent[2].port], ['srflx', '203.0.113.2', 58820]);
  assert.equal(d.farOf(49001), '198.51.100.4:34631');
  assert.equal(d.farOf(50000), '');
  assert.deepEqual(d.summary(), { order: 'door', held: 1, after: d.summary().after, by: 'door', waiting: 0 });
  d.stop();
});

test('door: it is named only when it is open for every outside address that came in a row', async () => {
  const { d, sent, opened, own, theirs } = doorway({ peerTakes: 20 });
  own(host('192.168.1.11', 63889));
  theirs(srflx('198.51.100.4', 34631, '100.64.26.17', 34631));
  await settle(10);
  theirs(srflx('198.51.100.4', 34631, '100.64.26.17', 34631)); // the same one again: not opened twice
  theirs(srflx('36.80.5.6', 40001, '192.168.43.7', 40001));
  await settle(25);
  assert.equal(sent.length, 1, 'still opening for the second address');
  await settle(60);
  assert.equal(opened.length, 2);
  assert.equal(sent.length, 2);
  await settle(150);
  assert.equal(sent.length, 2, 'named once');
  d.stop();
});

test('door: a visitor that names no outside address is told about the door all the same', async () => {
  const { d, sent, own, theirs } = doorway();
  own(host('192.168.1.11', 63889));
  await theirs(host('192.168.1.10', 48473));
  await settle(60);
  assert.equal(sent.length, 1);
  await settle(100);
  assert.deepEqual(sent.map((c) => c.type), ['host', 'srflx']);
  d.stop();
});

test('door: an address it cannot take is tried as it is, and a stopped one passes nothing on', async () => {
  const a = doorway({ refuse: true });
  a.own(host('192.168.1.11', 63889));
  await a.theirs(srflx('198.51.100.4', 34631, '100.64.26.17', 34631));
  assert.deepEqual(a.added.map((c) => c.address), ['198.51.100.4']);
  a.d.stop();

  const b = doorway();
  b.own(host('192.168.1.11', 63889));
  const waiting = b.theirs(srflx('198.51.100.4', 34631, '100.64.26.17', 34631));
  b.d.stop();
  await waiting;
  await settle(80);
  assert.equal(b.added.length, 0);
  assert.equal(b.sent.length, 1);
});

test('door, self-test mode: it is the only address the visitor is given', async () => {
  const { d, sent, added, own, theirs } = doorway({ with: { alone: true, far: (c) => !!c && c.protocol === 'udp' } });
  own(host('192.168.1.11', 63889));
  assert.equal(sent.length, 0);
  await theirs(host('192.168.1.11', 51438));
  assert.deepEqual(added.map((c) => c.address + ':' + c.port), ['192.168.1.11:49001']);
  await settle(50);
  assert.deepEqual(sent.map((c) => c.type + ' ' + c.port), ['srflx 58820']);
  d.stop();
});
