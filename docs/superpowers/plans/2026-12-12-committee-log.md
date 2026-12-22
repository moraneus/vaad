# Committee log ("יומן ועד") Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the committee a private log of work done and work planned, with per-item publishing into the residents' reports.

**Architecture:** One new D1 table (`committee_log`) with a `todo`/`done` status. All date-and-scope rules live in a new dependency-free module so they are unit-testable and shared verbatim by the client views and the server email builder. A new admin-only view owns the list; the reports screen and the monthly email render published items only.

**Tech Stack:** Cloudflare Pages Functions + D1, vanilla ES modules, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-12-committee-log-design.md`

## Global Constraints

- Hebrew is the primary language; every new i18n key exists in **both** `he` and `en` blocks of `i18n.js`, in **both** trees. Guard with an explicit key list in a test.
- Nav label `nav.committee` = `יומן ועד`. Status labels: `בוצע` (done), `לביצוע` (todo).
- `schema.sql` re-runs on every deploy: `CREATE TABLE IF NOT EXISTS` only, no bare `ALTER TABLE`.
- Admin-only for reads and writes, **enforced in the API**, not just hidden in the UI. Tenants are read-only everywhere in this app.
- `details` is internal and must never be served to a tenant. `report_note` is the resident-facing text.
- Monthly report surface carries **done items only** — no planned section, ever.
- Mirror every change into `demo/`. `ui.js`, `styles.css` and `schema.sql` already differ between trees — hand-merge those three; all other files are `cp`.
- Modules importing `utils.js`/`i18n.js` touch `document` at module scope and cannot run under `node --test`. Testable logic goes in the dependency-free module.

## Review Focus

Inputs the spec implies that no task's happy path exercises. Each has a test pinned to the task that owns the code.

1. **Un-marking a done item** must clear `done_on`, or the item keeps reporting in the year it was briefly done. → Task 2.
2. **A tenant calling `GET /api/committee-log` directly** must receive only published rows and must not receive `details`. → Task 2.
3. **A tenant calling POST/PUT/DELETE** must get 403, not a silent write. → Task 2.
4. **A todo with no `target_date`** must appear in the planned section of *every* year, not be dropped by the year filter. → Task 1.
5. **The monthly scope with open todos present** must return zero planned items — the automatic-email privacy guarantee. → Task 1.

---

### Task 1: Pure rules module

**Files:**
- Create: `public/assets/js/committee-log.js`
- Create: `test/committee-log.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `itemYear(item) -> number | null` — `done_on`'s year when `status === 'done'`; `target_date`'s year when `todo` and set; `null` for an undated todo.
  - `doneInPeriod(items, { year, month, from, to }) -> item[]` — items with `status === 'done'` whose `done_on` falls in the period. `month` optional; `from`/`to` are ISO dates and take precedence when both present.
  - `plannedForYear(items, year) -> item[]` — `todo` items whose `itemYear` is `year` **or** `null`.
  - `reportItems(items, scope) -> { done: item[], planned: item[] }` where `scope` is `{ kind: 'month'|'year'|'range', year, month, from, to }`. `kind: 'month'` always returns `planned: []`.
  - `publishedOnly(items) -> item[]` — `include_in_report` truthy.

- [ ] **Step 1: Write the failing tests**

