// Who may read documents. Run with: npm test
//
// Until 2026-12-23 both document endpoints were gated on `requireRead`, which
// is just `requireSession` — ANY logged-in session. `GET /api/documents` had no
// WHERE clause and `GET /api/documents/:id` had no scope check, so any resident
// could enumerate and download every invoice, quote and contract in the
// building, bank details included. The user's decision: documents are
// admin-only and residents see nothing.
//
// These tests are the regression pin on that decision. A fake D1 answers the
// sessions lookup with a forged row of the requested role, so the real guard
// runs against real handler code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as docsIndex from '../functions/api/documents/index.js';
import * as docsById from '../functions/api/documents/[id].js';
import { signToken } from '../functions/lib/crypto.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const SECRET = 'test-secret';
const SID = 's-test';

// The document a committee-log entry would inherit: linked to an expense
// payment, holding supplier pricing and bank details. A resident has no
// relationship to it whatsoever.
const INVOICE = {
  id: 'doc-invoice', name: 'supplier-invoice.pdf', displayName: 'חשבונית ספק',
  mimeType: 'application/pdf', size: 40, driveFileId: 'gd-1', storage: 'd1', r2Key: null,
};
const BYTES = '%PDF-1.4 supplier invoice, bank details';

// role/userKind/ownerId describe the four session shapes the app issues.
const SESSIONS = {
  tenant: { role: 'tenant', apartmentId: 'apt-1', ownerId: null, userKind: 'tenant' },
  owner: { role: 'tenant', apartmentId: null, ownerId: 'own-1', userKind: 'owner' },
  masterAdmin: { role: 'admin', apartmentId: null, ownerId: null, userKind: 'admin' },
  apartmentAdmin: { role: 'admin', apartmentId: 'apt-1', ownerId: null, userKind: 'tenant' },
  ownerAdmin: { role: 'admin', apartmentId: null, ownerId: 'own-1', userKind: 'owner' },
};

function fakeDB(roleKey) {
  const shape = SESSIONS[roleKey];
  const session = {
    id: SID, userLabel: 'tester',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    ...shape,
  };
  const statements = [];
  return {
    statements,
    prepare(sql) {
      statements.push(sql);
      return {
        bind() { return this; },
        async run() { return { success: true }; },
        async first() {
          if (/FROM sessions s/i.test(sql)) return session;
          if (/FROM documents d/i.test(sql)) return INVOICE;
          if (/document_d1_blobs/i.test(sql)) {
            return { bytes: new TextEncoder().encode(BYTES).buffer };
          }
          if (/FROM documents\b/i.test(sql)) return { id: INVOICE.id };
          return null;
        },
        async all() {
          if (/FROM documents d/i.test(sql)) return { results: [INVOICE] };
          return { results: [] };
        },
      };
    },
  };
}

async function cookieFor() {
  const token = await signToken(
    JSON.stringify({ sid: SID, exp: new Date(Date.now() + 3600_000).toISOString() }),
    SECRET,
  );
  return 'vaad_session=' + token;
}

async function listDocuments(roleKey) {
  const db = fakeDB(roleKey);
  const res = await docsIndex.onRequestGet({
    request: new Request('https://x.test/api/documents', { headers: { cookie: await cookieFor() } }),
    env: { DB: db, SESSION_SECRET: SECRET },
  });
  return { db, res };
}

async function downloadDocument(roleKey, method = 'GET') {
  const db = fakeDB(roleKey);
  const handler = { GET: 'onRequestGet', PATCH: 'onRequestPatch', DELETE: 'onRequestDelete' }[method];
  const res = await docsById[handler]({
    request: new Request('https://x.test/api/documents/doc-invoice', {
      method,
      headers: { cookie: await cookieFor(), 'content-type': 'application/json' },
      body: method === 'PATCH' ? JSON.stringify({ displayName: 'renamed' }) : undefined,
    }),
    env: { DB: db, SESSION_SECRET: SECRET },
    params: { id: 'doc-invoice' },
  });
  return { db, res };
}

// --- The hole itself ----------------------------------------------------

test('a resident cannot enumerate the building documents', async () => {
  const { res } = await listDocuments('tenant');
  assert.equal(res.status, 403,
    'GET /api/documents must refuse a resident: it returns every document in the building with its id and its expense_payment links');
  const body = await res.json();
  assert.equal(body.documents, undefined, 'no document list in the refusal');
});

test('an owner cannot enumerate the building documents either', async () => {
  const { res } = await listDocuments('owner');
  assert.equal(res.status, 403);
});

