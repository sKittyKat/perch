'use strict';
// File work on this PC. It is used twice: for the visitor's file manager when this PC is the
// desk being reached, and for the "This PC" side of that file manager when this PC is the one
// visiting. Nothing here overwrites a file: a name that is taken gets " (2)" added.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_ENTRIES = 5000;
const READ_BYTES = 240 * 1024;
const MAX_FILE_BYTES = 64 * 1024 ** 3;
const CLIP_KEEP_MS = 24 * 3600 * 1000;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
// Windows' own housekeeping at the top of a drive: not useful to show, not safe to touch.
const HIDDEN_AT_ROOT = new Set([
  '$recycle.bin', 'system volume information', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys',
  'dumpstack.log.tmp', 'dumpstack.log', 'recovery', 'config.msi', '$winreagent', '$sysreset',
]);

function fail(reason) {
  const err = new Error(reason);
  err.reason = reason;
  return err;
}

// A short word for why something did not work; the file manager turns it into a sentence.
function reasonOf(err) {
  if (err && err.reason) return err.reason;
  switch (err && err.code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'gone';
    case 'EACCES':
    case 'EPERM':
      return 'denied';
    case 'EEXIST':
      return 'exists';
    case 'ENOTEMPTY':
      return 'not-empty';
    case 'ENOSPC':
      return 'full';
    case 'EBUSY':
      return 'in-use';
    default:
      return 'failed';
  }
}

// Turns any text into one file or folder name that can be created here: no path separators,
// no "..", none of the characters or device names Windows refuses.
function safeName(name) {
  let s = String(name ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 200).replace(/[. ]+$/, '');
  if (!s) s = 'file';
  if (RESERVED.test(s)) s = '_' + s;
  return s;
}

const isSafeName = (name) => typeof name === 'string' && name.length > 0 && name === safeName(name);

// Only full paths are accepted: a drive letter or a network share, never a relative path.
function absolute(p) {
  const s = String(p ?? '');
  if (!s || s.includes('\0')) throw fail('bad-path');
  const full = process.platform === 'win32' ? /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(s) : path.isAbsolute(s);
  if (!full) throw fail('bad-path');
  return path.resolve(s);
}

const isRoot = (full) => path.dirname(full) === full;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const foldersFirst = (a, b) => b.d - a.d || collator.compare(a.n, b.n);

// What a folder holds: { n: name, d: 1 for a folder, s: size in bytes, m: changed (ms) }.
async function list(dir) {
  const full = absolute(dir);
  const atRoot = isRoot(full);
  const all = (await fsp.readdir(full, { withFileTypes: true })).filter((d) => !(atRoot && HIDDEN_AT_ROOT.has(d.name.toLowerCase())));
  const truncated = all.length > MAX_ENTRIES;
  const picked = truncated ? all.slice(0, MAX_ENTRIES) : all;
  const entries = new Array(picked.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < picked.length; i = next++) {
      const d = picked[i];
      let isDir = d.isDirectory();
      let size = 0;
      let changed = 0;
      try {
        const st = await fsp.stat(path.join(full, d.name));
        isDir = st.isDirectory();
        size = isDir ? 0 : st.size;
        changed = Math.round(st.mtimeMs);
      } catch {
        // a broken link or a file we may not read: listed by name only
      }
      entries[i] = { n: d.name, d: isDir ? 1 : 0, s: size, m: changed };
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, picked.length) }, worker));
  entries.sort(foldersFirst);
  return { path: full, parent: atRoot ? '' : path.dirname(full), entries, truncated };
}

// The starting points of the file manager: the usual folders, then every drive.
function places(getPath, drives) {
  const out = [];
  const usual = [
    ['Desktop', 'desktop'], ['Documents', 'documents'], ['Downloads', 'downloads'], ['Pictures', 'pictures'],
    ['Music', 'music'], ['Videos', 'videos'], ['Home folder', 'home'],
  ];
  for (const [label, key] of usual) {
    try {
      const p = getPath(key);
      if (p && fs.existsSync(p)) out.push({ n: label, p, k: 'place' });
    } catch {
      // this PC has no such folder
    }
  }
  for (const d of drives) out.push({ n: d.label, p: d.path, k: 'drive' });
  return out;
}

async function makeFolder(dir, name) {
  if (!isSafeName(name)) throw fail('bad-name');
  const target = path.join(absolute(dir), name);
  await fsp.mkdir(target);
  return target;
}

async function rename(file, name) {
  if (!isSafeName(name)) throw fail('bad-name');
  const from = absolute(file);
  if (isRoot(from)) throw fail('denied');
  const to = path.join(path.dirname(from), name);
  if (from === to) return to;
  if (from.toLowerCase() !== to.toLowerCase() && fs.existsSync(to)) throw fail('exists');
  await fsp.rename(from, to);
  return to;
}

// Deleting goes through the Recycle Bin (trashItem is Electron's shell.trashItem), so a wrong
// click can be undone at that PC.
async function trash(paths, trashItem) {
  let done = 0;
  const failed = [];
  for (const p of [].concat(paths || []).slice(0, 2000)) {
    try {
      const full = absolute(p);
      if (isRoot(full)) throw fail('denied');
      await trashItem(full);
      done++;
    } catch {
      failed.push(path.basename(String(p)));
    }
  }
  return { done, failed };
}

