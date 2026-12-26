# Committee log ("יומן ועד") — Design

Date: 2026-12-12
Status: Proposed.

## Problem

The committee does work on the building all year — fixed the lobby light, had
the water tank cleaned, negotiated a new cleaning contract — and carries a
running list of what still needs doing. None of it is recorded anywhere in
vaad. At the annual ישיבת ועד the chair has to reconstruct the year from
memory, bank statements and a phone full of WhatsApp messages.

Two existing tables look superficially close and are both wrong for this:

| Table | What it is | Why it doesn't fit |
|---|---|---|
| `tickets` (פניות) | Issues **residents** report, open → closed | Routine upkeep nobody complained about never becomes a ticket. Opened-by is a resident identity. |
| `reminders` (תזכורות) | Date-driven nudges for the admin, optionally tied to an expense | A nudge is not a record of work done; acknowledging one deletes the signal. |

What is missing is the committee's own record: what we did, and what we still
intend to do.

## Goals

1. Record an item of building work with a title, free-text details, a
   category, and a date.
2. One list, two states. An item starts as `todo` ("replace the lobby light")
   and flips to `done` with a completion date when it happens. No re-typing,
   and the plan stays linked to the outcome.
3. An annual view: everything done in year N, and everything still planned —
   the material for the committee meeting, printable **from the committee
   view itself**, showing every item regardless of publish state.
4. Selected items reach the residents' report. The admin decides per item;
   nothing is shared by default, and residents read a note written for them
   rather than the committee's internal detail.
5. Admin-only to read and write. Residents see only the items that were
   explicitly marked for the report, and only inside a report.

## Non-goals

- **Not a resident-facing tracker.** Residents cannot open, comment on or see
  the log itself. פניות already covers resident-reported issues and stays
  the place for them.
- **No assignment, no due-date alerting, no notifications.** תזכורות already
  does date-driven nudging; duplicating it here would mean two systems
  competing to tell the admin the same thing.
- **No cost tracking.** An item is not an expense and carries no amount. What
  the work cost is already recorded in הוצאות. Linking the two is a later
  change, deliberately out of scope (see Later).
- **No file attachments in v1.** Deferred, not rejected — see Later.

## Anti-goals

Things that would make this a failure even if it technically worked:

- **An item reaching residents that the committee did not choose to publish.**
  The log will hold candid notes ("supplier was unreliable, switching"). The
  default must be private, and the publish decision must be visible at a
  glance in the list — never buried in an edit dialog.
- **A second TODO system that drifts from תזכורות.** If the admin ends up
  entering the same thing in both, this made their life worse.

## Constraints

- Cloudflare Pages + D1. `schema.sql` is re-run on every deploy and must stay
  idempotent (`CREATE TABLE IF NOT EXISTS`, `INSERT OR REPLACE`).
- Every change lands in both `public/`+`functions/` and the `demo/` copies.
  Most modules are asserted byte-identical by test and can be copied — but
  `ui.js`, `styles.css` and `schema.sql` already differ between the trees
  (verified 2026-12-12), so the nav entry and the table DDL are **hand-merges
  into both**, not a `cp`. `app.js` is currently identical and can be copied.
- Tenant writes must be refused in the backend, not only hidden in the UI.
- Pure logic must be unit-testable under `node --test`: anything importing
  `utils.js`/`i18n.js` touches `document` at module scope and cannot run.
  Testable rules go in a dependency-free module, as `expense-series.js` and
  `fee-resolver.js` already do.
- New i18n keys must exist in he and en, in both trees — guarded by a test
  with an explicit key list.

## Approaches

**A1 — One list, two states (chosen).** A single `committee_log` table whose
rows carry `status` of `todo` or `done`. The annual story is one timeline, and
a planned item that gets executed is one click.
*Trades off:* the list view needs state filtering, and "which date does this
item belong to" needs a rule (below) because a todo and a done item are dated
by different fields.

**A2 — Two separate lists.** An append-only "what we did" log plus an
independent TODO list.
*Trades off:* simpler schema and UI, but the common path — plan something,
then do it — means entering it twice and losing the link between intent and
outcome. That link is exactly what the meeting narrative is made of. Rejected.

**A3 — Reuse `tickets` with an admin-only category.** No new table.
*Trades off:* nothing to build, but `opened_by_kind` models a resident
identity, closing a ticket means "resolved for the reporter" rather than
"work completed", and routine upkeep would pollute the resident-visible
פניות list. Rejected on the user's own framing: these are the committee's
records, not resident reports.

User picked A1.

## The design

### Data

One new table. No parallel-table trick needed — this is a new entity, not a
column bolted onto an existing one.

```sql
CREATE TABLE IF NOT EXISTS committee_log (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  details           TEXT,                      -- INTERNAL. Never published.
  report_note       TEXT,                      -- written for residents
  category          TEXT,                      -- free text, like expenses
  status            TEXT NOT NULL DEFAULT 'todo',  -- 'todo' | 'done'
  target_date       TEXT,                      -- intended, optional
  done_on           TEXT,                      -- required when status='done'
  include_in_report INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_committee_log_status ON committee_log(status, done_on);
```

**Which year an item belongs to** — the one rule worth stating, because the
two states are dated by different fields:

- `done` → the year of `done_on`.
- `todo` with a `target_date` → the year of `target_date`.
- `todo` with no target date → belongs to **no** year, and always shows in the
  planned section regardless of the selected year. Open work does not expire
  because the calendar turned over.

This rule is pure and goes in a dependency-free module
(`public/assets/js/committee-log.js`) so it can be unit-tested, mirroring
`expense-series.js`. The same module holds the year-filter and the
report-selection predicates.

### Publishing to the report

`include_in_report` **is** the selection — one mechanism, not two.

