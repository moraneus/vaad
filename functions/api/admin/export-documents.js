// GET /api/admin/export-documents?from=<n>&count=<n> — master admin only.
//
// Streams a slice of the building's stored documents as one ZIP. This is the
// only way the files can be backed up: they live in Backblaze B2 (or
// R2/Drive/D1, per document), and the B2 credentials are AES-GCM encrypted in
// `settings` with SESSION_SECRET — a Cloudflare secret that is not in
// wrangler.toml. So nothing outside the Worker can fetch them, and the
// database backup holds every *record* of a document but none of its bytes.
//
// Why a slice and not everything: this deployment is on Cloudflare's free
// plan, which allows 50 subrequests per request. Every document costs one
// outbound fetch to its storage backend, so an unbounded export would begin
// streaming and then die partway through, handing the user a ZIP that
// downloaded "successfully" and is missing most of the building. One chunk
// costs 1 B2 authorize (cached per isolate, so once — see
// functions/lib/b2.js) plus at most MAX_COUNT downloads, which leaves room
// to spare. The caller walks `from` forward until `hasMore` is false; the
// response advertises the next chunk in the `x-export-next-from` header and
// in MANIFEST.txt.
//
// A document whose upstream object has gone missing is skipped rather than
// written half-finished, and MANIFEST.txt says which ones and why.

import { error } from '../../lib/util.js';
import { requireMasterAdmin } from '../../lib/guard.js';
import { logAudit } from '../../lib/audit.js';
import { downloadDoc } from '../../lib/storage.js';
import { zipStream, dedupeName } from '../../lib/zip.js';

const MANIFEST = 'MANIFEST.txt';

// What one chunk costs. The free plan allows 50 subrequests per request, and
// whether D1/R2 binding calls count against that or only outbound fetch()
// does is not something we can confirm — so the budget is computed under the
// pessimistic reading, where a binding call costs the same as a fetch.
//
// Fixed, whatever the chunk holds:
//
//   5 D1    load session, touch its last_seen (loadSession fires an UPDATE
//           it does not await), count documents, list the chunk, write audit
//   1 D1    the B2 settings read in b2.js — once per chunk, not per document,
//           because b2Get reuses it inside SETTINGS_REUSE_MS
//   1 fetch the B2 authorize, cached per isolate
//   2       held back for one stale-token 401: re-authorize plus re-download.
//           Only once per chunk — the refreshed token serves the rest.
const FIXED_COST = 9;
const SUBREQUEST_BUDGET = 50;

// Per document, by backend. Not uniform, which is the whole reason this is
// computed rather than assumed:
//
//   b2    1  the download fetch; authorize and settings read are shared above
//   r2    1  one R2 binding get
//   d1    1  one D1 blob read — that read IS the download, it does not add
//            to a fetch
//   drive 3  getAccessToken is uncached (drive.js:97): a D1 read of
//            drive_config, a PBKDF2 decrypt and a token-refresh fetch, every
//            single time, and then the download fetch
//
// A document with no document_storage row defaults to 'drive' (storage.js),
// so an install with legacy documents and Drive connected really does pay
// triple. Chunks containing such rows are trimmed to fit rather than left to
// die mid-body — see the trim below.
const DOC_COST = { b2: 1, r2: 1, d1: 1, drive: 3 };
const UNKNOWN_DOC_COST = 3; // an unrecognised provider: assume the dearest

// So an all-B2 chunk of 40 — what production runs — costs 9 + 40 = 49, plus
// ONE more: _middleware.js fires pruneExpiredSessions (one D1 call) on 1% of
// every request, so the worst case is 50 of 50. ZERO headroom, not one or two:
// 6 D1 + 41 fetches = 47 actually issued, plus the 2 held back for the retry,
// plus that 1% prune. The test
// "a B2 chunk — the backend production uses" measures all three numbers
// against a stubbed network, so this comment cannot drift from the code.
// A chunk of legacy Drive documents fits 13. Raising MAX_COUNT spends that
// last subrequest, and going over does not fail cleanly: the response dies
// mid-body and the user gets a ZIP that downloaded "successfully" and is
// missing most of the building.
//
// CPU is a separate budget: one PBKDF2 key derivation (~25 ms) per chunk for
// B2, but one *per document* for Drive, since getAccessToken decrypts the
// refresh token every call. That is the other reason Drive chunks are small.
//
// Two known gaps, deliberately not closed here:
//   - OFFSET pagination is not stable against a concurrent upload with an
//     earlier uploaded_at, which could slip a document between chunks. The
//     only person who can upload mid-backup is the master admin running it.
//     The honest fix is keyset pagination, which turns `from` into a cursor
//     and changes the walk contract.
//   - A B2 key revoked mid-export sends every document down the retry path
//     and blows the budget. It fails loudly rather than silently.
const DEFAULT_COUNT = 40;
const MAX_COUNT = 40;

