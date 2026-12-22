# Expense name-group as a real series — Design

Date: 2026-08-07
Status: Implemented and verified 2026-08-08. 26 unit tests pass; four per-task
reviews plus a whole-change review passed (one fix round, on money rounding).
Verified end-to-end in a real browser against the deployed demo: the group ledger
shows every member month with correct year totals, the quick-add dialog inherits
and pre-fills as designed, its duplicate hint updates live, and quick-pay routes
each month's payment to the member that owns it.

Note: local dev could not be used for this, because `schema.sql` reads
`apartment_occupancy` at line ~216 before creating it at ~236 and so cannot
initialise a fresh D1. That is a pre-existing bug unrelated to this change, and
it also breaks first-time setup for anyone adopting vaad as a template.

## Problem

"חודשית משתנה" (`variable_monthly`) is not a recurring series. Saving one goes
through `oneOffLikeSave` in `public/assets/js/views/expenses.js:1451`, which
stores `expenses.type = 'oneoff'` plus a decorating `expense_subtype` row of
`'variable_monthly'`, carrying a single `one_off_date`. Nothing links one
month's entry to the next.

The expenses list *looks* like it links them: `groupExpensesByName`
(`expenses.js:31`) buckets rows by trimmed lower-cased name at render time and
draws a header such as "עמלות בנק · 4 רשומות". That grouping is purely
cosmetic — the four rows are four unrelated expenses.

Two user-visible consequences:

1. **The ledger shows one month.** `openExpenseLedger(exp)` (`expenses.js:390`)
   is scoped to a single `exp.id`, and `expenseStatusForMonth` (`calc.js:300`)
   returns a non-zero `expected` only for the exact month matching
   `oneOffDate`. Opening the August row's ledger lights up August and shows
   `—` for every other month; the July row shows only July. The year totals at
   the top of the dialog are therefore also wrong — they describe one month.
2. **There is no way to add the next month from the parent.** The group header
   renders an empty `<td class="actions"></td>` (`expenses.js:861`). Adding
   September means going to the global "add expense" form and re-entering the
   general details.

## Goals

1. A group's ledger reports **all twelve months of the selected year**, summing
   every member, with correct year totals.
2. The group header gains a way to **add the next month**, inheriting the
   general details from its parent so only date and amount are entered.
3. **No schema change and no data migration.** Existing rows keep working
   untouched.

## Non-goals

- No explicit series identifier in the database. Series identity remains the
  name. The accepted trade-off: renaming a single row moves it out of its
  group. An explicit `expense_series` table is the upgrade path if this
  becomes a real problem; it is deliberately not built now.
- No change to how `variable_monthly` is stored. It stays `oneoff` +
  decorating subtype.
- No backend change. `functions/api/expenses.js` already accepts the logical
  type `variable_monthly` and maps it at line 48.

## Series identity

The group key stays exactly `expGroupKey(name)` — trimmed, lower-cased name
(`expenses.js:26`). Category is deliberately **not** part of the key: if it
were, the visible group header and the ledger's notion of the series could
disagree, which is worse than today's confusion. What changes is only that the
group becomes actionable.

## Aggregation — `calc.js`

A new pure function, taking its data as arguments so it is unit-testable
without a store or a browser:

```js
export function aggregateExpenseMonth(expenses, allPayments, year, month)
// → { expected, actual, diff, status, payments, perExpense: [{ expense, expected, actual, payments }] }
```

It applies the existing per-expense rules to each member and sums. Rules
preserved verbatim from `expenseStatusForMonth`:

- `status === 'closed' | 'paused'` → contributes 0 expected.
- Frozen payments are returned in `payments` (so the UI can render them muted)
  but excluded from `actual`.
- Month status derives from the summed figures: `actual === 0` →
  `expected > 0 ? 'unpaid' : 'none'`; `actual >= expected` → `'paid'`;
  otherwise `'partial'`.

`expenseStatusForMonth(expenseId, year, month)` is rewritten as a thin wrapper
that reads `getExpenses()` / `getExpensePayments()` and delegates to
`aggregateExpenseMonth` with a single-element array. Its return shape is
unchanged, so every existing caller — the inline payments block, the reports,
`calc.js:591` and `calc.js:611` — keeps working.

**One deliberate behaviour change, added during implementation (2026-08-07).**
Money is rounded to agorot (2 decimals) inside `aggregateExpenseMonth` before
`status` is derived and before any `remaining > 0` test. Without it,
independently-summed float totals differ by ~1e-15 and a fully-settled month
reads `partial` — measured at 88 of 324 realistic two-amount combinations.
Existing callers inherit the rounding. That makes this task **not** a pure
refactor, despite how the plan describes it: `expenseDerivedStatus` can now
resolve a drift-affected month to `done` where it previously said
`in_progress`. This is the fix working, not a regression — noted here so a
future bisect doesn't chase it. The wrapper's not-found branch still returns
the historical `status: 'unpaid'` with `expected: 0`, deliberately inconsistent
with the normal path's `'none'`, because the reports depend on it.

## Group ledger — `expenses.js`

`openExpenseLedger` changes signature from `(exp)` to `({ name, expenses })`.
A single-member call behaves identically to today.

For each of the twelve months it calls `aggregateExpenseMonth` over the
members. The `expected` / `actual` / status columns and the year totals then
describe the whole series. For עמלות בנק in 2026 that means May 14.40,
June 31.20, July 26.40, August 18.00, and the remaining months `—`.

**Quick-pay.** Each month belongs to exactly one member row, so the month row
renders one quick-pay button per member with a remaining balance — normally
exactly one — and the payment attaches to the member that owns that month via
`perExpense`. Months with no member show `—` and no button: there is no
obligation there yet, which is what the add-month button exists for. The
button keeps its current behaviour of recording the remaining amount with
today's date and `exp.defaultMethod || 'bank'`.