```js
const ITEMS = [
  { id: 'a', title: 'ניקוי מאגר מים', status: 'done', done_on: '2026-03-14', include_in_report: 1 },
  { id: 'b', title: 'החלפת נורה בלובי', status: 'done', done_on: '2025-11-02', include_in_report: 0 },
  { id: 'c', title: 'צביעת חדר מדרגות', status: 'todo', target_date: '2026-09-01', include_in_report: 1 },
  { id: 'd', title: 'בדיקת מעלית', status: 'todo', target_date: null, include_in_report: 1 },
];

test('a done item belongs to the year it was completed', () => {
  assert.equal(itemYear(ITEMS[0]), 2026);
  assert.equal(itemYear(ITEMS[1]), 2025);
});

test('a todo belongs to its target year, and an undated todo to no year', () => {
  assert.equal(itemYear(ITEMS[2]), 2026);
  assert.equal(itemYear(ITEMS[3]), null);
});

// Review Focus 4
test('an undated todo is planned in every year', () => {
  for (const y of [2025, 2026, 2027]) {
    assert.ok(plannedForYear(ITEMS, y).some(i => i.id === 'd'), `year ${y}`);
  }
});

test('plannedForYear excludes done items and other years', () => {
  const got = plannedForYear(ITEMS, 2026).map(i => i.id).sort();
  assert.deepEqual(got, ['c', 'd']);
  assert.deepEqual(plannedForYear(ITEMS, 2025).map(i => i.id), ['d']);
});

test('doneInPeriod narrows by year, then by month, then by range', () => {
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2026 }).map(i => i.id), ['a']);
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2026, month: 3 }).map(i => i.id), ['a']);
  assert.deepEqual(doneInPeriod(ITEMS, { year: 2026, month: 4 }).map(i => i.id), []);
  assert.deepEqual(doneInPeriod(ITEMS, { from: '2025-01-01', to: '2026-12-31' }).map(i => i.id).sort(), ['a', 'b']);
});

// Review Focus 5 — the automatic-email privacy guarantee
test('the monthly scope never returns planned items', () => {
  const r = reportItems(ITEMS, { kind: 'month', year: 2026, month: 3 });
  assert.deepEqual(r.done.map(i => i.id), ['a']);
  assert.deepEqual(r.planned, [], 'monthly must carry no planned work');
});

test('the yearly scope carries both halves', () => {
  const r = reportItems(ITEMS, { kind: 'year', year: 2026 });
  assert.deepEqual(r.done.map(i => i.id), ['a']);
  assert.deepEqual(r.planned.map(i => i.id).sort(), ['c', 'd']);
});

test('publishedOnly keeps only flagged items', () => {
  assert.deepEqual(publishedOnly(ITEMS).map(i => i.id), ['a', 'c', 'd']);
});

test('malformed and empty input is inert, never throwing', () => {
  for (const bad of [null, undefined, []]) {
    assert.deepEqual(plannedForYear(bad, 2026), []);
    assert.deepEqual(doneInPeriod(bad, { year: 2026 }), []);
  }
  assert.equal(itemYear(null), null);
  assert.equal(itemYear({ status: 'done', done_on: 'not-a-date' }), null);
});
```

Also accept the camelCase API shape (`doneOn`, `targetDate`, `includeInReport`) alongside the raw column names, as `other-income.js` does — add one test asserting `itemYear({ status:'done', doneOn:'2026-03-14' }) === 2026`.

- [ ] **Step 2: Run to verify it fails**

Run: `node --test test/committee-log.test.js`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the five functions in `public/assets/js/committee-log.js`**

No imports — read years off the ISO string (`String(d).slice(0, 4)`), never through `Date()`, so a negative local offset cannot shift a date across a year boundary. `test/other-income.test.js` has a timezone-proof test to copy the idea from.

- [ ] **Step 4: Run to verify it passes**

Run: `node --test test/committee-log.test.js` → PASS.

- [ ] **Step 5: Copy to demo and add the byte-identical guard**

Add to `test/committee-log.test.js`, mirroring the guard in `test/other-income.test.js`:

```js
test('public and demo copies of committee-log.js are identical', () => { /* readFileSync both, assert.equal */ });
```

Run: `cp public/assets/js/committee-log.js demo/public/assets/js/committee-log.js && npm test` → all pass.

- [ ] **Step 6: Commit**

```bash
git add public/assets/js/committee-log.js demo/public/assets/js/committee-log.js test/committee-log.test.js
git commit -m "feat(committee-log): pure year and report-scope rules"
```

---

### Task 2: Schema and API

**Files:**
- Modify: `schema.sql` (append), `demo/schema.sql` (append — hand-merge, the files differ)
- Create: `functions/api/committee-log.js`, `demo/functions/api/committee-log.js`
- Modify: `test/committee-log.test.js`

**Interfaces:**
- Consumes: nothing from Task 1 (the API serves rows; scope rules run client-side and in Task 6).
- Produces: REST endpoint `/api/committee-log`.
  - `GET` → `{ items: [...] }`. Admin: all columns, all rows. Tenant: `include_in_report = 1` rows only, **without** `details`.
  - `POST` body `{ title, details, reportNote, category, status, targetDate, doneOn, includeInReport }` → `201` with the created row.
  - `PUT ?id=` same body → `{ ok: true }`.
  - `DELETE ?id=` → `{ ok: true }`.
  - Rows are returned camelCase: `id, title, details, reportNote, category, status, targetDate, doneOn, includeInReport, createdAt`.

- [ ] **Step 1: Write the failing tests**

Use the fake-D1 + forged-admin-session harness already in `test/expense-payments.test.js` — copy its `fakeDB()`, `adminCookie()` and session-row stubbing verbatim, adding a `tenantCookie()` whose session row has `role: 'tenant'`.

```js
test('rejects a status of done with no completion date', async () => { /* POST → 400, nothing written */ });

// Review Focus 1
test('un-marking a done item clears the completion date', async () => {
  // PUT { status: 'todo' } → UPDATE binds done_on = null
});

// Review Focus 2
test('a tenant GET returns only published rows and no details column', async () => {
  // assert the SELECT has include_in_report = 1 and its field list omits `details`
});

// Review Focus 3
test('a tenant cannot create, update or delete', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) { /* → 403, no write statement */ }
});

test('an admin GET returns every row with details', async () => { /* no include_in_report filter */ });
test('includeInReport round-trips as 0/1', async () => { /* POST true → binds 1 */ });
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test test/committee-log.test.js` → FAIL, handler not found.

