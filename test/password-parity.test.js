import test from 'node:test';
import assert from 'node:assert/strict';
import * as server from '../functions/lib/crypto.js';
import * as client from '../public/assets/js/password.js';

// Behavioural parity: the client validator must agree with the server on
// every input (the two files differ textually, so no byte comparison).
const inputs = {
  empty: '',
  'seven chars, otherwise compliant': 'Aa1!xyz',
  'eight chars, compliant': 'Aa1!xyzw',
  'no upper': 'aa1!xyzw',
  'no lower': 'AA1!XYZW',
  'no digit': 'Aa!!xyzw',
  'no symbol': 'Aa1xxyzw',
  compliant: 'Hunter2!x',
  'non-ASCII symbol only': 'Aa1€xyzw',
  'non-ASCII letters, no ASCII upper/lower': 'אבגדהוזח!1',
  null: null,
  undefined: undefined,
  number: 12345678,
  zero: 0,
  'whitespace only': '        ',
};

test('PASSWORD_RULES.minLength matches across client and server', () => {
  assert.equal(typeof server.PASSWORD_RULES.minLength, 'number');
  assert.equal(client.PASSWORD_RULES.minLength, server.PASSWORD_RULES.minLength);
});

for (const [name, pw] of Object.entries(inputs)) {
  test(`client and server validatePassword agree: ${name}`, () => {
    assert.deepEqual(client.validatePassword(pw), server.validatePassword(pw));
  });
}

test('parity inputs exercise both outcomes', () => {
  const oks = Object.values(inputs).map((p) => server.validatePassword(p).ok);
  assert.ok(oks.includes(true) && oks.includes(false));
});
