'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const files = require('../src/main/files');
const { systemKeyFor } = require('../src/main/win-shell');

const room = () => fs.mkdtempSync(path.join(os.tmpdir(), 'perch-files-test-'));
const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });
const bytes = (n) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 7 + (i >> 9)) & 255;
  return b;
};

test('a name from the other side cannot leave its folder or use a name Windows refuses', () => {
  assert.equal(files.safeName('..\\..\\Windows\\evil.exe'), '.._.._Windows_evil.exe');
  assert.equal(files.safeName('a/b:c?.txt'), 'a_b_c_.txt');
  assert.equal(files.safeName('..'), 'file');
  assert.equal(files.safeName('   '), 'file');
  assert.equal(files.safeName('con.txt'), '_con.txt');
  assert.equal(files.safeName('report. . '), 'report');
  assert.equal(files.safeName('x'.repeat(400)).length, 200);
  assert.ok(files.isSafeName('Holiday photos (2)'));
  assert.ok(!files.isSafeName('a\\b'));
  assert.ok(!files.isSafeName('nul'));
  assert.ok(!files.isSafeName(''));
});

test('only full paths are accepted', () => {
  for (const bad of ['', 'folder', '..\\..', '.\\x', 'C:', 'C:relative', '\\\\server', null]) {
    assert.throws(() => files.absolute(bad), (err) => err.reason === 'bad-path', String(bad));
  }
  assert.equal(files.absolute('C:\\Users\\..\\Windows'), 'C:\\Windows');
  assert.equal(files.absolute('c:/temp/x'), 'c:\\temp\\x');
  assert.equal(files.absolute('\\\\server\\share\\a'), '\\\\server\\share\\a');
});

test('a folder is listed with folders first, sizes and the folder above', async () => {
  const dir = room();
  try {
    fs.mkdirSync(path.join(dir, 'zeta'));
    fs.writeFileSync(path.join(dir, 'file10.txt'), 'x'.repeat(10));
    fs.writeFileSync(path.join(dir, 'file2.txt'), 'xx');
    const res = await files.list(dir);
    assert.equal(res.path, dir);
    assert.equal(res.parent, path.dirname(dir));
    assert.equal(res.truncated, false);
    assert.deepEqual(res.entries.map((e) => [e.n, e.d, e.s]), [['zeta', 1, 0], ['file2.txt', 0, 2], ['file10.txt', 0, 10]]);
    assert.ok(res.entries[1].m > 0);
    const top = await files.list(path.parse(dir).root);
    assert.equal(top.parent, '');
    assert.ok(!top.entries.some((e) => e.n.toLowerCase() === '$recycle.bin'));
    await assert.rejects(files.list(path.join(dir, 'missing')), (err) => files.reasonOf(err) === 'gone');
  } finally {
    cleanup(dir);
  }
});

test('new folders and renames never replace something that is there', async () => {
  const dir = room();
  try {
    const made = await files.makeFolder(dir, 'Plans');
    assert.ok(fs.statSync(made).isDirectory());
    await assert.rejects(files.makeFolder(dir, 'Plans'), (err) => files.reasonOf(err) === 'exists');
    await assert.rejects(files.makeFolder(dir, '..\\up'), (err) => err.reason === 'bad-name');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
    await assert.rejects(files.rename(path.join(dir, 'a.txt'), 'b.txt'), (err) => err.reason === 'exists');
    await assert.rejects(files.rename(path.join(dir, 'a.txt'), '..\\a.txt'), (err) => err.reason === 'bad-name');
    await assert.rejects(files.rename(path.parse(dir).root, 'x'), (err) => err.reason === 'denied');
    assert.equal(await files.rename(path.join(dir, 'a.txt'), 'A.txt'), path.join(dir, 'A.txt')); // case only
    assert.equal(await files.rename(path.join(dir, 'A.txt'), 'c.txt'), path.join(dir, 'c.txt'));
    assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'b');
    assert.equal(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'a');
  } finally {
    cleanup(dir);
  }
});

