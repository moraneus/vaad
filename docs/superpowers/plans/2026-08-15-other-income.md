# Building-level income ("הכנסות נוספות") — Implementation Plan

**Goal:** Record income that belongs to the building rather than any apartment — supplier credits, roof-antenna rent, a let parking space — with date, amount, category, payer, method, notes and an attached receipt.

**Architecture:** One `other_income` table plus a dedicated document-link table. A pure dependency-free `other-income.js` holds the month-summing rule so it is unit-testable; `calc.js` folds it into `actualIncomeForMonth` (reaching the dashboard and balance) while `views/income.js` keeps its collection-rate stat computed separately, so that percentage stays honest.

**Spec:** `docs/superpowers/specs/2026-08-15-other-income-design.md`

## Global Constraints

- **Not a git repository.** Nothing to commit; each task ends in verification.
- **Demo parity mandatory**, with ONE deliberate exception: the `schema.sql` ordering fix is **root-only**, because `demo/schema.sql` has no owner-migration block. Everything else is mirrored.
- `i18n.js` is hand-edited in both trees, never copied (demo carries `app.demoBanner`).
- `schema.sql` re-runs on every deploy: every statement must be idempotent AND order-safe.
- Admin-only writes, gated twice: `isAdmin` in rendering, `requireAdmin()` in the handler, `requireAdmin` on the server route. Tenants read everything.
- Money is summed at agorot precision (`Math.round(n*100)/100`), consistent with `expense-series.js`.

---

### Task 1: Make `schema.sql` order-safe

**Files:** `schema.sql` (root only)

The owner migration at line 205-224 reads two tables created below it:
`apartment_occupancy` (created L236, read L216) and `apartment_owner_auth`
(created L249, read L217). A fresh D1 fails with `no such table`.

- [ ] Move both `CREATE TABLE IF NOT EXISTS` blocks, with their comments, to immediately **above** the `-- One-time idempotent migration.` comment at L205.
- [ ] Re-scan the whole file for the same pattern: any `INSERT`/`UPDATE`/view that reads a table created later.
- [ ] Verify against a genuinely fresh database:
      `rm -f /tmp/fresh.sqlite && sqlite3 /tmp/fresh.sqlite < schema.sql && echo FRESH-INIT-OK`
- [ ] Confirm `demo/schema.sql` still applies cleanly too (it has no migration block, so it should already pass the same test).

### Task 2: The two new tables

**Files:** `schema.sql`, `demo/schema.sql`

- [ ] Append `other_income` and `other_income_documents` exactly as the spec's Data model section gives them, placed near the other income tables and after `documents` (which `other_income_documents` references).
- [ ] Re-run the fresh-init check from Task 1 for both files.

### Task 3: Pure month-summing module + tests

**Files:** `public/assets/js/other-income.js`, `demo/` twin, `test/other-income.test.js`

- [ ] `sumOtherIncomeForMonth(rows, year, month)` — dependency-free, no imports (utils.js pulls in i18n.js which touches `document`). Sums rows whose `receivedOn` falls in the month, at agorot precision. Ignores malformed/missing dates rather than throwing.
- [ ] Tests: in-month sum; adjacent month and adjacent year excluded; empty list → 0; bad date ignored; float residue avoided; public/demo byte-identical.
- [ ] `npm test` green.

### Task 4: API

**Files:** `functions/api/other-income.js` (new), `functions/api/documents/index.js`

- [ ] New endpoint modelled on `functions/api/apartment-adjustments.js`: `GET` behind `requireRead` returning `{ otherIncome: [...] }` ordered `received_on DESC, created_at DESC` with documents joined; `POST`/`PUT`/`DELETE` behind `requireAdmin`; `logAudit` on each mutation. Validate `receivedOn` is ISO and `amount > 0`.
- [ ] `documents/index.js`: accept `other_income` as a target type, writing to `other_income_documents`. `authorizeUpload` needs no change — non-ticket already falls through to `requireAdmin`.

### Task 5: Client wiring

**Files:** `public/assets/js/api.js`, `store.js`, `calc.js` (+ demo twins)

- [ ] `api.js`: `otherIncome()`, `createOtherIncome`, `updateOtherIncome`, `deleteOtherIncome`; add to the `refreshAll` `Promise.all` and to `cache`; export `getOtherIncome`.
- [ ] `store.js`: re-export the getter, add `upsertOtherIncome` / `deleteOtherIncome` that call the API then `refreshAll()`.
- [ ] `calc.js`: `otherIncomeForMonth(year, month)` delegating to the pure module, and **add it to `actualIncomeForMonth`**. Do not touch how `views/income.js` computes its collection-rate total.

### Task 6: The screen

**Files:** `public/assets/js/views/income.js`, `i18n.js` (+ demo twins)

- [ ] New הכנסות נוספות section below the apartment grid, scoped to the selected year: date, category, payer, amount, method, documents, admin row actions, footer total, empty state when the year has none.
- [ ] Add/edit dialog: date (defaults today), amount, category, payer, method, notes, file attach. Category and payer are inputs backed by a `<datalist>` of values already used.
- [ ] `computeIncomeReport` gains an `otherIncome` per-month total and grand total; CSV and PDF get a distinct column.
- [ ] i18n keys in he + en, both trees, hand-edited.

### Task 7: Cron worker

**Files:** `functions/lib/monthly-report.js` (+ demo twin)

- [ ] Add an `other_income` sum for the reported month.
- [ ] Add the missing `infrastructure_payments` sum (pre-existing omission, approved for fixing).
- [ ] Record the before/after so the user can be told the emailed figure will rise.

### Task 8: Verify

- [ ] `npm test` green; fresh-init check passes on both schema files.
- [ ] Tree parity: every changed file byte-identical to its demo twin EXCEPT `schema.sql` (root-only fix) and `i18n.js` (the two `app.demoBanner` lines).
- [ ] Local dev now works (Task 1 restored it): click through recording an income row with a receipt, confirm the collection-rate stat is unchanged, the dashboard balance rises, the CSV carries the new column, and a tenant sees the section without write controls.
- [ ] Deploy demo; do not deploy production.
