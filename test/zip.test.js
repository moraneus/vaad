// Task 7 — admin bulk document export.
//
// The only assertion that means anything here is that a REAL unzip program
// accepts the archive and the extracted bytes equal the bytes we fed in. A
// malformed archive is an unusable backup that looks like it succeeded, and
// a test that checks the output starts with "PK" would pass for an archive
// no tool on earth can open. So every structural test shells out to
// /usr/bin/unzip.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipStream, crc32, dedupeName, safeName, MAX_ENTRIES, MAX_TOTAL_BYTES } from '../functions/lib/zip.js';
import { onRequestGet } from '../functions/api/admin/export-documents.js';
import { signToken, encryptString } from '../functions/lib/crypto.js';
import { b2Get } from '../functions/lib/b2.js';

// ---------------------------------------------------------------- helpers

const read = async (rs) => Buffer.concat(await Array.fromAsync(rs));

// A web ReadableStream that hands the bytes over in `chunk`-sized pieces, so
// the writer is exercised on multi-chunk bodies the way b2/r2 deliver them.
const streamOf = (bytes, chunk = 65536) => new ReadableStream({
  start(c) {
    for (let i = 0; i < bytes.length; i += chunk) {
      c.enqueue(new Uint8Array(bytes.subarray(i, Math.min(i + chunk, bytes.length))));
    }
    c.close();
  },
});

const iterate = (list) => (async function* () { for (const e of list) yield e; })();

const extractTo = (zip) => {
  const dir = mkdtempSync(join(tmpdir(), 'zt-'));
  writeFileSync(join(dir, 't.zip'), zip);
  // `unzip -t` exits non-zero on a damaged archive *and* on warnings such as
  // stray bytes inside the file, so execFileSync throwing is the assertion.
  execFileSync('unzip', ['-t', join(dir, 't.zip')]);
  execFileSync('unzip', ['-o', '-q', join(dir, 't.zip'), '-d', dir]);
  return dir;
};

// ------------------------------------------------------------ the writer

test('the archive extracts, and every byte survives', async () => {
  const files = [
    { name: 'a.txt', bytes: Buffer.from('hello') },
    { name: 'מסמך עברית.pdf', bytes: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]) },
    { name: 'big.bin', bytes: Buffer.alloc(300_000, 7) }, // crosses stream chunks
    { name: 'empty.txt', bytes: Buffer.alloc(0) },
  ];
  const zip = await read(zipStream(iterate(
    files.map(f => ({ name: f.name, stream: streamOf(f.bytes) }))
  )));

  const dir = extractTo(zip);
  for (const f of files) {
    assert.deepEqual(readFileSync(join(dir, f.name)), f.bytes, `${f.name} round-tripped`);
  }
  // Nothing extra, nothing missing.
  assert.deepEqual(readdirSync(dir).filter(n => n !== 't.zip').sort(), files.map(f => f.name).sort());
});

test('the UTF-8 name flag is set so Hebrew names are not mojibake', async () => {
  const zip = await read(zipStream(iterate([{ name: 'קובץ.txt', stream: streamOf(Buffer.from('x')) }])));
  // General-purpose bit flag lives at offset 6 of the local file header.
  const flags = zip.readUInt16LE(6);
  assert.equal(flags & 0x0800, 0x0800, 'bit 11 (UTF-8 names) set');
  assert.equal(flags & 0x0008, 0x0008, 'bit 3 (sizes in data descriptor) set');
  // And unzip agrees the name survived.
  const dir = extractTo(zip);
  assert.deepEqual(readdirSync(dir).filter(n => n !== 't.zip'), ['קובץ.txt']);
});

test('a byte array body (the d1 backend) is archived, not silently emptied', async () => {
  const payload = Buffer.from('d1 blobs arrive as bytes, not as a stream');
  const zip = await read(zipStream(iterate([
    // d1Get returns the raw bytes; r2/b2 return a ReadableStream.
    { name: 'from-d1.bin', stream: new Uint8Array(payload) },
    { name: 'from-b2.bin', stream: streamOf(payload) },
  ])));
  const dir = extractTo(zip);
  assert.deepEqual(readFileSync(join(dir, 'from-d1.bin')), payload);
  assert.deepEqual(readFileSync(join(dir, 'from-b2.bin')), payload);
});

test('duplicate entry names are disambiguated', async () => {
  const zip = await read(zipStream(iterate([
    { name: 'x.pdf', stream: streamOf(Buffer.from('first')) },
    { name: 'x.pdf', stream: streamOf(Buffer.from('second')) },
    { name: 'x.pdf', stream: streamOf(Buffer.from('third')) },
  ])));
  const dir = extractTo(zip);
  assert.deepEqual(readFileSync(join(dir, 'x.pdf')), Buffer.from('first'));
  assert.deepEqual(readFileSync(join(dir, 'x (2).pdf')), Buffer.from('second'));
  assert.deepEqual(readFileSync(join(dir, 'x (3).pdf')), Buffer.from('third'));
});

