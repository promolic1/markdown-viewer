'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const NODE_MODULES = path.join(__dirname, '..', 'node_modules');

const { VENDOR } = require('./vendor.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

const MD_EXT = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.mdx']);
const IGNORED_DIRS = new Set([
  'node_modules', '__pycache__', 'venv', 'dist', 'build', 'target', 'vendor',
]);
const MAX_DIRS = 4000;
const MAX_ALL_FILES = 20000; // "show all files" list; Markdown is never cut
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const SNIFF_BYTES = 8192;

const isMarkdown = (p) => MD_EXT.has(path.extname(p).toLowerCase());
const isIgnoredDir = (name) => name.startsWith('.') || IGNORED_DIRS.has(name);
const hashOf = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
const toPosix = (p) => p.split(path.sep).join('/');

// --- Files other than Markdown: read-only, and only if they are text ---------
// Extensions can't tell (Makefile, LICENSE, .log.1…), so look at the bytes, but
// only of the file being opened: listing a folder never reads contents.

const collate = new Intl.Collator().compare;

async function isFileLink(abs) {
  try {
    return (await fsp.stat(abs)).isFile();
  } catch {
    return false;
  }
}

class Unreadable extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Same heuristic as git and grep: a NUL byte near the start means binary.
// Returns null for binary. Keep in sync with public/sources.js.
function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  if (buf.subarray(0, SNIFF_BYTES).includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return buf.includes(0) ? null : new TextDecoder('windows-1252').decode(buf);
  }
}

async function readText(abs) {
  const notText = () => new Unreadable(415, 'no es un archivo de texto');
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw notText(); // also keeps us from blocking on a FIFO
  const fh = await fsp.open(abs, 'r');
  try {
    // Sniff first, so a huge binary is turned down without reading it.
    const head = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(head, 0, SNIFF_BYTES, 0);
    if (decodeText(head.subarray(0, bytesRead)) === null) throw notText();
    if (st.size > MAX_TEXT_BYTES) {
      throw new Unreadable(413, `es demasiado grande (${(st.size / 1048576).toFixed(1)} MB; el máximo es ${MAX_TEXT_BYTES / 1048576} MB)`);
    }
  } finally {
    await fh.close();
  }
  const buf = await fsp.readFile(abs);
  const content = decodeText(buf);
  if (content === null) throw notText();
  return { content, hash: hashOf(buf) };
}

// Who may use the API:
//  - the page mdview itself serves (same origin): always, as before;
//  - pages from `allowedOrigins` (the hosted web version): with the token;
//  - anything else cross-site, including no-cors <img>/<a> from other
//    pages (they send no Origin, but browsers send Sec-Fetch-Site): only
//    with the token.
//
// Pairing (how the web version gets the token): it asks via /api/pair, mdview
// shows a short code in its terminal (onPairCode), and the page trades that
// code for the token at /api/pair/confirm. Only allowed origins may ask, and
// only someone who sees the terminal can answer.
const PAIR_TTL_MS = 2 * 60 * 1000;
const PAIR_ATTEMPTS = 5;

