import type { TableName } from '../domain/types';
import { LocalStore, TABLES, isUserId, pendingKey, rowKey, type PendingEntry } from './localStore';
import type { Remote } from './sync';

/**
 * Migrazione del vecchio archivio unico `tool-palestra` (senza proprietario) verso l'archivio per utente.
 * Regole (docs/sicurezza/2026-12-03-p0-progetto-correzione.md §4):
 * - il vecchio archivio non viene mai scritto, spostato o cancellato, e non viene mai sincronizzato;
 * - si importa solo con prova positiva: identità verificata dal server, integrità, backup esportato,
 *   100% delle righe già sincronizzate presenti nel remoto dell'utente, indizio coerente, conferma esplicita;
 * - nel dubbio resta in quarantena.
 */
export const LEGACY_DB = 'tool-palestra';
const EXPECTED_STORES = [...TABLES, 'pending', 'meta'];

type Row = Record<string, unknown>;

export interface LegacySnapshot {
  stores: string[];
  tables: Record<TableName, { key: string; row: Row }[]>;
  pending: { key: string; entry: PendingEntry }[];
  meta: Record<string, string>;
}

export class LegacyChangedError extends Error {
  constructor() { super('L\'archivio precedente è cambiato durante la procedura'); this.name = 'LegacyChangedError'; }
}

/**
 * Apre il vecchio archivio solo se esiste già, senza crearlo: se il browser segnala un upgrade
 * da versione 0 (archivio inesistente) la transazione viene annullata e l'archivio non nasce.
 */
export function openLegacyIfExists(factory: IDBFactory = indexedDB): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let creating = false;
    const req = factory.open(LEGACY_DB);
    req.onupgradeneeded = (ev) => {
      if ((ev as IDBVersionChangeEvent).oldVersion === 0) { creating = true; req.transaction?.abort(); }
    };
    req.onsuccess = () => {
      if (creating) { req.result.close(); reject(new Error('Verifica dell\'archivio precedente non affidabile')); return; }
      resolve(req.result);
    };
    req.onerror = (ev) => {
      if (creating) { ev.preventDefault(); resolve(null); return; }
      reject(req.error ?? new Error('Archivio precedente non leggibile'));
    };
  });
}

/** Dopo l'annullamento, controlla (dove il browser lo permette) che l'archivio non sia stato creato. */
export async function legacyWasNotCreated(factory: IDBFactory = indexedDB): Promise<boolean | null> {
  const f = factory as IDBFactory & { databases?: () => Promise<IDBDatabaseInfo[]> };
  if (typeof f.databases !== 'function') return null;
  const list = await f.databases();
  return !list.some((d) => d.name === LEGACY_DB);
}

function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

/** Legge tutto il vecchio archivio in una transazione di sola lettura. */
export async function readLegacy(db: IDBDatabase): Promise<LegacySnapshot> {
  const stores = Array.from(db.objectStoreNames);
  const snap: LegacySnapshot = { stores, tables: {} as LegacySnapshot['tables'], pending: [], meta: {} };
  for (const t of TABLES) snap.tables[t] = [];
  const present = EXPECTED_STORES.filter((s) => stores.includes(s));
  if (present.length === 0) return snap;
  const tx = db.transaction(present, 'readonly');
  for (const s of present) {
    const os = tx.objectStore(s);
    const [keys, values] = await Promise.all([reqP(os.getAllKeys()), reqP(os.getAll())]);
    keys.forEach((k, i) => {
      const key = String(k);
      if (s === 'pending') snap.pending.push({ key, entry: values[i] as PendingEntry });
      else if (s === 'meta') snap.meta[key] = String(values[i]);
      else snap.tables[s as TableName].push({ key, row: values[i] as Row });
    });
  }
  return snap;
}

