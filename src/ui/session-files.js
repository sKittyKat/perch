// The file manager in the viewer window: this PC on the left, the desk on the right, and the
// queue of copies between them. Also used for files dropped on the picture and for files that
// travel through the clipboard.

const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  folder: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.9l1.6 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z',
  file: 'M4.5 2h4.6L12 4.9v7.6a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 3 12.5v-9A1.5 1.5 0 0 1 4.5 2zM9 2.2V5h2.8',
  drive: 'M2.5 9.5h11v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM2.5 9.5 4 3.5h8l1.5 6M11 11.5h.01',
};
const REASONS = {
  'not-allowed': 'the desk does not allow it',
  gone: 'it is no longer there',
  denied: 'Windows refused access',
  exists: 'that name is already taken',
  'bad-name': 'that name cannot be used',
  'bad-path': 'that is not a full folder path',
  'not-empty': 'the folder is not empty',
  'not-a-file': 'that is not a file',
  'too-large': 'the file is too large',
  full: 'the disk is full',
  'in-use': 'another program is using it',
  closed: 'the connection closed',
  timeout: 'the desk did not answer',
  local: 'this PC could not write it',
  cancelled: 'cancelled',
  failed: 'it did not work',
};
export const why = (reason) => REASONS[reason] || REASONS.failed;

const MAX_PLAN = 20000; // files in one copy

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function icon(kind) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'ficon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[kind] || ICONS.file);
  svg.append(path);
  return svg;
}