test('deleting hands each item to the Recycle Bin and refuses a whole drive', async () => {
  const dir = room();
  try {
    const seen = [];
    const trashItem = async (p) => {
      if (p.endsWith('locked.txt')) throw new Error('in use');
      seen.push(p);
    };
    const res = await files.trash([path.join(dir, 'a.txt'), path.join(dir, 'locked.txt'), path.parse(dir).root, 'relative.txt'], trashItem);
    assert.deepEqual(seen, [path.join(dir, 'a.txt')]);
    assert.equal(res.done, 1);
    assert.equal(res.failed.length, 3);
    assert.ok(res.failed.includes('locked.txt'));
  } finally {
    cleanup(dir);
  }
});

test('a file arrives whole, in sub-folders, and never over another file', async () => {
  const dir = room();
  try {
    const t = new files.Transfers();
    const data = bytes(500000);
    const first = await t.openWrite('s:1', { dir, rel: ['Trip', '..\\..\\escape'], name: 'photo.jpg', size: data.length });
    assert.equal(first.path, path.join(dir, 'Trip', '.._.._escape', 'photo.jpg'));
    assert.ok(fs.existsSync(first.path + '.part'));
    assert.ok(!fs.existsSync(first.path));
    for (let at = 0; at < data.length; at += 60000) t.write('s:1', data.subarray(at, at + 60000));
    const closed = await t.closeWrite('s:1', true);
    assert.deepEqual(closed, { ok: true, path: first.path, size: data.length });
    assert.ok(Buffer.from(data).equals(fs.readFileSync(first.path)));
    assert.ok(!fs.existsSync(first.path + '.part'));

    // the same name again: kept apart
    const second = await t.openWrite('s:2', { dir, rel: ['Trip', '..\\..\\escape'], name: 'photo.jpg', size: 3 });
    assert.equal(path.basename(second.path), 'photo (2).jpg');
    t.write('s:2', new Uint8Array([1, 2, 3]));
    assert.equal((await t.closeWrite('s:2', true)).ok, true);
    assert.equal(fs.readFileSync(first.path).length, data.length);

    // too few bytes, too many bytes, or a sender that gave up: nothing is kept
    const short = await t.openWrite('s:3', { dir, name: 'short.bin', size: 10 });
    t.write('s:3', new Uint8Array(4));
    assert.equal((await t.closeWrite('s:3', true)).ok, false);
    const long = await t.openWrite('s:4', { dir, name: 'long.bin', size: 2 });
    t.write('s:4', new Uint8Array(5));
    assert.equal((await t.closeWrite('s:4', true)).ok, false);
    const dropped = await t.openWrite('s:5', { dir, name: 'dropped.bin', size: 1 });
    t.write('s:5', new Uint8Array(1));
    assert.equal((await t.closeWrite('s:5', false)).ok, false);
    for (const p of [short.path, long.path, dropped.path]) assert.ok(!fs.existsSync(p) && !fs.existsSync(p + '.part'), p);

    await assert.rejects(t.openWrite('s:6', { dir, name: 'big', size: 11, limit: 10 }), (err) => err.reason === 'too-large');
    await assert.rejects(t.openWrite('s:7', { dir: 'relative', name: 'x', size: 1 }), (err) => err.reason === 'bad-path');

    // an empty file is a file too
    const empty = await t.openWrite('s:8', { dir, name: 'empty.txt', size: 0 });
    assert.equal((await t.closeWrite('s:8', true)).ok, true);
    assert.equal(fs.statSync(empty.path).size, 0);
  } finally {
    cleanup(dir);
  }
});

test('a file is read in pieces that add up to the whole', async () => {
  const dir = room();
  try {
    const data = bytes(600001);
    const file = path.join(dir, 'big.bin');
    fs.writeFileSync(file, data);
    const t = new files.Transfers();
    const opened = await t.openRead('w:1', file);
    assert.equal(opened.size, data.length);
    assert.equal(opened.name, 'big.bin');
    const got = [];
    for (let piece = await t.read('w:1'); piece; piece = await t.read('w:1')) {
      assert.ok(piece.length <= 240 * 1024);
      got.push(Buffer.from(piece));
    }
    assert.ok(Buffer.concat(got).equals(Buffer.from(data)));
    assert.equal(await t.read('w:1'), null);
    t.closeRead('w:1');
    await assert.rejects(t.openRead('w:2', dir), (err) => ['not-a-file', 'denied', 'failed'].includes(files.reasonOf(err)));
    await assert.rejects(t.openRead('w:3', path.join(dir, 'missing.bin')), (err) => files.reasonOf(err) === 'gone');
    assert.equal(await t.read('never-opened'), null);
  } finally {
    cleanup(dir);
  }
});

