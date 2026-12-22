// Unit tests for building-level income ("הכנסות נוספות") aggregation.
// Run with: npm test
//
// Plain data in, plain data out — no database, no DOM. Also guards that the
// public and demo copies of the module stay byte-identical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  parseYearMonth,
  otherIncomeRowsForMonth,
  sumOtherIncomeForMonth,
  sumOtherIncomeForYear,
  distinctValues,
} from '../public/assets/js/other-income.js';

const __dir = dirname(fileURLToPath(import.meta.url));

const ROWS = [
  { id: 'oi-1', receivedOn: '2026-08-03', amount: 500.00, category: 'שכירות גג', payer: 'סלקום' },
  { id: 'oi-2', receivedOn: '2026-08-27', amount: 120.50, category: 'זיכוי', payer: 'ספק ניקיון' },
  { id: 'oi-3', receivedOn: '2026-07-31', amount: 500.00, category: 'שכירות גג', payer: 'סלקום' },
  { id: 'oi-4', receivedOn: '2026-09-01', amount: 500.00, category: 'שכירות גג', payer: 'סלקום' },
  { id: 'oi-5', receivedOn: '2025-08-03', amount: 400.00, category: 'שכירות גג', payer: 'סלקום' },
];

test('sums only the rows received in the target month', () => {
  assert.equal(sumOtherIncomeForMonth(ROWS, 2026, 8), 620.50);
  assert.equal(otherIncomeRowsForMonth(ROWS, 2026, 8).map(r => r.id).join(','), 'oi-1,oi-2');
});

test('adjacent months are excluded on both sides', () => {
  assert.equal(sumOtherIncomeForMonth(ROWS, 2026, 7), 500.00, 'July only');
  assert.equal(sumOtherIncomeForMonth(ROWS, 2026, 9), 500.00, 'September only');
});

test('the same month in a different year is excluded', () => {
  assert.equal(sumOtherIncomeForMonth(ROWS, 2025, 8), 400.00);
  assert.equal(sumOtherIncomeForMonth(ROWS, 2024, 8), 0);
});

test('year total covers every month and matches the sum of its parts', () => {
  assert.equal(sumOtherIncomeForYear(ROWS, 2026), 1620.50);
  let byMonth = 0;
  for (let m = 1; m <= 12; m++) byMonth += sumOtherIncomeForMonth(ROWS, 2026, m);
  assert.equal(Math.round(byMonth * 100) / 100, sumOtherIncomeForYear(ROWS, 2026));
});

test('empty and missing inputs are inert', () => {
  assert.equal(sumOtherIncomeForMonth([], 2026, 8), 0);
  assert.equal(sumOtherIncomeForMonth(null, 2026, 8), 0);
  assert.equal(sumOtherIncomeForMonth(undefined, 2026, 8), 0);
  assert.equal(sumOtherIncomeForYear([], 2026), 0);
});

test('malformed rows are ignored rather than throwing', () => {
  const messy = [
    { id: 'a', receivedOn: null, amount: 100 },
    { id: 'b', receivedOn: '', amount: 100 },
    { id: 'c', receivedOn: 'not-a-date', amount: 100 },
    { id: 'd', receivedOn: '2026-13-01', amount: 100 },
    { id: 'e', amount: 100 },
    { id: 'f', receivedOn: '2026-08-10', amount: 'abc' },
    { id: 'g', receivedOn: '2026-08-10', amount: 25 },
    null,
  ];
  assert.equal(sumOtherIncomeForMonth(messy, 2026, 8), 25, 'only the two August rows count, bad amount as 0');
});

test('dates are read from the string, not through Date() — timezone proof', () => {
  // new Date('2026-08-01') is UTC midnight; read back locally west of UTC it
  // becomes July 31 and would land in the wrong month.
  assert.deepEqual(parseYearMonth('2026-08-01'), { year: 2026, month: 8 });
  assert.deepEqual(parseYearMonth('2026-01-01'), { year: 2026, month: 1 });
  assert.deepEqual(parseYearMonth('2026-12-31'), { year: 2026, month: 12 });
  assert.deepEqual(parseYearMonth('2026-08-01T00:00:00Z'), { year: 2026, month: 8 });
  assert.equal(parseYearMonth('nope'), null);
  assert.equal(parseYearMonth(null), null);
  assert.equal(parseYearMonth(20260801), null);
  // The real guard: the first of a month must sum into that month regardless
  // of the runner's timezone.
  const firstOfMonth = [{ id: 'x', receivedOn: '2026-08-01', amount: 90 }];
  assert.equal(sumOtherIncomeForMonth(firstOfMonth, 2026, 8), 90);
  assert.equal(sumOtherIncomeForMonth(firstOfMonth, 2026, 7), 0);
});

test('money is summed at agorot precision', () => {
  const drifty = [
    { id: 'a', receivedOn: '2026-08-01', amount: 0.1 },
    { id: 'b', receivedOn: '2026-08-02', amount: 0.2 },
  ];
  assert.equal(sumOtherIncomeForMonth(drifty, 2026, 8), 0.3, 'not 0.30000000000000004');
  const shekels = [
    { id: 'a', receivedOn: '2026-08-01', amount: 26.4 },
    { id: 'b', receivedOn: '2026-08-02', amount: 31.2 },
  ];
  assert.equal(sumOtherIncomeForMonth(shekels, 2026, 8), 57.6, 'not 57.599999999999994');
});

test('accepts the raw DB column name as well as the API camelCase', () => {
  const raw = [{ id: 'r', received_on: '2026-08-05', amount: 42 }];
  assert.equal(sumOtherIncomeForMonth(raw, 2026, 8), 42);
});

test('distinctValues powers the category/payer datalist', () => {
  // Hebrew alphabetical: ז before ש; and within ס-words, ל precedes פ.
  assert.deepEqual(distinctValues(ROWS, 'category'), ['זיכוי', 'שכירות גג']);
  assert.deepEqual(distinctValues(ROWS, 'payer'), ['סלקום', 'ספק ניקיון']);
  assert.deepEqual(distinctValues([{ category: '  ' }, { category: null }, {}], 'category'), []);
  assert.deepEqual(distinctValues(null, 'category'), []);
});

test('public and demo copies of other-income.js are identical', () => {
  const pub = readFileSync(join(__dir, '../public/assets/js/other-income.js'), 'utf8');
  const demo = readFileSync(join(__dir, '../demo/public/assets/js/other-income.js'), 'utf8');
  assert.equal(pub, demo, 'demo copy has drifted — re-copy it');
});
