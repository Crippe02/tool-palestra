import { IDBFactory } from 'fake-indexeddb';
import { openDB } from 'idb';
import { InvalidUserIdError, LocalStore, OwnerMismatchError, userDbName } from './localStore';
import { LEGACY_DB, legacyWasNotCreated, openLegacyIfExists } from './legacyMigration';

const uid = () => crypto.randomUUID();

// U1
test('U1 openForUser rifiuta identificativi non UUID e non crea archivi', async () => {
  for (const bad of ['', 'me', 'ABCDEF01-1111-4111-8111-111111111111', 'user@example.com', '../x']) {
    await expect(LocalStore.openForUser(bad)).rejects.toBeInstanceOf(InvalidUserIdError);
  }
  const names = (await indexedDB.databases()).map((d) => d.name);
  expect(names.some((n) => n?.startsWith('tool-palestra:u:') && !/[0-9a-f-]{36}$/.test(n))).toBe(false);
});

// U2
test('U2 il proprietario è scritto alla creazione e non si può riscrivere', async () => {
  const id = uid();
  const s = await LocalStore.openForUser(id);
  expect(await s.getMeta('owner')).toBe(id);
  expect(s.ownerId).toBe(id);
  await expect(s.setMeta('owner', uid())).rejects.toThrow(/riservata/);
  await expect(s.setMeta('legacy:import', 'x')).rejects.toThrow(/riservata/);
  expect(await s.getMeta('owner')).toBe(id);
  s.close();
  const again = await LocalStore.openForUser(id);
  expect(await again.getMeta('owner')).toBe(id);
  again.close();
});

// U3
test('U3 archivio con proprietario diverso o assente: rifiutato e non cancellato', async () => {
  const a = uid();
  const b = uid();
  // Archivio di A con proprietario B (costruito a mano).
  const db = await openDB(userDbName(a), 1, { upgrade(d) { for (const t of ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile', 'pending', 'meta']) d.createObjectStore(t); } });
  await db.put('meta', b, 'owner');
  await db.put('set_logs', { kg: 1 }, 'k');
  db.close();
  await expect(LocalStore.openForUser(a)).rejects.toBeInstanceOf(OwnerMismatchError);
  // Dati intatti.
  const check = await openDB(userDbName(a), 1);
  expect(await check.get('set_logs', 'k')).toEqual({ kg: 1 });
  expect(await check.get('meta', 'owner')).toBe(b);
  check.close();
  // Proprietario assente.
  const c = uid();
  const noOwner = await openDB(userDbName(c), 1, { upgrade(d) { for (const t of ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile', 'pending', 'meta']) d.createObjectStore(t); } });
  noOwner.close();
  await expect(LocalStore.openForUser(c)).rejects.toThrow(/senza proprietario/);
});

test('le voci in coda portano il proprietario; dopo close l\'archivio rifiuta le operazioni', async () => {
  const id = uid();
  const s = await LocalStore.openForUser(id);
  await s.enqueue('body_logs', { date: '2026-12-01', weightKg: 80 });
  expect((await s.pending())[0].ownerId).toBe(id);
  s.close();
  await expect(s.pending()).rejects.toThrow(/chiuso/);
});

// U8
test('U8 il controllo del vecchio archivio non lo crea quando non esiste', async () => {
  const factory = new IDBFactory();
  expect(await openLegacyIfExists(factory)).toBeNull();
  expect(await legacyWasNotCreated(factory)).toBe(true);
  expect((await factory.databases()).map((d) => d.name)).not.toContain(LEGACY_DB);
});

test('il vecchio archivio esistente si apre senza modificarne la versione', async () => {
  const factory = new IDBFactory();
  await new Promise<void>((res) => {
    const r = factory.open(LEGACY_DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('meta'); };
    r.onsuccess = () => { r.result.close(); res(); };
  });
  const db = await openLegacyIfExists(factory);
  expect(db?.version).toBe(1);
  db?.close();
});
