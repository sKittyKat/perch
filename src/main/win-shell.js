'use strict';
// The parts of Windows that Electron does not reach: files on the clipboard, the list of
// drives, the shape of the mouse pointer, and catching the Windows key and Alt+Tab before
// Windows acts on them.

const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const shell32 = koffi.load('shell32.dll');

// ---- files on the clipboard ------------------------------------------------------------

const CF_HDROP = 15;
const OpenClipboard = user32.func('bool __stdcall OpenClipboard(void *hwnd)');
const CloseClipboard = user32.func('bool __stdcall CloseClipboard()');
const EmptyClipboard = user32.func('bool __stdcall EmptyClipboard()');
const IsClipboardFormatAvailable = user32.func('bool __stdcall IsClipboardFormatAvailable(uint32 format)');
const GetClipboardData = user32.func('void * __stdcall GetClipboardData(uint32 format)');
const SetClipboardData = user32.func('void * __stdcall SetClipboardData(uint32 format, void *mem)');
const GetClipboardSequenceNumber = user32.func('uint32 __stdcall GetClipboardSequenceNumber()');
const RegisterClipboardFormatW = user32.func('uint32 __stdcall RegisterClipboardFormatW(str16 name)');
const DragQueryFileW = shell32.func('uint32 __stdcall DragQueryFileW(void *drop, uint32 index, void *buffer, uint32 size)');
const GlobalAlloc = kernel32.func('void * __stdcall GlobalAlloc(uint32 flags, uintptr_t bytes)');
const GlobalLock = kernel32.func('void * __stdcall GlobalLock(void *mem)');
const GlobalUnlock = kernel32.func('bool __stdcall GlobalUnlock(void *mem)');
const GlobalFree = kernel32.func('void * __stdcall GlobalFree(void *mem)');
const RtlMoveMemory = kernel32.func('void __stdcall RtlMoveMemory(void *dest, void *src, uintptr_t bytes)');

