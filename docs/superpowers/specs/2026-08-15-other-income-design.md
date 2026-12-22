# Building-level income ("הכנסות נוספות") — Design

Date: 2026-08-15
Status: Implemented and verified 2026-08-15 on the deployed demo. 37 unit tests
pass; both schema files initialise from empty and re-run idempotently.

**One thing this spec got wrong.** It said adding `otherIncomeForMonth` to
`actualIncomeForMonth` would carry the money into "the dashboard, `monthSummary`
and `cumulativeBalance`". The first two were right; `cumulativeBalance` and
`cumulativeBalanceBreakdown` do **not** go through `actualIncomeForMonth` — they
iterate the three apartment-keyed sources directly. Caught during browser
verification (monthly balance moved, יתרה מצטברת did not) and fixed by adding
the income to both functions, plus a new `otherIncome` breakdown section and an
`incomeOther` total.

## Problem

Every income source in vaad is keyed to an apartment:

| Source | Table | Key |
|---|---|---|
| Monthly fees | `payments` | `apartment_id NOT NULL` |
| Manual charges/credits | `apartment_adjustments` → `adjustment_payments` | `apartment_id NOT NULL` |
| Infrastructure demands | `infrastructure_payments` | `apartment_id NOT NULL` |

There is no way to record money the building receives that belongs to no
apartment — a זיכוי (credit/refund) from a supplier, rent for the roof antenna,
a paid parking space, storage let to an outsider. Today that money either goes
unrecorded, making the building balance wrong, or gets mis-attributed to an
arbitrary apartment, corrupting that resident's ledger.

## Goals

1. Record income not tied to any apartment, with date, amount, category, payer,
   payment method, notes, and an attached receipt or screenshot.
2. Category and payer accept free text, so new kinds can be entered without
   any configuration screen.
3. The money reaches the building balance, dashboard, reports and monthly
   email, so the cash position is correct.
4. The הכנסות collection-rate statistic stays meaningful — it must keep
   answering "how much of what residents owe has arrived".

## Non-goals