/** Controlli di integrità: tabelle attese, chiavi coerenti con le righe, coda leggibile. */
export function checkIntegrity(s: LegacySnapshot): string[] {
  const issues: string[] = [];
  for (const st of EXPECTED_STORES) if (!s.stores.includes(st)) issues.push(`Manca la tabella ${st}`);
  for (const t of TABLES) {
    for (const { key, row } of s.tables[t]) {
      if (!row || typeof row !== 'object') { issues.push(`${t}: riga non valida (${key})`); continue; }
      if (rowKey(t, row) !== key) issues.push(`${t}: chiave incoerente (${key})`);
    }
  }
  for (const { key, entry } of s.pending) {
    if (!entry || !TABLES.includes(entry.table) || !entry.row) { issues.push(`coda: voce non valida (${key})`); continue; }
    if (entry.key !== key || pendingKey(entry.table, entry.row) !== key) issues.push(`coda: chiave incoerente (${key})`);
  }
  return issues;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Row)[k])]));
  return v;
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Impronta stabile di tutto il contenuto dell'archivio (ordine delle chiavi indifferente). */
export function snapshotHash(s: LegacySnapshot): Promise<string> {
  const sorted = {
    tables: Object.fromEntries(TABLES.map((t) => [t, [...s.tables[t]].sort((a, b) => a.key.localeCompare(b.key))])),
    pending: [...s.pending].sort((a, b) => a.key.localeCompare(b.key)),
    meta: s.meta,
  };
  return sha256Hex(JSON.stringify(canonical(sorted)));
}

export function snapshotCounts(s: LegacySnapshot) {
  const pendingKeys = new Set(s.pending.map((p) => p.key));
  const counts = Object.fromEntries(TABLES.map((t) => [t, s.tables[t].length])) as Record<TableName, number>;
  let nonPending = 0;
  for (const t of TABLES) for (const { row } of s.tables[t]) if (!pendingKeys.has(pendingKey(t, row))) nonPending++;
  return { counts, pending: s.pending.length, nonPending, total: TABLES.reduce((n, t) => n + counts[t], 0) };
}

export const isEmptySnapshot = (s: LegacySnapshot) => snapshotCounts(s).total === 0 && s.pending.length === 0;

/** Contenuto del file di backup: tutto l'archivio, coda e meta compresi, con l'impronta. */
export function backupJson(s: LegacySnapshot, hash: string, hint: string | null): string {
  return JSON.stringify({ app: 'tool-palestra', kind: 'legacy-backup', exportedAt: new Date().toISOString(), legacyHint: hint, sha256: hash, archive: s }, null, 2);
}

/**
 * Campi del contenuto di ogni tabella (come le colonne su Supabase, senza user_id e synced_at).
 * Si confronta l'unione di questi campi e di quelli presenti nelle due righe: un campo extra conta.
 */
const FIELDS: Record<TableName, string[]> = {
  exercises: ['day', 'id', 'name', 'sets', 'repMin', 'repMax', 'startKg', 'kind', 'position', 'active', 'isNew', 'updatedAt'],
  set_logs: ['day', 'exerciseId', 'cycle', 'week', 'kg', 'reps', 'updatedAt'],
  body_logs: ['date', 'weightKg', 'waistCm', 'chestCm', 'armCm', 'thighCm', 'updatedAt'],
  run_logs: ['id', 'date', 'type', 'distanceKm', 'durationS', 'source', 'externalId', 'updatedAt', 'startTime', 'feeling', 'best5kS', 'best10kS', 'hidden'],
  profile: ['id', 'currentCycle', 'currentWeek', 'baseline', 'updatedAt'],
};
/**
 * Metadati esclusi dal confronto: `syncedAt` è scritto solo dal trigger del server (001_init.sql, set_synced_at)
 * e il motore lo toglie dalle righe scaricate prima di salvarle (sync.ts); `user_id` non è nelle righe locali
 * e il proprietario del remoto è già garantito dal pull verificato.
 */