- [ ] **Step 3: Add the table to both `schema.sql` files**

Append the `CREATE TABLE IF NOT EXISTS committee_log (...)` and index exactly as written in the spec's Data section, including the `report_note` column. Append at the end of each file, after the existing content. Do **not** add an `ALTER TABLE`.

- [ ] **Step 4: Implement `functions/api/committee-log.js`**

Follow `functions/api/other-income.js` for shape: a `SAFE_FIELDS` constant for the admin projection and a second `TENANT_FIELDS` constant omitting `details`; `requireRead` on GET, `requireAdmin` on POST/PUT/DELETE; `logAudit` on every write including the publish toggle; `pickStr`/`isISODate` for validation; `uid('clog-')` for ids.

Reject with 400 when `status === 'done'` and `doneOn` is not an ISO date. On an update to `status: 'todo'`, bind `done_on = null`.

- [ ] **Step 5: Run to verify it passes**

Run: `npm test` → all pass.

- [ ] **Step 6: Verify the schema is idempotent**

Run: `npx wrangler d1 execute vaad-db --local --file=./schema.sql` twice in a row. Expected: both succeed, no error on the second run.

- [ ] **Step 7: Commit**

```bash
git add schema.sql demo/schema.sql functions/api/committee-log.js demo/functions/api/committee-log.js test/committee-log.test.js
git commit -m "feat(committee-log): table and REST endpoint with tenant projection"
```

---

### Task 3: Client data layer

**Files:**
- Modify: `public/assets/js/api.js`, `public/assets/js/store.js` (and demo copies)

**Interfaces:**
- Consumes: `/api/committee-log` from Task 2.
- Produces:
  - `api.committeeLog()`, `api.createCommitteeItem(payload)`, `api.updateCommitteeItem(id, payload)`, `api.deleteCommitteeItem(id)` in `api.js`.
  - `getCommitteeLog()` cache reader, re-exported from `store.js`.
  - `upsertCommitteeItem(item)` and `deleteCommitteeItem(id)` in `store.js`, each calling `refreshAll()` after, exactly as `upsertOtherIncome` does.

- [ ] **Step 1: Wire the endpoint, cache slot and refresh**

In `api.js`: add the four calls alongside `otherIncome` (~line 210), a `committeeLog: []` cache slot (~line 304), the `api.committeeLog().catch(() => ({ items: [] }))` entry in the `refreshAll` Promise.all (~line 340), the `cache.committeeLog = ...` assignment, and `export const getCommitteeLog = () => cache.committeeLog;`.

In `store.js`: add `getCommitteeLog` to both the import and the re-export list, and the two upsert/delete wrappers.

- [ ] **Step 2: Verify nothing regressed**

Run: `npm test` → all pass.

- [ ] **Step 3: Copy to demo and commit**

```bash
cp public/assets/js/api.js demo/public/assets/js/api.js
cp public/assets/js/store.js demo/public/assets/js/store.js
git add public/assets/js/api.js public/assets/js/store.js demo/public/assets/js/api.js demo/public/assets/js/store.js
git commit -m "feat(committee-log): client cache and store wiring"
```

---

### Task 4: Committee view

**Files:**
- Create: `public/assets/js/views/committee.js` (+ demo copy)
- Modify: `public/assets/js/app.js` (ROUTES, ~line 21), `public/assets/js/ui.js` (`allNavItems`, ~line 165 — **hand-merge both trees**), `public/assets/js/i18n.js`
- Modify: `test/committee-log.test.js`

**Interfaces:**
- Consumes: `getCommitteeLog`, `upsertCommitteeItem`, `deleteCommitteeItem` (Task 3); `itemYear`, `plannedForYear`, `doneInPeriod` (Task 1).
- Produces: `renderCommittee()`, registered as route `committee`. Not in `TENANT_ROUTES`.

- [ ] **Step 1: Add i18n keys to both languages in both trees**

`nav.committee` (`יומן ועד`), `committee.status.done` (`בוצע`), `committee.status.todo` (`לביצוע`), `committee.add`, `committee.edit`, `committee.markDone`, `committee.unmarkDone`, `committee.field.title`, `committee.field.details`, `committee.field.reportNote`, `committee.field.reportNote.hint` (makes clear residents read this and never `details`), `committee.field.category`, `committee.field.targetDate`, `committee.field.doneOn`, `committee.publish`, `committee.published`, `committee.section.done`, `committee.section.planned`, `committee.empty`, `committee.deleted`, `committee.saved`, `committee.print`.