test('an entry whose stream throws is skipped without corrupting the archive', async () => {
  const boom = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array([1, 2, 3])); },
    pull() { throw new Error('b2 went away'); },
  });
  const zip = await read(zipStream(iterate([
    { name: 'before.txt', stream: streamOf(Buffer.from('before')) },
    { name: 'broken.pdf', stream: boom },
    { name: 'after.txt', stream: streamOf(Buffer.from('after')) },
  ])));

  const dir = extractTo(zip);
  assert.deepEqual(readFileSync(join(dir, 'before.txt')), Buffer.from('before'));
  assert.deepEqual(readFileSync(join(dir, 'after.txt')), Buffer.from('after'));
  assert.deepEqual(readdirSync(dir).filter(n => n !== 't.zip').sort(), ['after.txt', 'before.txt']);
});

test('a body that comes up short is skipped, not archived truncated', async () => {
  const skips = [];
  const zip = await read(zipStream(iterate([
    // The upstream said 10 bytes and delivered 4 — a cleanly closed connection
    // mid-object. Archiving it would produce a backup that extracts silently
    // into a corrupt file.
    { name: 'short.pdf', stream: streamOf(Buffer.from('abcd')), expectedBytes: 10 },
    { name: 'whole.pdf', stream: streamOf(Buffer.from('abcd')), expectedBytes: 4 },
  ]), (entry, err) => skips.push([entry.name, err.message])));

  const dir = extractTo(zip);
  assert.deepEqual(readdirSync(dir).filter(n => n !== 't.zip'), ['whole.pdf']);
  assert.deepEqual(readFileSync(join(dir, 'whole.pdf')), Buffer.from('abcd'));
  assert.equal(skips.length, 1);
  assert.match(skips[0][1], /truncated: got 4 of 10/);
});

test('an empty archive is still a valid archive', async () => {
  const zip = await read(zipStream(iterate([])));
  const dir = mkdtempSync(join(tmpdir(), 'zt-'));
  writeFileSync(join(dir, 't.zip'), zip);
  // Info-ZIP reports an empty archive as a warning, so only check structure.
  assert.equal(zip.length, 22, 'just an end-of-central-directory record');
  assert.equal(zip.readUInt32LE(0), 0x06054b50);
  assert.equal(zip.readUInt16LE(10), 0, 'zero entries');
});

test('a folder cannot smuggle in a separator or escape the directory', async () => {
  // zip.js is a library: the folder is sanitised like any other name, so an
  // entry is always exactly one level deep whatever the caller passes.
  const zip = await read(zipStream(iterate([
    { name: 'a.txt', folder: '../../etc', stream: streamOf(Buffer.from('a')) },
    { name: 'b.txt', folder: 'deep/nested/path', stream: streamOf(Buffer.from('b')) },
  ])));
  const dir = extractTo(zip);
  const paths = execFileSync('unzip', ['-Z1', join(dir, 't.zip')], { encoding: 'utf8' }).trim().split('\n');
  for (const entry of paths) {
    const parts = entry.split('/');
    assert.equal(parts.length, 2, `${entry} is exactly one level deep`);
    // What actually matters: no component is a traversal or empty. Literal
    // dots inside a component are harmless — "_.._etc" is one folder name.
    for (const part of parts) {
      assert.ok(part && part !== '..' && part !== '.', `${entry}: "${part}" is a real name`);
    }
  }
  assert.deepEqual(paths.sort(), ['_.._etc/a.txt', 'deep_nested_path/b.txt']);
});

test('path separators in names cannot escape the extraction directory', async () => {
  const zip = await read(zipStream(iterate([
    { name: '../../etc/passwd', stream: streamOf(Buffer.from('nope')) },
    { name: '/abs/path.txt', stream: streamOf(Buffer.from('nope')) },
  ])));
  const dir = extractTo(zip);
  for (const name of readdirSync(dir)) {
    assert.ok(!name.includes('/') && name !== '..', `${name} is a plain filename`);
  }
});

test('crc32 matches the known CHECK value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('dedupeName appends a numeric suffix before the extension', () => {
  const used = new Set();
  assert.equal(dedupeName(used, 'x.pdf'), 'x.pdf');
  assert.equal(dedupeName(used, 'x.pdf'), 'x (2).pdf');
  assert.equal(dedupeName(used, 'noext'), 'noext');
  assert.equal(dedupeName(used, 'noext'), 'noext (2)');
});

test('dedupeName stays stable and terminates on over-long names', () => {
  // The writer resolves names a second time, so whatever a caller planned must
  // survive another pass unchanged — and the length cap must not make two
  // different suffixes collapse onto one name (which would spin forever).
  const long = 'א'.repeat(400) + '.pdf';
  const used = new Set();
  const names = [long, long, long, long].map(n => dedupeName(used, n));
  assert.equal(new Set(names).size, 4, 'four distinct names');
  for (const n of names) {
    assert.ok(n.length <= 180, `${n.length} <= 180`);
    assert.equal(safeName(n), n, 'already sanitised, so a second pass is a no-op');
    assert.ok(n.endsWith('.pdf'), 'extension kept');
  }
});

