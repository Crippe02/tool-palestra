// R-1 / R-2: test avversariali sull'attribuzione dei dati legacy. Obiettivo: nulla di A può essere attribuito a B.
import { canExportLegacy, contentFingerprint, evaluateLegacy, type LegacySnapshot } from './legacyMigration';
import { pendingKey, rowKey, TABLES } from './localStore';
import { fromRemote } from './supabaseRemote';
import type { TableName } from '../domain/types';

type Row = Record<string, unknown>;
const B = '22222222-2222-4222-8222-222222222222';
const A = '11111111-1111-4111-8111-111111111111';

function snap(rows: { t: TableName; row: Row; pending?: boolean }[]): LegacySnapshot {
  const s: LegacySnapshot = { stores: [...TABLES, 'pending', 'meta'], tables: {} as LegacySnapshot['tables'], pending: [], meta: {} };
  for (const t of TABLES) s.tables[t] = [];
  for (const { t, row, pending } of rows) {
    s.tables[t].push({ key: rowKey(t, row), row });
    if (pending) { const key = pendingKey(t, row); s.pending.push({ key, entry: { key, table: t, row } }); }
  }
  return s;
}
function remoteOf(rows: { t: TableName; row: Row }[]) {
  const out = {} as Record<TableName, Map<string, Row>>;
  for (const t of TABLES) out[t] = new Map();
  for (const { t, row } of rows) out[t].set(rowKey(t, row), row);
  return out;
}
const evalFor = (s: LegacySnapshot, remote: ReturnType<typeof remoteOf>, hint: string = 'none', owner = B) =>
  evaluateLegacy({ snapshot: s, integrityIssues: [], ownerId: owner, serverUserId: owner, hint, remoteRows: remote });

const setLog = (o: Partial<Row> = {}): Row => ({ day: 'push', exerciseId: 'panca-piana', cycle: 1, week: 1, kg: 80, reps: '8,8,8', updatedAt: '2026-11-12T18:00:00.000Z', ...o });
const body = (o: Partial<Row> = {}): Row => ({ date: '2026-11-10', weightKg: 80, waistCm: null, chestCm: null, armCm: null, thighCm: null, updatedAt: '2026-11-10T08:00:00.000Z', ...o });
const exercise = (o: Partial<Row> = {}): Row => ({ day: 'push', id: 'panca-piana', name: 'Panca piana', sets: 3, repMin: 6, repMax: 8, startKg: null, kind: 'compound', position: 1, active: true, isNew: false, updatedAt: '2026-11-01T10:00:00.000Z', ...o });
const profile = (o: Partial<Row> = {}): Row => ({ id: 'me', currentCycle: 1, currentWeek: 2, baseline: null, updatedAt: '2026-11-12T18:01:00.000Z', ...o });
const unsentOfA = { t: 'body_logs' as TableName, row: body({ date: '2026-11-20', weightKg: 81, updatedAt: '2026-11-20T08:00:00.000Z' }), pending: true };

test('scenario della revisione: B con la stessa scheda e la stessa settimana NON riceve i dati di A', () => {
  const s = snap([{ t: 'exercises', row: exercise() }, { t: 'set_logs', row: setLog() }, { t: 'profile', row: profile() }, unsentOfA]);
  const remoteB = remoteOf([{ t: 'exercises', row: exercise({ updatedAt: '2026-11-25T10:00:00.000Z' }) },
    { t: 'set_logs', row: setLog({ kg: 70, updatedAt: '2026-11-26T18:00:00.000Z' }) }, { t: 'profile', row: profile({ updatedAt: '2026-11-26T18:01:00.000Z' }) }]);
  const ev = evalFor(s, remoteB);
  expect(ev.decision).toBe('blocked');
  expect(ev.mismatched).toBe(3);
});

test('1. stessa chiave, contenuto diverso: bloccato', () => {
  const ev = evalFor(snap([{ t: 'set_logs', row: setLog() }, unsentOfA]), remoteOf([{ t: 'set_logs', row: setLog({ kg: 60, updatedAt: '2026-11-13T18:00:00.000Z' }) }]));
  expect(ev).toMatchObject({ decision: 'blocked', mismatched: 1, exact: 0 });
});

