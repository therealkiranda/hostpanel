'use strict';
// Parse every generated website vhost with a real Nginx binary when it is available.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
if (cp.spawnSync('nginx', ['-v'], { encoding: 'utf8' }).error) {
  console.log('real Nginx syntax test skipped (nginx binary is not installed)');
  process.exit(0);
}
const t = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-nginx-real-'));
process.env.HP_BASE = t + '/base'; process.env.HP_HOMES = t + '/homes'; process.env.HP_NGINX = t + '/nginx';
process.env.HP_LE = t + '/le'; process.env.HP_NGLOG = t + '/logs'; process.env.HP_WEBROOT = t + '/webroot';
for (const p of [process.env.HP_BASE + '/data', process.env.HP_HOMES, process.env.HP_NGINX + '/snippets', process.env.HP_NGLOG, process.env.HP_WEBROOT]) fs.mkdirSync(p, { recursive: true });
const fastcgiParams = [
  'fastcgi_param QUERY_STRING $query_string;', 'fastcgi_param REQUEST_METHOD $request_method;',
  'fastcgi_param CONTENT_TYPE $content_type;', 'fastcgi_param CONTENT_LENGTH $content_length;',
  'fastcgi_param SCRIPT_NAME $fastcgi_script_name;', 'fastcgi_param REQUEST_URI $request_uri;',
  'fastcgi_param DOCUMENT_URI $document_uri;', 'fastcgi_param DOCUMENT_ROOT $document_root;',
  'fastcgi_param SERVER_PROTOCOL $server_protocol;', 'fastcgi_param REQUEST_SCHEME $scheme;',
  'fastcgi_param HTTPS $https if_not_empty;', 'fastcgi_param GATEWAY_INTERFACE CGI/1.1;',
  'fastcgi_param SERVER_SOFTWARE nginx/$nginx_version;', 'fastcgi_param REMOTE_ADDR $remote_addr;',
  'fastcgi_param REMOTE_PORT $remote_port;', 'fastcgi_param SERVER_ADDR $server_addr;',
  'fastcgi_param SERVER_PORT $server_port;', 'fastcgi_param SERVER_NAME $server_name;'
].join('\n') + '\n';
fs.writeFileSync(process.env.HP_NGINX + '/snippets/fastcgi-php.conf', 'fastcgi_split_path_info ^(.+\\.php)(/.+)$;\ninclude fastcgi_params;\nfastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;\nfastcgi_param PATH_INFO $fastcgi_path_info;\n');
fs.writeFileSync(process.env.HP_NGINX + '/snippets/fastcgi_params', fastcgiParams);
fs.writeFileSync(process.env.HP_NGINX + '/snippets/hostpanel-ssl.conf', 'ssl_protocols TLSv1.2 TLSv1.3;\nssl_session_cache shared:SSL:10m;\n');
fs.writeFileSync(process.env.HP_NGINX + '/snippets/mime.types', 'types { text/html html htm; text/css css; application/javascript js; image/png png; }\n');
fs.symlinkSync(process.env.HP_NGINX + '/snippets', t + '/snippets');
fs.copyFileSync(process.env.HP_NGINX + '/snippets/fastcgi_params', t + '/fastcgi_params');
const openssl = cp.spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', t + '/default.key', '-out', t + '/default.crt', '-days', '1', '-subj', '/CN=example.test'], { encoding: 'utf8', stdio: 'ignore' });
if (openssl.status === 0) {
  fs.mkdirSync(process.env.HP_NGINX + '/hostpanel', { recursive: true });
  fs.copyFileSync(t + '/default.key', process.env.HP_NGINX + '/hostpanel/default.key');
  fs.copyFileSync(t + '/default.crt', process.env.HP_NGINX + '/hostpanel/default.crt');
}
const S = require('../lib/sites');
const cases = [
  { type: 'static' }, { type: 'php' }, { type: 'laravel', docroot: '/public_html/public' },
  { type: 'php', apps: [{ id: 'wordpress', path: '' }] }, { type: 'node', port: 3001 },
  { type: 'python', port: 3002 }, { type: 'proxy', port: 3003 }
];
try {
  const combinedQuic = [];
  for (let i = 0; i < cases.length; i++) {
    const x = cases[i], user = 'hpuser' + i, domain = 'site' + i + '.example.test';
    const home = process.env.HP_HOMES + '/' + user;
    const site = Object.assign({ domain, type: x.type, user, home, root: home + '/public_html', docroot: home + '/public_html', ssl: false, certNames: [], cfg: {}, suspended: false }, x);
    if (x.docroot) site.docroot = home + x.docroot;
    const conf = S.generatedConf(site), file = t + '/site-' + i + '.conf';
    fs.writeFileSync(file, conf);
    const main = 'worker_processes 1;\npid ' + t + '/nginx.pid;\nerror_log ' + t + '/nginx-error.log;\nevents { worker_connections 64; }\nhttp { map $http_upgrade $hp_conn_upgrade { default upgrade; \'\' close; } include ' + process.env.HP_NGINX + '/snippets/mime.types; default_type application/octet-stream; access_log off; include ' + file + '; }\n';
    fs.writeFileSync(t + '/nginx.conf', main);
    const result = cp.spawnSync('nginx', ['-t', '-p', t + '/nginx/', '-c', t + '/nginx.conf'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, x.type + ' Nginx vhost failed syntax validation:\n' + (result.stderr || result.stdout));
    if (openssl.status === 0) {
      const certDir = process.env.HP_LE + '/live/' + domain; fs.mkdirSync(certDir, { recursive: true });
      fs.copyFileSync(t + '/default.crt', certDir + '/fullchain.pem'); fs.copyFileSync(t + '/default.key', certDir + '/privkey.pem');
      const sslSite = Object.assign({}, site, { ssl: true, sslMode: 'letsencrypt', certNames: [domain, 'www.' + domain] });
      fs.writeFileSync(file, S.generatedConf(sslSite));
      const sslResult = cp.spawnSync('nginx', ['-t', '-p', t + '/nginx/', '-c', t + '/nginx.conf'], { encoding: 'utf8' });
      assert.strictEqual(sslResult.status, 0, x.type + ' HTTPS vhost failed syntax validation:\n' + (sslResult.stderr || sslResult.stdout));
      if (S.http3Available()) {
        const quicConf = S.generatedConf(Object.assign({}, sslSite, { http3: true }));
        combinedQuic.push(quicConf);
        fs.writeFileSync(file, quicConf);
        const quicResult = cp.spawnSync('nginx', ['-t', '-p', t + '/nginx/', '-c', t + '/nginx.conf'], { encoding: 'utf8' });
        assert.strictEqual(quicResult.status, 0, x.type + ' HTTP/3 vhost failed syntax validation:\n' + (quicResult.stderr || quicResult.stdout));
      }
    }
  }
  if (combinedQuic.length > 1) {
    const combinedFile = t + '/combined-quic.conf'; fs.writeFileSync(combinedFile, combinedQuic.join('\n'));
    const combinedMain = 'worker_processes 1;\npid ' + t + '/nginx.pid;\nerror_log ' + t + '/nginx-error.log;\nevents { worker_connections 64; }\nhttp { map $http_upgrade $hp_conn_upgrade { default upgrade; \'\' close; } include ' + process.env.HP_NGINX + '/snippets/mime.types; default_type application/octet-stream; access_log off; include ' + combinedFile + '; }\n';
    fs.writeFileSync(t + '/nginx.conf', combinedMain);
    const combinedResult = cp.spawnSync('nginx', ['-t', '-p', t + '/nginx/', '-c', t + '/nginx.conf'], { encoding: 'utf8' });
    assert.strictEqual(combinedResult.status, 0, 'combined multi-site HTTP/3 vhosts failed syntax validation:\n' + (combinedResult.stderr || combinedResult.stdout));
  }
  console.log('real Nginx syntax validation passed for HTTP and HTTPS static, PHP, Laravel, WordPress, Node.js, Python and reverse-proxy vhosts');
} finally { fs.rmSync(t, { recursive: true, force: true }); }
