// Dependency-free ZIP writer for Cloudflare Workers.
//
// Exists because the building's documents live in Backblaze B2 and nothing
// outside the Worker can read them — the B2 credentials are AES-GCM encrypted
// in `settings` with SESSION_SECRET, which is a Cloudflare secret. The database
// backup preserves every *record* of a document but none of its bytes. This
// writer is what turns those bytes into something a person can keep.
//
// Format: method 0 (stored, no compression — the files are already PDFs and
// JPEGs), general-purpose bit 3 (CRC and sizes follow the data in a data
// descriptor) and bit 11 (the file name is UTF-8, which matters because every
// name here is Hebrew). DOS date/time fields only — no Zip64, no extended
// timestamp extra fields — for maximum compatibility with whatever the user
// opens the archive in. That caps the archive at 4 GiB and at 65,535 entries;
// this building's entire document set is 70 files and 11.6 MB. Both ceilings
// are *enforced* (see MAX_TOTAL_BYTES / MAX_ENTRIES) rather than merely noted,
// because DataView.setUintN takes its value mod 2^N and never throws: past
// 4 GiB the stored offsets would wrap and point into the middle of another
// file, and at 65,536 entries the end-of-central-directory counts would wrap
// to zero and the archive would report itself empty. Either way `unzip -t` can
// come back clean while entries resolve to the wrong bytes, which is the one
// outcome a backup tool must never produce.
//
// Memory: each entry is buffered whole before any of its bytes are written.
// That is deliberate. A stored entry's local header is emitted before its
// data, so once the header is out an entry cannot be retracted — and a
// document whose B2 object has gone missing must be *skipped*, not written as
// a truncated file that extracts to garbage. The output is still streamed
// (one entry in memory at a time, with backpressure), and the practical bound
// is the size of the largest single document.

const LOCAL_SIG = 0x04034b50;
const DESC_SIG = 0x08074b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

// bit 3: sizes + CRC live in the data descriptor. bit 11: name is UTF-8.
const FLAGS = 0x0008 | 0x0800;
const VERSION_NEEDED = 20; // 2.0 — stored/deflate, no Zip64
const VERSION_MADE_BY = 0x031e; // UNIX host, spec 3.0 (so the mode bits below are read)

// Format ceilings, enforced below. The end-of-central-directory record holds
// the entry count in 16 bits; local-header offsets (central directory and
// EOCD alike) are 32 bits. Zip64 lifts both, at the cost of the universal
// compatibility this writer exists to keep.
export const MAX_ENTRIES = 0xffff;
export const MAX_TOTAL_BYTES = 0xffffffff;

const CHUNK = 64 * 1024;
const encoder = new TextEncoder();

// ------------------------------------------------------------------ CRC32

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

