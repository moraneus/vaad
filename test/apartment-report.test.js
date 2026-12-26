// Per-apartment figures in the reports. Run with: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { apartmentReport, axisTicks } from '../public/assets/js/apartment-report.js';

const FEE = 300;
const month = (m) => ({ year: 2026, month: m });
function report(over = {}, months = [month(1), month(2), month(3)]) {
  const ctx = {
    apartments: [{ id: 'a1', number: '1', owner: 'דייר' }], months, today: '2026-02-15', openingDate: '2026-01-01',
    payments: [], adjustments: [], adjustmentPayments: [], infraExpenses: [], infraDemands: [], infraPayments: [],
    outstandingOf: () => 0, ...over,
  };
  ctx.statusOf = (id, y, m) => ({
    expected: `${y}-${String(m).padStart(2, '0')}-01` >= ctx.openingDate ? FEE : 0,
    paid: ctx.payments.filter(p => p.apartmentId === id && p.year === y && p.month === m).reduce((s, p) => s + p.amount, 0),
  });
  return apartmentReport(ctx);
}
const pay = (m, amount, id = 'a1') => ({ apartmentId: id, year: 2026, month: m, amount, paidOn: `2026-0${m}-05`, notes: 'secret' });

test('a month that has not arrived is not due, and not unpaid', () => {
  const r = report({ payments: [pay(1, 300), pay(2, 100)], outstandingOf: () => 200 }).rows[0];
  assert.deepEqual(r.cells.map(c => c.state), ['paid', 'partial', 'future']);
  assert.deepEqual([r.feesDue, r.feesPaid, r.outstanding], [600, 400, 200]);
  assert.deepEqual(r.debt, { items: [{ kind: 'fee', year: 2026, month: 2, amount: 200 }], offset: 0 });
});

test('charges, credits and infrastructure count by date; payments by the day they arrived', () => {
  const r = report({
    payments: [pay(2, 300)],
    adjustments: [
      { id: 'c1', apartmentId: 'a1', kind: 'charge', amount: 500, effectiveDate: '2026-02-10', notes: 'secret' },
      { id: 'c2', apartmentId: 'a1', kind: 'credit', amount: 50, effectiveDate: '2026-02-11' },
      { id: 'c3', apartmentId: 'a2', kind: 'charge', amount: 999, effectiveDate: '2026-02-11' },
      { id: 'c4', apartmentId: 'a1', kind: 'charge', amount: 70, effectiveDate: '2026-03-01' },
    ],
    adjustmentPayments: [{ adjustmentId: 'c1', amount: 200, paidOn: '2026-02-28', notes: 'secret' }, { adjustmentId: 'c1', amount: 100, paidOn: '2026-03-01' }],
    infraExpenses: [{ id: 'e1', name: 'מעלית', expenseDate: '2026-01-20', notes: 'secret' }],
    infraDemands: [{ id: 'd1', apartmentId: 'a1', expenseId: 'e1', amount: 400, notes: 'secret' }],
    infraPayments: [{ demandId: 'd1', amount: 150, paidOn: '2026-02-01' }],
    outstandingOf: () => 700,
  }, [month(2)]).rows[0];
  assert.deepEqual([r.due, r.paid], [300 + 500 - 50, 300 + 200 + 150]);
  assert.deepEqual(r.debt.items.map(i => [i.kind, i.amount]), [['fee', 300], ['charge', 200], ['infra', 250]],
    'January is open from before the period; the March charge is after it');
  assert.equal(r.debt.offset, -50);
  assert.doesNotMatch(JSON.stringify({ ...r, apartment: null }), /secret/, 'notes are private to the committee');
});

test('totals: one apartment in credit does not hide the debt of another', () => {
  const { totals } = report({
    apartments: [{ id: 'a1', number: '1' }, { id: 'a2', number: '2' }],
    outstandingOf: (id) => (id === 'a1' ? 250 : -100),
  });
  assert.deepEqual([totals.debt, totals.credit, totals.debtors], [250, 100, 1]);
});

test('no months, no apartments', () => {
  assert.deepEqual(report({}, []).rows, []);
  assert.deepEqual(report({ apartments: null }).rows, []);
});

test('the chart axis ends on a round number at or above the maximum', () => {
  assert.deepEqual(axisTicks(0), [0]);
  assert.deepEqual(axisTicks(2700), [0, 2000, 4000]);
  assert.deepEqual(axisTicks(1000), [0, 500, 1000]);
});

test('the printed report never reads private fields, in both trees', () => {
  for (const tree of ['public', 'demo/public']) {
    const src = readFileSync(new URL(`../${tree}/assets/js/views/report-document.js`, import.meta.url), 'utf8')
      .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(src, /\.notes|\.details|expenseId|expense_id|\.payer|\.contact/);
  }
  for (const f of ['apartment-report.js', 'views/report-document.js']) {
    const [a, b] = ['public', 'demo/public'].map(tree => readFileSync(new URL(`../${tree}/assets/js/${f}`, import.meta.url), 'utf8'));
    assert.equal(a, b, f);
  }
});
