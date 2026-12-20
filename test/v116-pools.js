'use strict';
// 1.1.7: a website has exactly ONE PHP-FPM pool, in the PHP version assigned in the panel database.
// Everything runs in a temporary tree with fake systemctl / php-fpm / nginx: the real /etc/php and real services are never touched.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-pools-'));
Object.assign(process.env, { HP_BASE: T + '/base', HP_HOMES: T + '/homes', HP_NGINX: T + '/nginx', HP_LE: T + '/le', HP_NGLOG: T + '/nglog', HP_KEYS: T + '/keys', HP_PHP: T + '/php', HP_RUN: T + '/run' });
for (const d of ['base/data', 'base/backups', 'homes', 'nginx/sites-available', 'nginx/sites-enabled', 'nglog', 'keys', 'run', 'bin']) fs.mkdirSync(T + '/' + d, { recursive: true });
for (const v of ['8.3', '8.4', '8.5', '8.6']) fs.mkdirSync(T + '/php/' + v + '/fpm/pool.d', { recursive: true });
const log = T + '/cmd.log', FLAG = (n) => T + '/flag-' + n;
const stub = (n, body) => fs.writeFileSync(T + '/bin/' + n, '#!/bin/sh\n' + (body || '') + '\nexit 0\n', { mode: 0o755 });
for (const n of ['nginx', 'pkill', 'crontab', 'certbot', 'userdel', 'groupdel', 'groupadd', 'useradd', 'usermod', 'chown']) stub(n);
stub('chpasswd', 'cat >/dev/null'); stub('mysql', 'cat >/dev/null');
// systemctl: logs every call; can be told to fail a reload, report a unit as down, or say a unit does not exist
stub('systemctl', 'echo "systemctl $*" >> "' + log + '"\n' +
  '[ "$1" = reload ] && [ -e "' + T + '/flag-reload-$2" ] && { echo "reload failed" >&2; exit 1; }\n' +
  '[ "$1" = is-active ] && [ -e "' + T + '/flag-down-$3" ] && exit 3\n' +
  '[ "$1" = cat ] && [ "$2" = php8.3-fpm ] && exit 1');
for (const v of ['8.3', '8.4', '8.5', '8.6']) stub('php-fpm' + v, 'echo "php-fpm' + v + ' $*" >> "' + log + '"\n[ -e "' + T + '/flag-invalid-' + v + '" ] && { echo "ERROR: unknown option" >&2; exit 1; }');
process.env.PATH = T + '/bin' + path.delimiter + process.env.PATH;
process.env.NODE_PATH = [process.env.NODE_PATH, path.join(__dirname, 'shims')].filter(Boolean).join(path.delimiter); require('module').Module._initPaths();
const c = require('../lib/core'), S = require('../lib/sites');

const V = ['8.3', '8.4', '8.5', '8.6'];
const pool = (v, u) => T + '/php/' + v + '/fpm/pool.d/' + u + '.conf';
const holders = (u) => V.filter((v) => fs.existsSync(pool(v, u)));
const svc = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((x) => x.startsWith('systemctl ') && !/ (is-active|cat|reset-failed) /.test(x) && /php\d/.test(x)).map((x) => x.slice(10)) : []);
const fpmCalls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((x) => x.startsWith('php-fpm')) : []);
const reset = () => fs.writeFileSync(log, '');
const db = () => JSON.parse(fs.readFileSync(c.P.DB_FILE, 'utf8'));
const site = (dom) => db().sites.find((x) => x.domain === dom);
const setFlag = (n, on) => { try { on ? fs.writeFileSync(FLAG(n), '') : fs.unlinkSync(FLAG(n)); } catch (e) {} };
const ph = (php, extra) => Object.assign({ php, memory: '256M', upload: '128M', exec: '120', children: '8', basedir: '1' }, extra || {});
const rm = (fn) => { try { fn(); } catch (e) {} };
const put = (f, b) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); };

