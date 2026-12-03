import { IDBFactory } from 'fake-indexeddb';
import { LocalStore, pendingKey, rowKey } from './localStore';
import { createSupabaseRemote } from './supabaseRemote';
import { FakeSupabase } from './fakeSupabase';
import { LEGACY_HINT_KEY } from './authGate';
import {
  LEGACY_DB, LegacyChangedError, backupJson, checkIntegrity, checkLegacy, evaluateLegacy, fetchRemoteIndex,
  importLegacy, openLegacyIfExists, readLegacy, readLegacyState, rehashLegacy, snapshotHash,
} from './legacyMigration';
import type { TableName } from '../domain/types';

const uid = () => crypto.randomUUID();
type Row = Record<string, unknown>;

// Node 26 espone un localStorage globale non utilizzabile senza file: nei test uno in memoria.
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, String(v)); },
  removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(),
});

/** Costruisce un vecchio archivio come lo scriveva la versione precedente (nome fisso, senza proprietario). */
async function makeLegacy(factory: IDBFactory, rows: { table: TableName; row: Row; pending?: boolean }[]) {
  const db = await new Promise<IDBDatabase>((res) => {
    const r = factory.open(LEGACY_DB, 1);
    r.onupgradeneeded = () => { for (const t of ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile', 'pending', 'meta']) r.result.createObjectStore(t); };
    r.onsuccess = () => res(r.result);
  });
  const tx = db.transaction(['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile', 'pending', 'meta'], 'readwrite');
  for (const { table, row, pending } of rows) {
    tx.objectStore(table).put(row, rowKey(table, row));
    if (pending) { const key = pendingKey(table, row); tx.objectStore('pending').put({ key, table, row }, key); }
  }
  tx.objectStore('meta').put('2026-11-20T10:00:00.000Z', 'lastSync');
  await new Promise((r) => { tx.oncomplete = r; });
  db.close();
}

const synced = (date: string, kg: number): { table: TableName; row: Row } =>
  ({ table: 'body_logs', row: { date, weightKg: kg, waistCm: null, chestCm: null, armCm: null, thighCm: null, updatedAt: `${date}T08:00:00.000Z` } });
const unsent = (week: number): { table: TableName; row: Row; pending: true } =>
  ({ table: 'set_logs', row: { day: 'push', exerciseId: 'panca', cycle: 1, week, kg: 60 + week, reps: '8,8,8', updatedAt: `2026-11-2${week}T18:00:00.000Z` }, pending: true });

/** Scenario: A ha 2 righe sincronizzate (presenti nel suo remoto) e 3 modifiche mai inviate. */
async function scenario(opts: { hint?: string | 'owner' | 'none'; extraUnsynced?: boolean; onlyPending?: boolean } = {}) {
  const factory = new IDBFactory();
  const fs = new FakeSupabase();
  const A = uid();
  fs.sessionUserId = A;
  const remote = createSupabaseRemote(fs.client(), A);
  const s1 = synced('2026-11-01', 80); const s2 = synced('2026-11-02', 79.5);
  if (!opts.onlyPending) await remote.upsert('body_logs', [s1.row, s2.row]);
  const rows = [...(opts.onlyPending ? [] : [s1, s2]), unsent(1), unsent(2), unsent(3)];
  if (opts.extraUnsynced) rows.push(synced('2026-10-15', 90)); // non presente nel remoto di A
  await makeLegacy(factory, rows);
  const hint = opts.hint === undefined || opts.hint === 'owner' ? A : opts.hint;
  localStorage.setItem(LEGACY_HINT_KEY, hint);
  const store = await LocalStore.openForUser(A);
  const db = (await openLegacyIfExists(factory))!;
  const snapshot = await readLegacy(db); db.close();
  const h0 = await snapshotHash(snapshot);
  const ev = evaluateLegacy({ snapshot, integrityIssues: checkIntegrity(snapshot), ownerId: A, serverUserId: A, hint, remoteRows: await fetchRemoteIndex(remote) });
  return { factory, fs, A, store, snapshot, h0, ev };
}

const opts = (factory: IDBFactory) => ({ backupSha256: 'abc', attestedAt: '2026-12-03T10:00:00.000Z', rehash: () => rehashLegacy(factory) });

afterEach(() => localStorage.clear());

// M1
test('M1 migrazione felice: 3/3 modifiche copiate, vecchio archivio intatto, stato done', async () => {
  const { factory, store, snapshot, h0, ev } = await scenario();
  expect(ev.decision).toBe('allowed');
  const r = await importLegacy(store, snapshot, h0, ev, opts(factory));
  expect(r).toEqual({ imported: 3, keptNewer: 0 });
  const pending = await store.pending();
  expect(pending).toHaveLength(3);
  expect(pending.every((p) => p.ownerId === store.ownerId)).toBe(true);
  expect(await rehashLegacy(factory)).toBe(h0);
  expect((await readLegacyState(store))?.state).toBe('done');
  expect(await checkLegacy(store, factory)).toEqual({ kind: 'done' });
  store.close();
});

// M2
test('M2 rieseguita: nessuna differenza, nessun doppione', async () => {
  const { factory, store, snapshot, h0, ev } = await scenario();
  await importLegacy(store, snapshot, h0, ev, opts(factory));
  const first = JSON.stringify((await store.pending()).sort((a, b) => a.key.localeCompare(b.key)));
  await importLegacy(store, snapshot, h0, ev, opts(factory));
  expect(JSON.stringify((await store.pending()).sort((a, b) => a.key.localeCompare(b.key)))).toBe(first);
  expect(await store.all('set_logs')).toHaveLength(3);
  store.close();
});

// M3
test('M3 interruzione durante la copia, poi ripresa: completa come M1', async () => {
  const { factory, store, snapshot, h0, ev } = await scenario();
  const real = store.enqueue.bind(store);
  let calls = 0;
  store.enqueue = async (t, row) => { if (++calls === 2) throw new Error('interrotto'); return real(t, row); };
  await expect(importLegacy(store, snapshot, h0, ev, opts(factory))).rejects.toThrow('interrotto');
  expect((await readLegacyState(store))?.state).toBe('copying');
  store.enqueue = real;
  expect(await importLegacy(store, snapshot, h0, ev, opts(factory))).toEqual({ imported: 3, keptNewer: 0 });
  expect(await store.pending()).toHaveLength(3);
  expect((await readLegacyState(store))?.state).toBe('done');
  store.close();
});

// M4
test.each([
  ['riga sincronizzata assente dal remoto', { extraUnsynced: true }, /non si trovano nel tuo account/],
  ['indizio di un altro utente', { hint: '22222222-2222-4222-8222-222222222222' }, /era un altro account/],
  ['prova vuota senza indizio', { hint: 'none', onlyPending: true }, /Nessuna riga personale identica/],
] as const)('M4 blocco: %s', async (_name, o, reason) => {
  const { factory, store, snapshot, h0, ev } = await scenario(o);
  expect(ev.decision).toBe('blocked');
  expect(ev.reasons.join(' ')).toMatch(reason);
  await expect(importLegacy(store, snapshot, h0, ev, opts(factory))).rejects.toThrow(/non autorizzata/);
  expect(await store.pending()).toHaveLength(0);
  expect(await rehashLegacy(factory)).toBe(h0);
  expect((await checkLegacy(store, factory)).kind).toBe('quarantine');
  store.close();
});

test('M4 blocco: identità non verificata dal server o scaricamento fallito', async () => {
  const { snapshot, A } = await scenario();
  const base = { snapshot, integrityIssues: [], ownerId: A, hint: A };
  expect(evaluateLegacy({ ...base, serverUserId: null, remoteRows: null }).reasons.join(' ')).toMatch(/Identità non verificata.*Scaricamento completo/);
});

// M5
test('M5 il vecchio archivio cambia durante la procedura: niente done, si torna a checked', async () => {
  const { store, snapshot, h0, ev } = await scenario();
  await expect(importLegacy(store, snapshot, h0, ev, { backupSha256: 'abc', attestedAt: 'x', rehash: async () => 'diverso' }))
    .rejects.toBeInstanceOf(LegacyChangedError);
  expect((await readLegacyState(store))?.state).toBe('checked');
  store.close();
});

// M6
test('M6 il backup contiene tutto l\'archivio e l\'impronta corrisponde', async () => {
  const { snapshot, h0, store } = await scenario();
  const parsed = JSON.parse(backupJson(snapshot, h0, 'hint'));
  expect(parsed.sha256).toBe(h0);
  expect(parsed.archive.pending).toHaveLength(3);
  expect(parsed.archive.tables.body_logs).toHaveLength(2);
  expect(parsed.archive.meta.lastSync).toBe('2026-11-20T10:00:00.000Z');
  expect(await snapshotHash(parsed.archive)).toBe(h0);
  store.close();
});

test('senza backup o senza conferma non si importa', async () => {
  const { factory, store, snapshot, h0, ev } = await scenario();
  await expect(importLegacy(store, snapshot, h0, ev, { ...opts(factory), backupSha256: '' })).rejects.toThrow(/backup/);
  await expect(importLegacy(store, snapshot, h0, ev, { ...opts(factory), attestedAt: '' })).rejects.toThrow(/conferma/);
  store.close();
});

test('una modifica più recente già presente nell\'archivio nuovo vince su quella vecchia', async () => {
  const { factory, store, snapshot, h0, ev } = await scenario();
  const newer = { ...unsent(1).row, kg: 99, updatedAt: '2026-12-02T18:00:00.000Z' };
  await store.put('set_logs', newer); await store.enqueue('set_logs', newer);
  expect(await importLegacy(store, snapshot, h0, ev, opts(factory))).toEqual({ imported: 2, keptNewer: 1 });
  expect((await store.pendingEntry(pendingKey('set_logs', newer)))?.row.kg).toBe(99);
  store.close();
});

test('archivio vecchio assente o vuoto: nessuna quarantena', async () => {
  const store = await LocalStore.openForUser(uid());
  expect(await checkLegacy(store, new IDBFactory())).toEqual({ kind: 'absent' });
  const f = new IDBFactory();
  await makeLegacy(f, []);
  expect(await checkLegacy(store, f)).toEqual({ kind: 'done' });
  store.close();
});
