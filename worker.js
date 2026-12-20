'use strict';
// File-manager worker. Always executed AS the site's Linux user, never as root.
// Usage: worker.js <op> <home> <relative-path> [arg]      (batch operations read a JSON request from stdin)
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
process.umask(0o027); // new files 640, new dirs 750 (group www-data can read, other sites cannot)
const [, , op, home, rel0, arg] = process.argv;
const fail = (m) => { process.stderr.write(String(m) + '\n'); process.exit(1); };
const out = (o) => process.stdout.write(JSON.stringify(o));
if (process.getuid() === 0) fail('Refusing to run as root');
try { if (process.getgroups().includes(0)) fail('Refusing to run with root group'); } catch (e) {}
if (!home || !path.isAbsolute(home)) fail('Bad home');
let realHome;
try { realHome = fs.realpathSync(home); } catch (e) { fail('Home not found'); }

// Lexical check first, then a realpath check on the deepest existing parent so a symlink inside the
// site cannot point the file manager at another place (defence in depth; filesystem permissions still apply).
const inside = (p) => p === realHome || p.startsWith(realHome + '/');
const res = (rel, followFinal) => {
  const full = path.resolve(home, '.' + path.posix.normalize('/' + String(rel || '')));
  if (full !== home && !full.startsWith(home + '/')) fail('Path outside home');
  let probe = followFinal || full === home ? full : path.dirname(full);
  for (;;) {
    try { const rp = fs.realpathSync(probe); if (!inside(rp)) fail('Path escapes the site folder (symlink)'); break; }
    catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') fail(e.message); const up = path.dirname(probe); if (up === probe) break; probe = up; }
  }
  return full;
};
const MAXREAD = 1024 * 1024;
const BATCH_OPS = ['paste', 'rmmany', 'chmodmany', 'zip', 'zipstream', 'extract', 'archiveinfo', 'mkdirs', 'search', 'du', 'list'];
// list/du/search read a folder, so their target is followed (and checked); the others take their paths from the request body
const PATHLESS = BATCH_OPS.filter((x) => !['list', 'du', 'search'].includes(x));
const full = res(rel0, op !== 'rm' && op !== 'rename' && !PATHLESS.includes(op));
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const WEB = path.join(home, 'public_html');
const CORE = ['/public_html', '/tmp', '/logs', '/.ssh', '/.local'].map((x) => path.join(home, x));
const isCore = (p) => p === home || CORE.includes(p);
const goodName = (n) => typeof n === 'string' && n && n !== '.' && n !== '..' && !/[\/\0]/.test(n) && n.length <= 255 && !/^\.hp-/.test(n);
const exists = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };
const readJson = () => { try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch (e) { return fail('Bad request'); } };
const rnd = () => crypto.randomBytes(5).toString('hex');
const modeStr = (m) => (m & 0o777).toString(8).padStart(3, '0');
const toRel = (p) => '/' + path.relative(home, p).split(path.sep).join('/');