- [ ] **Step 2: Write the failing i18n guard**

Add to `test/committee-log.test.js`, copying the explicit-key-list guard from `test/expense-series.test.js:233`, listing every key above and asserting each appears exactly twice per tree.

- [ ] **Step 3: Run to verify it fails, then passes once the keys are in**

Run: `node --test test/committee-log.test.js`

- [ ] **Step 4: Implement `renderCommittee()`**

Model the file on `public/assets/js/views/tickets.js`. It needs: a year filter sourced from `availableYears()`; two sections (planned first, then done descending by `done_on`); an add/edit modal via `openModal`; a one-click `סמן כבוצע` that sets `status: 'done'` and `doneOn: todayISO()`; the reverse that sets `status: 'todo'`; a publish toggle rendered **on the row** showing published state at a glance; delete behind `confirmDialog`; and a print button reusing the `print-header` pattern from `reports.js`. Give the category input a `datalist` of previously-used values, as `distinctValues` does for הכנסות נוספות.

Register the route in `app.js` and the nav item in `ui.js` with `tenant: false`.

- [ ] **Step 5: Verify**

Run: `npm test` → all pass. Run: `node --check public/assets/js/views/committee.js`.

- [ ] **Step 6: Copy to demo (hand-merge `ui.js`) and commit**

```bash
git add -A
git commit -m "feat(committee-log): admin view, nav entry and i18n"
```

---

### Task 5: Reports screen block

**Files:**
- Modify: `public/assets/js/views/reports.js` (+ demo copy), `public/assets/js/i18n.js`

**Interfaces:**
- Consumes: `reportItems`, `publishedOnly` (Task 1); `getCommitteeLog` (Task 3).
- Produces: a `renderCommitteeBlock(scope)` helper used by `renderMonthlyReport`, `renderYearlyReport` and `renderRangeReport`.

- [ ] **Step 1: Implement the block**

Build it from `publishedOnly(getCommitteeLog())` passed through `reportItems` with the scope the surface is already rendering (`{ kind: 'month', year, month }`, `{ kind: 'year', year }`, `{ kind: 'range', from, to }`). Render `title`, `category`, the governing date, and `reportNote` when present — **never** `details`. Omit the whole block when both halves are empty. It must print with the rest of the report.

Add i18n keys `reports.committee.heading`, `reports.committee.done`, `reports.committee.planned`, and add them to the Task 4 guard list.

- [ ] **Step 2: Verify**

Run: `npm test` → all pass. Run: `node --check public/assets/js/views/reports.js`.

- [ ] **Step 3: Copy to demo and commit**

```bash
cp public/assets/js/views/reports.js demo/public/assets/js/views/reports.js
git add -A && git commit -m "feat(committee-log): published items in the reports screen"
```

---

### Task 6: Monthly email block

**Files:**
- Modify: `functions/lib/monthly-report.js` (+ demo copy)
- Create: `functions/lib/committee-log-rules.js` (+ demo copy) — a verbatim server copy of Task 1's module, as `fee-resolver.js` is already duplicated client/server
- Modify: `test/committee-log.test.js`

**Interfaces:**
- Consumes: Task 1's rules, Task 2's table.
- Produces: a `committee` array on `buildReportData`'s result, and a rendered block in `renderReportHtml`.

- [ ] **Step 1: Write the failing parity test**

```js
test('client and server copies of the committee rules are byte-identical', () => {
  // public/assets/js/committee-log.js vs functions/lib/committee-log-rules.js
});
```

Mirror the existing client/server parity guard in `test/fee-resolver.test.js`.

- [ ] **Step 2: Copy the module server-side and make the test pass**

- [ ] **Step 3: Query and render**

In `buildReportData`, select published rows for the month (`include_in_report = 1 AND status = 'done' AND done_on` inside the month) and attach them. In `renderReportHtml`, add a block styled like the existing `expenseRows` table, showing title, category, date and `reportNote`. **No planned section** — the scope table in the spec fixes this, and `reportItems({ kind: 'month' })` returns `planned: []` by construction.

Omit the block entirely when there are no items, so a quiet month does not mail an empty heading.

- [ ] **Step 4: Verify**

Run: `npm test` → all pass.

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat(committee-log): published work in the monthly email"
```

---

## Verification before hand-off

- [ ] `npm test` fully green.
- [ ] `npx wrangler d1 execute vaad-db --local --file=./schema.sql` twice, no error.
- [ ] Every file touched is identical between trees except `ui.js`, `styles.css` and `schema.sql`, which are hand-merged.
- [ ] A tenant session sees no `יומן ועד` nav item, and `GET /api/committee-log` as a tenant returns published rows with no `details`.