The per-row `[ביצוע]` button (`expenses.js:782`) stays as it is, opening the
single-expense ledger. Only the header's button is series-scoped.

## The two new affordances

The group header's empty actions cell gains `[ביצוע]` and `[+ הוסף חודש]`.

`+ הוסף חודש` renders only when the group's logical types are uniform
(`types.size === 1`, using the existing `e.subtype || e.type` convention from
`expenses.js:822`) **and** that type is `variable_monthly` or `oneoff`. Adding
"another month" to a `monthly` or `installments` series is meaningless — its
range is already continuous — and to a mixed group it is ambiguous.

The same button also appears in the actions cell of a **standalone**
`variable_monthly` row — that is, one rendered with `groupCtx === null`,
meaning it is the only expense with that name — so a series can grow from its
first entry rather than requiring the second one to be created the old way
before the group appears. Rows rendered as group children never carry it; the
group header owns that action, so a four-member group shows exactly one add
button, not four.

Both are admin-only, gated the same way as the surrounding buttons: rendered
under `isAdmin` and guarded by `requireAdmin()` in the handler.

## Quick-add dialog

```
הוספת חודש · עמלות בנק            ✕
──────────────────────────────────
בנק · חודשית משתנה · העברה בנקאית

תאריך    [ 04.09.2026        📅 ]
סכום     [                    ₪ ]
מסמכים  [ בחר קובץ... ]

            [ ביטול ]  [ הוסף ]
```

**Parent** = the group's most recent member by date (`oneOffDate`, falling back
to `startDate`). Inherited silently: `name`, `category`, logical type,
`status`, `notes`, `defaultMethod`, `contactId`. The first line of the dialog
shows category, type label and payment method read-only, so the inheritance is
visible rather than magic.

`defaultMethod` and `contactId` are worth noting explicitly: the existing
name-autofill in the full form (`expenses.js:1406`) does **not** copy them.
The quick-add does. The full form's autofill is left alone — changing it is
out of scope here.

**Date default:** the month after the parent's month, keeping the parent's day
of month, clamped to that month's last day so a 31st does not spill into the
following month.

**Amount:** empty, required. Rejecting an empty amount reuses the existing
`exp.amountRequired` toast.

**Files:** optional, reusing the `pendingFiles` + `uploadDocument` path from
the full form, including the per-file failure toast and the "only toast
success when `uploadFails === 0`" behaviour.

**Save:** one `upsertExpense({ name, category, type: 'variable_monthly',
amount, oneOffDate, notes, status, defaultMethod, contactId })`, then the file
uploads, then `renderExpenses()`. No new API surface.

**Duplicate month:** if a member already covers the chosen month, the dialog
shows an inline hint but still permits saving — a month can legitimately carry
two bank charges. The hint updates live as the date changes.

## i18n

New keys in both `he` and `en` blocks of `public/assets/js/i18n.js`:

| Key | he | en |
|---|---|---|
| `exp.group.ledger` | ביצוע | Ledger |
| `exp.group.addMonth` | הוסף חודש | Add month |
| `exp.group.addMonth.title` | הוספת חודש · {name} | Add month · {name} |
| `exp.group.addMonth.inherits` | פרטים כלליים נלקחים מ{name} | General details taken from {name} |
| `exp.group.addMonth.duplicate` | כבר קיימת רשומה לחודש זה | An entry already exists for this month |
| `exp.group.addMonth.added` | נוסף חודש חדש | Month added |
| `exp.ledger.groupTitle` | ביצוע תשלומים · {name} ({n} רשומות) | Payment ledger · {name} ({n} records) |

## Scope and parity

Frontend only. Files touched:

- `public/assets/js/calc.js` — new `aggregateExpenseMonth`, rewrite
  `expenseStatusForMonth` as a wrapper.
- `public/assets/js/views/expenses.js` — group header actions, series-scoped
  ledger, quick-add dialog, row-level add button.
- `public/assets/js/i18n.js` — the keys above, he + en.

Per the demo-parallel-copy rule, the identical changes are hand-applied to
`demo/public/assets/js/calc.js`, `demo/public/assets/js/views/expenses.js` and
`demo/public/assets/js/i18n.js`. `calc.js` and `expenses.js` are expected to be
byte-identical between the trees and may be copied; `i18n.js` diverges (the
demo adds `app.demoBanner`) and must be hand-edited.

Nothing in `schema.sql`, `functions/`, or `worker/` changes. Production is not
deployed by this work — the demo is deployed to validate, and the prod source
is left ready for a manual push.

## Testing

`test/expense-series.test.js`, run by the existing `npm test`
(`node --test test/*.test.js`), against the pure `aggregateExpenseMonth`:

1. Four `variable_monthly` members across May–August 2026 produce the right
   expected/actual per month and `—` (zero, status `none`) for the other eight.
2. A single-member group returns exactly what `expenseStatusForMonth` returned
   before, for each of `monthly`, `annual`, `installments` and `oneoff`.
3. Frozen payments appear in `payments` but are excluded from `actual`, and do
   not flip a month to `paid`.
4. Members with `status` `closed` or `paused` contribute zero expected.
5. Partial payment across a group yields `partial`, and over-payment yields
   `paid`.

`aggregateExpenseMonth` must therefore live in a module that `node --test` can
import without a DOM — it takes all its data as arguments and reads no globals,
which satisfies this.

Manual verification on the deployed demo: open the עמלות בנק group ledger and
confirm all four months appear with correct year totals; add September from the
header and confirm it lands in the group with the inherited category, type and
method; confirm a tenant session sees neither new button.
