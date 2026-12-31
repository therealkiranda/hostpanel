'use strict';
// HostPanel sites: nginx + PHP-FPM + per-site SSH users, Let's Encrypt, panel domain, databases, backups, cron.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const dnsP = require('dns').promises;
const c = require('./core');
const sys = require('./sys');
const dbs = require('./dbs');
const runtime = require('./runtime');
const { P, sh, rand, load, save, runSteps, errMsg } = c;
const PHP_TYPES = ['php', 'laravel'], PROXY_TYPES = ['proxy', 'node', 'python'], TYPES = ['php', 'laravel', 'static', 'proxy', 'node', 'python'];
const isProxyType = (t) => PROXY_TYPES.includes(t), hasPhp = (t) => PHP_TYPES.includes(t);

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[^\s@'"`;&|<>$\\]+@[^\s@'"`;&|<>$\\]+\.[^\s@'"`;&|<>$\\]+$/;
const NAME_RE = dbs.NAME_RE, RESERVED_DB = dbs.RESERVED;
const siteUser = (domain) => 'w' + crypto.createHash('sha1').update(domain).digest('hex').slice(0, 10);
const SITE_USER_RE = /^[a-z_][a-z0-9_-]{2,31}$/;
const RESERVED_SITE_USERS = new Set(['root','www-data','ubuntu','daemon','bin','sys','sync','games','man','lp','mail','news','uucp','proxy','www','nobody','mysql','mariadb','nginx','redis','postfix','ssh']);
function cleanSiteUser(value, fallback) {
  const user = String(value || fallback).trim().toLowerCase();
  if (!SITE_USER_RE.test(user) || RESERVED_SITE_USERS.has(user) || user.startsWith('hp')) throw new Error('SSH username must be 3-32 lowercase letters, numbers, _ or -, and cannot be a reserved system name');
  return user;
}
const getSite = (d, domain) => { const s = d.sites.find((x) => x.domain === domain); if (!s) throw new Error('Site not found'); return s; };
const tpl = (name, vars) => fs.readFileSync(path.join(__dirname, 'tpl', name), 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => String(vars[k]));
const writeIfChanged = (f, body, mode) => {
  let prev = null; try { prev = fs.readFileSync(f, 'utf8'); } catch (e) {}
  if (prev === body) return false;
  fs.writeFileSync(f, body, { mode: mode || 0o644 }); return true;
};

/* ================= per-site php settings ================= */
const defCfg = () => ({ memory: '256M', upload: '128M', exec: 120, children: 8, basedir: true });
const mb = (v) => parseInt(v, 10);
function cleanCfg(f, base) {
  const cfg = Object.assign(defCfg(), base || {});
  if (f.memory !== undefined) {
    const v = String(f.memory).trim().toUpperCase();
    if (!/^\d{2,4}M$/.test(v) || mb(v) < 16 || mb(v) > 8192) throw new Error('Memory limit must look like 256M (16M-8192M)');
    cfg.memory = v;
  }
  if (f.upload !== undefined) {
    const v = String(f.upload).trim().toUpperCase();
    if (!/^\d{1,4}M$/.test(v) || mb(v) < 1 || mb(v) > 4096) throw new Error('Upload limit must look like 128M (1M-4096M)');
    cfg.upload = v;
  }
  if (f.exec !== undefined) { const n = parseInt(f.exec, 10); if (!(n >= 10 && n <= 3600)) throw new Error('Max execution time: 10-3600 seconds'); cfg.exec = n; }
  if (f.children !== undefined) { const n = parseInt(f.children, 10); if (!(n >= 1 && n <= 100)) throw new Error('Max PHP workers: 1-100'); cfg.children = n; }
  if (f.basedir !== undefined) cfg.basedir = f.basedir === true || f.basedir === '1';
  return cfg;
}

/* ================= php ini policy ================= */
const FN_STD = 'passthru,shell_exec,system,popen,pcntl_exec,dl,show_source';
const FN_STRICT = FN_STD + ',exec,proc_open,proc_get_status,proc_terminate,proc_nice,posix_kill,posix_mkfifo,posix_setuid';
function phpIni(policy) {
  return '; Managed by HostPanel\nexpose_php = Off\ncgi.fix_pathinfo = 0\nallow_url_include = Off\nsession.cookie_httponly = 1\nsession.use_strict_mode = 1\nsession.cookie_samesite = Lax\n' +
    'upload_max_filesize = 128M\npost_max_size = 136M\nmemory_limit = 256M\nmax_execution_time = 120\ndisable_functions = ' + (policy === 'standard' ? FN_STD : FN_STRICT) + '\n';
}
function writePhpIni(policy, reload) {
  const changed = [];
  sys.phpVersions().forEach((v) => {
    const dir = P.PHP + '/' + v + '/fpm/conf.d';
    fs.mkdirSync(dir, { recursive: true });
    if (writeIfChanged(dir + '/99-hostpanel.ini', phpIni(policy))) changed.push(v);
  });
  if (reload) changed.forEach((v) => sh('systemctl', ['reload', 'php' + v + '-fpm']));
  return changed;
}

/* ================= nginx ================= */
let nginxV = null;
function nginxVer() {
  if (nginxV) return nginxV;
  const r = spawnSync('nginx', ['-v'], { encoding: 'utf8' });
  const m = /nginx\/(\d+)\.(\d+)\.(\d+)/.exec((r.stderr || '') + (r.stdout || ''));
  nginxV = m ? [+m[1], +m[2], +m[3]] : [1, 18, 0];
  return nginxV;
}
const http2Directive = () => { const v = nginxVer(); return v[0] > 1 || v[1] > 25 || (v[1] === 25 && v[2] >= 1); };
let nginxHttp3 = null;
function http3Available() {
  if (nginxHttp3 !== null) return nginxHttp3;
  const r = spawnSync('nginx', ['-V'], { encoding: 'utf8' });
  nginxHttp3 = /--with-http_v3_module/.test((r.stderr || '') + (r.stdout || ''));
  return nginxHttp3;
}
const listen443 = () => http2Directive()
  ? '  listen 443 ssl;\n  listen [::]:443 ssl;\n  http2 on;\n'
  : '  listen 443 ssl http2;\n  listen [::]:443 ssl http2;\n';
const acmeBlock = () => '  location ^~ /.well-known/acme-challenge/ {\n    root ' + P.WEBROOT + ';\n    default_type "text/plain";\n  }\n';
const placeholderCert = () => {
  const crt = P.NGINX + '/hostpanel/default.crt', key = P.NGINX + '/hostpanel/default.key';
  return fs.existsSync(crt) && fs.existsSync(key) ? { crt, key } : null;
};
const customSslDir = (domain) => path.join(P.BASE, 'ssl', domain);
const certPaths = (input) => {
  const domain = typeof input === 'string' ? input : input.domain;
  const dir = typeof input === 'object' && input.sslMode === 'custom' ? customSslDir(domain) : path.join(P.LE, 'live', domain);
  return '  ssl_certificate ' + dir + '/fullchain.pem;\n  ssl_certificate_key ' + dir + '/privkey.pem;\n  include snippets/hostpanel-ssl.conf;\n';
};

// A suspended website answers 503 with a plain notice; the ACME block stays so certificates keep renewing.
const SUSPENDED_BODY = '  location / {\n    default_type text/html;\n    add_header Retry-After 3600 always;\n    return 503 \'<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Suspended</title><p>This website is temporarily suspended.</p>\';\n  }\n';
// The effective vhost: a hand-edited ("custom") file wins, except while the site is suspended
// (a suspension must always take effect, whatever was typed into the editor).
function renderCustomVhost(s, source) {
  let text = String(source || '');
  const certDir = s.sslMode === 'custom' ? customSslDir(s.domain) : path.join(P.LE, 'live', s.domain);
  const fallback = placeholderCert() || { crt: certDir + '/fullchain.pem', key: certDir + '/privkey.pem' };
  const values = {
    root: s.docroot || s.root,
    php_socket: '/run/php/' + s.user + '.sock',
    ssl_certificate: s.ssl ? certDir + '/fullchain.pem' : fallback.crt,
    ssl_certificate_key: s.ssl ? certDir + '/privkey.pem' : fallback.key,
    nginx_access_log: P.NGLOG + '/' + s.domain + '.access.log',
    nginx_error_log: P.NGLOG + '/' + s.domain + '.error.log',
    site_user: s.user,
    port: s.port || ''
  };
  Object.keys(values).forEach((key) => { text = text.replace(new RegExp('\\{\\{' + key + '\\}\\}', 'g'), String(values[key])); });
  // Update legacy HostPanel home paths after an SSH username change.
  const homes = P.HOMES.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  text = text.replace(new RegExp('(^\\s*root\\s+)' + homes + '/[a-z_][a-z0-9_-]{2,31}/public_html(?:/[^;\\s]+)?\\s*;', 'gm'), '$1' + values.root + ';');
  if (hasPhp(s.type)) text = text.replace(/(fastcgi_pass\s+unix:)[^;]+\.sock;/g, '$1' + values.php_socket + ';');
  if (s.ssl) {
    text = text.replace(/^\s*ssl_certificate\s+[^;]+;/gm, '  ssl_certificate ' + values.ssl_certificate + ';');
    text = text.replace(/^\s*ssl_certificate_key\s+[^;]+;/gm, '  ssl_certificate_key ' + values.ssl_certificate_key + ';');
  }
  const logDir = P.NGLOG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  text = text.replace(new RegExp('(^\\s*access_log\\s+)' + logDir + '/[^;]+;', 'gm'), '$1' + values.nginx_access_log + ';');
  text = text.replace(new RegExp('(^\\s*error_log\\s+)' + logDir + '/[^;]+;', 'gm'), '$1' + values.nginx_error_log + ';');
  return text;
}
function nginxConf(s) {
  if (typeof s.customVhost === 'string' && s.customVhost.trim() && !s.suspended) return renderCustomVhost(s, s.customVhost);
  return generatedConf(s);
}
function generatedConf(s) {
  const cfg = Object.assign(defCfg(), s.cfg || {});
  const hasSsl = !!(s.ssl && (s.sslMode === 'custom' ? fs.existsSync(customSslDir(s.domain) + '/fullchain.pem') && fs.existsSync(customSslDir(s.domain) + '/privkey.pem') : sys.certExists(s.domain)));
  const httpNames = s.domain + ' www.' + s.domain;
  const sslNames = (s.certNames && s.certNames.length ? s.certNames : [s.domain, 'www.' + s.domain]).join(' ');
  const common = '  client_max_body_size ' + (mb(cfg.upload) + 8) + 'M;\n' +
    '  access_log ' + P.NGLOG + '/' + s.domain + '.access.log;\n  error_log ' + P.NGLOG + '/' + s.domain + '.error.log;\n' +
    '  add_header X-Content-Type-Options nosniff always;\n  add_header X-Frame-Options SAMEORIGIN always;\n  add_header Referrer-Policy strict-origin-when-cross-origin always;\n';
  const wpRoot = hasPhp(s.type) && (s.apps || []).some((a) => a.id === 'wordpress' && !(a.path || ''));
  const template = s.type === 'static' ? 'site-static.tpl' : s.type === 'laravel' ? 'site-laravel.tpl' : wpRoot ? 'site-wordpress.tpl' : 'site-php.tpl';
  const body = s.suspended ? SUSPENDED_BODY : isProxyType(s.type) ? tpl(s.type === 'node' ? 'site-node.tpl' : s.type === 'python' ? 'site-python.tpl' : 'site-proxy.tpl', { PORT: s.port }) : tpl(template, { DOCROOT: s.docroot, USER: s.user, TIMEOUT: cfg.exec + 5 });
  const quic = s.http3 && hasSsl && http3Available() ? `  listen 443 quic;\n  listen [::]:443 quic;\n  http3 on;\n  add_header Alt-Svc 'h3=":443"; ma=86400' always;\n` : '';
  const head = '# Managed by HostPanel - changes made here are overwritten\n';
  if (!hasSsl) {
    // No Let's Encrypt certificate yet (it is issued by hand from the site's SSL section, like CloudPanel).
    // Answer on 443 anyway with the shared self-signed certificate, so Cloudflare "Full" or a direct https:// visit
    // reaches the site (browser warning only) instead of failing the TLS handshake (Cloudflare 525 / QUIC errors).
    const self = placeholderCert();
    return head + 'server {\n  listen 80;\n  listen [::]:80;\n' + (self ? listen443() : '') + '  server_name ' + httpNames + ';\n' +
      (self ? '  ssl_certificate ' + self.crt + ';\n  ssl_certificate_key ' + self.key + ';\n  include snippets/hostpanel-ssl.conf;\n' : '') + acmeBlock() + common + body + '}\n';
  }
  return head +
    'server {\n  listen 80;\n  listen [::]:80;\n  server_name ' + httpNames + ';\n' + acmeBlock() + '  location / { return 301 https://$host$request_uri; }\n}\n' +
    'server {\n' + listen443() + quic + '  server_name ' + sslNames + ';\n' + certPaths(s) +
    '  add_header Strict-Transport-Security "max-age=15552000" always;\n' + common + body + '}\n';
}

// Write a vhost, test nginx, reload. Restores the previous file if nginx rejects the new one.
function applyNginx(name, content, mode) {
  const av = P.NGINX + '/sites-available/' + name, en = P.NGINX + '/sites-enabled/' + name;
  fs.mkdirSync(P.NGINX + '/sites-available', { recursive: true }); fs.mkdirSync(P.NGINX + '/sites-enabled', { recursive: true });
  let prev = null; try { prev = fs.readFileSync(av, 'utf8'); } catch (e) {}
  fs.writeFileSync(av, content, { mode: mode || 0o644 });
  let linked = true; try { fs.lstatSync(en); } catch (e) { linked = false; }
  if (!linked) fs.symlinkSync(av, en);
  try { sh('nginx', ['-t']); sh('systemctl', ['reload', 'nginx']); } catch (e) {
    if (prev === null) { try { fs.unlinkSync(en); } catch (x) {} try { fs.unlinkSync(av); } catch (x) {} } else fs.writeFileSync(av, prev, { mode: mode || 0o644 });
    throw e;
  }
}
function removeNginx(name) {
  [P.NGINX + '/sites-enabled/' + name, P.NGINX + '/sites-available/' + name].forEach((f) => { try { fs.unlinkSync(f); } catch (e) {} });
}

/* ================= pool config ================= */
function poolConf(s) {
  const cfg = Object.assign(defCfg(), s.cfg || {}), h = s.home;
  const bd = cfg.basedir ? 'php_admin_value[open_basedir] = ' + h + ':/tmp:/usr/share/php:/usr/share/pear:/usr/share/zoneinfo:/etc/ssl/certs:/dev/urandom\n' : '';
  return '; Managed by HostPanel\n[' + s.user + ']\nuser = ' + s.user + '\ngroup = ' + s.user + '\nlisten = /run/php/' + s.user + '.sock\n' +
    'listen.owner = www-data\nlisten.group = www-data\nlisten.mode = 0660\n' +
    'pm = ondemand\npm.max_children = ' + cfg.children + '\npm.process_idle_timeout = 20s\npm.max_requests = 500\nrequest_terminate_timeout = ' + (cfg.exec + 10) + 's\n' +
    'security.limit_extensions = .php\ncatch_workers_output = yes\n' +
    'php_admin_value[upload_tmp_dir] = ' + h + '/tmp\nphp_admin_value[sys_temp_dir] = ' + h + '/tmp\nphp_admin_value[session.save_path] = ' + h + '/tmp\n' +
    'php_admin_value[error_log] = ' + h + '/logs/php_error.log\nphp_admin_flag[log_errors] = on\n' +
    'php_admin_value[memory_limit] = ' + cfg.memory + '\nphp_admin_value[upload_max_filesize] = ' + cfg.upload + '\nphp_admin_value[post_max_size] = ' + (mb(cfg.upload) + 8) + 'M\n' +
    'php_admin_value[max_execution_time] = ' + cfg.exec + '\n' + bd;
}
const poolFile = (ver, s) => P.PHP + '/' + ver + '/fpm/pool.d/' + s.user + '.conf';

/* ================= pool lifecycle (one website = exactly one PHP-FPM pool, in its assigned PHP version) ================= */
// The pool name is the Linux user and the socket is /run/php/<user>.sock, so two PHP versions holding the same pool
// file fight over one socket ("Another FPM instance seems to already listen on ..."). The panel database (site.php,
// the only PHP-version field) is the single source of truth; everything below keeps the disk and the running FPM
// masters in line with it. The socket path itself never changes.
const POOL_MARK = '; Managed by HostPanel';
const RUNDIR = process.env.HP_RUN || '/run/php'; // only used to watch the socket; the socket path inside pools is unchanged
const KEEP_POOLS = new Set(['www', 'hostpanel-pma']); // default and phpMyAdmin pools: never touched by the site code
const plog = (what, msg) => { try { c.auditSys(what, msg); } catch (e) {} };
const sleepMs = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) {} };
const poolDir = (ver) => P.PHP + '/' + ver + '/fpm/pool.d';
const sectionsOf = (b) => (b.match(/^\[[^\]\r\n]+\]/gm) || []).map((x) => x.slice(1, -1));
const optOf = (b, k) => { const m = new RegExp('^\\s*' + k + '\\s*=\\s*(\\S+)', 'm').exec(b); return m ? m[1] : null; };

// Positive identification: a file belongs to website `user` only if it holds exactly one pool section named for that user
// AND is either marked as HostPanel-managed or has the exact shape HostPanel generates (user + socket of that website).
// An older pool without the header still qualifies; www.conf, hostpanel-pma.conf and other people's pools never do.
function ownedBody(f, user) {
  let b; try { b = fs.readFileSync(f, 'utf8'); } catch (e) { return null; }
  if (KEEP_POOLS.has(user)) return null;
  const sec = sectionsOf(b);
  if (sec.length !== 1 || sec[0] !== user) return null;
  if (b.startsWith(POOL_MARK)) return b;
  return optOf(b, 'user') === user && optOf(b, 'listen') === '/run/php/' + user + '.sock' ? b : null;
}
// every installed PHP version that holds a pool file proven to belong to this website
const poolHolders = (user) => sys.phpVersions().filter((v) => ownedBody(poolFile(v, { user }), user) !== null);
// every pool file of every installed PHP version, parsed (read-only; used for conflict and orphan reports)
function scanPools() {
  const out = [];
  for (const v of sys.phpVersions()) {
    let names = []; try { names = fs.readdirSync(poolDir(v)).filter((n) => n.endsWith('.conf')).sort(); } catch (e) {}
    for (const n of names) {
      const f = poolDir(v) + '/' + n; let b; try { b = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
      out.push({ ver: v, file: f, name: n.slice(0, -5), sections: sectionsOf(b), listen: optOf(b.replace(/^\s*;.*$/gm, ''), 'listen'), managed: b.startsWith(POOL_MARK) });
    }
  }
  return out;
}
// two pool files that listen on the same socket (in the same or in different PHP versions)
function socketConflicts(entries) {
  const by = {};
  (entries || scanPools()).forEach((e) => { if (e.listen) (by[e.listen] = by[e.listen] || []).push(e); });
  return Object.keys(by).filter((k) => by[k].length > 1).map((k) => ({ socket: k, files: by[k].map((e) => e.file) }));
}
// HostPanel-managed pools that no website record claims (never touches www/pma or unmarked files)
function orphanPools(d) {
  const users = new Set(((d || load()).sites || []).filter((s) => hasPhp(s.type)).map((s) => s.user));
  return scanPools().filter((e) => e.managed && !KEEP_POOLS.has(e.name) && !users.has(e.name) && e.sections.length === 1 && e.sections[0] === e.name && e.listen === '/run/php/' + e.name + '.sock');
}

// Per-website lock (a file, so the panel, its worker and the CLI cannot change one website's pool at the same moment).
const heldLocks = new Set();
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function withPoolLock(user, fn) {
  if (heldLocks.has(user)) return fn();
  const dir = P.DATA + '/locks', f = dir + '/pool-' + user + '.lock', end = Date.now() + 30000;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (;;) {
    try { const fd = fs.openSync(f, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = 0; try { pid = parseInt(fs.readFileSync(f, 'utf8'), 10); } catch (x) {}
      if (!pid || pid === process.pid || !pidAlive(pid)) { try { fs.unlinkSync(f); } catch (x) {} continue; } // stale lock of a dead process
      if (Date.now() > end) throw new Error('Another change to the PHP settings of this website is still running (pid ' + pid + '). Try again in a minute.');
      sleepMs(200);
    }
  }
  heldLocks.add(user);
  try { return fn(); } finally { heldLocks.delete(user); try { fs.unlinkSync(f); } catch (e) {} }
}

function backupPoolFile(f) {
  const dir = P.DATA + '/pool-backups';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = dir + '/' + f.replace(/^\/+/, '').replace(/\//g, '__') + '.' + c.stamp() + '.bak';
  fs.copyFileSync(f, dest); try { fs.chmodSync(dest, 0o600); } catch (e) {}
  return dest;
}
function backupSiteRecord(s) {
  const dir = P.DATA + '/pool-backups';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = dir + '/site-' + s.domain + '.' + c.stamp() + '.json';
  fs.writeFileSync(dest, JSON.stringify({ domain: s.domain, user: s.user, php: s.php, cfg: s.cfg || {} }, null, 2), { mode: 0o600 });
  return dest;
}
// Syntax-test one version's complete FPM configuration with its own binary (arguments, never a shell string).
function testFpm(v) { sh('php-fpm' + v, ['-t']); plog('FPM_TEST', 'php' + v + '-fpm configuration ok'); }
const fpmUnit = (v) => 'php' + v + '-fpm';
const fpmActive = (v) => c.ok('systemctl', ['is-active', '--quiet', fpmUnit(v)]);
// Test, then reload that version's FPM only (start it if it is down, for example after a failed start). Other versions are untouched.
function reloadFpm(v) {
  testFpm(v);
  if (fpmActive(v)) { sh('systemctl', ['reload', fpmUnit(v)]); plog('FPM_RELOAD', fpmUnit(v)); }
  else { c.soft('systemctl', ['reset-failed', fpmUnit(v)]); sh('systemctl', ['start', fpmUnit(v)]); plog('FPM_START', fpmUnit(v)); }
}
// Which php-fpm master listens on a socket right now (needs root; null when nobody does or ss is unavailable).
function socketOwner(sock) {
  for (const line of c.soft('ss', ['-xlpn']).split('\n')) {
    if (!line.includes(' ' + sock + ' ')) continue;
    const m = /\("([^"]+)",pid=(\d+)/.exec(line), v = m && /^php-fpm(\d+\.\d+)$/.exec(m[1]);
    return { pid: m ? +m[2] : null, comm: m ? m[1] : '', version: v ? v[1] : null };
  }
  return null;
}
// After a version gave a pool up, wait until its master released the socket (or the wanted version holds it).
function waitSocketFree(user, wantVer, ms) {
  const sock = RUNDIR + '/' + user + '.sock', end = Date.now() + (ms || 10000);
  for (;;) {
    if (!fs.existsSync(sock)) return true;
    const o = socketOwner(sock);
    if (!o || !o.version || o.version === wantVer) return true;
    if (Date.now() > end) return false;
    sleepMs(200);
  }
}
// Remove this website's pool from every PHP version except keepVer (null = all). Only files proven to be this website's
// are removed, each backed up first. Returns the versions that were vacated; the caller reloads them.
function removeStrayPools(user, keepVer) {
  const gone = [];
  for (const v of poolHolders(user)) {
    if (v === keepVer) continue;
    const f = poolFile(v, { user });
    const b = backupPoolFile(f);
    try { fs.unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    plog('POOL_REMOVED', f + ' (backup ' + b + ')');
    gone.push(v);
  }
  return gone;
}
// Refuse to create a pool whose socket another pool file (any version, any owner) already claims.
function assertSocketFree(s, ver) {
  const sock = '/run/php/' + s.user + '.sock', mine = poolFile(ver, s);
  const other = scanPools().find((e) => e.listen === sock && e.file !== mine);
  if (other) throw new Error('The PHP-FPM socket ' + sock + ' is already used by ' + other.file + ' - remove or rename that pool first');
}

// Compare the database with the disk and (unless dryRun) repair drift: strays are removed, the assigned pool is rewritten
// if missing, and only the PHP-FPM versions involved are reloaded. Runs at panel start and from `hostpanel-cli fix-pools`.
function reconcilePools(opts) {
  opts = opts || {};
  const d = load(), report = [];
  for (const s of d.sites || []) {
    if (!hasPhp(s.type) || !s.php) continue;
    const r = { domain: s.domain, user: s.user, assigned: s.php, found: poolHolders(s.user), actions: [], error: null };
    report.push(r);
    const strays = r.found.filter((v) => v !== s.php), missing = !r.found.includes(s.php);
    if (!strays.length && !missing) continue;
    if (!sys.phpVersions().includes(s.php)) { r.error = 'assigned PHP ' + s.php + ' is not installed - nothing changed'; continue; }
    if (opts.dryRun) {
      strays.forEach((v) => r.actions.push('would remove ' + poolFile(v, s)));
      if (missing) r.actions.push('would write ' + poolFile(s.php, s));
      continue;
    }
    try {
      withPoolLock(s.user, () => {
        const errs = [], again = poolHolders(s.user); // re-read inside the lock
        const st = again.filter((v) => v !== s.php), miss = !again.includes(s.php);
        st.forEach((v) => { const b = backupPoolFile(poolFile(v, s)); fs.unlinkSync(poolFile(v, s)); plog('POOL_REMOVED', poolFile(v, s) + ' (backup ' + b + ')'); r.actions.push('removed ' + poolFile(v, s) + ' (backup: ' + b + ')'); });
        st.forEach((v) => { try { reloadFpm(v); r.actions.push('reloaded php' + v + '-fpm'); } catch (e) { errs.push('php' + v + '-fpm: ' + errMsg(e)); } });
        if (st.length && !waitSocketFree(s.user, s.php)) errs.push('another PHP-FPM master still holds ' + RUNDIR + '/' + s.user + '.sock');
        if (miss) { fs.writeFileSync(poolFile(s.php, s), poolConf(s)); plog('POOL_WRITTEN', poolFile(s.php, s)); r.actions.push('wrote ' + poolFile(s.php, s)); }
        if (st.length || miss || !fpmActive(s.php)) { reloadFpm(s.php); r.actions.push('reloaded php' + s.php + '-fpm'); }
        if (errs.length) r.error = errs.join('; ');
        plog('POOL_RECONCILED', s.domain + ': kept PHP ' + s.php + ', removed ' + (st.join(', ') || 'none'));
      });
    } catch (e) { r.error = errMsg(e); plog('POOL_RECONCILE_FAILED', s.domain + ': ' + r.error); }
  }
  return report;
}
// Orphans (managed pools no website claims) are reported, never removed unless the administrator asks for it.
function pruneOrphans(opts) {
  const out = [];
  for (const e of orphanPools()) {
    if (opts && opts.dryRun) { out.push('would remove ' + e.file); continue; }
    const b = backupPoolFile(e.file); fs.unlinkSync(e.file); plog('POOL_ORPHAN_REMOVED', e.file + ' (backup ' + b + ')');
    try { reloadFpm(e.ver); out.push('removed ' + e.file + ' (backup: ' + b + '), reloaded php' + e.ver + '-fpm'); } catch (x) { out.push('removed ' + e.file + '; reload of php' + e.ver + '-fpm failed: ' + errMsg(x)); }
  }
  return out;
}
// Read-only view for `hostpanel-cli pools`: database version, pool files on disk, who owns the socket.
function poolStatus() {
  return (load().sites || []).filter((s) => hasPhp(s.type)).map((s) => {
    const found = poolHolders(s.user), o = socketOwner(RUNDIR + '/' + s.user + '.sock');
    return { domain: s.domain, user: s.user, assigned: s.php, found, owner: o, ok: found.length === 1 && found[0] === s.php && (!o || !o.version || o.version === s.php) };
  });
}
function poolAudit() { const e = scanPools(); return { conflicts: socketConflicts(e), orphans: orphanPools().map((x) => x.file) }; }

/* ================= base setup (idempotent, runs at every panel start) ================= */
const SSL_SNIPPET = 'ssl_protocols TLSv1.2 TLSv1.3;\nssl_prefer_server_ciphers off;\n' +
  'ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;\n' +
  'ssl_session_timeout 1d;\nssl_session_cache shared:HPSSL:10m;\nssl_session_tickets off;\n';
const MAPS_CONF = '# Managed by HostPanel\nmap $http_upgrade $hp_conn_upgrade {\n  default upgrade;\n  \'\' close;\n}\n';
const SSHD_BODY = (pw) => '# Managed by HostPanel - do not edit (changes are overwritten)\n' +
  'Match Group hpshell\n  PasswordAuthentication yes\n  PubkeyAuthentication yes\n  AuthorizedKeysFile .ssh/authorized_keys\n  PermitTTY yes\n  AllowTcpForwarding no\n  X11Forwarding no\n  AllowAgentForwarding no\n  PermitTunnel no\n' +
  'Match Group hpsftp\n  ChrootDirectory %h\n  ForceCommand internal-sftp -d /public_html -u 027\n' +
  '  AuthorizedKeysFile ' + P.KEYS + '/%u\n  PasswordAuthentication ' + (pw ? 'yes' : 'no') + '\n  AllowTcpForwarding no\n  X11Forwarding no\n  AllowAgentForwarding no\n  PermitTunnel no\n  PermitTTY no\n';

function writeSshd() {
  const d = load(), body = SSHD_BODY(d.settings.sftpPassword), f = P.SSHD_D + '/99-hostpanel.conf';
  let prev = null; try { prev = fs.readFileSync(f, 'utf8'); } catch (e) {}
  if (prev === body) return false;
  fs.mkdirSync(P.SSHD_D, { recursive: true });
  let conf = ''; try { conf = fs.readFileSync(P.SSHD_CONF, 'utf8'); } catch (e) {}
  let confPrev = null;
  if (conf && !/^\s*Include\s+\S*sshd_config\.d/m.test(conf)) { confPrev = conf; fs.writeFileSync(P.SSHD_CONF, 'Include ' + P.SSHD_D + '/*.conf\n' + conf); }
  fs.writeFileSync(f, body);
  try { sh('sshd', ['-t']); } catch (e) {
    if (prev === null) { try { fs.unlinkSync(f); } catch (x) {} } else fs.writeFileSync(f, prev);
    if (confPrev !== null) fs.writeFileSync(P.SSHD_CONF, confPrev);
    throw e;
  }
  try { sh('systemctl', ['reload', sys.SSHSVC]); } catch (e) {}
  return true;
}

function ensureShellUser(s, password) {
  if (!c.ok('getent', ['group', 'hpshell'])) sh('groupadd', ['--system', 'hpshell']);
  if (s.type === 'node' && !c.ok('getent', ['group', 'hpnode'])) sh('groupadd', ['--system', 'hpnode']);
  const shellGroups = s.type === 'node' ? 'hpshell,hpnode' : 'hpshell';
  if (!c.ok('getent', ['passwd', s.user])) sh('useradd', ['-M', '-d', s.home, '-s', '/bin/bash', '-U', '-G', shellGroups, s.user]);
  else {
    if (!c.ok('getent', ['group', s.user])) sh('groupadd', ['--system', s.user]);
    // Exact supplementary groups remove the legacy SFTP-only group while preserving site isolation.
    sh('usermod', ['-g', s.user, '-G', shellGroups, '-s', '/bin/bash', '-d', s.home, s.user]);
  }
  if (password) sh('chpasswd', [], s.user + ':' + password);
  fs.mkdirSync(s.home, { recursive: true, mode: 0o750 });
  ['', '/public_html', '/tmp', '/logs', '/.ssh', '/.local', '/.local/bin', '/.local/lib', '/.local/share', '/.local/share/composer', '/.local/share/composer/vendor', '/.local/share/composer/vendor/bin'].forEach((x) => fs.mkdirSync(s.home + x, { recursive: true }));
  sh('chown', [s.user + ':www-data', s.home]); sh('chmod', ['2710', s.home]);
  sh('chown', [s.user + ':www-data', s.root]); sh('chmod', ['2750', s.root]);
  sh('chown', [s.user + ':' + s.user, s.home + '/tmp', s.home + '/logs', s.home + '/.ssh']);
  sh('chown', ['-R', s.user + ':' + s.user, s.home + '/.local']);
  sh('chmod', ['700', s.home + '/tmp']); sh('chmod', ['750', s.home + '/logs']); sh('chmod', ['700', s.home + '/.ssh']); sh('chmod', ['700', s.home + '/.local']);
  const nodePath = s.type === 'node' && s.nodeVersion ? runtime.nodeBin(s) + ':' : '';
  const shellRc = '# HostPanel per-site shell environment\nexport PATH="$HOME/.local/bin:$HOME/.local/share/composer/vendor/bin:' + nodePath + '/usr/local/bin:/usr/bin:/bin"\nexport npm_config_prefix="$HOME/.local"\nexport npm_config_cache="$HOME/tmp/npm-cache"\nexport PYTHONUSERBASE="$HOME/.local"\nexport COMPOSER_HOME="$HOME/.local/share/composer"\numask 0027\n';
  fs.writeFileSync(s.home + '/.bashrc', shellRc, { mode: 0o640 });
  fs.writeFileSync(s.home + '/.profile', '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n', { mode: 0o640 });
  sh('chown', [s.user + ':' + s.user, s.home + '/.bashrc', s.home + '/.profile']);
  // Preserve existing centrally stored keys during the SFTP-to-shell migration.
  const oldKeys = P.KEYS + '/' + s.user;
  if (fs.existsSync(oldKeys) && !fs.existsSync(s.home + '/.ssh/authorized_keys')) {
    fs.copyFileSync(oldKeys, s.home + '/.ssh/authorized_keys');
    sh('chown', [s.user + ':' + s.user, s.home + '/.ssh/authorized_keys']); sh('chmod', ['600', s.home + '/.ssh/authorized_keys']);
  }
}

function migrateShellUsers() {
  const d = load(); let changed = false;
  if (!c.ok('getent', ['group', 'hpshell'])) sh('groupadd', ['--system', 'hpshell']);
  if ((d.sites || []).some((s) => s.type === 'node') && !c.ok('getent', ['group', 'hpnode'])) sh('groupadd', ['--system', 'hpnode']);
  const versions = runtime.nodeVersions();
  for (const s of d.sites || []) {
    try {
      const profileChanged = s.type === 'node' && (!s.nodeVersion || !versions.includes(String(s.nodeVersion)));
      if (profileChanged) {
        if (!versions.length) throw new Error('Node.js site ' + s.domain + ' needs a managed Node.js runtime; install one from HostPanel Settings.');
        s.nodeVersion = versions[versions.length - 1]; changed = true;
      }
      if (!s.shellAccessVersion || profileChanged) { ensureShellUser(s, null); s.shellAccessVersion = 1; changed = true; }
      if (s.type === 'node' && !s.pm2ManagedVersion) {
        try { sh('systemctl', ['stop', runtime.unitName(s)]); } catch (e) {}
        runtime.install(s);
        runtime.action(s, 'start');
        s.pm2ManagedVersion = 1; changed = true;
      }
    } catch (e) { c.auditSys('SSH_USER_MIGRATION_FAILED', s.domain + ': ' + errMsg(e)); throw e; }
  }
  if (changed) save(d);
}

function ensureSiteNginx() {
  const d = load();
  for (const s of d.sites || []) {
    const available = P.NGINX + '/sites-available/' + s.domain + '.conf';
    const enabled = P.NGINX + '/sites-enabled/' + s.domain + '.conf';
    let hasAvailable = fs.existsSync(available), hasEnabled = false;
    try {
      const st = fs.lstatSync(enabled);
      hasEnabled = st.isSymbolicLink() && hasAvailable && fs.realpathSync(enabled) === fs.realpathSync(available);
      if (!hasEnabled) fs.unlinkSync(enabled);
    } catch (e) {}
    // 1.1.0/1.1.1 could write a literal backslash-n instead of a line break into SSL vhosts: regenerate such a file.
    let broken = false;
    if (hasAvailable && !s.customVhost) { try { broken = /;\\n\s/.test(fs.readFileSync(available, 'utf8')); } catch (e) {} }
    if (!hasAvailable || !hasEnabled || broken) {
      try { applyNginx(s.domain + '.conf', nginxConf(s)); }
      catch (e) { c.auditSys('NGINX_SITE_REPAIR_FAILED', s.domain + ': ' + errMsg(e)); throw e; }
    }
  }
}
function ensureBase() {
  const t = (fn, what) => { try { fn(); } catch (e) { c.auditSys('ENSURE_FAILED', what + ': ' + errMsg(e)); console.error('[hostpanel] ' + what + ': ' + errMsg(e)); } };
  t(() => fs.mkdirSync(P.WEBROOT, { recursive: true, mode: 0o755 }), 'webroot');
  t(() => { fs.mkdirSync(P.NGINX + '/snippets', { recursive: true }); writeIfChanged(P.NGINX + '/snippets/hostpanel-ssl.conf', SSL_SNIPPET); }, 'nginx ssl snippet');
  t(() => { // heal an old installer's duplicate "server_tokens" (nginx refuses to load two)
    const ours = P.NGINX + '/conf.d/00-hostpanel.conf', main = P.NGINX + '/nginx.conf';
    let m = ''; try { m = fs.readFileSync(main, 'utf8'); } catch (e) { return; }
    if (/^\s*server_tokens\s/m.test(m)) {
      if (/^\s*server_tokens\s+(?!off\b)[^;]*;/m.test(m)) fs.writeFileSync(main, m.replace(/^(\s*)server_tokens\s+[^;]*;/m, '$1server_tokens off;'));
      try { fs.unlinkSync(ours); } catch (e) {}
    }
  }, 'server_tokens duplicate');
  t(() => { fs.mkdirSync(P.NGINX + '/conf.d', { recursive: true }); writeIfChanged(P.NGINX + '/conf.d/hostpanel-maps.conf', MAPS_CONF); }, 'nginx maps');
  t(() => {
    const dir = P.LE + '/renewal-hooks/deploy';
    fs.mkdirSync(dir, { recursive: true });
    writeIfChanged(dir + '/hostpanel-reload.sh', '#!/bin/sh\nsystemctl reload nginx\n', 0o755);
    try { fs.chmodSync(dir + '/hostpanel-reload.sh', 0o755); } catch (e) {}
  }, 'certbot deploy hook');
  t(() => { if (!c.ok('getent', ['group', 'hpsftp'])) sh('groupadd', ['-f', 'hpsftp']); }, 'legacy sftp group');
  t(() => { if (!c.ok('getent', ['group', 'hpshell'])) sh('groupadd', ['--system', 'hpshell']); }, 'shell group');
  t(() => fs.mkdirSync(P.KEYS, { recursive: true, mode: 0o755 }), 'sftp keys dir');
  t(() => writePhpIni(load().settings.phpPolicy, true), 'php ini');
  t(writeSshd, 'sshd access drop-in');
  t(migrateShellUsers, 'migrate website SSH users');
  t(() => { const r = reconcilePools(); r.filter((x) => x.error).forEach((x) => { throw new Error(x.domain + ': ' + x.error); }); }, 'reconcile PHP-FPM pools');
  t(() => { const a = poolAudit(); a.conflicts.forEach((x) => plog('POOL_SOCKET_CONFLICT', x.socket + ' <- ' + x.files.join(', '))); a.orphans.forEach((f) => plog('POOL_ORPHAN', f + ' (no website claims it; see: hostpanel-cli pools)')); }, 'audit PHP-FPM pools');
  t(ensureSiteNginx, 'ensure per-site Nginx configurations');
}


// Site homes are root-owned (required by the SFTP chroot), so `userdel -r` refuses to delete them.
// Remove explicitly, but only ever a folder that looks exactly like one we created.
const HOME_RE = /^[a-z_][a-z0-9_-]{2,31}$/;
function rmHome(home) {
  if (!home || path.dirname(home) !== P.HOMES || !HOME_RE.test(path.basename(home))) throw new Error('Refusing to remove ' + home);
  fs.rmSync(home, { recursive: true, force: true });
}

/* ================= sites ================= */
// SSL is never requested here: like CloudPanel, the certificate is issued manually from the site's SSL section.
// (f.autoSsl is still honoured for scripted use; the UI no longer offers it.)
function createSiteCore(f) {
  const d = load();
  const domain = String(f.domain || '').trim().toLowerCase().replace(/^www\./, '');
  if (!DOMAIN_RE.test(domain)) throw new Error('Invalid domain');
  if (d.sites.find((x) => x.domain === domain)) throw new Error('Site already exists');
  if (d.settings.panelDomain === domain) throw new Error('That domain is used by the panel itself');
  const type = TYPES.includes(f.type) ? f.type : 'php';
  const s = { domain, type, user: cleanSiteUser(f.sshUsername, siteUser(domain)), created: new Date().toISOString(), ssl: false, certNames: [], cfg: defCfg(), autoSsl: f.autoSsl === true || f.autoSsl === '1', ownerId: f.ownerId || 'system', shellAccessVersion: 1 };
  if (type === 'node') {
    const availableNode = runtime.nodeVersions();
    if (!availableNode.length) throw new Error('No managed Node.js runtime is installed. Install Node.js from HostPanel Settings first.');
    s.nodeVersion = runtime.cleanNodeVersion(f.nodeVersion || availableNode[availableNode.length - 1]);
    s.pm2ManagedVersion = 1;
  }
  if (s.ownerId !== 'system' && !(d.users || []).some((u) => u.id === s.ownerId)) throw new Error('That client does not exist');
  if (d.sites.some((x) => x.user === s.user) || c.ok('getent', ['passwd', s.user])) throw new Error('That SSH username is already in use');
  s.home = P.HOMES + '/' + s.user; s.root = s.home + '/public_html';
  if (isProxyType(type)) {
    s.port = parseInt(f.port, 10) || (type === 'proxy' ? NaN : runtime.nextPort(d));
    if (!(s.port >= 1024 && s.port <= 65535)) throw new Error('Port must be 1024-65535');
    if (s.port === c.PORT || s.port === 8444) throw new Error('That port belongs to the panel');
    if (type !== 'proxy' && d.sites.some((x) => x.port === s.port)) throw new Error('Port ' + s.port + ' is already used by another website');
    if (type !== 'proxy') { s.cmd = runtime.cleanCmd(f.cmd, type); s.docroot = s.root; }
  } else if (type === 'static') {
    s.docroot = s.root;
  } else {
    s.php = String(f.php || '');
    if (!sys.phpVersions().includes(s.php)) throw new Error('PHP version not installed');
    if (!c.ok('systemctl', ['cat', 'php' + s.php + '-fpm'])) throw new Error('The PHP ' + s.php + ' FPM service is not available');
    s.docroot = type === 'laravel' ? s.root + '/public' : s.root;
  }
  const email = String(f.email || d.email || '').trim();
  if (s.autoSsl && email && !EMAIL_RE.test(email)) throw new Error('Invalid email for Let\'s Encrypt');
  const pass = String(f.sshPassword || rand(9));
  const pwProblem = require('./passwords').problem(pass, 12, 128);
  if (pwProblem) throw new Error('SSH password: ' + pwProblem);
  if (/[:\r\n]/.test(pass)) throw new Error('SSH password cannot contain a colon or newline');
  const undo = [];
  try {
    if (c.ok('getent', ['passwd', s.user])) throw new Error('The generated Linux username is already in use; contact the administrator.');
    undo.push(() => { try { sh('userdel', ['-f', s.user]); } finally { rmHome(s.home); } });
    ensureShellUser(s, pass);
    ['', '/public_html', '/tmp', '/logs'].forEach((x) => fs.mkdirSync(s.home + x, { recursive: true }));
    fs.mkdirSync(s.docroot || s.root, { recursive: true });
    if (type === 'static') fs.writeFileSync(s.docroot + '/index.html', '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + domain + '</title><h1>' + domain + '</h1><p>Your static website is ready. Upload your files to public_html.</p></html>\n', { mode: 0o640 });
    else if (type === 'node' || type === 'python') { const ph = runtime.placeholder(type); fs.writeFileSync(s.docroot + '/' + ph.name, ph.body, { mode: 0o640 }); }
    else if (type !== 'proxy') fs.writeFileSync(s.docroot + '/index.php', '<?php echo "<h1>' + domain + '</h1><p>Site is ready. Upload your files to public_html.</p>";\n', { mode: 0o640 });
    // The site user owns its home and gets a normal shell; the web root keeps www-data as its setgid group.
    sh('chown', ['-R', s.user + ':www-data', s.root]); sh('chmod', ['2750', s.root]);
    sh('chown', [s.user + ':' + s.user, s.home + '/tmp', s.home + '/logs']);
    sh('chmod', ['700', s.home + '/tmp']); sh('chmod', ['750', s.home + '/logs']);
    if (hasPhp(type)) {
      // A website's pool is created only in its own PHP version, under a lock, after proving the socket is free.
      const pf = poolFile(s.php, s);
      withPoolLock(s.user, () => {
        const left = removeStrayPools(s.user, s.php); // leftovers of an earlier website with this user name
        left.forEach((v) => { try { reloadFpm(v); } catch (e) {} });
        assertSocketFree(s, s.php);
        fs.writeFileSync(pf, poolConf(s)); plog('POOL_WRITTEN', pf);
        // undo = remove the file, then make FPM forget it (the other way round would leave a running pool without a file)
        undo.push(() => { try { fs.unlinkSync(pf); } catch (e) {} try { reloadFpm(s.php); } catch (e) {} });
        reloadFpm(s.php); // validates the whole configuration with this version's own binary before reloading
      });
    }
    if (type === 'node' || type === 'python') { runtime.install(s); undo.push(() => runtime.remove(s)); }
    applyNginx(domain + '.conf', nginxConf(s));
    undo.push(() => removeNginx(domain + '.conf'));
  } catch (e) { undo.reverse().forEach((fn) => { try { fn(); } catch (x) {} }); throw e; }
  d.sites.push(s); if (email && EMAIL_RE.test(email)) d.email = email; save(d);
  if (type === 'node') { try { runtime.action(s, 'start'); } catch (e) { c.auditSys('APP_START_FAILED', domain + ': ' + errMsg(e)); } }
  let msg = 'Site created: ' + domain + '\nSSH host: this server, port 22 (interactive Bash shell)\nSSH user: ' + s.user + '\nPassword: ' + pass +
    '\nWeb root: ' + (s.docroot || s.root).replace(s.home, '') + (isProxyType(type) ? '\nProxy -> 127.0.0.1:' + s.port : '') + '\n(Password is shown only once)';
  if (s.autoSsl && !email) msg += '\n\nAuto-SSL: add a Let\'s Encrypt email in Settings, then it will run by itself.';
  else if (s.autoSsl) { try { queueSsl(domain, email, false); msg += '\n\nLet\'s Encrypt: requested. Progress: Tasks page.'; } catch (e) { msg += '\n\nLet\'s Encrypt will be retried automatically (' + errMsg(e) + ').'; } }
  else msg += '\n\nSSL: when the domain\'s DNS points to this server, open Manage -> SSL certificate and press "Issue certificate".';
  return { msg, pass, site: s };
}
// Text for the web UI (the SFTP password is shown once). The billing API uses createSiteCore for the structured result.
const createSite = (f) => createSiteCore(f).msg;

const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// keep = file names of the final backup that was just taken; every other backup of this website and of its databases goes too.
function finalDeleteSite(domain, keep) {
  const d = load(), s = d.sites.find((x) => x.domain === domain);
  if (!s) throw new Error('Site not found');
  const t = (fn) => { try { fn(); } catch (e) {} };
  const siteDbs = d.dbs.filter((x) => x.site === domain).map((x) => x.name);
  removeNginx(s.domain + '.conf');
  t(() => fs.rmSync(customSslDir(s.domain), { recursive: true, force: true }));
  // Also remove a Let's Encrypt certificate that was issued but never activated (for example when nginx rejected the SSL vhost):
  // a leftover lineage makes certbot say "not yet due for renewal" the next time the same domain is created.
  if (s.sslMode !== 'custom' && (s.ssl || sys.certExists(s.domain))) t(() => sh('certbot', ['delete', '--cert-name', s.domain, '--non-interactive']));
  if (s.type === 'node' || s.type === 'python') t(() => runtime.remove(s));
  t(() => dbs.dropPma(s.domain));
  t(() => dbs.purgeSite(s.domain)); // every database and database user of this website
  // web server logs (current and rotated)
  t(() => { const re = new RegExp('^' + reEsc(s.domain) + '\\.(access|error)\\.log(\\.\\d+)?(\\.gz)?$'); for (const n of fs.readdirSync(P.NGLOG)) if (re.test(n)) t(() => fs.unlinkSync(P.NGLOG + '/' + n)); });
  // earlier backups of the website and of its databases (the final one taken a moment ago is kept)
  t(() => {
    const re = new RegExp('^(site-' + reEsc(s.domain) + (siteDbs.length ? '|db-(?:' + siteDbs.map(reEsc).join('|') + ')' : '') + ')-\\d{14}\\.(tar\\.gz|sql\\.gz)$');
    for (const n of fs.readdirSync(P.BACKUPS)) if (re.test(n) && !(keep || []).includes(n)) t(() => fs.unlinkSync(P.BACKUPS + '/' + n));
  });
  if (hasPhp(s.type)) { // only pools proven to belong to this website (its assigned version first, then any stray copy)
    t(() => withPoolLock(s.user, () => {
      const vers = removeStrayPools(s.user, null);
      vers.forEach((v) => t(() => reloadFpm(v)));
      if (poolHolders(s.user).length) plog('POOL_DELETE_LEFTOVER', s.domain + ': a pool file could not be removed');
    }));
  }
  t(() => fs.unlinkSync(P.KEYS + '/' + s.user));
  t(() => sh('crontab', ['-r', '-u', s.user]));
  t(() => sh('pkill', ['-u', s.user]));
  t(() => sh('userdel', ['-f', s.user]));
  t(() => { if (c.ok('getent', ['group', s.user])) sh('groupdel', [s.user]); });
  t(() => rmHome(s.home)); // the home is root-owned (SFTP chroot), so 'userdel -r' would silently keep the files
  sh('nginx', ['-t']); sh('systemctl', ['reload', 'nginx']);
  const fresh = load(); // reload: the database purge above changed the registry
  fresh.sites = fresh.sites.filter((x) => x.domain !== domain); save(fresh);
  t(() => dbs.detachSite(domain)); // only matters for a database that could not be dropped: it stays, as administrator-owned
  c.auditSys('SITE_DELETED', domain);
}
const tarStep = (file, user) => [
  ['bash', ['-c', 'tar --warning=no-file-changed -czf "$1" -C "$2" "$3"; rc=$?; [ "$rc" -le 1 ]', 'bash', file, P.HOMES, user]],
  ['chmod', ['600', file]]
];
function deleteSite(domain, skipBackup, confirm) {
  const s = getSite(load(), domain);
  if (confirm !== domain) throw new Error('Confirmation did not match the domain name - nothing was deleted');
  if (skipBackup) { finalDeleteSite(domain); return 'Site deleted: ' + domain + ' (no backup was kept)'; }
  sys.requireDisk(P.BACKUPS, 90, 'the final backup (tick "Skip the final backup" to delete without one)');
  const st = c.stamp(), siteFile = 'site-' + domain + '-' + st + '.tar.gz', keep = [siteFile];
  const steps = tarStep(P.BACKUPS + '/' + siteFile, s.user);
  // the site's databases are dumped into the final backup too, because they are deleted with the site
  load().dbs.filter((x) => x.site === domain).forEach((x) => { dumpSteps(x.name, P.BACKUPS + '/db-' + x.name + '-' + st + '.sql').forEach((y) => steps.push(y)); keep.push('db-' + x.name + '-' + st + '.sql.gz'); });
  runSteps('Final backup + delete ' + domain, steps, () => finalDeleteSite(domain, keep));
  return 'Taking a final backup (files and databases) first; the website and everything that belongs to it is deleted when it finishes (see Tasks). The final backup stays in Backups.';
}

function setOwner(domain, ownerId) {
  const d = load(), s = getSite(d, domain);
  if (ownerId && ownerId !== 'system' && !d.users.some((u) => u.id === ownerId && u.active !== false)) throw new Error('That client does not exist');
  s.ownerId = ownerId || 'system'; save(d);
  dbs.reassignOwner(domain, s.ownerId);
}

/* ---------- php settings / version ---------- */
// All PHP-version changes of one website are serialised by a lock; the database is only written when everything worked.
function updatePhp(domain, f) { return withPoolLock(getSite(load(), domain).user, () => updatePhpLocked(domain, f)); }
function updatePhpLocked(domain, f) {
  const d = load(), s = getSite(d, domain);
  if (!hasPhp(s.type)) throw new Error('This website type has no PHP settings');
  const ver = String(f.php || s.php);
  if (!sys.phpVersions().includes(ver)) throw new Error('PHP version not installed');
  if (!c.ok('systemctl', ['cat', fpmUnit(ver)])) throw new Error('The PHP ' + ver + ' FPM service is not available');
  const cfg = cleanCfg(f, s.cfg);
  const oldVer = s.php, oldPool = poolFile(oldVer, s);
  // What the old version ran before (used to roll back exactly); regenerate it rather than ever restoring an empty file.
  const prior = ownedBody(oldPool, s.user), oldBody = prior || poolConf(s);
  const ns = Object.assign({}, s, { php: ver, cfg });
  const newPool = poolFile(ver, ns), newBody = poolConf(ns);
  const changed = ownedBody(newPool, s.user) !== newBody;
  // Backups first: the website's record and every pool file of this website, in any version.
  const metaBackup = backupSiteRecord(s);
  poolHolders(s.user).forEach((v) => backupPoolFile(poolFile(v, s)));
  plog('PHP_CHANGE_START', domain + ': PHP ' + oldVer + ' -> ' + ver + ' (record backup ' + metaBackup + ')');
  let vacated = [], wrote = false;
  try {
    // 1. new pool in the chosen version; the same-version case rewrites only when something changed
    if (changed) { fs.writeFileSync(newPool, newBody); wrote = true; plog('POOL_WRITTEN', newPool); }
    // 2. validate the chosen version's whole configuration BEFORE the old version gives anything up
    testFpm(ver);
    // 3. the pool leaves EVERY other PHP version (not only the one the database remembered) - never two copies of one pool
    vacated = removeStrayPools(s.user, ver);
    // 4. the versions that gave the pool up reload first, so their masters release /run/php/<user>.sock ...
    vacated.forEach(reloadFpm);
    if (vacated.length && !waitSocketFree(s.user, ver)) throw new Error('PHP ' + vacated.join(', ') + ' still holds the socket of ' + domain + '; nothing was changed');
    // 5. ... before the chosen version reloads (or starts) and binds it
    if (changed || vacated.length || !fpmActive(ver)) reloadFpm(ver);
    applyNginx(domain + '.conf', nginxConf(ns)); // same socket path; validated with nginx -t and restored by applyNginx on failure
  } catch (e) {
    // Roll back to exactly one pool, in the old version, and make every involved FPM agree with the files on disk.
    plog('PHP_CHANGE_FAILED', domain + ': ' + errMsg(e));
    try {
      if (ver !== oldVer) { try { fs.unlinkSync(newPool); } catch (x) {} }
      fs.writeFileSync(oldPool, oldBody);
      removeStrayPools(s.user, oldVer);
      if (ver !== oldVer) { try { reloadFpm(ver); } catch (x) {} waitSocketFree(s.user, oldVer); }
      reloadFpm(oldVer);
      plog('PHP_CHANGE_ROLLED_BACK', domain + ': back on PHP ' + oldVer);
    } catch (x) { plog('PHP_ROLLBACK_FAILED', domain + ': ' + errMsg(x)); }
    throw e;
  }
  s.php = ver; s.cfg = cfg; save(d);
  const left = poolHolders(s.user);
  if (left.length !== 1 || left[0] !== ver) plog('POOL_DUPLICATE_AFTER_UPDATE', domain + ': expected only PHP ' + ver + ', found ' + (left.join(', ') || 'none'));
  plog('PHP_CHANGE_DONE', domain + ': PHP ' + ver);
  return 'PHP settings saved (PHP ' + ver + ')' + (vacated.length ? '; pool removed from PHP ' + vacated.join(', ') : '');
}

/* ---------- sftp ---------- */
const KEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]{20,2000}( [^\r\n]{0,80})?$/;
function getKeys(s) { try { return fs.readFileSync(s.home + '/.ssh/authorized_keys', 'utf8'); } catch (e) { try { return fs.readFileSync(P.KEYS + '/' + s.user, 'utf8'); } catch (x) { return ''; } } }
function saveKeys(domain, text) {
  const s = getSite(load(), domain);
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((x) => x.trim()).filter(Boolean);
  if (lines.length > 10) throw new Error('At most 10 keys');
  lines.forEach((l, i) => { if (!KEY_RE.test(l)) throw new Error('Line ' + (i + 1) + ' is not a valid SSH public key'); });
  const dir = s.home + '/.ssh', f = dir + '/authorized_keys';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lines.length) { try { fs.unlinkSync(f); } catch (e) {} return 'SSH keys removed'; }
  fs.writeFileSync(f, lines.join('\n') + '\n', { mode: 0o600 });
  sh('chown', [s.user + ':' + s.user, dir, f]); sh('chmod', ['700', dir]); sh('chmod', ['600', f]);
  return 'Saved ' + lines.length + ' SSH key(s)';
}
function newSftpPassword(domain) {
  const s = getSite(load(), domain), pass = rand(9);
  sh('chpasswd', [], s.user + ':' + pass);
  return { user: s.user, pass };
}
function resetSftpPassword(domain) {
  const r = newSftpPassword(domain);
  return 'New SSH password for ' + r.user + ': ' + r.pass + '\n(shown only once)';
}

function changeSshUsername(domain, requested) { return withPoolLock(getSite(load(), domain).user, () => changeSshUsernameLocked(domain, requested)); }
function changeSshUsernameLocked(domain, requested) {
  const d = load(), s = getSite(d, domain), oldUser = s.user;
  const newUser = cleanSiteUser(requested, '');
  if (newUser === oldUser) throw new Error('That is already the SSH username');
  if (d.sites.some((x) => x.domain !== domain && x.user === newUser) || c.ok('getent', ['passwd', newUser])) throw new Error('That SSH username is already in use');
  const oldHome = s.home, newHome = P.HOMES + '/' + newUser;
  if (fs.existsSync(newHome)) throw new Error('The target home directory already exists');
  const oldPool = hasPhp(s.type) ? poolFile(s.php, s) : null;
  const newSite = Object.assign({}, s, { user: newUser, home: newHome, root: newHome + '/public_html' });
  newSite.docroot = s.docroot ? s.docroot.replace(oldHome, newHome) : newSite.root;
  if (s.type === 'node' || s.type === 'python' || s.type === 'proxy') newSite.docroot = newSite.root;
  // Stop services before moving the account's home and its private runtime state.
  if (runtime.KINDS[s.type]) runtime.remove(s);
  if (oldPool && fs.existsSync(oldPool)) { sh('systemctl', ['stop', 'php' + s.php + '-fpm']); fs.renameSync(oldPool, oldPool + '.hp-rename-backup'); }
  let userRenamed = false, homeMoved = false;
  try {
    sh('usermod', ['-l', newUser, oldUser]); userRenamed = true;
    if (c.ok('getent', ['group', oldUser])) sh('groupmod', ['-n', newUser, oldUser]);
    fs.renameSync(oldHome, newHome); homeMoved = true;
    sh('usermod', ['-d', newHome, newUser]);
    const oldKey = P.KEYS + '/' + oldUser, newKey = P.KEYS + '/' + newUser;
    if (fs.existsSync(oldKey)) fs.renameSync(oldKey, newKey);
    if (hasPhp(s.type)) {
      fs.writeFileSync(poolFile(s.php, newSite), poolConf(newSite), { mode: 0o644 });
      sh('php-fpm' + s.php, ['-t']); sh('systemctl', ['start', 'php' + s.php + '-fpm']);
      try { fs.unlinkSync(oldPool + '.hp-rename-backup'); } catch (e) {}
      // a copy under the OLD user name in another PHP version would refer to a user that no longer exists
      try { removeStrayPools(oldUser, null).forEach((v) => { try { reloadFpm(v); } catch (x) {} }); } catch (e) {}
    }
    if (runtime.KINDS[s.type]) { runtime.install(newSite); runtime.action(newSite, 'start'); }
    // Keep the website's files, ownership, SSL and client assignment intact.
    Object.assign(s, { user: newUser, home: newHome, root: newSite.root, docroot: newSite.docroot });
    if (hasPhp(s.type) || s.type === 'static' || isProxyType(s.type)) applyNginx(domain + '.conf', nginxConf(s));
    save(d);
    c.auditSys('SSH_USERNAME_CHANGED', domain + ': ' + oldUser + ' -> ' + newUser);
    return 'SSH username changed from ' + oldUser + ' to ' + newUser + '. Existing files and website configuration were preserved.';
  } catch (e) {
    try { if (runtime.KINDS[newSite.type]) runtime.remove(newSite); } catch (x) {}
    try { if (homeMoved) fs.renameSync(newHome, oldHome); } catch (x) {}
    try { if (userRenamed) { sh('usermod', ['-l', oldUser, newUser]); if (c.ok('getent', ['group', newUser])) sh('groupmod', ['-n', oldUser, newUser]); } } catch (x) {}
    if (oldPool && fs.existsSync(oldPool + '.hp-rename-backup')) { try { fs.renameSync(oldPool + '.hp-rename-backup', oldPool); sh('systemctl', ['start', 'php' + s.php + '-fpm']); } catch (x) {} }
    if (runtime.KINDS[s.type]) { try { runtime.install(s); runtime.action(s, 'start'); } catch (x) {} }
    throw e;
  }
}

/* ================= Let's Encrypt (webroot) ================= */
const CERTBOT_SH = 'certbot certonly --webroot -w "$1" --non-interactive --agree-tos --no-eff-email -m "$2" --cert-name "$3" -d "$3" -d "www.$3" $4 || ' +
  'certbot certonly --webroot -w "$1" --non-interactive --agree-tos --no-eff-email -m "$2" --cert-name "$3" -d "$3" $4';
const certbotStep = (domain, email, force) => ['bash', ['-c', CERTBOT_SH, 'bash', P.WEBROOT, email, domain, force ? '--force-renewal' : '--keep-until-expiring']];
function certNamesOf(domain) {
  const o = c.soft('openssl', ['x509', '-noout', '-ext', 'subjectAltName', '-in', sys.certFile(domain)]);
  const names = []; let m; const re = /DNS:([A-Za-z0-9.*-]+)/g;
  while ((m = re.exec(o))) names.push(m[1].toLowerCase());
  return names.length ? names : [domain];
}
function sslDone(domain, email) {
  const d = load(), s = d.sites.find((x) => x.domain === domain);
  if (!s) throw new Error('Site no longer exists');
  if (!sys.certExists(domain)) throw new Error('Certbot finished but no certificate was found');
  const ns = Object.assign({}, s, { ssl: true, sslMode: 'letsencrypt', certNames: certNamesOf(domain) });
  applyNginx(domain + '.conf', nginxConf(ns));
  s.ssl = true; s.sslMode = 'letsencrypt'; s.certNames = ns.certNames; if (s.sslMode === 'letsencrypt') { try { fs.rmSync(customSslDir(domain), { recursive: true, force: true }); } catch (e) {} } if (email) d.email = email; save(d);
  sys.clearCertCache(); sys.clearSecCache();
  c.auditSys('SSL_ISSUED', domain + ' [' + ns.certNames.join(',') + ']');
}
function queueSsl(domain, email, force) {
  const d = load(), s = getSite(d, domain);
  email = String(email || d.email || '').trim();
  if (!EMAIL_RE.test(email)) throw new Error('Valid email required (Settings -> Let\'s Encrypt email)');
  runSteps('SSL ' + domain, [certbotStep(domain, email, force)], () => sslDone(domain, email));
  s.sslTry = { n: ((s.sslTry && s.sslTry.n) || 0) + 1, last: Date.now() }; save(d);
  return 'SSL request started for ' + domain + ' - see Tasks page. DNS must already point to this server.';
}
function sslOff(domain) {
  const d = load(), s = getSite(d, domain);
  const ns = Object.assign({}, s, { ssl: false });
  applyNginx(domain + '.conf', nginxConf(ns));
  if (s.sslMode === 'custom') { try { fs.rmSync(customSslDir(domain), { recursive: true, force: true }); } catch (e) {} }
  else { try { sh('certbot', ['delete', '--cert-name', domain, '--non-interactive']); } catch (e) {} }
  s.ssl = false; s.sslMode = null; s.certNames = []; s.autoSsl = false; save(d);
  sys.clearCertCache();
  return 'SSL removed for ' + domain + ' (site is HTTP only now)';
}

function importSsl(domain, certificate, privateKey, chain) {
  const d = load(), s = getSite(d, domain);
  certificate = String(certificate || '').trim();
  privateKey = String(privateKey || '').trim();
  chain = String(chain || '').trim();
  if (!/-----BEGIN CERTIFICATE-----/.test(certificate)) throw new Error('Paste a valid PEM certificate');
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(privateKey)) throw new Error('This private key is protected by a passphrase. Remove it first: openssl pkey -in key.pem -out key-nopass.pem');
  if (!/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(privateKey)) throw new Error('Paste a valid PEM private key');
  const dir = customSslDir(domain), tmp = dir + '.tmp-' + crypto.randomBytes(5).toString('hex');
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  try {
    const certPem = certificate + (chain ? '\n' + chain : '') + '\n';
    fs.writeFileSync(tmp + '/fullchain.pem', certPem, { mode: 0o600 });
    fs.writeFileSync(tmp + '/privkey.pem', privateKey + '\n', { mode: 0o600 });
    const certCheck = spawnSync('openssl', ['x509', '-in', tmp + '/fullchain.pem', '-noout', '-subject', '-dates'], { encoding: 'utf8' });
    if (certCheck.status !== 0) throw new Error('Certificate PEM is invalid: ' + (certCheck.stderr || '').slice(0, 300));
    const expiry = spawnSync('openssl', ['x509', '-in', tmp + '/fullchain.pem', '-checkend', '0', '-noout'], { encoding: 'utf8' });
    if (expiry.status !== 0) throw new Error('The SSL certificate is expired');
    const certPub = spawnSync('openssl', ['x509', '-in', tmp + '/fullchain.pem', '-pubkey', '-noout'], { encoding: 'utf8' });
    const keyPub = spawnSync('openssl', ['pkey', '-in', tmp + '/privkey.pem', '-pubout'], { encoding: 'utf8' });
    if (certPub.status !== 0 || keyPub.status !== 0 || certPub.stdout.trim() !== keyPub.stdout.trim()) throw new Error('The private key does not match the certificate');
    const namesOut = spawnSync('openssl', ['x509', '-in', tmp + '/fullchain.pem', '-noout', '-ext', 'subjectAltName'], { encoding: 'utf8' });
    const names = []; let m; const re = /DNS:([A-Za-z0-9.*-]+)/g;
    while ((m = re.exec(namesOut.stdout || ''))) names.push(m[1].toLowerCase());
    if (!names.includes(domain)) throw new Error('Certificate must include the exact domain name ' + domain + ' in its Subject Alternative Names');
    const old = dir + '.old-' + crypto.randomBytes(4).toString('hex');
    if (fs.existsSync(dir)) fs.renameSync(dir, old);
    fs.renameSync(tmp, dir);
    try {
      const ns = Object.assign({}, s, { ssl: true, sslMode: 'custom', certNames: [domain, 'www.' + domain] });
      applyNginx(domain + '.conf', nginxConf(ns));
      s.ssl = true; s.sslMode = 'custom'; s.certNames = ns.certNames; s.autoSsl = false; save(d);
      fs.rmSync(old, { recursive: true, force: true });
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      if (fs.existsSync(old)) fs.renameSync(old, dir);
      throw e;
    }
    sys.clearCertCache(); sys.clearSecCache();
    c.auditSys('SSL_IMPORTED', domain);
    return 'Custom SSL certificate imported and Nginx reloaded for ' + domain;
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
}
function rebuildNginx(domain) {
  const s = getSite(load(), domain);
  applyNginx(domain + '.conf', nginxConf(s));
  c.auditSys('NGINX_REBUILT', domain);
  return 'Nginx configuration rebuilt and validated for ' + domain;
}

/* ================= per-site document root ================= */
function setWebRoot(domain, relative) {
  const d = load(), s = getSite(d, domain);
  if (!(hasPhp(s.type) || s.type === 'static')) throw new Error('This website type does not use an Nginx document root');
  const raw = String(relative || '').trim().replace(/\\/g, '/');
  if (!raw || raw === '.') throw new Error('Enter a web root relative to the website home, for example public_html or public_html/public');
  const parts = raw.replace(/^\/+/, '').split('/');
  if (parts.some((x) => !x || x === '.' || x === '..' || !/^[A-Za-z0-9._-]{1,100}$/.test(x))) throw new Error('The web root contains an invalid path segment');
  const target = path.resolve(s.home, ...parts);
  const home = path.resolve(s.home);
  if (target !== home && !target.startsWith(home + path.sep)) throw new Error('The web root must stay inside this website home folder');
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error('That web root folder does not exist. Create it in the File Manager first.');
  const realHome = fs.realpathSync(home), realTarget = fs.realpathSync(target);
  if (realTarget !== realHome && !realTarget.startsWith(realHome + path.sep)) throw new Error('The web root cannot point through a symbolic link outside this website home folder');
  const old = s.docroot; s.docroot = target;
  try { applyNginx(domain + '.conf', nginxConf(s)); }
  catch (e) { s.docroot = old; throw e; }
  save(d);
  c.auditSys('SITE_WEBROOT_CHANGED', domain + ': ' + target);
  return 'Web root updated to ' + target + '. Nginx configuration validated and reloaded.';
}

/* ================= per-site HTTP/3 (QUIC) ================= */
function setHttp3(domain, enabled) {
  const d = load(), s = getSite(d, domain), on = enabled === true || enabled === '1';
  if (s.customVhost && s.customVhost.trim()) throw new Error('This website has a custom Vhost. Reset to the HostPanel default before using the managed HTTP/3 switch, or configure QUIC in the custom Vhost editor.');
  if (on) {
    if (!http3Available()) throw new Error('The installed Nginx build does not include the HTTP/3 module.');
    const cert = s.sslMode === 'custom' ? customSslDir(domain) : path.join(P.LE, 'live', domain);
    if (!s.ssl || !fs.existsSync(cert + '/fullchain.pem') || !fs.existsSync(cert + '/privkey.pem')) throw new Error('Issue or import a valid SSL certificate before enabling HTTP/3.');
  }
  const old = !!s.http3; s.http3 = on;
  try { applyNginx(domain + '.conf', nginxConf(s)); }
  catch (e) { s.http3 = old; throw e; }
  save(d); c.auditSys('SITE_HTTP3_' + (on ? 'ON' : 'OFF'), domain);
  return 'HTTP/3 ' + (on ? 'enabled' : 'disabled') + ' for ' + domain + '. UDP port 443 must also be allowed by the server and cloud firewalls.';
}

/* ================= manual vhost editor (CloudPanel style) ================= */
const VHOST_MAX = 256 * 1024;
const vhostFile = (domain) => P.NGINX + '/sites-available/' + domain + '.conf';
// The generated file as a starting point for hand editing: the "overwritten" banner is replaced by an honest one.
const editableDefault = (s) => {
  let text = generatedConf(s).replace(/^# Managed by HostPanel[^\n]*\n/, '# Custom virtual host for ' + s.domain + ' - edited in HostPanel.\n# HostPanel does not overwrite this file until you press "Reset to default".\n');
  text = text.replace(new RegExp(P.HOMES.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[^/]+/public_html(?:/[^;\\s]+)?', 'g'), '{{root}}');
  text = text.replace(new RegExp('/run/php/' + s.user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.sock', 'g'), '{{php_socket}}');
  text = text.replace(new RegExp(P.NGLOG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/' + s.domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.access\\.log', 'g'), '{{nginx_access_log}}');
  text = text.replace(new RegExp(P.NGLOG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/' + s.domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.error\\.log', 'g'), '{{nginx_error_log}}');
  text = text.replace(/(ssl_certificate\s+)[^;]+;/g, '$1{{ssl_certificate}};').replace(/(ssl_certificate_key\s+)[^;]+;/g, '$1{{ssl_certificate_key}};');
  return text;
};
function cleanVhost(text) {
  let t = String(text === undefined || text === null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (Buffer.byteLength(t) > VHOST_MAX) throw new Error('The configuration is too large (max 256 KB)');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(t)) throw new Error('The configuration contains invisible control characters');
  if (!t.trim()) throw new Error('The configuration is empty. Use "Reset to default" to restore the HostPanel configuration.');
  if (!/(^|[\s;}])server\s*\{/.test(t)) throw new Error('A virtual host needs at least one server { ... } block');
  return t.endsWith('\n') ? t : t + '\n';
}
function getVhost(domain) {
  const s = getSite(load(), domain), file = vhostFile(domain);
  let disk = null; try { disk = fs.readFileSync(file, 'utf8'); } catch (e) {}
  let linked = false; try { linked = fs.lstatSync(P.NGINX + '/sites-enabled/' + domain + '.conf').isSymbolicLink(); } catch (e) {}
  const generated = editableDefault(s);
  return { file, disk, enabled: linked && disk !== null, custom: !!(s.customVhost && s.customVhost.trim()), generated, content: s.customVhost && s.customVhost.trim() ? s.customVhost : (disk !== null ? disk : generated), ssl: !!s.ssl, suspended: !!s.suspended };
}
// Write the file, let nginx -t judge it (the previous file is restored when nginx refuses), and only then remember it.
function saveVhost(domain, text) {
  const d = load(), s = getSite(d, domain), body = cleanVhost(text);
  const same = body === editableDefault(s) || body === generatedConf(s);
  const next = same ? null : body, ns = Object.assign({}, s, { customVhost: next });
  applyNginx(domain + '.conf', nginxConf(ns));
  if (next) s.customVhost = next; else delete s.customVhost;
  s.vhostEdited = new Date().toISOString(); save(d);
  c.auditSys(next ? 'VHOST_CUSTOM_SAVED' : 'VHOST_DEFAULT_SAVED', domain);
  if (!next) return 'Saved. The text is identical to the HostPanel default, so this site stays managed by HostPanel.';
  let msg = 'Nginx configuration saved, validated with nginx -t and reloaded for ' + domain + '.';
  const names = (body.match(/server_name\s+[^;]+;/g) || []).join(' ').replace(/\\\./g, '.');
  if (!names.includes(domain)) msg += ' Note: no server_name in it mentions ' + domain + ', so requests for that domain may not reach this file.';
  if (s.suspended) msg += ' The site is suspended, so HostPanel serves its suspension notice until it is unsuspended.';
  return msg;
}
function resetVhost(domain) {
  const d = load(), s = getSite(d, domain);
  if (!s.customVhost) return rebuildNginx(domain);
  const ns = Object.assign({}, s); delete ns.customVhost;
  applyNginx(domain + '.conf', nginxConf(ns));
  delete s.customVhost; delete s.vhostEdited; save(d);
  c.auditSys('VHOST_RESET', domain);
  return 'The custom configuration was removed. HostPanel manages the Nginx file for ' + domain + ' again.';
}

function autoSslTick() {
  if (c.jobRunning()) return;
  const d = load();
  if (!EMAIL_RE.test(d.email || '')) return;
  const now = Date.now();
  const s = d.sites.find((x) => x.autoSsl && !x.ssl && (!x.sslTry || (x.sslTry.n < 12 && now - x.sslTry.last > 3600000)));
  if (!s) return;
  try { queueSsl(s.domain, d.email, false); c.auditSys('AUTO_SSL_TRY', s.domain); } catch (e) {}
}
async function dnsCheck(domain) {
  const r = { domain, a: [], aaaa: [], www: [], err: '' };
  try { r.a = await dnsP.resolve4(domain); } catch (e) { r.err = e.code || e.message; }
  try { r.aaaa = await dnsP.resolve6(domain); } catch (e) {}
  try { r.www = await dnsP.resolve4('www.' + domain); } catch (e) {}
  return r;
}

/* ================= panel on its own domain ================= */
function panelConf(domain, ssl) {
  if (!ssl) {
    return '# HostPanel panel domain (managed)\nserver {\n  listen 80;\n  listen [::]:80;\n  server_name ' + domain + ';\n' + acmeBlock() +
      '  location / { return 503 "HostPanel: the SSL certificate is being issued. Try again in a minute."; }\n}\n';
  }
  return '# HostPanel panel domain (managed)\nserver {\n  listen 80;\n  listen [::]:80;\n  server_name ' + domain + ';\n' + acmeBlock() + '  location / { return 301 https://$host$request_uri; }\n}\n' +
    'server {\n' + listen443() + '  server_name ' + domain + ';\n' + certPaths(domain) +
    '  client_max_body_size 1100m;\n  access_log ' + P.NGLOG + '/hostpanel.access.log;\n  error_log ' + P.NGLOG + '/hostpanel.error.log;\n' +
    '  location / {\n    proxy_pass https://127.0.0.1:' + c.PORT + ';\n    proxy_ssl_verify off;\n    proxy_http_version 1.1;\n    proxy_set_header Host $host;\n' +
    '    proxy_set_header X-Real-IP $remote_addr;\n    proxy_set_header X-HP-Proxy "' + c.getProxySecret() + '";\n    proxy_set_header X-Forwarded-Proto $scheme;\n' +
    '    proxy_request_buffering off;\n    proxy_buffering off;\n    proxy_read_timeout 1800s;\n    proxy_send_timeout 1800s;\n  }\n}\n';
}
function panelSslDone(domain) {
  if (!sys.certExists(domain)) throw new Error('Certbot finished but no certificate was found');
  applyNginx('hostpanel-panel.conf', panelConf(domain, true), 0o600);
  const d = load(); d.settings.panelDomain = domain; d.settings.panelSsl = true; save(d);
  sys.clearSecCache(); c.auditSys('PANEL_SSL_ISSUED', domain);
}
function setPanelDomain(domainIn, emailIn) {
  const domain = String(domainIn || '').trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) throw new Error('Invalid domain');
  const d = load();
  if (d.sites.find((x) => x.domain === domain)) throw new Error('That domain is already a hosted site');
  const email = String(emailIn || d.email || '').trim();
  if (!EMAIL_RE.test(email)) throw new Error('Valid email required for Let\'s Encrypt');
  if (c.jobRunning()) throw new Error('Another task is running (see Tasks page)');
  const old = d.settings.panelDomain;
  applyNginx('hostpanel-panel.conf', panelConf(domain, d.settings.panelSsl && old === domain && sys.certExists(domain)), 0o600);
  d.settings.panelDomain = domain; if (old !== domain) d.settings.panelSsl = false; d.email = email; save(d);
  runSteps('SSL panel domain ' + domain, [certbotStep(domain, email, false)], () => panelSslDone(domain));
  return 'Panel domain saved. Requesting the certificate - see Tasks. Then open https://' + domain;
}
function removePanelDomain() {
  const d = load(), dom = d.settings.panelDomain;
  if (!dom) throw new Error('No panel domain is set');
  if ((d.settings.directIps || []).length) setDirect([]); // never leave the panel reachable only through a domain we are removing
  removeNginx('hostpanel-panel.conf');
  try { sh('nginx', ['-t']); sh('systemctl', ['reload', 'nginx']); } catch (e) {}
  try { sh('certbot', ['delete', '--cert-name', dom, '--non-interactive']); } catch (e) {}
  const d2 = load(); d2.settings.panelDomain = ''; d2.settings.panelSsl = false; save(d2);
  sys.clearSecCache();
  return 'Panel domain removed. The panel is still available on port ' + c.PORT + '.';
}
function cleanIpList(text) {
  const out = [];
  String(text || '').split(/[\s,]+/).filter(Boolean).forEach((x) => {
    const [ip, bits] = x.split('/');
    if (!net.isIP(ip)) throw new Error('Not an IP address: ' + x.slice(0, 50));
    if (bits !== undefined && !(/^\d{1,3}$/.test(bits) && +bits <= (net.isIPv4(ip) ? 32 : 128))) throw new Error('Bad CIDR: ' + x.slice(0, 50));
    if (!out.includes(x)) out.push(x);
  });
  if (out.length > 20) throw new Error('At most 20 addresses');
  return out;
}
function setDirect(list) {
  const d = load(), st = d.settings, port = String(c.PORT);
  if (list.length && !(st.panelDomain && st.panelSsl)) throw new Error('Set up the panel domain with working SSL first, so you cannot lock yourself out.');
  (st.directIps || []).forEach((ip) => { try { sh('ufw', ['--force', 'delete', 'allow', 'from', ip, 'to', 'any', 'port', port, 'proto', 'tcp']); } catch (e) {} });
  try { sh('ufw', ['--force', 'delete', 'allow', port + '/tcp']); } catch (e) {}
  if (!list.length) sh('ufw', ['allow', port + '/tcp']);
  else list.forEach((ip) => sh('ufw', ['allow', 'from', ip, 'to', 'any', 'port', port, 'proto', 'tcp']));
  st.directIps = list; save(d); sys.clearSecCache();
  return list.length ? 'Port ' + port + ' now only accepts: ' + list.join(', ') + ' (the domain still works for everyone)' : 'Port ' + port + ' is open to everyone again';
}
function setPhpPolicy(policy) {
  if (!['strict', 'standard'].includes(policy)) throw new Error('Bad policy');
  const d = load(); d.settings.phpPolicy = policy; save(d);
  writePhpIni(policy, true);
  return 'PHP function policy: ' + policy;
}
function setSftpPassword(on) {
  const d = load(); d.settings.sftpPassword = !!on; save(d);
  writeSshd();
  return 'SFTP password login ' + (on ? 'enabled' : 'disabled (keys only)');
}

/* ================= databases (see lib/dbs.js) ================= */
// Back-compat helpers used by the app installer and the tests: database and user get the same name unless told otherwise.
function createDbCore(name, extra, cred) {
  cred = cred || {};
  return dbs.create({ name, user: cred.user || name, password: cred.password, site: (extra && extra.site) || '', ownerId: (extra && extra.ownerId) || 'system', extra, requireNewUser: !!cred.requireNewUser });
}
function createDb(name) {
  const r = createDbCore(name);
  return 'Database created\nDB name: ' + r.name + '\nDB user: ' + r.user + '\nPassword: ' + r.password + '\nHost: localhost\n(Password is shown only once)';
}
const dropDbQuiet = (name) => dbs.dropQuiet(name);
const dumpSteps = (name, base) => [
  ['mysqldump', ['--single-transaction', '--routines', '--events', '--result-file=' + base, name]],
  ['gzip', ['-f', base]], ['chmod', ['600', base + '.gz']]
];
const finalDeleteDb = (name) => dbs.finalDelete(name);
function deleteDb(name, skipBackup, confirm) {
  const d = load();
  if (!d.dbs.find((x) => x.name === name)) throw new Error('Database not found');
  if (confirm !== name) throw new Error('Confirmation did not match the database name - nothing was deleted');
  if (skipBackup) { finalDeleteDb(name); return 'Database deleted: ' + name + ' (no backup was kept)'; }
  runSteps('Final backup + drop database ' + name, dumpSteps(name, P.BACKUPS + '/db-' + name + '-' + c.stamp() + '.sql'), () => finalDeleteDb(name));
  return 'Taking a final dump first; the database is dropped when it finishes (see Tasks). The dump stays in Backups.';
}
function resetDbPass(name, user) {
  const d = load(), db = d.dbs.find((x) => x.name === name);
  if (!db) throw new Error('Database not found');
  user = user || db.users[0];
  if (!db.users.includes(user)) throw new Error('That user has no access to this database');
  const pass = dbs.setPassword(user);
  return 'New password for ' + user + ': ' + pass + '\n(shown only once)';
}

/* ================= backups ================= */
const BK_RE = /^(site|db)-[a-z0-9._-]+-\d{14}\.(tar\.gz|sql\.gz)$/;
const BK_STRIP = /-\d{14}\.(tar\.gz|sql\.gz)$/;
const listBackups = () => {
  try { return fs.readdirSync(P.BACKUPS).filter((f) => BK_RE.test(f)).map((f) => ({ f, s: fs.statSync(P.BACKUPS + '/' + f) })).sort((a, b) => b.s.mtimeMs - a.s.mtimeMs); } catch (e) { return []; }
};
function backupSite(domain) {
  const s = getSite(load(), domain);
  sys.requireDisk(P.BACKUPS, 90, 'the backup');
  runSteps('Backup site ' + domain, tarStep(P.BACKUPS + '/site-' + domain + '-' + c.stamp() + '.tar.gz', s.user));
  return 'Backup started - see Tasks page';
}
function backupDb(name) {
  sys.requireDisk(P.BACKUPS, 90, 'the backup');
  if (!load().dbs.find((x) => x.name === name)) throw new Error('Database not found');
  runSteps('Backup database ' + name, dumpSteps(name, P.BACKUPS + '/db-' + name + '-' + c.stamp() + '.sql'));
  return 'Backup started - see Tasks page';
}
function pruneBackups(keep) {
  const groups = {};
  listBackups().forEach((b) => { const k = b.f.replace(BK_STRIP, ''); (groups[k] = groups[k] || []).push(b); });
  Object.values(groups).forEach((g) => g.slice(keep).forEach((b) => { try { fs.unlinkSync(P.BACKUPS + '/' + b.f); } catch (e) {} }));
}
const RCLONE_RE = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_./ -]*$/;
const hasRclone = () => c.ok('which', ['rclone']);
function saveBackupSchedule(f) {
  const d = load(), b = d.settings.backup;
  const hour = parseInt(f.hour, 10), keep = parseInt(f.keep, 10), remote = String(f.remote || '').trim();
  if (!(hour >= 0 && hour <= 23)) throw new Error('Hour must be 0-23');
  if (!(keep >= 1 && keep <= 60)) throw new Error('Keep 1-60 copies');
  if (remote && !RCLONE_RE.test(remote)) throw new Error('Remote looks like  r2:my-bucket/hostpanel');
  if (remote && !hasRclone()) throw new Error('rclone is not installed (apt install rclone, then run: rclone config)');
  Object.assign(b, { enabled: f.enabled === '1', hour, keep, remote });
  save(d);
  return b.enabled ? 'Daily backups at ' + String(hour).padStart(2, '0') + ':00 server time, keeping ' + keep + ' copies per item' + (remote ? ', copied to ' + remote : '') : 'Scheduled backups are OFF';
}
function backupAll(label, onSuccess) {
  sys.requireDisk(P.BACKUPS, 90, 'the backup');
  const d = load(), b = d.settings.backup, st = c.stamp(), steps = [];
  d.sites.forEach((s) => tarStep(P.BACKUPS + '/site-' + s.domain + '-' + st + '.tar.gz', s.user).forEach((x) => steps.push(x)));
  d.dbs.forEach((x) => dumpSteps(x.name, P.BACKUPS + '/db-' + x.name + '-' + st + '.sql').forEach((y) => steps.push(y)));
  if (!steps.length) throw new Error('Nothing to back up yet');
  if (b.remote && hasRclone()) steps.push(['rclone', ['copy', '--max-age', '72h', P.BACKUPS, b.remote]]);
  runSteps(label || 'Backup everything', steps, (job) => {
    pruneBackups(b.keep);
    if (typeof onSuccess === 'function') onSuccess(job);
  });
  return 'Backup of all sites and databases started - see Tasks page';
}
function scheduledBackup() {
  const d = load(), b = d.settings.backup;
  if (!b.enabled || c.jobRunning()) return;
  const now = new Date(), pad = (n) => String(n).padStart(2, '0');
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  if (now.getHours() !== b.hour || b.last === today) return;
  if (!d.sites.length && !d.dbs.length) return;
  // Do not mark the day complete until every backup step (including remote copy) succeeds.
  // A failed run remains eligible for retry on the next scheduler tick in this hour.
  backupAll('Scheduled backup', () => {
    const latest = load();
    latest.settings.backup.last = today;
    save(latest);
    c.auditSys('BACKUP_SCHEDULED', today);
  });
}
function restoreBackup(file, confirm) {
  if (!BK_RE.test(file) || !fs.existsSync(P.BACKUPS + '/' + file)) throw new Error('Backup not found');
  const d = load(), full = P.BACKUPS + '/' + file; let m;
  if ((m = /^site-(.+)-\d{14}\.tar\.gz$/.exec(file))) {
    const s = getSite(d, m[1]);
    if (confirm !== s.domain) throw new Error('Confirmation did not match - nothing was restored');
    sys.requireDisk(P.BACKUPS, 90, 'the restore');
    // 1) safety backup of the current state, 2) scan the archive, 3) empty the three site folders
    // (find -delete never follows symlinks, so a symlink planted by the site cannot redirect the restore),
    // 4) extract. The safety backup is the way back if anything fails after step 3.
    const emptyDirs = ['bash', ['-c', 'set -e; for d in "$@"; do if [ -d "$d" ]; then find "$d" -mindepth 1 -delete; fi; done', 'bash', s.home + '/public_html', s.home + '/tmp', s.home + '/logs']];
    const steps = tarStep(P.BACKUPS + '/site-' + s.domain + '-' + c.stamp() + '.tar.gz', s.user)
      .concat([[process.execPath, [path.join(__dirname, 'archive-check.js'), full, s.user, '--allow-symlinks']], emptyDirs, ['tar', ['-xzpf', full, '-C', P.HOMES]]]);
    runSteps('Restore site ' + s.domain, steps);
    return 'Restore started for ' + s.domain + '. A safety backup of the current state is taken first, the archive is scanned, and the site folders are replaced by the backup contents. See Tasks.';
  }
  if ((m = /^db-([a-z][a-z0-9_]*)-\d{14}\.sql\.gz$/.exec(file))) {
    const name = m[1];
    if (!d.dbs.find((x) => x.name === name)) throw new Error('Database ' + name + ' is not registered in the panel');
    if (confirm !== name) throw new Error('Confirmation did not match - nothing was restored');
    // Keep a safety dump, but reject corrupt archives before touching the live database.
    sys.requireDisk(P.BACKUPS, 90, 'the restore');
    const steps = [['gzip', ['-t', full]]]
      .concat(dumpSteps(name, P.BACKUPS + '/db-' + name + '-' + c.stamp() + '.sql'))
      .concat([['bash', ['-o', 'pipefail', '-c', 'gunzip -c "$1" | mysql "$2"', 'bash', full, name]]]);
    runSteps('Restore database ' + name, steps);
    return 'Restore started for database ' + name + '. A safety dump is taken first. See Tasks.';
  }
  throw new Error('Cannot restore this file');
}

/* ================= cron / logs ================= */
const CRON_HINT = '# m h dom mon dow command   (runs as the site user; SSH access is managed separately)\n# Laravel scheduler:\n# * * * * * cd /home/USER/public_html && /usr/bin/php artisan schedule:run >> /dev/null 2>&1\n# WordPress cron (after DISABLE_WP_CRON in wp-config.php):\n# */5 * * * * cd /home/USER/public_html && /usr/bin/php wp-cron.php >> /dev/null 2>&1\n';
function getCron(domain) {
  const s = getSite(load(), domain); let cur = '';
  try { cur = sh('crontab', ['-l', '-u', s.user]); } catch (e) {}
  return { s, text: cur || CRON_HINT.replace(/USER/g, s.user) };
}
function saveCron(domain, text) {
  const s = getSite(load(), domain), txt = String(text || '').replace(/\r\n/g, '\n').replace(/\0/g, '');
  if (txt.length > 8192) throw new Error('Crontab too long');
  txt.split('\n').forEach((l, i) => {
    l = l.trim();
    if (!l || l[0] === '#' || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(l)) return;
    if (!/^(@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)|(\S+\s+){5})\S/.test(l)) throw new Error('Invalid cron line ' + (i + 1) + ': ' + l.slice(0, 60));
  });
  sh('crontab', ['-u', s.user, '-'], txt.endsWith('\n') ? txt : txt + '\n');
  return 'Crontab saved';
}
function tailLog(domain, type) {
  const s = getSite(load(), domain);
  if (type === 'app') return runtime.journal(s);
  const file = type === 'php' ? s.home + '/logs/php_error.log' : P.NGLOG + '/' + s.domain + '.' + (type === 'access' ? 'access' : 'error') + '.log';
  if (!fs.existsSync(file)) return '(no log yet)';
  try { return sh('tail', ['-n', '300', file]); } catch (e) { return errMsg(e); }
}

module.exports = {
  applyNginx, http2Directive, http3Available, renderCustomVhost, setWebRoot, setHttp3, setOwner, TYPES, PHP_TYPES, PROXY_TYPES, isProxyType, hasPhp, siteUser, cleanSiteUser, SITE_USER_RE, RESERVED_DB, DOMAIN_RE, EMAIL_RE, NAME_RE, getSite, ensureBase, createSite, createSiteCore, newSftpPassword, deleteSite, updatePhp, getKeys, saveKeys, resetSftpPassword, changeSshUsername,
  queueSsl, sslOff, importSsl, rebuildNginx, getVhost, saveVhost, resetVhost, generatedConf, autoSslTick, dnsCheck, setPanelDomain, removePanelDomain, cleanIpList, setDirect, setPhpPolicy, setSftpPassword,
  createDb, createDbCore, dropDbQuiet, deleteDb, resetDbPass, listBackups, backupSite, backupDb, saveBackupSchedule, scheduledBackup, backupAll, BK_RE, pruneBackups, restoreBackup, hasRclone,
  getCron, saveCron, tailLog, defCfg, nginxConf, poolConf, panelConf, reconcilePools, pruneOrphans, poolStatus, poolAudit, poolHolders, scanPools, socketConflicts, orphanPools
};