// ---------------------------------------------------------- the endpoint
//
// Driven through the real loadSession and the real downloadDoc (d1 backend)
// against a fake D1 — no test seams in the production code. Documents whose
// blob row is missing make d1Get throw, which is exactly how a lost B2
// object behaves from the endpoint's point of view.

const SECRET = 'test-secret-for-export-documents';

// `docs`  : [{ id, name, displayName?, bytes? }] — bytes absent => blob missing
function fakeDB(docs, sessionRow, b2Settings = null) {
  const statements = [];
  const blobs = new Map(docs.filter(d => d.bytes).map(d => [d.id, d.bytes]));
  const byId = new Map(docs.map(d => [d.id, d]));
  return {
    statements,
    prepare(sql) {
      const entry = { sql, params: [] };
      statements.push(entry);
      return {
        bind(...params) { entry.params = params; return this; },
        async run() { return { success: true }; },
        async first() {
          if (/FROM sessions s/i.test(sql)) return sessionRow;
          if (/COUNT\(\*\)/i.test(sql) && /FROM documents/i.test(sql)) return { n: docs.length };
          if (/FROM documents d/i.test(sql)) {
            const d = byId.get(entry.params[0]);
            return d ? { id: d.id, name: d.name, mimeType: 'application/pdf', driveFileId: '', storage: 'd1', r2Key: null } : null;
          }
          if (/FROM document_d1_blobs/i.test(sql)) {
            const b = blobs.get(entry.params[0]);
            return b ? { bytes: b } : null;
          }
          return null;
        },
        async all() {
          if (/FROM settings WHERE key IN/i.test(sql)) {
            return { results: Object.entries(b2Settings || {}).map(([key, value]) => ({ key, value })) };
          }
          if (/FROM documents/i.test(sql)) {
            // Honour LIMIT ? OFFSET ? the way D1 would, so the pagination
            // arithmetic is exercised rather than assumed.
            const [limit, offset] = /LIMIT \? OFFSET \?/i.test(sql) ? entry.params : [docs.length, 0];
            const page = docs.slice(offset, offset + limit);
            return {
              results: page.map(d => ({
                id: d.id,
                name: d.displayName || d.name,
                size: (d.bytes?.length ?? 0),
                // The storage columns the endpoint joins in so that
                // downloadDoc needs no query of its own.
                fileName: d.name,
                mimeType: 'application/pdf',
                driveFileId: '',
                // Per-document backend, so a chunk's real subrequest cost
                // can be exercised rather than assumed.
                storage: d.storage || 'd1',
                r2Key: (d.storage || 'd1') === 'b2' ? `fid-${d.id}|docs/${d.id}.pdf` : null,
              })),
            };
          }
          return { results: [] };
        },
      };
    },
  };
}

const sessionRow = (over = {}) => ({
  id: 's-1',
  role: 'admin',
  apartmentId: null,
  userLabel: 'מנהל',
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  userKind: 'tenant',
  ownerId: null,
  ...over,
});

async function callExport({ sess = sessionRow(), docs = [], cookie = true, query = '', b2Settings = null } = {}) {
  const db = fakeDB(docs, sess, b2Settings);
  const env = { DB: db, SESSION_SECRET: SECRET };
  const headers = {};
  if (cookie) {
    const token = await signToken(JSON.stringify({ sid: 's-1', exp: sessionRow().expiresAt }), SECRET);
    headers.Cookie = `vaad_session=${token}`;
  }
  const res = await onRequestGet({
    request: new Request(`https://x.test/api/admin/export-documents${query}`, { headers }),
    env,
  });
  return { res, db };
}

// n placeholder documents, each with distinct contents.
const manyDocs = (n) => Array.from({ length: n }, (_, i) => ({
  id: `doc-${i + 1}`,
  name: `מסמך ${i + 1}.pdf`,
  bytes: Buffer.from(`contents of doc-${i + 1}`),
}));

test('only a master admin may bulk-export', async () => {
  const cases = [
    ['a tenant', { sess: sessionRow({ role: 'tenant', apartmentId: 'apt-1' }) }],
    ['an apartment-admin', { sess: sessionRow({ role: 'admin', apartmentId: 'apt-1' }) }],
    ['an owner-admin', { sess: sessionRow({ role: 'admin', ownerId: 'own-1' }) }],
  ];
  for (const [label, opts] of cases) {
    const { res } = await callExport(opts);
    assert.equal(res.status, 403, `${label} is rejected`);
  }
  const anon = await callExport({ cookie: false });
  assert.equal(anon.res.status, 401, 'no cookie at all is 401, as with every other guard');
  const { res } = await callExport();
  assert.equal(res.status, 200, 'the master admin is allowed');
});

