# Operations: Updates, Custom Domain, Local Dev, Backup

[← back to README](../README.md) · [עברית](./he/operations.md)

## Updating an existing deployment

When you pull a new version of this repo:

```bash
# 1. Reapply the schema — all migrations are idempotent (CREATE IF NOT EXISTS).
npx wrangler d1 execute <your-d1-name> --remote --file=./schema.sql

# 2. Redeploy the static + functions bundle.
npx wrangler pages deploy ./public --project-name=<cf-pages-project> --commit-dirty=true

# 3. (Optional) Redeploy the cron Worker if the worker code or schedule changed.
cd <path-to-cron-worker>
npx wrangler deploy
```

The schema file uses `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS` and `INSERT OR IGNORE` so re-running it on a populated database is safe.

`--commit-dirty=true` skips Wrangler's "uncommitted changes" warning — useful since `wrangler.toml` is gitignored locally.

**The cron Worker (step 3) handles two monthly jobs:**
- `auto-extend-monthly` — pushes `endDate` forward for opt-in monthly expenses on the 1st of each month
- `monthly-report` — generates and emails the monthly PDF report

You only need to redeploy step 3 when the worker file (`worker/cron-monthly-report.js`) or its schedule changes. Manual triggers are available for testing:

```bash
# Run both endpoints (same as the schedule fires)
curl -X POST -H "x-cron-secret: <YOUR_CRON_SECRET>" \
  https://<cf-cron-worker>.<cf-account-subdomain>.workers.dev/run

# Run only the auto-extend endpoint
curl -X POST -H "x-cron-secret: <YOUR_CRON_SECRET>" \
  https://<cf-cron-worker>.<cf-account-subdomain>.workers.dev/run-extend
```

### Upgrading from a version without the `owners` table

Older versions of `schema.sql` backfilled owners on every run. That migration was removed because it re-created any owner you had deleted (and could restore a legacy password hash). If you are upgrading a database that predates the `owners` table, run this **once, by hand**, after applying the schema.

**Do not run it against a database that already has owners** — it would recreate any owner you have since deleted, which is the same flaw that got it removed from `schema.sql` in the first place.

```sql
INSERT INTO owners (id, name, phone, email, password_hash, password_salt, iterations, password_set_at)
SELECT 'own-' || a.id,
       COALESCE(NULLIF(occ.owner_name, ''), NULLIF(a.owner, ''), 'בעלים דירה ' || a.number),
       COALESCE(NULLIF(occ.owner_phone, ''), NULLIF(a.phone, '')),
       NULLIF(occ.owner_email, ''),
       aoa.password_hash, aoa.password_salt, aoa.iterations, aoa.password_set_at
  FROM apartments a
  LEFT JOIN apartment_occupancy   occ ON occ.apartment_id = a.id
  LEFT JOIN apartment_owner_auth  aoa ON aoa.apartment_id = a.id
 WHERE NOT EXISTS (SELECT 1 FROM apartment_owner_link l WHERE l.apartment_id = a.id)
   AND NOT EXISTS (SELECT 1 FROM owners o WHERE o.id = 'own-' || a.id);

INSERT INTO apartment_owner_link (apartment_id, owner_id)
SELECT a.id, 'own-' || a.id
  FROM apartments a
 WHERE NOT EXISTS (SELECT 1 FROM apartment_owner_link l WHERE l.apartment_id = a.id)
   AND EXISTS (SELECT 1 FROM owners o WHERE o.id = 'own-' || a.id);
```

Save it to a file and run `npx wrangler d1 execute <your-d1-name> --remote --file=./owners-backfill.sql`. Do not add it back to `schema.sql`.

### Upgrading from a version without `committee_log.expense_id`

A committee-log entry (יומן ועד) can now be linked to the expense the work generated; the entry then shows that expense's payment date and documents instead of the admin re-entering them. The link is one new column, `committee_log.expense_id`.

`schema.sql` creates `committee_log` **with** the column, so a **fresh install needs nothing** — this section is harmless to skip there. But `schema.sql` is re-applied on every deploy and deliberately contains no `ALTER TABLE` (an `ALTER` there would fail on the second deploy and break idempotency), so a database created before this change does not get the column from a redeploy. Add it **once, by hand**:

```sql
ALTER TABLE committee_log ADD COLUMN expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL;
```

Run it with `npx wrangler d1 execute <your-d1-name> --remote --command="ALTER TABLE committee_log ADD COLUMN expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL;"`. Do not add it to `schema.sql`.

Running it twice is an error (`duplicate column name: expense_id`) and changes nothing — safe to shrug off. Skipping it entirely is also safe: `functions/api/committee-log.js` runs each statement optimistically with the column and retries without it, so an un-migrated database keeps serving the committee log instead of returning a 500, and the admin UI simply hides the expense picker until the column exists. Nothing is lost except the ability to link.

## Custom domain

In the Cloudflare dashboard:

1. Pages → project `<cf-pages-project>` → **Custom domains** → **Set up a custom domain**.
2. Add your domain — Cloudflare provisions TLS automatically.
3. Update DNS at your registrar (CNAME → `<cf-pages-project>.pages.dev`).
4. **Important:** add **both** of these to the Authorized redirect URIs in Google Cloud Console (Credentials → your OAuth client). Without them, Drive connection and identity verification from the custom domain will fail:
   - `https://yourdomain.com/api/drive/auth-callback`
   - `https://yourdomain.com/api/auth/identity-callback`

## Local development

For local OAuth to work, set the Google credentials in a `.dev.vars` file (Wrangler reads it automatically; **do not commit** it):

```bash
# .dev.vars
SESSION_SECRET=any-random-string-for-local
INITIAL_ADMIN_PASSWORD=any-temporary-password-for-first-login
GOOGLE_CLIENT_ID=...your-client-id...
GOOGLE_CLIENT_SECRET=...your-client-secret...
```

```bash
# Initialize the local D1 (one-time)
npm run db:init:local

# Start the dev server
npm run dev
# → http://127.0.0.1:8787
```

`wrangler pages dev` uses Miniflare — a local Cloudflare emulator with simulated D1 (state under `.wrangler/state/`). Make sure both `http://localhost:8787/api/drive/auth-callback` and `http://localhost:8787/api/auth/identity-callback` are in your Google OAuth redirect URIs.

## Backup & restore

### Database backup

```bash
mkdir -p backups
npx wrangler d1 export <your-d1-name> --remote --output=./backups/$(date +%Y%m%d).sql
```

### Documents

The documents *are* in your Google Drive — that's the backup. They survive even if you wipe the D1 database. To re-link them after a D1 wipe you'd need to re-upload through the app (the `documents` table tracks Drive file IDs).

### Restore D1

```bash
npx wrangler d1 execute <your-d1-name> --remote --file=./backups/snapshot.sql
```
