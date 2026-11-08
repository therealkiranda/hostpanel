'use strict';
// SSH login banner. Ubuntu's pam_motd runs every executable in /etc/update-motd.d at each interactive login (password
// or key), so a script there is shown on EVERY ssh login without touching sshd_config. Non-interactive uses
// (scp, sftp, `ssh host command`) never show it, so file transfers are not polluted.
// The visible text lives in /etc/hostpanel/motd: edit it freely, upgrades never overwrite it.
const fs = require('fs');
const path = require('path');

const E = process.env;
const DIR = E.HP_MOTD_D || '/etc/update-motd.d';
const CONF = E.HP_MOTD_CONF || '/etc/hostpanel/motd';
const STATE = E.HP_MOTD_STATE || '/etc/hostpanel/motd-disabled';
const URLFILE = E.HP_MOTD_URL || '/etc/hostpanel/panel-url'; // one line, kept current by the panel (see server.js)
const SCRIPT = '00-hostpanel';
// Noisy stock Ubuntu greeting parts that "quiet" may switch off. Security notices (updates available, reboot required,
// fsck) are deliberately not in this list.
const STOCK_NOISE = ['10-help-text', '50-landscape-sysinfo', '50-motd-news', '85-fwupd', '88-esm-announcements', '91-contract-ufn', '91-release-upgrade'];

const WIDTH = 56;
const bar = '#'.repeat(WIDTH);
const title = (t) => { const inner = WIDTH - 6, left = Math.floor((inner - t.length) / 2); return '###' + ' '.repeat(left) + t + ' '.repeat(inner - t.length - left) + '###'; };
// The 1.0.8-1.0.10 default. An unedited copy of it is upgraded to the new default; anything the owner changed is kept.
const OLD_DEFAULT = [bar, title('Welcome to Hostpanel'), bar, '', '* Website:         https://www.khadkakiran.com.np', '* Documentation:   coming soon', '', ''].join('\n');
// {{panel_url}} is replaced at every login with the panel's current address (panel domain, or server IP and port).
const BANNER = [bar, title('Welcome to Hostpanel'), bar, '', '* Website:         https://www.khadkakiran.com.np', '* Documentation:   coming soon', '* HostPanel:       {{panel_url}}', '* HostPanel CLI:   hostpanel-cli', '', ''].join('\n');
const URL_RE = /^https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
const scriptBody = () => '#!/bin/sh\n# Managed by HostPanel. Edit ' + CONF + ' to change the text shown at login; {{panel_url}} in it is replaced by the panel address.\n' +
  'URL=""\n[ -r "' + URLFILE + '" ] && URL=$(head -n 1 "' + URLFILE + '" | tr -cd \'A-Za-z0-9.:/_-\')\n[ -n "$URL" ] || URL="(not available yet)"\n' +
  '[ -r "' + CONF + '" ] && sed "s|{{panel_url}}|$URL|g" "' + CONF + '"\nexit 0\n';
// Called by the panel at start-up and whenever the address changes. Writes only when the value changed.
function setPanelUrl(url) {
  if (!URL_RE.test(String(url))) throw new Error('not a panel address');
  let cur = ''; try { cur = fs.readFileSync(URLFILE, 'utf8').trim(); } catch (e) {}
  if (cur === url) return false;
  fs.mkdirSync(path.dirname(URLFILE), { recursive: true, mode: 0o755 });
  fs.writeFileSync(URLFILE, url + '\n', { mode: 0o644 }); return true;
}

function install() {
  fs.mkdirSync(path.dirname(CONF), { recursive: true, mode: 0o755 });
  let kept = fs.existsSync(CONF), upgraded = false;
  if (kept && fs.readFileSync(CONF, 'utf8') === OLD_DEFAULT) { fs.writeFileSync(CONF, BANNER, { mode: 0o644 }); upgraded = true; }
  if (!kept) fs.writeFileSync(CONF, BANNER, { mode: 0o644 });
  fs.mkdirSync(DIR, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(DIR, SCRIPT), scriptBody(), { mode: 0o755 });
  fs.chmodSync(path.join(DIR, SCRIPT), 0o755);
  return 'SSH login banner installed (' + (upgraded ? 'added the panel address and CLI lines to ' + CONF : kept ? 'kept your edited ' + CONF : 'text in ' + CONF) + ')';
}
function remove() { try { fs.unlinkSync(path.join(DIR, SCRIPT)); } catch (e) { if (e.code !== 'ENOENT') throw e; } return 'SSH login banner removed (' + CONF + ' kept)'; }

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')).filter((n) => STOCK_NOISE.includes(n)); } catch (e) { return []; } };
function quiet() {
  const done = readState();
  for (const n of STOCK_NOISE) {
    const f = path.join(DIR, n);
    try { const st = fs.statSync(f); if (st.isFile() && (st.mode & 0o111)) { fs.chmodSync(f, st.mode & ~0o111); if (!done.includes(n)) done.push(n); } } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  fs.mkdirSync(path.dirname(STATE), { recursive: true, mode: 0o755 });
  fs.writeFileSync(STATE, JSON.stringify(done));
  return done.length ? 'Hid the standard Ubuntu greeting parts: ' + done.join(', ') + '. Undo with: hostpanel-cli motd default' : 'Nothing to hide.';
}
function restoreDefault() {
  const done = readState(); let n = 0;
  for (const name of done) { const f = path.join(DIR, name); try { const st = fs.statSync(f); fs.chmodSync(f, st.mode | 0o755); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  try { fs.unlinkSync(STATE); } catch (e) {}
  return 'Restored ' + n + ' standard Ubuntu greeting part(s).';
}
function status() {
  const on = fs.existsSync(path.join(DIR, SCRIPT));
  let url = ''; try { url = fs.readFileSync(URLFILE, 'utf8').trim(); } catch (e) {}
  return 'Banner: ' + (on ? 'installed' : 'not installed') + '\nPanel address shown: ' + (url || '(not written yet)') + '\nText file: ' + CONF + '\nHidden Ubuntu parts: ' + (readState().join(', ') || 'none');
}
module.exports = { BANNER, OLD_DEFAULT, setPanelUrl, install, remove, quiet, restoreDefault, status, STOCK_NOISE, scriptBody, paths: { DIR, CONF, STATE, SCRIPT, URLFILE } };
