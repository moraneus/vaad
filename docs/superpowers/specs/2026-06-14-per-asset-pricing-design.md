# Per-asset pricing + asset types — Design

Date: 2026-06-14
Status: Implemented. 13 unit tests pass; schema + demo seed load cleanly in
SQLite; end-to-end resolver check against the seeded demo data produces the
intended per-asset amounts.

## Problem

Today every apartment shares one global, time-versioned monthly fee
(`monthly_fee_history`). Some buildings need a different monthly payment per
apartment/office — either a flat per-asset amount, or a size-based amount
(area m² × price-per-m²). Separately, assets should carry a *type* label
(apartment / office / store / other) since a building may mix unit kinds.

## Goals

1. Per-apartment pricing, **time-versioned**: a change applies from its
   effective month forward; earlier months keep their previous value.
2. Three pricing modes per asset:
   - `default` — use the global monthly fee (current behavior).
   - `fixed`   — a dedicated flat amount for this asset.
   - `area`    — `area_sqm × rate_per_sqm`, where the rate is either a dedicated
     per-asset rate or (when unset) a global ₪/m² rate.
3. Asset type label: `apartment` (default), `office`, `store`, `other` (+ free
   text). **Label only** — no effect on pricing, permissions, or reports.
4. Relax the digits-only identifier rule for non-apartment types (offices/
   stores may use alphanumeric IDs like `A1`, `Shop-3`).
5. **Break nothing**: an asset with no new config resolves identically to today.

## Non-goals

- Asset type does not drive pricing, grouping, or any conditional behavior.
- No retroactive data migration; no changes to existing rows.

## Data model — 3 new tables (all `CREATE TABLE IF NOT EXISTS`, idempotent)

Follows the existing `apartment_occupancy` singleton pattern because
`schema.sql` re-runs on every deploy and D1 has no conditional ALTER.

```sql
-- Asset type label (singleton per apartment). No row → 'apartment'.
CREATE TABLE IF NOT EXISTS apartment_asset (
  apartment_id TEXT PRIMARY KEY REFERENCES apartments(id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL DEFAULT 'apartment'
    CHECK (asset_type IN ('apartment','office','store','other')),
  asset_type_other TEXT,            -- free text, only when asset_type='other'
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Versioned per-apartment pricing. No row → mode 'default' (global fee).
CREATE TABLE IF NOT EXISTS apartment_fee_history (
  id TEXT PRIMARY KEY,
  apartment_id TEXT NOT NULL REFERENCES apartments(id) ON DELETE CASCADE,
  effective_from TEXT NOT NULL,     -- YYYY-MM-01
  mode TEXT NOT NULL DEFAULT 'default'
    CHECK (mode IN ('default','fixed','area')),
  fixed_amount REAL,                -- when mode='fixed'
  area_sqm REAL,                    -- when mode='area'
  rate_per_sqm REAL,                -- when mode='area'; NULL → use global rate
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_apt_fee_hist
  ON apartment_fee_history(apartment_id, effective_from);

-- Versioned global ₪/m² rate (mirror of monthly_fee_history).
CREATE TABLE IF NOT EXISTS sqm_rate_history (
  id TEXT PRIMARY KEY,
  effective_from TEXT NOT NULL,
  amount REAL NOT NULL
);
```

These tables must be added to **both** `schema.sql` and `demo/schema.sql`.

## Fee resolution (the core change)

`feeForApartmentMonth(apartmentId, year, month)` gains a middle layer. The
first and last layers are existing behavior, unchanged.

1. **Per-(apt, year, month) override** (`apartment_monthly_fee_overrides`) → win.
2. **Per-apartment fee history** — latest row with `effective_from ≤ month`:
   - `fixed` → `fixed_amount`
   - `area`  → `area_sqm × (rate_per_sqm ?? globalSqmRate(year, month))`
   - `default` / no row → fall through ↓
3. **Global monthly fee** at that month (`monthly_fee_history`) → fallback.

Mirrored in two places that MUST stay in lockstep:
- `public/assets/js/calc.js` → `feeForApartmentMonth` (client; income grid,
  reports, dashboard).
- `functions/lib/monthly-report.js` → server cron email expected-income. Today
  it is `overrideSum + (count − overrides)×globalFee`; rewrite to iterate
  apartments through the same precedence, keeping the count-remainder fill on
  the global fee for unidentified slots.

A shared pure resolver function is extracted so client and server (and tests)
use identical logic.

## API

- **Apartment create/edit** (`functions/api/apartments.js` + store): accept
  `assetType` / `assetTypeOther`, write to `apartment_asset`.
- **Per-apartment pricing**: new `functions/api/apartment-fee-history.js`
  (list / set-effective-from-month / delete), mirroring
  `functions/api/settings/fee-history.js`.
- **Global m² rate**: new `functions/api/settings/sqm-rate-history.js`, a
  near-copy of `settings/fee-history.js`.
- **Bootstrap/store**: expose `apartmentFeeHistory`, `sqmRateHistory`, and
  `assetType` to the frontend alongside existing `monthlyFeeHistory` /
  `feeOverrides`.

All new code applied to both root and `demo/` trees.

## Frontend

- **Apartment form** (`views/apartments.js`): asset-type segmented control;
  free-text box when `other`; number validation relaxed — digits-only for
  `apartment`, alphanumeric for `office`/`store`/`other`, on client **and**
  server. Uniqueness index already covers alphanumeric.
- **Per-apartment pricing editor**: mode picker (default/fixed/area) + amount or
  area+rate fields + effective-from month, in the apartment detail area beside
  the existing fee-override UI.
- **Settings** (`views/settings.js`): global ₪/m² rate history editor, cloned
  from the monthly-fee-history editor already present.
- New i18n keys (HE + EN) for every label, in both root and demo `i18n.js`.

## Backward compatibility ("break nothing")

- All new tables additive + idempotent; no ALTER, no drops, no migration.
- No `apartment_fee_history` + no `apartment_asset` row ⇒ resolves exactly as
  today (override → global path preserved byte-for-byte).
- Asset type is label-only ⇒ reports/exports/permissions unaffected.
- Tenant read-only honored: all new writes admin-gated in UI and backend.

## Testing plan

- **Unit (`node:test`, no new deps)** — `feeForApartmentMonth` resolver suite:
  no-config→global; fixed; area+dedicated rate; area+global rate; per-month
  override beats a standing price; versioning (change in month N leaves N−1
  untouched); count-remainder still uses global fee.
- **Client/server parity** — same fixtures through the rewritten
  `monthly-report.js` resolver; assert equal to client result.
- **Validation** — digits-only for `apartment`, alphanumeric for other types,
  negatives rejected, `area` requires positive area.
- **E2E smoke (Playwright)** — create an office with an alphanumeric ID; set a
  fixed price and an area-based price; verify the income grid expected column
  reflects them and a prior month is unchanged.

## Demo data

`demo/demo-seed.sql` gains, on top of the existing 8 apartments / fee 280:
- `sqm_rate_history`: 5 ₪/m² from 2026-01-01.
- `apartment_asset`: a couple of existing units retyped (office / store /
  other) + one new alphanumeric office `A1` (with owner + count bump to 9).
- `apartment_fee_history`: a `fixed` example with a mid-year effective date
  (to show versioning), an `area`+dedicated-rate example, and an `area`+global-
  rate example.
```
