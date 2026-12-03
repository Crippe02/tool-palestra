import { openDB, type IDBPDatabase } from 'idb';
import type { TableName } from '../domain/types';

export const TABLES: TableName[] = ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile'];

type AnyRow = Record<string, unknown>;

/** Chiave naturale della riga (come la chiave primaria su Supabase, senza user_id). */
export function rowKey(table: TableName, row: object): string {
  const r = row as AnyRow;
  switch (table) {
    case 'exercises': return `${r.day}|${r.id}`;
    case 'set_logs': return `${r.day}|${r.exerciseId}|${r.cycle}|${r.week}`;
    case 'body_logs': return String(r.date);
    case 'run_logs': return String(r.id);
    case 'profile': return 'me';
  }
}

export const pendingKey = (table: TableName, row: object) => `${table}:${rowKey(table, row)}`;

/** ownerId: l'utente a cui appartiene la modifica (assente solo negli archivi dei test). */
export interface PendingEntry { key: string; table: TableName; row: AnyRow; ownerId?: string }

/** UUID di Supabase Auth, sempre in minuscolo. È l'unica chiave di separazione tra account. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUserId = (id: unknown): id is string => typeof id === 'string' && UUID.test(id);
export const userDbName = (ownerId: string) => `tool-palestra:u:${ownerId}`;

/** Versione dello schema degli archivi per utente. */
export const USER_DB_VERSION = 1;

/** Chiavi di meta che l'app non può riscrivere con setMeta. */
const RESERVED_META = new Set(['owner', 'schema', 'createdAt']);
const LEGACY_PREFIX = 'legacy:';

export class OwnerMismatchError extends Error {
  constructor(message = 'Archivio locale di un altro account') { super(message); this.name = 'OwnerMismatchError'; }
}
export class InvalidUserIdError extends Error {
  constructor() { super('Identificativo utente non valido'); this.name = 'InvalidUserIdError'; }
}
export class StoreClosedError extends Error {
  constructor() { super('Archivio locale chiuso'); this.name = 'StoreClosedError'; }
}

function createStores(db: IDBPDatabase) {
  for (const t of TABLES) db.createObjectStore(t);
  db.createObjectStore('pending');
  db.createObjectStore('meta');
}

export class LocalStore {
  private closed = false;
  /** Chiamato se il browser chiude l'archivio (altra scheda che aggiorna, archivio eliminato). */
  onUnexpectedClose: (() => void) | null = null;

  private constructor(private db: IDBPDatabase, readonly ownerId: string | null) {}

  /**
   * Apre l'archivio dell'utente. Alla creazione registra il proprietario nella stessa transazione
   * che crea le tabelle; a ogni apertura lo verifica e rifiuta un archivio con proprietario diverso o assente.
   */
  static async openForUser(ownerId: string): Promise<LocalStore> {
    if (!isUserId(ownerId)) throw new InvalidUserIdError();
    let store: LocalStore | null = null;
    const db = await openDB(userDbName(ownerId), USER_DB_VERSION, {
      upgrade(db, oldVersion, _newVersion, tx) {
        if (oldVersion === 0) {
          createStores(db);
          const meta = tx.objectStore('meta');
          void meta.put(ownerId, 'owner');
          void meta.put(String(USER_DB_VERSION), 'schema');
          void meta.put(new Date().toISOString(), 'createdAt');
        }
        // Versioni future: non toccare mai meta.owner.
      },
      blocking() { store?.markClosedByOther(); },
      terminated() { store?.markClosedByOther(); },
    });
    const owner = (await db.get('meta', 'owner')) as string | undefined;
    if (owner !== ownerId) {
      db.close();
      throw new OwnerMismatchError(owner ? 'Archivio locale di un altro account' : 'Archivio locale senza proprietario');
    }
    store = new LocalStore(db, ownerId);
    return store;
  }

  /** Solo per i test: archivio senza proprietario con nome libero. */
  static async openForTest(name: string): Promise<LocalStore> {
    const db = await openDB(name, 1, { upgrade(db) { createStores(db); } });
    return new LocalStore(db, null);
  }

  private markClosedByOther() {
    if (this.closed) return;
    this.close();
    this.onUnexpectedClose?.();
  }

  get isClosed() { return this.closed; }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private live(): IDBPDatabase {
    if (this.closed) throw new StoreClosedError();
    return this.db;
  }

  async all<T>(table: TableName): Promise<T[]> { return (await this.live().getAll(table)) as T[]; }
  async get<T>(table: TableName, key: string): Promise<T | undefined> { return (await this.live().get(table, key)) as T | undefined; }
  async put(table: TableName, row: object): Promise<void> { await this.live().put(table, row, rowKey(table, row)); }

  async enqueue(table: TableName, row: object): Promise<void> {
    const key = pendingKey(table, row);
    const entry: PendingEntry = { key, table, row: row as AnyRow };
    if (this.ownerId) entry.ownerId = this.ownerId;
    await this.live().put('pending', entry, key);
  }
  async pending(): Promise<PendingEntry[]> { return (await this.live().getAll('pending')) as PendingEntry[]; }
  async pendingEntry(key: string): Promise<PendingEntry | undefined> { return (await this.live().get('pending', key)) as PendingEntry | undefined; }
  async clearPending(keys: string[]): Promise<void> {
    const tx = this.live().transaction('pending', 'readwrite');
    await Promise.all([...keys.map((k) => tx.store.delete(k)), tx.done]);
  }

  async getMeta(k: string): Promise<string | null> { return ((await this.live().get('meta', k)) as string | undefined) ?? null; }
  async setMeta(k: string, v: string): Promise<void> {
    if (RESERVED_META.has(k) || k.startsWith(LEGACY_PREFIX)) throw new Error(`Chiave riservata: ${k}`);
    await this.live().put('meta', v, k);
  }
  /** Stato della migrazione legacy: unica scrittura ammessa sulle chiavi legacy:*. */
  async setLegacyMeta(k: string, v: string): Promise<void> {
    if (!k.startsWith(LEGACY_PREFIX)) throw new Error(`Chiave non legacy: ${k}`);
    await this.live().put('meta', v, k);
  }
}
