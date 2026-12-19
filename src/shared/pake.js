'use strict';
// Password-authenticated key exchange (CPace over ristretto255).
//
// Both sides prove they know the desk password without ever sending it, and end up with
// strong session keys. Whoever relays or records the messages learns nothing they can use
// to test password guesses offline; the only way to try a password is to ask the desk,
// and the desk counts those attempts.

const { RistrettoPoint, ed25519 } = require('@noble/curves/ed25519');
const { sha512, sha256 } = require('@noble/hashes/sha2');
const { hkdf } = require('@noble/hashes/hkdf');
const { hmac } = require('@noble/hashes/hmac');
const { scryptAsync } = require('@noble/hashes/scrypt');
const { lp, utf8, randomBytes, equalBytes } = require('./bytes');

const ORDER = ed25519.CURVE.n;
const SCRYPT = { N: 2 ** 14, r: 8, p: 1, dkLen: 32 };

// Slow hash of the password, salted with the desk ID. The desk stores this for a fixed
// password, never the password itself.
async function derivePrs(password, deskId) {
  return scryptAsync(utf8(String(password).trim()), utf8('perch/v1/prs/' + deskId), SCRYPT);
}

function sessionId(deskId, viewerNonce, hostNonce) {
  return lp('perch/v1/sid', String(deskId), viewerNonce, hostNonce);
}

function generator(prs, sid) {
  return RistrettoPoint.hashToCurve(sha512(lp('perch/v1/cpace', prs, sid)));
}

function randomScalar() {
  let n = 0n;
  for (const byte of randomBytes(64)) n = (n << 8n) | BigInt(byte);
  return (n % (ORDER - 1n)) + 1n;
}

function keypair(prs, sid) {
  const secret = randomScalar();
  return { secret, pub: generator(prs, sid).multiply(secret).toRawBytes() };
}

// A point that looks like a real public value but matches no password.
function decoyPub() {
  return RistrettoPoint.hashToCurve(randomBytes(64)).toRawBytes();
}

function sharedSecret(secret, peerPub) {
  const point = RistrettoPoint.fromHex(peerPub); // throws on an invalid encoding
  const shared = point.multiply(secret);
  if (shared.equals(RistrettoPoint.ZERO)) throw new Error('bad public value');
  return shared.toRawBytes();
}

function deriveKeys(shared, sid, viewerPub, hostPub) {
  const isk = sha512(lp('perch/v1/isk', sid, shared, viewerPub, hostPub));
  const okm = hkdf(sha256, isk, undefined, utf8('perch/v1/keys'), 128);
  const transcript = lp(sid, viewerPub, hostPub);
  return {
    viewerTag: hmac(sha256, okm.subarray(0, 32), lp('viewer', transcript)),
    hostTag: hmac(sha256, okm.subarray(32, 64), lp('host', transcript)),
    viewerToHost: okm.slice(64, 96),
    hostToViewer: okm.slice(96, 128),
  };
}

module.exports = {
  derivePrs,
  sessionId,
  keypair,
  decoyPub,
  sharedSecret,
  deriveKeys,
  equalBytes,
};
