'use strict';
// File manager (1.1.2): the page shell, a JSON API and the streaming helpers (preview, folder download).
// Every operation runs worker.js as the website's own Linux user; this module only validates and forwards.
// Customers reach it through the allowlist in lib/access.js and may only touch websites they own (mySite).
const path = require('path');
const { spawn } = require('child_process');

const IMAGES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' };
const CONFLICT = ['replace', 'rename', 'skip'];

module.exports = function registerFiles(d) {
  const { app, auth, page, csrf, esc, q, c, load, audit, sys, mySite, fm, fmOpts, WORKER, normRel, okName, tmpName, errMsg } = d;
  const LONG = { timeoutMs: 900000 };
  const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
  const relList = (v, max) => { if (!Array.isArray(v) || !v.length || v.length > (max || 2000)) throw new Error('Nothing is selected'); return v.map((x) => normRel(x)); };
  const nameList = (v, max) => { if (!Array.isArray(v) || !v.length || v.length > (max || 2000)) throw new Error('Nothing is selected'); return v.map((x) => okName(x)); };
  const json = (t) => { try { return JSON.parse(t); } catch (e) { throw new Error('Unexpected answer from the file worker'); } };

  // one wrapper for every API route: ownership check, JSON in/out, audit trail for changes
  const route = (method, name, fn, action) => app[method]('/files/api/' + name, auth, async (req, res) => {
    let s = null, detail = '';
    try {
      s = mySite(req, load(), String(req.query.site || ''));
      const r = await fn(s, method === 'get' ? {} : body(req), req);
      if (action) { detail = s.domain + (r && r.audit ? ':' + r.audit : ''); audit(req, action, detail); }
      if (r && r.audit) delete r.audit;
      res.json(Object.assign({ ok: true }, r));
    } catch (e) {
      if (action) audit(req, action + ' FAILED', (s ? s.domain : '') + ':' + String(e && e.message || '').slice(0, 80));
      res.status((e && e.status) || 400).json({ error: errMsg(e) });
    }
  });

  route('get', 'list', async (s, b, req) => {
    const rel = normRel(req.query.p), r = json(await fm(s, 'list', rel, '', '{}'));
    return { path: rel, items: r.items, total: r.total, truncated: r.truncated };
  });
  route('get', 'read', async (s, b, req) => {
    const rel = normRel(req.query.p), r = json(await fm(s, 'read', rel));
    return { path: rel, content: r.c, size: r.s, mtime: r.m, mode: r.p };
  });
  route('get', 'du', async (s, b, req) => json(await fm(s, 'du', normRel(req.query.p), '', '{}', LONG)));
  route('get', 'search', async (s, b, req) => {
    const text = String(req.query.q || '').trim();
    if (!text || text.length > 100) throw new Error('Type something to search for');
    return json(await fm(s, 'search', normRel(req.query.p), '', JSON.stringify({ q: text })));
  });

  route('post', 'mkdir', async (s, b) => { const t = path.posix.join(normRel(b.p), okName(b.name)); await fm(s, 'mkdir', t); return { audit: t }; }, 'FILE_MKDIR');
  route('post', 'touch', async (s, b) => { const t = path.posix.join(normRel(b.p), okName(b.name)); await fm(s, 'touch', t); return { audit: t }; }, 'FILE_TOUCH');
  route('post', 'mkdirs', async (s, b) => {
    const dirs = relList(b.dirs, 2000); await fm(s, 'mkdirs', '/', '', JSON.stringify({ dirs })); return {};
  });
  route('post', 'rename', async (s, b) => {
    const dir = normRel(b.p), from = path.posix.join(dir, okName(b.name)), to = path.posix.join(dir, okName(b.to));
    await fm(s, 'rename', from, to); return { audit: from + ' -> ' + to };
  }, 'FILE_RENAME');
  route('post', 'delete', async (s, b) => {
    const dir = normRel(b.p), items = nameList(b.names).map((n) => path.posix.join(dir, n));
    const r = json(await fm(s, 'rmmany', '/', '', JSON.stringify({ items }), LONG));
    return { deleted: r.deleted, errors: r.errors, audit: dir + ' (' + r.deleted + ')' };
  }, 'FILE_DELETE');
  route('post', 'paste', async (s, b) => {
    const items = relList(b.paths), dest = normRel(b.dest), move = !!b.move;
    const onConflict = CONFLICT.includes(b.onConflict) ? b.onConflict : 'fail';
    if (!move) sys.requireDisk(s.home, 95, 'the copy');
    const r = json(await fm(s, 'paste', '/', '', JSON.stringify({ items, dest, move, onConflict }), LONG));
    r.audit = (move ? 'move' : 'copy') + ' ' + r.done + ' to ' + dest;
    return r;
  }, 'FILE_PASTE');
  route('post', 'chmod', async (s, b) => {
    const items = relList(b.paths), mode = String(b.mode || '').trim();
    if (!/^[0-7]{3}$/.test(mode)) throw new Error('The mode must be three octal digits, for example 644');
    const r = json(await fm(s, 'chmodmany', '/', '', JSON.stringify({ items, mode, recursive: !!b.recursive }), LONG));
    return { changed: r.changed, audit: mode + (b.recursive ? ' recursive' : '') + ' x' + items.length };
  }, 'FILE_CHMOD');
  route('post', 'zip', async (s, b) => {
    const dir = normRel(b.p), names = nameList(b.names);
    sys.requireDisk(s.home, 95, 'the archive');
    const r = json(await fm(s, 'zip', '/', '', JSON.stringify({ dir, names, archive: String(b.archive || ''), format: b.format === 'tgz' ? 'tgz' : 'zip' }), LONG));
    return { name: r.name, audit: path.posix.join(dir, r.name) };
  }, 'FILE_ZIP');
  route('post', 'archive-info', async (s, b) => json(await fm(s, 'archiveinfo', normRel(b.path))));
  route('post', 'extract', async (s, b) => {
    const archive = normRel(b.path), dest = b.dest ? normRel(b.dest) : path.posix.dirname(archive);
    sys.requireDisk(s.home, 95, 'the extraction');
    const r = json(await fm(s, 'extract', '/', '', JSON.stringify({ archive, dest, folder: b.folder ? okName(b.folder) : '', flatten: ['yes', 'no', 'auto'].includes(b.flatten) ? b.flatten : 'auto', overwrite: b.overwrite !== false }), LONG));
    r.audit = archive + ' -> ' + dest;
    return r;
  }, 'FILE_EXTRACT');
  route('post', 'save', async (s, b) => {
    const rel = normRel(b.p), text = String(b.content === undefined ? '' : b.content).replace(/\r\n/g, '\n');
    if (Buffer.byteLength(text) > 1048576) throw new Error('File too large (max 1 MB)');
    if (b.mtime) { const st = json(await fm(s, 'stat', rel)); if (st.m && st.m !== b.mtime) { const e = new Error('This file was changed by someone else after you opened it. Copy your text, reload the file and save again.'); e.status = 409; throw e; } }
    await fm(s, 'put', rel, tmpName(), text);
    const st = json(await fm(s, 'stat', rel));
    return { mtime: st.m, size: st.s, audit: rel };
  }, 'FILE_SAVE');

  // images only, with their own content type; the panel never serves other user files inline
  app.get('/files/preview', auth, async (req, res) => {
    try {
      const s = mySite(req, load(), String(req.query.site || '')), rel = normRel(req.query.p);
      const type = IMAGES[path.posix.extname(rel).slice(1).toLowerCase()];
      if (!type) throw new Error('Not an image');
      const st = json(await fm(s, 'stat', rel));
      if (st.t !== 'f' || st.s > 30 * 1048576) throw new Error('Not previewable');
      res.set({ 'Content-Type': type, 'Content-Length': st.s, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=30' });
      const child = spawn(process.execPath, [WORKER, 'cat', s.home, rel, ''], Object.assign({ stdio: ['ignore', 'pipe', 'ignore'] }, fmOpts(s)));
      child.stdout.pipe(res);
      res.on('close', () => { try { child.kill('SIGKILL'); } catch (e) {} });
    } catch (e) { res.status(400).send(esc(errMsg(e))); }
  });

  // a ZIP of a folder or of several items, streamed while it is made (nothing is stored on the server)
  app.get('/files/zipdl', auth, (req, res) => {
    let s, dir, names;
    try {
      s = mySite(req, load(), String(req.query.site || '')); dir = normRel(req.query.p);
      names = JSON.parse(String(req.query.n || '[]'));
      names = nameList(names, 500);
    } catch (e) { return res.status(400).send(esc(errMsg(e))); }
    const base = (names.length === 1 ? names[0] : (path.posix.basename(dir) || s.domain)).replace(/[^\w.\- ]+/g, '_') || 'download';
    const child = spawn(process.execPath, [WORKER, 'zipstream', s.home, '/', ''], Object.assign({ stdio: ['pipe', 'pipe', 'pipe'] }, fmOpts(s)));
    let started = false, err = '';
    child.stderr.on('data', (x) => { if (err.length < 400) err += x; });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ dir, names }));
    child.stdout.on('data', (b) => {
      if (!started) { started = true; res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="' + base + '.zip"; filename*=UTF-8\'\'' + encodeURIComponent(base + '.zip'), 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'no-store' }); audit(req, 'FILE_ZIP_DOWNLOAD', s.domain + ':' + dir); }
      if (!res.write(b)) { child.stdout.pause(); res.once('drain', () => child.stdout.resume()); }
    });
    child.on('close', () => { if (started) return res.end(); res.status(400).send(esc(err.trim() || 'Could not create the ZIP')); });
    res.on('close', () => { try { child.kill('SIGKILL'); } catch (e) {} });
  });

  // the page itself: a small shell, everything else is drawn by /files.js from the API above
  return {
    shell(req, res, s, rel) {
      const html = '<div id="fm" class="fm2" data-site="' + esc(s.domain) + '" data-csrf="' + esc(req.session.csrf) + '" data-start="' + esc(rel) + '" data-manage="/sites/manage?' + q({ domain: s.domain }) + '">' +
        '<noscript><div class="flash err">The file manager needs JavaScript. Please enable it, or use SFTP / SSH to manage the files.</div></noscript>' +
        '<div class="fm2-boot muted">Loading files&hellip;</div></div>' +
        '<p class="muted fm2-tip">Tip: right-click (or press and hold on a phone) a file or folder for its menu. Drag files from your computer onto the list to upload them, and drag items onto a folder to move them. When a ZIP contains one top-level folder, HostPanel asks whether it automatically moves its contents up one level so <span class="mono">index.html</span> lands where you extract.</p>';
      page(req, res, 'Files: ' + s.domain, html, { head: '<script src="/files.js?v=' + c.VERSION + '" defer></script>' });
    }
  };
};
