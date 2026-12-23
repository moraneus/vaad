import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planChunks, partsCount, totalFromDisposition, filenameFromDisposition,
  readWalkState, isMasterSession, CHUNK_SIZE,
} from '../public/assets/js/doc-export.js';

test('chunk size matches the handler cap', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../functions/api/admin/export-documents.js', import.meta.url), 'utf8');
  assert.equal(Number(/const MAX_COUNT = (\d+)/.exec(src)[1]), CHUNK_SIZE);
});

test('70 documents is two chunks, 40 then 30', () => {
  assert.deepEqual(planChunks(70), [{ from: 0, count: 40 }, { from: 40, count: 30 }]);
});
test('exactly 40 is one chunk, 41 is two, 80 is two, 81 is three', () => {
  assert.equal(partsCount(40), 1);
  assert.deepEqual(planChunks(41), [{ from: 0, count: 40 }, { from: 40, count: 1 }]);
  assert.equal(partsCount(80), 2);
  assert.equal(partsCount(81), 3);
});
test('0 and nonsense yield no chunks', () => {
  for (const v of [0, -5, NaN, null, undefined, 'x']) assert.deepEqual(planChunks(v), []);
});

const hdr = (o) => (n) => o[n.toLowerCase()] ?? null;

test('filename and total come from content-disposition, UTF-8 form preferred', () => {
  const cd = `attachment; filename="vaad-documents-2026-12-23-001-040-of-070.zip"; filename*=UTF-8''vaad-documents-2026-12-23-001-040-of-070.zip`;
  assert.equal(totalFromDisposition(cd), 70);
  assert.equal(filenameFromDisposition(cd), 'vaad-documents-2026-12-23-001-040-of-070.zip');
  assert.equal(totalFromDisposition('attachment; filename="x-empty-of-000.zip"'), 0);
  assert.equal(totalFromDisposition(null), null);
});

test('walk state reads the handler headers', () => {
  const first = readWalkState(hdr({ 'x-export-total': '70', 'x-export-chunk': '1/2', 'x-export-next-from': '40' }));
  assert.deepEqual(first, { total: 70, index: 1, parts: 2, nextFrom: 40, nextFromInvalid: false });
  const last = readWalkState(hdr({ 'x-export-total': '70', 'x-export-chunk': '2/2' }));
  assert.equal(last.nextFrom, null);
});
test('walk state falls back to the filename when headers are missing', () => {
  const s = readWalkState(hdr({ 'content-disposition': 'attachment; filename="a-001-040-of-070.zip"' }));
  assert.equal(s.total, 70);
  assert.equal(s.parts, 2);
  assert.equal(s.nextFrom, null);
});

test('only the master admin session qualifies', () => {
  assert.equal(isMasterSession({ role: 'admin', apartmentId: null, ownerId: null, userKind: 'tenant' }), true);
  assert.equal(isMasterSession({ role: 'admin', apartmentId: 'a1' }), false);
  assert.equal(isMasterSession({ role: 'admin', ownerId: 'o1' }), false);
  assert.equal(isMasterSession({ role: 'admin', userKind: 'owner' }), false);
  assert.equal(isMasterSession({ role: 'tenant' }), false);
  assert.equal(isMasterSession(null), false);
});

// ---- walkExport -----------------------------------------------------------
import { walkExport } from '../public/assets/js/doc-export.js';

// A fake server holding `total` documents, 40 per chunk. `mutate(from, headers)`
// lets a test damage the headers of a given response.
const fakeServer = (total, mutate = () => {}) => {
  const calls = [];
  const fetchChunk = async (from) => {
    calls.push(from);
    const n = Math.ceil(total / 40), i = Math.floor(from / 40) + 1;
    const h = { 'x-export-total': String(total), 'x-export-chunk': `${i}/${n}` };
    if (from + 40 < total) h['x-export-next-from'] = String(from + 40);
    mutate(from, h);
    return { get: (k) => h[k.toLowerCase()] ?? null, blob: `blob${i}`, filename: `part-${i}.zip` };
  };
  return { fetchChunk, calls };
};
const run = (srv) => {
  const saves = [];
  return { saves, p: walkExport({ fetchChunk: srv.fetchChunk, save: (b, f) => saves.push(f) }) };
};

test('walk: 70 documents saves exactly 2 parts', async () => {
  const srv = fakeServer(70); const r = run(srv);
  assert.deepEqual(await r.p, { saved: 2, empty: false });
  assert.deepEqual(r.saves, ['part-1.zip', 'part-2.zip']);
  assert.deepEqual(srv.calls, [0, 40]);
});
test('walk: 40 documents is one part, 0 saves nothing', async () => {
  assert.equal((await run(fakeServer(40)).p).saved, 1);
  const r = run(fakeServer(0)); const out = await r.p;
  assert.equal(out.empty, true); assert.deepEqual(r.saves, []);
});
test('walk: a missing next-offset on a non-final chunk is an error, not success', async () => {
  const r = run(fakeServer(70, (from, h) => { delete h['x-export-next-from']; }));
  await assert.rejects(r.p, (e) => /next/i.test(e.message) && e.saved === 1);
});
test('walk: an empty or malformed next-offset is an error', async () => {
  for (const bad of ['abc', '']) {
    const r = run(fakeServer(70, (from, h) => { h['x-export-next-from'] = bad; }));
    await assert.rejects(r.p, (e) => /next/i.test(e.message), `value ${JSON.stringify(bad)}`);
  }
});
test('walk: without x-export-chunk, saved count is checked against parts from the total', async () => {
  const strip = (from, h) => { delete h['x-export-chunk']; delete h['x-export-next-from']; };
  await assert.rejects(run(fakeServer(70, strip)).p, (e) => /next/i.test(e.message));
  // a genuinely single-part export with the chunk header absent still succeeds
  assert.equal((await run(fakeServer(30, strip)).p).saved, 1);
});
test('walk: an HTTP failure on part 2 reports one part saved', async () => {
  const srv = fakeServer(70); const ok = srv.fetchChunk;
  const w = walkExport({ fetchChunk: async (f) => { if (f) throw new Error('HTTP 500'); return ok(f); }, save() {} });
  await assert.rejects(w, (e) => e.saved === 1 && e.part === 2);
});

test('isMasterSession agrees with the server isMasterAdmin on every fixture', async () => {
  const { isMasterAdmin } = await import('../functions/lib/guard.js');
  const fixtures = [
    null, undefined, {}, { role: 'tenant' },
    { role: 'admin' },
    { role: 'admin', apartmentId: null, ownerId: null, userKind: 'tenant' },
    { role: 'admin', apartmentId: 'a1' },
    { role: 'admin', apartmentId: null, ownerId: 'o1', userKind: 'owner' },
    { role: 'admin', apartmentId: null, ownerId: null, userKind: 'owner' },
    { role: 'admin', ownerId: 'o1' },
    { role: 'tenant', apartmentId: 'a1' },
  ];
  for (const f of fixtures) assert.equal(isMasterSession(f), isMasterAdmin(f), JSON.stringify(f));
});