- **No recurring definitions.** A lease is not modelled as a source with an
  expected monthly amount; it is twelve rows entered as the money arrives.
  Deliberately chosen over a definition+payments model (roughly double the
  code: two tables, a ledger UI, and expected-income logic that would have to
  stay consistent with the cron worker's separate server-side calculation).
  If missed-month detection is ever wanted, that is a later change.
- **No negative amounts.** Amount must be `> 0`, matching
  `apartment_adjustments`. A mistake is corrected by deleting the row.
- **No link to `contacts`.** Payer is free text. Linking is a later change if
  the same payers recur enough to be worth it.

## Data model

Two new tables, both `CREATE TABLE IF NOT EXISTS`, appended near the other
income tables in `schema.sql`.

```sql
-- Income that belongs to the building rather than to any apartment: supplier
-- credits (זיכוי), roof-antenna rent, a let parking space or storage room.
-- Deliberately NOT keyed to apartment_id — that is the whole point. Recorded
-- when the money arrives; there is no "expected" side.
CREATE TABLE IF NOT EXISTS other_income (
  id TEXT PRIMARY KEY,
  received_on TEXT NOT NULL,
  amount REAL NOT NULL,
  category TEXT,
  payer TEXT,
  method TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_other_income_date ON other_income(received_on);

-- Receipts/screenshots for an other_income row. A separate table rather than
-- reusing document_links, because that table carries
-- CHECK(target_type IN ('expense','payment')) and SQLite cannot widen a CHECK
-- constraint idempotently. Same reasoning as infrastructure_expense_documents
-- and expense_payment_documents.
CREATE TABLE IF NOT EXISTS other_income_documents (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  income_id   TEXT NOT NULL REFERENCES other_income(id) ON DELETE CASCADE,
  PRIMARY KEY (document_id, income_id)
);
CREATE INDEX IF NOT EXISTS idx_other_income_doc ON other_income_documents(income_id);
```

`method` reuses the existing payment-method keys (`bank`, `standing_order`,
`bit`, `check`, `cash`, `other`) and renders through the existing
`pay.method.*` translations.

## Prerequisite: fix `schema.sql` fresh-database initialisation

`schema.sql` cannot currently be applied to an empty database, which blocks
local testing of this feature. The one-time owner migration at line 209 joins
two tables that are only created further down:

| Table | Created at | Referenced by the migration at |
|---|---|---|
| `apartment_occupancy` | line 236 | line 216 |
| `apartment_owner_auth` | line 249 | line 217 |

Applying to a fresh D1 fails with `no such table: apartment_occupancy`. It
works on the existing prod and demo databases only because those already carry
both tables from an earlier schema version.

**Fix:** move both `CREATE TABLE IF NOT EXISTS` blocks (with their comments)
above the `INSERT INTO owners …` migration that begins at line 205. Then
re-scan the file for the same pattern — any other statement reading a table
created later.

**This fix is root-only.** `demo/schema.sql` does not contain the owner
migration block at all, so it has no ordering problem; its
`apartment_occupancy` at line 222 stays where it is. This is a deliberate
exception to the demo-parity rule, and the only file in this change that
differs between trees beyond the usual `i18n.js` divergence.

## API

New `functions/api/other-income.js`, modelled directly on
`functions/api/apartment-adjustments.js`:

- `GET /api/other-income` — `requireRead`. Returns `{ otherIncome: [...] }`
  ordered by `received_on DESC, created_at DESC`, each row carrying its
  attached documents.
- `POST` — `requireAdmin`. Requires `receivedOn` (valid ISO date) and
  `amount > 0`; `category`, `payer`, `method`, `notes` optional. Returns the
  created row with `201`.
- `PUT ?id=` — `requireAdmin`. Same validation.
- `DELETE ?id=` — `requireAdmin`. The `other_income_documents` link row
  cascades away via its `income_id` foreign key; the `documents` row itself
  survives, so the file stays in Drive and in the documents library.

  Worth noting the contrast: `document_links` is polymorphic (`target_type` +
  `target_id`) with **no** foreign key to the target, so deleting an expense
  today leaves a dangling link row behind. The dedicated link table used here
  avoids that, the same way `infrastructure_expense_documents` does. Cleaning
  up the existing `document_links` orphans is out of scope.

Every mutating handler writes a `logAudit` entry
(`other_income_created` / `_updated` / `_deleted`).

`functions/api/documents/index.js` gains `other_income` as a target type,
writing to `other_income_documents`. Its `authorizeUpload` needs no change —
anything that is not a ticket already falls through to `requireAdmin`.

## Where the money appears

This is the crux of the design, and the two paths deliberately differ.

**Included — the shared total.** `calc.js` gains a pure
`otherIncomeForMonth(year, month)`, which is added to `actualIncomeForMonth`.
That one change carries the money into `monthSummary`, the dashboard, and
`cumulativeBalance`, so the building's real cash position is correct.

**Excluded — the collection rate.** `views/income.js` computes its `totalPaid`
from its own per-month figures (`monthlyPaid + adjustmentPaid +
infrastructurePaid`), not from `actualIncomeForMonth`. It is therefore
unaffected, and צפוי / שולם בפועל / גבייה % keep meaning "how much of what
residents owe has arrived". Adding ₪6,000 of antenna rent must not make a
building that is ₪2,500 short read as 108% collected.

**Reports.** `computeIncomeReport` already carries `adjustments` and
`infrastructure` as separate per-month totals beside `paid`. It gains
`otherIncome` the same way, so the CSV and PDF exports show a distinct
הכנסות נוספות column rather than folding it into שולם.

## The screen

A new section on הכנסות, below the apartment grid, headed הכנסות נוספות. It
renders only for the selected year, matching the grid above it.

Columns: date, category, payer, amount, method, documents, and (admin only)
row actions. A footer row shows the year's total. When there are no rows for
the year the section renders a single empty-state line rather than an empty
table.

Admins get an add button and per-row edit and delete. Tenants see the section
read-only, including the document links — consistent with the project rule
that read endpoints are not filtered by role, because transparency is
intentional. Every write is gated twice: `isAdmin` in rendering and
`requireAdmin()` in the handler, with `requireAdmin` on the server route.

The add/edit dialog carries date (defaults to today), amount, category, payer,
method, notes, and file attach. Category and payer are text inputs backed by a
`<datalist>` of values already used in `other_income`, so previous entries are
one click away and new ones are just typed — the same pattern as expense
categories, which build their list via `knownCategories()`.

## Cron worker

`functions/lib/monthly-report.js` computes income server-side in its own SQL
rather than reusing `calc.js`. It currently sums only `payments` and
`adjustment_payments`. It gains two sums:

1. `other_income` for the reported month (the new feature), and
2. `infrastructure_payments` for the reported month — a **pre-existing
   omission**, approved for fixing here, which currently makes the emailed
   figure lower than the dashboard's whenever residents pay infrastructure
   demands.

The next monthly email will therefore report a higher income figure than the
previous one did for comparable activity. That is a correction, not a
regression, and must be called out to the user when the change ships.

## Scope and parity

| File | Change |
|---|---|
| `schema.sql` | 2 new tables + the ordering fix (**root-only fix**) |
| `demo/schema.sql` | 2 new tables only |
| `functions/api/other-income.js` | new |
| `functions/api/documents/index.js` | new target type |
| `functions/lib/monthly-report.js` | 2 new sums |
| `public/assets/js/other-income.js` | new, pure, dependency-free |
| `public/assets/js/api.js`, `store.js` | fetch + cache + mutations |
| `public/assets/js/calc.js` | `otherIncomeForMonth`, folded into `actualIncomeForMonth` |
| `public/assets/js/views/income.js` | the section, the dialog, the report column |
| `public/assets/js/i18n.js` | new keys, he + en |

Everything except the root-only schema fix is mirrored into `demo/`.
`i18n.js` is hand-edited in both trees, never copied, because the demo carries
an extra `app.demoBanner` key.

## Addendum (2026-08-15): payer can link to a contact

The `payer` free-text field gained an either/or contact link, implemented and
verified the same day.

**Storage:** a third table, `other_income_contact_link (income_id PRIMARY KEY,
contact_id)`. A side table rather than a `contact_id` column on `other_income`
because that table already existed in the deployed demo database, and SQLite
cannot add a column idempotently in a file that re-runs on every deploy.
`contact_id` deliberately carries **no** foreign key, matching
`expense_contact_link` — deleting a contact must not cascade into income rows;
the frontend reconciles by checking whether the contact still exists.

**Either/or, enforced at save:** selecting a contact disables the free-text box
and the save handler clears `payer`, so the two can never disagree about who
paid. Choosing "— ללא איש קשר —" re-enables the text box. A "+ קשר חדש" button
creates a contact inline and selects it, mirroring the expense form.

**Rendering:** a resolved contact becomes a link to `#contacts?id=…` with its
phone beneath; a contact deleted after linking degrades to the existing
`exp.contact.deleted` note rather than a blank cell; otherwise the free text
shows as before.

## Testing

`test/other-income.test.js`, run by the existing `npm test`, against a pure
dependency-free `public/assets/js/other-income.js` — the same pattern as
`expense-series.js` and `fee-resolver.js`, adopted because anything importing
`utils.js` pulls in `i18n.js`, which touches `document` at module scope and
cannot load under `node --test`.

1. `otherIncomeForMonth` sums only rows whose `received_on` falls in the target
   month and year.
2. Rows in adjacent months and adjacent years are excluded.
3. An empty list returns 0, and a malformed or missing date is ignored rather
   than throwing.
4. Amounts are summed at agorot precision, consistent with `expense-series.js`
   — several receipts in one month must not produce float residue.
5. The public and demo copies of the module are byte-identical.

Schema verification: apply the fixed `schema.sql` to a **fresh** local D1 and
confirm it completes, which is the regression test for the ordering fix and
also restores local dev.

Manual verification on the demo: record an other-income row with a receipt;
confirm it appears in the section with its document, that the collection-rate
stat is unchanged, that the dashboard balance rises by the amount, that the
CSV export carries a distinct column, and that a tenant session sees the
section but no add, edit or delete control.