// Files that a web server (group www-data) must be able to read: add group read (and group search on folders) below public_html.
function fixPerms(p, depth) {
  if (!(p === WEB || p.startsWith(WEB + '/')) || (depth || 0) > 64) return;
  let st; try { st = fs.lstatSync(p); } catch (e) { return; }
  if (st.isSymbolicLink()) return;
  try {
    if (st.isDirectory()) {
      if ((st.mode & 0o050) !== 0o050) fs.chmodSync(p, st.mode | 0o050);
      for (const n of fs.readdirSync(p)) fixPerms(path.join(p, n), (depth || 0) + 1);
    } else if (st.isFile() && (st.mode & 0o040) === 0) fs.chmodSync(p, st.mode | 0o040);
  } catch (e) {}
}
// Copy a tree without following or recreating symlinks (they are skipped), with sane limits.
function copyTree(src, dst, ctx, depth) {
  if ((depth || 0) > 64) throw new Error('Folder is nested too deeply');
  if (++ctx.n > 300000) throw new Error('Too many files to copy in one go');
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) { ctx.skipped++; return; }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { mode: 0o750 });
    for (const n of fs.readdirSync(src)) copyTree(path.join(src, n), path.join(dst, n), ctx, (depth || 0) + 1);
    try { fs.chmodSync(dst, (st.mode & 0o777) | 0o700); } catch (e) {}
  } else if (st.isFile()) {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    try { fs.chmodSync(dst, (st.mode & 0o777) | 0o600); fs.utimesSync(dst, st.atime, st.mtime); } catch (e) {}
  } else ctx.skipped++;
}
// "name.txt" -> "name (2).txt", "a.tar.gz" -> "a (2).tar.gz"; with suffix " copy" -> "name copy.txt", "name copy 2.txt"
function uniqueName(dir, name, suffix) {
  const m = /^(.*?)((?:\.tar)?\.[A-Za-z0-9]{1,8})$/.exec(name);
  const base = m && m[1] ? m[1] : name, ext = m && m[1] ? m[2] : '';
  for (let i = 1; i < 10000; i++) {
    const cand = suffix ? base + suffix + (i > 1 ? ' ' + i : '') + ext : base + ' (' + (i + 1) + ')' + ext;
    if (!exists(path.join(dir, cand))) return cand;
  }
  throw new Error('Could not find a free name');
}
function moveItem(src, target) {
  const st = fs.lstatSync(src), dg = fs.statSync(path.dirname(target)).gid;
  // Renaming keeps the file's group. When the group differs from the destination folder's group (a file moved in from
  // the private tmp folder into public_html, say) the web server could not read it, so copy it instead: a new file gets the
  // destination's group.
  if (st.gid === dg) { try { fs.renameSync(src, target); return; } catch (e) { if (e.code !== 'EXDEV') throw e; } }
  copyTree(src, target, { n: 0, skipped: 0 }, 0);
  fs.rmSync(src, { recursive: true, force: true });
}
// move the children of one folder into another (existing folders are merged)
function mergeInto(from, to, overwrite, keep, stats) {
  for (const name of fs.readdirSync(from)) {
    const a = path.join(from, name), b = path.join(to, name);
    if (b === keep) { stats.skipped++; continue; }
    if (!exists(b)) { fs.renameSync(a, b); stats.moved++; fixPerms(b); continue; }
    const ad = fs.lstatSync(a).isDirectory(), bd = fs.lstatSync(b).isDirectory();
    if (ad && bd) { mergeInto(a, b, overwrite, keep, stats); continue; }
    if (!overwrite || isCore(b)) { stats.skipped++; continue; }
    fs.rmSync(b, { recursive: true, force: true }); fs.renameSync(a, b); stats.moved++; fixPerms(b);
  }
}