test('a resident cannot download a document, even knowing its id', async () => {
  const { res } = await downloadDocument('tenant');
  assert.equal(res.status, 403,
    'GET /api/documents/:id must refuse a resident: this served supplier invoices and bank details to anyone logged in');
  // The decisive assertion: no file bytes, whatever the status code says.
  const text = await res.text();
  assert.doesNotMatch(text, /%PDF/, 'file bytes reached a resident');
  assert.doesNotMatch(text, /bank details/, 'file bytes reached a resident');
});

test('an owner cannot download a document either', async () => {
  const { res } = await downloadDocument('owner');
  assert.equal(res.status, 403);
  assert.doesNotMatch(await res.text(), /%PDF/);
});

test('a resident is refused before the storage backend is ever touched', async () => {
  // Not just "no bytes in the response" — the handler must not reach storage at
  // all, or a refused request would still cost a read and could still log a hit.
  const { db, res } = await downloadDocument('tenant');
  assert.equal(res.status, 403);
  assert.ok(!db.statements.some(s => /document_d1_blobs|document_storage/i.test(s)),
    'the refusal must come before any storage lookup');
});

// --- What must keep working ---------------------------------------------

test('the master admin still lists and still downloads', async () => {
  const list = await listDocuments('masterAdmin');
  assert.equal(list.res.status, 200);
  const body = await list.res.json();
  assert.equal(body.documents.length, 1);
  assert.equal(body.documents[0].id, 'doc-invoice');

  const dl = await downloadDocument('masterAdmin');
  assert.equal(dl.res.status, 200);
  assert.match(dl.res.headers.get('content-disposition') || '', /supplier-invoice\.pdf/);
  assert.equal(new TextDecoder().decode(await dl.res.arrayBuffer()), BYTES);
});

test('apartment-admins and owner-admins keep access — only non-admins lose it', async () => {
  // Round 2 locked owners out of their own receipts. The fix is scoped to
  // documents and must not take access from anyone the app calls an admin.
  for (const roleKey of ['apartmentAdmin', 'ownerAdmin']) {
    assert.equal((await listDocuments(roleKey)).res.status, 200, roleKey);
    assert.equal((await downloadDocument(roleKey)).res.status, 200, roleKey);
  }
});

test('rename and delete stay admin-only', async () => {
  for (const method of ['PATCH', 'DELETE']) {
    for (const roleKey of ['tenant', 'owner']) {
      const { res } = await downloadDocument(roleKey, method);
      assert.equal(res.status, 403, `${method} ${roleKey}`);
    }
    assert.notEqual((await downloadDocument('masterAdmin', method)).res.status, 403, method);
  }
});

// --- Structural guards --------------------------------------------------