test('closing a session drops what it had open and leaves no half-written file', async () => {
  const dir = room();
  try {
    const t = new files.Transfers();
    fs.writeFileSync(path.join(dir, 'r.bin'), 'abc');
    await t.openRead('one:r', path.join(dir, 'r.bin'));
    const mine = await t.openWrite('one:w', { dir, name: 'mine.bin', size: 9 });
    const other = await t.openWrite('two:w', { dir, name: 'other.bin', size: 1 });
    t.closeAll('one:');
    assert.equal(await t.read('one:r'), null);
    assert.equal((await t.closeWrite('one:w', true)).ok, false);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!fs.existsSync(mine.path + '.part'));
    t.write('two:w', new Uint8Array(1));
    assert.equal((await t.closeWrite('two:w', true)).ok, true);
    assert.ok(fs.existsSync(other.path));
  } finally {
    cleanup(dir);
  }
});

test('files on their way to a clipboard wait in a folder only its token opens', () => {
  const { token, dir } = files.newClipDir();
  try {
    assert.match(token, /^[a-z0-9]{12,40}$/);
    assert.equal(files.clipDir(token), dir);
    for (const bad of ['..', '..\\..\\Windows', 'short', token + '\\..', '']) {
      assert.throws(() => files.clipDir(bad), (err) => err.reason === 'bad-path', bad);
    }
    assert.throws(() => files.clipDir('abcdefabcdef1234'), (err) => err.reason === 'gone');
  } finally {
    cleanup(dir);
  }
});

test('what was copied is described by name, kind and size', async () => {
  const dir = room();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(dir, 'Folder'));
    const res = await files.describe([path.join(dir, 'a.txt'), path.join(dir, 'Folder'), path.join(dir, 'gone.txt'), 'relative']);
    assert.deepEqual(res, [
      { p: path.join(dir, 'a.txt'), n: 'a.txt', d: 0, s: 5 },
      { p: path.join(dir, 'Folder'), n: 'Folder', d: 1, s: 0 },
    ]);
  } finally {
    cleanup(dir);
  }
});

test('the starting points are the usual folders that exist, then the drives', () => {
  const home = os.homedir();
  const res = files.places((key) => (key === 'home' ? home : key === 'music' ? 'Q:\\nowhere' : ''), [{ path: 'C:\\', label: 'Local disk (C:)' }]);
  assert.deepEqual(res, [
    { n: 'Home folder', p: home, k: 'place' },
    { n: 'Local disk (C:)', p: 'C:\\', k: 'drive' },
  ]);
});

test('Windows shortcuts that go to the desk while its window is in front', () => {
  const VK = { TAB: 0x09, ESC: 0x1b, SPACE: 0x20, PRINT: 0x2c, LWIN: 0x5b, RWIN: 0x5c, F4: 0x73, A: 0x41 };
  assert.equal(systemKeyFor(VK.LWIN, false, false), 'MetaLeft');
  assert.equal(systemKeyFor(VK.RWIN, false, false), 'MetaRight');
  assert.equal(systemKeyFor(VK.PRINT, false, false), 'PrintScreen');
  assert.equal(systemKeyFor(VK.TAB, true, false), 'Tab'); // Alt+Tab
  assert.equal(systemKeyFor(VK.ESC, true, false), 'Escape'); // Alt+Esc
  assert.equal(systemKeyFor(VK.F4, true, false), 'F4'); // Alt+F4
  assert.equal(systemKeyFor(VK.SPACE, true, false), 'Space'); // Alt+Space
  assert.equal(systemKeyFor(VK.ESC, false, true), 'Escape'); // Ctrl+Esc
  // ordinary typing is left to the page
  assert.equal(systemKeyFor(VK.TAB, false, false), null);
  assert.equal(systemKeyFor(VK.ESC, false, false), null);
  assert.equal(systemKeyFor(VK.F4, false, false), null);
  assert.equal(systemKeyFor(VK.A, true, true), null);
});
