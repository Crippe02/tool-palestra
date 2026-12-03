import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseRemote, fetchAllPages } from './supabaseRemote';
import { FakeSupabase, USER_A, USER_B } from './fakeSupabase';
import { TABLES } from './localStore';
import type { TableName } from '../domain/types';

const SAMPLE: Record<TableName, object> = {
  exercises: { day: 'push', id: 'panca', name: 'Panca', sets: 3, repMin: 6, repMax: 8, startKg: 60, kind: 'compound', position: 1, active: true, isNew: false, updatedAt: '2026-12-01T10:00:00.000Z' },
  set_logs: { day: 'push', exerciseId: 'panca', cycle: 1, week: 1, kg: 60, reps: '8,8,8', updatedAt: '2026-12-01T10:00:00.000Z' },
  body_logs: { date: '2026-12-01', weightKg: 80, waistCm: null, chestCm: null, armCm: null, thighCm: null, updatedAt: '2026-12-01T10:00:00.000Z' },
  run_logs: { id: 'r1', date: '2026-12-01', type: 'corsa', distanceKm: 5, durationS: 1800, source: 'manual', externalId: null, updatedAt: '2026-12-01T10:00:00.000Z' },
  profile: { id: 'me', currentCycle: 1, currentWeek: 3, baseline: null, updatedAt: '2026-12-01T10:00:00.000Z' },
};

test('senza sessione valida il remoto fallisce invece di restituire zero righe', async () => {
  const from = vi.fn();
  const client = { auth: { getSession: async () => ({ data: { session: null } }) }, from } as unknown as SupabaseClient;
  const remote = createSupabaseRemote(client, USER_A);
  await expect(remote.pullSince('set_logs', null)).rejects.toThrow();
  await expect(remote.upsert('set_logs', [{}])).rejects.toThrow();
  expect(from).not.toHaveBeenCalled();
});

test('scarica tutte le pagine, non solo le prime 1000 righe', async () => {
  const all = Array.from({ length: 2500 }, (_, i) => ({ i }));
  const rows = await fetchAllPages(async (from, to) => all.slice(from, to + 1), 1000);
  expect(rows).toHaveLength(2500);
});

// U4
test('U4 ogni riga inviata, in tutte e 5 le tabelle, porta user_id del proprietario', async () => {
  const fs = new FakeSupabase();
  fs.sessionUserId = USER_A;
  const remote = createSupabaseRemote(fs.client(), USER_A);
  for (const t of TABLES) await remote.upsert(t, [{ ...SAMPLE[t], user_id: USER_B }]); // un campo estraneo viene sovrascritto
  const sent = fs.requests.filter((r) => r.op === 'upsert').flatMap((r) => r.rows ?? []);
  expect(sent).toHaveLength(5);
  expect(sent.every((r) => r.user_id === USER_A)).toBe(true);
  for (const t of TABLES) expect(fs.rowsOf(t, USER_A)).toHaveLength(1);
});

// U5
test('U5 sessione di B con archivio di A: nessuna richiesta parte', async () => {
  const fs = new FakeSupabase();
  fs.sessionUserId = USER_B;
  const remote = createSupabaseRemote(fs.client(), USER_A);
  await expect(remote.upsert('set_logs', [SAMPLE.set_logs])).rejects.toThrow(/Proprietario diverso/);
  await expect(remote.pullSince('set_logs', null)).rejects.toThrow(/Proprietario diverso/);
  expect(fs.requests).toHaveLength(0);
});

// U6
test('U6 una riga scaricata di un altro utente fa scartare tutto il lotto', async () => {
  const page = [{ user_id: USER_A, date: '2026-12-01', updated_at: '2026-12-01T10:00:00Z', synced_at: '2026-12-01T10:00:00Z' },
    { user_id: USER_B, date: '2026-12-02', updated_at: '2026-12-02T10:00:00Z', synced_at: '2026-12-02T10:00:00Z' }];
  const q: Record<string, unknown> = {};
  Object.assign(q, { eq: () => q, order: () => q, gte: () => q, range: async () => ({ data: page, error: null }) });
  const client = { auth: { getSession: async () => ({ data: { session: { user: { id: USER_A } } } }) }, from: () => ({ select: () => q }) } as unknown as SupabaseClient;
  await expect(createSupabaseRemote(client, USER_A).pullSince('body_logs', null)).rejects.toThrow(/righe scaricate/);
});

test('il pull filtra per proprietario', async () => {
  const fs = new FakeSupabase();
  fs.sessionUserId = USER_A;
  await createSupabaseRemote(fs.client(), USER_A).pullSince('set_logs', null);
  expect(fs.requests[0]).toMatchObject({ op: 'select', uid: USER_A });
});

test('cambio di sessione dopo una risposta riuscita: esito non attribuibile, errore', async () => {
  const fs = new FakeSupabase();
  fs.sessionUserId = USER_A;
  const client = fs.client();
  const real = client.from.bind(client);
  (client as unknown as { from: unknown }).from = (t: string) => {
    const b = real(t);
    return { ...b, upsert: async (rows: object[], o: { onConflict: string }) => { const r = await b.upsert(rows as never, o as never); fs.sessionUserId = USER_B; return r; } };
  };
  await expect(createSupabaseRemote(client, USER_A).upsert('set_logs', [SAMPLE.set_logs])).rejects.toThrow(/Proprietario diverso/);
  expect(fs.rowsOf('set_logs', USER_B)).toHaveLength(0); // la riga è andata ad A (user_id esplicito), mai a B
});