// Name, kind and size of a few paths, e.g. the files someone copied to the clipboard.
async function describe(paths) {
  const out = [];
  for (const p of [].concat(paths || []).slice(0, 500)) {
    try {
      const full = absolute(p);
      const st = await fsp.stat(full);
      out.push({ p: full, n: path.basename(full), d: st.isDirectory() ? 1 : 0, s: st.isDirectory() ? 0 : st.size });
    } catch {
      // gone since it was copied
    }
  }
  return out;
}

function uniqueTarget(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let target = path.join(dir, name);
  for (let i = 2; fs.existsSync(target) || fs.existsSync(target + '.part'); i++) target = path.join(dir, `${stem} (${i})${ext}`);
  return target;
}

// ---- files copied through the clipboard ------------------------------------------------
// They wait in their own folder under the temp folder until they are pasted somewhere.

const clipRoot = () => path.join(os.tmpdir(), 'Perch', 'clipboard');

function purgeOldClipDirs() {
  let names = [];
  try {
    names = fs.readdirSync(clipRoot());
  } catch {
    return;
  }
  for (const name of names) {
    const dir = path.join(clipRoot(), name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > CLIP_KEEP_MS) fs.rm(dir, { recursive: true, force: true }, () => {});
    } catch {
      // already gone
    }
  }
}

function newClipDir() {
  purgeOldClipDirs();
  const token = Date.now().toString(36) + crypto.randomBytes(5).toString('hex');
  const dir = path.join(clipRoot(), token);
  fs.mkdirSync(dir, { recursive: true });
  return { token, dir };
}

function clipDir(token) {
  if (!/^[a-z0-9]{12,40}$/.test(String(token))) throw fail('bad-path');
  const dir = path.join(clipRoot(), String(token));
  if (!fs.existsSync(dir)) throw fail('gone');
  return dir;
}

// ---- reading and writing in pieces -----------------------------------------------------

class Transfers {
  constructor() {
    this.reads = new Map();
    this.writes = new Map();
  }

  async openRead(key, file) {
    const full = absolute(file);
    const handle = await fsp.open(full, 'r');
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw fail('not-a-file');
      this.closeRead(key);
      this.reads.set(key, { handle, left: st.size });
      return { ok: true, size: st.size, name: path.basename(full), mtime: Math.round(st.mtimeMs) };
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }
  }

  // The next piece of the file, or null at its end.
  async read(key) {
    const r = this.reads.get(key);
    if (!r || r.left <= 0) return null;
    const piece = new Uint8Array(Math.min(READ_BYTES, r.left));
    const { bytesRead } = await r.handle.read(piece, 0, piece.length, null);
    if (!bytesRead) return null;
    r.left -= bytesRead;
    return bytesRead === piece.length ? piece : piece.slice(0, bytesRead);
  }

  closeRead(key) {
    const r = this.reads.get(key);
    if (!r) return;
    this.reads.delete(key);
    r.handle.close().catch(() => {});
  }

  // dir is the folder to write into; rel is an optional list of sub-folders below it.
  async openWrite(key, { dir, rel, name, size, limit = MAX_FILE_BYTES }) {
    if (!(size >= 0) || size > limit) throw fail('too-large');
    const parts = (Array.isArray(rel) ? rel : []).slice(0, 32).map(safeName);
    const folder = path.join(absolute(dir), ...parts);
    await fsp.mkdir(folder, { recursive: true });
    const target = uniqueTarget(folder, safeName(name));
    // The file is made right away, so a second copy of the same name that starts a moment
    // later sees it and takes another name.
    const stream = fs.createWriteStream(target + '.part', { fd: fs.openSync(target + '.part', 'wx') });
    const entry = { target, size, written: 0, stream, failed: false };
    stream.on('error', () => {
      entry.failed = true;
    });
    this.abortWrite(key);
    this.writes.set(key, entry);
    return { ok: true, path: target };
  }

  write(key, data) {
    const w = this.writes.get(key);
    if (!w || w.failed || !data) return;
    const chunk = data instanceof ArrayBuffer ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    w.written += chunk.length;
    if (w.written > w.size) w.failed = true;
    else w.stream.write(chunk);
  }

  // Keeps the file only if every byte that was announced has arrived.
  closeWrite(key, ok) {
    const w = this.writes.get(key);
    if (!w) return Promise.resolve({ ok: false });
    this.writes.delete(key);
    return new Promise((resolve) => {
      w.stream.end(() => {
        const complete = !!ok && !w.failed && w.written === w.size;
        try {
          if (complete) fs.renameSync(w.target + '.part', w.target);
          else fs.rmSync(w.target + '.part', { force: true });
        } catch {
          return resolve({ ok: false });
        }
        resolve({ ok: complete, path: w.target, size: w.size });
      });
    });
  }

  abortWrite(key) {
    const w = this.writes.get(key);
    if (!w) return;
    this.writes.delete(key);
    w.stream.destroy();
    fs.rm(w.target + '.part', { force: true }, () => {});
  }

  // Everything one session or one window had open.
  closeAll(prefix) {
    for (const key of [...this.reads.keys()]) if (key.startsWith(prefix)) this.closeRead(key);
    for (const key of [...this.writes.keys()]) if (key.startsWith(prefix)) this.abortWrite(key);
  }
}

module.exports = {
  Transfers, list, places, makeFolder, rename, trash, describe, safeName, isSafeName, absolute, uniqueTarget,
  reasonOf, fail, newClipDir, clipDir, MAX_ENTRIES,
};
