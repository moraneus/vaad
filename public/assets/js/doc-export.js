// Pure, import-free helpers for the "download all documents as ZIP" control.
// Kept out of settings.js/i18n.js because those touch the DOM or localStorage
// and cannot load under `node --test`.
// Must stay byte-identical with demo/public/assets/js/doc-export.js.
//
// The server (functions/api/admin/export-documents.js) caps a chunk at 40
// documents to stay inside the free plan's 50 subrequests, and advertises the
// walk in response headers: x-export-total, x-export-chunk ("i/n") and
// x-export-next-from (absent on the last chunk). The client follows those
// rather than trusting its own arithmetic, because the server may trim a chunk
// below 40 (legacy Drive rows cost 3 subrequests each).

export const CHUNK_SIZE = 40; // mirrors MAX_COUNT in the handler

// Fallback plan from a document count alone: [{from, count}, ...].
// 0 documents -> no chunks; 40 -> 1; 41 -> 2; 70 -> 40 + 30.
export function planChunks(total, size = CHUNK_SIZE) {
  const n = Math.trunc(Number(total));
  if (!Number.isFinite(n) || n <= 0 || !(size > 0)) return [];
  const out = [];
  for (let from = 0; from < n; from += size) out.push({ from, count: Math.min(size, n - from) });
  return out;
}

export const partsCount = (total, size = CHUNK_SIZE) => planChunks(total, size).length;

// The "-of-NNN" total from a content-disposition value, or null.
export function totalFromDisposition(cd) {
  const m = /-of-(\d+)\.zip/i.exec(decodeDisp(cd) || '');
  return m ? Number(m[1]) : null;
}

// The saved file's name from a content-disposition value, or null.
export function filenameFromDisposition(cd) {
  return decodeDisp(cd);
}

function decodeDisp(cd) {
  if (!cd) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch { /* fall through */ } }
  const plain = /filename="?([^";]+)"?/i.exec(cd);
  return plain ? plain[1].trim() : null;
}

// Read the walk state off a response. `get` is a header getter (name -> string|null),
// e.g. (n) => res.headers.get(n). Returns
//   { total, index, parts, nextFrom, nextFromInvalid }   (null when unknown)
// total: x-export-total, else the filename's -of-NNN.
// index/parts: from "i/n". nextFrom: null means this was the last chunk.
export function readWalkState(get) {
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  let total = num(get('x-export-total'));
  if (total == null) total = totalFromDisposition(get('content-disposition'));
  const m = /^(\d+)\/(\d+)$/.exec(get('x-export-chunk') || '');
  const nextRaw = get('x-export-next-from');
  const nextOk = nextRaw != null && /^\d+$/.test(String(nextRaw).trim());
  return {
    total,
    index: m ? Number(m[1]) : null,
    parts: m ? Number(m[2]) : (total != null ? partsCount(total) : null),
    nextFrom: nextRaw == null ? null : (nextOk ? Number(nextRaw) : null),
    // Present but not a non-negative integer: distinct from absent. Absent means
    // "last chunk"; this means the server said something we cannot follow.
    nextFromInvalid: nextRaw != null && !nextOk,
  };
}

// Mirrors isMasterAdmin in functions/lib/guard.js, on the shape /api/auth/me
// returns. Apartment- and owner-admins also have role 'admin' but the endpoint
// answers them 403, so the control must not be offered to them.
export const isMasterSession = (s) =>
  !!s && s.role === 'admin' && !s.apartmentId && !s.ownerId && s.userKind !== 'owner';

// The walk itself, with the network and the save injected so it can be tested.
//   fetchChunk(from) -> { get, blob, filename }   (get: header getter; throws on HTTP failure)
//   save(blob, filename), pause(), onProgress({ part, parts })
// Returns { saved, empty }. A failure carries the number of parts already saved
// on err.saved, and err.part / err.parts for the part that failed.
export async function walkExport({ fetchChunk, save, pause = async () => {}, onProgress = () => {} }) {
  let saved = 0, part = 1, parts = 1;
  try {
    let from = 0;
    for (let guard = 0; guard < 1000; guard++) {
      const res = await fetchChunk(from);
      const st = readWalkState(res.get);
      part = st.index || saved + 1;
      parts = st.parts || part;
      if (st.total === 0) return { saved, empty: true };
      onProgress({ part, parts });
      save(await res.blob, res.filename || `vaad-documents-${part}.zip`);
      saved++;
      if (st.nextFromInvalid) throw new Error('invalid x-export-next-from header');
      if (st.nextFrom == null) {
        // Absent next-offset means "last chunk" only if the counts agree. A
        // stripped header on chunk 1 of 2 must not pass for a finished backup.
        const finished = st.parts == null || (st.index != null ? st.index === st.parts : saved === st.parts);
        if (!finished) throw new Error(`missing x-export-next-from after part ${st.index ?? saved} of ${st.parts}`);
        return { saved, empty: false };
      }
      if (st.nextFrom <= from) throw new Error('bad next offset');
      from = st.nextFrom;
      await pause();
    }
    throw new Error('too many parts');
  } catch (err) {
    err.saved = saved; err.part = saved + 1; err.parts = Math.max(parts, saved + 1);
    throw err;
  }
}
