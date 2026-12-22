#!/usr/bin/env node
// One-shot dev tool: prints the password columns to paste into
// demo/demo-seed.sql. NOT run at seed time and not shipped in public/.
//
//   node scripts/gen-demo-hashes.mjs <password> <id> [<id> ...]
//
// Uses the demo's PBKDF2_ITERATIONS (demo/wrangler.toml). Every id gets its
// own random salt; hash, salt and iterations must always be written together.
import { hashPassword } from '../functions/lib/crypto.js';

const ITERATIONS = 100000;
const [password, ...ids] = process.argv.slice(2);
if (!password || !ids.length) {
  console.error('usage: node scripts/gen-demo-hashes.mjs <password> <id> [<id> ...]');
  process.exit(1);
}
for (const id of ids) {
  const { hash, salt, iterations } = await hashPassword(password, ITERATIONS);
  console.log(`${id}\t'${hash}', '${salt}', ${iterations}`);
}
