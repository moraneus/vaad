// Unit tests for the per-apartment monthly-fee resolver.
// Run with: node --test
//
// These exercise the pure resolution rules (override → per-apartment versioned
// pricing → global fee) without a database, and guard that the client and
// server copies of the resolver stay byte-identical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveApartmentFee, feeValueAtMonth } from '../functions/lib/fee-resolver.js';

const __dir = dirname(fileURLToPath(import.meta.url));

// Convenience: build the resolver input with sensible defaults.
function ctx(over = {}) {
  return {
    apartmentId: 'apt-1',
    year: 2026,
    month: 6,
    overrides: [],
    apartmentFeeHistory: [],
    monthlyFeeHistory: [{ effectiveFrom: '2026-01-01', amount: 280 }],
    sqmRateHistory: [],
    ...over,
  };
}

test('no per-apartment config → global monthly fee', () => {
  assert.equal(resolveApartmentFee(ctx()), 280);
});

test('no config and no global fee → 0', () => {
  assert.equal(resolveApartmentFee(ctx({ monthlyFeeHistory: [] })), 0);
});

test('fixed mode returns the dedicated amount', () => {
  const fee = resolveApartmentFee(ctx({
    apartmentFeeHistory: [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'fixed', fixedAmount: 500 }],
  }));
  assert.equal(fee, 500);
});

test('area mode with a dedicated rate → area × dedicated rate', () => {
  const fee = resolveApartmentFee(ctx({
    apartmentFeeHistory: [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'area', areaSqm: 90, ratePerSqm: 4.5 }],
  }));
  assert.equal(fee, 405);
});

test('area mode without a dedicated rate → area × global ₪/m² rate', () => {
  const fee = resolveApartmentFee(ctx({
    apartmentFeeHistory: [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'area', areaSqm: 50, ratePerSqm: null }],
    sqmRateHistory: [{ effectiveFrom: '2026-01-01', amount: 6 }],
  }));
  assert.equal(fee, 300);
});

test('area mode without any rate (no dedicated, no global) → 0', () => {
  const fee = resolveApartmentFee(ctx({
    apartmentFeeHistory: [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'area', areaSqm: 50 }],
    sqmRateHistory: [],
  }));
  assert.equal(fee, 0);
});

test('per-cell override beats a standing fixed price', () => {
  const fee = resolveApartmentFee(ctx({
    overrides: [{ apartmentId: 'apt-1', year: 2026, month: 6, amount: 1000 }],
    apartmentFeeHistory: [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'fixed', fixedAmount: 500 }],
  }));
  assert.equal(fee, 1000);
});

test("default mode row falls through to the global fee", () => {
  const fee = resolveApartmentFee(ctx({
    apartmentFeeHistory: [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'default' }],
  }));
  assert.equal(fee, 280);
});

test('versioning: a price change applies from its month onward, not before', () => {
  const history = [
    { apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'fixed', fixedAmount: 300 },
    { apartmentId: 'apt-1', effectiveFrom: '2026-04-01', mode: 'fixed', fixedAmount: 450 },
  ];
  // March (before the change) keeps the old price.
  assert.equal(resolveApartmentFee(ctx({ month: 3, apartmentFeeHistory: history })), 300);
  // April (the change month) and later use the new price.
  assert.equal(resolveApartmentFee(ctx({ month: 4, apartmentFeeHistory: history })), 450);
  assert.equal(resolveApartmentFee(ctx({ month: 9, apartmentFeeHistory: history })), 450);
});

test('per-apartment pricing only affects its own apartment', () => {
  const history = [{ apartmentId: 'apt-2', effectiveFrom: '2026-01-01', mode: 'fixed', fixedAmount: 999 }];
  // apt-1 has no row → global fee; apt-2 → its fixed price.
  assert.equal(resolveApartmentFee(ctx({ apartmentId: 'apt-1', apartmentFeeHistory: history })), 280);
  assert.equal(resolveApartmentFee(ctx({ apartmentId: 'apt-2', apartmentFeeHistory: history })), 999);
});

test('global sqm rate is also time-versioned', () => {
  const sqm = [
    { effectiveFrom: '2026-01-01', amount: 5 },
    { effectiveFrom: '2026-07-01', amount: 8 },
  ];
  const hist = [{ apartmentId: 'apt-1', effectiveFrom: '2026-01-01', mode: 'area', areaSqm: 10 }];
  assert.equal(resolveApartmentFee(ctx({ month: 6, apartmentFeeHistory: hist, sqmRateHistory: sqm })), 50);
  assert.equal(resolveApartmentFee(ctx({ month: 7, apartmentFeeHistory: hist, sqmRateHistory: sqm })), 80);
});

test('feeValueAtMonth picks the most recent entry at or before the target', () => {
  const h = [
    { effectiveFrom: '2026-01-01', amount: 100 },
    { effectiveFrom: '2026-05-01', amount: 200 },
  ];
  assert.equal(feeValueAtMonth(h, 2026, 4)?.amount, 100);
  assert.equal(feeValueAtMonth(h, 2026, 5)?.amount, 200);
  assert.equal(feeValueAtMonth(h, 2025, 12), null); // before any entry
});

test('client and server resolver copies are byte-identical', () => {
  const client = readFileSync(join(__dir, '../public/assets/js/fee-resolver.js'), 'utf8');
  const server = readFileSync(join(__dir, '../functions/lib/fee-resolver.js'), 'utf8');
  assert.equal(client, server, 'fee-resolver.js must be identical on client and server');
});
