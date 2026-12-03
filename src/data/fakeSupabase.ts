// Supabase finto per i test (solo test, mai importato dal codice dell'app).
// Simula: sessione condivisa tra "schede", default auth.uid() su user_id (disattivabile come con la
// migrazione 003), RLS `using/with check (user_id = auth.uid())`, synced_at assegnato dal server.
// NON dimostra il comportamento della RLS reale: quello si verifica solo sul progetto Supabase.
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;
type Result = { data: Row[] | null; error: { message: string; code?: string } | null };

export class FakeSupabase {
  /** Righe per tabella (nomi delle colonne come su Postgres). */
  tables = new Map<string, Row[]>();
  /** true = user_id ha ancora `default auth.uid()` (prima della migrazione 003). */
  userIdDefault = true;
  sessionUserId: string | null = null;
  /** Eseguito subito prima che la richiesta arrivi al "server": serve a cambiare sessione a metà. */
  beforeRequest: (() => void) | null = null;
  requests: { op: 'upsert' | 'select'; table: string; uid: string | null; rows?: Row[] }[] = [];
  private clock = Date.parse('2026-01-01T00:00:00.000Z');

  private authListeners = new Set<(event: string, session: { user: { id: string } } | null) => void>();

  /** Simula un evento di Supabase Auth (anche quelli che arrivano da un'altra scheda). */
  emit(event: 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED', userId: string | null) {
    this.sessionUserId = event === 'SIGNED_OUT' ? null : userId;
    const s = this.sessionUserId ? { user: { id: this.sessionUserId } } : null;
    for (const l of [...this.authListeners]) l(event, s);
  }

  rows(table: string): Row[] { return this.tables.get(table) ?? []; }
  rowsOf(table: string, userId: string): Row[] { return this.rows(table).filter((r) => r.user_id === userId); }

  private now() { this.clock += 1000; return new Date(this.clock).toISOString(); }

  private doUpsert(table: string, rows: Row[], onConflict: string): Result {
    this.beforeRequest?.();
    const uid = this.sessionUserId;
    this.requests.push({ op: 'upsert', table, uid, rows });
    if (!uid) return { data: null, error: { message: 'permission denied (anon)', code: '42501' } };
    const prepared: Row[] = [];
    for (const r of rows) {
      const row = { ...r };
      if (!('user_id' in row) || row.user_id == null) {
        if (!this.userIdDefault) return { data: null, error: { message: 'null value in column "user_id"', code: '23502' } };
        row.user_id = uid;
      }
      if (row.user_id !== uid) return { data: null, error: { message: 'new row violates row-level security policy', code: '42501' } };
      prepared.push(row);
    }
    const keys = onConflict.split(',');
    const list = [...this.rows(table)];
    for (const row of prepared) {
      row.synced_at = this.now();
      const i = list.findIndex((x) => keys.every((k) => x[k] === row[k]));
      if (i >= 0) list[i] = { ...list[i], ...row }; else list.push(row);
    }
    this.tables.set(table, list);
    return { data: null, error: null };
  }

  private doSelect(table: string, filters: { eq: [string, unknown][]; gte: [string, string][]; order: string[] }, from: number, to: number): Result {
    this.beforeRequest?.();
    const uid = this.sessionUserId;
    this.requests.push({ op: 'select', table, uid });
    // RLS using (app_config: lettura pubblica, senza user_id)
    let list = table === 'app_config' ? [...this.rows(table)] : this.rows(table).filter((r) => uid != null && r.user_id === uid);
    for (const [c, v] of filters.eq) list = list.filter((r) => r[c] === v);
    for (const [c, v] of filters.gte) list = list.filter((r) => String(r[c]) >= v);
    list.sort((a, b) => {
      for (const c of filters.order) { const x = String(a[c]); const y = String(b[c]); if (x !== y) return x < y ? -1 : 1; }
      return 0;
    });
    return { data: list.slice(from, to + 1).map((r) => ({ ...r })), error: null };
  }

  /** Client con la sola parte di API usata dall'app. */
  client(): SupabaseClient {
    const self = this;
    const builder = (table: string) => {
      const filters = { eq: [] as [string, unknown][], gte: [] as [string, string][], order: [] as string[] };
      const q = {
        order(c: string) { filters.order.push(c); return q; },
        eq(c: string, v: unknown) { filters.eq.push([c, v]); return q; },
        gte(c: string, v: string) { filters.gte.push([c, v]); return q; },
        range(from: number, to: number) { return Promise.resolve(self.doSelect(table, filters, from, to)); },
        maybeSingle() { const r = self.doSelect(table, filters, 0, 0); return Promise.resolve({ data: r.data?.[0] ?? null, error: r.error }); },
      };
      return q;
    };
    return {
      auth: {
        getSession: async () => ({ data: { session: self.sessionUserId ? { user: { id: self.sessionUserId } } : null } }),
        getUser: async () => ({ data: { user: self.sessionUserId ? { id: self.sessionUserId } : null }, error: null }),
        onAuthStateChange: (cb: (event: string, session: { user: { id: string } } | null) => void) => {
          self.authListeners.add(cb);
          return { data: { subscription: { unsubscribe: () => { self.authListeners.delete(cb); } } } };
        },
        signInWithPassword: async () => ({ data: null, error: { message: 'non usato nei test' } }),
      },
      from: (table: string) => ({
        select: () => builder(table),
        upsert: (rows: Row[], opts: { onConflict: string }) => Promise.resolve(self.doUpsert(table, rows, opts.onConflict)),
      }),
    } as unknown as SupabaseClient;
  }
}

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';
