import type { SupabaseClient } from '@supabase/supabase-js';
import { version } from '../../package.json';

/** Versione di questa build (da package.json). */
export const APP_VERSION: string = version;

/** Confronto di versioni "x.y.z" (parti mancanti = 0, parti non numeriche = 0). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Versione minima richiesta dal server (tabella app_config, migrazione 004).
 * null se non disponibile (offline, tabella assente, errore): l'app si apre comunque, perché la barriera
 * vera è lato server. Non blocca mai l'uso offline.
 */
export async function fetchMinVersion(client: SupabaseClient): Promise<string | null> {
  try {
    const { data, error } = await client.from('app_config').select('value').eq('key', 'min_client_version').maybeSingle();
    if (error || !data) return null;
    const v = (data as { value?: unknown }).value;
    return typeof v === 'string' && /^\d+(\.\d+){0,2}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export const isOutdated = (min: string | null, current = APP_VERSION) => min != null && compareVersions(current, min) < 0;
