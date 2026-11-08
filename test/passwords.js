'use strict';
// One password rule for every place a panel password is set.
const assert = require('assert');
const { problem } = require('../lib/passwords');
const tenancy = require('../lib/tenancy');
assert.equal(problem('A-good-password-1'), '');
assert.match(problem('short'), /12-200/); assert.match(problem('x'.repeat(201)), /12-200/);
assert.match(problem(' leading-space-pass'), /must not start or end with a space/); assert.match(problem('trailing-space-pass '), /must not start or end with a space/);
assert.match(problem('tab-at-the-end-pass\t'), /space/); assert.match(problem('new\nline-in-the-middle'), /control character/);
assert.equal(problem('inner spaces are fine 1'), '', 'spaces inside a passphrase are allowed');
assert.match(problem('a'.repeat(73), 12, 72), /12-72/); assert.equal(problem('a'.repeat(72), 12, 72), '');
assert.equal(problem(undefined), problem('')); assert.equal(problem(null), problem(''));
// creating a client goes through the same rule
const db = { users: [], sites: [], dbs: [] }, hash = (p) => 'h:' + p;
assert.throws(() => tenancy.createUser(db, { username: 'kiran', email: 'k@example.com', password: 'Phone-Keyboard-Pass ' }, hash), /must not start or end with a space/);
assert.equal(db.users.length, 0);
tenancy.createUser(db, { username: 'kiran', email: 'k@example.com', password: 'Phone-Keyboard-Pass' }, hash); assert.equal(db.users.length, 1);
console.log('passwords: all checks passed');
