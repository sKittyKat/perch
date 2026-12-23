'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Relay, relayServers, validKey } = require('../src/main/relay');

const ANSWER = {
  iceServers: [
    { urls: ['stun:stun.example.org:3478', 'stun:stun.example.org:53'] },
    {
      urls: [
        'turn:turn.example.org:3478?transport=udp',
        'turn:turn.example.org:53?transport=udp',
        'turn:turn.example.org:3478?transport=tcp',
        'turns:turn.example.org:5349?transport=tcp',
        'turn:turn.example.org:443?transport=udp',
        'turn:turn.example.org:80?transport=tcp',
        'turns:turn.example.org:443?transport=tcp',
      ],
      username: 'user-1',
      credential: 'pass-1',
    },
  ],
};
const KEY = { keyId: 'abcdef0123456789abcdef0123456789', secret: 'k1-' + 'x'.repeat(40) };

function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
  };
  return { fetch, calls };
}

test('of the relay addresses Cloudflare lists, the three that cover every network are kept', () => {
  const got = relayServers(ANSWER);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].urls, ['turn:turn.example.org:3478?transport=udp', 'turn:turn.example.org:443?transport=udp', 'turns:turn.example.org:443?transport=tcp']);
  // a relay that lists its addresses another way is still used, without port 53
  const other = relayServers({ iceServers: [{ urls: ['turn:203.0.113.7:40000?transport=udp', 'turn:203.0.113.7:53?transport=udp'], username: 'u', credential: 'p' }] });
  assert.deepEqual(other[0].urls, ['turn:203.0.113.7:40000?transport=udp']);
  assert.equal(got[0].username, 'user-1');
  assert.deepEqual(relayServers(null), []);
  assert.deepEqual(relayServers({ iceServers: [{ urls: ['turn:a.example.org:3478'] }] }), []);
  assert.deepEqual(relayServers({ iceServers: [{ urls: ['https://evil.example.org/x'], username: 'u', credential: 'p' }] }), []);
});

test('the key goes to Cloudflare as a bearer and never into the answer', async () => {
  const { fetch, calls } = fakeFetch([{ status: 201, body: ANSWER }]);
  const relay = new Relay({ key: () => KEY, fetch, api: 'https://relay.example.org/v1/turn/keys/' });
  const servers = await relay.servers();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://relay.example.org/v1/turn/keys/' + KEY.keyId + '/credentials/generate-ice-servers');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + KEY.secret);
  assert.deepEqual(JSON.parse(calls[0].init.body), { ttl: 172800 });
  assert.ok(!JSON.stringify(servers).includes(KEY.secret));
  assert.deepEqual(relay.status(), { set: true, ok: true, why: '', keyId: KEY.keyId });
});

test('details are kept for a day and fetched again after that', async () => {
  let now = 1000000;
  const { fetch, calls } = fakeFetch([{ status: 201, body: ANSWER }]);
  const relay = new Relay({ key: () => KEY, fetch, now: () => now });
  await relay.servers();
  now += 23 * 3600 * 1000;
  await relay.servers();
  assert.equal(calls.length, 1);
  now += 2 * 3600 * 1000; // less than a day of the two is left
  await relay.servers();
  assert.equal(calls.length, 2);
});

test('when Cloudflare cannot be reached, details that still work are offered', async () => {
  let now = 1000000;
  const { fetch } = fakeFetch([{ status: 201, body: ANSWER }, new Error('offline')]);
  const relay = new Relay({ key: () => KEY, fetch, now: () => now });
  await relay.servers();
  now += 30 * 3600 * 1000;
  const again = await relay.servers();
  assert.equal(again.length, 1);
  assert.equal(relay.status().ok, false);
  now += 20 * 3600 * 1000; // past their two days
  assert.deepEqual(await relay.servers(), []);
});

test('a refused key gives no relay and says why', async () => {
  const { fetch } = fakeFetch([{ status: 401, body: {} }]);
  const relay = new Relay({ key: () => KEY, fetch });
  assert.deepEqual(await relay.servers(), []);
  assert.match(relay.status().why, /refused this key/);
  const tested = await relay.test();
  assert.equal(tested.ok, false);
  assert.match(tested.why, /refused this key/);
});

test('no key means no relay and no request', async () => {
  const { fetch, calls } = fakeFetch([{ status: 201, body: ANSWER }]);
  const relay = new Relay({ key: () => null, fetch });
  assert.deepEqual(await relay.servers(), []);
  assert.equal(calls.length, 0);
  assert.deepEqual(relay.status(), { set: false, ok: false, why: '', keyId: '' });
  assert.equal((await relay.test()).ok, false);
});

test('two sessions starting together ask Cloudflare once', async () => {
  const { fetch, calls } = fakeFetch([{ status: 201, body: ANSWER }]);
  const relay = new Relay({ key: () => KEY, fetch });
  const [a, b] = await Promise.all([relay.servers(), relay.servers()]);
  assert.equal(calls.length, 1);
  assert.deepEqual(a, b);
});

test('a key is checked before it is stored', () => {
  assert.equal(validKey(KEY.keyId, KEY.secret), true);
  assert.equal(validKey('short', KEY.secret), false);
  assert.equal(validKey(KEY.keyId, 'has a space in it, which no key has'), false);
  assert.equal(validKey('', ''), false);
});
