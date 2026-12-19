'use strict';
// Byte helpers that behave the same in Node (Electron main, tests) and in a browser or WebView.

const { bytesToHex, hexToBytes, concatBytes, randomBytes, utf8ToBytes } = require('@noble/hashes/utils');

const decoder = new TextDecoder();

function fromUtf8(bytes) {
  return decoder.decode(bytes);
}

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromB64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Length-prefixed concatenation, so that ("ab","c") and ("a","bc") never hash the same.
function lp(...parts) {
  const chunks = [];
  for (const part of parts) {
    const bytes = typeof part === 'string' ? utf8ToBytes(part) : part;
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, bytes.length);
    chunks.push(len, bytes);
  }
  return concatBytes(...chunks);
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

module.exports = {
  toHex: bytesToHex,
  fromHex: hexToBytes,
  concat: concatBytes,
  randomBytes,
  utf8: utf8ToBytes,
  fromUtf8,
  toB64,
  fromB64,
  lp,
  equalBytes,
};
