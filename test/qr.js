'use strict';
// QR encoder used on the two-factor setup page. Checks the structure of the symbol (finders, timing, format
// information with its error-correction code, sizes per version) and, when OpenCV is installed (python3 + cv2),
// decodes every version back to the exact text. The decode step is skipped, not faked, when OpenCV is missing.
const assert = require('assert');
const { spawnSync } = require('child_process');
const qr = require('../lib/qr');

const sample = 'otpauth://totp/HostPanel%20(server.example.com):kiran?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=HostPanel%20(server.example.com)&algorithm=SHA1&digits=6&period=30';
const m = qr.matrix(sample), n = m.length;
assert.equal((n - 17) % 4, 0, 'size is 17 + 4 x version'); assert.ok(n >= 21 && n <= 77);
assert.deepEqual(qr.matrix(sample), m, 'deterministic');
const finder = (x0, y0) => { for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) { const edge = Math.max(Math.abs(x - 3), Math.abs(y - 3)); assert.equal(m[y0 + y][x0 + x], edge !== 2, 'finder ' + x0 + ',' + y0); } };
finder(0, 0); finder(n - 7, 0); finder(0, n - 7);
for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0, 'timing row'); assert.equal(m[i][6], i % 2 === 0, 'timing column'); }
assert.equal(m[n - 8][8], true, 'the fixed dark module');
// format information: both copies agree and form a valid BCH(15,5) codeword
const copyA = [], copyB = [];
for (let i = 0; i <= 5; i++) copyA.push(m[i][8]); copyA.push(m[7][8], m[8][8], m[8][7]); for (let i = 9; i < 15; i++) copyA.push(m[8][14 - i]);
for (let i = 0; i < 8; i++) copyB.push(m[8][n - 1 - i]); for (let i = 8; i < 15; i++) copyB.push(m[n - 15 + i][8]);
assert.deepEqual(copyA, copyB, 'two copies of the format bits');
const bits = copyA.reduce((a, b, i) => a | (b ? 1 << i : 0), 0) ^ 0x5412; let rem = bits;
for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
assert.equal(rem, 0, 'format bits are a valid BCH codeword'); assert.equal((bits >>> 13) & 3, 0, 'error-correction level M');
// svg: self-contained, no inline style (strict CSP), quiet zone included
const svg = qr.svg(sample, 'x'); assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 ' + (n + 8) + ' ' + (n + 8) + '"') && !/style=/.test(svg) && !/<script|href=/.test(svg));
// limits
assert.deepEqual(Array.from({ length: 15 }, (_, i) => qr.capacity(i + 1)), [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412], 'byte capacity per version equals the ISO 18004 table for level M'); assert.throws(() => qr.matrix('x'.repeat(413)), /too long/); assert.ok(qr.matrix('x'.repeat(412)).length === 77);
assert.ok(qr.matrix('é日本✓').length >= 21, 'utf-8 text');

// decoding with OpenCV, every version at its smallest and largest size
const probe = spawnSync('python3', ['-c', 'import cv2, numpy'], { encoding: 'utf8' });
if (probe.status !== 0) console.log('qr: structure checks passed (OpenCV not installed: decode check skipped)');
else {
  const cases = [];
  for (let v = 1; v <= qr.MAX_VERSION; v++) { const hi = qr.capacity(v), lo = v > 1 ? qr.capacity(v - 1) + 1 : 1; for (const len of [lo, hi]) { let t = ''; for (let i = 0; i < len; i++) t += String.fromCharCode(33 + ((i * 7 + v * 13 + len) % 90)); cases.push(t); } }
  cases.push(sample);
  const py = 'import sys,json,cv2,numpy as np\nd=json.load(sys.stdin);bad=0\nfor t,mat in d:\n n=len(mat);a=np.full((n+8,n+8),255,np.uint8)\n for y,r in enumerate(mat):\n  for x,c in enumerate(r):\n   if c=="1":a[y+4,x+4]=0\n img=cv2.resize(a,None,fx=4,fy=4,interpolation=cv2.INTER_NEAREST)\n v1,_,_=cv2.QRCodeDetector().detectAndDecode(img)\n v2,_,_=cv2.QRCodeDetectorAruco().detectAndDecode(img)\n if t not in (v1,v2): bad+=1;print("FAIL",len(t))\nprint(len(d)-bad,"of",len(d));sys.exit(1 if bad else 0)';
  const input = JSON.stringify(cases.map((t) => [t, qr.matrix(t).map((r) => r.map((v) => (v ? '1' : '0')).join(''))]));
  const r = spawnSync('python3', ['-c', py], { input, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, 'OpenCV could not decode: ' + r.stdout + r.stderr);
  console.log('qr: structure checks passed; OpenCV decoded ' + r.stdout.trim() + ' codes exactly (versions 1-15)');
}
