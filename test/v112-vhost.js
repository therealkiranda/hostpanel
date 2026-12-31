'use strict';
// 1.1.2: SSL vhosts must contain real line breaks (1.1.0/1.1.1 wrote a literal backslash-n, so nginx refused every SSL
// vhost), SSH passwords may contain the letters r and n, and every site has an admin-editable Nginx vhost.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-v112-'));
process.env.HP_BASE = T + '/base'; process.env.HP_HOMES = T + '/homes'; process.env.HP_NGINX = T + '/nginx'; process.env.HP_LE = T + '/le';
fs.mkdirSync(T + '/base/data', { recursive: true }); fs.mkdirSync(T + '/homes'); fs.mkdirSync(T + '/nginx/sites-available', { recursive: true });
// a fake nginx that rejects any file containing BADDIRECTIVE, and a fake systemctl
fs.mkdirSync(T + '/bin');
fs.writeFileSync(T + '/bin/nginx', '#!/bin/sh\nif [ "$1" = "-V" ]; then echo \"nginx version: nginx/1.26.3 --with-http_v3_module\" >&2; exit 0; fi\nif [ "$1" = "-t" ] && grep -rqs BADDIRECTIVE "' + T + '/nginx/sites-available"; then echo "nginx: [emerg] unknown directive \\"BADDIRECTIVE\\"" >&2; exit 1; fi\nexit 0\n', { mode: 0o755 });
fs.writeFileSync(T + '/bin/systemctl', '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = T + '/bin' + path.delimiter + process.env.PATH;
process.env.NODE_PATH = [process.env.NODE_PATH, path.join(__dirname, 'shims')].filter(Boolean).join(path.delimiter); require('module').Module._initPaths();
const S = require('../lib/sites'), c = require('../lib/core');

/* ---- source guards: no double-escaped line breaks anywhere in the site code ---- */
const src = fs.readFileSync(path.join(__dirname, '../lib/sites.js'), 'utf8');
assert.ok(!/\\\\[nr]/.test(src.split('\n').filter((l) => !l.includes('broken = ')).join('\n')), 'lib/sites.js must not contain a double-escaped \\\\n or \\\\r (only the self-heal detector may)');

/* ---- SSL vhosts (Let's Encrypt and imported) have real line breaks ---- */
const site = { domain: 'example.com', type: 'static', user: 'wtest', home: T + '/homes/wtest', root: T + '/homes/wtest/public_html', docroot: T + '/homes/wtest/public_html', ssl: true, certNames: ['example.com', 'www.example.com'], cfg: {}, created: 'x' };
fs.mkdirSync(T + '/le/live/example.com', { recursive: true }); fs.writeFileSync(T + '/le/live/example.com/fullchain.pem', 'x'); fs.writeFileSync(T + '/le/live/example.com/privkey.pem', 'x');
let conf = S.nginxConf(site);
assert.ok(!/\\[nr]/.test(conf), 'no literal backslash-n / backslash-r in a generated SSL vhost');
assert.ok(conf.split('\n').some((l) => l === '  ssl_certificate ' + T + '/le/live/example.com/fullchain.pem;'), 'ssl_certificate on its own line');
assert.ok(conf.split('\n').some((l) => l === '  ssl_certificate_key ' + T + '/le/live/example.com/privkey.pem;'), 'ssl_certificate_key on its own line');
assert.ok(conf.split('\n').some((l) => l === '  include snippets/hostpanel-ssl.conf;'));
fs.mkdirSync(T + '/base/ssl/example.com', { recursive: true }); fs.writeFileSync(T + '/base/ssl/example.com/fullchain.pem', 'x'); fs.writeFileSync(T + '/base/ssl/example.com/privkey.pem', 'x');
conf = S.nginxConf(Object.assign({}, site, { sslMode: 'custom' }));
assert.ok(!/\\[nr]/.test(conf) && conf.split('\n').some((l) => l === '  ssl_certificate_key ' + T + '/base/ssl/example.com/privkey.pem;'));

/* ---- the manual vhost editor ---- */
const writeDb = (s) => fs.writeFileSync(c.P.DB_FILE, JSON.stringify({ secret: 'x', admin: { user: 'a', hash: 'h' }, sites: [s], dbs: [] }));
writeDb(Object.assign({}, site, { ssl: false }));
S.rebuildNginx('example.com');
const file = T + '/nginx/sites-available/example.com.conf';
assert.ok(fs.readFileSync(file, 'utf8').startsWith('# Managed by HostPanel'));
let v = S.getVhost('example.com');
assert.equal(v.custom, false); assert.equal(v.file, file); assert.ok(v.enabled, 'rebuild links the site into sites-enabled');
assert.ok(v.generated.startsWith('# Custom virtual host for example.com'), 'editor default carries an honest banner');
assert.ok(v.generated.includes('{{root}}') && v.generated.includes('{{nginx_access_log}}'), 'editor default exposes dynamic HostPanel placeholders');

const mine = v.generated.replace('location / {', '# my tweak\n  location / {');
assert.notEqual(mine, v.generated);
let msg = S.saveVhost('example.com', mine.replace(/\n/g, '\r\n'));
assert.match(msg, /validated with nginx -t/);
assert.equal(fs.readFileSync(file, 'utf8'), S.renderCustomVhost(c.load().sites[0], mine), 'placeholders are rendered before Nginx receives the configuration');
assert.equal(S.getVhost('example.com').custom, true);
assert.equal(S.getVhost('example.com').content, mine, 'the editor reopens the saved placeholder template, not rendered server paths');
assert.equal(c.load().sites[0].customVhost, mine);
// a custom file survives every regeneration (SSL issue, PHP change...), but a suspension always wins
assert.equal(S.nginxConf(c.load().sites[0]), S.renderCustomVhost(c.load().sites[0], mine));
assert.match(S.nginxConf(Object.assign({}, c.load().sites[0], { suspended: true })), /temporarily suspended/);

// nginx refuses: the old file is restored, nothing is remembered
assert.throws(() => S.saveVhost('example.com', mine + '\nserver { BADDIRECTIVE on; }\n'), /unknown directive/);
assert.equal(fs.readFileSync(file, 'utf8'), S.renderCustomVhost(c.load().sites[0], mine), 'rejected edit rolled back to the rendered active vhost');
assert.equal(c.load().sites[0].customVhost, mine);

// basic input rules
assert.throws(() => S.saveVhost('example.com', '   \n'), /empty/);
assert.throws(() => S.saveVhost('example.com', '# nothing useful here\n'), /server \{/);
assert.throws(() => S.saveVhost('example.com', 'server { }\0'), /control characters/);
assert.throws(() => S.saveVhost('example.com', 'server { }\n' + 'a'.repeat(262144)), /too large/);
assert.throws(() => S.saveVhost('missing.com', 'server { }'), /Site not found/);

// a server_name that does not mention the domain still saves, with a warning
msg = S.saveVhost('example.com', 'server {\n  listen 80;\n  server_name other.test;\n}\n');
assert.match(msg, /no server_name in it mentions example\.com/);

// reset removes the custom file; saving the untouched default keeps the site managed
msg = S.resetVhost('example.com');
assert.match(msg, /manages the Nginx file/);
assert.equal(c.load().sites[0].customVhost, undefined);
assert.ok(fs.readFileSync(file, 'utf8').startsWith('# Managed by HostPanel'));
msg = S.saveVhost('example.com', S.getVhost('example.com').generated);
assert.match(msg, /stays managed/); assert.equal(c.load().sites[0].customVhost, undefined);
assert.ok(fs.readFileSync(file, 'utf8').startsWith('# Managed by HostPanel'));

/* ---- document root changes are confined to the site's own home and revalidated ---- */
fs.mkdirSync(site.home + '/public_html/public', { recursive: true });
msg = S.setWebRoot('example.com', 'public_html/public');
assert.match(msg, /Web root updated/);
assert.equal(c.load().sites[0].docroot, site.home + '/public_html/public');
assert.ok(fs.readFileSync(file, 'utf8').includes('root ' + site.home + '/public_html/public;'));
assert.throws(() => S.setWebRoot('example.com', '../outside'), /invalid path segment/);
assert.throws(() => S.setWebRoot('example.com', 'public_html/missing'), /does not exist/);
fs.mkdirSync(T + '/le/live/example.com', { recursive: true });
fs.writeFileSync(T + '/le/live/example.com/fullchain.pem', 'test-cert'); fs.writeFileSync(T + '/le/live/example.com/privkey.pem', 'test-key');
const siteDb = c.load(); siteDb.sites[0].ssl = true; siteDb.sites[0].sslMode = 'letsencrypt'; c.save(siteDb);
msg = S.setHttp3('example.com', true); assert.match(msg, /UDP port 443/);
assert.ok(fs.readFileSync(file, 'utf8').includes('http3 on;')); assert.equal(c.load().sites[0].http3, true);
S.setHttp3('example.com', false); assert.ok(!fs.readFileSync(file, 'utf8').includes('http3 on;'));

/* ---- routes: administrator only, and the draft is kept when nginx says no ---- */
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
assert.ok(server.includes("app.post('/sites/vhost/save'") && server.includes("app.post('/sites/vhost/reset'"));
assert.ok(server.includes("req.path === '/sites/vhost/save'"), 'vhost editor accepts bodies larger than 20 KB');
assert.ok(server.includes('vhostDraft'), 'a rejected edit is shown again');
const access = require('../lib/access');
assert.ok(!access.customerAllowed('POST', '/sites/vhost/save') && !access.customerAllowed('POST', '/sites/vhost/reset') && !access.customerAllowed('POST', '/sites/nginx/rebuild'), 'clients cannot touch Nginx');
assert.ok(access.customerAllowed('POST', '/sites/ssl/import'), 'a client can import a certificate for their own website');

fs.rmSync(T, { recursive: true, force: true });
console.log('HostPanel 1.1.2 SSL vhost line breaks and manual Nginx vhost editor tests passed.');
