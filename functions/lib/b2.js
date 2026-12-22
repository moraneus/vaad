// Backblaze B2 backend for document storage.
//
// Uses B2's native API (rather than the S3-compatible endpoint) because:
//   - Auth is simple HTTP Basic at the start — no SigV4 implementation
//     required in the Worker runtime.
//   - The /b2_get_upload_url + per-upload token model fits Workers cleanly.
//
// Storage shape:
//   - The application key + key ID are stored encrypted in `settings`
//     (b2_key_id_enc / b2_application_key_enc). Decrypted on each request
//     using the SESSION_SECRET-derived AES-GCM key — same pattern as Drive
//     and Resend.
//   - bucket_name + endpoint are plain (no secret value).
//   - Per-document metadata: r2_key holds "fileId|fileName" so we can
//     delete (B2 delete requires both pieces). No new column needed.

import { decryptString } from './crypto.js';

const ensureSecret = (env) => env.SESSION_SECRET || 'dev-only-secret-change-me-in-production-please-1234567890';

// Decrypting the credentials means deriving an AES key from SESSION_SECRET
// via PBKDF2 at 100,000 iterations — about 12 ms, twice per call. One
// document download is fine; the bulk export calls this once per document,
// where uncached it is roughly a second of CPU per 40-document chunk, enough
// to exhaust the request's CPU budget and truncate the response mid-body.
//
// So the derived plaintext is cached per isolate, keyed on the ciphertext it
// came from (and on the secret that decrypts it). The D1 read still happens
// on every call, so an admin who changes the B2 key in Settings — or a
// rotated SESSION_SECRET — yields a different key and a fresh decrypt on the
// very next request. There is no staleness window.
const configCache = new Map();

// The settings row itself. Re-read on every call by default, so the Settings
// page and every ordinary request see a credential change immediately. Only
// the bulk download path opts into reuse (see SETTINGS_REUSE_MS), because
// there the same six rows would otherwise be read once per document and a D1
// query may count against the request's 50-subrequest budget.
//
// Keyed on the D1 binding rather than held in one global slot: a row read
// through one database must never be served for another. In a Pages Function
// the binding is per-request, so in practice this reuses the read within a
// single export and nowhere else.
const settingsCache = new WeakMap();

async function readSettings(env, maxAgeMs) {
  if (maxAgeMs > 0) {
    const hit = settingsCache.get(env.DB);
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.m;
  }
  const rows = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('b2_key_id_enc', 'b2_key_id_iv', 'b2_application_key_enc', 'b2_application_key_iv', 'b2_bucket_name', 'b2_endpoint')"
  ).all();
  const m = {};
  for (const r of (rows.results || [])) m[r.key] = r.value || '';
  settingsCache.set(env.DB, { at: Date.now(), m });
  return m;
}

// Load + decrypt the B2 credentials. Returns null when nothing is stored
// or when the ciphertext can't be decrypted (e.g., SESSION_SECRET rotated).
// `maxAgeMs` permits reusing a settings row read that recently; the default
// of 0 always goes to D1.
async function loadConfig(env, { maxAgeMs = 0 } = {}) {
  if (!env?.DB) return null;
  const m = await readSettings(env, maxAgeMs);
  if (!m.b2_key_id_enc || !m.b2_application_key_enc || !m.b2_bucket_name) return null;

  // bucketName and endpoint are plaintext in `settings`, so they always come
  // from the row just read — only the key derivation is reused.
  const bucket = { bucketName: m.b2_bucket_name, endpoint: m.b2_endpoint || '' };
  const secret = ensureSecret(env);
  const cacheKey = `${secret}\u0000${m.b2_key_id_enc}\u0000${m.b2_key_id_iv}\u0000${m.b2_application_key_enc}\u0000${m.b2_application_key_iv}`;
  const hit = configCache.get(cacheKey);
  if (hit) return { ...hit, ...bucket };

  try {
    const keyId = await decryptString(m.b2_key_id_enc, m.b2_key_id_iv, secret);
    const applicationKey = await decryptString(m.b2_application_key_enc, m.b2_application_key_iv, secret);
    if (configCache.size >= 8) configCache.clear();
    configCache.set(cacheKey, { keyId, applicationKey });
    return { keyId, applicationKey, ...bucket };
  } catch {
    return null;
  }
}

// True when an admin has stashed B2 credentials in settings.
export async function b2Available(env) {
  return !!(await loadConfig(env));
}

// Surface a small status object for the Settings UI — doesn't leak the key,
// just whether one is present + the bucket/endpoint the admin can verify.
export async function b2Status(env) {
  const cfg = await loadConfig(env);
  if (!cfg) return { configured: false, bucketName: '', endpoint: '' };
  return { configured: true, bucketName: cfg.bucketName, endpoint: cfg.endpoint };
}