test('the export is a zip that unzips, carries a manifest, and is audited', async () => {
  const docs = [
    { id: 'doc-1', name: 'elevator.pdf', displayName: 'חוזה מעלית.pdf', bytes: Buffer.from('contents of doc-1') },
    { id: 'doc-2', name: 'policy.pdf', bytes: Buffer.from('contents of doc-2') },
    { id: 'doc-3', name: 'policy.pdf', bytes: Buffer.from('contents of doc-3') },
    { id: 'doc-4', name: 'gone.pdf' }, // no blob row -> d1Get throws
  ];
  const { res, db } = await callExport({ docs });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-disposition'), /\d{4}-\d{2}-\d{2}-001-004-of-004\.zip/);

  const dir = join(extractTo(Buffer.from(await res.arrayBuffer())), '001-004');
  assert.deepEqual(readFileSync(join(dir, 'חוזה מעלית.pdf')), Buffer.from('contents of doc-1'));
  assert.deepEqual(readFileSync(join(dir, 'policy.pdf')), Buffer.from('contents of doc-2'));
  assert.deepEqual(readFileSync(join(dir, 'policy (2).pdf')), Buffer.from('contents of doc-3'));

  const manifest = readFileSync(join(dir, 'MANIFEST.txt'), 'utf8');
  assert.match(manifest, /001-004\/policy \(2\)\.pdf/, 'the manifest lists archive paths');
  assert.match(manifest, /doc-4/, 'the failed document is listed as skipped');
  // doc-4 failed, so it must not be in the archive at all.
  assert.ok(!readdirSync(dir).includes('gone.pdf'));

  const audit = db.statements.find(s => /INSERT INTO audit_log/i.test(s.sql));
  assert.ok(audit, 'the bulk read is audited');
  assert.ok(audit.params.includes('documents_exported'));
});

test('a chunk costs a constant number of D1 queries, not one per document', async () => {
  // A per-document query is a per-document subrequest, and the free plan
  // allows 50 per request. The list SELECT already carries the storage
  // columns, so downloadDoc must not resolve them again.
  const { res, db } = await callExport({ docs: manyDocs(40) });
  // The entries generator is lazy: nothing is queried until the body is read.
  await res.arrayBuffer();

  const resolves = db.statements.filter(s => /WHERE d\.id = \?/i.test(s.sql));
  assert.equal(resolves.length, 0, 'resolveDocStorage is not called per document');

  // One blob read per document — that read IS the file, so it cannot go.
  const blobReads = db.statements.filter(s => /FROM document_d1_blobs/i.test(s.sql)).length;
  assert.equal(blobReads, 40, 'one blob read per document');

  // Everything else is fixed cost, whatever the chunk size. Enumerated rather
  // than counted, so the budget in export-documents.js stays honest: if a
  // change adds a query, this names it instead of just bumping a number.
  const fixed = db.statements.filter(s => !/FROM document_d1_blobs/i.test(s.sql)).map(s => s.sql.replace(/\s+/g, ' ').trim());
  assert.deepEqual(fixed.map(sql => (
    /FROM sessions s/i.test(sql) ? 'load session'
      : /UPDATE sessions SET last_seen_at/i.test(sql) ? 'touch session'
        : /COUNT\(\*\)/i.test(sql) ? 'count documents'
          : /LIMIT \? OFFSET \?/i.test(sql) ? 'list chunk'
            : /INSERT INTO audit_log/i.test(sql) ? 'audit'
              : `UNEXPECTED: ${sql.slice(0, 70)}`
  )), ['load session', 'touch session', 'count documents', 'list chunk', 'audit']);
});

// -------------------------------------------------------- chunked export

test('the export is chunked, and every chunk together covers every document', async () => {
  // 70 is production's document count; count=40 is the default, so this is
  // exactly the two-archive case a real backup produces.
  const docs = manyDocs(70);
  const seen = new Map();
  let from = 0;
  let chunks = 0;

  for (;;) {
    const { res } = await callExport({ docs, query: `?from=${from}` });
    assert.equal(res.status, 200);
    chunks++;
    assert.equal(res.headers.get('x-export-total'), '70');
    assert.equal(res.headers.get('x-export-chunk'), `${chunks}/2`);

    const root = extractTo(Buffer.from(await res.arrayBuffer()));
    const folders = readdirSync(root).filter(n => n !== 't.zip');
    assert.deepEqual(folders, [chunks === 1 ? '001-040' : '041-070'], 'one range folder per archive');
    const dir = join(root, folders[0]);
    for (const name of readdirSync(dir)) {
      if (name === 'MANIFEST.txt') continue;
      assert.ok(!seen.has(name), `${name} appears in only one archive`);
      seen.set(name, readFileSync(join(dir, name)));
    }

    const next = res.headers.get('x-export-next-from');
    if (!next) break;
    from = Number(next);
    assert.ok(chunks < 10, 'pagination terminates');
  }

  assert.equal(chunks, 2, '70 documents at 40 per chunk');
  assert.equal(seen.size, 70, 'no document is missed across the chunks');
  for (const d of docs) {
    assert.deepEqual(seen.get(`${d.name}`), d.bytes, `${d.name} survived`);
  }
});

