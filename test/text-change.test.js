'use strict';
// Tests for replaying a phone keyboard's edits on the desk. The cases marked "Android" are
// sequences recorded from the Android keyboard in an emulator.

const test = require('node:test');
const assert = require('node:assert/strict');

const { textChange: full } = require('../src/shared/text-change');

// Most cases are about what gets deleted and typed, with no padding involved.
function textChange(before, now, caret) {
  const { removed, added } = full(before, now, caret);
  return { removed, added };
}

const PAD = ' '.repeat(32);

test('typing at the end adds the new text', () => {
  assert.deepEqual(textChange(PAD, PAD + 'h'), { removed: 0, added: 'h' });
  assert.deepEqual(textChange(PAD + 'h', PAD + 'hi'), { removed: 0, added: 'i' });
  assert.deepEqual(textChange(PAD + 'hi', PAD + 'hi '), { removed: 0, added: ' ' });
});

test('deleting removes one character, typed or padding', () => {
  assert.deepEqual(textChange(PAD + 'hi', PAD + 'h'), { removed: 1, added: '' });
  assert.deepEqual(textChange(PAD, PAD.slice(1)), { removed: 1, added: '' });
});

test('nothing changed means nothing to send', () => {
  assert.deepEqual(textChange(PAD, PAD), { removed: 0, added: '' });
});

test('a corrected word is deleted back to the change and retyped', () => {
  assert.deepEqual(textChange(PAD + 'teh', PAD + 'the '), { removed: 2, added: 'he ' });
  assert.deepEqual(textChange(PAD + 'hi ', PAD + 'hi. '), { removed: 1, added: '. ' });
});

test('Android: a key that lands inside the padding is still just that key', () => {
  // After a Backspace the caret sat one place short of the end; Enter went in there.
  const before = ' '.repeat(16);
  const now = ' '.repeat(15) + '\n' + ' ';
  assert.deepEqual(textChange(before, now, 16), { removed: 0, added: '\n' });
  assert.deepEqual(textChange(PAD, ' '.repeat(10) + 'a' + ' '.repeat(22), 11), { removed: 0, added: 'a' });
  assert.deepEqual(textChange(' '.repeat(16), ' '.repeat(15), 9), { removed: 1, added: '' });
});

test('Android: typing on from inside the padding keeps working', () => {
  const start = ' '.repeat(15) + 'a' + ' ';
  assert.deepEqual(textChange(start, ' '.repeat(15) + 'ab' + ' ', 17), { removed: 0, added: 'b' });
  assert.deepEqual(textChange(' '.repeat(15) + 'ab' + ' ', start, 16), { removed: 1, added: '' });
});

test('an emoji counts as one character and is never split', () => {
  const grin = '\u{1F600}';
  const wink = '\u{1F609}'; // shares its first half with the grin
  assert.deepEqual(textChange(PAD, PAD + grin), { removed: 0, added: grin });
  assert.deepEqual(textChange(PAD + grin, PAD), { removed: 1, added: '' });
  assert.deepEqual(textChange(PAD + grin, PAD + wink), { removed: 1, added: wink });
  assert.deepEqual(textChange(grin + 'x' + grin, grin + 'x' + wink), { removed: 1, added: wink });
  const rook = '\u{1FA00}'; // shares its second half with the grin
  assert.deepEqual(textChange(grin, rook, 0), { removed: 1, added: rook });
  assert.deepEqual(textChange('a' + grin + 'b', 'a' + rook + 'b', 3), { removed: 1, added: rook });
});

test('text in front of the caret is replayed from the first change, not patched in place', () => {
  // The desk's caret is at the end, so a full stop slipped in before a space means: delete the
  // space, type the full stop and the space.
  assert.deepEqual(textChange(PAD + 'hi ', PAD + 'hi. '), { removed: 1, added: '. ' });
  assert.deepEqual(textChange(PAD + 'cant ', PAD + "can't "), { removed: 2, added: "'t " });
});

test('a replaced field is deleted whole and typed again', () => {
  assert.deepEqual(textChange('abc', 'xyz'), { removed: 3, added: 'xyz' });
  assert.deepEqual(textChange('abc', ''), { removed: 3, added: '' });
  assert.deepEqual(textChange('', 'abc'), { removed: 0, added: 'abc' });
});

test('padding that an edit removes is counted apart from typed characters', () => {
  // Nothing typed yet: Backspace takes one character of padding.
  assert.deepEqual(full(PAD, PAD.slice(1), undefined, 32), { removed: 0, padRemoved: 1, added: '', pad: 31, behind: 0 });
  // "Delete word" with nothing typed takes all of it. That is still one delete, not 32.
  assert.deepEqual(full(PAD, '', undefined, 32), { removed: 0, padRemoved: 32, added: '', pad: 0, behind: 0 });
  // The same after one typed space: one typed character, and the padding.
  assert.deepEqual(full(PAD + ' ', '', undefined, 32), { removed: 1, padRemoved: 32, added: '', pad: 0, behind: 0 });
});

test('typed text after the padding is deleted character by character', () => {
  assert.deepEqual(full(PAD + 'hello', PAD, undefined, 32), { removed: 5, padRemoved: 0, added: '', pad: 32, behind: 0 });
  assert.deepEqual(full(PAD + 'hello world', PAD + 'hello ', undefined, 32), { removed: 5, padRemoved: 0, added: '', pad: 32, behind: 0 });
  assert.deepEqual(full(PAD + 'hi', PAD + 'hi!', undefined, 32), { removed: 0, padRemoved: 0, added: '!', pad: 32, behind: 0 });
});

test('a key that lands inside the padding is reported, so the field can be started again', () => {
  const now = ' '.repeat(15) + '\n' + ' ';
  assert.deepEqual(full(' '.repeat(16), now, 16, 16), { removed: 0, padRemoved: 0, added: '\n', pad: 15, behind: 1 });
});
