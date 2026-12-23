'use strict';
// Settings on disk (settings.json in the app's data folder). Secrets are wrapped with the
// operating system's own protection (DPAPI on Windows) before they are written.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { safeStorage } = require('electron');

const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (i l o 0 1)

function newPassword(length = 8) {
  let out = '';
  for (let i = 0; i < length; i++) out += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

function newDeskId() {
  return String(crypto.randomInt(100000000, 1000000000));
}

const DEFAULTS = {
  deskId: '',
  oncePassword: '',
  fixedPrs: '', // protected; the slow hash of the fixed password, never the password
  name: (process.env.PERCH_TEST && process.env.PERCH_TEST_NAME) || os.hostname(),
  hosting: true,
  askFirst: false,
  allowControl: true,
  allowClipboard: true,
  allowFiles: true,
  shareSound: true,
  rotatePassword: false,
  startWithWindows: false,
  stayAwake: true,
  quality: 'balanced',
  brokers: [],
  turn: { url: '', username: '', credential: '' },
  relayKey: { id: '', box: '' }, // this desk's Cloudflare TURN key; box is its secret, protected
  recents: [], // { id, name, at, secret? }
  trayHintShown: false,
};

// Keys the settings screen may change directly.
const EDITABLE = new Set([
  'name', 'hosting', 'askFirst', 'allowControl', 'allowClipboard', 'allowFiles', 'shareSound',
  'rotatePassword', 'startWithWindows', 'stayAwake', 'quality', 'brokers', 'turn',
]);

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.data = structuredClone(DEFAULTS);
    try {
      // Editors on Windows may save the file with a byte-order mark; JSON.parse rejects it.
      Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '')));
    } catch (err) {
      // First run: start from defaults. A file that is there but cannot be read is kept beside
      // the new one, so a desk ID or a password stored in it is not lost for good.
      if (err.code !== 'ENOENT') {
        try {
          fs.copyFileSync(this.file, this.file + '.unreadable');
        } catch {
          // nothing more to do: the app still starts
        }
      }
    }
    let dirty = false;
    if (this.data.quality === 'smooth') {
      this.data.quality = 'fast'; // renamed in 1.1
      dirty = true;
    }
    if (!/^\d{9}$/.test(this.data.deskId)) {
      this.data.deskId = newDeskId();
      dirty = true;
    }
    if (!this.data.oncePassword) {
      this.data.oncePassword = newPassword();
      dirty = true;
    }
    if (dirty) this.save();
  }

  get(key) {
    return this.data[key];
  }

  set(patch) {
    Object.assign(this.data, patch);
    this.save();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  get canProtect() {
    return safeStorage.isEncryptionAvailable();
  }

  protect(text) {
    if (!this.canProtect) return '';
    return safeStorage.encryptString(text).toString('base64');
  }

  reveal(blob) {
    if (!blob || !this.canProtect) return '';
    try {
      return safeStorage.decryptString(Buffer.from(blob, 'base64'));
    } catch {
      return '';
    }
  }

  rememberDesk({ id, name, password }) {
    const recents = this.data.recents.filter((r) => r.id !== id);
    const previous = this.data.recents.find((r) => r.id === id) || {};
    const entry = { id, name: name || previous.name || '', at: Date.now() };
    if (password) entry.secret = this.protect(password);
    else if (password === undefined && previous.secret) entry.secret = previous.secret;
    recents.unshift(entry);
    this.set({ recents: recents.slice(0, 12) });
  }

  forgetDesk(id) {
    this.set({ recents: this.data.recents.filter((r) => r.id !== id) });
  }

  savedPassword(id) {
    const entry = this.data.recents.find((r) => r.id === id);
    return entry && entry.secret ? this.reveal(entry.secret) : '';
  }
}

module.exports = { Store, EDITABLE, newPassword };