// bystanders that must never change: default pools in every version, the phpMyAdmin pool, and another website's pool
const BYSTANDERS = {};
for (const v of V) put(T + '/php/' + v + '/fpm/pool.d/www.conf', '[www]\nuser = www-data\nlisten = /run/php/php' + v + '-fpm.sock\n');
put(T + '/php/8.5/fpm/pool.d/hostpanel-pma.conf', '; Managed by HostPanel\n[hostpanel-pma]\nuser = www-data\nlisten = /run/php/hostpanel-pma.sock\n');
const bystander = { domain: 'bystander.example.com', type: 'php', php: '8.4', user: 'wbystand01', home: T + '/homes/wbystand01', root: T + '/homes/wbystand01/public_html', docroot: T + '/homes/wbystand01/public_html', cfg: {}, ssl: false };
fs.writeFileSync(c.P.DB_FILE, JSON.stringify({ secret: 'x', admin: { user: 'a', hash: 'h' }, sites: [bystander], dbs: [], dbusers: [] }));
for (const x of ['', '/public_html', '/tmp', '/logs']) fs.mkdirSync(bystander.home + x, { recursive: true });
put(pool('8.4', 'wbystand01'), S.poolConf(bystander));
const snap = () => { const o = {}; for (const f of [pool('8.4', 'wbystand01'), T + '/php/8.5/fpm/pool.d/hostpanel-pma.conf'].concat(V.map((v) => T + '/php/' + v + '/fpm/pool.d/www.conf'))) o[f] = fs.readFileSync(f, 'utf8'); return o; };
const before = snap();
const bystandersOk = (what) => assert.deepEqual(snap(), before, 'default / phpMyAdmin / other-website pools untouched ' + (what || ''));

const create = (dom, php, extra) => { const r = S.createSiteCore(Object.assign({ domain: dom, type: 'php', php }, extra || {})); return r.site; };