test('2. stessa chiave e stesso timestamp, contenuto diverso: bloccato', () => {
  const ev = evalFor(snap([{ t: 'set_logs', row: setLog() }, unsentOfA]), remoteOf([{ t: 'set_logs', row: setLog({ reps: '8,8,7' }) }]));
  expect(ev).toMatchObject({ decision: 'blocked', mismatched: 1, exact: 0 });
});

test('3. schede iniziali identiche (anche nel timestamp): non sono una prova, bloccato', () => {
  const rows = [{ t: 'exercises' as TableName, row: exercise() }, { t: 'exercises' as TableName, row: exercise({ id: 'rematore', name: 'Rematore', position: 2 }) }, { t: 'profile' as TableName, row: profile() }];
  const ev = evalFor(snap([...rows, unsentOfA]), remoteOf(rows));
  expect(ev.exact).toBe(3);
  expect(ev.exactProof).toBe(0);
  expect(ev.decision).toBe('blocked');
  expect(ev.reasons.join(' ')).toMatch(/Nessuna riga personale identica/);
});

test('4. timestamp uguale, carichi e ripetizioni diversi: bloccato', () => {
  const ev = evalFor(snap([{ t: 'set_logs', row: setLog() }, unsentOfA]), remoteOf([{ t: 'set_logs', row: setLog({ kg: 82.5, reps: '6,6,6' }) }]));
  expect(ev.decision).toBe('blocked');
});

test('5a. null o campo opzionale diverso: bloccato', () => {
  const ev = evalFor(snap([{ t: 'body_logs', row: body() }, unsentOfA]), remoteOf([{ t: 'body_logs', row: body({ waistCm: 85 }) }]));
  expect(ev).toMatchObject({ decision: 'blocked', mismatched: 1 });
  const run = { id: 'r1', date: '2026-11-01', type: 'corsa', distanceKm: 5, durationS: 1800, source: 'manual', externalId: null, updatedAt: '2026-11-01T08:00:00.000Z' };
  const ev2 = evalFor(snap([{ t: 'run_logs', row: run }, unsentOfA]), remoteOf([{ t: 'run_logs', row: { ...run, feeling: 'dura' } }]));
  expect(ev2.decision).toBe('blocked');
});

test('5b. campo mancante uguale al default della colonna, o undefined contro null: stesso contenuto', () => {
  const run = { id: 'r1', date: '2026-11-01', type: 'corsa', distanceKm: 5, durationS: 1800, source: 'manual', externalId: null, updatedAt: '2026-11-01T08:00:00.000Z' };
  const remote = { ...run, hidden: false, feeling: null, startTime: null, best5kS: null, best10kS: null };
  expect(contentFingerprint('run_logs', run, remote)).toBe(contentFingerprint('run_logs', remote, run));
  const ev = evalFor(snap([{ t: 'run_logs', row: run }, unsentOfA]), remoteOf([{ t: 'run_logs', row: remote }]), A, A);
  expect(ev).toMatchObject({ decision: 'allowed', exact: 1, exactProof: 1 });
});

test('5c. un campo in più che l\'altra riga non ha conta come differenza', () => {
  expect(contentFingerprint('body_logs', body(), body({ note: 'x' }))).not.toBe(contentFingerprint('body_logs', body({ note: 'x' }), body()));
});