function createServer({ root, initial = null, allowedHosts, allowedOrigins = new Set(), token = null, onPairCode = () => {} }) {
  root = path.resolve(root);
  const clients = new Map(); // SSE response -> { all }: does it list every file?
  const dirWatchers = new Map(); // abs dir -> FSWatcher
  const known = new Map(); // rel md path -> last broadcast hash
  const pending = new Map(); // rel path -> { timer, since }
  let treeTimer = null;
  let files = []; // Markdown only
  let allFiles = []; // every file, up to MAX_ALL_FILES
  let truncated = false;
  const followed = new Set(); // non-Markdown files opened so far, to watch them

  // Resolve a client-supplied relative path, refusing anything outside root.
  function resolveSafe(rel) {
    if (typeof rel !== 'string') return null;
    const abs = path.resolve(root, '.' + path.sep + rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    return abs;
  }

  const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  function broadcast(event, data) {
    const msg = sse(event, data);
    for (const res of clients.keys()) res.write(msg);
  }

  const listing = (all) => (all ? { files: allFiles, truncated } : { files });

  // --- Watching -----------------------------------------------------------
  // fs.watch on directories (not files): editors like vim save by renaming,
  // which would silently orphan a watcher attached to the old inode.

  function watchDir(dir) {
    if (dirWatchers.has(dir) || dirWatchers.size >= MAX_DIRS) return;
    let w;
    try {
      w = fs.watch(dir, { persistent: true }, (type, name) => {
        if (!name) return scheduleTree();
        onFsEvent(path.join(dir, name.toString()));
      });
    } catch {
      return;
    }
    w.on('error', () => {
      w.close();
      dirWatchers.delete(dir);
    });
    dirWatchers.set(dir, w);
  }

  function onFsEvent(abs) {
    const rel = toPosix(path.relative(root, abs));
    if (isMarkdown(abs) || followed.has(rel)) scheduleFile(rel, abs);
    // Anything may have been created/removed/renamed: new dirs, new md files.
    scheduleTree();
  }

  function scheduleFile(rel, abs, delay = 60, retry = true) {
    // Wait for writes to settle, but not forever: a busy log never does.
    const { timer, since = Date.now() } = pending.get(rel) || {};
    if (timer && Date.now() - since > 400) return;
    clearTimeout(timer);
    pending.set(rel, { since, timer: setTimeout(async () => {
      pending.delete(rel);
      let data;
      try {
        if (isMarkdown(abs)) {
          const buf = await fsp.readFile(abs);
          data = { content: buf.toString('utf8'), hash: hashOf(buf) };
        } else {
          data = await readText(abs);
        }
      } catch (err) {
        if (err instanceof Unreadable) {
          known.delete(rel);
          return broadcast('file', { path: rel, unreadable: err.message });
        }
        // Editors that save by delete+create (e.g. vim's backup dance) leave
        // a brief gap; look again before announcing a deletion.
        if (retry) return scheduleFile(rel, abs, 250, false);
        if (known.has(rel)) {
          known.delete(rel);
          broadcast('file', { path: rel, deleted: true });
        }
        return;
      }
      if (known.get(rel) === data.hash) return;
      known.set(rel, data.hash);
      broadcast('file', { path: rel, ...data });
    }, delay) });
  }

  function scheduleTree() {
    clearTimeout(treeTimer);
    treeTimer = setTimeout(async () => {
      const before = { md: files.join('\n'), all: allFiles.join('\n') };
      await scan();
      const changed = { md: files.join('\n') !== before.md, all: allFiles.join('\n') !== before.all };
      for (const [res, { all }] of clients) {
        if (all ? changed.all || changed.md : changed.md) res.write(sse('tree', listing(all)));
      }
    }, 250);
  }

  // Walk the tree, (re)attaching directory watchers and collecting file names.
  async function scan() {
    const found = [];
    const others = [];
    let cut = false;
    const seenDirs = new Set();
    const queue = [root];
    while (queue.length && seenDirs.size < MAX_DIRS) {
      const dir = queue.shift();
      seenDirs.add(dir);
      watchDir(dir);
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!isIgnoredDir(e.name)) queue.push(abs);
        } else if ((e.isFile() || e.isSymbolicLink()) && isMarkdown(e.name)) {
          found.push(toPosix(path.relative(root, abs)));
        } else if (e.isFile() || (e.isSymbolicLink() && await isFileLink(abs))) {
          if (found.length + others.length < MAX_ALL_FILES) others.push(toPosix(path.relative(root, abs)));
          else cut = true;
        }
      }
    }
    for (const [dir, w] of dirWatchers) {
      if (!seenDirs.has(dir)) {
        w.close();
        dirWatchers.delete(dir);
      }
    }
    files = found.sort(collate);
    allFiles = [...found, ...others].sort(collate);
    truncated = cut;
  }

  // --- HTTP ---------------------------------------------------------------

  function send(res, status, body, type = 'application/json; charset=utf-8') {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  }

  async function serveFile(res, abs, cache = 'no-cache') {
    let buf;
    try {
      buf = await fsp.readFile(abs);
    } catch {
      return send(res, 404, 'Not found', 'text/plain');
    }
    const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
    res.end(buf);
  }

  function readBody(req, limit = 50 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error('Body too large'));
          req.destroy();
        } else {
          chunks.push(c);
        }
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  async function handleApiFile(req, res, url) {
    const rel = url.searchParams.get('path');
    const abs = resolveSafe(rel);
    if (!abs) return send(res, 400, { error: 'Ruta inválida' });

    if (!isMarkdown(abs)) {
      // Only Markdown may be written: a page must never be able to touch
      // scripts, configuration and the like.
      if (req.method !== 'GET') return send(res, 403, { error: 'Solo se pueden escribir archivos Markdown' });
      const key = toPosix(path.relative(root, abs));
      try {
        const data = await readText(abs);
        known.set(key, data.hash);
        followed.add(key);
        return send(res, 200, { path: rel, ...data, readOnly: true });
      } catch (err) {
        if (err instanceof Unreadable) return send(res, err.status, { error: err.message });
        if (err.code === 'EACCES') return send(res, 403, { error: 'sin permiso de lectura' });
        return send(res, 404, { error: 'No existe' });
      }
    }

    if (req.method === 'GET') {
      let buf;
      try {
        buf = await fsp.readFile(abs);
      } catch {
        return send(res, 404, { error: 'No existe' });
      }
      const hash = hashOf(buf);
      known.set(rel, hash);
      return send(res, 200, { path: rel, content: buf.toString('utf8'), hash });
    }

    if (req.method === 'PUT') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: 'JSON inválido' });
      }
      if (typeof body.content !== 'string') return send(res, 400, { error: 'Falta content' });

      let current = null;
      try {
        current = await fsp.readFile(abs);
      } catch {}
      const currentHash = current ? hashOf(current) : null;
      if (!body.force && currentHash !== (body.baseHash ?? null)) {
        return send(res, 409, {
          error: 'El archivo cambió en disco',
          hash: currentHash,
          content: current ? current.toString('utf8') : null,
        });
      }
      const buf = Buffer.from(body.content, 'utf8');
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      // Write in place (not rename) so the inode, permissions and any other
      // program's watcher on this file survive.
      await fsp.writeFile(abs, buf);
      const hash = hashOf(buf);
      known.set(rel, hash);
      return send(res, 200, { path: rel, hash });
    }

    return send(res, 405, { error: 'Método no permitido' });
  }

  function handleEvents(req, res, all) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write('retry: 1000\n' + sse('tree', listing(all)));
    clients.set(res, { all });
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
  }

  function tokenOk(req, url) {
    if (!token) return false;
    const auth = req.headers.authorization || '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token') || '';
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Returns null if the request may proceed, or an [status, message] refusal.
  // Sets CORS headers for allowed cross-origin callers. `open` endpoints
  // (discovery and pairing) need an allowed Origin but no token.
  function checkAccess(req, res, url, open = false) {
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    const sameOrigin = origin ? origin === 'http://' + req.headers.host
      : !site || site === 'same-origin' || site === 'none';
    if (sameOrigin) return null;
    if (origin) {
      if (!allowedOrigins.has(origin)) return [403, 'Origen no permitido'];
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') return null; // preflight carries no token
    if (open && origin) return null;
    return tokenOk(req, url) ? null : [401, 'Falta el token de mdview'];
  }

  const pairing = { code: null, expires: 0, attempts: 0 };

  async function handlePair(req, res, p) {
    if (req.method !== 'POST') return send(res, 405, { error: 'Método no permitido' });
    if (!token) return send(res, 404, { error: 'Emparejamiento no disponible' });
    if (p === '/api/pair') {
      pairing.code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
      pairing.expires = Date.now() + PAIR_TTL_MS;
      pairing.attempts = PAIR_ATTEMPTS;
      onPairCode(pairing.code, req.headers.origin, PAIR_TTL_MS);
      return send(res, 200, { ok: true, ttl: PAIR_TTL_MS });
    }
    let body;
    try {
      body = JSON.parse(await readBody(req, 1024));
    } catch {
      return send(res, 400, { error: 'JSON inválido' });
    }
    if (!pairing.code || Date.now() > pairing.expires) {
      pairing.code = null;
      return send(res, 410, { error: 'El código caducó; pide uno nuevo' });
    }
    const given = Buffer.from(String(body.code || '').replace(/\D/g, ''));
    const want = Buffer.from(pairing.code);
    if (given.length === want.length && crypto.timingSafeEqual(given, want)) {
      pairing.code = null;
      return send(res, 200, { token });
    }
    if (--pairing.attempts <= 0) {
      pairing.code = null;
      return send(res, 410, { error: 'Demasiados intentos; pide un código nuevo' });
    }
    return send(res, 403, { error: 'Código incorrecto', attempts: pairing.attempts });
  }

  function preflight(req, res) {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, PUT, POST',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      // Chrome's Private Network Access: a public site calling localhost.
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
    });
    res.end();
  }

  const server = http.createServer(async (req, res) => {
    // Reject DNS-rebinding style requests: only answer to our own host names.
    if (allowedHosts && !allowedHosts.has(req.headers.host)) {
      return send(res, 403, 'Forbidden host', 'text/plain');
    }
    const url = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(url.pathname);
    const all = url.searchParams.get('all') === '1';
    if (p.startsWith('/api/') || p.startsWith('/files/')) {
      const open = p === '/api/hello' || p === '/api/pair' || p === '/api/pair/confirm';
      const refused = checkAccess(req, res, url, open);
      if (refused) return send(res, refused[0], { error: refused[1] });
      if (req.method === 'OPTIONS') return preflight(req, res);
    }
    try {
      if (p === '/' || p === '/index.html') return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
      if (p === '/api/info') {
        const home = os.homedir();
        const display = root === home || root.startsWith(home + path.sep) ? '~' + root.slice(home.length) : root;
        return send(res, 200, { mdview: true, root, display, name: path.basename(root) || root, initial, ...listing(all) });
      }
      if (p === '/api/hello') {
        // Discovery for the web version: enough to tell instances apart; the
        // full path only to a paired page.
        const paired = tokenOk(req, url);
        return send(res, 200, { mdview: true, name: path.basename(root) || root, paired, ...(paired && { root }) });
      }
      if (p === '/api/pair' || p === '/api/pair/confirm') return await handlePair(req, res, p);
      if (p === '/api/file') return await handleApiFile(req, res, url);
      if (p === '/api/events') return handleEvents(req, res, all);
      if (p.startsWith('/vendor/')) {
        const target = VENDOR[p.slice('/vendor/'.length)];
        if (!target) return send(res, 404, 'Not found', 'text/plain');
        return serveFile(res, path.join(NODE_MODULES, target), 'max-age=86400');
      }
      if (p.startsWith('/files/')) {
        const abs = resolveSafe(p.slice('/files/'.length));
        if (!abs) return send(res, 403, 'Forbidden', 'text/plain');
        return serveFile(res, abs);
      }
      if (p.startsWith('/static/')) {
        const abs = path.resolve(PUBLIC_DIR, '.' + p.slice('/static'.length));
        if (!abs.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden', 'text/plain');
        return serveFile(res, abs);
      }
      send(res, 404, 'Not found', 'text/plain');
    } catch (err) {
      send(res, 500, { error: String(err && err.message || err) });
    }
  });

  async function start() {
    await scan();
  }

  function close() {
    for (const w of dirWatchers.values()) w.close();
    for (const res of clients.keys()) res.end();
    server.close();
  }

  return { server, start, close, root };
}

module.exports = { createServer, isMarkdown };