test('a partial chunk says so, and names where the rest is', async () => {
  const docs = manyDocs(70);

  const first = await callExport({ docs, query: '?from=0' });
  assert.equal(first.res.headers.get('x-export-next-from'), '40');
  const m1 = readFileSync(join(extractTo(Buffer.from(await first.res.arrayBuffer())), '001-040', 'MANIFEST.txt'), 'utf8');
  assert.match(m1, /חלק 1 מתוך 2/, 'which chunk this is');
  assert.match(m1, /1-40 מתוך 70/, 'the document range it covers');
  assert.match(m1, /סך הכל מסמכים במערכת: 70/, 'the total');
  assert.match(m1, /גיבוי חלקי/, 'flagged as an incomplete backup');
  assert.match(m1, /from=40&count=40/, 'points at the next chunk');

  const last = await callExport({ docs, query: '?from=40' });
  assert.equal(last.res.headers.get('x-export-next-from'), null, 'no next chunk');
  const m2 = readFileSync(join(extractTo(Buffer.from(await last.res.arrayBuffer())), '041-070', 'MANIFEST.txt'), 'utf8');
  assert.match(m2, /חלק 2 מתוך 2/);
  assert.match(m2, /41-70 מתוך 70/);
  assert.match(m2, /החלק האחרון/, 'says it is the last part');
  assert.doesNotMatch(m2, /גיבוי חלקי/);

  // A single-chunk export must not be dressed up as part of a set.
  const small = await callExport({ docs: manyDocs(3) });
  const m3 = readFileSync(join(extractTo(Buffer.from(await small.res.arrayBuffer())), '001-003', 'MANIFEST.txt'), 'utf8');
  assert.match(m3, /חלק 1 מתוך 1/);
  assert.doesNotMatch(m3, /גיבוי חלקי/);
  assert.doesNotMatch(m3, /החלק האחרון/);
});

test('count is clamped, never taken from the query string on trust', async () => {
  const docs = manyDocs(70);
  // MAX_COUNT is 40; 500 must come back clamped, not honoured.
  for (const [q, expectEntries] of [['?count=500', 40], ['?count=0', 1], ['?count=abc', 40], ['?count=-7', 1]]) {
    const { res } = await callExport({ docs, query: q });
    const root = extractTo(Buffer.from(await res.arrayBuffer()));
    const dir = join(root, readdirSync(root).filter(n => n !== 't.zip')[0]);
    const files = readdirSync(dir).filter(n => n !== 'MANIFEST.txt');
    assert.equal(files.length, expectEntries, `${q} yields ${expectEntries} documents`);
  }
});

