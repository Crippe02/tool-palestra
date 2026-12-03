import type { TableName } from '../domain/types';
import { LocalStore, TABLES, pendingKey, rowKey, type PendingEntry } from './localStore';

/**
 * Il remoto restituisce le righe con `syncedAt`: l'ora in cui il SERVER le ha ricevute.
 * Il cursore del pull usa quella, non `updatedAt` (ora del dispositivo che ha scritto),
 * così le righe inviate in ritardo da un altro dispositivo arrivano comunque.
 *
 * Il remoto di produzione è legato a un proprietario: rifiuta (con un errore) se la sessione
 * appartiene a un altro utente, e un errore non toglie mai nulla dalla coda.
 */
export interface Remote {
  upsert(table: TableName, rows: object[]): Promise<void>;
  pullSince(table: TableName, sinceIso: string | null): Promise<object[]>;
}

export interface SyncStatus { pending: number; online: boolean; lastSync: string | null }

/** Errore registrato localmente (tipo e messaggio, mai le righe di dati). */
export interface EngineError { at: string; scope: 'flush' | 'pull' | 'local'; table?: TableName; name: string; message: string }
const MAX_ERRORS = 20;

export class EngineStoppedError extends Error {
  constructor() { super('Motore di sincronizzazione fermato'); this.name = 'EngineStoppedError'; }
}

type Row = Record<string, unknown>;

const STOP_WAIT_MS = 5000;

export class SyncEngine {
  private cache = new Map<TableName, Row[]>();
  private pulledOnce = new Set<TableName>();
  private listeners = new Set<() => void>();
  private status: SyncStatus = { pending: 0, online: true, lastSync: null };
  private flushing: Promise<{ sent: number }> | null = null;
  private pulling: Promise<{ pulled: Set<TableName> }> | null = null;
  private nextPull: Promise<{ pulled: Set<TableName> }> | null = null;
  private stopped = false;
  /** Voci in coda di un altro proprietario trovate in questo archivio: non vengono mai inviate. */
  foreignPending = 0;
  private errors: EngineError[] = [];
  /** Salvataggi del registro errori in corso: stop() li attende prima di chiudere l'archivio. */
  private errorSave: Promise<void> = Promise.resolve();

  /** Ultimi errori di sincronizzazione o dell'archivio locale (più recente per ultimo). */
  getErrors(): EngineError[] { return [...this.errors]; }

  private recordError(scope: EngineError['scope'], e: unknown, table?: TableName) {
    const err = e as { name?: string; message?: string; code?: string };
    const entry: EngineError = { at: new Date().toISOString(), scope, name: String(err?.name ?? err?.code ?? 'Error'), message: String(err?.message ?? e).slice(0, 300) };
    if (table) entry.table = table;
    this.errors = [...this.errors, entry].slice(-MAX_ERRORS);
    if (!this.stopped && !this.local.isClosed) {
      const snapshot = JSON.stringify(this.errors);
      this.errorSave = this.errorSave.then(() => this.local.setMeta('errorLog', snapshot)).catch(() => { /* registro non salvabile: resta in memoria */ });
    }
  }

  constructor(private local: LocalStore, private remote: Remote, private isOnline: () => boolean = () => navigator.onLine) {}

  get ownerId() { return this.local.ownerId; }
  get isStopped() { return this.stopped; }

  /** Carica in memoria i dati locali. Va chiamato prima di usare rows(); si può richiamare per ricaricare. */
  async init(): Promise<void> {
    for (const t of TABLES) {
      const rows = await this.local.all<Row>(t);
      if (this.stopped) return;
      this.cache.set(t, rows);
    }
    await this.refreshStatus();
    this.emit();
  }

  rows<T>(table: TableName): T[] { return (this.cache.get(table) ?? []) as T[]; }
  getStatus(): SyncStatus { return this.status; }

