// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterExpenses, pickerYears } from '../public/assets/js/expense-picker.js';

const E = [
  { id: 'once', name: 'תיקון מעלית', category: 'תחזוקה', type: 'oneoff', oneOffDate: '2025-03-31', amount: 1200, contactId: 'c1' },
  { id: 'range', name: 'ביטוח', category: 'ביטוח', type: 'monthly', startDate: '2025-11-01', endDate: '2026-02-28', amount: 300, notes: 'פוליסה 77' },
  { id: 'open', name: 'ניקיון', category: 'תחזוקה', type: 'monthly', startDate: '2024-06-01', oneOffDate: '2024-06-09', endDate: null, amount: 450 },
  { id: 'undated', name: 'אחר', amount: 5 },
];
const ctx = { today: '2026-12-26', contacts: [{ id: 'c1', company: 'Schindler', name: 'דנה' }] };
const ids = (f) => filterExpenses(E, f, ctx).map(e => e.id);

test('no filter returns everything, newest first', () => {
  assert.deepEqual(ids({}), ['range', 'once', 'open', 'undated']);
});

test('search matches name, supplier, notes and amount; every word must match', () => {
  assert.deepEqual(ids({ query: 'מעלית' }), ['once']);
  assert.deepEqual(ids({ query: 'schindler' }), ['once']);
  assert.deepEqual(ids({ query: 'פוליסה' }), ['range']);
  assert.deepEqual(ids({ query: '1,200' }), ['once']);
  assert.deepEqual(ids({ query: 'מעלית תיקון' }), ['once']);
  assert.deepEqual(ids({ query: 'מעלית ביטוח' }), []);
});

test('year and month match the whole period an expense covers', () => {
  assert.deepEqual(ids({ year: '2026' }), ['range', 'open']);
  assert.deepEqual(ids({ year: '2025', month: '3' }), ['once', 'open']);
  assert.deepEqual(ids({ year: '2026', month: '2' }), ['range', 'open']);
  assert.deepEqual(ids({ year: '2026', month: '3' }), ['open']);
  assert.deepEqual(ids({ year: '2024', month: '5' }), [], 'before the open-ended one started');
  assert.deepEqual(ids({ month: '1' }), ['range', 'open'], 'month alone, any year');
  assert.deepEqual(ids({ year: '2027' }), [], 'open-ended runs to today, not forever');
});

test('category combines with the other filters', () => {
  assert.deepEqual(ids({ category: 'תחזוקה' }), ['once', 'open']);
  assert.deepEqual(ids({ category: 'תחזוקה', year: '2026' }), ['open']);
});

test('years offered are exactly those covered', () => {
  assert.deepEqual(pickerYears(E, ctx.today), [2026, 2025, 2024]);
  assert.deepEqual(pickerYears(null, ctx.today), []);
  assert.deepEqual(filterExpenses(null), []);
});

test('the demo copy is identical', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.equal(read('../demo/public/assets/js/expense-picker.js'), read('../public/assets/js/expense-picker.js'));
});