test('from past the end yields a valid chunk that labels itself honestly', async () => {
  const { res } = await callExport({ docs: manyDocs(3), query: '?from=99' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-export-next-from'), null);
  // floor(99/40)+1 would say "part 3 of 1"; the label is clamped instead.
  assert.equal(res.headers.get('x-export-chunk'), '1/1');
  assert.match(res.headers.get('content-disposition'), /-empty-of-003\.zip/);

  const root = extractTo(Buffer.from(await res.arrayBuffer()));
  assert.deepEqual(readdirSync(root).filter(n => n !== 't.zip'), ['empty']);
  const manifest = readFileSync(join(root, 'empty', 'MANIFEST.txt'), 'utf8');
  assert.match(manifest, /חלק 1 מתוך 1/, 'no nonsense part number');
  assert.match(manifest, /מסמכים בקובץ זה: אין מתוך 3/);
  assert.match(manifest, /סך הכל מסמכים במערכת: 3/);
});

// --------------------------------------------------------- format ceilings
//
// DataView.setUintN takes its value mod 2^N and never throws, so neither
// ceiling fails loudly on its own: past 4 GiB the stored offsets wrap and
// point into the middle of another entry, and at 65,536 entries the EOCD
// counts wrap to zero. Tools that recover by scanning for PK\x03\x04 would
// then extract an archive that `unzip -t` calls clean while entries resolve
// to the wrong bytes. The limits are overridden here so the guards can be
// proven without generating 4 GiB of test data.

test('the enforced ceilings are the format\'s actual field widths', () => {
  assert.equal(MAX_ENTRIES, 0xffff, 'EOCD entry count is 16-bit');
  assert.equal(MAX_TOTAL_BYTES, 0xffffffff, 'local-header offsets are 32-bit');
});

test('exceeding the entry count aborts the response instead of wrapping to zero', async () => {
  const entries = [
    { name: 'a.txt', stream: Buffer.from('a') },
    { name: 'b.txt', stream: Buffer.from('b') },
    { name: 'c.txt', stream: Buffer.from('c') },
  ].map(e => ({ ...e, stream: new Uint8Array(e.stream) }));

  await assert.rejects(
    () => read(zipStream(iterate(entries), null, { maxEntries: 2 })),
    /entry limit reached \(2\)/,
  );
});

test('exceeding the size ceiling aborts the response instead of wrapping the offsets', async () => {
  const entries = iterate([
    { name: 'a.bin', stream: new Uint8Array(100) },
    { name: 'b.bin', stream: new Uint8Array(100) },
  ]);
  // First entry: 30 + 5 name + 100 + 16 = 151 bytes. A 200-byte ceiling
  // admits it and refuses the second.
  await assert.rejects(
    () => read(zipStream(entries, null, { maxTotalBytes: 200 })),
    /size limit reached \(200 bytes, no Zip64\)/,
  );
});

test('a ceiling that is not exceeded changes nothing', async () => {
  const zip = await read(zipStream(iterate([
    { name: 'a.bin', stream: new Uint8Array(100) },
  ]), null, { maxEntries: 1, maxTotalBytes: 151 }));
  const dir = extractTo(zip);
  assert.deepEqual(readdirSync(dir).filter(n => n !== 't.zip'), ['a.bin']);
  assert.equal(readFileSync(join(dir, 'a.bin')).length, 100);
});

// ------------------------------------------------ the B2 subrequest budget
//
// Cloudflare's free plan allows 50 subrequests per request, so the number of
// outbound fetches an export makes is a correctness property, not a
// performance one: exceed it and the response dies mid-body, handing the user
// a ZIP that downloaded "successfully" and is missing most of the building.
// Uncached, every document cost two fetches (authorize + download) instead of
// one. These tests count them.

// The auth cache is keyed on the DECRYPTED credentials, so tests that must
// not share a cache entry have to differ in the plaintext key, not merely in
// the SESSION_SECRET that encrypts it.
async function b2Env(keyIdPlain, secret = 'b2-cache-test-secret') {
  const keyId = await encryptString(keyIdPlain, secret);
  const appKey = await encryptString(`app-key-for-${keyIdPlain}`, secret);
  const settings = {
    b2_key_id_enc: keyId.ciphertext, b2_key_id_iv: keyId.iv,
    b2_application_key_enc: appKey.ciphertext, b2_application_key_iv: appKey.iv,
    b2_bucket_name: 'vaad-docs', b2_endpoint: '',
  };
  // `reads` counts how many times the settings row is fetched from D1 — a
  // per-document read is a per-document subrequest.
  const db = {
    reads: 0,
    prepare() {
      return {
        bind() { return this; },
        async all() {
          db.reads++;
          return { results: Object.entries(settings).map(([key, value]) => ({ key, value })) };
        },
        async first() { return null; },
        async run() { return { success: true }; },
      };
    },
  };
  return { SESSION_SECRET: secret, DB: db };
}

// Stands in for the network. Returns the URLs that were hit, in order.
function stubFetch({ unauthorizedFirst = false } = {}) {
  const calls = [];
  let served = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (String(url).includes('b2_authorize_account')) {
      return new Response(JSON.stringify({
        accountId: 'acct', authorizationToken: `tok-${++served}`,
        apiInfo: { storageApi: { apiUrl: 'https://api.test', downloadUrl: 'https://dl.test', bucketId: 'b-1', bucketName: 'vaad-docs' } },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (unauthorizedFirst && init?.headers?.Authorization === 'tok-1') {
      return new Response('expired_auth_token', { status: 401 });
    }
    return new Response('pdf bytes', { status: 200, headers: { 'content-type': 'application/pdf', 'content-length': '9' } });
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

test('one authorize serves a whole chunk — 1 + N fetches, not 2N', async () => {
  const env = await b2Env(`key-bulk-${Math.random()}`); // its own cache entry
  const { calls, restore } = stubFetch();
  const started = performance.now();
  try {
    for (let i = 0; i < 40; i++) await b2Get(env, `file-${i}|docs/doc-${i}.pdf`);
  } finally { restore(); }
  const elapsed = performance.now() - started;

  const auths = calls.filter(u => u.includes('b2_authorize_account')).length;
  const downloads = calls.length - auths;
  assert.equal(downloads, 40, 'one download per document');
  assert.equal(auths, 1, 'the token is reused across the chunk');
  // 41 of the free plan's 50, with room for the retry path below.
  assert.equal(calls.length, 41);

  // CPU, not just subrequests. loadConfig derives an AES key from
  // SESSION_SECRET with PBKDF2 at 100k iterations, twice; uncached that was
  // ~25 ms per document, about a second for this loop, which on the free plan
  // is enough to kill the response mid-body. The bound is ~10x the cached
  // cost, so it catches the regression without being timing-sensitive.
  assert.ok(elapsed < 400, `40 documents took ${elapsed.toFixed(0)} ms; the credentials are being re-derived per document`);
});

test('the settings row is read once per chunk, not once per document', async () => {
  const env = await b2Env(`key-reads-${Math.random()}`);
  const { restore } = stubFetch();
  try {
    for (let i = 0; i < 40; i++) await b2Get(env, `file-${i}|docs/doc-${i}.pdf`);
  } finally { restore(); }
  assert.equal(env.DB.reads, 1, '40 documents, one settings read');
});

test('the settings reuse window expires, so a credential change is picked up', async (t) => {
  // Reuse is bounded on purpose: unbounded, a B2 key changed in Settings
  // would never reach the download path for the life of the isolate.
  const env = await b2Env(`key-window-${Math.random()}`);
  const { restore } = stubFetch();
  try {
    await b2Get(env, 'f|a.pdf');
    await b2Get(env, 'f|b.pdf');
    assert.equal(env.DB.reads, 1, 'reused inside the window');

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 20_000 });
    await b2Get(env, 'f|c.pdf');
    assert.equal(env.DB.reads, 2, 'read again once the window lapsed');
  } finally {
    t.mock.timers.reset();
    restore();
  }
});

test('the settings row read for one database is never served for another', async () => {
  // Two deployments (or a changed settings row) must not share a cached read.
  // If they did, the second would silently use the first\'s credentials.
  const a = await b2Env(`key-dbA-${Math.random()}`);
  const b = await b2Env(`key-dbB-${Math.random()}`);
  const { calls, restore } = stubFetch();
  try {
    await b2Get(a, 'f|a.pdf');
    await b2Get(b, 'f|b.pdf');
  } finally { restore(); }
  assert.equal(a.DB.reads, 1);
  assert.equal(b.DB.reads, 1, 'the second database did its own read');
  // Different credentials => a separate authorize, not the other one's token.
  assert.equal(calls.filter(u => u.includes('b2_authorize_account')).length, 2);
});

test('a token B2 rejects is refreshed once rather than losing the document', async () => {
  const env = await b2Env(`key-stale-${Math.random()}`);
  const { calls, restore } = stubFetch({ unauthorizedFirst: true });
  let res;
  try {
    res = await b2Get(env, 'file-1|docs/doc-1.pdf');
  } finally { restore(); }

  assert.equal(res.status, 200, 'the document is returned, not reported missing');
  assert.deepEqual(
    calls.map(u => (u.includes('b2_authorize_account') ? 'auth' : 'download')),
    ['auth', 'download', 'auth', 'download'],
    'stale token -> re-authorize -> retry, once',
  );
});

test('changing the B2 credentials does not serve a token minted for the old key', async () => {
  const { calls, restore } = stubFetch();
  try {
    await b2Get(await b2Env(`key-old-${Math.random()}`), 'f|a.pdf');
    await b2Get(await b2Env(`key-new-${Math.random()}`), 'f|b.pdf');
  } finally { restore(); }
  // Different credentials decrypt to different key material, so each gets its
  // own authorize rather than inheriting the other's token.
  assert.equal(calls.filter(u => u.includes('b2_authorize_account')).length, 2);
});


// ------------------------------------- chunk boundaries and real backends

test('the same display name in two chunks does not overwrite on restore', async () => {
  // The failure this guards: extract both archives of one backup into a single
  // directory and, without the range folder, the second copy silently replaces
  // the first — during a restore, when nobody is checking.
  const docs = manyDocs(70);
  docs[0].name = 'הצעת מחיר שטראוס.pdf';   // chunk 1
  docs[44].name = 'הצעת מחיר שטראוס.pdf';  // chunk 2

  const dir = mkdtempSync(join(tmpdir(), 'zt-merge-'));
  for (const from of [0, 40]) {
    const { res } = await callExport({ docs, query: `?from=${from}` });
    const zip = join(dir, `chunk-${from}.zip`);
    writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    execFileSync('unzip', ['-t', zip]);
    execFileSync('unzip', ['-o', '-q', zip, '-d', dir]); // same directory, on purpose
  }

  assert.deepEqual(
    readdirSync(dir).filter(n => !n.endsWith('.zip')).sort(),
    ['001-040', '041-070'],
    'each archive keeps to its own folder',
  );
  assert.deepEqual(readFileSync(join(dir, '001-040', 'הצעת מחיר שטראוס.pdf')), Buffer.from('contents of doc-1'));
  assert.deepEqual(readFileSync(join(dir, '041-070', 'הצעת מחיר שטראוס.pdf')), Buffer.from('contents of doc-45'));
});

// B2 settings, encrypted the way the real table holds them.
async function b2SettingsFor(secret) {
  const keyId = await encryptString('export-key-id', secret);
  const appKey = await encryptString('export-app-key', secret);
  return {
    b2_key_id_enc: keyId.ciphertext, b2_key_id_iv: keyId.iv,
    b2_application_key_enc: appKey.ciphertext, b2_application_key_iv: appKey.iv,
    b2_bucket_name: 'vaad-docs', b2_endpoint: '',
  };
}

test('a B2 chunk — the backend production uses — costs 6 D1 and 41 fetches', async () => {
  // The d1-backed test below exercises a path where readSettings never runs.
  // This one drives the backend all 70 production documents actually sit on,
  // so the budget in export-documents.js is measured, not asserted.
  const docs = manyDocs(40).map(d => ({ ...d, storage: 'b2' }));
  const b2Settings = await b2SettingsFor(SECRET);
  const { calls, restore } = stubFetch();
  let db;
  try {
    const out = await callExport({ docs, b2Settings });
    db = out.db;
    await out.res.arrayBuffer();
  } finally { restore(); }

  const auths = calls.filter(u => u.includes('b2_authorize_account')).length;
  assert.equal(auths, 1, 'one authorize for the chunk');
  assert.equal(calls.length - auths, 40, 'one download fetch per document');

  // 5 export queries + the B2 settings read. No blob reads: B2 downloads are
  // fetches, and resolveDocStorage never runs.
  const kinds = db.statements.map(st => st.sql.replace(/\s+/g, ' ').trim()).map(sql => (
    /FROM sessions s/i.test(sql) ? 'load session'
      : /UPDATE sessions SET last_seen_at/i.test(sql) ? 'touch session'
        : /COUNT\(\*\)/i.test(sql) ? 'count documents'
          : /LIMIT \? OFFSET \?/i.test(sql) ? 'list chunk'
            : /INSERT INTO audit_log/i.test(sql) ? 'audit'
              : /FROM settings WHERE key IN/i.test(sql) ? 'b2 settings'
                : `UNEXPECTED: ${sql.slice(0, 70)}`
  ));
  // The audit row is written before the stream starts (a D1 write after the
  // response has begun is unreliable), so it precedes the settings read.
  assert.deepEqual(kinds, ['load session', 'touch session', 'count documents', 'list chunk', 'audit', 'b2 settings']);

  // The figure the comment claims: 6 D1 + 41 fetches = 47, plus 2 held back
  // for a stale-token retry = 49 of 50.
  assert.equal(db.statements.length + calls.length + 2, 49);
});

test('a chunk of Drive documents is trimmed to what Drive actually costs', async () => {
  // getAccessToken is uncached: a D1 read, a PBKDF2 decrypt and a token
  // refresh per document, on top of the download. At 3 subrequests each only
  // 13 fit, so asking for 40 must yield 13 — not 40 and a dead response.
  const docs = manyDocs(70).map(d => ({ ...d, storage: 'drive' }));
  const { res } = await callExport({ docs, query: '?count=40' });

  assert.equal(res.headers.get('x-export-next-from'), '13', 'the walk resumes where the trim stopped');
  assert.match(res.headers.get('content-disposition'), /-001-013-of-070\.zip/);
  // 9 fixed + 13 x 3 = 48, inside 50; a 14th would make 51.
  assert.ok(9 + 13 * 3 <= 50 && 9 + 14 * 3 > 50, 'the trim lands on the real ceiling');
});

test('an unrecognised backend is charged the dearest rate, not nothing', async () => {
  // A provider this code does not know about could cost anything, so it must
  // be assumed expensive. Charged as free, a chunk of 40 would be served and
  // the response would die mid-body.
  const docs = manyDocs(70).map(d => ({ ...d, storage: 'nonsense-provider' }));
  const { res } = await callExport({ docs, query: '?count=40' });
  assert.equal(res.headers.get('x-export-next-from'), '13', 'trimmed like Drive');

  // And the walk still advances when only one document is asked for.
  const one = await callExport({ docs, query: '?count=1' });
  assert.equal(one.res.headers.get('x-export-next-from'), '1');
});

const APPROX = /מספר החלקים משוער/;
async function manifestOf(opts, folder) {
  const { res } = await callExport(opts);
  const root = extractTo(Buffer.from(await res.arrayBuffer()));
  return readFileSync(join(root, folder, 'MANIFEST.txt'), 'utf8');
}

test('manifest hedges the part count only when trimming made it an estimate', async () => {
  const drive = manyDocs(70).map(d => ({ ...d, storage: 'drive' }));
  assert.match(await manifestOf({ docs: drive, query: '?count=40' }, '001-013'), APPROX, 'trimmed chunk is hedged');
  // A later chunk that fits untrimmed still follows a trimmed one (from is off the count grid).
  assert.match(await manifestOf({ docs: manyDocs(30), query: '?from=13&count=10' }, '014-023'), APPROX, 'off-grid chunk is hedged');
  // Untrimmed, grid-aligned: the count is exact and must not be hedged.
  const exact = await manifestOf({ docs: manyDocs(5), query: '?count=2' }, '001-002');
  assert.match(exact, /חלק 1 מתוך 3/);
  assert.doesNotMatch(exact, APPROX);
});
