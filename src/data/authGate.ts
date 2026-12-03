import { isUserId } from './localStore';

/**
 * Offline il token scade dopo circa un'ora e Supabase restituisce sessione nulla.
 * Se su questo telefono si è già entrati, l'app si apre comunque con i dati locali:
 * il login serve solo la prima volta o dopo un'uscita esplicita.
 */
export function authView(s: { session: boolean | undefined; rememberedUser: string | null; signedOut: boolean }): 'loading' | 'login' | 'app' {
  if (s.session === true) return 'app';
  if (s.signedOut) return 'login';
  if (s.rememberedUser) return 'app';
  return s.session === undefined ? 'loading' : 'login';
}

/**
 * Il proprietario dell'archivio locale da aprire: l'utente della sessione oppure, senza sessione
 * (offline con token scaduto), l'ultimo utente entrato con una sessione valida. Mai email o nomi.
 */
export function resolveOwner(s: { sessionUserId: string | null | undefined; rememberedUser: string | null; signedOut: boolean }): string | null {
  if (s.sessionUserId) return isUserId(s.sessionUserId) ? s.sessionUserId : null;
  if (s.signedOut) return null;
  return isUserId(s.rememberedUser) ? s.rememberedUser : null;
}

const KEY = 'tool-palestra:user';
/** Copia una tantum dell'ultimo utente al primo avvio della versione con archivi per utente. */
export const LEGACY_HINT_KEY = 'tool-palestra:legacyHint';

export function getRememberedUser(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}
export function rememberUser(id: string): void {
  try { localStorage.setItem(KEY, id); } catch { /* storage non disponibile */ }
}
export function forgetUser(): void {
  try { localStorage.removeItem(KEY); } catch { /* storage non disponibile */ }
}

/**
 * Da chiamare prima di qualsiasi forgetUser(): conserva l'indizio sull'ultimo utente della versione
 * precedente, che altrimenti un SIGNED_OUT cancellerebbe. Non viene mai riscritto.
 */
export function snapshotLegacyHint(): void {
  try {
    if (localStorage.getItem(LEGACY_HINT_KEY) != null) return;
    const u = localStorage.getItem(KEY);
    localStorage.setItem(LEGACY_HINT_KEY, isUserId(u) ? u : 'none');
  } catch { /* storage non disponibile: la migrazione resterà bloccata in quarantena */ }
}

/** uuid, 'none' (nessun utente ricordato) o null (indizio non disponibile). */
export function getLegacyHint(): string | null {
  try { return localStorage.getItem(LEGACY_HINT_KEY); } catch { return null; }
}
