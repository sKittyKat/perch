'use strict';
// The only bridge between a page and the app. Pages get a short list of named calls and
// nothing else: no Node, no file access, no arbitrary IPC.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'app:state', 'app:set', 'password:new', 'password:fixed', 'connect:open', 'recents:forget',
  'sessions:end', 'sessions:endAll', 'sessions:control', 'files:reveal',
  'viewer:config', 'viewer:live', 'viewer:close', 'clip:read', 'clip:write',
  'host:prepare-capture', 'host:file-open', 'host:file-close', 'host:fs', 'host:read-open', 'host:read',
  // the "This PC" side of the file manager in a viewer window
  'local:places', 'local:list', 'local:mkdir', 'local:rename', 'local:trash', 'local:reveal',
  'local:read-open', 'local:read', 'local:write-open', 'local:write-close',
  'local:clip-read', 'local:clip-begin', 'local:clip-commit', 'local:describe', 'test:shot',
  'net:detours', 'net:nat', 'door:peer', 'log:open', 'fan:sweep', 'fan:open', 'fan:close', 'fan:probe',
  'relay:set', 'relay:remove', 'relay:test', 'relay:open',
]);
const SEND = new Set([
  'host:signal', 'host:state', 'host:trace', 'host:input', 'host:file-chunk', 'host:read-close', 'test:report',
  'local:read-close', 'local:write-chunk', 'viewer:grab',
]);
const LISTEN = new Set([
  'app:changed', 'indicator:update',
  'host:start', 'host:signal', 'host:end', 'host:clip', 'host:perms', 'host:cursor', 'host:clipfiles',
  'viewer:syskey',
]);

contextBridge.exposeInMainWorld('perch', {
  // Where a file dropped onto the window lives on this PC.
  pathOf(file) {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error('unknown call: ' + channel));
    return ipcRenderer.invoke(channel, ...args);
  },
  send(channel, ...args) {
    if (SEND.has(channel)) ipcRenderer.send(channel, ...args);
  },
  on(channel, handler) {
    if (!LISTEN.has(channel)) return () => {};
    const wrapped = (_event, ...args) => handler(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
});