The alternative considered was a checklist presented at send time. Rejected:
the monthly report also goes out unattended from
`monthly-report-cron.js`, so a send-time-only choice would make the automatic
and manual sends behave differently, and the admin would have no way to
influence the automatic one. A persistent per-item flag drives both.

In the list the flag is a visible toggle on the row, not a field inside the
edit dialog — the anti-goal above demands the publish state be readable at a
glance.

**`details` is never published.** Residents read `report_note`, a short line
written for them; `details` stays internal so the committee can be candid
without self-censoring. Publishing an item with no `report_note` shows only
its title, category and date. The tenant GET omits the `details` column
outright rather than relying on the view not to render it — one projection
per role, as `SAFE_FIELDS` already does in `functions/api/other-income.js`.

### What each report surface shows

Resolved explicitly, because "the period's items" means different things in
the three scopes and only one of them goes out unattended:

| Surface | Done | Planned |
|---|---|---|
| **Monthly** email + screen | `done_on` inside the month | **Nothing.** |
| **Yearly** report | `done_on` inside the year | Open items, by the year rule above |
| **Range** report | `done_on` inside [from..to] | Open items, by the year rule, for the years the range spans |
| **Committee view** (admin) | Everything, filtered by the view's own controls — publish state is shown, never a filter by default | |

The monthly report has no planned section at all. It is the one surface that
fires automatically from `monthly-report-cron.js` to every resident, and the
alternatives are both bad: repeating the full open-work list twelve times a
year, or showing only items targeted at that month, which would hide a
December item from January through November and never deliver an undated one
at all. Planned work reaches residents through the yearly and range reports,
which are generated deliberately. (User decision, 2026-12-12.)

### Reach

| Surface | Change |
|---|---|
| New nav item `committee`, admin-only | The list: filter by state and year, add/edit/delete, "סמן כבוצע" one-click flip, report toggle. Printable — this is the meeting handout, and it shows every item, published or not. |
| `functions/api/committee-log.js` | GET/POST/PUT/DELETE. Writes `requireAdmin`. GET returns everything for an admin; for a tenant, only `include_in_report = 1` rows, and without the `details` column. |
| `public/assets/js/views/reports.js` | New block per the scope table above, listing **published** items only — identical for admin and tenant, so what the admin prints is exactly what residents received. |
| `functions/lib/monthly-report.js` | Matching block in the emailed HTML, built from the same rule. |
| `store.js` / `api.js` | Fetch + cache alongside the other collections. |

### Decisions made for the builder

These were mine, not the user's; flagged so they can be overridden on reading:

- **Nav placement:** top-level item, not a tab inside דוחות. It is a working
  list used all year, not a report artefact. The user was offered the
  alternative and did not object.
- **Hebrew naming:** `nav.committee` = "יומן ועד"; states "בוצע" / "לביצוע".
- **Tenant GET filtering** rather than refusing the endpoint outright, so the
  reports view can render published items with the same code path for both
  roles.
- **`done_on` is required when `status = 'done'`.** The UI defaults it to
  today on the flip and leaves it editable for backfilling; the API rejects
  `done` with no date. Without this, `done` + no date is reachable through the
  edit dialog and the year rule would make such an item belong to no year —
  vanishing from every annual view and every report with nothing on screen
  explaining why.
- **Un-marking exists** (done → todo) and clears `done_on`, mirroring the
  reopen affordance `tickets` already has.
- **Deleting is a real delete**, not a soft one. The log is an internal record,
  and the anti-goals say nothing about retention.

### What's left to the builder

- Exact list layout and sort order (suggest: planned first by target date,
  then done descending by `done_on`).
- Whether the category field gets a datalist of previously-used values, as
  `distinctValues` already does for הכנסות נוספות. Cheap and consistent;
  do it if it falls out naturally.
- Copy for the report block heading.

## Later (explicitly deferred)

- Attaching photos/documents to an item. The document system already supports
  `{ type, id }` owners, so this is additive and small; left out of v1 to keep
  the first cut lean.
- **Linking an item to the expense it generated — SPECIFIED 2026-12-23, now
  being built.** The admin picks an expense when creating or editing an entry;
  the entry inherits that expense's payment date and documents rather than the
  admin re-entering or re-uploading them. The three questions left open on
  2026-12-22 were answered by the user on 2026-12-23:

  - **Live reference, not a snapshot.** The entry stores only `expense_id` and
    re-reads the expense on every render, so a corrected amount is corrected
    everywhere and no stale copies exist. The cost, accepted: an old diary
    entry can change after it was written.
  - **The payment nearest the entry's date.** An entry about March work shows
    the March payment.
  - **Inherited documents stay admin-only**, even when the entry is published
    to residents. Expense paperwork carries supplier pricing and bank details;
    publishing an entry must never publish an invoice as a side effect. An
    admin who wants residents to see a document attaches it deliberately.
  - **Deleted expense — my ruling, not the user's.** The entry survives and
    shows the link as removed. A diary records what the committee did; losing
    an entry because an expense was tidied away is worse than showing a gap.

  **Where the documents come from (corrected 2026-12-26):** documents attach
  both to an expense (`document_links`, type `expense`) and to a single payment
  (`expense_payment_documents`). The entry shows the expense's own documents
  plus those of the payment nearest the entry's date; that payment also
  supplies the date. The first build read only the payment table and would have
  hidden every document attached to the expense itself.

  **Migration:** this adds `expense_id` to `committee_log`. `schema.sql` is
  re-run on every deploy and contains no `ALTER TABLE`, by design, so the
  column must be added to the `CREATE TABLE` for fresh installs *and* applied
  by hand once to existing databases. Same trap as the owners backfill.

- Year tabs (B3) land as a separate piece of work and will replace this
  view's year filter with the shared control.
