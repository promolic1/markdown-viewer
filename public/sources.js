'use strict';

// A "source" is where markdown files come from. The app talks only to this
// interface, so the same UI works against the local mdview server, the
// browser's File System Access API, or nothing at all (scratch only).
//
//   kind                       'server' | 'fs' | 'none'
//   info()                  →  { key, display, name, files, truncated } | null
//   read(rel)               →  { content: string|null (null = missing), hash, readOnly };
//                              throws if the file isn't text
//   write(rel, content, { baseHash, force })
//                           →  { hash }; throws SourceConflict if the file on
//                              disk is no longer the version `baseHash` names
//   watch({ tree, file, status })
//                              tree(files, truncated)
//                              · file({ path, content, hash, deleted, unreadable })
//                              · status(online, message)
//   refresh()                  list again, after changing `view.all`
//   setActive(rel)             the file the user is looking at
//   assetUrl(rel, { load })  →  URL for a local image/attachment, or null if not
//                              (yet) available; with load (default) the source
//                              fetches it and calls onAsset() when ready
//   assetBlob(rel)          →  the local file's bytes as a Blob, or null
//   close()                    stop watching

class SourceConflict extends Error {
  constructor(content, hash) {
    super('El archivo cambió en disco');
    this.content = content;
    this.hash = hash;
  }
}

// What the file list includes: Markdown only, or every file. Shared by all
// sources; call source.refresh() after changing it.
const view = { all: false };

const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

// --- mdview server -----------------------------------------------------------
// Either the page mdview itself serves (same origin, no token), or the hosted
// web version talking to a local mdview ("agent": base URL + token).

const AGENT_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/$/;

class ServerSource {
  constructor(info, { base = '', token = null } = {}) {
    this.kind = token ? 'agent' : 'server';
    this.isDir = true;
    this._info = info;
    this.base = base;
    this.token = token;
  }

  // Only loopback addresses: a crafted link must not point us elsewhere.
  static isAgentUrl(url) {
    return typeof url === 'string' && AGENT_RE.test(url);
  }

  // Ports mdview tries, in order, when the default one is taken.
  static agentUrls() {
    return Array.from({ length: 20 }, (_, i) => `http://127.0.0.1:${4747 + i}/`);
  }

  // Every mdview running on this machine: [{ url, name, paired, root? }].
  // `extra`: addresses known from a pairing link, e.g. a custom --port.
  static async scan(token, timeoutMs, extra = []) {
    const urls = [...new Set([...extra.filter(ServerSource.isAgentUrl), ...ServerSource.agentUrls()])];
    const found = await Promise.all(urls.map(async (url) => {
      try {
        const res = await fetch(url + 'api/hello', {
          cache: 'no-store',
          headers: token ? { Authorization: 'Bearer ' + token } : {},
          signal: AbortSignal.timeout(timeoutMs),
        });
        const hello = res.ok ? await res.json() : null;
        return hello && hello.mdview ? { url, name: hello.name, paired: hello.paired, root: hello.root } : null;
      } catch {
        return null;
      }
    }));
    return found.filter(Boolean);
  }

  // Ask mdview to show a pairing code in its terminal.
  static async requestCode(url) {
    const res = await fetch(url + 'api/pair', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error || res.statusText);
  }

  // Trade the code for the token.
  static async confirmCode(url, code) {
    const res = await fetch(url + 'api/pair/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data.error || res.statusText);
      err.expired = res.status === 410;
      err.attempts = data.attempts;
      throw err;
    }
    return data.token;
  }