test('6. righe già presenti esattamente nel remoto (formati reali di PostgREST): consentito', () => {
  const localSet = setLog({ kg: 52.5 });
  const localBody = body({ weightKg: 79.4 });
  const localProfile = profile({ baseline: { weightKg: 82, date: '2026-10-01', waistCm: null } });
  // Come arrivano dal server: numeri come stringhe, timestamp con +00:00, jsonb con chiavi in altro ordine, synced_at.
  const remote = remoteOf([
    { t: 'set_logs', row: fromRemote('set_logs', { user_id: A, day: 'push', exercise_id: 'panca-piana', cycle: 1, week: 1, kg: '52.5', reps: '8,8,8', updated_at: '2026-11-12T18:00:00+00:00', synced_at: '2026-11-12T18:00:05+00:00' }) },
    { t: 'body_logs', row: fromRemote('body_logs', { user_id: A, date: '2026-11-10', weight_kg: '79.4', waist_cm: null, chest_cm: null, arm_cm: null, thigh_cm: null, updated_at: '2026-11-10T08:00:00+00:00', synced_at: '2026-11-10T08:00:01+00:00' }) },
    { t: 'profile', row: fromRemote('profile', { user_id: A, id: 'me', current_cycle: 1, current_week: 2, baseline: { waistCm: null, date: '2026-10-01', weightKg: 82 }, updated_at: '2026-11-12T18:01:00+00:00', synced_at: '2026-11-12T18:01:02+00:00' }) },
  ]);
  const ev = evalFor(snap([{ t: 'set_logs', row: localSet }, { t: 'body_logs', row: localBody }, { t: 'profile', row: localProfile }, unsentOfA]), remote, A, A);
  expect(ev).toMatchObject({ decision: 'allowed', exact: 3, exactProof: 2, mismatched: 0, unverified: 0 });
});

test('righe del remoto con chiave doppia o pull non riuscito: bloccato', () => {
  const ev = evaluateLegacy({ snapshot: snap([{ t: 'set_logs', row: setLog() }]), integrityIssues: [], ownerId: A, serverUserId: A, hint: A, remoteRows: null });
  expect(ev.decision).toBe('blocked');
});

test('i motivi del blocco non contengono numeri né contenuti dei dati', () => {
  const ev = evalFor(snap([{ t: 'set_logs', row: setLog() }, { t: 'body_logs', row: body() }, unsentOfA]), remoteOf([{ t: 'set_logs', row: setLog({ kg: 1 }) }]), A, B);
  for (const r of ev.reasons) expect(r).not.toMatch(/\d/);
});

describe('R-2: chi può esportare i dati precedenti', () => {
  const s = snap([{ t: 'set_logs', row: setLog() }, unsentOfA]);
  const exactRemote = remoteOf([{ t: 'set_logs', row: setLog() }]);
  const diffRemote = remoteOf([{ t: 'set_logs', row: setLog({ kg: 70 }) }]);

  test('verifica superata: sì', () => {
    const ev = evalFor(s, exactRemote, A, A);
    expect(canExportLegacy(ev, { ownerId: A, serverUserId: A, hint: A })).toBe(true);
  });
  test('altro account (indizio diverso): no, nemmeno se il contenuto coincide', () => {
    const ev = evalFor(s, exactRemote, A, B);
    expect(ev.decision).toBe('blocked');
    expect(canExportLegacy(ev, { ownerId: B, serverUserId: B, hint: A })).toBe(false);
  });
  test('indizio assente e contenuto diverso: no', () => {
    const ev = evalFor(s, diffRemote, 'none', B);
    expect(canExportLegacy(ev, { ownerId: B, serverUserId: B, hint: 'none' })).toBe(false);
  });
  test('recupero assistito: indizio = utente verificato, nessuna riga mancante, almeno una prova esatta: sì', () => {
    const s2 = snap([{ t: 'set_logs', row: setLog() }, { t: 'body_logs', row: body() }, unsentOfA]);
    const remote = remoteOf([{ t: 'set_logs', row: setLog() }, { t: 'body_logs', row: body({ weightKg: 70 }) }]); // una riga modificata altrove
    const ev = evalFor(s2, remote, A, A);
    expect(ev.decision).toBe('blocked');
    expect(canExportLegacy(ev, { ownerId: A, serverUserId: A, hint: A })).toBe(true);
    expect(canExportLegacy(ev, { ownerId: A, serverUserId: null, hint: A })).toBe(false);
  });
});