const EXCLUDED = new Set(['syncedAt', 'synced_at', 'user_id']);
/** Valori predefiniti delle colonne (001/002): una riga vecchia senza il campo equivale al default. */
const DEFAULTS: Partial<Record<TableName, Record<string, unknown>>> = {
  exercises: { active: true, isNew: false },
  run_logs: { hidden: false },
  set_logs: { reps: '' },
};
const TIMESTAMP_FIELDS = new Set(['updatedAt', 'startTime']);
const NUMERIC_FIELDS = new Set(['sets', 'repMin', 'repMax', 'startKg', 'position', 'cycle', 'week', 'kg', 'weightKg', 'waistCm', 'chestCm',
  'armCm', 'thighCm', 'distanceKm', 'durationS', 'best5kS', 'best10kS', 'currentCycle', 'currentWeek']);

function normValue(field: string, v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (TIMESTAMP_FIELDS.has(field)) { const t = Date.parse(String(v)); return Number.isNaN(t) ? `invalid:${String(v)}` : new Date(t).toISOString(); }
  if (NUMERIC_FIELDS.has(field)) { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : `nan:${String(v)}`; }
  if (typeof v === 'object') return canonical(normJson(v));
  return v;
}
/** JSON (es. baseline): si tolgono i campi undefined; l'ordine delle chiavi lo rende stabile `canonical`. */
function normJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normJson);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Row).filter(([, x]) => x !== undefined).map(([k, x]) => [k, normJson(x)]));
  return v;
}

/** Contenuto significativo normalizzato in modo deterministico (stessa riga → stessa stringa, sempre). */
export function contentFingerprint(table: TableName, row: Row, other?: Row): string {
  const fields = new Set([...FIELDS[table], ...Object.keys(row), ...(other ? Object.keys(other) : [])]);
  const out: Row = {};
  for (const f of [...fields].sort()) {
    if (EXCLUDED.has(f)) continue;
    const raw = row[f] === undefined || row[f] === null ? (DEFAULTS[table]?.[f] ?? null) : row[f];
    out[f] = normValue(f, raw);
  }
  return JSON.stringify(out);
}

/** Righe di TUTTO il remoto dell'utente (pull completo, verificato per proprietario), indicizzate per chiave. */
export async function fetchRemoteIndex(remote: Remote): Promise<Record<TableName, Map<string, Row>> | null> {
  const out = {} as Record<TableName, Map<string, Row>>;
  for (const t of TABLES) {
    try {
      const rows = (await remote.pullSince(t, null)) as Row[];
      const m = new Map<string, Row>();
      for (const r of rows) {
        const k = rowKey(t, r);
        if (m.has(k)) return null; // chiave doppia: confronto non univoco
        m.set(k, r);
      }
      out[t] = m;
    } catch {
      return null;
    }
  }
  return out;
}

/** Tabelle con chiavi personali: una corrispondenza esatta qui è una prova; exercises e profile no (chiavi uguali per tutti). */
const PROOF_TABLES: TableName[] = ['set_logs', 'body_logs', 'run_logs'];

export interface Evaluation {
  decision: 'allowed' | 'blocked';
  /** Motivi senza numeri né contenuti: si possono mostrare a qualunque account. */
  reasons: string[];
  /** Righe già sincronizzate presenti identiche (chiave + contenuto + timestamp) nel remoto dell'account. */
  exact: number;
  exactProof: number;
  /** Stessa chiave, contenuto diverso: provenienza dubbia. */
  mismatched: number;
  /** Chiave assente dal remoto dell'account. */
  unverified: number;
  counts: ReturnType<typeof snapshotCounts>;
}

/**
 * Regole di autorizzazione: tutte devono valere, altrimenti BLOCCO e quarantena.
 * Una riga già sincronizzata è "tua" solo se nel tuo remoto esiste la stessa chiave con lo STESSO contenuto
 * normalizzato (timestamp compreso). Ogni dubbio (chiave assente, contenuto diverso, chiavi doppie) blocca.
 * Le modifiche non inviate non hanno prova propria: si importano solo se tutto il resto è provato.
 */
