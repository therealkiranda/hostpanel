'use strict';
// One rule for every panel password (administrator, clients, reset links, billing API).
// A password that starts or ends with a space cannot be told apart on screen, and phone keyboards often add a space
// after an auto-suggested word: the person then types it back without the space and is locked out with a message
// that says nothing useful. So it is refused where it is SET, with a clear reason. Returns '' when the password is fine.
function problem(pw, min, max) {
  const lo = min || 12, hi = max || 200, p = String(pw === undefined || pw === null ? '' : pw);
  if (p.length < lo || p.length > hi) return 'Password must be ' + lo + '-' + hi + ' characters';
  if (/^\s|\s$/.test(p)) return 'The password must not start or end with a space (phone keyboards often add one by mistake)';
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'The password contains an invisible control character';
  return '';
}
module.exports = { problem };