// IEEE CRC-32, table driven. `previous` chains successive chunks:
//   let crc = 0; for (const c of chunks) crc = crc32(c, crc);
export function crc32(bytes, previous = 0) {
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------------ names

// ZIP entry names are attacker-visible paths on extraction. Documents are
// named by admins, so a stray '/' is far more likely than malice, but either
// way an entry must never be able to escape the extraction directory.
export function safeName(raw) {
  let name = String(raw ?? '').normalize('NFC');
  // Path separators, the Windows-reserved set, and control characters.
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  name = name.replace(/^\.+/, '').trim();
  if (name.length > 180) {
    // Keep the extension when truncating — it decides what opens the file.
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name || 'file';
}

// Two documents may legitimately share a display name. Give the second one a
// numeric suffix before the extension: policy.pdf -> "policy (2).pdf".
// `used` is a Set the caller keeps across a run; it is mutated.
//
// Every value returned is already safeName-stable, so a caller that resolves
// names up front (to write an inventory) and the writer that resolves them
// again produce the same strings. That is why the base is trimmed to leave
// room for the suffix instead of letting safeName truncate it afterwards —
// truncation would make " (2)" and " (3)" collapse to the same name and spin
// this loop forever.
export function dedupeName(used, raw) {
  const name = safeName(raw);
  if (!used.has(name)) { used.add(name); return name; }
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; n < 10000; n++) {
    const suffix = ` (${n})`;
    const room = Math.max(1, 180 - ext.length - suffix.length);
    const candidate = base.slice(0, room) + suffix + ext;
    if (!used.has(candidate)) { used.add(candidate); return candidate; }
  }
  // Unreachable with any real document set; still, never loop forever.
  const fallback = `${base.slice(0, 120)}-${Date.now().toString(36)}${ext}`;
  used.add(fallback);
  return fallback;
}

// An entry may sit in one folder inside the archive. The folder name goes
// through safeName like any other, so it cannot smuggle in a separator of its
// own: the result is always exactly one level deep and an entry can never
// escape the extraction directory. Callers use this to keep the entries of
// one archive from colliding with another's when both are extracted into the
// same place.
function entryPath(folder, name) {
  if (!folder) return name;
  return `${safeName(folder)}/${name}`;
}

// ---------------------------------------------------------------- records

// MS-DOS packed date/time. Pre-1980 cannot be represented; clamp to the epoch.
function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11)
    | ((d.getMinutes() & 0x3f) << 5)
    | (Math.floor(d.getSeconds() / 2) & 0x1f);
  const date = (((year - 1980) & 0x7f) << 9)
    | (((d.getMonth() + 1) & 0x0f) << 5)
    | (d.getDate() & 0x1f);
  return { time, date };
}

function localHeader(nameBytes, time, date) {
  const buf = new Uint8Array(30 + nameBytes.length);
  const v = new DataView(buf.buffer);
  v.setUint32(0, LOCAL_SIG, true);
  v.setUint16(4, VERSION_NEEDED, true);
  v.setUint16(6, FLAGS, true);
  v.setUint16(8, 0, true); // method: stored
  v.setUint16(10, time, true);
  v.setUint16(12, date, true);
  // CRC (14) and both sizes (18, 22) stay zero — bit 3 says they follow the data.
  v.setUint16(26, nameBytes.length, true);
  v.setUint16(28, 0, true); // extra field length
  buf.set(nameBytes, 30);
  return buf;
}

function dataDescriptor(crc, size) {
  const buf = new Uint8Array(16);
  const v = new DataView(buf.buffer);
  v.setUint32(0, DESC_SIG, true); // optional per spec, expected in practice
  v.setUint32(4, crc, true);
  v.setUint32(8, size, true); // compressed   (== uncompressed, stored)
  v.setUint32(12, size, true); // uncompressed
  return buf;
}

function centralHeader(e) {
  const buf = new Uint8Array(46 + e.nameBytes.length);
  const v = new DataView(buf.buffer);
  v.setUint32(0, CENTRAL_SIG, true);
  v.setUint16(4, VERSION_MADE_BY, true);
  v.setUint16(6, VERSION_NEEDED, true);
  v.setUint16(8, FLAGS, true);
  v.setUint16(10, 0, true); // method: stored
  v.setUint16(12, e.time, true);
  v.setUint16(14, e.date, true);
  v.setUint32(16, e.crc, true);
  v.setUint32(20, e.size, true);
  v.setUint32(24, e.size, true);
  v.setUint16(28, e.nameBytes.length, true);
  // extra (30), comment (32), disk (34), internal attrs (36) all zero.
  v.setUint32(38, (0o100644 << 16) >>> 0, true); // external attrs: regular file, 0644
  v.setUint32(42, e.offset, true);
  buf.set(e.nameBytes, 46);
  return buf;
}

function endOfCentralDirectory(count, size, offset) {
  const buf = new Uint8Array(22);
  const v = new DataView(buf.buffer);
  v.setUint32(0, EOCD_SIG, true);
  // disk numbers (4, 6) zero — single-file archive.
  v.setUint16(8, count, true);
  v.setUint16(10, count, true);
  v.setUint32(12, size, true);
  v.setUint32(16, offset, true);
  v.setUint16(20, 0, true); // comment length
  return buf;
}