export function evaluateLegacy(i: {
  snapshot: LegacySnapshot; integrityIssues: string[]; ownerId: string; serverUserId: string | null;
  hint: string | null; remoteRows: Record<TableName, Map<string, Row>> | null;
}): Evaluation {
  const reasons: string[] = [];
  const counts = snapshotCounts(i.snapshot);
  if (!isUserId(i.ownerId) || i.serverUserId !== i.ownerId) reasons.push('Identità non verificata dal server');
  if (i.integrityIssues.length) reasons.push('Archivio precedente non integro');
  if (i.hint == null) reasons.push('Indizio sull\'ultimo utente non disponibile');
  else if (i.hint !== 'none' && i.hint !== i.ownerId) reasons.push('L\'ultimo utente della versione precedente era un altro account');
  let exact = 0; let exactProof = 0; let mismatched = 0; let unverified = 0;
  if (!i.remoteRows) reasons.push('Scaricamento completo e univoco dal server non riuscito');
  else {
    const pendingKeys = new Set(i.snapshot.pending.map((p) => p.key));
    for (const t of TABLES) {
      for (const { row } of i.snapshot.tables[t]) {
        if (pendingKeys.has(pendingKey(t, row))) continue;
        const remote = i.remoteRows[t].get(rowKey(t, row));
        if (!remote) { unverified++; continue; }
        if (contentFingerprint(t, row, remote) === contentFingerprint(t, remote, row)) {
          exact++;
          if (PROOF_TABLES.includes(t)) exactProof++;
        } else mismatched++;
      }
    }
    if (unverified > 0) reasons.push('Alcune righe già sincronizzate non si trovano nel tuo account');
    if (mismatched > 0) reasons.push('Alcune righe hanno contenuto diverso da quello del tuo account');
    if (exactProof === 0) reasons.push('Nessuna riga personale identica nel tuo account con cui provare la provenienza');
  }
  return { decision: reasons.length ? 'blocked' : 'allowed', reasons, exact, exactProof, mismatched, unverified, counts };
}

/**
 * Esportazione dei dati precedenti: solo all'account che ne è con ogni probabilità il proprietario.
 * - verifica superata; oppure
 * - recupero assistito: identità verificata dal server, l'indizio indica proprio questo account e nessuna riga
 *   manca dal suo remoto (le differenze di contenuto sono compatibili con modifiche da un altro dispositivo).
 * Mai a un account diverso, mai con indizio assente.
 */
export function canExportLegacy(ev: Evaluation, i: { ownerId: string; serverUserId: string | null; hint: string | null }): boolean {
  if (ev.decision === 'allowed') return true;
  return i.serverUserId === i.ownerId && i.hint === i.ownerId && ev.unverified === 0 && ev.exactProof > 0;
}

export type LegacyState =
  | { state: 'copying' | 'checked'; h0: string; at: string }
  | { state: 'done'; h0: string; at: string; backupSha256: string; attestedAt: string; ownerId: string; imported: number; keptNewer: number; empty?: boolean };

export const legacyMarkerKey = (ownerId: string) => `tool-palestra:legacy:${ownerId}`;

export async function readLegacyState(store: LocalStore): Promise<LegacyState | null> {
  const v = await store.getMeta('legacy:import');
  return v ? (JSON.parse(v) as LegacyState) : null;
}

/** Registra che il vecchio archivio era vuoto: niente da importare, niente quarantena. */
export async function markEmpty(store: LocalStore, h0: string) {
  const s: LegacyState = { state: 'done', h0, at: new Date().toISOString(), backupSha256: '', attestedAt: '', ownerId: store.ownerId ?? '', imported: 0, keptNewer: 0, empty: true };
  await store.setLegacyMeta('legacy:import', JSON.stringify(s));
}

/**
 * Copia (non sposta) nell'archivio dell'utente le modifiche non inviate del vecchio archivio.
 * Le righe già sincronizzate arrivano dal server con il pull. Idempotente: si può rieseguire.
 * Se una modifica più recente per la stessa riga esiste già nell'archivio nuovo, vince quella.
 */
