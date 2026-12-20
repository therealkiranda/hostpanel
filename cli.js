#!/usr/bin/env node
'use strict';
// hostpanel-cli: recovery tools, run on the server as root.
const c = require('./lib/core');
const cmd = process.argv[2];
const usage = () => {
  console.log('HostPanel ' + c.VERSION + ' recovery tool\n\nUsage: sudo hostpanel-cli <command>\n\n  reset-password   Generate a new admin password (and turn the "must change" flag on)\n  reset-2fa [client]  Clear the authenticator of the administrator (or a client login); setup is forced again at the next sign-in\n  open-port        Open the panel port to everyone again (undo IP restriction)\n  pools            Show, per PHP website, the PHP version in the panel database, the pool files on disk and the socket owner\n  fix-pools [--dry-run] [--prune-orphans]\n                   Keep each website\'s pool only in the PHP version assigned in the panel database (backs up what it removes, reloads only the PHP-FPM versions involved). Pools no website claims are only listed unless --prune-orphans is given\n  status           Show panel settings\n  motd [install|remove|quiet|default|status]\n                   SSH login banner (install is automatic; quiet hides the stock Ubuntu greeting, default restores it)');
  process.exit(cmd ? 1 : 0);
};
if (!cmd || ['-h', '--help', 'help'].indexOf(cmd) >= 0) usage();
if (!c.IS_ROOT) { console.error('Run as root: sudo hostpanel-cli ' + cmd); process.exit(1); }
if (cmd === 'motd') { // needs no panel database, so install.sh can run it before the panel has started
  const m = require('./lib/motd'), sub = process.argv[3] || 'status', fn = { install: m.install, remove: m.remove, quiet: m.quiet, default: m.restoreDefault, status: m.status }[sub];
  if (!fn) usage();
  try { console.log(fn()); } catch (e) { console.error('motd ' + sub + ' failed: ' + e.message); process.exit(1); }
  process.exit(0);
}
const fs = require('fs');
try { fs.accessSync(c.P.DB_FILE); } catch (e) { console.error('No panel data found at ' + c.P.DB_FILE); process.exit(1); }
const d = c.load();
if (cmd === 'reset-password') {
  const pass = c.rand(8);
  d.admin.hash = c.bcrypt.hashSync(pass, 12); d.admin.mustChange = true; c.bumpSessions(d); c.save(d);
  console.log('Username: ' + d.admin.user + '\nNew password: ' + pass + '\nAll existing panel sessions are signed out (the running panel notices on its next request).');
} else if (cmd === 'reset-2fa' || cmd === 'disable-2fa') {
  // 2FA can never be switched off: this only forgets the old authenticator, so the next sign-in must set up a new one.
  const who = process.argv[3];
  if (who) {
    const u = d.users.find((x) => x.username.toLowerCase() === String(who).toLowerCase());
    if (!u) { console.error('No client login named ' + who); process.exit(1); }
    u.totpSecret = null; u.totpLast = 0; u.sv = (u.sv || 1) + 1; c.save(d); console.log('2FA reset for client ' + u.username + '. They sign in with their password and must set up an authenticator.');
  } else { d.admin.totp = null; d.admin.totpLast = 0; c.bumpSessions(d); c.save(d); console.log('2FA reset for ' + d.admin.user + '. Sign in with your password; you must set up an authenticator app before anything else. Existing sessions were signed out.'); }
} else if (cmd === 'open-port') {
  const S = require('./lib/sites');
  console.log(S.setDirect([]));
} else if (cmd === 'pools' || cmd === 'fix-pools') {
  const S = require('./lib/sites');
  const dry = process.argv.includes('--dry-run'), prune = process.argv.includes('--prune-orphans');
  const show = () => {
    const st = S.poolStatus(), au = S.poolAudit();
    st.forEach((r) => console.log((r.ok ? 'OK    ' : 'DRIFT ') + r.domain + '  database: PHP ' + r.assigned + '  pool files: ' + (r.found.map((v) => 'PHP ' + v).join(', ') || 'none') + '  socket: ' + (r.owner ? (r.owner.comm || 'listening') + ' pid ' + r.owner.pid : 'no listener seen')));
    if (!st.length) console.log('No PHP websites.');
    au.conflicts.forEach((x) => console.log('CONFLICT  socket ' + x.socket + ' is claimed by: ' + x.files.join(', ')));
    au.orphans.forEach((f) => console.log('ORPHAN    ' + f + '  (HostPanel-managed, but no website claims it; remove with: fix-pools --prune-orphans)'));
    return st.every((r) => r.ok) && !au.conflicts.length;
  };
  if (cmd === 'fix-pools') {
    const rep = S.reconcilePools({ dryRun: dry });
    rep.forEach((r) => { if (r.actions.length || r.error) { console.log(r.domain + ' (database: PHP ' + r.assigned + ')'); r.actions.forEach((a) => console.log('  ' + a)); if (r.error) console.log('  ERROR: ' + r.error); } });
    if (prune) S.pruneOrphans({ dryRun: dry }).forEach((a) => console.log('orphan: ' + a));
    if (!rep.some((r) => r.actions.length || r.error)) console.log('Every website has exactly one pool, in its assigned PHP version. Nothing to do.');
    if (dry) console.log('\n(dry run: nothing was changed)');
    console.log('');
    const ok = show();
    process.exit(rep.some((r) => r.error) || (!dry && !ok) ? 2 : 0);
  }
  process.exit(show() ? 0 : 2);
} else if (cmd === 'status') {
  const st = d.settings;
  console.log('Version: ' + c.VERSION + '\nAdmin user: ' + d.admin.user + '\n2FA: ' + (d.admin.totp ? 'set up' : 'NOT set up (required at next sign-in)') + '\nPanel domain: ' + (st.panelDomain || '-') + (st.panelSsl ? ' (SSL)' : '') + '\nDirect IPs: ' + (st.directIps.join(', ') || 'open to all') + '\nSites: ' + d.sites.length + '\nDatabases: ' + d.dbs.length);
} else usage();
