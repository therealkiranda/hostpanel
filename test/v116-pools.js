'use strict';
// 1.1.6: a website has exactly ONE PHP-FPM pool, in the PHP version assigned in the panel database.
// Covers the production failure (same pool in PHP 8.5 and 8.6 fighting over one socket): version change, rollback,
// repair of an existing duplicate, and deletion. Unrelated sites, the phpMyAdmin pool and the socket path stay untouched.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-pools-'));
Object.assign(process.env, { HP_BASE: T + '/base', HP_HOMES: T + '/homes', HP_NGINX: T + '/nginx', HP_LE: T + '/le', HP_NGLOG: T + '/nglog', HP_KEYS: T + '/keys', HP_PHP: T + '/php', HP_RUN: T + '/run' });
for (const d of ['base/data', 'base/backups', 'homes', 'nginx/sites-available', 'nginx/sites-enabled', 'nglog', 'keys', 'run', 'bin', 'php/8.4/fpm/pool.d', 'php/8.5/fpm/pool.d', 'php/8.6/fpm/pool.d']) fs.mkdirSync(T + '/' + d, { recursive: true });
const log = T + '/cmd.log', FAIL = T + '/fail-8.6';
const stub = (n, body) => fs.writeFileSync(T + '/bin/' + n, '#!/bin/sh\n' + (body || '') + '\nexit 0\n', { mode: 0o755 });
stub('nginx'); stub('pkill'); stub('crontab'); stub('certbot'); stub('userdel'); stub('groupdel'); stub('getent'); stub('mysql', 'cat >/dev/null');
stub('systemctl', 'echo "systemctl $*" >> "' + log + '"');
for (const v of ['8.4', '8.5', '8.6']) stub('php-fpm' + v, 'echo "php-fpm' + v + ' $*" >> "' + log + '"' + (v === '8.6' ? '\n[ -e "' + FAIL + '" ] && { echo "boom" >&2; exit 1; }' : ''));
process.env.PATH = T + '/bin' + path.delimiter + process.env.PATH;
process.env.NODE_PATH = [process.env.NODE_PATH, path.join(__dirname, 'shims')].filter(Boolean).join(path.delimiter); require('module').Module._initPaths();
const c = require('../lib/core'), S = require('../lib/sites');

const home = (u) => T + '/homes/' + u;
const mk = (u, dom, php) => ({ domain: dom, type: 'php', php, user: u, home: home(u), root: home(u) + '/public_html', docroot: home(u) + '/public_html', cfg: {}, ssl: false });
const pool = (v, u) => T + '/php/' + v + '/fpm/pool.d/' + u + '.conf';
const holders = (u) => ['8.4', '8.5', '8.6'].filter((v) => fs.existsSync(pool(v, u)));
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((x) => x && !/ is-active /.test(x)) : []);
const reset = () => fs.writeFileSync(log, '');
const putPool = (v, s) => fs.writeFileSync(pool(v, s.user), S.poolConf(s));
const db = () => JSON.parse(fs.readFileSync(c.P.DB_FILE, 'utf8'));

const prime = mk('primelogic', 'primelogic.com.np', '8.5'), other = mk('wother0001', 'other.example.com', '8.4');
fs.writeFileSync(c.P.DB_FILE, JSON.stringify({ secret: 'x', admin: { user: 'a', hash: 'h' }, sites: [prime, other], dbs: [], dbusers: [] }));
for (const s of [prime, other]) for (const x of ['', '/public_html', '/tmp', '/logs']) fs.mkdirSync(s.home + x, { recursive: true });
const PMA = T + '/php/8.4/fpm/pool.d/hostpanel-pma.conf';
fs.writeFileSync(PMA, '; Managed by HostPanel\n[hostpanel-pma]\n'); putPool('8.4', other);
const pmaBefore = fs.readFileSync(PMA, 'utf8'), otherBefore = fs.readFileSync(pool('8.4', 'wother0001'), 'utf8');