const clamp = (raw, fallback, lo, hi) => {
  // An absent parameter must fall back, not clamp: searchParams.get returns
  // null for a missing key and Number(null) is 0, not NaN.
  if (raw == null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};

export const onRequestGet = async ({ request, env }) => {
  const db = env.DB;
  // Master admin only. An apartment-admin or an owner-admin must not be able
  // to pull every document in the building in a single request — requireAdmin
  // would let both through, which is why this test is spelled out, the same
  // way reveal-password.js and bulk-reset-passwords.js do it.
  const guard = await requireMasterAdmin(env, request); if (guard.error) return guard.error;
  const sess = guard.sess;

  const url = new URL(request.url);
  // Never trust the query string with the subrequest budget.
  const count = clamp(url.searchParams.get('count'), DEFAULT_COUNT, 1, MAX_COUNT);
  const from = clamp(url.searchParams.get('from'), 0, 0, Number.MAX_SAFE_INTEGER);

  const totalRow = await db.prepare('SELECT COUNT(*) AS n FROM documents').first();
  const total = Number(totalRow?.n || 0);

  // Ordered by uploaded_at then id so the pages are stable across requests —
  // without a deterministic order a later chunk could repeat or skip a row.
  //
  // The join onto document_storage is what keeps this to one query: it
  // selects exactly the columns resolveDocStorage would, so downloadDoc can
  // be handed the row instead of fetching it again per document.
  const rows = (await db.prepare(
    `SELECT d.id AS id,
            COALESCE(m.display_name, d.name) AS name,
            d.size AS size,
            d.name AS fileName,
            d.mime_type AS mimeType,
            d.drive_file_id AS driveFileId,
            COALESCE(ds.provider, 'drive') AS storage,
            ds.r2_key AS r2Key
       FROM documents d
       LEFT JOIN document_meta m ON m.document_id = d.id
       LEFT JOIN document_storage ds ON ds.document_id = d.id
      ORDER BY d.uploaded_at, d.id
      LIMIT ? OFFSET ?`
  ).bind(count, from).all()).results || [];

  // Trim the chunk to what the backends in it can actually afford. Up to
  // `count` rows were fetched; a chunk of B2 documents keeps all of them, one
  // carrying legacy Drive rows is cut. At least one document always goes
  // through, however dear — otherwise the walk would stall forever.
  let spend = FIXED_COST;
  const served = [];
  for (const r of rows) {
    const cost = DOC_COST[r.storage] ?? UNKNOWN_DOC_COST;
    // `served.length &&` keeps the first document unconditional, so the walk
    // can never stall at zero and leave the backup impossible to finish.
    // Defensive only, and no test covers it: FIXED_COST (9) plus the dearest
    // per-document cost (3) is 12, so today one document always fits. It
    // earns its place the moment a costlier backend is added.
    if (served.length && spend + cost > SUBREQUEST_BUDGET) break;
    spend += cost;
    served.push(r);
  }

  const hasMore = from + served.length < total;
  const nextFrom = hasMore ? from + served.length : null;
  // How many a chunk holds: `count`, unless the trim above cut this one, in
  // which case the trimmed size is the real per-chunk capacity. Used only for
  // the "part i of n" label, so it must not go nonsensical on an unaligned or
  // out-of-range `from` — hence the clamp.
  const chunkSize = served.length < rows.length ? served.length : count;
  const totalChunks = Math.max(1, Math.ceil(total / Math.max(1, chunkSize)));
  const chunkIndex = Math.min(totalChunks, Math.floor(from / Math.max(1, chunkSize)) + 1);

  // The count is exact only while every chunk holds `count` documents. A trim
  // here, or a start offset off the `count` grid (an earlier chunk was
  // trimmed), means chunk size varied and "part i of n" is an estimate.
  const approxParts = served.length < rows.length || from % count !== 0;

  const pad = (n) => String(n).padStart(3, '0');
  // The range doubles as the folder every entry sits in, so two archives of
  // one backup can be extracted into the same directory without colliding.
  const range = served.length ? `${pad(from + 1)}-${pad(from + served.length)}` : 'empty';

  const generatedAt = new Date();
  const stamp = generatedAt.toISOString().slice(0, 10);
  const filename = `vaad-documents-${stamp}-${range}-of-${pad(total)}.zip`;

  // Names are resolved up front, with the same dedupe the writer applies, so
  // MANIFEST.txt lists the paths the archive actually contains. MANIFEST.txt
  // itself claims its name first, so a document called MANIFEST.txt becomes
  // "MANIFEST (2).txt" instead of overwriting the inventory.
  //
  // Dedup is per chunk, which on its own would let two documents sharing a
  // display name in *different* chunks each keep the bare name — extract both
  // archives into one directory and one silently overwrites the other, during
  // a restore, when nobody is looking. Every entry therefore sits in a folder
  // named for this chunk's range, MANIFEST.txt included. Collisions across
  // archives become impossible, and after extraction it is self-evident which
  // chunk each file came from.
  const folder = range;
  const used = new Set([MANIFEST]);
  const planned = served.map(r => ({
    id: r.id,
    name: r.name,
    size: r.size,
    entryName: dedupeName(used, r.name),
    // Exactly the shape resolveDocStorage returns. Note `name` here is the
    // stored filename, not the admin's display name — that is what the
    // storage backends key on.
    meta: {
      id: r.id,
      name: r.fileName,
      mimeType: r.mimeType,
      driveFileId: r.driveFileId,
      storage: r.storage,
      r2Key: r.r2Key,
    },
  }));

  const exported = [];
  const skipped = [];

  // The manifest has to describe a run that has not happened yet, so the
  // archive is built in one pass over the planned list, recording what
  // succeeded, and the manifest is appended last.
  async function* entries() {
    for (const doc of planned) {
      let res;
      try {
        // doc.meta came from the list query above, so this costs no D1 call.
        res = await downloadDoc(db, env, doc.id, doc.meta);
      } catch (e) {
        skipped.push({ ...doc, reason: e?.message || 'unavailable' });
        continue;
      }
      // zipStream reports a body that fails mid-read through onSkip below;
      // either way the entry is left out, never truncated.
      const expected = Number(res.contentLength);
      yield { name: doc.entryName, folder, stream: res.body, doc, expectedBytes: Number.isFinite(expected) && expected > 0 ? expected : null };
      if (!skipped.some(s => s.id === doc.id)) exported.push(doc);
    }
    yield { name: MANIFEST, folder, stream: manifestBytes() };
  }

  const onSkip = (entry, err) => {
    if (entry.doc) skipped.push({ ...entry.doc, reason: err?.message || 'read failed' });
  };

  // The manifest's first job is to make an incomplete set obvious. Someone
  // holding one of several archives must be able to tell, from the archive
  // alone, that it is not the whole backup and what is missing.
  function manifestBytes() {
    const lines = [
      'גיבוי מסמכי ועד הבית',
      `נוצר: ${generatedAt.toISOString()}`,
      '',
      `חלק ${chunkIndex} מתוך ${totalChunks}${approxParts ? ' (מספר החלקים משוער; טווח המסמכים בשם הקובץ מדויק)' : ''}`,
      `מסמכים בקובץ זה: ${served.length ? `${from + 1}-${from + served.length}` : 'אין'} מתוך ${total}`,
      `תיקייה בארכיון: ${folder}/`,
      `סך הכל מסמכים במערכת: ${total}`,
      `יוצאו בהצלחה בחלק זה: ${exported.length}`,
      `דולגו בחלק זה: ${skipped.length}`,
    ];
    if (hasMore) {
      lines.push(
        '',
        '*** גיבוי חלקי — זהו חלק אחד מתוך כמה ***',
        `הגיבוי המלא דורש ${totalChunks} קבצי ZIP. להורדת ההמשך:`,
        `  /api/admin/export-documents?from=${nextFrom}&count=${count}`,
      );
    } else if (totalChunks > 1) {
      lines.push('', `זהו החלק האחרון. הגיבוי המלא מורכב מ-${totalChunks} קבצי ZIP.`);
    }
    lines.push('', '--- קבצים בארכיון ---');
    for (const d of exported) lines.push(`${folder}/${d.entryName}\t${d.id}\t${d.size ?? ''}`);
    if (skipped.length) {
      lines.push('', '--- דולגו (הקובץ לא נקרא מהאחסון) ---');
      for (const d of skipped) lines.push(`${folder}/${d.entryName}\t${d.id}\t${d.reason}`);
    }
    lines.push('');
    return new TextEncoder().encode(lines.join('\n'));
  }

  await logAudit(db, request, {
    event: 'documents_exported',
    role: 'admin',
    userLabel: sess.userLabel || 'מנהל',
    success: true,
    meta: { from, count, documents: served.length, fetched: rows.length, total },
  });

  return new Response(zipStream(entries(), onSkip), {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      // Lets a script walk the chunks without parsing the manifest.
      'x-export-total': String(total),
      'x-export-chunk': `${chunkIndex}/${totalChunks}`,
      ...(hasMore ? { 'x-export-next-from': String(nextFrom) } : {}),
    },
  });
};
