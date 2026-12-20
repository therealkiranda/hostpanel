'use strict';
// Deleting a website removes everything that belongs to it: files, Linux user and group, nginx vhost and logs, certificates,
// databases and database users (dumped into the final backup first), and earlier backups. Other websites are untouched.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-del-'));
Object.assign(process.env, { HP_BASE: T + '/base', HP_HOMES: T + '/homes', HP_NGINX: T + '/nginx', HP_LE: T + '/le', HP_NGLOG: T + '/nglog', HP_KEYS: T + '/keys' });
for (const d of ['base/data', 'base/backups', 'homes', 'nginx/sites-available', 'nginx/sites-enabled', 'nglog', 'keys', 'base/ssl/ex.com', 'base/ssl/other.com']) fs.mkdirSync(T + '/' + d, { recursive: true });
fs.mkdirSync(T + '/bin');
const log = T + '/cmd.log';
const stub = (n, body) => fs.writeFileSync(T + '/bin/' + n, '#!/bin/sh\n' + (body || '') + '\nexit 0\n', { mode: 0o755 });
stub('nginx'); stub('systemctl'); stub('pkill'); stub('crontab'); stub('certbot', 'echo "certbot $*" >> "' + log + '"');
stub('userdel', 'echo "userdel $*" >> "' + log + '"'); stub('groupdel', 'echo "groupdel $*" >> "' + log + '"'); stub('getent');
stub('mysql', 'cat >> "' + T + '/sql.log"');
stub('mysqldump', 'for a in "$@"; do case "$a" in --result-file=*) f=${a#--result-file=}; printf dump > "$f";; esac; done');
process.env.PATH = T + '/bin' + path.delimiter + process.env.PATH;
process.env.NODE_PATH = [process.env.NODE_PATH, path.join(__dirname, 'shims')].filter(Boolean).join(path.delimiter); require('module').Module._initPaths();
const c = require('../lib/core'), S = require('../lib/sites');
const home = (u) => T + '/homes/' + u, mk = (u, dom) => ({ domain: dom, type: 'static', user: u, home: home(u), root: home(u) + '/public_html', docroot: home(u) + '/public_html', cfg: {}, ssl: false });
const touch = (f, b) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b || 'x'); };
const wait = async () => { for (let i = 0; i < 300; i++) { const j = c.getJob(); if (j && j.end) return j; await new Promise((r) => setTimeout(r, 50)); } throw new Error('job did not finish'); };

fs.writeFileSync(c.P.DB_FILE, JSON.stringify({
  secret: 'x', admin: { user: 'a', hash: 'h' }, sites: [mk('wtest0001', 'ex.com'), mk('wtest0002', 'other.com')],
  dbs: [{ name: 'shop_db', site: 'ex.com', users: ['shop_user'], ownerId: 'system' }, { name: 'keep_db', site: 'other.com', users: ['keep_user'], ownerId: 'system' }],
  dbusers: [{ user: 'shop_user', site: 'ex.com' }, { user: 'extra_u', site: 'ex.com' }, { user: 'keep_user', site: 'other.com' }]
}));
for (const [u, dom] of [['wtest0001', 'ex.com'], ['wtest0002', 'other.com']]) {
  touch(home(u) + '/public_html/index.html'); touch(home(u) + '/.ssh/authorized_keys'); touch(T + '/keys/' + u);
  touch(T + '/nginx/sites-available/' + dom + '.conf'); fs.symlinkSync(T + '/nginx/sites-available/' + dom + '.conf', T + '/nginx/sites-enabled/' + dom + '.conf');
  for (const n of ['access.log', 'error.log', 'access.log.1', 'error.log.2.gz']) touch(T + '/nglog/' + dom + '.' + n);
  touch(T + '/base/ssl/' + dom + '/fullchain.pem');
}
touch(T + '/nglog/hostpanel.access.log');
const B = (n) => T + '/base/backups/' + n;
for (const n of ['site-ex.com-20240101000000.tar.gz', 'db-shop_db-20240101000000.sql.gz', 'site-other.com-20240101000000.tar.gz', 'db-keep_db-20240101000000.sql.gz', 'site-notex.com-20240101000000.tar.gz', 'db-shop_db2-20240101000000.sql.gz']) touch(B(n));