// Another program may hold the clipboard for a moment; try a few times before giving up.
function openClipboard() {
  for (let i = 0; i < 5; i++) {
    if (OpenClipboard(null)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
  }
  return false;
}

// Changes every time anything is copied, by any program.
function clipboardSequence() {
  return GetClipboardSequenceNumber();
}

// Full paths of the files and folders copied in Explorer, or [] when the clipboard holds
// something else.
function clipboardFiles() {
  if (!IsClipboardFormatAvailable(CF_HDROP) || !openClipboard()) return [];
  try {
    const drop = GetClipboardData(CF_HDROP);
    if (!drop) return [];
    const count = Math.min(DragQueryFileW(drop, 0xffffffff, null, 0), 2000);
    const out = [];
    for (let i = 0; i < count; i++) {
      const length = DragQueryFileW(drop, i, null, 0);
      const buffer = Buffer.alloc((length + 1) * 2);
      DragQueryFileW(drop, i, buffer, length + 1);
      out.push(buffer.toString('utf16le', 0, length * 2));
    }
    return out;
  } finally {
    CloseClipboard();
  }
}

function globalCopy(bytes) {
  const mem = GlobalAlloc(0x0042, bytes.length); // moveable, zeroed
  if (!mem) return null;
  const at = GlobalLock(mem);
  if (!at) {
    GlobalFree(mem);
    return null;
  }
  RtlMoveMemory(at, bytes, bytes.length);
  GlobalUnlock(mem);
  return mem;
}

// Puts files on the clipboard the way Explorer does, so Ctrl+V in a folder pastes copies.
function setClipboardFiles(paths) {
  const list = paths.filter((p) => typeof p === 'string' && p && !p.includes('\0'));
  if (!list.length) return false;
  const header = Buffer.alloc(20); // DROPFILES: where the names start, a point, two flags
  header.writeUInt32LE(20, 0);
  header.writeUInt32LE(1, 16); // names are UTF-16
  const drop = globalCopy(Buffer.concat([header, Buffer.from(list.join('\0') + '\0\0', 'utf16le')]));
  if (!drop) return false;
  if (!openClipboard()) {
    GlobalFree(drop);
    return false;
  }
  try {
    EmptyClipboard();
    if (!SetClipboardData(CF_HDROP, drop)) {
      GlobalFree(drop);
      return false;
    }
    const effect = globalCopy(Buffer.from([1, 0, 0, 0])); // "copy", not "move"
    if (effect && !SetClipboardData(RegisterClipboardFormatW('Preferred DropEffect'), effect)) GlobalFree(effect);
    return true;
  } finally {
    CloseClipboard();
  }
}

// ---- drives ----------------------------------------------------------------------------

const GetLogicalDrives = kernel32.func('uint32 __stdcall GetLogicalDrives()');
const GetDriveTypeW = kernel32.func('uint32 __stdcall GetDriveTypeW(str16 root)');
const DRIVE_KIND = { 2: 'Removable drive', 3: 'Local disk', 4: 'Network drive', 5: 'Disc drive', 6: 'RAM disk' };

function drives() {
  const mask = GetLogicalDrives();
  const out = [];
  for (let i = 0; i < 26; i++) {
    if (!(mask & (1 << i))) continue;
    const letter = String.fromCharCode(65 + i);
    const kind = DRIVE_KIND[GetDriveTypeW(letter + ':\\')];
    if (kind) out.push({ path: letter + ':\\', label: `${kind} (${letter}:)` });
  }
  return out;
}

// ---- the mouse pointer -----------------------------------------------------------------

const CURSORINFO = koffi.struct('CURSORINFO', {
  cbSize: 'uint32', flags: 'uint32', hCursor: 'uintptr_t', ptScreenPos: koffi.struct({ x: 'long', y: 'long' }),
});
const GetCursorInfo = user32.func('bool __stdcall GetCursorInfo(_Inout_ CURSORINFO *info)');
const LoadCursorW = user32.func('uintptr_t __stdcall LoadCursorW(void *instance, uintptr_t id)');

// Windows' standard pointers, as the names a web page uses for the same shapes.
const STANDARD = [
  [32512, 'default'], [32513, 'text'], [32514, 'wait'], [32515, 'crosshair'], [32516, 'default'],
  [32642, 'nwse-resize'], [32643, 'nesw-resize'], [32644, 'ew-resize'], [32645, 'ns-resize'], [32646, 'move'],
  [32648, 'not-allowed'], [32649, 'pointer'], [32650, 'progress'], [32651, 'help'],
];
let shapes = null;

// Where the pointer is (physical pixels) and which standard shape it has right now.
function cursor() {
  if (!shapes) {
    shapes = new Map();
    for (const [id, name] of STANDARD) {
      const handle = LoadCursorW(null, id);
      if (handle) shapes.set(String(handle), name);
    }
  }
  const info = { cbSize: koffi.sizeof(CURSORINFO), flags: 0, hCursor: 0, ptScreenPos: { x: 0, y: 0 } };
  if (!GetCursorInfo(info)) return null;
  return {
    x: info.ptScreenPos.x,
    y: info.ptScreenPos.y,
    shown: (info.flags & 1) !== 0,
    shape: shapes.get(String(info.hCursor)) || 'default',
  };
}

// ---- keys that Windows takes for itself ------------------------------------------------
// While a remote desk has the keyboard, the Windows key, Alt+Tab, Alt+Esc, Alt+F4, Alt+Space,
// Ctrl+Esc and Print Screen should reach that desk, not this PC. A low-level keyboard hook is
// the only way to see them first. It is installed only while a viewer window is in front.

const KBDLLHOOKSTRUCT = koffi.struct('KBDLLHOOKSTRUCT', {
  vkCode: 'uint32', scanCode: 'uint32', flags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
});
const KeyboardProc = koffi.proto('__stdcall', 'PerchKeyboardProc', 'intptr_t', ['int', 'uintptr_t', 'void *']);
const SetWindowsHookExW = user32.func('void * __stdcall SetWindowsHookExW(int id, PerchKeyboardProc *fn, void *module, uint32 thread)');
const UnhookWindowsHookEx = user32.func('bool __stdcall UnhookWindowsHookEx(void *hook)');
const CallNextHookEx = user32.func('intptr_t __stdcall CallNextHookEx(void *hook, int code, uintptr_t wparam, void *lparam)');
const GetModuleHandleW = kernel32.func('void * __stdcall GetModuleHandleW(void *name)');
const GetAsyncKeyState = user32.func('short __stdcall GetAsyncKeyState(int key)');

const VK = { TAB: 0x09, ESCAPE: 0x1b, SPACE: 0x20, SNAPSHOT: 0x2c, LWIN: 0x5b, RWIN: 0x5c, F4: 0x73, CONTROL: 0x11 };
const ALWAYS = { [VK.LWIN]: 'MetaLeft', [VK.RWIN]: 'MetaRight', [VK.SNAPSHOT]: 'PrintScreen' };
const WITH_ALT = { [VK.TAB]: 'Tab', [VK.ESCAPE]: 'Escape', [VK.F4]: 'F4', [VK.SPACE]: 'Space' };

let hook = null;
let hookProc = null;
let onSystemKey = null;
let takeInjected = false;
let extraKeys = {}; // a test run adds a harmless key of its own
const taken = new Map(); // key -> code, for keys whose press we kept from Windows

// Which key, if any, is kept from Windows and passed to the desk instead.
function systemKeyFor(vk, altDown, ctrlDown) {
  if (ALWAYS[vk]) return ALWAYS[vk];
  if (altDown && WITH_ALT[vk]) return WITH_ALT[vk];
  if (vk === VK.ESCAPE && ctrlDown) return 'Escape';
  return null;
}

function whichKey(vk, altDown) {
  return extraKeys[vk] || systemKeyFor(vk, altDown, vk === VK.ESCAPE && GetAsyncKeyState(VK.CONTROL) < 0);
}

function keyboardProc(code, wparam, lparam) {
  try {
    if (code === 0 && onSystemKey) {
      const key = koffi.decode(lparam, KBDLLHOOKSTRUCT);
      const injected = (key.flags & 0x10) !== 0;
      // Keys typed by a program are left alone. This PC may be a desk too, and what its own
      // visitor types must not bounce to the desk this PC is looking at.
      if (!injected || takeInjected) {
        const message = Number(wparam);
        const down = message === 0x100 || message === 0x104;
        if (down) {
          const name = whichKey(key.vkCode, (key.flags & 0x20) !== 0);
          if (name) {
            taken.set(key.vkCode, name);
            onSystemKey(name, true);
            return 1;
          }
        } else if (taken.has(key.vkCode)) {
          const name = taken.get(key.vkCode);
          taken.delete(key.vkCode);
          onSystemKey(name, false);
          return 1;
        }
      }
    }
  } catch {
    // never let a mistake here hold up the keyboard
  }
  return CallNextHookEx(null, code, wparam, lparam);
}

// handler(code, down) is called for every key kept from Windows.
function grabSystemKeys(handler, { injected = false, extra = {} } = {}) {
  onSystemKey = handler;
  takeInjected = injected;
  extraKeys = extra;
  if (hook) return true;
  if (!hookProc) hookProc = koffi.register(keyboardProc, koffi.pointer(KeyboardProc));
  hook = SetWindowsHookExW(13, hookProc, GetModuleHandleW(null), 0);
  return !!hook;
}

function releaseSystemKeys() {
  if (hook) UnhookWindowsHookEx(hook);
  hook = null;
  // a key that was down when the grab ended still gets its release
  for (const name of taken.values()) if (onSystemKey) onSystemKey(name, false);
  taken.clear();
  onSystemKey = null;
}

module.exports = {
  clipboardSequence, clipboardFiles, setClipboardFiles, drives, cursor, grabSystemKeys, releaseSystemKeys, systemKeyFor,
};