  /** true se la tabella ha dati locali o è stata scaricata almeno una volta in questa sessione. */
  isReady(table: TableName): boolean {
    return this.rows(table).length > 0 || this.pulledOnce.has(table);
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  async write(table: TableName, row: object): Promise<void> {
    if (this.stopped) throw new EngineStoppedError();
    const stamped = { ...(row as Row), updatedAt: new Date().toISOString() };
    await this.local.put(table, stamped);
    await this.local.enqueue(table, stamped);
    this.replaceInCache(table, stamped);
    await this.refreshStatus();
    if (this.isOnline()) void this.flush();
  }

  async flush(): Promise<{ sent: number }> {
    if (this.stopped) return { sent: 0 };
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().catch((e) => { this.recordError('local', e); return { sent: 0 }; }).finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /** Invia la coda; se nel frattempo sono arrivate modifiche nuove, rifà un giro (al massimo 5). */
  private async doFlush(): Promise<{ sent: number }> {
    let sent = 0;
    for (let round = 0; round < 5; round++) {
      const r = await this.flushOnce();
      sent += r.sent;
      if (this.stopped || r.failed || r.sent === 0 || (await this.pendingCount()) === 0) break;
    }
    if (this.stopped) return { sent };
    if (sent > 0) await this.local.setMeta('lastSync', new Date().toISOString());
    await this.refreshStatus();
    return { sent };
  }

  private async flushOnce(): Promise<{ sent: number; failed: boolean }> {
    const all = await this.local.pending();
    const owner = this.local.ownerId;
    // Difesa in profondità: in un archivio per utente una voce di un altro proprietario non parte mai.
    const entries = owner ? all.filter((e) => e.ownerId === owner) : all;
    this.foreignPending = all.length - entries.length;
    const byTable = new Map<TableName, PendingEntry[]>();
    for (const e of entries) byTable.set(e.table, [...(byTable.get(e.table) ?? []), e]);
    let sent = 0;
    let failed = false;
    for (const [table, list] of byTable) {
      if (this.stopped) return { sent, failed: true };
      try {
        await this.remote.upsert(table, list.map((e) => e.row));
      } catch (e) {
        this.recordError('flush', e, table);
        failed = true;
        continue; // resta in coda, si riprova più tardi
      }
      if (this.stopped) return { sent, failed: true }; // archivio chiuso: la coda resta, il reinvio è idempotente
      // Toglie dalla coda solo le voci non modificate nel frattempo.
      const done: string[] = [];
      for (const e of list) {
        const now = await this.local.pendingEntry(e.key);
        if (now && JSON.stringify(now.row) === JSON.stringify(e.row)) done.push(e.key);
      }
      await this.local.clearPending(done);
      sent += list.length;
    }
    return { sent, failed };
  }

  /** Scarica le novità. Restituisce le tabelle scaricate con successo (verificate per il proprietario). */
  async pull(): Promise<{ pulled: Set<TableName> }> {
    if (this.stopped) return { pulled: new Set() };
    // Richieste arrivate durante un pull: condividono UN pull nuovo, partito dopo quello in corso (che può essere fallito).
    if (this.pulling) {
      this.nextPull ??= this.pulling.then(() => { this.nextPull = null; return this.pull(); });
      return this.nextPull;
    }
    this.pulling = this.doPull().catch((e) => { this.recordError('local', e); return { pulled: new Set<TableName>() }; }).finally(() => { this.pulling = null; });
    return this.pulling;
  }

  private async doPull(): Promise<{ pulled: Set<TableName> }> {
    const pulled = new Set<TableName>();
    const pendingKeys = new Set((await this.local.pending()).map((e) => e.key));
    for (const table of TABLES) {
      if (this.stopped) return { pulled: new Set() };
      const since = await this.local.getMeta(`pull:${table}`);
      if (this.stopped) return { pulled: new Set() }; // nessuna richiesta remota dopo lo stop
      let rows: Row[];
      try {
        rows = (await this.remote.pullSince(table, since)) as Row[];
      } catch (e) {
        this.recordError('pull', e, table);
        continue; // errore o proprietario diverso: niente righe, cursore fermo, tabella non scaricata
      }
      if (this.stopped) return { pulled: new Set() };
      let max = since;
      for (const raw of rows) {
        const { syncedAt, ...r } = raw;
        const cursor = String(syncedAt ?? r.updatedAt);
        if (max == null || cursor > max) max = cursor;
        if (pendingKeys.has(pendingKey(table, r))) continue;
        const existing = await this.local.get<Row>(table, rowKey(table, r));
        if (!existing || String(r.updatedAt) > String(existing.updatedAt)) {
          await this.local.put(table, r);
          this.replaceInCache(table, r);
        }
      }
      if (max) await this.local.setMeta(`pull:${table}`, max);
      pulled.add(table);
      this.pulledOnce.add(table);
    }
    await this.refreshStatus();
    return { pulled };
  }

  async pendingCount(): Promise<number> { return (await this.local.pending()).length; }

  /** Flush + pull: all'apertura, al ritorno della rete, quando l'app torna in primo piano. */
  async sync(): Promise<{ pulled: Set<TableName> }> {
    let pulled = new Set<TableName>();
    if (this.stopped) return { pulled };
    if (this.isOnline()) {
      await this.flush();
      ({ pulled } = await this.pull());
    }
    if (!this.stopped) await this.refreshStatus();
    return { pulled };
  }

  /**
   * Ferma il motore: niente più scritture né invii, attende (al massimo 5 s) le operazioni in corso,
   * chiude l'archivio e svuota la memoria. I dati restano nell'archivio dell'utente.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.listeners.clear();
    const inFlight = [this.flushing, this.pulling].filter(Boolean) as Promise<unknown>[];
    if (inFlight.length) {
      await Promise.race([Promise.allSettled(inFlight), new Promise((r) => setTimeout(r, STOP_WAIT_MS))]);
    }
    await this.errorSave;
    this.local.close();
    this.cache.clear();
    this.pulledOnce.clear();
  }

  private replaceInCache(table: TableName, row: Row) {
    if (this.stopped) return;
    const key = rowKey(table, row);
    const list = (this.cache.get(table) ?? []).filter((r) => rowKey(table, r) !== key);
    this.cache.set(table, [...list, row]);
    this.emit();
  }

  private async refreshStatus() {
    if (this.stopped || this.local.isClosed) return;
    this.status = { pending: await this.pendingCount(), online: this.isOnline(), lastSync: await this.local.getMeta('lastSync') };
    this.emit();
  }

  private emit() { for (const l of this.listeners) l(); }
}
