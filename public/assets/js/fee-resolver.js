// Pure, dependency-free monthly-fee resolution.
//
// This file is shared VERBATIM in three places and must stay identical:
//   - public/assets/js/fee-resolver.js   (browser client, via calc.js)
//   - functions/lib/fee-resolver.js      (Cloudflare Worker, via monthly-report.js)
//   - exercised directly by test/fee-resolver.test.js (node:test)
//
// Keeping the logic here — with no imports and only plain-data inputs — is what
// lets the income grid (client) and the cron email (server) agree, and lets the
// resolution rules be unit-tested without a database.

// Most recent history entry whose effective date is <= the target YYYY-MM.
// Accepts `effectiveFrom` or `from` on each entry. Returns the entry or null.
export function feeValueAtMonth(history, year, month) {
  if (!history || !history.length) return null;
  const target = year * 12 + (month - 1);
  let best = null;
  for (const item of history) {
    const f = item.effectiveFrom || item.from;
    if (!f) continue;
    const d = new Date(f);
    const idx = d.getFullYear() * 12 + d.getMonth();
    if (idx <= target && (!best || idx >= best.idx)) best = { idx, item };
  }
  return best ? best.item : null;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Resolve the expected monthly fee for one apartment in one month.
//
// Precedence (highest first):
//   1. per-(apt, year, month) override         → override.amount
//   2. per-apartment fee history (versioned by effectiveFrom):
//        mode 'fixed' → fixedAmount
//        mode 'area'  → areaSqm × (ratePerSqm ?? global sqm rate at month)
//        mode 'default' / no row → fall through
//   3. global monthly fee at that month        → fee.amount
//
// All inputs are plain arrays of plain objects, so this is fully unit-testable.
export function resolveApartmentFee({
  apartmentId,
  year,
  month,
  overrides = [],
  apartmentFeeHistory = [],
  monthlyFeeHistory = [],
  sqmRateHistory = [],
}) {
  // 1. One-off per-cell override wins outright (unchanged legacy behavior).
  const override = overrides.find(
    (o) => o.apartmentId === apartmentId && o.year === year && o.month === month);
  if (override) return num(override.amount);

  // 2. Per-apartment versioned pricing.
  const aptHist = apartmentFeeHistory.filter((h) => h.apartmentId === apartmentId);
  const row = feeValueAtMonth(aptHist, year, month);
  if (row && row.mode === 'fixed') {
    return num(row.fixedAmount);
  }
  if (row && row.mode === 'area') {
    const area = num(row.areaSqm);
    const hasDedicatedRate = row.ratePerSqm != null && row.ratePerSqm !== '';
    let rate;
    if (hasDedicatedRate) {
      rate = num(row.ratePerSqm);
    } else {
      const gr = feeValueAtMonth(sqmRateHistory, year, month);
      rate = gr ? num(gr.amount) : 0;
    }
    return area * rate;
  }
  // mode 'default' (or no row) → fall through to the global fee.

  // 3. Global monthly fee (unchanged legacy fallback).
  const fee = feeValueAtMonth(monthlyFeeHistory, year, month);
  return fee ? num(fee.amount) : 0;
}
