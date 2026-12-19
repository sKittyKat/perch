'use strict';
// Mouse and keyboard injection on Windows through user32 SendInput.
// Everything here acts on the real desktop, so callers must check permissions first.

const koffi = require('koffi');
const { lookup } = require('./keymap');

const user32 = koffi.load('user32.dll');

const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
  dx: 'long', dy: 'long', mouseData: 'int32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
});
const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
  wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
});
const HARDWAREINPUT = koffi.struct('HARDWAREINPUT', { uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16' });
const INPUT = koffi.struct('INPUT', {
  type: 'uint32',
  u: koffi.union('INPUT_UNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT }),
});
const POINT = koffi.struct('POINT', { x: 'long', y: 'long' });

const SendInput = user32.func('unsigned int __stdcall SendInput(unsigned int cInputs, INPUT *pInputs, int cbSize)');
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int nIndex)');
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT *lpPoint)');
const LockWorkStation = user32.func('bool __stdcall LockWorkStation()');

const INPUT_SIZE = koffi.sizeof(INPUT);

const MOUSE = {
  MOVE: 0x0001, LEFTDOWN: 0x0002, LEFTUP: 0x0004, RIGHTDOWN: 0x0008, RIGHTUP: 0x0010,
  MIDDLEDOWN: 0x0020, MIDDLEUP: 0x0040, XDOWN: 0x0080, XUP: 0x0100, WHEEL: 0x0800, HWHEEL: 0x1000,
  VIRTUALDESK: 0x4000, ABSOLUTE: 0x8000,
};
const KEY = { EXTENDED: 0x0001, UP: 0x0002, UNICODE: 0x0004, SCANCODE: 0x0008 };

// Browser button index -> [down flag, up flag, mouseData]
const BUTTONS = [
  [MOUSE.LEFTDOWN, MOUSE.LEFTUP, 0],
  [MOUSE.MIDDLEDOWN, MOUSE.MIDDLEUP, 0],
  [MOUSE.RIGHTDOWN, MOUSE.RIGHTUP, 0],
  [MOUSE.XDOWN, MOUSE.XUP, 1],
  [MOUSE.XDOWN, MOUSE.XUP, 2],
];

function send(inputs) {
  if (!inputs.length) return 0;
  return SendInput(inputs.length, inputs, INPUT_SIZE);
}

function mouse(fields) {
  return { type: 0, u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: 0, time: 0, dwExtraInfo: 0, ...fields } } };
}

function key(fields) {
  return { type: 1, u: { ki: { wVk: 0, wScan: 0, dwFlags: 0, time: 0, dwExtraInfo: 0, ...fields } } };
}

// The whole desktop across all monitors, in physical pixels.
function virtualScreen() {
  return { x: GetSystemMetrics(76), y: GetSystemMetrics(77), width: GetSystemMetrics(78), height: GetSystemMetrics(79) };
}

// x, y in physical pixels of the virtual desktop -> a SendInput absolute move.
function moveTo(x, y) {
  const v = virtualScreen();
  const nx = Math.round(((x - v.x) * 65535) / Math.max(1, v.width - 1));
  const ny = Math.round(((y - v.y) * 65535) / Math.max(1, v.height - 1));
  return mouse({
    dx: Math.max(0, Math.min(65535, nx)),
    dy: Math.max(0, Math.min(65535, ny)),
    dwFlags: MOUSE.MOVE | MOUSE.ABSOLUTE | MOUSE.VIRTUALDESK,
  });
}

function move(x, y) {
  return send([moveTo(x, y)]);
}

function button(index, down, x, y) {
  const spec = BUTTONS[index];
  if (!spec) return 0;
  const inputs = [];
  if (Number.isFinite(x) && Number.isFinite(y)) inputs.push(moveTo(x, y));
  inputs.push(mouse({ dwFlags: down ? spec[0] : spec[1], mouseData: spec[2] }));
  return send(inputs);
}

// Wheel distance in notches of 120 units; positive dy scrolls the page down.
function wheel(dx, dy) {
  const clamp = (n) => Math.max(-2400, Math.min(2400, Math.round(n)));
  const inputs = [];
  if (dy) inputs.push(mouse({ dwFlags: MOUSE.WHEEL, mouseData: clamp(-dy) }));
  if (dx) inputs.push(mouse({ dwFlags: MOUSE.HWHEEL, mouseData: clamp(dx) }));
  return send(inputs);
}

function keyInput(code, down) {
  const found = lookup(code);
  if (!found) return null;
  if (found.vk) return key({ wVk: found.vk, dwFlags: down ? 0 : KEY.UP });
  return key({
    wScan: found.scan,
    dwFlags: KEY.SCANCODE | (found.extended ? KEY.EXTENDED : 0) | (down ? 0 : KEY.UP),
  });
}

function keyEvent(code, down) {
  const input = keyInput(code, down);
  return input ? send([input]) : 0;
}

// Types text as characters, whatever the keyboard layout (used for phone keyboards).
function typeText(text) {
  const inputs = [];
  for (const unit of String(text).slice(0, 4096)) {
    if (unit === '\n' || unit === '\r') {
      inputs.push(keyInput('Enter', true), keyInput('Enter', false));
      continue;
    }
    if (unit === '\t') {
      inputs.push(keyInput('Tab', true), keyInput('Tab', false));
      continue;
    }
    for (let i = 0; i < unit.length; i++) {
      const wScan = unit.charCodeAt(i);
      inputs.push(key({ wScan, dwFlags: KEY.UNICODE }), key({ wScan, dwFlags: KEY.UNICODE | KEY.UP }));
    }
  }
  let sent = 0;
  for (let i = 0; i < inputs.length; i += 64) sent += send(inputs.slice(i, i + 64));
  return sent;
}

// Presses the keys in order and releases them in reverse, e.g. ['ControlLeft','ShiftLeft','Escape'].
function chord(codes) {
  const downs = codes.map((c) => keyInput(c, true)).filter(Boolean);
  const ups = [...codes].reverse().map((c) => keyInput(c, false)).filter(Boolean);
  return send([...downs, ...ups]);
}

function cursorPosition() {
  const point = {};
  return GetCursorPos(point) ? point : null;
}

function lockWorkstation() {
  return LockWorkStation();
}

module.exports = { move, button, wheel, keyEvent, typeText, chord, cursorPosition, lockWorkstation, virtualScreen };