  // Resolves to a ServerSource if mdview answers at `base` (default: the
  // server that served this page).
  static async detect(base = '', token = null, timeoutMs = 4000) {
    try {
      const res = await fetch(base + 'api/info' + (view.all ? '?all=1' : ''), {
        cache: 'no-store',
        headers: token ? { Authorization: 'Bearer ' + token } : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) return null;
      const info = await res.json();
      return info && info.mdview ? new ServerSource(info, { base, token }) : null;
    } catch {
      return null;
    }
  }

  _fetch(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (this.token) headers.Authorization = 'Bearer ' + this.token;
    return fetch(this.base + path, { ...opts, headers });
  }

  // For URLs the browser loads by itself (EventSource, <img>), which can't
  // carry an Authorization header.
  _url(path) {
    if (!this.token) return this.base + path;
    return this.base + path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(this.token);
  }

  info() {
    const i = this._info;
    const agent = this.kind === 'agent';
    return {
      key: (agent ? 'agent:' : 'server:') + i.root,
      display: agent ? `${i.display} · mdview local` : i.display,
      title: agent ? `${i.root} (vía mdview en ${this.base})` : i.root,
      name: i.name,
      initial: i.initial,
      files: i.files,
      truncated: i.truncated,
    };
  }

  async read(rel) {
    const res = await this._fetch('api/file?path=' + encodeURIComponent(rel));
    if (res.status === 404) return { content: null, hash: null };
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  async write(rel, content, { baseHash, force }) {
    const res = await this._fetch('api/file?path=' + encodeURIComponent(rel), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, baseHash, force }),
    });
    const data = await res.json();
    if (res.status === 409) throw new SourceConflict(data.content, data.hash);
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  watch(cb, lost = false) {
    const { tree, file, status } = cb;
    this.cb = cb;
    const es = new EventSource(this._url('api/events' + (view.all ? '?all=1' : '')));
    es.onopen = () => {
      status(true, 'Conectado: los cambios en disco se aplican al instante');
      // Changes may have happened while we were disconnected.
      if (lost && this.active) {
        this.read(this.active)
          .then((d) => file({ path: this.active, content: d.content, hash: d.hash }))
          .catch(() => {});
      }
      lost = false;
    };
    es.onerror = () => {
      lost = true;
      status(false, 'Sin conexión con mdview (¿se cerró el servidor?). Reintentando…');
    };
    es.addEventListener('tree', (e) => {
      const data = JSON.parse(e.data);
      tree(data.files, data.truncated);
    });
    es.addEventListener('file', (e) => file(JSON.parse(e.data)));
    this.es = es;
  }

  // The server sends the list when the event stream opens.
  refresh() {
    this.close();
    this.watch(this.cb, true);
  }

  close() {
    if (this.es) this.es.close();
  }

  setActive(rel) {
    this.active = rel;
  }

  assetUrl(rel) {
    return this._url('files/' + encodePath(rel));
  }

  async assetBlob(rel) {
    const res = await this._fetch('files/' + encodePath(rel));
    return res.ok ? res.blob() : null;
  }
}

// --- No files: scratch buffer only -------------------------------------------

class NullSource {
  constructor() {
    this.kind = 'none';
  }

  info() {
    return null;
  }

  read() {
    throw new Error('No hay archivos abiertos');
  }

  write() {
    throw new Error('No hay archivos abiertos');
  }

  watch({ status }) {
    status(null, 'Sin archivos locales: solo el borrador del navegador');
  }

  refresh() {}

  setActive() {}

  assetUrl() {
    return null;
  }

  async assetBlob() {
    return null;
  }

  close() {}
}

// --- Browser File System Access API (Chrome, Edge…) ---------------------------
// No server involved: the page reads and writes the user's files directly
// through handles they granted. There is no change notification we can rely
// on, so we poll the open file's lastModified (cheap: it's a stat).

const MD_RE = /\.(md|markdown|mdown|mkd|mkdn|mdx)$/i;
const IGNORED_DIRS = new Set(['node_modules', '__pycache__', 'venv', 'dist', 'build', 'target', 'vendor']);
const MAX_DIRS = 3000;
const MAX_ALL_FILES = 20000; // "show all files" list; Markdown is never cut
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const SNIFF_BYTES = 8192;
const FILE_POLL_MS = 500;
const TREE_POLL_MS = 4000;