// Authorize against B2. The token is good for ~24h, and it IS cached, per
// isolate, because the subrequest cost is not negligible: the deployment is on
// Cloudflare's free plan, which allows 50 subrequests per request, and the
// bulk document export walks every document in one request. Uncached, each
// document costs two subrequests (authorize + download) instead of one, which
// halves how many files fit in an export chunk. See
// functions/api/admin/export-documents.js.
//
// Cache invalidation is handled by keying on the credentials themselves: an
// admin who changes the B2 key in Settings gets a different cache key, so a
// token minted for the old key is never served for the new one. The entry is
// renewed at half the token's life, and `{ fresh: true }` forces a round trip
// for callers that need one (credential verification, or retrying a request
// B2 rejected with 401).
const authCache = new Map();
const AUTH_TTL_MS = 12 * 60 * 60 * 1000; // half of B2's ~24h token lifetime

async function authorize(cfg, { fresh = false } = {}) {
  const cacheKey = `${cfg.keyId}\u0000${cfg.applicationKey}`;
  if (!fresh) {
    const hit = authCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.auth;
  }
  const auth = await authorizeUncached(cfg);
  // Bounded: credentials rotate rarely, and a stale key's entry is dead
  // weight. Drop everything rather than implement an eviction policy.
  if (authCache.size >= 8) authCache.clear();
  authCache.set(cacheKey, { auth, expiresAt: Date.now() + AUTH_TTL_MS });
  return auth;
}

