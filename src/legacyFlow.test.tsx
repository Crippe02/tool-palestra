// R-2, R-3, R-7 nell'app completa (Supabase finto). File separato: IndexedDB pulito con un vecchio archivio.
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';

import type { FakeSupabase } from './data/fakeSupabase';
import { LocalStore, pendingKey, rowKey } from './data/localStore';
import { createSupabaseRemote } from './data/supabaseRemote';
import { LEGACY_DB } from './data/legacyMigration';
import { DEFAULT_PROGRAM } from './domain/program';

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
URL.createObjectURL = vi.fn(() => 'blob:prova');
URL.revokeObjectURL = vi.fn();
HTMLAnchorElement.prototype.click = vi.fn();

const { default: App } = await import('./App');
const fs = (globalThis as { __fs?: FakeSupabase }).__fs!;

type Row = Record<string, unknown>;
const A = crypto.randomUUID();
const syncedOfA: Row = { day: 'push', exerciseId: 'panca-piana', cycle: 1, week: 1, kg: 80, reps: '8,8,8', updatedAt: '2026-11-12T18:00:00.000Z' };
const unsentOfA: Row = { date: '2026-11-20', weightKg: 81.3, waistCm: null, chestCm: null, armCm: null, thighCm: null, updatedAt: '2026-11-20T08:00:00.000Z' };

async function makeLegacy() {
  const db = await new Promise<IDBDatabase>((res) => {
    const r = indexedDB.open(LEGACY_DB, 1);
    r.onupgradeneeded = () => { for (const t of ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile', 'pending', 'meta']) r.result.createObjectStore(t); };
    r.onsuccess = () => res(r.result);
  });
  const tx = db.transaction(['set_logs', 'body_logs', 'pending'], 'readwrite');
  tx.objectStore('set_logs').put(syncedOfA, rowKey('set_logs', syncedOfA));
  tx.objectStore('body_logs').put(unsentOfA, rowKey('body_logs', unsentOfA));
  const k = pendingKey('body_logs', unsentOfA);
  tx.objectStore('pending').put({ key: k, table: 'body_logs', row: unsentOfA }, k);
  await new Promise((r) => { tx.oncomplete = r; });
  db.close();
}
const setOnline = (v: boolean) => Object.defineProperty(navigator, 'onLine', { value: v, configurable: true });

beforeAll(async () => {
  await makeLegacy();
  fs.sessionUserId = A;
  await createSupabaseRemote(fs.client(), A).upsert('set_logs', [syncedOfA]); // la riga sincronizzata è nel remoto di A
});
beforeEach(() => { mem.clear(); mem.set('tool-palestra:legacyHint', A); fs.requests = []; fs.beforeRequest = null; setOnline(true); });
afterEach(() => cleanup());

test('R-2 un altro account (B) non vede né può esportare i dati di A; R-3 continuando riceve la scheda iniziale', async () => {
  const B = crypto.randomUUID();
  fs.sessionUserId = B;
  render(<App />);
  await screen.findByRole('heading', { name: 'Dati di un accesso precedente' });
  expect(screen.queryByText(/81/)).toBeNull();
  expect(screen.queryByText(/modifiche mai inviate/)).toBeNull();
  expect(screen.queryByRole('button', { name: /Esporta/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Verifica' }));
  await screen.findByText(/Non posso attribuire questi dati/);
  expect(screen.getByText(/era un altro account/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Esporta/ })).toBeNull();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Continua senza importarli/ }));
  await waitFor(() => expect(fs.rowsOf('exercises', B)).toHaveLength(DEFAULT_PROGRAM.length));
  expect(fs.rowsOf('body_logs', B)).toHaveLength(0);
});

test('R-3 offline: continuando senza importare il seed è rinviato; al ritorno della rete parte', async () => {
  const C = crypto.randomUUID();
  fs.sessionUserId = C;
  setOnline(false);
  render(<App />);
  await screen.findByText(/Serve la connessione per la verifica/);
  fireEvent.click(screen.getByRole('button', { name: /Continua senza importarli/ }));
  await screen.findByRole('navigation', { name: 'Sezioni' });
  expect(fs.requests.filter((r) => r.op === 'upsert')).toHaveLength(0);
  setOnline(true);
  window.dispatchEvent(new Event('online'));
  await waitFor(() => expect(fs.rowsOf('exercises', C)).toHaveLength(DEFAULT_PROGRAM.length));
});

test('R-3 pull fallito: una risposta mancante non è "account vuoto", niente seed finché il pull non riesce', async () => {
  const D = crypto.randomUUID();
  fs.sessionUserId = D;
  render(<App />);
  await screen.findByRole('heading', { name: 'Dati di un accesso precedente' });
  fs.beforeRequest = () => { throw new Error('rete instabile'); };
  fireEvent.click(screen.getByRole('button', { name: /Continua senza importarli/ }));
  await screen.findByRole('navigation', { name: 'Sezioni' });
  await new Promise((r) => setTimeout(r, 50));
  expect(fs.rowsOf('exercises', D)).toHaveLength(0);
  fs.beforeRequest = null;
  window.dispatchEvent(new Event('online'));
  await waitFor(() => expect(fs.rowsOf('exercises', D)).toHaveLength(DEFAULT_PROGRAM.length));
});

test('R-2 il proprietario verificato vede i conteggi, esporta, conferma e importa; la modifica arriva al suo account', async () => {
  fs.sessionUserId = A;
  render(<App />);
  await screen.findByRole('heading', { name: 'Dati di un accesso precedente' });
  fireEvent.click(screen.getByRole('button', { name: 'Verifica' }));
  await screen.findByText(/Verifica superata/);
  expect(screen.getByText(/1 modifiche mai inviate/)).toBeInTheDocument();
  const importBtn = screen.getByRole('button', { name: /Importa/ }) as HTMLButtonElement;
  expect(importBtn.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: /Esporta una copia/ }));
  await screen.findByText(/Copia creata/);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: /Importa/ }));
  await waitFor(() => expect(fs.rowsOf('body_logs', A).map((r) => r.weight_kg)).toEqual([81.3]));
  const s = await LocalStore.openForUser(A);
  expect(JSON.parse((await s.getMeta('legacy:import'))!).state).toBe('done');
  s.close();
});

test('R-7 versione superata: schermata di aggiornamento, l\'archivio non viene aperto', async () => {
  fs.sessionUserId = A;
  fs.tables.set('app_config', [{ key: 'min_client_version', value: '99.0.0' }]);
  render(<App />);
  await screen.findByRole('heading', { name: /Aggiorna l'app/ });
  expect(fs.requests.filter((r) => r.table !== 'app_config')).toHaveLength(0);
  fs.tables.delete('app_config');
});
