// Integrazione P0: archivi per utente + motore + remoto legato al proprietario + Supabase finto con RLS simulata.
// Il finto NON prova la RLS reale (vedi test R1–R3 in docs/sicurezza).
import { LocalStore, TABLES } from './localStore';
import { EngineStoppedError, SyncEngine } from './sync';
import { createSupabaseRemote } from './supabaseRemote';
import { FakeSupabase } from './fakeSupabase';
import { seedIfEmpty } from './seed';
import { DEFAULT_PROGRAM } from '../domain/program';
import type { Profile, TableName } from '../domain/types';

const uid = () => crypto.randomUUID();

const SAMPLE: Record<TableName, object> = {
  exercises: { day: 'push', id: 'panca-a', name: 'Panca A', sets: 3, repMin: 6, repMax: 8, startKg: 60, kind: 'compound', position: 1, active: true, isNew: false },
  set_logs: { day: 'push', exerciseId: 'panca-a', cycle: 1, week: 1, kg: 61, reps: '8,8,8' },
  body_logs: { date: '2026-12-01', weightKg: 81, waistCm: null, chestCm: null, armCm: null, thighCm: null },
  run_logs: { id: 'run-a', date: '2026-12-01', type: 'corsa', distanceKm: 5, durationS: 1800, source: 'manual', externalId: null },
  profile: { id: 'me', currentCycle: 1, currentWeek: 3, baseline: null },
};

async function engineFor(fs: FakeSupabase, owner: string, online: () => boolean = () => true) {
  const store = await LocalStore.openForUser(owner);
  const engine = new SyncEngine(store, createSupabaseRemote(fs.client(), owner), online);
  await engine.init();
  return engine;
}

async function pendingSnapshot(owner: string) {
  const s = await LocalStore.openForUser(owner);
  const p = (await s.pending()).sort((a, b) => a.key.localeCompare(b.key));
  s.close();
  return JSON.stringify(p);
}

// I1 (principale)
test('I1 A scrive offline, perde la sessione, entra B: B non vede né invia nulla di A', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  let online = false;
  const a = await engineFor(fs, A, () => online);
  for (const t of TABLES) await a.write(t, SAMPLE[t]);
  expect(await a.pendingCount()).toBe(5);
  // A perde la sessione (refresh fallito → SIGNED_OUT), poi entra B sullo stesso dispositivo.
  fs.sessionUserId = null;
  online = true;
  expect(await a.flush()).toEqual({ sent: 0 }); // senza sessione non parte nulla
  fs.sessionUserId = B;
  expect(await a.flush()).toEqual({ sent: 0 }); // con la sessione di B il motore di A rifiuta
  const before = await (async () => { await a.stop(); return pendingSnapshot(A); })();
  const b = await engineFor(fs, B);
  await b.sync();
  for (const t of TABLES) expect(b.rows(t)).toHaveLength(0);
  for (const t of TABLES) expect(fs.rows(t)).toHaveLength(0);
  expect(fs.requests.filter((r) => r.op === 'upsert')).toHaveLength(0);
  await b.stop();
  expect(await pendingSnapshot(A)).toBe(before); // coda di A identica
  expect(JSON.parse(before)).toHaveLength(5);
});

// I2
test('I2 A rientra: la sua coda arriva al suo account, completa', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  const a = await engineFor(fs, A, () => false);
  for (const t of TABLES) await a.write(t, SAMPLE[t]);
  await a.stop();
  fs.sessionUserId = B;
  const b = await engineFor(fs, B);
  await b.sync();
  await b.stop();
  fs.sessionUserId = A;
  const a2 = await engineFor(fs, A);
  expect(await a2.flush()).toEqual({ sent: 5 });
  expect(await a2.pendingCount()).toBe(0);
  for (const t of TABLES) { expect(fs.rowsOf(t, A)).toHaveLength(1); expect(fs.rowsOf(t, B)).toHaveLength(0); }
  for (const t of TABLES) expect(a2.rows(t)).toHaveLength(1);
});