async function authorizeUncached(cfg) {
  const credentials = btoa(`${cfg.keyId}:${cfg.applicationKey}`);
  const res = await fetch('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', {
    method: 'GET',
    headers: { Authorization: `Basic ${credentials}` },
  });
  if (!res.ok) throw new Error(`B2 auth failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  // v3 response nests urls + (for bucket-restricted keys) the bucket
  // identity under apiInfo.storageApi. Surface those so callers can skip
  // b2_list_buckets when the key is already scoped to a bucket — that
  // path is the common one (Backblaze's UI restricts to a bucket by
  // default when you create an Application Key).
  const api = data.apiInfo?.storageApi || data;
  return {
    accountId: data.accountId,
    authorizationToken: data.authorizationToken,
    apiUrl: api.apiUrl,
    downloadUrl: api.downloadUrl,
    s3ApiUrl: api.s3ApiUrl,
    bucketId: api.bucketId || null,
    bucketName: api.bucketName || null,
  };
}

async function resolveBucketId(auth, bucketName) {
  // Fast path: the key is restricted to a specific bucket. The auth
  // response already carries the bucketId — list_buckets would also
  // return only that bucket, but skipping the round trip avoids the
  // "not found" gotcha when the user types a different name than the
  // key is bound to (we surface a clear error instead of a generic 404).
  if (auth.bucketId) {
    if (auth.bucketName && bucketName && auth.bucketName !== bucketName) {
      throw new Error(`המפתח מוגבל ל-bucket "${auth.bucketName}" — שמת "${bucketName}"`);
    }
    return auth.bucketId;
  }
  // Account-wide key: list buckets (no name filter) so we can both find
  // the requested one AND surface a helpful error listing the buckets the
  // key DOES see when there's no match. Filtering by name on the request
  // would hide that diagnostic.
  const res = await fetch(`${auth.apiUrl}/b2api/v3/b2_list_buckets`, {
    method: 'POST',
    headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: auth.accountId }),
  });
  if (!res.ok) throw new Error(`B2 list buckets failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const available = (data.buckets || []).map(b => b.bucketName);
  const bucket = (data.buckets || []).find(b => b.bucketName === bucketName);
  if (!bucket) {
    if (available.length === 0) {
      throw new Error(`לא נמצאו buckets בחשבון Backblaze. צור bucket חדש ב-Backblaze (Buckets → Create a Bucket) ואז חזור והגדר כאן.`);
    }
    throw new Error(`bucket "${bucketName}" לא נמצא. ה-buckets שזמינים למפתח הזה: ${available.join(', ')}`);
  }
  return bucket.bucketId;
}

async function sha1Hex(bytes) {
  const hash = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Build a tidy object key. Same shape as r2Key — year-month prefix so the
// bucket browser stays readable, original filename appended for grep-ability.
export function b2Key(docId, originalName) {
  const d = new Date();
  const yearMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const safe = (originalName || 'file').replace(/[\\/]/g, '_').slice(0, 80);
  return `docs/${yearMonth}/${docId}-${safe}`;
}

// Upload a file. Returns the storage marker string "fileId|fileName" which
// downstream code writes into document_storage.r2_key (column reused as
// a generic "object reference" — see file header).
export async function b2Put(env, key, body, mimeType) {
  const cfg = await loadConfig(env);
  if (!cfg) throw new Error('B2 not configured');
  const auth = await authorize(cfg);
  const bucketId = await resolveBucketId(auth, cfg.bucketName);

  // Reusable upload URL — B2's upload flow requires a fresh token per upload
  // (good for one file). For many files we'd reuse but we do one-at-a-time.
  const upRes = await fetch(`${auth.apiUrl}/b2api/v3/b2_get_upload_url`, {
    method: 'POST',
    headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucketId }),
  });
  if (!upRes.ok) throw new Error(`B2 get_upload_url failed: ${upRes.status} ${(await upRes.text()).slice(0, 200)}`);
  const up = await upRes.json();

  // Materialize the bytes — needed for SHA1 + Content-Length.
  const bytes = body instanceof Uint8Array
    ? body
    : body instanceof ArrayBuffer
      ? new Uint8Array(body)
      : new Uint8Array(await body.arrayBuffer());
  const sha1 = await sha1Hex(bytes);

  const res = await fetch(up.uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: up.authorizationToken,
      // B2 wants the file name percent-encoded in this header.
      'X-Bz-File-Name': encodeURIComponent(key),
      'Content-Type': mimeType || 'application/octet-stream',
      'Content-Length': String(bytes.length),
      'X-Bz-Content-Sha1': sha1,
    },
    body: bytes,
  });
  if (!res.ok) throw new Error(`B2 upload failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  // Encode "fileId|fileName" so b2Delete can recover both pieces later.
  return `${data.fileId}|${key}`;
}

// Stream a file's bytes back. The /file/<bucket>/<name> endpoint accepts
// the global authorizationToken from b2_authorize_account — no separate
// per-download token needed for private buckets.
// Long enough that one bulk-export chunk reads the settings row once rather
// than once per document, short enough that a credential change is picked up
// almost immediately. Downloads only — every other entry point re-reads.
const SETTINGS_REUSE_MS = 15_000;

export async function b2Get(env, marker) {
  const cfg = await loadConfig(env, { maxAgeMs: SETTINGS_REUSE_MS });
  if (!cfg) throw new Error('B2 not configured');
  const key = parseMarker(marker).fileName;
  const get = async (auth) => fetch(
    `${auth.downloadUrl}/file/${encodeURIComponent(cfg.bucketName)}/${encodeURIComponent(key)}`,
    { headers: { Authorization: auth.authorizationToken } },
  );

  let res = await get(await authorize(cfg));
  if (res.status === 401) {
    // The cached token expired early or B2 revoked it. Re-authorize once and
    // retry, rather than reporting the document as unavailable — in the bulk
    // export a thrown error means the file is quietly left out of the backup.
    res.body?.cancel().catch(() => {});
    res = await get(await authorize(cfg, { fresh: true }));
  }
  if (!res.ok) throw new Error(`B2 download failed: ${res.status}`);
  return res;
}

// Best-effort delete. B2 distinguishes "hide" vs "delete file version" —
// we issue the version delete so the bytes go away (relevant when the
// bucket is in lifecycle-keep-all mode). 404 is fine.
export async function b2Delete(env, marker) {
  const cfg = await loadConfig(env);
  if (!cfg) return;
  const { fileId, fileName } = parseMarker(marker);
  if (!fileId || !fileName) return;
  const auth = await authorize(cfg);
  const res = await fetch(`${auth.apiUrl}/b2api/v3/b2_delete_file_version`, {
    method: 'POST',
    headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId, fileName }),
  });
  if (!res.ok && res.status !== 404) {
    const text = (await res.text()).slice(0, 200);
    // B2 returns 400 with "not_found" code for missing files — same intent
    // as 404, treat it the same.
    if (!text.includes('not_found')) throw new Error(`B2 delete failed: ${res.status} ${text}`);
  }
}

function parseMarker(marker) {
  if (!marker) return { fileId: '', fileName: '' };
  const i = marker.indexOf('|');
  if (i < 0) return { fileId: '', fileName: marker };
  return { fileId: marker.slice(0, i), fileName: marker.slice(i + 1) };
}

// Used by the settings page to verify newly-entered credentials by doing a
// real round trip (auth + list buckets). Returns true on success, throws
// otherwise so the caller can surface the underlying B2 error message.
export async function b2VerifyConfig({ keyId, applicationKey, bucketName }) {
  // Always a real round trip — the whole point is to prove these credentials
  // work right now, so a cached token would defeat it.
  const auth = await authorize({ keyId, applicationKey }, { fresh: true });
  await resolveBucketId(auth, bucketName);
  return true;
}