export async function importLegacy(store: LocalStore, s: LegacySnapshot, h0: string, ev: Evaluation, o: {
  backupSha256: string; attestedAt: string; rehash: () => Promise<string>;
}): Promise<{ imported: number; keptNewer: number }> {
  if (ev.decision !== 'allowed') throw new Error('Migrazione non autorizzata dalle regole');
  if (!o.backupSha256) throw new Error('Serve prima il backup del vecchio archivio');
  if (!o.attestedAt) throw new Error('Serve la conferma esplicita');
  if (!store.ownerId) throw new Error('Archivio senza proprietario');
  await store.setLegacyMeta('legacy:import', JSON.stringify({ state: 'copying', h0, at: new Date().toISOString() } satisfies LegacyState));
  let imported = 0;
  let keptNewer = 0;
  const expected: { key: string; row: Row }[] = [];
  for (const { entry } of s.pending) {
    const { table, row } = entry;
    const key = pendingKey(table, row);
    const existingPending = await store.pendingEntry(key);
    const existingRow = await store.get<Row>(table, rowKey(table, row));
    const newest = [existingPending?.row.updatedAt, existingRow?.updatedAt].filter(Boolean).map(String).sort().pop();
    if (newest && newest > String(row.updatedAt)) { keptNewer++; continue; }
    await store.put(table, row);
    await store.enqueue(table, row);
    expected.push({ key, row });
    imported++;
  }
  for (const { key, row } of expected) {
    const now = await store.pendingEntry(key);
    if (!now || JSON.stringify(now.row) !== JSON.stringify(row) || now.ownerId !== store.ownerId) throw new Error(`Verifica della copia fallita (${key})`);
  }
  const h1 = await o.rehash();
  if (h1 !== h0) {
    await store.setLegacyMeta('legacy:import', JSON.stringify({ state: 'checked', h0, at: new Date().toISOString() } satisfies LegacyState));
    throw new LegacyChangedError();
  }
  const done: LegacyState = { state: 'done', h0, at: new Date().toISOString(), backupSha256: o.backupSha256, attestedAt: o.attestedAt, ownerId: store.ownerId, imported, keptNewer };
  await store.setLegacyMeta('legacy:import', JSON.stringify(done));
  try { localStorage.setItem(legacyMarkerKey(store.ownerId), h0); } catch { /* il marcatore in meta basta */ }
  return { imported, keptNewer };
}

export type LegacyCheck =
  | { kind: 'absent' }
  | { kind: 'done' }
  | { kind: 'unknown'; error: string }
  | { kind: 'quarantine'; snapshot: LegacySnapshot; hash: string; issues: string[] };

/** All'avvio: c'è un vecchio archivio da verificare per questo utente? Non scrive mai nel vecchio archivio. */
export async function checkLegacy(store: LocalStore, factory: IDBFactory = indexedDB): Promise<LegacyCheck> {
  let db: IDBDatabase | null;
  try { db = await openLegacyIfExists(factory); } catch (e) { return { kind: 'unknown', error: (e as Error).message }; }
  if (!db) {
    const notCreated = await legacyWasNotCreated(factory).catch(() => null);
    if (notCreated === false) return { kind: 'unknown', error: 'Verifica dell\'archivio precedente non affidabile' };
    return { kind: 'absent' };
  }
  try {
    const snapshot = await readLegacy(db);
    const hash = await snapshotHash(snapshot);
    const state = await readLegacyState(store);
    if (state?.state === 'done' && state.h0 === hash) return { kind: 'done' };
    if (isEmptySnapshot(snapshot)) { await markEmpty(store, hash); return { kind: 'done' }; }
    return { kind: 'quarantine', snapshot, hash, issues: checkIntegrity(snapshot) };
  } finally {
    db.close();
  }
}

/** Rilegge il vecchio archivio e ne ricalcola l'impronta (per H1). */
export async function rehashLegacy(factory: IDBFactory = indexedDB): Promise<string> {
  const db = await openLegacyIfExists(factory);
  if (!db) return 'assente';
  try { return await snapshotHash(await readLegacy(db)); } finally { db.close(); }
}