// I3
test('I3 profili isolati: ognuno vede il suo, il remoto di B non viene sovrascritto', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  const a = await engineFor(fs, A);
  await a.write('profile', { ...SAMPLE.profile, currentWeek: 3 });
  await a.flush(); await a.stop();
  fs.sessionUserId = B;
  const b = await engineFor(fs, B);
  await b.write('profile', { ...SAMPLE.profile, currentWeek: 1 });
  await b.flush(); await b.sync();
  expect(b.rows<Profile>('profile')[0].currentWeek).toBe(1);
  expect(fs.rowsOf('profile', B)[0].current_week).toBe(1);
  expect(fs.rowsOf('profile', A)[0].current_week).toBe(3);
  await b.stop();
});

// I4
test('I4 cursori isolati: B scarica anche le sue righe più vecchie del cursore di A', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  // Righe di B arrivate al server prima (da un altro dispositivo).
  fs.sessionUserId = B;
  const other = createSupabaseRemote(fs.client(), B);
  await other.upsert('body_logs', [{ date: '2026-11-01', weightKg: 70, updatedAt: '2026-11-01T08:00:00.000Z' }]);
  await other.upsert('body_logs', [{ date: '2026-11-02', weightKg: 71, updatedAt: '2026-11-02T08:00:00.000Z' }]);
  // A sincronizza dopo: il suo cursore è più avanti.
  fs.sessionUserId = A;
  const a = await engineFor(fs, A);
  await a.write('body_logs', SAMPLE.body_logs);
  await a.sync(); await a.stop();
  fs.sessionUserId = B;
  const b = await engineFor(fs, B);
  await b.sync();
  expect(b.rows('body_logs').map((r) => (r as { date: string }).date).sort()).toEqual(['2026-11-01', '2026-11-02']);
  await b.stop();
});

// I5
test('I5 B nuovo su un dispositivo con i dati di A riceve la scheda iniziale; A non viene toccato', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  const a = await engineFor(fs, A);
  await a.write('exercises', SAMPLE.exercises);
  await a.flush(); await a.stop();
  fs.sessionUserId = B;
  const b = await engineFor(fs, B);
  const { pulled } = await b.sync();
  expect(await seedIfEmpty(b, pulled)).toBe(true);
  expect(b.rows('exercises')).toHaveLength(DEFAULT_PROGRAM.length);
  await b.flush(); await b.stop();
  expect(fs.rowsOf('exercises', A)).toHaveLength(1);
  expect(fs.rowsOf('exercises', B)).toHaveLength(DEFAULT_PROGRAM.length);
});

// I6
test('I6 la sessione cambia tra il controllo e l\'invio: la RLS rifiuta, la coda di A resta', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  const a = await engineFor(fs, A, () => false);
  await a.write('set_logs', SAMPLE.set_logs);
  fs.beforeRequest = () => { fs.sessionUserId = B; }; // il cambio arriva a richiesta già partita
  expect(await a.flush()).toEqual({ sent: 0 });
  expect(await a.pendingCount()).toBe(1);
  expect(fs.rows('set_logs')).toHaveLength(0);
  await a.stop();
});

// I7
test('I7 la sessione cambia durante il pull: righe scartate, niente seed, cursore fermo', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = B;
  await createSupabaseRemote(fs.client(), B).upsert('exercises', [{ ...SAMPLE.exercises, updatedAt: '2026-12-01T00:00:00.000Z' }]);
  fs.sessionUserId = A;
  const a = await engineFor(fs, A);
  fs.beforeRequest = () => { fs.sessionUserId = B; };
  const { pulled } = await a.pull();
  expect(pulled.size).toBe(0);
  expect(await seedIfEmpty(a, pulled)).toBe(false);
  for (const t of TABLES) expect(a.rows(t)).toHaveLength(0);
  await a.stop();
  const s = await LocalStore.openForUser(A);
  for (const t of TABLES) expect(await s.getMeta(`pull:${t}`)).toBeNull();
  s.close();
});

// I8
test('I8 avvio offline con l\'ultimo utente: scritture in coda, poi rete e refresh riuscito: invio ad A', async () => {
  const fs = new FakeSupabase();
  const A = uid();
  fs.sessionUserId = null; // token scaduto offline
  let online = false;
  const a = await engineFor(fs, A, () => online);
  await a.write('body_logs', SAMPLE.body_logs);
  online = true;
  expect((await a.flush()).sent).toBe(0); // ancora senza sessione
  fs.sessionUserId = A; // TOKEN_REFRESHED
  await a.sync();
  expect(fs.rowsOf('body_logs', A)).toHaveLength(1);
  expect(await a.pendingCount()).toBe(0);
  await a.stop();
});