/* ---------- archives ---------- */
function archiveKind(name) {
  const n = String(name).toLowerCase();
  if (/\.zip$/.test(n)) return 'zip';
  if (/\.(tar\.gz|tgz)$/.test(n)) return 'tgz';
  if (/\.(tar\.bz2|tbz2|tbz)$/.test(n)) return 'tbz';
  if (/\.(tar\.xz|txz)$/.test(n)) return 'txz';
  if (/\.tar$/.test(n)) return 'tar';
  return null;
}
function listArchive(file, kind) {
  const o = { encoding: 'utf8', maxBuffer: 128 * 1048576, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 };
  const raw = kind === 'zip' ? cp.execFileSync('unzip', ['-Z1', file], o) : cp.execFileSync('tar', ['-tf', file], o);
  const entries = raw.split(/\r?\n/).filter(Boolean);
  if (!entries.length) fail('The archive is empty');
  if (entries.length > 200000) fail('The archive contains too many entries');
  for (const name of entries) {
    const n = name.replace(/\\/g, '/');
    if (n.startsWith('/') || n.split('/').some((x) => x === '..')) fail('The archive contains an unsafe path');
  }
  return entries;
}
const junk = (n) => /^__MACOSX(\/|$)/.test(n) || /(^|\/)\.DS_Store$/.test(n) || /(^|\/)\._[^/]*$/.test(n);
function archiveShape(entries) {
  const real = entries.map((x) => x.replace(/\\/g, '/')).filter((x) => !junk(x));
  const roots = Array.from(new Set(real.map((x) => x.split('/')[0]).filter(Boolean)));
  const hasRootFiles = real.some((x) => !x.includes('/'));
  return { count: real.length, roots: roots.slice(0, 50), singleRoot: roots.length === 1 && !hasRootFiles && real.some((x) => x.startsWith(roots[0] + '/')) ? roots[0] : null, hasRootFiles };
}
function stripLinks(dir, depth) {
  if (depth > 32) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) { let t = ''; try { t = fs.realpathSync(p); } catch (x) {} if (!t || !inside(t)) fs.unlinkSync(p); }
    else if (e.isDirectory()) stripLinks(p, depth + 1);
  }
}
function dropJunk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.name === '__MACOSX' || e.name === '.DS_Store' || /^\._/.test(e.name)) { fs.rmSync(p, { recursive: true, force: true }); continue; }
    if (e.isDirectory() && !e.isSymbolicLink()) dropJunk(p);
  }
}
function extractArchive(archive, destDir, flatten, overwrite) {
  const kind = archiveKind(archive);
  if (!kind) fail('Unsupported archive type (use .zip, .tar, .tar.gz, .tgz, .tar.bz2 or .tar.xz)');
  if (!fs.statSync(archive).isFile()) fail('Not a file');
  const shape = archiveShape(listArchive(archive, kind));
  const temp = fs.mkdtempSync(path.join(destDir, '.hp-extract-'));
  try {
    if (kind === 'zip') {
      const r = cp.spawnSync('unzip', ['-o', '-q', archive, '-d', temp], { stdio: 'pipe', timeout: 900000, encoding: 'utf8' });
      if (r.error) fail(r.error.message);
      if (r.status !== 0 && r.status !== 1) fail((r.stderr || 'unzip failed').trim().slice(0, 400)); // 1 = warnings only
    } else {
      const r = cp.spawnSync('tar', ['-xf', archive, '-C', temp, '--no-same-owner', '--no-same-permissions'], { stdio: 'pipe', timeout: 900000, encoding: 'utf8' });
      if (r.error) fail(r.error.message);
      if (r.status !== 0) fail((r.stderr || 'tar failed').trim().slice(0, 400));
    }
    stripLinks(temp, 0); dropJunk(temp);
    const flat = (flatten === 'yes' || flatten === 'auto') && shape.singleRoot && isDir(path.join(temp, shape.singleRoot));
    const stats = { moved: 0, skipped: 0 };
    mergeInto(flat ? path.join(temp, shape.singleRoot) : temp, destDir, overwrite !== false, archive, stats);
    return { ok: 1, flattened: !!flat, root: shape.singleRoot, moved: stats.moved, skipped: stats.skipped };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

try {
  switch (op) {
    case 'ls': {
      if (!fs.statSync(full).isDirectory()) fail('Not a directory');
      const items = fs.readdirSync(full, { withFileTypes: true }).slice(0, 3000).map((e) => {
        let s; try { s = fs.lstatSync(path.join(full, e.name)); } catch (x) { return null; }
        return { n: e.name, t: s.isDirectory() ? 'd' : (s.isSymbolicLink() ? 'l' : 'f'), s: s.size, m: Math.floor(s.mtimeMs / 1000), p: (s.mode & 0o777).toString(8) };
      }).filter(Boolean);
      out(items); break;
    }
    case 'list': { // the file manager listing: a bounded, richer version of "ls"
      readJson();
      if (!fs.statSync(full).isDirectory()) fail('Not a directory');
      const names = fs.readdirSync(full), items = [];
      for (const n of names.slice(0, 5000)) {
        let s; try { s = fs.lstatSync(path.join(full, n)); } catch (x) { continue; }
        const it = { n, t: s.isDirectory() ? 'd' : (s.isSymbolicLink() ? 'l' : 'f'), s: s.size, m: Math.floor(s.mtimeMs / 1000), p: modeStr(s.mode) };
        if (it.t === 'l') { try { const rp = fs.realpathSync(path.join(full, n)); if (inside(rp)) { it.ld = fs.statSync(rp).isDirectory(); it.lt = toRel(rp); } } catch (x) {} }
        items.push(it);
      }
      out({ items, total: names.length, truncated: names.length > 5000 }); break;
    }
    case 'stat': { const s = fs.statSync(full); out({ t: s.isDirectory() ? 'd' : (s.isFile() ? 'f' : 'o'), s: s.size, m: Math.floor(s.mtimeMs / 1000) }); break; }
    case 'read': {
      const s = fs.statSync(full);
      if (!s.isFile()) fail('Not a file');
      if (s.size > MAXREAD) fail('File too large to edit (max 1 MB) - download it instead');
      const b = fs.readFileSync(full);
      if (b.includes(0)) fail('Binary file - download it instead');
      out({ c: b.toString('utf8'), s: s.size, m: Math.floor(s.mtimeMs / 1000), p: modeStr(s.mode) }); break;
    }
    case 'put': {
      if (!/^\.hp-up-[a-f0-9]+$/.test(arg || '')) fail('Bad temp name');
      try { if (fs.statSync(full).isDirectory()) fail('Target is a directory'); } catch (e) { if (e.code !== 'ENOENT') fail(e.message); }
      const tmp = path.join(path.dirname(full), arg);
      res(path.relative(home, tmp), false);
      let keepMode = null; try { keepMode = fs.statSync(full).mode & 0o777; } catch (e) {}
      const ws = fs.createWriteStream(tmp, { flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode: 0o640 });
      ws.on('error', (e) => fail(e.message));
      process.stdin.on('error', (e) => { try { fs.unlinkSync(tmp); } catch (x) {} fail(e.message); });
      ws.on('finish', () => {
        try { if (keepMode !== null) fs.chmodSync(tmp, keepMode); fs.renameSync(tmp, full); out({ ok: 1 }); } catch (e) { try { fs.unlinkSync(tmp); } catch (x) {} fail(e.message); }
      });
      process.stdin.pipe(ws);
      break;
    }
    case 'cat': {
      if (!fs.statSync(full).isFile()) fail('Not a file');
      const rs = fs.createReadStream(full);
      rs.on('error', (e) => fail(e.message));
      rs.pipe(process.stdout);
      break;
    }
    case 'mkdir': { if (fs.existsSync(full)) fail('Already exists'); fs.mkdirSync(full, { mode: 0o750 }); out({ ok: 1 }); break; }
    case 'mkdirs': { // create several folders (and their parents) at once, for folder uploads
      const r = readJson(), list = Array.isArray(r.dirs) ? r.dirs.slice(0, 2000) : [];
      for (const d of list) { const p = res(d, false); if (isCore(p) && !exists(p)) fail('Not allowed'); fs.mkdirSync(p, { recursive: true, mode: 0o750 }); }
      out({ ok: 1, n: list.length }); break;
    }
    case 'touch': { fs.closeSync(fs.openSync(full, 'wx', 0o640)); out({ ok: 1 }); break; }
    case 'rename': {
      const dest = res(arg, false);
      if (full === home) fail('Refusing');
      if (isCore(full)) fail('Refusing to rename a core folder');
      if (fs.existsSync(dest)) fail('Target already exists');
      fs.renameSync(full, dest); out({ ok: 1 }); break;
    }
    case 'rm': {
      if (full === home) fail('Refusing to delete home');
      if (['/public_html', '/tmp', '/logs'].some((x) => full === path.join(home, x))) fail('Refusing to delete a core folder');
      fs.rmSync(full, { recursive: true, force: true }); out({ ok: 1 }); break;
    }
    case 'rmmany': {
      const r = readJson(), list = Array.isArray(r.items) ? r.items.slice(0, 2000) : [];
      let n = 0; const errors = [];
      for (const rel of list) {
        try { const p = res(rel, false); if (isCore(p)) throw new Error(path.basename(p) + ' is a core folder and cannot be deleted'); if (!exists(p)) continue; fs.rmSync(p, { recursive: true, force: true }); n++; }
        catch (e) { errors.push(path.basename(String(rel)) + ': ' + e.message); }
      }
      out({ ok: 1, deleted: n, errors }); break;
    }
    case 'chmod': {
      if (!/^0?[0-7]{3}$/.test(arg || '')) fail('Mode must be 3 octal digits, e.g. 644');
      fs.chmodSync(full, parseInt(arg, 8)); out({ ok: 1 }); break;
    }
    case 'chmodmany': {
      const r = readJson();
      if (!/^[0-7]{3}$/.test(String(r.mode || ''))) fail('Mode must be 3 octal digits, e.g. 644');
      const mode = parseInt(r.mode, 8), list = Array.isArray(r.items) ? r.items.slice(0, 2000) : [];
      let n = 0;
      const apply = (p, top, depth) => {
        if (depth > 64 || n > 300000) return;
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) return; // chmod would follow it
        if (st.isDirectory()) {
          // folders keep search (x) wherever read (r) is given; files never gain execute from a recursive change
          fs.chmodSync(p, r.recursive ? (mode | ((mode & 0o444) >> 2)) : mode); n++;
          if (r.recursive) for (const e of fs.readdirSync(p)) apply(path.join(p, e), false, depth + 1);
        } else if (st.isFile()) { fs.chmodSync(p, r.recursive && !top ? (mode & 0o666) | (st.mode & mode & 0o111) : mode); n++; }
      };
      for (const rel of list) apply(res(rel, false), true, 0);
      out({ ok: 1, changed: n }); break;
    }
    case 'paste': { // copy or move items into a folder
      const r = readJson(), destDir = res(r.dest, true), list = Array.isArray(r.items) ? r.items.slice(0, 2000) : [];
      if (!isDir(destDir)) fail('The destination is not a folder');
      const o = { done: 0, skipped: 0, conflicts: [], errors: [], names: [] }, ctx = { n: 0, skipped: 0 };
      for (const rel of list) {
        let src; try { src = res(rel, false); } catch (e) { continue; }
        const name = path.basename(src);
        try {
          const st = fs.lstatSync(src);
          if (isCore(src)) throw new Error(name + ' is a core folder');
          if (st.isDirectory() && (destDir === src || destDir.startsWith(src + '/'))) throw new Error('A folder cannot be put inside itself');
          let target = path.join(destDir, name);
          if (target === src) {
            if (r.move) { o.skipped++; continue; }
            target = path.join(destDir, uniqueName(destDir, name, ' copy')); // duplicate
          } else if (exists(target)) {
            if (r.onConflict === 'replace') { if (isCore(target) || src.startsWith(target + '/')) throw new Error('Cannot replace ' + name); fs.rmSync(target, { recursive: true, force: true }); }
            else if (r.onConflict === 'rename') target = path.join(destDir, uniqueName(destDir, name));
            else if (r.onConflict === 'skip') { o.skipped++; continue; }
            else { o.conflicts.push(name); continue; }
          }
          if (r.move) moveItem(src, target); else copyTree(src, target, ctx, 0);
          fixPerms(target); o.done++; o.names.push(path.basename(target));
        } catch (e) { o.errors.push(name + ': ' + e.message); }
      }
      o.symlinksSkipped = ctx.skipped; out(o); break;
    }
    case 'zip': { // make an archive of items inside one folder
      const r = readJson(), dir = res(r.dir, true), names = Array.isArray(r.names) ? r.names.slice(0, 2000) : [];
      if (!isDir(dir)) fail('Not a folder');
      if (!names.length || !names.every(goodName)) fail('Nothing to compress');
      const fmt = r.format === 'tgz' ? 'tgz' : 'zip', ext = fmt === 'zip' ? '.zip' : '.tar.gz';
      let aname = String(r.archive || '').trim() || (names.length === 1 ? names[0] : 'archive');
      if (!goodName(aname)) fail('Invalid archive name');
      if (!aname.toLowerCase().endsWith(ext)) aname += ext;
      if (exists(path.join(dir, aname))) aname = uniqueName(dir, aname);
      const target = path.join(dir, aname), tmp = path.join(dir, '.hp-zip-' + rnd() + ext), rels = names.map((n) => './' + n);
      for (const n of names) if (!exists(path.join(dir, n))) fail(n + ' no longer exists');
      try {
        if (fmt === 'zip') {
          const z = cp.spawnSync('zip', ['-r', '-q', '-y', '-X', tmp, '--'].concat(rels), { cwd: dir, stdio: 'pipe', timeout: 900000, encoding: 'utf8' });
          if (z.error) fail(z.error.code === 'ENOENT' ? 'The "zip" program is not installed on this server (apt install zip). Use .tar.gz instead.' : z.error.message);
          if (z.status !== 0 && z.status !== 18) fail((z.stderr || z.stdout || 'zip failed').trim().slice(0, 400));
        } else {
          const t = cp.spawnSync('tar', ['-czf', tmp, '-C', dir, '--exclude=.hp-zip-*', '--'].concat(rels), { stdio: 'pipe', timeout: 900000, encoding: 'utf8' });
          if (t.error) fail(t.error.message);
          if (t.status !== 0 && t.status !== 1) fail((t.stderr || 'tar failed').trim().slice(0, 400));
        }
        fs.renameSync(tmp, target); fixPerms(target);
      } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
      out({ ok: 1, name: aname }); break;
    }
    case 'zipstream': { // stream a ZIP of items to stdout (download of folders / several files), nothing is written to disk
      const r = readJson(), dir = res(r.dir, true), names = Array.isArray(r.names) ? r.names.slice(0, 2000) : [];
      if (!isDir(dir) || !names.length || !names.every(goodName)) fail('Nothing to download');
      const z = cp.spawn('zip', ['-r', '-q', '-y', '-X', '-', '--'].concat(names.map((n) => './' + n)), { cwd: dir, stdio: ['ignore', 'inherit', 'pipe'] });
      let err = '';
      z.stderr.on('data', (x) => { if (err.length < 400) err += x; });
      z.on('error', (e) => fail(e.code === 'ENOENT' ? 'The "zip" program is not installed on this server' : e.message));
      z.on('close', (code) => process.exit(code === 0 || code === 18 ? 0 : (process.stderr.write(err), 1)));
      break;
    }
    case 'archiveinfo': {
      const kind = archiveKind(full);
      if (!kind) fail('Unsupported archive type');
      if (!fs.statSync(full).isFile()) fail('Not a file');
      out(Object.assign({ kind }, archiveShape(listArchive(full, kind)))); break;
    }
    case 'extract': {
      const r = readJson(), archive = res(r.archive, true);
      let dest = res(r.dest || path.posix.dirname(String(r.archive)), true);
      if (!isDir(dest)) fail('The destination is not a folder');
      if (r.folder) {
        if (!goodName(r.folder)) fail('Invalid folder name');
        const sub = path.join(dest, r.folder);
        try { if (fs.lstatSync(sub).isSymbolicLink()) fail('Invalid folder'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (!exists(sub)) fs.mkdirSync(sub, { mode: 0o750 });
        dest = res(toRel(sub), true);
      }
      out(extractArchive(archive, dest, r.flatten === 'no' ? 'no' : (r.flatten === 'yes' ? 'yes' : 'auto'), r.overwrite !== false)); break;
    }
    case 'unzip': { // legacy single-click "Extract": into the same folder, one top-level folder is flattened
      const r = extractArchive(full, path.dirname(full), 'auto', true);
      out({ ok: 1, flattened: r.flattened }); break;
    }
    case 'du': {
      readJson();
      let size = 0, files = 0, dirs = 0, partial = false; const t0 = Date.now(), stack = [full];
      while (stack.length) {
        if (Date.now() - t0 > 8000 || files + dirs > 300000) { partial = true; break; }
        const d = stack.pop();
        let st; try { st = fs.lstatSync(d); } catch (e) { continue; }
        if (st.isDirectory()) { dirs++; try { for (const n of fs.readdirSync(d)) stack.push(path.join(d, n)); } catch (e) {} }
        else { files++; size += st.size; }
      }
      out({ size, files, dirs, partial }); break;
    }
    case 'search': {
      const r = readJson(), q = String(r.q || '').toLowerCase().trim();
      if (!q) fail('Type something to search for');
      const hits = []; let scanned = 0, partial = false; const t0 = Date.now(), queue = [full];
      while (queue.length && hits.length < 300) {
        if (scanned > 150000 || Date.now() - t0 > 8000) { partial = true; break; }
        const d = queue.shift();
        let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
        for (const e of ents) {
          scanned++;
          const p = path.join(d, e.name);
          let st; try { st = fs.lstatSync(p); } catch (x) { continue; }
          if (e.name.toLowerCase().includes(q)) {
            hits.push({ n: e.name, t: st.isDirectory() ? 'd' : (st.isSymbolicLink() ? 'l' : 'f'), s: st.size, m: Math.floor(st.mtimeMs / 1000), p: modeStr(st.mode), dir: toRel(d) });
            if (hits.length >= 300) break;
          }
          if (st.isDirectory()) queue.push(p);
        }
      }
      out({ items: hits, partial }); break;
    }
    default: fail('Unknown operation');
  }
} catch (e) { fail(e.stderr ? String(e.stderr).trim() : e.message); }
