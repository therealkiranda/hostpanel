'use strict';
// Per-site application runtime. Node.js sites use a private PM2_HOME and a per-site Node runtime;
// Python sites retain their isolated systemd service and virtual environment.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const c = require('./core');
const { sh, soft, ok, P } = c;

const UNIT_DIR = process.env.HP_SYSTEMD || '/etc/systemd/system';
const NODE_VERSIONS_DIR = process.env.HP_NODE_VERSIONS || path.join(P.BASE, 'node', 'versions');
const PM2_BIN = process.env.HP_PM2_BIN || '/usr/bin/pm2';
const KINDS = {
  node: { label: 'Node.js', defaultCmd: 'node server.js' },
  python: { label: 'Python', defaultCmd: 'venv/bin/python app.py' }
};
const CMD_RE = /^[A-Za-z0-9][A-Za-z0-9 ._\/:=@+,{}-]{0,199}$/;
const unitName = (s) => 'hp-app-' + s.user;
const unitFile = (s) => UNIT_DIR + '/' + unitName(s) + '.service';
const pm2Name = (s) => 'hp-' + s.user;
const nodeVersions = () => {
  try { return fs.readdirSync(NODE_VERSIONS_DIR, { withFileTypes: true }).filter((x) => x.isDirectory() && /^\d+$/.test(x.name) && fs.existsSync(path.join(NODE_VERSIONS_DIR, x.name, 'bin', 'node'))).map((x) => x.name).sort((a, b) => Number(a) - Number(b)); }
  catch (e) { const v = soft('node', ['-p', 'process.versions.node.split(".")[0]']).trim(); return v ? [v] : []; }
};
const cleanNodeVersion = (v) => { v = String(v || ''); if (!/^\d{2}$/.test(v) || !nodeVersions().includes(v)) throw new Error('Select an installed Node.js version'); return v; };
const nodeBin = (s) => { const managed = path.join(NODE_VERSIONS_DIR, String(s.nodeVersion || nodeVersions().slice(-1)[0] || '24'), 'bin'); return fs.existsSync(path.join(managed, 'node')) ? managed : path.dirname(process.execPath); };
const nodeEnv = (s) => ({ PATH: nodeBin(s) + ':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: s.home, PM2_HOME: s.home + '/.pm2', npm_config_prefix: s.home + '/.local', npm_config_cache: s.home + '/tmp/npm-cache', NODE_ENV: 'production', PORT: String(s.port), HOST: '127.0.0.1' });

function cleanCmd(v, kind) {
  const cmd = String(v || '').trim() || KINDS[kind].defaultCmd;
  if (!CMD_RE.test(cmd)) throw new Error('Start command contains unsupported characters. Use a simple Node/Python command or an npm script.');
  if (/\.\.|(^|\s)\/(etc|root|proc|sys|dev)\b/.test(cmd)) throw new Error('That start command is not allowed');
  if (kind === 'node' && !/^(node\s+[A-Za-z0-9_./-]+(?:\s+[A-Za-z0-9_./:=@+,{}-]+)*|npm\s+(?:start|run\s+[A-Za-z0-9_.-]+)(?:\s+[A-Za-z0-9_./:=@+,{}-]+)*)$/.test(cmd)) throw new Error('Node start command must be `node server.js`, `npm start`, or `npm run <script>`');
  return cmd;
}
function unitText(s) {
  const kind = KINDS[s.type]; if (!kind) throw new Error('Not an application website');
  const serviceUser = String(s.user || '');
  const reservedUsers = new Set(['root','www-data','ubuntu','daemon','bin','sys','sync','games','man','lp','mail','news','uucp','proxy','www','nobody','mysql','mariadb','nginx','redis','postfix','ssh']);
  if (!/^[a-z_][a-z0-9_-]{2,31}$/.test(serviceUser) || reservedUsers.has(serviceUser) || serviceUser.startsWith('hp') || !/^\d{4,5}$/.test(String(s.port))) throw new Error('Unsafe service settings');
  const root = s.home + '/public_html', tmp = s.home + '/tmp';
  if (s.type === 'node') {
    const pm = s.home + '/.pm2';
    return '# Managed by HostPanel - changes made here are overwritten\n[Unit]\nDescription=HostPanel PM2 supervisor for ' + s.domain + '\nAfter=network.target\nWants=network.target\n\n[Service]\nType=forking\nUser=' + s.user + '\nGroup=' + s.user + '\nSupplementaryGroups=hpnode\nWorkingDirectory=' + root + '\nEnvironment=HOME=' + s.home + '\nEnvironment=PM2_HOME=' + pm + '\nEnvironment=PORT=' + s.port + '\nEnvironment=HOST=127.0.0.1\nEnvironment=NODE_ENV=production\nEnvironment=TMPDIR=' + s.home + '/tmp\nEnvironment=npm_config_prefix=' + s.home + '/.local\nEnvironment=npm_config_cache=' + s.home + '/tmp/npm-cache\nEnvironment=PATH=' + nodeBin(s) + ':' + s.home + '/.local/bin:/usr/local/bin:/usr/bin:/bin\nPIDFile=' + pm + '/pm2.pid\nExecStart=' + PM2_BIN + ' resurrect\nExecReload=' + PM2_BIN + ' reload all\nExecStop=' + PM2_BIN + ' kill\nTimeoutStartSec=60\nTimeoutStopSec=30\nRestart=on-failure\nRestartSec=3\nNoNewPrivileges=true\nPrivateTmp=true\nProtectSystem=full\nProtectKernelTunables=true\nProtectControlGroups=true\nRestrictSUIDSGID=true\nTemporaryFileSystem=/home:ro\nBindPaths=' + s.home + '\nReadWritePaths=' + s.home + '\nMemoryMax=' + (s.memoryMax || '768M') + '\nTasksMax=300\n\n[Install]\nWantedBy=multi-user.target\n';
  }
  const cmd = cleanCmd(s.cmd, s.type).replace(/\{PORT\}/g, String(s.port));
  return '# Managed by HostPanel - changes made here are overwritten\n[Unit]\nDescription=HostPanel ' + kind.label + ' application for ' + s.domain + '\nAfter=network.target\n\n[Service]\nType=simple\nUser=' + s.user + '\nGroup=' + s.user + '\nWorkingDirectory=' + root + '\nEnvironment=PORT=' + s.port + '\nEnvironment=HOST=127.0.0.1\nEnvironment=NODE_ENV=production\nEnvironment=HOME=' + tmp + '\nEnvironment=TMPDIR=' + tmp + '\nEnvironment=PATH=' + root + '/venv/bin:/usr/local/bin:/usr/bin:/bin\nExecStart=/bin/sh -c \'exec ' + cmd + '\'\nRestart=on-failure\nRestartSec=3\nStartLimitIntervalSec=60\nStartLimitBurst=8\nSyslogIdentifier=' + unitName(s) + '\nNoNewPrivileges=true\nPrivateTmp=true\nProtectSystem=full\nProtectKernelTunables=true\nProtectControlGroups=true\nRestrictSUIDSGID=true\nTemporaryFileSystem=/home:ro\nBindPaths=' + s.home + '\nMemoryMax=' + (s.memoryMax || '768M') + '\nTasksMax=300\n\n[Install]\nWantedBy=multi-user.target\n';
}
function install(s) {
<<<<<<< HEAD
  if (s.type === 'node' && !fs.existsSync(PM2_BIN)) throw new Error('PM2 is not installed. Run the HostPanel 1.1.3 installer again to install PM2.');
=======
  if (s.type === 'node' && !fs.existsSync(PM2_BIN)) throw new Error('PM2 is not installed. Run the HostPanel 1.1.4 installer again to install PM2.');
>>>>>>> 6ea1e6b (Release HostPanel v1.1.4)
  if (s.type === 'node') { s.nodeVersion = cleanNodeVersion(s.nodeVersion || nodeVersions().slice(-1)[0]); fs.mkdirSync(s.home + '/.pm2', { recursive: true, mode: 0o700 }); sh('chown', [s.user + ':' + s.user, s.home + '/.pm2']); sh('chmod', ['700', s.home + '/.pm2']); }
  fs.writeFileSync(unitFile(s), unitText(s), { mode: 0o644 });
  sh('systemctl', ['daemon-reload']);
  sh('systemctl', ['enable', unitName(s)]);
}
function remove(s) {
  const t = (fn) => { try { fn(); } catch (e) {} };
  if (s.type === 'node' && fs.existsSync(s.home + '/.pm2/pm2.pid')) t(() => pm2Run(s, ['delete', pm2Name(s)]));
  t(() => sh('systemctl', ['disable', '--now', unitName(s)]));
  t(() => fs.unlinkSync(unitFile(s)));
  t(() => sh('systemctl', ['daemon-reload']));
  t(() => sh('systemctl', ['reset-failed', unitName(s)]));
}
function pm2Result(s, args, timeoutMs) {
  const env = nodeEnv(s);
  const argv = ['-u', s.user, '--', 'env'].concat(Object.keys(env).map((k) => k + '=' + env[k]), [PM2_BIN].concat(args));
  return spawnSync('/usr/sbin/runuser', argv, { encoding: 'utf8', timeout: timeoutMs || 120000, maxBuffer: 4 * 1024 * 1024 });
}
function pm2Run(s, args) {
  const r = pm2Result(s, args);
  if (r.status !== 0) throw new Error(String((r.stderr || r.stdout || 'PM2 command failed')).trim().slice(-1000));
  return String(r.stdout || '').trim();
}
function nodeStartArgs(s) {
  const cmd = cleanCmd(s.cmd, 'node'), p = cmd.split(/\s+/), name = pm2Name(s), bin = nodeBin(s);
  if (p[0] === 'npm') return [path.join(bin, 'npm'), '--name', name, '--cwd', s.home + '/public_html', '--interpreter', path.join(bin, 'node'), '--', ...p.slice(1)];
  const args = [p[1], '--name', name, '--cwd', s.home + '/public_html', '--interpreter', path.join(bin, 'node')];
  return p.length > 2 ? args.concat(['--', ...p.slice(2)]) : args;
}
function ensureNodeProcess(s) {
  const id = pm2Result(s, ['describe', pm2Name(s)], 30000);
  if (id.status === 0) pm2Run(s, ['restart', pm2Name(s)]);
  else pm2Run(s, ['start', ...nodeStartArgs(s)]);
  pm2Run(s, ['save']);
}
function action(s, a) {
  const actions = ['start', 'stop', 'restart']; if (!actions.includes(a)) throw new Error('Not allowed');
  if (s.type === 'node') {
    if (!fs.existsSync(unitFile(s))) install(s);
    sh('systemctl', ['start', unitName(s)]);
    if (a === 'stop') { try { pm2Run(s, ['delete', pm2Name(s)]); pm2Run(s, ['save']); } catch (e) { if (!/not found|process or namespace/i.test(e.message)) throw e; } }
    else { ensureNodeProcess(s); }
    return s.domain + ': PM2 application ' + a + (a === 'stop' ? 'ped' : 'ed');
  }
  if (!fs.existsSync(unitFile(s))) install(s);
  sh('systemctl', [a, unitName(s)]);
  return s.domain + ': application ' + a + (a === 'stop' ? 'ped' : 'ed');
}
function active(s) {
  if (s.type === 'node') {
    const pidFile = s.home + '/.pm2/pm2.pid'; if (!fs.existsSync(pidFile)) return false;
    const daemonPid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10); if (!(daemonPid > 1)) return false;
    try { process.kill(daemonPid, 0); } catch (e) { return false; }
    const r = pm2Result(s, ['pid', pm2Name(s)], 10000);
    return r.status === 0 && parseInt(String(r.stdout || '').trim(), 10) > 0;
  }
  return ok('systemctl', ['is-active', '--quiet', unitName(s)]);
}
function journal(s) {
  if (s.type === 'node') {
    if (!fs.existsSync(s.home + '/.pm2/pm2.pid')) return '(PM2 has not started yet)';
    const r = pm2Result(s, ['logs', pm2Name(s), '--lines', '150', '--nostream'], 15000);
    return String(r.stdout || r.stderr || '(no output yet)').slice(-30000);
  }
  const out = soft('journalctl', ['-u', unitName(s), '-n', '300', '--no-pager', '-o', 'short-iso']);
  return out || '(no output yet)';
}

const NODE_APP = "const http = require('http');\nconst port = process.env.PORT || 3000;\nhttp.createServer((req, res) => {\n  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });\n  res.end('<h1>' + (req.headers.host || 'Node.js') + '</h1><p>Your Node.js app is running. Replace server.js with your own application.</p>');\n}).listen(port, '127.0.0.1');\n";
const PY_APP = "import os\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\n\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.send_header('Content-Type', 'text/html; charset=utf-8')\n        self.end_headers()\n        self.wfile.write(b'<h1>Python app</h1><p>Your Python app is running. Replace app.py with your own application.</p>')\n\nHTTPServer(('127.0.0.1', int(os.environ.get('PORT', '8000'))), H).serve_forever()\n";
const placeholder = (type) => (type === 'node' ? { name: 'server.js', body: NODE_APP } : { name: 'app.py', body: PY_APP });
function nextPort(d) {
  const used = new Set((d.sites || []).map((x) => x.port).filter(Boolean).concat([c.PORT, 3306, 8443, 8444]));
  for (let p = 3001; p < 4000; p++) if (!used.has(p)) return p;
  throw new Error('No free application port left (3001-3999)');
}
const siteEnv = (s) => s.type === 'node' ? Object.assign(nodeEnv(s), { npm_config_cache: s.home + '/tmp/npm-cache' }) : ({ HOME: s.home + '/tmp', TMPDIR: s.home + '/tmp', PIP_CACHE_DIR: s.home + '/tmp/pip-cache', PIP_DISABLE_PIP_VERSION_CHECK: '1' });
async function ensureVenv(s, log, exec) {
  const root = s.home + '/public_html';
  if (fs.existsSync(root + '/venv/bin/python')) return;
  log('Creating the Python virtual environment');
  try { await exec.runAs(s, '/usr/bin/python3', ['-m', 'venv', root + '/venv'], { env: siteEnv(s), cwd: root, onLine: (l) => log('  ' + l) }); }
  catch (e) { throw new Error('Could not create the virtual environment. Is python3-venv installed? (Administrator: Settings -> Server tools -> Python.) ' + c.errMsg(e).slice(0, 200)); }
}
async function bootstrap(s, log, exec) {
  exec = exec || require('./siteexec');
  if (s.type === 'node') { log('Starting the per-site PM2 supervisor as ' + s.user); sh('systemctl', ['start', unitName(s)]); ensureNodeProcess(s); return; }
  if (s.type === 'python') await ensureVenv(s, log, exec);
  log('Starting the application'); sh('systemctl', ['restart', unitName(s)]);
}
async function installDeps(s, log, exec) {
  exec = exec || require('./siteexec');
  const root = s.home + '/public_html', env = siteEnv(s), onLine = (l) => log('  ' + l);
  if (s.type === 'node') {
    const npm = path.join(nodeBin(s), 'npm'), lock = fs.existsSync(root + '/package-lock.json');
    if (!fs.existsSync(root + '/package.json')) throw new Error('There is no package.json in public_html');
    log('Running npm ' + (lock ? 'ci' : 'install') + ' as ' + s.user + ' with Node.js ' + s.nodeVersion);
    await exec.runAs(s, npm, [lock ? 'ci' : 'install', '--omit=dev', '--no-audit', '--no-fund'], { env, cwd: root, timeoutMs: 900000, onLine });
  } else {
    await ensureVenv(s, log, exec);
    if (!fs.existsSync(root + '/requirements.txt')) throw new Error('There is no requirements.txt in public_html');
    log('Running pip install -r requirements.txt as ' + s.user);
    await exec.runAs(s, root + '/venv/bin/pip', ['install', '--no-input', '-r', 'requirements.txt'], { env, cwd: root, timeoutMs: 900000, onLine });
  }
  log('Restarting the application');
  if (s.type === 'node') { sh('systemctl', ['start', unitName(s)]); ensureNodeProcess(s); } else sh('systemctl', ['restart', unitName(s)]);
}
function setNodeVersion(s, version) {
  s.nodeVersion = cleanNodeVersion(version);
  const nodePath = nodeBin(s) + ':';
  fs.writeFileSync(s.home + '/.bashrc', '# HostPanel per-site shell environment\nexport PATH="$HOME/.local/bin:$HOME/.local/share/composer/vendor/bin:' + nodePath + '/usr/local/bin:/usr/bin:/bin"\nexport npm_config_prefix="$HOME/.local"\nexport npm_config_cache="$HOME/tmp/npm-cache"\nexport PYTHONUSERBASE="$HOME/.local"\nexport COMPOSER_HOME="$HOME/.local/share/composer"\numask 0027\n', { mode: 0o640 });
  sh('chown', [s.user + ':' + s.user, s.home + '/.bashrc']);
  if (s.type === 'node') {
    install(s);
    sh('systemctl', ['start', unitName(s)]);
    try { pm2Run(s, ['delete', pm2Name(s)]); } catch (e) {}
    pm2Run(s, ['start', ...nodeStartArgs(s)]); pm2Run(s, ['save']);
    sh('systemctl', ['restart', unitName(s)]);
  }
  return 'Node.js ' + s.nodeVersion + ' selected for ' + s.domain + ' SSH and build tools' + (s.type === 'node' ? ' and PM2 application' : '');
}
module.exports = { bootstrap, installDeps, siteEnv, KINDS, CMD_RE, ACTIONS: ['start', 'stop', 'restart'], unitName, unitFile, cleanCmd, unitText, install, remove, action, active, journal, placeholder, nextPort, nodeVersions, cleanNodeVersion, nodeBin, pm2Name, setNodeVersion };