// I11
test('I11 rete assente poi tornata: la coda parte una volta sola', async () => {
  const fs = new FakeSupabase();
  const A = uid();
  fs.sessionUserId = A;
  let online = false;
  const a = await engineFor(fs, A, () => online);
  await a.write('set_logs', SAMPLE.set_logs);
  await a.write('set_logs', { ...SAMPLE.set_logs, week: 2 });
  await a.write('body_logs', SAMPLE.body_logs);
  expect(fs.requests).toHaveLength(0);
  online = true;
  expect(await a.flush()).toEqual({ sent: 3 });
  expect(fs.requests.filter((r) => r.op === 'upsert')).toHaveLength(2); // una richiesta per tabella
  expect(await a.flush()).toEqual({ sent: 0 });
  await a.stop();
});

// I12
test('I12 due schede sullo stesso archivio, cambio account: nessun invio incrociato', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  const tab1 = await engineFor(fs, A, () => false);
  const tab2 = await engineFor(fs, A, () => false);
  await tab1.write('set_logs', SAMPLE.set_logs);
  await tab2.write('body_logs', SAMPLE.body_logs);
  fs.sessionUserId = B; // l'altra scheda è entrata con B: la sessione è condivisa
  expect(await tab1.flush()).toEqual({ sent: 0 });
  expect(await tab2.flush()).toEqual({ sent: 0 });
  expect(fs.requests).toHaveLength(0);
  await tab1.stop(); await tab2.stop();
  expect(JSON.parse(await pendingSnapshot(A))).toHaveLength(2);
});

// U7
test('U7 stop durante il flush: nessuna scrittura locale dopo lo stop, la coda resta, write rifiuta', async () => {
  const fs = new FakeSupabase();
  const A = uid();
  fs.sessionUserId = A;
  const store = await LocalStore.openForUser(A);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const real = createSupabaseRemote(fs.client(), A);
  const slow = { upsert: async (t: TableName, rows: object[]) => { await gate; return real.upsert(t, rows); }, pullSince: real.pullSince };
  const e = new SyncEngine(store, slow, () => false);
  await e.init();
  await e.write('set_logs', SAMPLE.set_logs);
  const flushing = e.flush();
  const stopping = e.stop();
  release();
  await flushing; await stopping;
  expect(store.isClosed).toBe(true);
  await expect(e.write('set_logs', SAMPLE.set_logs)).rejects.toBeInstanceOf(EngineStoppedError);
  expect(JSON.parse(await pendingSnapshot(A))).toHaveLength(1); // non tolta dalla coda: il reinvio è idempotente
});

test('voci in coda di un altro proprietario nello stesso archivio non partono mai', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = A;
  const store = await LocalStore.openForUser(A);
  // Voce estranea inserita a mano (simula un difetto): ownerId B.
  await (store as unknown as { live(): { put(s: string, v: unknown, k: string): Promise<unknown> } }).live()
    .put('pending', { key: 'set_logs:x', table: 'set_logs', row: { ...SAMPLE.set_logs, week: 9 }, ownerId: B }, 'set_logs:x');
  const e = new SyncEngine(store, createSupabaseRemote(fs.client(), A), () => true);
  await e.init();
  expect(await e.flush()).toEqual({ sent: 0 });
  expect(e.foreignPending).toBe(1);
  expect(fs.requests).toHaveLength(0);
  await e.stop();
});

test('R-5 gli errori di invio e scaricamento vengono registrati (memoria e archivio), senza righe di dati', async () => {
  const fs = new FakeSupabase();
  const A = uid(); const B = uid();
  fs.sessionUserId = B; // sessione di un altro account
  const a = await engineFor(fs, A);
  await a.write('body_logs', SAMPLE.body_logs);
  await a.flush();
  await a.pull();
  const errs = a.getErrors();
  expect(errs.some((e) => e.scope === 'flush' && e.table === 'body_logs' && /Proprietario diverso/.test(e.message))).toBe(true);
  expect(errs.some((e) => e.scope === 'pull')).toBe(true);
  expect(JSON.stringify(errs)).not.toMatch(/81/); // nessun contenuto delle righe
  await a.stop();
  const s = await LocalStore.openForUser(A);
  expect(JSON.parse((await s.getMeta('errorLog'))!).length).toBeGreaterThan(0);
  s.close();
});