export function sizeText(bytes) {
  if (!(bytes >= 0)) return '';
  if (bytes < 1024) return bytes + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (n >= 100 ? Math.round(n) : n.toFixed(1)) + ' ' + units[i];
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dateText = (ms) => (ms ? dateFormat.format(new Date(ms)) : '');
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const joinPath = (dir, name) => (/[\\/]$/.test(dir) ? dir + name : dir + '\\' + name);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

let dragFrom = ''; // which pane a drag started in

// ---- one side of the file manager --------------------------------------------------------

function createPane({ root, side, title, api, sendLabel, extraLabel, onSend, onExtra, onDropOutside, note }) {
  const state = { path: '', parent: '', entries: [], selected: new Set(), anchor: -1, focus: -1, sort: 'n', down: false, places: true, busy: false };

  const upBtn = el('button', { className: 'tool', type: 'button', textContent: 'Up', title: 'To the folder above (Backspace)' });
  const pathInput = el('input', { className: 'pane-path', type: 'text', spellcheck: false, autocomplete: 'off' });
  pathInput.setAttribute('aria-label', 'Folder on ' + title);
  const refreshBtn = el('button', { className: 'tool', type: 'button', textContent: 'Refresh', title: 'Read the folder again (F5)' });
  const newBtn = el('button', { className: 'tool', type: 'button', textContent: 'New folder' });
  const titleEl = el('span', { textContent: title });
  const bar = el('div', { className: 'pane-bar' }, el('b', { className: 'pane-title' }, titleEl), upBtn, pathInput, refreshBtn, newBtn);

  const heads = [['n', 'Name'], ['s', 'Size'], ['m', 'Changed']].map(([key, label]) => {
    const b = el('button', { className: 'fhead-' + key, type: 'button', textContent: label });
    b.addEventListener('click', () => {
      state.down = state.sort === key ? !state.down : false;
      state.sort = key;
      render();
    });
    return b;
  });
  const head = el('div', { className: 'fhead' }, ...heads);
  const list = el('div', { className: 'pane-list', tabIndex: 0 });
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-multiselectable', 'true');
  list.setAttribute('aria-label', 'Files on ' + title);
  const message = el('p', { className: 'pane-note', hidden: true });

  const nameInput = el('input', { type: 'text', spellcheck: false, autocomplete: 'off' });
  const formLabel = el('label', { textContent: 'Name' });
  const formError = el('span', { className: 'error' });
  const form = el(
    'form',
    { className: 'pane-form', hidden: true },
    formLabel,
    nameInput,
    el('button', { className: 'btn btn-act btn-small', type: 'submit', textContent: 'Save' }),
    el('button', { className: 'btn btn-small', type: 'button', textContent: 'Cancel' }),
    formError
  );
  let formRun = null;

  const summary = el('span', { className: 'pane-sum' });
  const sendBtn = el('button', { className: 'btn btn-act btn-small', type: 'button', textContent: sendLabel });
  const renameBtn = el('button', { className: 'btn btn-small', type: 'button', textContent: 'Rename' });
  const deleteBtn = el('button', { className: 'btn btn-small', type: 'button', textContent: 'Delete' });
  const extraBtn = el('button', { className: 'btn btn-small', type: 'button', textContent: extraLabel });
  const foot = el('div', { className: 'pane-foot' }, summary, sendBtn, renameBtn, deleteBtn, extraBtn);

  root.replaceChildren(bar, el('div', { className: 'pane-body' }, head, list, message, form, foot));

  const sorted = () => {
    if (state.places) return state.entries;
    const key = state.sort;
    const flip = state.down ? -1 : 1;
    return [...state.entries].sort((a, b) => b.d - a.d || flip * (key === 'n' ? collator.compare(a.n, b.n) : a[key] - b[key]) || collator.compare(a.n, b.n));
  };
  let rows = [];

  const picked = () => rows.filter((e) => state.selected.has(e.n));
  const fullPath = (entry) => (state.places ? entry.p : joinPath(state.path, entry.n));
  const items = () => picked().map((e) => ({ p: fullPath(e), n: e.n, d: e.d, s: e.s }));

  function showNote(text) {
    message.textContent = text || '';
    message.hidden = !text;
  }

  function refreshFoot() {
    const chosen = picked();
    const bytes = chosen.reduce((sum, e) => sum + (e.d ? 0 : e.s), 0);
    summary.textContent = state.places
      ? 'Pick a folder or a drive'
      : chosen.length
        ? `${plural(chosen.length, 'item')} selected` + (bytes ? ' · ' + sizeText(bytes) : '')
        : plural(rows.length, 'item');
    const none = state.places || !chosen.length;
    sendBtn.disabled = none;
    deleteBtn.disabled = none;
    renameBtn.disabled = state.places || chosen.length !== 1;
    extraBtn.disabled = state.places ? true : chosen.length > 1;
    newBtn.disabled = state.places;
    upBtn.disabled = state.places;
  }

  function render() {
    rows = sorted();
    heads.forEach((b, i) => b.setAttribute('aria-sort', ['n', 's', 'm'][i] === state.sort ? (state.down ? 'descending' : 'ascending') : 'none'));
    head.hidden = state.places;
    list.replaceChildren(
      ...rows.map((entry, i) => {
        const row = state.places
          ? el(
              'div',
              { className: 'frow place' },
              icon(entry.k === 'drive' ? 'drive' : 'folder'),
              el('span', { className: 'fname', textContent: entry.n }),
              el('span', { className: 'fpath', textContent: entry.p })
            )
          : el(
              'div',
              { className: 'frow', draggable: true },
              icon(entry.d ? 'folder' : 'file'),
              el('span', { className: 'fname', textContent: entry.n }),
              el('span', { className: 'fsize', textContent: entry.d ? '' : sizeText(entry.s) }),
              el('span', { className: 'fdate', textContent: dateText(entry.m) })
            );
        row.dataset.i = String(i);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(state.selected.has(entry.n)));
        if (i === state.focus) row.classList.add('at');
        return row;
      })
    );
    if (!rows.length && !state.busy && message.hidden) showNote(state.places ? '' : 'This folder is empty');
    refreshFoot();
  }

  async function go(target) {
    closeForm();
    state.busy = true;
    showNote('');
    const res = target ? await api.list(target) : await api.places();
    state.busy = false;
    if (!res.ok) {
      showNote('Could not open that folder: ' + why(res.reason));
      pathInput.value = state.path;
      return false;
    }
    state.places = !target;
    state.path = target ? res.path : '';
    state.parent = target ? res.parent : '';
    state.entries = res.entries || [];
    state.selected.clear();
    state.anchor = state.focus = -1;
    pathInput.value = state.path;
    pathInput.placeholder = 'Type a folder path, or pick one below';
    showNote(res.truncated ? 'This folder holds more than can be listed; the first 5,000 items are shown' : '');
    render();
    list.scrollTop = 0;
    return true;
  }

  const refresh = () => go(state.path);

  function select(i, { toggle = false, range = false } = {}) {
    if (i < 0 || i >= rows.length) return;
    if (range && state.anchor >= 0) {
      const [a, b] = [Math.min(state.anchor, i), Math.max(state.anchor, i)];
      state.selected = new Set(rows.slice(a, b + 1).map((e) => e.n));
    } else if (toggle) {
      const name = rows[i].n;
      if (state.selected.has(name)) state.selected.delete(name);
      else state.selected.add(name);
      state.anchor = i;
    } else {
      state.selected = new Set([rows[i].n]);
      state.anchor = i;
    }
    state.focus = i;
    for (const row of list.children) {
      const n = Number(row.dataset.i);
      row.setAttribute('aria-selected', String(state.selected.has(rows[n].n)));
      row.classList.toggle('at', n === i);
    }
    const at = list.children[i];
    if (at) at.scrollIntoView({ block: 'nearest' });
    refreshFoot();
  }

  function activate(i) {
    const entry = rows[i];
    if (!entry) return;
    if (state.places) return go(entry.p);
    if (entry.d) return go(joinPath(state.path, entry.n));
    state.selected = new Set([entry.n]);
    send();
  }

  function send() {
    const chosen = items();
    if (chosen.length) onSend(chosen);
  }

  function openForm(label, value, run) {
    formLabel.textContent = label;
    nameInput.value = value;
    formError.textContent = '';
    formRun = run;
    form.hidden = false;
    nameInput.focus();
    const dot = value.lastIndexOf('.');
    nameInput.setSelectionRange(0, dot > 0 ? dot : value.length);
  }

  function closeForm() {
    form.hidden = true;
    formRun = null;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    if (!name || !formRun) return;
    const res = await formRun(name);
    if (!res.ok) return (formError.textContent = 'Not saved: ' + why(res.reason));
    closeForm();
    await refresh();
    const i = rows.findIndex((entry) => entry.n === name);
    if (i >= 0) select(i);
    list.focus();
  });
  form.children[3].addEventListener('click', () => {
    closeForm();
    list.focus();
  });

  const rowOf = (e) => {
    const row = e.target.closest ? e.target.closest('.frow') : null;
    return row ? Number(row.dataset.i) : -1;
  };

  list.addEventListener('click', (e) => {
    const i = rowOf(e);
    if (i < 0) {
      state.selected.clear();
      state.focus = -1;
      return render();
    }
    select(i, { toggle: e.ctrlKey && !state.places, range: e.shiftKey && !state.places });
  });
  list.addEventListener('dblclick', (e) => activate(rowOf(e)));
  list.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.max(0, Math.min(rows.length - 1, state.focus + (e.key === 'ArrowDown' ? 1 : -1)));
      select(next, { range: e.shiftKey && !state.places });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      activate(state.focus);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      if (!state.places) go(state.parent);
    } else if (e.key === 'F5') {
      e.preventDefault();
      refresh();
    } else if (e.key === 'F2' && !renameBtn.disabled) {
      e.preventDefault();
      renameBtn.click();
    } else if (e.key === 'Delete' && !deleteBtn.disabled) {
      e.preventDefault();
      deleteBtn.click();
    } else if (ctrl && e.key.toLowerCase() === 'a' && !state.places) {
      e.preventDefault();
      state.selected = new Set(rows.map((entry) => entry.n));
      render();
    }
  });

  upBtn.addEventListener('click', () => go(state.parent));
  refreshBtn.addEventListener('click', refresh);
  pathInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    go(pathInput.value.trim()).then((ok) => ok && list.focus());
  });
  newBtn.addEventListener('click', () => openForm('New folder', 'New folder', (name) => api.mkdir(state.path, name)));
  renameBtn.addEventListener('click', () => {
    const [entry] = picked();
    if (entry) openForm('New name', entry.n, (name) => api.rename(joinPath(state.path, entry.n), name));
  });
  deleteBtn.addEventListener('click', async () => {
    const chosen = items();
    if (!chosen.length) return;
    const what = chosen.length === 1 ? `“${chosen[0].n}”` : plural(chosen.length, 'item');
    if (!confirm(`Move ${what} to the Recycle Bin on ${title}?`)) return;
    const res = await api.trash(chosen.map((item) => item.p));
    await refresh();
    if (!res.ok) showNote('Not deleted: ' + why(res.reason));
    else if (res.failed && res.failed.length) showNote(`${plural(res.failed.length, 'item')} could not be deleted: ${res.failed.slice(0, 3).join(', ')}`);
  });
  sendBtn.addEventListener('click', send);
  extraBtn.addEventListener('click', () => {
    const [item] = items();
    onExtra(item ? item.p : state.path);
  });

  // rows can be dragged to the other pane; the desk's pane also takes files from Explorer
  list.addEventListener('dragstart', (e) => {
    const i = rowOf(e);
    if (i < 0 || state.places) return e.preventDefault();
    if (!state.selected.has(rows[i].n)) select(i);
    dragFrom = side;
    e.dataTransfer.setData('application/x-perch', side);
    e.dataTransfer.effectAllowed = 'copy';
  });
  list.addEventListener('dragend', () => {
    dragFrom = '';
  });
  const accepts = (e) => {
    const types = [...e.dataTransfer.types];
    if (types.includes('application/x-perch')) return dragFrom && dragFrom !== side;
    return types.includes('Files') && !!onDropOutside;
  };
  list.addEventListener('dragover', (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    root.classList.add('dropping');
  });
  list.addEventListener('dragleave', () => root.classList.remove('dropping'));
  list.addEventListener('drop', (e) => {
    root.classList.remove('dropping');
    if (!accepts(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const i = rowOf(e);
    const over = i >= 0 ? rows[i] : null;
    const dir = over && (state.places || over.d) ? fullPath(over) : state.path;
    if (!dir) return showNote('Open a folder first, then drop the files into it');
    if ([...e.dataTransfer.types].includes('application/x-perch')) note(dir);
    else onDropOutside([...e.dataTransfer.files], dir);
  });

  return {
    go,
    refresh,
    items,
    get path() {
      return state.path;
    },
    focus: () => list.focus(),
    refreshIfAt: (dir) => state.path && dir && state.path.toLowerCase() === String(dir).toLowerCase() && refresh(),
  };
}

// ---- the whole thing ---------------------------------------------------------------------

export function createFiles({ viewer, perch, root, toast, onOpenChange }) {
  const $ = (id) => root.querySelector('#' + id);
  const jobs = [];
  let running = false;
  let seq = 0;
  let paintTimer = 0;
  let opened = false;

  const localApi = {
    places: () => perch.invoke('local:places'),
    list: (dir) => perch.invoke('local:list', { path: dir }),
    mkdir: (dir, name) => perch.invoke('local:mkdir', { path: dir, name }),
    rename: (file, name) => perch.invoke('local:rename', { path: file, name }),
    trash: (paths) => perch.invoke('local:trash', { paths }),
  };
  const deskApi = {
    places: () => viewer.filesCall('places'),
    list: (dir) => viewer.filesCall('list', { path: dir }),
    mkdir: (dir, name) => viewer.filesCall('mkdir', { path: dir, name }),
    rename: (file, name) => viewer.filesCall('rename', { path: file, name }),
    trash: (paths) => viewer.filesCall('trash', { paths }, 180000),
  };

  // ---- reading and writing on this PC, a piece at a time ---------------------------------

  async function localSource(file) {
    const id = 'r' + ++seq;
    const res = await perch.invoke('local:read-open', { id, path: file });
    if (!res.ok) return null;
    return { name: res.name, size: res.size, read: () => perch.invoke('local:read', id), close: () => perch.send('local:read-close', id) };
  }

  function localSink(target) {
    const id = 'w' + ++seq;
    return {
      open: (size) => perch.invoke('local:write-open', { id, size, ...target }),
      write: (piece) => perch.send('local:write-chunk', { id, data: piece }),
      close: (ok) => perch.invoke('local:write-close', { id, ok }),
    };
  }

  // Everything inside the chosen items: files with the folders they sit in, and empty folders.
  async function plan(items, lister) {
    const files = [];
    const folders = [];
    const walk = async (dir, rel) => {
      const res = await lister(dir);
      if (!res.ok) throw new Error(res.reason || 'failed');
      if (!res.entries.length) folders.push(rel);
      for (const entry of res.entries) {
        if (files.length >= MAX_PLAN) throw new Error('too-many');
        if (entry.d) await walk(joinPath(dir, entry.n), [...rel, entry.n]);
        else files.push({ path: joinPath(dir, entry.n), rel, name: entry.n, size: entry.s });
      }
    };
    for (const item of items) {
      if (item.d) await walk(item.p, [item.n]);
      else files.push({ path: item.p, rel: [], name: item.n, size: item.s });
    }
    return { files, folders, bytes: files.reduce((sum, f) => sum + f.size, 0) };
  }

  // ---- the queue ------------------------------------------------------------------------

  // With the panel closed (a drop on the picture, a paste), the copy in hand shows as a notice.
  function announce() {
    if (opened) return;
    const job = jobs.find((j) => j.state === 'working');
    if (job && !job.quiet) toast(`Copying ${job.title} ${job.dir}${job.total ? ' · ' + Math.round((100 * job.done) / job.total) + '%' : ''}`, { sticky: true });
  }

  function paint() {
    clearTimeout(paintTimer);
    paintTimer = 0;
    announce();
    const box = $('xfers');
    box.hidden = !jobs.length;
    box.replaceChildren(
      ...jobs.slice(0, 40).map((job) => {
        const share = job.total ? Math.min(1, job.done / job.total) : job.state === 'done' ? 1 : 0;
        let word = '';
        if (job.state === 'waiting') word = 'waiting';
        else if (job.state === 'working') word = job.total ? `${Math.round(share * 100)}% of ${sizeText(job.total)}` : 'starting';
        else if (job.state === 'done') word = job.failed ? `done, ${plural(job.failed, 'file')} skipped` : 'done';
        else if (job.state === 'cancelled') word = 'cancelled';
        else word = 'not copied: ' + why(job.reason);
        const stateEl = el('span', { className: 'xstate', textContent: word });
        stateEl.dataset.tone = job.state === 'done' ? (job.failed ? 'wait' : 'good') : job.state === 'failed' ? 'bad' : '';
        const bar = el('span', { className: 'xbar' }, el('i'));
        bar.firstChild.style.width = Math.round(share * 100) + '%';
        if (job.state === 'working') {
          // the list is drawn afresh at every step, so the stream picks up where the clock is
          bar.classList.add('live');
          bar.firstChild.style.animationDelay = -(Date.now() % 1600) + 'ms';
        }
        const row = el('div', { className: 'xfer' }, el('span', { className: 'xname', textContent: job.title }), el('span', { className: 'xdir', textContent: job.dir }), bar, stateEl);
        if (job.state === 'waiting' || job.state === 'working') {
          const cancel = el('button', { className: 'link', type: 'button', textContent: 'Cancel' });
          cancel.addEventListener('click', () => cancelJob(job));
          row.append(cancel);
        } else if (job.state === 'done' && job.reveal) {
          const show = el('button', { className: 'link', type: 'button', textContent: 'Show' });
          show.addEventListener('click', () => perch.invoke('local:reveal', { path: job.reveal }));
          row.append(show);
        } else {
          row.append(el('span'));
        }
        return row;
      })
    );
  }
  const paintSoon = () => {
    if (!paintTimer) paintTimer = setTimeout(paint, 120);
  };

  function cancelJob(job) {
    if (job.state === 'waiting') {
      job.state = 'cancelled';
      job.after(job);
    } else if (job.abort) job.abort.abort();
    paint();
  }

  async function pump() {
    if (running) return;
    running = true;
    for (;;) {
      const job = jobs.findLast((j) => j.state === 'waiting');
      if (!job) break;
      job.state = 'working';
      job.abort = new AbortController();
      paint();
      try {
        await job.run(job);
        job.state = job.abort.signal.aborted ? 'cancelled' : 'done';
      } catch (err) {
        job.state = job.abort.signal.aborted || err.message === 'cancelled' ? 'cancelled' : 'failed';
        job.reason = err.message === 'too-many' ? 'failed' : err.message;
      }
      paint();
      if (!opened && !job.quiet) {
        if (job.state === 'done') toast(job.doneText || `${job.title} copied ${job.dir}` + (job.failed ? `, ${plural(job.failed, 'file')} skipped` : ''));
        else if (job.state === 'failed') toast(`${job.title} was not copied: ${why(job.reason)}`);
        else toast('Copy cancelled');
      }
      await job.after(job).catch(() => {});
    }
    running = false;
  }

  // Resolves with the job once it is done, failed or cancelled.
  function add(job) {
    return new Promise((resolve) => {
      const full = { state: 'waiting', done: 0, total: 0, failed: 0, reason: '', reveal: '', ...job };
      full.after = async (j) => {
        try {
          if (job.after) await job.after(j);
        } finally {
          resolve(j);
        }
      };
      jobs.unshift(full);
      paint();
      pump();
    });
  }

  // target: { dir } a folder on the desk, { clip } the desk's clipboard, {} its received folder
  async function runUpload(job) {
    const todo = await plan(job.items, localApi.list);
    job.total = todo.bytes;
    const where = job.target.clip ? { clip: job.target.clip } : { path: job.target.dir };
    if (job.target.dir || job.target.clip) for (const rel of todo.folders) await viewer.filesCall('mkdirs', { ...where, rel });
    let before = 0;
    for (const file of todo.files) {
      if (job.abort.signal.aborted) throw new Error('cancelled');
      const source = await localSource(file.path);
      if (!source) {
        job.failed++;
        continue;
      }
      const res = await viewer.upload(source, { ...job.target, rel: file.rel }, (sent) => {
        job.done = before + sent;
        paintSoon();
      }, job.abort.signal);
      source.close();
      if (!res.ok) {
        if (['cancelled', 'closed', 'not-allowed', 'full'].includes(res.reason) || todo.files.length === 1) throw new Error(res.reason || 'failed');
        job.failed++;
      }
      before += file.size;
      job.done = before;
    }
  }

  // target: { dir } a folder on this PC, { clip } this PC's clipboard
  async function runDownload(job) {
    const todo = await plan(job.items, deskApi.list);
    job.total = todo.bytes;
    for (const rel of todo.folders) await perch.invoke('local:mkdir', { path: job.target.dir, clip: job.target.clip, rel });
    let before = 0;
    for (const file of todo.files) {
      if (job.abort.signal.aborted) throw new Error('cancelled');
      const sink = localSink({ ...job.target, rel: file.rel, name: file.name });
      const res = await viewer.download(file.path, sink, (got) => {
        job.done = before + got;
        paintSoon();
      }, job.abort.signal);
      if (!res.ok) {
        if (['cancelled', 'closed', 'not-allowed', 'local'].includes(res.reason) || todo.files.length === 1) throw new Error(res.reason || 'failed');
        job.failed++;
      } else if (!job.reveal && !file.rel.length) job.reveal = res.path;
      before += file.size;
      job.done = before;
    }
  }

  const titleOf = (items) => (items.length === 1 ? items[0].n : `${items[0].n} and ${items.length - 1} more`);

  // more: { quiet: no notices, doneText: the notice when it is done }
  function upload(items, target, after, more = {}) {
    return add({ title: titleOf(items), dir: 'to the desk', items, target, run: runUpload, after, ...more });
  }

  function download(items, target, after, more = {}) {
    return add({ title: titleOf(items), dir: 'to this PC', items, target, run: runDownload, after, ...more });
  }

  // ---- the two panes --------------------------------------------------------------------

  const local = createPane({
    root: $('paneLocal'),
    side: 'local',
    title: 'This PC',
    api: localApi,
    sendLabel: 'Send to the desk',
    extraLabel: 'Show in Explorer',
    onSend: (items) => {
      if (!desk.path) return toast('Open a folder on the desk first');
      upload(items, { dir: desk.path }, () => desk.refreshIfAt(desk.path));
    },
    onExtra: (file) => perch.invoke('local:reveal', { path: file }),
    note: (dir) => download(desk.items(), { dir }, () => local.refreshIfAt(dir)),
  });
  const desk = createPane({
    root: $('paneRemote'),
    side: 'remote',
    title: 'The desk',
    api: deskApi,
    sendLabel: 'Bring to this PC',
    extraLabel: 'Open on the desk',
    onSend: (items) => {
      if (!local.path) return toast('Open a folder on this PC first');
      download(items, { dir: local.path }, () => local.refreshIfAt(local.path));
    },
    onExtra: async (file) => {
      const res = await viewer.filesCall('open', { path: file });
      toast(res.ok ? 'Opened on the desk' : 'Not opened: ' + why(res.reason));
    },
    onDropOutside: (files, dir) => uploadDropped(files, { dir }, () => desk.refreshIfAt(dir)),
    note: (dir) => upload(local.items(), { dir }, () => desk.refreshIfAt(dir)),
  });

  // Files dragged in from Explorer: find out where they live and what they are.
  async function uploadDropped(files, target, after, more) {
    const paths = files.map((f) => perch.pathOf(f)).filter(Boolean);
    if (!paths.length) return toast('Those files cannot be read from here');
    const res = await perch.invoke('local:describe', { paths });
    if (!res.ok || !res.items.length) return toast('Those files cannot be read from here');
    return upload(res.items, target, after, more);
  }

  async function open() {
    if (opened) return;
    opened = true;
    root.hidden = false;
    onOpenChange(true);
    paint();
    await Promise.all([local.path ? local.refresh() : local.go(''), desk.path ? desk.refresh() : desk.go('')]);
    desk.focus();
  }

  function close() {
    if (!opened) return;
    opened = false;
    root.hidden = true;
    onOpenChange(false);
  }

  $('filesClose').addEventListener('click', close);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement)) close();
  });

  return {
    open,
    close,
    get opened() {
      return opened;
    },
    get busy() {
      return jobs.some((j) => j.state === 'waiting' || j.state === 'working');
    },
    upload,
    download,
    uploadDropped,
    // open one side at a folder
    show: (side, dir) => (side === 'local' ? local : desk).go(dir),
    setDeskName(name) {
      $('paneRemote').querySelector('.pane-title span').textContent = name || 'The desk';
    },
  };
}
