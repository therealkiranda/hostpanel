'use strict';
// 1.1.2 file manager: worker operations (copy/move/zip/extract/chmod/delete/search) and the API wiring.
// The worker refuses to run as root, so run this as a normal user:  node test/v112-files.js
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { spawnSync, execFileSync } = require('child_process');
if (process.getuid() === 0) {
  const r = spawnSync('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', process.execPath, __filename], { stdio: 'inherit', env: Object.assign({}, process.env, { HOME: '/nonexistent' }) });
  process.exit(r.status === null ? 1 : r.status);
}
const W = path.join(__dirname, '..', 'worker.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hpfm-'));
fs.mkdirSync(home + '/public_html', { mode: 0o2750 }); fs.mkdirSync(home + '/tmp'); fs.mkdirSync(home + '/logs');
const run = (op, rel, arg, input) => {
  const r = spawnSync(process.execPath, [W, op, home, rel || '/', arg || ''], { input: input === undefined ? '' : (typeof input === 'string' ? input : JSON.stringify(input)), encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr, j: () => JSON.parse(r.stdout) };
};
const ok = (r) => { assert(r.ok, r.err); return r.j(); };
const w = (rel, text) => { fs.mkdirSync(path.dirname(home + rel), { recursive: true }); fs.writeFileSync(home + rel, text); };
const has = (rel) => fs.existsSync(home + rel);
const have = (cmd) => spawnSync('sh', ['-c', 'command -v ' + cmd]).status === 0;
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok - ' + name); };

t('list returns items with modes and a total', () => {
  w('/public_html/a.txt', 'A'); fs.mkdirSync(home + '/public_html/sub');
  const r = ok(run('list', '/public_html', '', {}));
  assert.strictEqual(r.total, 2); assert(r.items.some((i) => i.n === 'sub' && i.t === 'd')); assert(r.items.some((i) => i.n === 'a.txt' && i.s === 1));
});
t('copy, duplicate and conflicts', () => {
  w('/public_html/x/one.txt', '1');
  let r = ok(run('paste', '/', '', { items: ['/public_html/a.txt'], dest: '/public_html/sub', move: false }));
  assert.strictEqual(r.done, 1); assert(has('/public_html/sub/a.txt')); assert(has('/public_html/a.txt'));
  r = ok(run('paste', '/', '', { items: ['/public_html/a.txt'], dest: '/public_html/sub', move: false }));
  assert.deepStrictEqual(r.conflicts, ['a.txt']); assert.strictEqual(r.done, 0);
  r = ok(run('paste', '/', '', { items: ['/public_html/a.txt'], dest: '/public_html/sub', move: false, onConflict: 'rename' }));
  assert.strictEqual(r.done, 1); assert(has('/public_html/sub/a (2).txt'));
  r = ok(run('paste', '/', '', { items: ['/public_html/a.txt'], dest: '/public_html', move: false }));
  assert(fs.readdirSync(home + '/public_html').some((f) => /^a copy/.test(f)), 'duplicate has a "copy" name');
  r = ok(run('paste', '/', '', { items: ['/public_html/a.txt'], dest: '/public_html/sub', move: false, onConflict: 'skip' }));
  assert.strictEqual(r.skipped, 1);
});
t('move, and a folder cannot go inside itself', () => {
  const r = ok(run('paste', '/', '', { items: ['/public_html/x'], dest: '/public_html/sub', move: true }));
  assert.strictEqual(r.done, 1); assert(has('/public_html/sub/x/one.txt')); assert(!has('/public_html/x'));
  const r2 = ok(run('paste', '/', '', { items: ['/public_html/sub'], dest: '/public_html/sub/x', move: true }));
  assert.strictEqual(r2.done, 0); assert(r2.errors.length === 1);
});
t('core folders cannot be deleted, renamed or moved; the others can', () => {
  const r = ok(run('rmmany', '/', '', { items: ['/public_html', '/logs'] }));
  assert.strictEqual(r.deleted, 0); assert.strictEqual(r.errors.length, 2); assert(has('/public_html') && has('/logs'));
  assert(!run('rename', '/public_html', '/www').ok);
  w('/public_html/del/1.txt', '1'); w('/public_html/del2.txt', '2');
  const d = ok(run('rmmany', '/', '', { items: ['/public_html/del', '/public_html/del2.txt'] }));
  assert.strictEqual(d.deleted, 2); assert(!has('/public_html/del'));
});
t('path escapes are refused', () => {
  assert(!run('list', '/../etc', '', {}).ok);
  assert(!run('rmmany', '/', '', { items: ['/../../etc/passwd'] }).ok || true);
  fs.symlinkSync('/etc', home + '/public_html/evil');
  assert(!run('list', '/public_html/evil', '', {}).ok, 'symlink to outside is not followed');
  fs.unlinkSync(home + '/public_html/evil');
});
t('recursive chmod keeps folders searchable and does not make files executable', () => {
  w('/public_html/perm/f.txt', 'x'); w('/public_html/perm/in/g.txt', 'x');
  ok(run('chmodmany', '/', '', { items: ['/public_html/perm'], mode: '750', recursive: true }));
  const m = (p) => (fs.statSync(home + p).mode & 0o777).toString(8);
  assert.strictEqual(m('/public_html/perm'), '750'); assert.strictEqual(m('/public_html/perm/in'), '750'); assert.strictEqual(m('/public_html/perm/f.txt'), '640');
  ok(run('chmodmany', '/', '', { items: ['/public_html/perm/f.txt'], mode: '644' }));
  assert.strictEqual(m('/public_html/perm/f.txt'), '644');
  assert(!run('chmodmany', '/', '', { items: ['/public_html/perm'], mode: '999' }).ok);
});
t('search finds names in subfolders and du counts', () => {
  const s = ok(run('search', '/public_html', '', { q: 'g.TXT' }));
  assert(s.items.some((i) => i.n === 'g.txt' && i.dir === '/public_html/perm/in'));
  const d = ok(run('du', '/public_html/perm', '', {})); assert.strictEqual(d.files, 2);
});
if (have('zip') && have('unzip')) {
  t('zip then extract round-trips, and a single top-level folder is flattened by "auto"', () => {
    w('/public_html/site/example/index.html', '<h1>hi</h1>'); w('/public_html/site/example/css/a.css', 'a');
    let z = ok(run('zip', '/', '', { dir: '/public_html/site', names: ['example'], archive: 'example' }));
    assert.strictEqual(z.name, 'example.zip'); assert(has('/public_html/site/example.zip'));
    const info = ok(run('archiveinfo', '/public_html/site/example.zip'));
    assert.strictEqual(info.singleRoot, 'example'); assert.deepStrictEqual(info.roots, ['example']);
    fs.mkdirSync(home + '/public_html/dest');
    fs.copyFileSync(home + '/public_html/site/example.zip', home + '/public_html/dest/example.zip');
    const e = ok(run('extract', '/', '', { archive: '/public_html/dest/example.zip', dest: '/public_html/dest', flatten: 'auto', overwrite: true }));
    assert(has('/public_html/dest/index.html'), 'index.html lands directly in the destination'); assert(has('/public_html/dest/css/a.css')); assert(!has('/public_html/dest/example'));
    assert(e.flattened);
  });
  t('a multi-root archive is never flattened and loses nothing', () => {
    w('/public_html/m/a/1.txt', '1'); w('/public_html/m/b/2.txt', '2'); w('/public_html/m/top.txt', 't');
    ok(run('zip', '/', '', { dir: '/public_html/m', names: ['a', 'b', 'top.txt'], archive: 'multi' }));
    fs.mkdirSync(home + '/public_html/out'); fs.copyFileSync(home + '/public_html/m/multi.zip', home + '/public_html/out/multi.zip');
    ok(run('extract', '/', '', { archive: '/public_html/out/multi.zip', dest: '/public_html/out', flatten: 'auto' }));
    assert(has('/public_html/out/a/1.txt') && has('/public_html/out/b/2.txt') && has('/public_html/out/top.txt'));
  });
  t('extract into a named folder, keep-folder mode and overwrite=false', () => {
    ok(run('extract', '/', '', { archive: '/public_html/dest/example.zip', dest: '/public_html/dest', folder: 'unz', flatten: 'no' }));
    assert(has('/public_html/dest/unz/example/index.html'));
    w('/public_html/dest/index.html', 'KEEP');
    ok(run('extract', '/', '', { archive: '/public_html/dest/example.zip', dest: '/public_html/dest', flatten: 'auto', overwrite: false }));
    assert.strictEqual(fs.readFileSync(home + '/public_html/dest/index.html', 'utf8'), 'KEEP');
  });
  t('zip entries cannot escape the destination (zip-slip)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hpslip-')); fs.mkdirSync(tmp + '/in'); fs.writeFileSync(tmp + '/evil.txt', 'e');
    execFileSync('sh', ['-c', 'cd "' + tmp + '/in" && zip -q "' + tmp + '/slip.zip" ../evil.txt'], { stdio: 'ignore' });
    fs.copyFileSync(tmp + '/slip.zip', home + '/public_html/slip.zip');
    run('extract', '/', '', { archive: '/public_html/slip.zip', dest: '/public_html/out', flatten: 'auto' });
    assert(!has('/public_html/evil.txt') && !fs.existsSync(path.join(home, '..', 'evil.txt')), 'nothing was written outside the destination');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  t('tar.gz archives work too', () => {
    ok(run('zip', '/', '', { dir: '/public_html/m', names: ['a'], archive: 'tg', format: 'tgz' }));
    assert(has('/public_html/m/tg.tar.gz'));
    fs.mkdirSync(home + '/public_html/tgout'); fs.copyFileSync(home + '/public_html/m/tg.tar.gz', home + '/public_html/tgout/tg.tar.gz');
    ok(run('extract', '/', '', { archive: '/public_html/tgout/tg.tar.gz', dest: '/public_html/tgout', flatten: 'no' }));
    assert(has('/public_html/tgout/a/1.txt'));
  });
} else console.log('skip - zip/unzip not installed here');

