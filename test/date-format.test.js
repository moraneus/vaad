// Review Focus: on a UTC machine this bug is invisible.
process.env.TZ = 'America/New_York';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fmtDateLogic, isBareDate } from '../public/assets/js/date-format.js';

// NOTE the separators: he-IL renders 01.01.2026 with DOTS, en-GB 01/01/2026
// with slashes. Asserting the wrong one fails for the wrong reason and invites
// "fixing" the formatter to match a bad test. fmtDate defaults to he-IL.
test('a bare ISO date renders as the same calendar day west of UTC', () => {
  assert.equal(fmtDateLogic('2026-01-01', 'en'), '01/01/2026');
  assert.equal(fmtDateLogic('2026-01-01', 'he'), '01.01.2026');
  assert.equal(fmtDateLogic('2026-12-31', 'en'), '31/12/2026');
});

test('a full timestamp still formats', () => {
  assert.ok(fmtDateLogic('2026-01-01T12:00:00Z', 'en'));
});

test('empty and unparseable input fall back to a dash', () => {
  assert.equal(fmtDateLogic('', 'en'), '—');
  assert.equal(fmtDateLogic(null, 'he'), '—');
  assert.equal(fmtDateLogic('garbage', 'en'), '—');
  assert.equal(fmtDateLogic('2026-13-45', 'en'), '—');
});

test('unpadded month/day are read off the string, not left to Date.parse', () => {
  assert.equal(fmtDateLogic('2026-1-1', 'en'), '01/01/2026');
  assert.equal(fmtDateLogic('2026-01-1', 'he'), '01.01.2026');
  assert.equal(fmtDateLogic('2026-1-01', 'en'), '01/01/2026');
});

test('unpadded dates are recognised as bare dates (mechanism, engine-independent)', () => {
  for (const d of ['2026-1-1', '2026-01-1', '2026-1-01', '2026-01-01']) assert.ok(isBareDate(d), d);
  for (const d of ['2026-01-01T12:00:00Z', 'garbage', '2026-111-1', '26-1-1']) assert.ok(!isBareDate(d), d);
});

test('impossible and leap dates are still validated', () => {
  assert.equal(fmtDateLogic('2026-13-45', 'en'), '—');
  assert.equal(fmtDateLogic('2026-02-31', 'en'), '—');
  assert.equal(fmtDateLogic('2024-02-29', 'en'), '29/02/2024');
  assert.equal(fmtDateLogic('2026-02-29', 'en'), '—');
});

test('public and demo copies are byte-identical', () => {
  assert.equal(
    readFileSync('public/assets/js/date-format.js', 'utf8'),
    readFileSync('demo/public/assets/js/date-format.js', 'utf8'));
});
