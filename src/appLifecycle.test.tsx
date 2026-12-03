// Ciclo di vita dell'app con Supabase finto: uscita forzata, accesso di un altro account, token rinnovato.
import { render, screen, waitFor, cleanup } from '@testing-library/react';

import type { FakeSupabase } from './data/fakeSupabase';
import { LocalStore, TABLES } from './data/localStore';
import { SyncEngine } from './data/sync';
import { createSupabaseRemote } from './data/supabaseRemote';

vi.mock('./data/supabaseClient', async () => {
  const { FakeSupabase } = await import('./data/fakeSupabase');
  const fs = new FakeSupabase();
  (globalThis as { __fs?: FakeSupabase }).__fs = fs;
  return { supabase: fs.client() };
});

const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, String(v)); },
  removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(),
});

const { default: App } = await import('./App');
const fs = (globalThis as { __fs?: FakeSupabase }).__fs!;

async function writeOffline(owner: string) {
  const store = await LocalStore.openForUser(owner);
  const e = new SyncEngine(store, createSupabaseRemote(fs.client(), owner), () => false);
  await e.init();
  await e.write('body_logs', { date: '2026-12-01', weightKg: 81, waistCm: null, chestCm: null, armCm: null, thighCm: null });
  await e.write('profile', { id: 'me', currentCycle: 1, currentWeek: 5, baseline: null });
  await e.stop();
}
async function pendingOf(owner: string) {
  const s = await LocalStore.openForUser(owner);
  const p = await s.pending(); s.close();
  return p;
}

beforeEach(() => { mem.clear(); fs.tables.clear(); fs.requests = []; fs.sessionUserId = null; });
afterEach(() => cleanup());

// I9
test('I9 A offline perde la sessione (SIGNED_OUT), entra B: A intatto, nulla di A va a B', async () => {
  const A = crypto.randomUUID(); const B = crypto.randomUUID();
  await writeOffline(A);
  mem.set('tool-palestra:user', A); // A era già entrato su questo dispositivo
  render(<App />);
  await screen.findByRole('navigation', { name: 'Sezioni' }); // app aperta offline per A
  fs.emit('SIGNED_OUT', null);
  await screen.findByRole('heading', { name: 'Accedi' });
  fs.emit('SIGNED_IN', B);
  await screen.findByRole('navigation', { name: 'Sezioni' });
  await waitFor(() => expect(fs.requests.some((r) => r.op === 'select' && r.uid === B)).toBe(true));
  for (const t of TABLES) expect(fs.rowsOf(t, B).filter((r) => r.weight_kg === 81 || r.current_week === 5)).toHaveLength(0);
  expect(fs.requests.filter((r) => r.op === 'upsert' && r.rows?.some((x) => x.weight_kg === 81))).toHaveLength(0);
  cleanup();
  await waitFor(async () => expect(await pendingOf(A)).toHaveLength(2));
});

// I10
test('I10 token rinnovato per un altro utente senza SIGNED_OUT (scheda sospesa): il motore di A si ferma', async () => {
  const A = crypto.randomUUID(); const B = crypto.randomUUID();
  await writeOffline(A);
  mem.set('tool-palestra:user', A);
  render(<App />);
  await screen.findByRole('navigation', { name: 'Sezioni' });
  fs.emit('TOKEN_REFRESHED', B); // arriva solo la sessione di B
  await waitFor(() => expect(fs.requests.some((r) => r.op === 'select' && r.uid === B)).toBe(true));
  expect(fs.requests.filter((r) => r.op === 'upsert' && r.rows?.some((x) => x.weight_kg === 81))).toHaveLength(0);
  cleanup();
  await waitFor(async () => expect(await pendingOf(A)).toHaveLength(2));
  // A rientra: la sua coda va al suo account.
  fs.sessionUserId = A;
  render(<App />);
  await waitFor(() => expect(fs.rowsOf('body_logs', A)).toHaveLength(1));
  await waitFor(() => expect(fs.rowsOf('profile', A)[0]?.current_week).toBe(5));
});