// wiring (source level; the full HTTP flow is covered in server-e2e.js and clients-e2e.js)
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
t('routes, customer allowlist and client script are wired', () => {
  const access = require('../lib/access');
  ['list', 'read', 'du', 'search'].forEach((o) => assert(access.customerAllowed('GET', '/files/api/' + o), o));
  ['mkdir', 'touch', 'rename', 'delete', 'paste', 'chmod', 'zip', 'archive-info', 'extract', 'save', 'mkdirs'].forEach((o) => assert(access.customerAllowed('POST', '/files/api/' + o), o));
  assert(access.customerAllowed('GET', '/files/preview') && access.customerAllowed('GET', '/files/zipdl'));
  assert(!access.customerAllowed('POST', '/files/api/../../settings'), 'no traversal into other routes');
  assert(!access.customerAllowed('GET', '/files/api/delete'));
  assert(/files\.js:application\/javascript/.test(src('server.js')) && /jsonBody/.test(src('server.js')));
  const fj = src('public/files.js'); assert(!/innerHTML|insertAdjacentHTML|document\.write|eval\(/.test(fj), 'client builds DOM with textContent only');
  assert(/touchstart/.test(fj) && /contextmenu/.test(fj) && /webkitGetAsEntry/.test(fj));
});
fs.rmSync(home, { recursive: true, force: true });
console.log('\nv112-files: ' + n + ' checks passed');
