'use strict';
// Which devices answer on this PC's own network right now. A visitor behind a second router on
// this network arrives from that router's address, so these are the addresses worth writing to
// first (see detourCandidates in shared/paths.js). Nothing here leaves the local network.

const { execFile } = require('child_process');
const dgram = require('dgram');
const os = require('os');

const VIRTUAL = /^(vEthernet|VMware|VirtualBox|docker|br-|veth|virbr|utun|tailscale|zt|lo\d*$)/i;
const FRESH_MS = 2 * 60 * 1000;

const toInt = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const toIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

// This PC's own IPv4 networks, leaving out virtual switches.
function localNets(interfaces = os.networkInterfaces()) {
  const nets = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4' || a.address.startsWith('169.254.')) continue;
      nets.push({ address: a.address, mask: toInt(a.netmask) >>> 0, base: (toInt(a.address) & toInt(a.netmask)) >>> 0 });
    }
  }
  return nets;
}

function ownAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const list of Object.values(interfaces)) for (const a of list || []) if (a.family === 'IPv4') out.push(a.address);
  return out;
}

const inNet = (ip, net) => ((toInt(ip) & net.mask) >>> 0) === net.base;

// The output of "arp -a" on Windows, macOS or Linux -> addresses on our networks that answered.
function parseArp(text, nets, own = []) {
  const found = new Set();
  const row = /(\d{1,3}(?:\.\d{1,3}){3})\)?\s+(?:at\s+)?([0-9a-f]{1,2}(?:[-:][0-9a-f]{1,2}){5})/gi;
  for (const m of String(text).matchAll(row)) {
    const ip = m[1];
    const mac = m[2].toLowerCase().split(/[-:]/).map((p) => p.padStart(2, '0')).join(':');
    if (mac === 'ff:ff:ff:ff:ff:ff' || mac === '00:00:00:00:00:00' || mac.startsWith('01:00:5e')) continue;
    if (own.includes(ip)) continue;
    const net = nets.find((n) => inNet(ip, n));
    if (!net) continue;
    const host = (toInt(ip) & ~net.mask) >>> 0;
    if (host === 0 || host === (~net.mask >>> 0)) continue; // the network itself and its broadcast address
    found.add(ip);
  }
  return [...found];
}

// One empty packet to every address near ours makes Windows ask "who has this address?", and
// the devices that exist answer. At most 254 addresses per network, however large it is.
function sweep(nets) {
  return Promise.all(
    nets.map(
      (net) =>
        new Promise((resolve) => {
          const sock = dgram.createSocket('udp4');
          const done = () => {
            try {
              sock.close();
            } catch {}
            resolve();
          };
          sock.on('error', done);
          sock.bind(0, net.address, () => {
            const mine = toInt(net.address) >>> 0;
            const slice = ((mine & 0xffffff00) >>> 0);
            for (let host = 1; host < 255; host++) {
              const target = (slice + host) >>> 0;
              if (target === mine || ((target & net.mask) >>> 0) !== net.base) continue;
              sock.send(Buffer.alloc(1), 9, toIp(target), () => {});
            }
            setTimeout(done, 400);
          });
        })
    )
  );
}

const readArp = () =>
  new Promise((resolve) => {
    execFile('arp', ['-a'], { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });

let cached = null; // { at, near }
let running = null;

async function refresh() {
  const nets = localNets();
  if (!nets.length) return [];
  await sweep(nets);
  await new Promise((r) => setTimeout(r, 1200)); // answers take a moment
  return parseArp(await readArp(), nets, ownAddresses());
}

// Devices near this PC, from at most two minutes ago.
function near() {
  if (cached && Date.now() - cached.at < FRESH_MS) return Promise.resolve(cached.near);
  if (!running) {
    running = refresh()
      .catch(() => [])
      .then((list) => {
        cached = { at: Date.now(), near: list };
        running = null;
        return list;
      });
  }
  return running;
}

// For one address a visitor offered: the nearby devices worth trying instead, or none when the
// address is this PC's own or already answers by itself.
async function detoursFor(address) {
  const override = process.env.PERCH_TEST === '1' ? process.env.PERCH_TEST_NEIGHBOURS : '';
  if (override) return override.split(',').map((s) => s.trim()).filter(Boolean);
  if (ownAddresses().includes(address) || /^127\./.test(address)) return [];
  const list = await near();
  return list.includes(address) ? [] : list;
}

module.exports = { detoursFor, near, parseArp, localNets, ownAddresses };