(async () => {
  // ---- 1 / 2: creation puts the pool only in the selected version
  reset();
  const a = create('create85.example.com', '8.5');
  assert.deepEqual(holders(a.user), ['8.5'], '1. PHP 8.5 website: pool only in 8.5');
  assert.ok(fs.readFileSync(pool('8.5', a.user), 'utf8').includes('listen = /run/php/' + a.user + '.sock'));
  assert.deepEqual(svc(), ['reload php8.5-fpm'], 'only the selected version is reloaded');
  assert.ok(fpmCalls().every((x) => x.startsWith('php-fpm8.5 ')), 'validated with the selected version\'s own binary');
  const b = create('create86.example.com', '8.6');
  assert.deepEqual(holders(b.user), ['8.6'], '2. PHP 8.6 website: pool only in 8.6');
  assert.notEqual(a.user, b.user); assert.equal(S.socketConflicts().length, 0, 'sockets are unique per website');
  assert.throws(() => create('create83.example.com', '8.3'), /FPM service is not available/, 'a version whose service is missing is refused');
  bystandersOk('after create');

  // ---- 3 / 4: changing the version moves the pool and leaves exactly one copy
  reset();
  S.updatePhp(b.domain, ph('8.5'));
  assert.deepEqual(holders(b.user), ['8.5'], '3. 8.6 -> 8.5'); assert.equal(site(b.domain).php, '8.5');
  const s3 = svc(); assert.ok(s3.indexOf('reload php8.6-fpm') >= 0 && s3.indexOf('reload php8.6-fpm') < s3.indexOf('reload php8.5-fpm'), 'old version releases the socket first: ' + s3);
  assert.ok(!s3.some((x) => /restart|php8\.4/.test(x)), 'no restart, no unrelated versions: ' + s3);
  reset();
  S.updatePhp(b.domain, ph('8.6'));
  assert.deepEqual(holders(b.user), ['8.6'], '4. 8.5 -> 8.6'); assert.equal(site(b.domain).php, '8.6');
  assert.equal(site(b.domain).php === '8.6' && Object.keys(site(b.domain)).filter((k) => /php/i.test(k)).join(), 'php', 'one canonical PHP field');
  bystandersOk('after version changes');

  // ---- 5: same version, nothing changed -> no FPM reload, pool file untouched; changed settings -> one reload, no deletion
  reset(); const m1 = fs.statSync(pool('8.6', b.user)).mtimeMs, body1 = fs.readFileSync(pool('8.6', b.user), 'utf8');
  S.updatePhp(b.domain, ph('8.6'));
  assert.deepEqual(svc(), [], '5. same version + same settings: FPM is not reloaded'); assert.equal(fs.statSync(pool('8.6', b.user)).mtimeMs, m1); assert.equal(fs.readFileSync(pool('8.6', b.user), 'utf8'), body1);
  S.updatePhp(b.domain, ph('8.6', { memory: '512M' }));
  assert.deepEqual(svc(), ['reload php8.6-fpm'], 'changed settings: one reload of that version only'); assert.ok(fs.readFileSync(pool('8.6', b.user), 'utf8').includes('memory_limit] = 512M'));
  assert.deepEqual(holders(b.user), ['8.6']);

  // ---- 7: missing target version / unavailable service: refused, nothing changed
  reset(); const dbBefore = JSON.stringify(db());
  assert.throws(() => S.updatePhp(b.domain, ph('9.9')), /not installed/, '7. missing PHP version');
  assert.throws(() => S.updatePhp(b.domain, ph('8.3')), /FPM service is not available/, 'installed files but no FPM service');
  assert.equal(JSON.stringify(db()), dbBefore); assert.deepEqual(holders(b.user), ['8.6']); assert.deepEqual(svc(), []);

  // ---- 8 / 10: invalid generated pool configuration -> rolled back, database unchanged, one non-empty pool in the old version
  reset(); setFlag('invalid-8.5', true);
  assert.throws(() => S.updatePhp(b.domain, ph('8.5')), /unknown option|php-fpm8\.5/, '8. invalid configuration is refused');
  setFlag('invalid-8.5', false);
  assert.deepEqual(holders(b.user), ['8.6'], '10. rolled back to a single pool in the old version'); assert.equal(site(b.domain).php, '8.6');
  assert.ok(fs.readFileSync(pool('8.6', b.user), 'utf8').includes('[' + b.user + ']'), 'restored pool is a real pool, not empty');
  assert.ok(!svc().some((x) => x === 'reload php8.5-fpm'), 'the invalid version was never reloaded');

  // ---- 9 / 10: the new version's reload fails after the old one let go -> rollback re-reloads both, one pool remains
  reset(); setFlag('reload-php8.5-fpm', true);
  assert.throws(() => S.updatePhp(b.domain, ph('8.5')), /reload failed/, '9. FPM reload failure surfaces');
  setFlag('reload-php8.5-fpm', false);
  assert.deepEqual(holders(b.user), ['8.6'], '10. rollback after reload failure: one pool, old version'); assert.equal(site(b.domain).php, '8.6');
  assert.ok(svc().filter((x) => x === 'reload php8.6-fpm').length >= 2, 'old version reloaded again so it owns its pool/socket: ' + svc());
  assert.ok(fs.readFileSync(pool('8.6', b.user), 'utf8').includes('listen = /run/php/' + b.user + '.sock'));
  bystandersOk('after failed changes');

  // ---- the production incident: DB says 8.5, an OLDER pool without the HostPanel header is left in 8.6, 8.5 is "failed"
  const prime = { domain: 'primelogic.com.np', type: 'php', php: '8.5', user: 'primelogic', home: T + '/homes/primelogic', root: T + '/homes/primelogic/public_html', docroot: T + '/homes/primelogic/public_html', cfg: {}, ssl: false };
  let d = db(); d.sites.push(prime); fs.writeFileSync(c.P.DB_FILE, JSON.stringify(d));
  for (const x of ['', '/public_html', '/tmp', '/logs']) fs.mkdirSync(prime.home + x, { recursive: true });
  put(pool('8.5', 'primelogic'), S.poolConf(prime));
  put(pool('8.6', 'primelogic'), '[primelogic]\nuser = primelogic\ngroup = primelogic\nlisten = /run/php/primelogic.sock\nlisten.owner = www-data\nlisten.group = www-data\nlisten.mode = 0660\n');
  assert.equal(S.socketConflicts().length, 1, '11. duplicate socket assignment detected'); assert.deepEqual(S.socketConflicts()[0].files.sort(), [pool('8.5', 'primelogic'), pool('8.6', 'primelogic')].sort());
  assert.ok(S.poolAudit().conflicts.length === 1);
  reset(); setFlag('down-php8.5-fpm', true);
  let rep = S.reconcilePools({ dryRun: true });
  assert.deepEqual(holders('primelogic'), ['8.5', '8.6'], 'dry run changes nothing'); assert.deepEqual(svc(), []);
  assert.ok(rep.find((r) => r.domain === prime.domain).actions.some((x) => x.startsWith('would remove') && x.includes('/8.6/')));
  rep = S.reconcilePools();
  assert.equal(rep.find((r) => r.domain === prime.domain).error, null);
  assert.deepEqual(holders('primelogic'), ['8.5'], 'the unmarked older 8.6 pool is proven to be primelogic\'s and removed');
  const sv = svc(); assert.ok(sv.indexOf('reload php8.6-fpm') >= 0 && sv.indexOf('reload php8.6-fpm') < sv.indexOf('start php8.5-fpm'), 'old master releases the socket, then the failed 8.5 service is started: ' + sv);
  assert.ok(!sv.some((x) => /php8\.4|restart/.test(x)), 'no blind restart, 8.4 untouched');
  assert.ok(fs.readdirSync(c.P.DATA + '/pool-backups').some((n) => n.includes('8.6__fpm__pool.d__primelogic.conf')), 'removed file is backed up');
  setFlag('down-php8.5-fpm', false); assert.equal(S.socketConflicts().length, 0);
  reset(); S.reconcilePools(); assert.deepEqual(svc(), [], 'a clean state is a no-op');
  // an unrelated file that merely lives next to it is not "proven" and is left alone
  put(pool('8.6', 'primelogic'), '[someone-else]\nuser = x\nlisten = /run/php/x.sock\n'); S.reconcilePools(); assert.ok(fs.existsSync(pool('8.6', 'primelogic')), 'unproven file kept'); fs.unlinkSync(pool('8.6', 'primelogic'));

  // ---- creating on a socket another pool file already claims is refused
  put(T + '/php/8.4/fpm/pool.d/squatter.conf', '[squatter]\nlisten = /run/php/clash01.sock\n');
  assert.throws(() => create('clash.example.com', '8.5', { sshUsername: 'clash01' }), /already used by/, 'unique socket per website');
  assert.equal(site('clash.example.com'), undefined); fs.unlinkSync(T + '/php/8.4/fpm/pool.d/squatter.conf'); assert.deepEqual(holders('clash01'), []);

  // ---- 14: orphans are detected and reported, removed only on request; default/PMA/other sites never listed
  put(pool('8.6', 'ghostuser'), '; Managed by HostPanel\n[ghostuser]\nuser = ghostuser\nlisten = /run/php/ghostuser.sock\n');
  put(pool('8.4', 'handmade'), '[handmade]\nuser = x\nlisten = /run/php/handmade.sock\n'); // unmanaged: not an orphan
  assert.deepEqual(S.orphanPools().map((e) => e.file), [pool('8.6', 'ghostuser')], '14. only the managed, unclaimed pool is an orphan');
  S.reconcilePools(); assert.ok(fs.existsSync(pool('8.6', 'ghostuser')), 'reconcile never removes orphans by itself');
  assert.ok(S.pruneOrphans({ dryRun: true })[0].startsWith('would remove') && fs.existsSync(pool('8.6', 'ghostuser')));
  S.pruneOrphans(); assert.ok(!fs.existsSync(pool('8.6', 'ghostuser')) && fs.existsSync(pool('8.4', 'handmade')));
  fs.unlinkSync(pool('8.4', 'handmade'));

  // ---- 12 / 13 stayed true throughout; 6: deleting removes the website's pool (and a stray copy), nothing else
  put(pool('8.6', a.user), S.poolConf(Object.assign({}, a, { php: '8.6' }))); // a stray copy of the 8.5 website's pool
  reset(); S.deleteSite(a.domain, true, a.domain);
  assert.deepEqual(holders(a.user), [], '6. delete removes the pool from every version');
  assert.ok(svc().includes('reload php8.5-fpm') && svc().includes('reload php8.6-fpm'));
  assert.ok(fs.existsSync(pool('8.6', b.user)) && fs.existsSync(pool('8.5', 'primelogic')) && fs.existsSync(pool('8.4', 'wbystand01')), '13. other websites keep their pools');
  bystandersOk('after delete'); // 12
  assert.equal(S.poolStatus().filter((r) => !r.ok).length, 0);
  const audit = fs.existsSync(c.P.AUDIT) ? fs.readFileSync(c.P.AUDIT, 'utf8') : '';
  for (const k of ['POOL_WRITTEN', 'POOL_REMOVED', 'FPM_TEST', 'FPM_RELOAD', 'PHP_CHANGE_ROLLED_BACK']) assert.ok(audit.includes(k), 'audit log has ' + k);

  // ---- the lock: a live foreign holder blocks; a dead one is stolen
  const lockFile = c.P.DATA + '/locks/pool-' + b.user + '.lock'; fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999'); S.updatePhp(b.domain, ph('8.6')); assert.ok(!fs.existsSync(lockFile), 'a dead process\'s lock is replaced and released');
  console.log('v116-pools: ok');
})().catch((e) => { console.error(e); process.exit(1); });