// ----------------------------------------------------------------- bodies

// downloadDoc returns a ReadableStream for the b2/r2/drive backends but the
// raw bytes for d1. Accept either, or an async iterable, or nothing at all.
async function collect(source) {
  if (source == null) return new Uint8Array(0);
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);

  const chunks = [];
  let total = 0;
  const push = (value) => {
    const u = value instanceof Uint8Array
      ? value
      : (ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value));
    chunks.push(u);
    total += u.length;
  };

  if (typeof source.getReader === 'function') {
    const reader = source.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* already released on error */ }
    }
  } else if (typeof source[Symbol.asyncIterator] === 'function') {
    for await (const value of source) if (value) push(value);
  } else {
    throw new Error('unsupported entry body');
  }

  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// ------------------------------------------------------------------ writer

async function* zipParts(entries, onSkip, limits) {
  const maxEntries = limits?.maxEntries ?? MAX_ENTRIES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const { time, date } = dosDateTime(new Date());
  const used = new Set();
  const central = [];
  let offset = 0;

  for await (const entry of entries) {
    let bytes;
    try {
      bytes = await collect(entry.stream);
      // A body that ends early without erroring — a connection closed
      // cleanly mid-object — would otherwise archive as a short file that
      // extracts without complaint. For a backup that is the worst failure
      // mode there is, so when the caller knows the length, enforce it.
      if (entry.expectedBytes != null && bytes.length !== entry.expectedBytes) {
        throw new Error(`truncated: got ${bytes.length} of ${entry.expectedBytes} bytes`);
      }
    } catch (err) {
      // Nothing has been written for this entry yet, so dropping it leaves
      // the archive exactly as valid as it was. Better a backup that is
      // honestly missing one file than one that extracts to garbage.
      onSkip?.(entry, err);
      continue;
    }

    // Refuse before the header goes out, never after. Both of these are hard
    // format ceilings that the 32-/16-bit header fields would silently wrap
    // past, so aborting the response mid-body is the correct outcome: a
    // download that visibly failed can be retried, an archive that opens
    // cleanly and yields the wrong bytes cannot be detected at all.
    if (central.length >= maxEntries) {
      throw new Error(`zip: entry limit reached (${maxEntries}); split the export into smaller chunks`);
    }
    // Dedup is on the bare name: an archive's entries share one folder, so
    // that is equivalent to deduping the path, and it keeps the names the
    // caller planned matching the ones written.
    const nameBytes = encoder.encode(entryPath(entry.folder, dedupeName(used, entry.name)));
    const header = localHeader(nameBytes, time, date);
    const end = offset + header.length + bytes.length + 16;
    if (end > maxTotalBytes) {
      throw new Error(`zip: size limit reached (${maxTotalBytes} bytes, no Zip64); split the export into smaller chunks`);
    }
    yield header;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      yield bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    }
    const crc = crc32(bytes);
    yield dataDescriptor(crc, bytes.length);

    central.push({ nameBytes, crc, size: bytes.length, offset, time, date });
    offset = end;
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const e of central) {
    const record = centralHeader(e);
    centralSize += record.length;
    yield record;
  }
  yield endOfCentralDirectory(central.length, centralSize, centralOffset);
}

// `entries` is an async (or sync) iterable of
// { name, stream, folder?, expectedBytes? }, where stream is a ReadableStream,
// a byte array, or null, `folder` (optional) puts the entry one level deep in
// the archive, and expectedBytes
// (optional) is the length the body must have. Returns a ReadableStream of a
// valid ZIP. `onSkip(entry, error)` is called for any entry whose body could
// not be read or came up short; that entry is left out of the archive
// entirely rather than written truncated.
//
// `limits` overrides MAX_ENTRIES / MAX_TOTAL_BYTES. Production never passes
// it; it exists so the ceiling guards can be exercised without generating
// 4 GiB of test data.
export function zipStream(entries, onSkip, limits) {
  const parts = zipParts(entries, onSkip, limits)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await parts.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      await parts.return?.(reason);
    },
  });
}
