'use strict';
// What changed between two states of a text field.
//
// A phone's keyboard types into a hidden field, and the change is replayed on the desk:
// characters that went away become Backspace presses, characters that appeared are typed.
//
// The desk's caret sits at the end of what was typed, so a change is replayed from the first
// character that differs: everything after it is deleted and typed again. The one exception
// is text behind the phone's caret. That is padding the desk never received, so it is left
// out. A surrogate pair (an emoji) is never cut in half.
//
// The field starts with padding, so that Backspace has something to delete before anything
// was typed. Padding is not text on the desk: however much of it one edit removes, that is
// reported apart from the typed characters, and the caller sends a single delete for it.

const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;

/**
 * @param {string} before the field as it was
 * @param {string} now the field as it is
 * @param {number} [caret] where the caret is in `now`; the end when not given
 * @param {number} [pad] how many characters at the start of `before` are padding
 * @returns {{ removed: number, padRemoved: number, added: string, pad: number, behind: number }}
 *   typed characters to delete, padding that went with them, text to type, the padding left
 *   at the start, and how much of the field sits behind the caret (normally none)
 */
function textChange(before, now, caret, pad = 0) {
  const max = Math.min(before.length, now.length);
  const behind = typeof caret === 'number' ? Math.max(0, now.length - caret) : 0;

  let head = 0;
  while (head < max && before[head] === now[head]) head++;
  if (head > 0 && isHigh(before.charCodeAt(head - 1))) head--;

  let tail = 0;
  const most = Math.min(max - head, behind);
  while (tail < most && before[before.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  if (tail > 0 && isLow(before.charCodeAt(before.length - tail))) tail--;

  const end = before.length - tail;
  const typedFrom = Math.min(end, Math.max(head, pad));
  return {
    removed: [...before.slice(typedFrom, end)].length,
    padRemoved: typedFrom - head,
    added: now.slice(head, now.length - tail),
    pad: Math.min(pad, head),
    behind: tail,
  };
}

module.exports = { textChange };