(async () => {
  // --- 1. the production state: DB says 8.6, the same pool exists in 8.5 and 8.6
  let d = db(); d.sites[0].php = '8.6'; fs.writeFileSync(c.P.DB_FILE, JSON.stringify(d));
  putPool('8.5', prime); putPool('8.6', prime);
  assert.deepEqual(holders('primelogic'), ['8.5', '8.6']);
  reset();
  let rep = S.reconcilePools({ dryRun: true });
  assert.deepEqual(holders('primelogic'), ['8.5', '8.6'], 'dry run changes nothing');
  assert.ok(rep.find((r) => r.domain === 'primelogic.com.np').actions[0].startsWith('would remove'));
  assert.equal(calls().length, 0, 'dry run touches no service');
  rep = S.reconcilePools();
  assert.deepEqual(holders('primelogic'), ['8.6'], 'only the assigned version keeps the pool');
  assert.ok(fs.readdirSync(c.P.DATA + '/pool-backups').length === 1, 'the removed file is backed up');
  const touched = calls().filter((x) => x.startsWith('systemctl')).sort();
  assert.deepEqual(touched, ['systemctl reload php8.5-fpm', 'systemctl reload php8.6-fpm'], 'only the two involved PHP-FPM services are reloaded');
  assert.ok(calls().indexOf('systemctl reload php8.5-fpm') < calls().indexOf('systemctl reload php8.6-fpm'), 'the old version releases the socket first');
  assert.ok(!calls().some((x) => /php8\.4|restart/.test(x)), 'no restart, and 8.4 is not touched');
  assert.equal(fs.readFileSync(PMA, 'utf8'), pmaBefore, 'phpMyAdmin pool untouched');
  assert.equal(fs.readFileSync(pool('8.4', 'wother0001'), 'utf8'), otherBefore, 'unrelated site untouched');
  reset(); S.reconcilePools(); assert.equal(calls().length, 0, 'a clean state is a no-op (safe at every panel start)');
  assert.ok(S.poolStatus().every((r) => r.ok));

  // --- 2. a missing assigned pool is regenerated
  fs.unlinkSync(pool('8.6', 'primelogic')); S.reconcilePools();
  assert.deepEqual(holders('primelogic'), ['8.6']); assert.equal(fs.readFileSync(pool('8.6', 'primelogic'), 'utf8'), S.poolConf(db().sites[0]));

  // --- 3. changing the PHP version leaves exactly one pool, even when the database forgot a stray copy (8.4)
  putPool('8.4', prime); putPool('8.5', prime);                 // strays in two other versions
  reset();
  const msg = S.updatePhp('primelogic.com.np', { php: '8.5', memory: '256M', upload: '128M', exec: '120', children: '8', basedir: '1' });
  assert.deepEqual(holders('primelogic'), ['8.5'], msg);
  assert.equal(db().sites[0].php, '8.5');
  const order = calls().filter((x) => x.startsWith('systemctl')).map((x) => x.replace('systemctl ', ''));
  assert.ok(order.indexOf('reload php8.5-fpm') > order.indexOf('reload php8.6-fpm') && order.indexOf('reload php8.5-fpm') > order.indexOf('reload php8.4-fpm'), 'vacated versions reload before the new one binds the socket: ' + order);
  assert.equal(fs.readFileSync(pool('8.4', 'wother0001'), 'utf8'), otherBefore); assert.equal(fs.readFileSync(PMA, 'utf8'), pmaBefore);

  // --- 4. a failing new version rolls back to ONE pool in the old version and keeps the database unchanged
  fs.writeFileSync(FAIL, ''); reset();
  assert.throws(() => S.updatePhp('primelogic.com.np', { php: '8.6', memory: '256M', upload: '128M', exec: '120', children: '8', basedir: '1' }), /boom|php-fpm8\.6/);
  fs.unlinkSync(FAIL);
  assert.deepEqual(holders('primelogic'), ['8.5'], 'rollback leaves a single pool, in the old version');
  assert.equal(db().sites[0].php, '8.5', 'database still points at the old version');
  assert.ok(fs.readFileSync(pool('8.5', 'primelogic'), 'utf8').includes('[primelogic]'), 'the restored pool is not empty');
  assert.ok(calls().filter((x) => x === 'systemctl reload php8.6-fpm').length === 0, 'the failed version was never reloaded');

  // --- 5. settings-only change in the same version also removes strays
  putPool('8.6', prime);
  S.updatePhp('primelogic.com.np', { php: '8.5', memory: '512M', upload: '128M', exec: '120', children: '8', basedir: '1' });
  assert.deepEqual(holders('primelogic'), ['8.5']); assert.ok(fs.readFileSync(pool('8.5', 'primelogic'), 'utf8').includes('memory_limit] = 512M'));

  // --- 6. deleting a website removes every copy of its pool
  putPool('8.6', prime);
  S.deleteSite('primelogic.com.np', true, 'primelogic.com.np');
  assert.deepEqual(holders('primelogic'), [], 'no pool survives the site');
  assert.ok(fs.existsSync(pool('8.4', 'wother0001')) && fs.existsSync(PMA));
  console.log('v116-pools: ok');
})().catch((e) => { console.error(e); process.exit(1); });
