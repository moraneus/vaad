import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPassword } from '../functions/lib/crypto.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const SEED = readFileSync(join(__dir, '../demo/demo-seed.sql'), 'utf8');
const DEMO_PASSWORD = 'demo-vaad'; // documented in demo/README.md
const ITERATIONS = 100000;         // PBKDF2_ITERATIONS in demo/wrangler.toml

// Every seeded credential is the literal triple 'hash', 'salt', iterations.
const rows = [...SEED.matchAll(/'([A-Za-z0-9_-]{43})',\s*'([A-Za-z0-9_-]{22})',\s*(\d+)/g)]
  .map(([, hash, salt, iterations]) => ({ hash, salt, iterations: Number(iterations) }));

test('the demo seed holds at least 12 credentials (9 owners + 3 renters)', () => {
  assert.ok(rows.length >= 12, `parsed ${rows.length} credential rows`);
});

test('every seeded credential verifies against the documented demo password', async () => {
  for (const r of rows) {
    assert.equal(r.iterations, ITERATIONS, 'iterations match the demo config');
    assert.equal(await verifyPassword(DEMO_PASSWORD, r.hash, r.salt, r.iterations), true,
      `row ${r.hash.slice(0, 8)} must verify`);
  }
});

test('a wrong password is rejected by the seeded credentials', async () => {
  for (const r of rows.slice(0, 3)) {
    assert.equal(await verifyPassword('not-the-password', r.hash, r.salt, r.iterations), false);
  }
});