test('no handler under functions/api/documents/ is gated on requireRead', () => {
  for (const tree of ['../functions/api/documents', '../demo/functions/api/documents']) {
    const dir = join(__dir, tree);
    for (const file of readdirSync(dir).filter(f => f.endsWith('.js'))) {
      // Strip line comments: the handlers carry a comment explaining why
      // requireRead is wrong here, and the guard must read code, not prose.
      const src = readFileSync(join(dir, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
      assert.doesNotMatch(src, /\brequireRead\b/,
        `${tree}/${file}: requireRead is just requireSession — ANY logged-in resident. Documents are admin-only; use requireAdmin.`);
    }
  }
});

test('the two document trees stay identical', () => {
  for (const rel of ['index.js', '[id].js']) {
    assert.equal(
      readFileSync(join(__dir, '../demo/functions/api/documents', rel), 'utf8'),
      readFileSync(join(__dir, '../functions/api/documents', rel), 'utf8'),
      `demo copy of documents/${rel} has drifted`,
    );
  }
});

test('receipts stay scoped rather than blocked — residents keep their own', () => {
  // Receipts are generated HTML from functions/api/receipts.js and never flow
  // through /api/documents, so the document lock-down does not touch them. This
  // guard fails if someone "tidies up" by making receipts admin-only too.
  for (const rel of ['../functions/api/receipts.js', '../demo/functions/api/receipts.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    assert.match(src, /\brequireRead\b/,
      `${rel}: receipts must stay readable by the resident they belong to, scoped by apartment — not made admin-only.`);
    assert.match(src, /sessionCanActForApartment|apartmentScope/,
      `${rel}: receipts must stay scoped to the session's own apartment.`);
    assert.doesNotMatch(src, /requireAdmin/,
      `${rel}: receipts became admin-only. Round 2 fixed owners being locked out of their own receipts; do not regress it.`);
  }
});

test('nothing else serves document bytes to a non-admin', () => {
  // The bulk ZIP export is the other path to document bytes.
  for (const rel of ['../functions/api/admin/export-documents.js', '../demo/functions/api/admin/export-documents.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    assert.match(src, /requireMasterAdmin/,
      `${rel}: the bulk document export must stay master-admin only.`);
  }
});

// --- The client must degrade quietly ------------------------------------

test('a 403 on /api/documents does not break a resident session load', () => {
  // api.js imports i18n.js, which calls applyDocAttrs() at module scope and so
  // normally cannot load under node. A two-property `document` stub is enough
  // to get past it in a child process, which buys something a grep for
  // ".catch(" cannot: the REAL refreshAll running against a fetch that 403s
  // only the documents endpoint — exactly what a resident now gets.
  const modUrl = new URL('../public/assets/js/api.js', import.meta.url).href;
  const script = `
    globalThis.document = { documentElement: {}, title: '' };
    const seen = [];
    globalThis.fetch = async (path) => {
      seen.push(path);
      if (path === '/api/documents') {
        return new Response(JSON.stringify({ error: 'פעולה זו דורשת הרשאת מנהל' }),
          { status: 403, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/auth/me') {
        return new Response(JSON.stringify({ loggedIn: true, role: 'tenant', apartmentId: 'apt-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      // Every other collection answers empty-but-valid.
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const m = await import(${JSON.stringify(modUrl)});
    await m.refreshSession();
    let threw = null;
    try { await m.refreshAll(); } catch (e) { threw = String(e && e.message || e); }
    console.log(JSON.stringify({
      threw,
      documents: m.getDocuments(),
      askedForDocuments: seen.includes('/api/documents'),
      sessionLoaded: m.getSession().loggedIn === true,
      // Proof the refresh really ran the rest rather than bailing at the 403.
      otherCollections: seen.length,
    }));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.threw, null, 'refreshAll threw: a resident would get a broken or half-rendered app');
  assert.deepEqual(out.documents, [], 'the documents cache falls back to empty');
  assert.ok(out.askedForDocuments, 'the stub really exercised the 403 path');
  assert.ok(out.sessionLoaded, 'the session still loaded');
  assert.ok(out.otherCollections > 15, `the rest of the refresh still ran (saw ${out.otherCollections} calls)`);
});

test('the documents screen is unreachable for a non-admin, not merely unlinked', () => {
  // Point 3 of the lock-down: no nav entry that 403s, and no route a pasted
  // #documents hash can open. Both trees; ui.js is a hand-merge file, so the
  // nav entry is asserted per tree rather than by byte-identity.
  for (const rel of ['../public/assets/js/ui.js', '../demo/public/assets/js/ui.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    assert.match(src, /\{\s*id:\s*'documents',[^}]*tenant:\s*false/,
      `${rel}: the documents nav entry must stay admin-only (tenant: false).`);
  }
  for (const rel of ['../public/assets/js/app.js', '../demo/public/assets/js/app.js']) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    const m = /const TENANT_ROUTES = new Set\(\[([^\]]*)\]\)/.exec(src);
    assert.ok(m, `${rel}: TENANT_ROUTES not found; update this guard, do not delete it`);
    assert.doesNotMatch(m[1], /'documents'/,
      `${rel}: 'documents' is back in TENANT_ROUTES. The endpoints are admin-only now, so the screen would render empty and every download would 403.`);
  }
});

test('every document link a non-admin could reach is built from the documents cache', () => {
  // The cache is empty for a non-admin (the 403 above falls back to []), so
  // these surfaces render no links at all rather than links that 403. That only
  // holds while each list is derived from getDocuments(); a view that built a
  // URL straight from an id it got elsewhere — ticket.documents, for instance —
  // would show a resident a broken image or a dead download.
  for (const rel of [
    '../public/assets/js/views/tickets.js', '../demo/public/assets/js/views/tickets.js',
    '../public/assets/js/views/expenses.js', '../demo/public/assets/js/views/expenses.js',
    '../public/assets/js/views/committee.js', '../demo/public/assets/js/views/committee.js',
  ]) {
    const src = readFileSync(join(__dir, rel), 'utf8');
    if (!/documentURL/.test(src)) continue;
    assert.match(src, /getDocuments\(\)/,
      `${rel}: builds a document URL without consulting the documents cache, so a non-admin would get a dead link instead of nothing.`);
  }
});