// Minimal IndexedDB key/value store; FileSystemHandles are structured-cloneable.
const idb = {
  _db: null,
  open() {
    this._db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open('mdview', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._db;
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = fn(db.transaction('kv', mode).objectStore('kv'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  get: (key) => idb.run('readonly', (s) => s.get(key)),
  set: (key, value) => idb.run('readwrite', (s) => s.put(value, key)),
};

async function sha1(buf) {
  const digest = await crypto.subtle.digest('SHA-1', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Text or binary? Same rules as decodeText() in src/server.js, where they are
// explained. Returns { content, utf8 }, or null for binary.
function decodeText(bytes) {
  const as = (enc) => ({ content: new TextDecoder(enc).decode(bytes), utf8: false });
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return as('utf-16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return as('utf-16be');
  if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return null;
  try {
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), utf8: true };
  } catch {
    return bytes.includes(0) ? null : as('windows-1252');
  }
}

class Unreadable extends Error {}

// Contents of a File that isn't Markdown; throws Unreadable if it isn't text.
async function readText(file) {
  const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
  if (!decodeText(await bytes(file.slice(0, SNIFF_BYTES)))) throw new Unreadable('no es un archivo de texto');
  if (file.size > MAX_TEXT_BYTES) {
    throw new Unreadable(`es demasiado grande (${(file.size / 1048576).toFixed(1)} MB; el máximo es ${MAX_TEXT_BYTES / 1048576} MB)`);
  }
  const buf = await file.arrayBuffer();
  const text = decodeText(new Uint8Array(buf));
  if (!text) throw new Unreadable('no es un archivo de texto');
  return { ...text, hash: await sha1(buf) };
}

const isNotFound = (err) => err && (err.name === 'NotFoundError' || err.name === 'TypeMismatchError');

class FsSource {
  static supported() {
    return window.isSecureContext && 'showDirectoryPicker' in window && 'showOpenFilePicker' in window;
  }

  static pickDirectory() {
    return window.showDirectoryPicker({ id: 'mdview', mode: 'readwrite' });
  }

  static async pickFile() {
    const [handle] = await window.showOpenFilePicker({
      id: 'mdview',
      types: [{
        description: 'Markdown',
        accept: { 'text/markdown': ['.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.mdx'] },
      }],
    });
    return handle;
  }

  // 'granted' | 'prompt' | 'denied'. Prompting needs a user gesture.
  static async permission(handle, prompt) {
    const rw = { mode: 'readwrite' };
    const state = await handle.queryPermission(rw);
    if (state === 'granted') return state;
    if (prompt) return handle.requestPermission(rw);
    // Read access alone (e.g. a dropped folder) is enough to open it;
    // createWritable() asks for write access on the first save.
    return (await handle.queryPermission({ mode: 'read' })) === 'granted' ? 'granted' : state;
  }

  // Recently opened folders/files, newest first.
  static async recentRoots() {
    try {
      return (await idb.get('roots')) || [];
    } catch {
      return [];
    }
  }

  static async remember(handle) {
    try {
      const roots = await FsSource.recentRoots();
      const kept = [];
      for (const h of roots) {
        if (h.kind !== handle.kind || !(await h.isSameEntry(handle))) kept.push(h);
      }
      await idb.set('roots', [handle, ...kept].slice(0, 8));
    } catch {}
  }

  constructor(root) {
    this.kind = 'fs';
    this.root = root;
    this.isDir = root.kind === 'directory';
    this.files = [];
    this.truncated = false;
    this.known = new Map(); // rel → { lastModified, size, hash } of what we last saw
    this.assets = new Map(); // rel → { url, lastModified, size } | { pending } | { missing }
    this.onAsset = () => {};
    this.active = null;
    this.timers = [];
    this.listeners = [];
    this.lock = Promise.resolve();
    this.misses = 0;
  }

  // Run fn with exclusive access, so a poll never interleaves with a save
  // (a poll that read the old file could otherwise "revert" the editor).
  exclusive(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  async init() {
    await this.scan();
    await FsSource.remember(this.root);
    return this;
  }

  info() {
    return {
      key: 'fs:' + this.root.name + (this.isDir ? '/' : ''),
      display: this.isDir ? `${this.root.name}/ · carpeta local` : `${this.root.name} · archivo local`,
      title: 'Abierto directamente desde el navegador (File System Access API)',
      name: this.root.name,
      files: this.files,
      truncated: this.truncated,
    };
  }

  async scan() {
    if (!this.isDir) {
      this.files = [this.root.name];
      return this.files;
    }
    const { all } = view;
    const found = [];
    let others = 0;
    let cut = false;
    let dirs = 0;
    const walk = async (dir, prefix) => {
      if (++dirs > MAX_DIRS) return;
      const subdirs = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'directory') {
          if (!name.startsWith('.') && !IGNORED_DIRS.has(name)) subdirs.push(walk(handle, prefix + name + '/'));
        } else if (MD_RE.test(name)) {
          found.push(prefix + name);
        } else if (all) {
          if (others < MAX_ALL_FILES) {
            others++;
            found.push(prefix + name);
          } else {
            cut = true;
          }
        }
      }
      await Promise.all(subdirs);
    };
    await walk(this.root, '');
    if (all !== view.all) return this.scan(); // toggled meanwhile
    this.truncated = cut;
    this.files = found.sort(new Intl.Collator().compare);
    return this.files;
  }

  async fileHandle(rel, create = false) {
    if (!this.isDir) {
      if (rel !== this.root.name) throw new DOMException('Fuera del archivo abierto', 'NotFoundError');
      return this.root;
    }
    const parts = rel.split('/');
    let dir = this.root;
    for (const part of parts.slice(0, -1)) {
      if (!part || part === '.' || part === '..') throw new DOMException('Ruta inválida', 'NotFoundError');
      dir = await dir.getDirectoryHandle(part, { create });
    }
    return dir.getFileHandle(parts[parts.length - 1], { create });
  }

  // Other text files in a folder are only shown. One the user picked by itself
  // is editable, unless saving it as UTF-8 would change its encoding.
  async _decode(rel, file) {
    if (MD_RE.test(rel)) {
      const buf = await file.arrayBuffer();
      return { content: new TextDecoder().decode(buf), hash: await sha1(buf), readOnly: false };
    }
    const { content, hash, utf8 } = await readText(file);
    return { content, hash, readOnly: this.isDir || !utf8 };
  }

  async _read(rel) {
    let file;
    try {
      file = await (await this.fileHandle(rel)).getFile();
    } catch (err) {
      if (!isNotFound(err)) throw err;
      this.known.delete(rel);
      return { content: null, hash: null, file: null };
    }
    const { content, hash, readOnly } = await this._decode(rel, file);
    this.known.set(rel, { lastModified: file.lastModified, size: file.size, hash });
    return { content, hash, file, readOnly };
  }

  read(rel) {
    return this.exclusive(async () => {
      const { content, hash, readOnly } = await this._read(rel);
      return { content, hash, readOnly };
    });
  }

  write(rel, content, { baseHash, force }) {
    return this.exclusive(async () => {
      const current = await this._read(rel);
      if (!force && current.hash !== (baseHash ?? null)) {
        throw new SourceConflict(current.content, current.hash);
      }
      const handle = await this.fileHandle(rel, true);
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      const file = await handle.getFile();
      const hash = await sha1(new TextEncoder().encode(content));
      this.known.set(rel, { lastModified: file.lastModified, size: file.size, hash });
      if (!this.files.includes(rel)) {
        this.files = [...this.files, rel].sort((a, b) => a.localeCompare(b));
        this.cb && this.cb.tree(this.files, this.truncated);
      }
      return { hash };
    });
  }

  watch(cb) {
    this.cb = cb;
    cb.status(true, 'Vigilando cambios en disco (el navegador revisa el archivo cada medio segundo)');
    const loop = (fn, ms) => {
      const tick = async () => {
        try {
          await fn();
        } catch {}
        this.timers.push(setTimeout(tick, ms));
      };
      this.timers.push(setTimeout(tick, ms));
    };
    loop(() => this.pollFile(), FILE_POLL_MS);
    loop(() => this.pollTree(), TREE_POLL_MS);
    // Background tabs get throttled timers: catch up as soon as we're back.
    const wake = () => {
      if (document.visibilityState === 'visible') this.pollFile().catch(() => {});
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    this.listeners.push(() => document.removeEventListener('visibilitychange', wake));
    this.listeners.push(() => window.removeEventListener('focus', wake));
  }

  pollFile() {
    const rel = this.active;
    if (!rel || !this.cb) return Promise.resolve();
    return this.exclusive(async () => {
      if (rel !== this.active) return;
      let file;
      try {
        file = await (await this.fileHandle(rel)).getFile();
      } catch (err) {
        if (err && err.name === 'NotAllowedError') {
          this.cb.status(false, 'El navegador retiró el permiso sobre la carpeta. Vuelve a abrirla.');
          return;
        }
        if (!isNotFound(err) || !this.known.has(rel)) return;
        // Editors that save by delete+create leave a brief gap: insist once.
        if (++this.misses < 2) return;
        this.misses = 0;
        this.known.delete(rel);
        this.cb.file({ path: rel, deleted: true });
        return;
      }
      this.misses = 0;
      const seen = this.known.get(rel);
      if (seen && seen.lastModified === file.lastModified && seen.size === file.size) return;
      const stat = { lastModified: file.lastModified, size: file.size };
      let data;
      try {
        data = await this._decode(rel, file);
      } catch (err) {
        if (!(err instanceof Unreadable)) throw err;
        this.known.set(rel, { ...stat, hash: null });
        this.cb.file({ path: rel, unreadable: err.message });
        return;
      }
      this.known.set(rel, { ...stat, hash: data.hash });
      if (seen && seen.hash === data.hash) return;
      this.cb.file({ path: rel, content: data.content, hash: data.hash });
    });
  }

  async refresh() {
    await this.scan();
    if (this.cb) this.cb.tree(this.files, this.truncated);
  }

  async pollTree() {
    if (document.visibilityState !== 'visible') return;
    if (this.isDir) {
      const before = this.files.join('\n');
      await this.scan();
      if (this.files.join('\n') !== before) this.cb.tree(this.files, this.truncated);
    }
    // Images that changed on disk, or that were missing and now exist.
    let changed = false;
    for (const [rel, asset] of this.assets) {
      if (asset.pending) continue;
      try {
        const file = await (await this.fileHandle(rel)).getFile();
        if (asset.missing || file.lastModified !== asset.lastModified || file.size !== asset.size) {
          if (asset.url) URL.revokeObjectURL(asset.url);
          this.assets.set(rel, { url: URL.createObjectURL(file), lastModified: file.lastModified, size: file.size });
          changed = true;
        }
      } catch {
        if (!asset.missing) {
          this.assets.set(rel, { missing: true });
          changed = true;
        }
      }
    }
    if (changed) this.onAsset();
  }

  setActive(rel) {
    this.active = rel;
    this.misses = 0;
  }

  assetUrl(rel, { load = true } = {}) {
    const asset = this.assets.get(rel);
    if (asset) return asset.url || null;
    if (load) this.loadAsset(rel);
    return null;
  }

  async assetBlob(rel) {
    try {
      return await (await this.fileHandle(rel)).getFile();
    } catch {
      return null;
    }
  }

  async loadAsset(rel) {
    const cached = this.assets.get(rel);
    if (cached && cached.url) return cached.url;
    this.assets.set(rel, { pending: true });
    try {
      const file = await (await this.fileHandle(rel)).getFile();
      const url = URL.createObjectURL(file);
      this.assets.set(rel, { url, lastModified: file.lastModified, size: file.size });
      this.onAsset();
      return url;
    } catch {
      this.assets.set(rel, { missing: true });
      return null;
    }
  }

  close() {
    for (const t of this.timers) clearTimeout(t);
    for (const off of this.listeners) off();
    for (const asset of this.assets.values()) if (asset.url) URL.revokeObjectURL(asset.url);
    this.timers = [];
    this.listeners = [];
    this.cb = null;
  }
}

window.MdSources = { view, SourceConflict, ServerSource, NullSource, FsSource, encodePath };