(async () => {
  assert.throws(() => S.deleteSite('ex.com', false, 'wrong.com'), /Confirmation did not match/);
  S.deleteSite('ex.com', false, 'ex.com'); const j = await wait(); assert.equal(j.code, 0, j.log);
  const left = (dir) => fs.readdirSync(dir);
  // gone
  assert.ok(!fs.existsSync(home('wtest0001')), 'home folder'); assert.ok(!fs.existsSync(T + '/keys/wtest0001'), 'ssh key file');
  assert.ok(!fs.existsSync(T + '/nginx/sites-available/ex.com.conf') && !fs.existsSync(T + '/nginx/sites-enabled/ex.com.conf'), 'nginx vhost and link');
  assert.deepEqual(left(T + '/nglog').filter((n) => n.startsWith('ex.com.')), [], 'nginx logs, including rotated ones');
  assert.ok(!fs.existsSync(T + '/base/ssl/ex.com'), 'imported certificate folder');
  const d = c.load();
  assert.deepEqual(d.sites.map((s) => s.domain), ['other.com']);
  assert.deepEqual(d.dbs.map((x) => x.name), ['keep_db'], 'the site database is deleted from the registry');
  assert.deepEqual(d.dbusers.map((x) => x.user), ['keep_user'], 'database users of the site are deleted');
  const sql = fs.readFileSync(T + '/sql.log', 'utf8');
  assert.ok(/DROP DATABASE `shop_db`/.test(sql), 'DROP DATABASE sent'); assert.ok(/DROP USER IF EXISTS 'shop_user'/.test(sql) && /DROP USER IF EXISTS 'extra_u'/.test(sql), 'DROP USER sent for every user of the site');
  assert.ok(!/keep_db|keep_user/.test(sql), 'another website database is never touched');
  const cmds = fs.readFileSync(log, 'utf8'); assert.ok(/userdel -f wtest0001/.test(cmds) && /groupdel wtest0001/.test(cmds), 'linux user and group removed');
  // backups: the final ones (files + database dump) stay, older ones of this site and its database go, others stay
  const bk = left(T + '/base/backups').sort();
  assert.ok(bk.some((n) => /^site-ex\.com-\d{14}\.tar\.gz$/.test(n) && n !== 'site-ex.com-20240101000000.tar.gz'), 'final site backup kept');
  assert.ok(bk.some((n) => /^db-shop_db-\d{14}\.sql\.gz$/.test(n) && n !== 'db-shop_db-20240101000000.sql.gz'), 'final database dump kept');
  assert.ok(!bk.includes('site-ex.com-20240101000000.tar.gz') && !bk.includes('db-shop_db-20240101000000.sql.gz'), 'older backups of the site and its database are removed');
  for (const keep of ['site-other.com-20240101000000.tar.gz', 'db-keep_db-20240101000000.sql.gz', 'site-notex.com-20240101000000.tar.gz', 'db-shop_db2-20240101000000.sql.gz']) assert.ok(bk.includes(keep), 'unrelated backup kept: ' + keep);
  // untouched
  assert.ok(fs.existsSync(home('wtest0002') + '/public_html/index.html') && fs.existsSync(T + '/nginx/sites-available/other.com.conf') && fs.existsSync(T + '/nglog/other.com.access.log') && fs.existsSync(T + '/nglog/hostpanel.access.log') && fs.existsSync(T + '/base/ssl/other.com'), 'the other website is untouched');
  // skipping the backup deletes without keeping anything
  fs.writeFileSync(c.P.DB_FILE, JSON.stringify(Object.assign(c.load(), { sites: c.load().sites.concat([mk('wtest0003', 'third.com')]), dbs: [{ name: 'third_db', site: 'third.com', users: [], ownerId: 'system' }] })));
  touch(home('wtest0003') + '/public_html/i.html'); touch(B('site-third.com-20240101000000.tar.gz')); touch(B('db-third_db-20240101000000.sql.gz'));
  const n0 = left(T + '/base/backups').length;
  S.deleteSite('third.com', true, 'third.com');
  assert.ok(!fs.existsSync(home('wtest0003')) && c.load().dbs.length === 0);
  assert.equal(left(T + '/base/backups').length, n0 - 2, 'old backups of the site are gone and no new backup was made');
  console.log('website delete removes everything: ok'); fs.rmSync(T, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
