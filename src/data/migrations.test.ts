// Controlli statici sulle migrazioni SQL (non provano il database reale: vedi R1–R3 e le verifiche di 005).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(__dirname, '../../supabase/migrations');
const read = (f: string) => readFileSync(resolve(dir, f), 'utf8');
const code = (f: string) => read(f).split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
/** Solo SQL eseguibile: i testi tra apici (messaggi, format) diventano ''. */
const executable = (f: string) => code(f).replace(/'(?:[^']|'')*'/g, "''");
const FILES = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const DATA_TABLES = ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile'];
const FN = 'set_synced_at()';

test('le migrazioni sono numerate in ordine', () => {
  expect(FILES).toEqual(['001_init.sql', '002_strava.sql', '003_user_id_esplicito.sql', '004_app_config.sql', '005_privilegi_minimi.sql']);
});

test('003 toglie il default di user_id da tutte e 5 le tabelle dati, senza toccare policy o dati', () => {
  const sql = code('003_user_id_esplicito.sql');
  for (const t of DATA_TABLES) expect(sql).toMatch(new RegExp(`alter table public\\.${t}\\s+alter column user_id drop default;`));
  expect(sql).not.toMatch(/drop policy|drop table|delete from|truncate|update public\./i);
});

test('003 non contiene BEGIN/COMMIT (la CLI la esegue già in una transazione)', () => {
  expect(code('003_user_id_esplicito.sql')).not.toMatch(/^\s*(begin|commit|rollback)\s*;/im);
});

test('001 ha la policy con using e with check su tutte le tabelle dati', () => {
  const sql = read('001_init.sql');
  expect(sql).toMatch(/for all to authenticated using \(user_id = auth\.uid\(\)\) with check \(user_id = auth\.uid\(\)\)/);
  for (const t of DATA_TABLES) expect(sql).toContain(`'${t}'`);
});

test('004: app_config in sola lettura, nessuna policy di scrittura, nessun dato personale', () => {
  const sql = code('004_app_config.sql');
  expect(sql).toMatch(/enable row level security/);
  expect(sql).toMatch(/for select to anon, authenticated using \(true\)/);
  expect(sql).not.toMatch(/for (all|insert|update|delete)\b/i);
  expect(sql).toMatch(/grant select on public\.app_config to anon, authenticated;/);
  expect(sql).not.toMatch(/user_id/);
});

// ---------------------------------------------------------------------------
// SIMULAZIONE dei privilegi (non prova PostgreSQL: riproduce la semantica documentata sui dati del modello).
// Distingue:
//   - ACL DIRETTE per ruolo (compreso 'public' = PUBLIC);
//   - privilegi tramite PUBLIC;
//   - privilegi EREDITATI tramite appartenenze con inherit su ogni legame;
//   - ruoli RAGGIUNGIBILI con SET ROLE (set su ogni legame) e i loro privilegi.
// Stato iniziale = solo ciò che è stato OSSERVATO nel database reale il 4/12/2026:
//   - tabelle (R1.3, acl_dirette): grant diretti di tutti gli 8 privilegi ad anon, authenticated, service_role;
//     nessun grant a PUBLIC;
//   - set_synced_at() (R1.7): grant diretto di EXECUTE a PUBLIC. Grant diretti ad altri ruoli non osservati;
//   - appartenenze di anon/authenticated: NON osservate in R1 [ND]. Il grafo reale lo controlla la verifica
//     interna di 005; qui si usano grafi sintetici per provare la logica di quella verifica.
// ---------------------------------------------------------------------------
const TABLE_PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
const ALLOWED: Record<string, string[]> = { anon: [], authenticated: ['SELECT', 'INSERT', 'UPDATE'] };
const OBSERVED_TABLE_DIRECT_ROLES = ['anon', 'authenticated', 'service_role'];
const OBSERVED_FUNCTION_DIRECT_ROLES = ['public'];
const LIMITE_LIVELLI = 20;

type Acl = Map<string, Map<string, Set<string>>>; // oggetto → ruolo (o 'public') → privilegi diretti
interface Model {
  diretti: Acl;
  functionConfig: Map<string, string[]>;
  revokedAllPerFile: Map<string, Set<string>>; // file → tabelle con "revoke all ... from anon, authenticated"
  grantOption: string[]; // istruzioni GRANT con WITH GRANT OPTION
}
interface Legame { member: string; role: string; inherit: boolean; set: boolean }
interface Attributi { super?: boolean; bypassrls?: boolean }
/** Privilegio di colonna diretto di un ruolo (go = WITH GRANT OPTION). */
interface ColPriv { t: string; col: string; p: string; go: boolean }

const norm = (name: string) => name.trim().replace(/^table\s+/i, '').replace(/^public\./i, '').replace(/"/g, '').toLowerCase();
const splitList = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

function apply(m: Model, file: string, verb: 'grant' | 'revoke', privs: string[], objects: string[], roles: string[]) {
  for (const o of objects) {
    const perRole = m.diretti.get(o);
    if (!perRole) throw new Error(`${file}: ${verb} su oggetto inesistente ${o}`);
    const isFunction = o.endsWith('()');
    const expanded = privs.flatMap((p) => (p === 'ALL' || p === 'ALL PRIVILEGES' ? (isFunction ? ['EXECUTE'] : TABLE_PRIVS) : [p]));
    for (const r of roles) {
      const set = perRole.get(r) ?? new Set<string>();
      for (const p of expanded) {
        if (verb === 'grant') set.add(p); else set.delete(p);
      }
      if (set.size || perRole.has(r)) perRole.set(r, set);
    }
    if (verb === 'revoke' && expanded.length === TABLE_PRIVS.length && roles.includes('anon') && roles.includes('authenticated')) {
      if (!m.revokedAllPerFile.has(file)) m.revokedAllPerFile.set(file, new Set());
      m.revokedAllPerFile.get(file)!.add(o);
    }
  }
}

function buildModel(upTo = FILES.length): Model {
  const m: Model = { diretti: new Map(), functionConfig: new Map(), revokedAllPerFile: new Map(), grantOption: [] };
  for (const file of FILES.slice(0, upTo)) {
    const sql = code(file);
    for (const [, t] of sql.matchAll(/create table public\.(\w+)/gi)) {
      m.diretti.set(t.toLowerCase(), new Map(OBSERVED_TABLE_DIRECT_ROLES.map((r) => [r, new Set(TABLE_PRIVS)])));
    }
    for (const [, f] of sql.matchAll(/create (?:or replace )?function public\.(\w+)\(\)/gi)) {
      m.diretti.set(`${f.toLowerCase()}()`, new Map(OBSERVED_FUNCTION_DIRECT_ROLES.map((r) => [r, new Set(['EXECUTE'])])));
    }
    // GRANT dentro il ciclo di 001: execute format('grant ... on public.%I to ...', t) per l'array del foreach.
    const loop = sql.match(/foreach t in array array\[([^\]]+)\] loop([\s\S]*?)end loop/i);
    if (loop) {
      const tables = splitList(loop[1]).map((x) => x.replace(/'/g, '').toLowerCase());
      for (const [, verb, privs, roles] of loop[2].matchAll(/'(grant|revoke)\s+([\w ,]+?)\s+on\s+public\.%I\s+(?:to|from)\s+([\w ,]+)'/gi)) {
        apply(m, file, verb.toLowerCase() as 'grant' | 'revoke', splitList(privs.toUpperCase()), tables, splitList(roles.toLowerCase()));
      }
    }
    // GRANT/REVOKE diretti (le istruzioni dentro execute format sono già gestite sopra).
    for (const stmt of sql.split(';')) {
      const s = stmt.replace(/\s+/g, ' ').trim();
      if (/execute format/i.test(s)) continue;
      if (/^grant\b/i.test(s) && /with grant option/i.test(s)) m.grantOption.push(`${file}: ${s}`);
      const g = s.replace(/ with grant option$/i, '').match(/^(grant|revoke) (.+?) on (function public\.\w+\(\)|(?:table )?[\w., ]+?) (to|from) ([\w ,]+)$/i);
      if (g) {
        const objects = /^function /i.test(g[3]) ? [g[3].replace(/^function public\./i, '').toLowerCase()] : splitList(g[3]).map(norm);
        apply(m, file, g[1].toLowerCase() as 'grant' | 'revoke', splitList(g[2].toUpperCase()), objects, splitList(g[5].toLowerCase()));
      }
      const a = s.match(/^alter function public\.(\w+\(\)) set (.+)$/i);
      if (a) m.functionConfig.set(a[1].toLowerCase(), [...(m.functionConfig.get(a[1].toLowerCase()) ?? []), a[2]]);
    }
  }
  return m;
}

const sorted = (s: Iterable<string> | undefined) => [...new Set(s ?? [])].sort();
/** ACL diretta del ruolo ('public' per PUBLIC). */
const diretti = (m: Model, obj: string, role: string) => sorted(m.diretti.get(obj)?.get(role));
const haVoceDiretta = (m: Model, obj: string, role: string) => m.diretti.get(obj)?.has(role) ?? false;

/** Catene di appartenenze a partire da un ruolo, come la CTE ricorsiva di 005/F1c (opzioni accumulate su ogni legame). */
function catene(grafo: Legame[], partenza: string) {
  const out: { ruolo: string; livello: number; eredita: boolean; setOk: boolean; percorso: string; troncata: boolean }[] = [];
  const visita = (ruolo: string, livello: number, eredita: boolean, setOk: boolean, percorso: string) => {
    if (livello > 0) {
      out.push({ ruolo, livello, eredita, setOk, percorso, troncata: livello === LIMITE_LIVELLI && grafo.some((l) => l.member === ruolo) });
    }
    if (livello >= LIMITE_LIVELLI) return;
    for (const l of grafo.filter((x) => x.member === ruolo)) {
      visita(l.role, livello + 1, eredita && l.inherit, setOk && l.set, `${percorso} -> ${l.role}`);
    }
  };
  visita(partenza, 0, true, true, partenza);
  return out;
}

/** Privilegi effettivi: diretti del ruolo ∪ PUBLIC ∪ diretti dei ruoli raggiunti con inherit su ogni legame. */
function effettivi(m: Model, obj: string, role: string, grafo: Legame[] = []) {
  const ereditati = catene(grafo, role).filter((c) => c.eredita).flatMap((c) => diretti(m, obj, c.ruolo));
  return sorted([...diretti(m, obj, role), ...diretti(m, obj, 'public'), ...ereditati]);
}

/** Simulazione della verifica di 005 sulle appartenenze e sui privilegi effettivi: restituisce i motivi di blocco. */
function verifica005(m: Model, grafo: Legame[], attributi: Record<string, Attributi> = {}, colonne: Record<string, ColPriv[]> = {}): string[] {
  const blocchi: string[] = [];
  // Privilegi di colonna effettivi: diretti del ruolo ∪ diretti dei ruoli raggiunti con inherit su ogni legame.
  const colEffettivi = (ruolo: string) => [...(colonne[ruolo] ?? []), ...catene(grafo, ruolo).filter((c) => c.eredita).flatMap((c) => colonne[c.ruolo] ?? [])];
  // Regole di 005: anon nessun privilegio di colonna; nessuno REFERENCES; nessuna GRANT OPTION di colonna.
  const vietata = (app: string, v: ColPriv) => app === 'anon' || v.p === 'REFERENCES' || v.go;
  const desc = (v: ColPriv) => `${v.p}${v.go ? ' WITH GRANT OPTION' : ''} su ${v.t}.${v.col}`;
  for (const app of ['anon', 'authenticated']) {
    // P6: attributi del ruolo dell'app, indipendenti dalle appartenenze.
    if (attributi[app]?.super) blocchi.push(`${app} è SUPERUSER`);
    if (attributi[app]?.bypassrls) blocchi.push(`${app} ha BYPASSRLS`);
    for (const c of catene(grafo, app)) {
      if (c.troncata) { blocchi.push(`troncata: ${c.percorso}`); continue; }
      if (!c.setOk) continue;
      if (attributi[c.ruolo]?.super || attributi[c.ruolo]?.bypassrls) blocchi.push(`SET ROLE verso superuser/bypassrls: ${c.percorso}`);
      for (const t of DATA_TABLES) {
        for (const p of effettivi(m, t, c.ruolo, grafo)) {
          if (!ALLOWED[app].includes(p)) blocchi.push(`SET ROLE ${c.percorso}: ${p} su ${t}`);
        }
      }
      if (effettivi(m, FN, c.ruolo, grafo).includes('EXECUTE')) blocchi.push(`SET ROLE ${c.percorso}: EXECUTE su ${FN}`);
      for (const v of colEffettivi(c.ruolo)) if (vietata(app, v)) blocchi.push(`SET ROLE ${c.percorso}: ${desc(v)}`);
    }
    for (const v of colEffettivi(app)) if (vietata(app, v)) blocchi.push(`${app} effettivo: ${desc(v)}`);
    for (const t of DATA_TABLES) {
      for (const p of effettivi(m, t, app, grafo)) if (!ALLOWED[app].includes(p)) blocchi.push(`${app} effettivo: ${p} su ${t}`);
    }
    if (effettivi(m, FN, app, grafo).includes('EXECUTE')) blocchi.push(`${app} effettivo: EXECUTE su ${FN}`);
  }
  return blocchi;
}

/** Riepilogo come il NOTICE di 005: percorsi (senza deduplicazione), ruoli distinti per identificativo, INHERIT, SET. */
function riepilogo(grafo: Legame[]) {
  const tutte = ['anon', 'authenticated'].flatMap((app) => catene(grafo, app));
  return { percorsi: tutte.length, distinti: new Set(tutte.map((c) => c.ruolo)).size,
    inherit: tutte.filter((c) => c.eredita).length, set: tutte.filter((c) => c.setOk).length };
}

/** Aggiunge al modello un ruolo sintetico con privilegi diretti (solo per gli scenari di prova). */
function conRuolo(m: Model, ruolo: string, privilegiTabelle: string[], execute = false): Model {
  const copia: Model = { ...m, diretti: new Map([...m.diretti].map(([o, r]) => [o, new Map([...r].map(([k, v]) => [k, new Set(v)]))])) };
  for (const t of DATA_TABLES) if (privilegiTabelle.length) copia.diretti.get(t)!.set(ruolo, new Set(privilegiTabelle));
  if (execute) copia.diretti.get(FN)!.set(ruolo, new Set(['EXECUTE']));
  return copia;
}

// --- Stato osservato e risultato di 005 ---------------------------------------------------------------

test('il modello riproduce lo stato osservato in R1.3 e R1.7 dopo 001 e 002', () => {
  const m = buildModel(2);
  for (const t of DATA_TABLES) {
    for (const r of OBSERVED_TABLE_DIRECT_ROLES) expect(diretti(m, t, r)).toEqual(sorted(TABLE_PRIVS));
    expect(diretti(m, t, 'public')).toEqual([]);
  }
  expect(diretti(m, 'strava_tokens', 'anon')).toEqual([]);
  expect(diretti(m, 'strava_tokens', 'authenticated')).toEqual([]);
  expect(diretti(m, FN, 'public')).toEqual(['EXECUTE']);
  expect(effettivi(m, FN, 'anon')).toEqual(['EXECUTE']); // tramite PUBLIC
  expect(effettivi(m, FN, 'authenticated')).toEqual(['EXECUTE']);
  for (const r of ['anon', 'authenticated', 'service_role']) expect(haVoceDiretta(m, FN, r)).toBe(false);
});

test('005: privilegi diretti ed effettivi esatti su ogni tabella dati', () => {
  const m = buildModel();
  for (const t of DATA_TABLES) {
    expect(diretti(m, t, 'anon')).toEqual([]);
    expect(effettivi(m, t, 'anon')).toEqual([]);
    expect(diretti(m, t, 'authenticated')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(effettivi(m, t, 'authenticated')).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(diretti(m, t, 'public')).toEqual([]);
    expect(diretti(m, t, 'service_role')).toEqual(sorted(TABLE_PRIVS)); // invariato
  }
});

test('005: niente DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN effettivi per i ruoli dell\'app', () => {
  const m = buildModel();
  for (const t of DATA_TABLES) {
    for (const r of ['anon', 'authenticated']) {
      for (const p of ['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) expect(effettivi(m, t, r)).not.toContain(p);
    }
  }
});

test('005: strava_tokens e app_config trattate a parte e non modificate', () => {
  const m = buildModel();
  expect(effettivi(m, 'strava_tokens', 'anon')).toEqual([]);
  expect(effettivi(m, 'strava_tokens', 'authenticated')).toEqual([]);
  expect(diretti(m, 'app_config', 'anon')).toEqual(['SELECT']);
  expect(diretti(m, 'app_config', 'authenticated')).toEqual(['SELECT']);
  expect(code('005_privilegi_minimi.sql')).not.toMatch(/strava_tokens|app_config/i);
});

test('005: service_role non compare in nessuna istruzione GRANT/REVOKE', () => {
  const stmts = code('005_privilegi_minimi.sql').split(';').filter((s) => /^\s*(grant|revoke)\b/i.test(s));
  expect(stmts.length).toBe(3);
  for (const s of stmts) expect(s).not.toMatch(/service_role/i);
});

test('005: set_synced_at() con search_path vuoto; nessun EXECUTE diretto o tramite PUBLIC per anon e authenticated', () => {
  const m = buildModel();
  expect(m.functionConfig.get(FN)).toEqual(["search_path = ''"]);
  for (const r of ['public', 'anon', 'authenticated']) expect(diretti(m, FN, r)).toEqual([]);
  for (const r of ['anon', 'authenticated']) expect(effettivi(m, FN, r)).toEqual([]);
  // service_role: nessuna affermazione (nessun grant diretto osservato, 005 non ne aggiunge).
  expect(haVoceDiretta(m, FN, 'service_role')).toBe(false);
});

test('nessuna migrazione concede privilegi WITH GRANT OPTION', () => {
  expect(buildModel().grantOption).toEqual([]);
  for (const f of FILES) expect(executable(f), f).not.toMatch(/with grant option/i);
});

// --- Appartenenze: simulazione su grafi sintetici --------------------------------------------------------

describe('simulazione delle appartenenze (grafi sintetici, non il database reale)', () => {
  const m = buildModel();

  test('stato con grafo vuoto (nessuna appartenenza): nessun blocco', () => {
    expect(verifica005(m, [])).toEqual([]);
  });

  test('appartenenza diretta con inherit verso un ruolo con DELETE: anon lo eredita, blocco', () => {
    const m2 = conRuolo(m, 'r_extra', ['DELETE']);
    const b = verifica005(m2, [{ member: 'anon', role: 'r_extra', inherit: true, set: false }]);
    expect(b).toContain('anon effettivo: DELETE su exercises');
  });

  test('appartenenza indiretta (anon → A → B) con inherit su entrambi i legami: ereditato, blocco', () => {
    const m2 = conRuolo(m, 'B', ['SELECT']);
    const g = [{ member: 'anon', role: 'A', inherit: true, set: false }, { member: 'A', role: 'B', inherit: true, set: false }];
    expect(effettivi(m2, 'body_logs', 'anon', g)).toEqual(['SELECT']);
    expect(verifica005(m2, g)).toContain('anon effettivo: SELECT su body_logs');
  });

  test('INHERIT FALSE sul primo legame: niente ereditarietà; con SET su tutti i legami il ruolo è assumibile, blocco', () => {
    const m2 = conRuolo(m, 'B', ['SELECT']);
    const g = [{ member: 'anon', role: 'A', inherit: false, set: true }, { member: 'A', role: 'B', inherit: true, set: true }];
    expect(effettivi(m2, 'body_logs', 'anon', g)).toEqual([]);
    expect(verifica005(m2, g)).toContain('SET ROLE anon -> A -> B: SELECT su body_logs');
  });

  test('catena mista: SET FALSE sul primo legame, TRUE sull\'ultimo; INHERIT FALSE: B non raggiungibile, nessun blocco', () => {
    const m2 = conRuolo(m, 'B', ['SELECT', 'DELETE'], true);
    const g = [{ member: 'anon', role: 'A', inherit: false, set: false }, { member: 'A', role: 'B', inherit: false, set: true }];
    expect(catene(g, 'anon').find((c) => c.ruolo === 'B')).toMatchObject({ setOk: false, eredita: false });
    expect(verifica005(m2, g)).toEqual([]);
  });

  test('catena mista: SET TRUE sul primo legame, FALSE sull\'ultimo: solo A è assumibile', () => {
    const g = [{ member: 'authenticated', role: 'A', inherit: false, set: true }, { member: 'A', role: 'B', inherit: false, set: false }];
    const c = catene(g, 'authenticated');
    expect(c.find((x) => x.ruolo === 'A')!.setOk).toBe(true);
    expect(c.find((x) => x.ruolo === 'B')!.setOk).toBe(false);
  });

  test('catena di tre ruoli con SET TRUE su ogni legame: il terzo è assumibile; con EXECUTE sulla funzione, blocco', () => {
    const m2 = conRuolo(m, 'C', [], true);
    const g = [{ member: 'anon', role: 'A', inherit: false, set: true }, { member: 'A', role: 'B', inherit: false, set: true },
      { member: 'B', role: 'C', inherit: false, set: true }];
    expect(catene(g, 'anon').find((x) => x.ruolo === 'C')).toMatchObject({ livello: 3, setOk: true, percorso: 'anon -> A -> B -> C' });
    expect(verifica005(m2, g)).toContain(`SET ROLE anon -> A -> B -> C: EXECUTE su ${FN}`);
  });

  test('ruolo assumibile con SET ROLE che ha BYPASSRLS: blocco anche senza privilegi sulle tabelle', () => {
    const b = verifica005(m, [{ member: 'authenticated', role: 'admin_x', inherit: false, set: true }], { admin_x: { bypassrls: true } });
    expect(b).toContain('SET ROLE verso superuser/bypassrls: authenticated -> admin_x');
  });

  test('authenticated assume con SET ROLE un ruolo con solo SELECT, INSERT, UPDATE: consentito, nessun blocco', () => {
    const m2 = conRuolo(m, 'r_ok', ['SELECT', 'INSERT', 'UPDATE']);
    expect(verifica005(m2, [{ member: 'authenticated', role: 'r_ok', inherit: false, set: true }])).toEqual([]);
  });

  test('lo stesso ruolo assumibile da anon: blocco (anon non ha privilegi consentiti)', () => {
    const m2 = conRuolo(m, 'r_ok', ['SELECT', 'INSERT', 'UPDATE']);
    expect(verifica005(m2, [{ member: 'anon', role: 'r_ok', inherit: false, set: true }])).toContain('SET ROLE anon -> r_ok: SELECT su exercises');
  });

  test('catena più lunga di 20 livelli: segnalata come troncata, blocco', () => {
    const g = Array.from({ length: 25 }, (_, i) => ({ member: i === 0 ? 'anon' : `R${i}`, role: `R${i + 1}`, inherit: false, set: false }));
    const c = catene(g, 'anon');
    expect(c.some((x) => x.troncata)).toBe(true);
    expect(verifica005(m, g).some((x) => x.startsWith('troncata: anon -> R1'))).toBe(true);
  });

  test('P1-a: ruolo raggiunto con SET da authenticated con SELECT WITH GRANT OPTION su UNA colonna: blocco', () => {
    const g = [{ member: 'authenticated', role: 'r_col', inherit: false, set: true }];
    const b = verifica005(m, g, {}, { r_col: [{ t: 'exercises', col: 'name', p: 'SELECT', go: true }] });
    expect(b).toEqual(['SET ROLE authenticated -> r_col: SELECT WITH GRANT OPTION su exercises.name']);
  });

  test('P1-a, controprova: lo stesso privilegio di colonna senza GRANT OPTION è consentito ad authenticated', () => {
    const g = [{ member: 'authenticated', role: 'r_col', inherit: false, set: true }];
    expect(verifica005(m, g, {}, { r_col: [{ t: 'exercises', col: 'name', p: 'SELECT', go: false }] })).toEqual([]);
  });

  test('P1-a: GRANT OPTION di colonna ereditata da authenticated: blocco anche senza SET', () => {
    const g = [{ member: 'authenticated', role: 'r_col', inherit: true, set: false }];
    const b = verifica005(m, g, {}, { r_col: [{ t: 'profile', col: 'data', p: 'UPDATE', go: true }] });
    expect(b).toEqual(['authenticated effettivo: UPDATE WITH GRANT OPTION su profile.data']);
  });

  test('P1-d: grafo a diamante, ogni percorso controllato senza deduplicazione; conteggi distinti', () => {
    // anon -> B -> C senza SET (visitato per primo), anon -> A -> C con SET: C con DELETE va bloccato.
    const m2 = conRuolo(m, 'C', ['DELETE']);
    const g = [{ member: 'anon', role: 'B', inherit: false, set: false }, { member: 'anon', role: 'A', inherit: true, set: true },
      { member: 'B', role: 'C', inherit: false, set: true }, { member: 'A', role: 'C', inherit: false, set: true }];
    expect(riepilogo(g)).toEqual({ percorsi: 4, distinti: 3, inherit: 1, set: 2 });
    expect(verifica005(m2, g)).toContain('SET ROLE anon -> A -> C: DELETE su exercises');
    expect(verifica005(m2, g).some((x) => x.includes('anon -> B -> C'))).toBe(false);
  });

  test('P6: authenticated con BYPASSRLS e nessuna appartenenza: blocco', () => {
    expect(verifica005(m, [], { authenticated: { bypassrls: true } })).toEqual(['authenticated ha BYPASSRLS']);
  });

  test('P6: anon con BYPASSRLS: blocco', () => {
    expect(verifica005(m, [], { anon: { bypassrls: true } })).toEqual(['anon ha BYPASSRLS']);
  });

  test('P6: authenticated con SUPERUSER: blocco', () => {
    expect(verifica005(m, [], { authenticated: { super: true } })).toEqual(['authenticated è SUPERUSER']);
  });

  test('P6: entrambi i ruoli senza SUPERUSER né BYPASSRLS: prosecuzione consentita', () => {
    expect(verifica005(m, [], { anon: { super: false, bypassrls: false }, authenticated: { super: false, bypassrls: false } })).toEqual([]);
  });

  test('catena di esattamente 20 livelli senza seguito: non troncata', () => {
    const g = Array.from({ length: 20 }, (_, i) => ({ member: i === 0 ? 'anon' : `R${i}`, role: `R${i + 1}`, inherit: false, set: false }));
    expect(catene(g, 'anon').some((x) => x.troncata)).toBe(false);
  });
});

// --- Controlli statici sul testo di 005 ---------------------------------------------------------------

test('005: codice della funzione, SECURITY INVOKER, trigger, policy e ruoli non modificati', () => {
  const sql = executable('005_privilegi_minimi.sql');
  expect(sql).not.toMatch(/create (or replace )?function|drop function|security definer/i);
  expect(sql).not.toMatch(/create trigger|drop trigger|alter trigger|disable trigger|enable trigger/i);
  expect(sql).not.toMatch(/create policy|drop policy|alter policy|disable row level|no force row level/i);
  expect(sql).not.toMatch(/delete from|truncate table|insert into|update public\.|drop table|alter table/i);
  expect(sql).not.toMatch(/alter default privileges|create (temp|temporary) /i);
  expect(sql).not.toMatch(/alter role|create role|drop role|grant \w+ to (anon|authenticated)\b|revoke \w+ from (anon|authenticated)\b/i);
  expect(sql).not.toMatch(/^\s*(begin|commit|rollback)\s*;/im);
  expect([...sql.matchAll(/alter function/gi)]).toHaveLength(1); // solo il search_path
});

test('005: contiene la verifica finale che annulla la transazione se lo stato non è quello atteso', () => {
  const sql = code('005_privilegi_minimi.sql');
  expect(sql).toMatch(/do \$verifica\$/);
  for (const frammento of ['has_table_privilege(\'anon\'', 'has_table_privilege(\'authenticated\'', 'service_role ha perso',
    'has_function_privilege(\'anon\'', 'search_path', 'prosecdef', 'tgtype = 23']) {
    expect(sql).toContain(frammento);
  }
});

test('005: postgres verificato come proprietario, non con has_*_privilege (inutile se fosse SUPERUSER)', () => {
  const sql = code('005_privilegi_minimi.sql');
  expect(sql).not.toMatch(/has_(table|function)_privilege\('postgres'/);
  expect(sql).toMatch(/select pg_get_userbyid\(c\.relowner\) from pg_class c where c\.oid = t\) <> 'postgres'/);
  expect(sql).toMatch(/select pg_get_userbyid\(pr\.proowner\) from pg_proc pr where pr\.oid = 'public\.set_synced_at\(\)'::regprocedure\) <> 'postgres'/);
});

test('005: GRANT OPTION effettiva verificata per SELECT, INSERT, UPDATE (tabella) e per le colonne', () => {
  const sql = code('005_privilegi_minimi.sql');
  expect(sql).toMatch(/foreach p in array array\['SELECT', 'INSERT', 'UPDATE'\] loop\s+if has_table_privilege\('authenticated', t, p \|\| ' WITH GRANT OPTION'\) then\s+raise exception/);
  expect(sql).toContain("has_any_column_privilege('authenticated', t,\n         'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,REFERENCES WITH GRANT OPTION')");
});

test('005: verifica delle appartenenze con opzioni accumulate, troncamento, attributi e privilegi dei ruoli assumibili', () => {
  const sql = code('005_privilegi_minimi.sql');
  const inizio = sql.indexOf('do $verifica$');
  const blocco = sql.slice(inizio, sql.indexOf("foreach t in array array['public.exercises'", inizio));
  // Tutti i legami, opzioni accumulate su ogni legame del percorso.
  expect(blocco).toMatch(/with recursive catena\(ruolo_app, ruolo, livello, eredita, set_ok, percorso\) as/);
  expect(blocco).toMatch(/select r\.rolname::text, r\.oid, 0, true, true, r\.rolname::text/);
  expect(blocco).toMatch(/c\.eredita and m\.inherit_option, c\.set_ok and m\.set_option/);
  expect(blocco).toMatch(/join pg_auth_members m on m\.member = c\.ruolo\s+where c\.livello < 20/);
  expect(blocco).not.toMatch(/where m\.inherit_option/); // qui si seguono tutti i legami, non solo quelli ereditati
  // Si esaminano TUTTI i ruoli raggiunti (anche quelli solo ereditati o senza opzioni): niente filtri su set_ok/eredita,
  // altrimenti una catena troncata raggiunta senza SET non bloccherebbe e il riepilogo sarebbe incompleto.
  expect(blocco).toMatch(/from catena k\s+join pg_roles ro on ro\.oid = k\.ruolo\s+where k\.livello > 0\s+loop/);
  // Catena troncata = blocco esplicito.
  expect(blocco).toMatch(/\(k\.livello = 20 and exists \(select 1 from pg_auth_members x where x\.member = k\.ruolo\)\) as troncata/);
  expect(blocco).toMatch(/if rec\.troncata then\s+raise exception '005: catena di appartenenze troncata/);
  // Ruoli assumibili con SET ROLE: attributi, privilegi su tabelle (anche GRANT OPTION e colonne), EXECUTE.
  expect(blocco).toMatch(/if rec\.set_ok then/);
  expect(blocco).toMatch(/if rec\.rolsuper or rec\.rolbypassrls then/);
  expect(blocco).toMatch(/has_table_privilege\(rec\.ruolo, t, p\)\s+and not \(rec\.ruolo_app = 'authenticated' and p in \('SELECT', 'INSERT', 'UPDATE'\)\)/);
  expect(blocco).toMatch(/has_table_privilege\(rec\.ruolo, t, p \|\| ' WITH GRANT OPTION'\)/);
  expect(blocco).toMatch(/has_any_column_privilege\(rec\.ruolo, t, 'REFERENCES'\)/);
  expect(blocco).toMatch(/has_function_privilege\(rec\.ruolo, 'public\.set_synced_at\(\)', 'EXECUTE'\)/);
  // Esito positivo dimostrato con un riepilogo.
  expect(sql).toMatch(/raise notice '005: verifica completata\. Perimetro: SOLO le appartenenze di anon e authenticated\./);
});

test('P6: SUPERUSER e BYPASSRLS di anon e authenticated controllati direttamente, prima e fuori dalla ricorsione, senza modifiche ai ruoli', () => {
  const sql = code('005_privilegi_minimi.sql');
  const inizio = sql.indexOf('do $verifica$');
  // Testo normalizzato (spazi singoli): confronti letterali, senza espressioni regolari.
  const p6 = sql.slice(inizio, sql.indexOf('with recursive catena(ruolo_app, ruolo, livello', inizio)).replace(/\s+/g, ' ');
  expect(p6).toContain("if (select count(*) from pg_roles r where r.rolname in ('anon', 'authenticated')) <> 2 then raise exception");
  expect(p6).toContain("for rec in select r.rolname, r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname in ('anon', 'authenticated') loop");
  expect(p6).toContain("if rec.rolsuper then raise exception '005: il ruolo % è SUPERUSER");
  expect(p6).toContain("if rec.rolbypassrls then raise exception '005: il ruolo % ha BYPASSRLS");
  expect(p6).not.toMatch(/pg_auth_members|livello/); // indipendente dalle appartenenze
  expect(executable('005_privilegi_minimi.sql')).not.toMatch(/alter role|rolsuper\s*:?=|rolbypassrls\s*:?=|nobypassrls|nosuperuser/i);
});

test('P1-a: GRANT OPTION di colonna bloccata per i ruoli raggiunti con SET, senza revoche automatiche', () => {
  const sql = code('005_privilegi_minimi.sql');
  const inizio = sql.indexOf('if rec.set_ok then');
  const ramo = sql.slice(inizio, sql.indexOf("foreach t in array array['public.exercises'", inizio));
  expect(ramo).toMatch(/if has_any_column_privilege\(rec\.ruolo, t,\s+'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,REFERENCES WITH GRANT OPTION'\) then\s+raise exception '005: % raggiunge % con SET su ogni legame, che ha privilegi di colonna WITH GRANT OPTION/);
  expect(executable('005_privilegi_minimi.sql').slice(executable('005_privilegi_minimi.sql').indexOf('do $verifica$'))).not.toMatch(/\b(revoke|grant)\s/i);
});

test('P1-b: il commento su set_ok distingue anon/authenticated dal percorso reale authenticator (R1.10)', () => {
  const testo = read('005_privilegi_minimi.sql');
  expect(testo).toMatch(/set_ok  = set_option su TUTTI i legami: il ruolo raggiunto SAREBBE assumibile con SET ROLE se anon o\n\s+--\s+authenticated fossero l'utente di sessione\./);
  expect(testo).toMatch(/set_ok NON descrive quindi il\n\s+--\s+percorso reale di SET ROLE delle API \(authenticator -> ruolo scelto dal JWT firmato\)/);
  expect(testo).toMatch(/vedi R1\.10 in docs\/sicurezza\/005-privilegi-minimi\.md/);
  expect(testo).not.toMatch(/si può assumere con SET ROLE lungo quel percorso|può assumere con SET ROLE/);
});

test('P1-c/P1-d: NOTICE con perimetro esplicito, esclusioni e quattro conteggi distinti', () => {
  const sql = code('005_privilegi_minimi.sql');
  const notice = sql.slice(sql.indexOf('raise notice'), sql.indexOf('n_set;', sql.indexOf('raise notice')) + 6);
  expect(notice).toContain('Perimetro: SOLO le appartenenze di anon e authenticated');
  expect(notice).toContain('Percorsi esaminati: %; ruoli distinti raggiunti: %; percorsi con INHERIT: %; percorsi con SET ROLE: %');
  expect(notice).toContain('NON certifica: il percorso authenticator, i ruoli selezionabili tramite JWT, la configurazione reale di PostgREST (subordinati a R1.10)');
  expect(notice).toMatch(/n_percorsi, cardinality\(visti\), n_eredita, n_set;$/);
  // Ruoli distinti per oid; nessuna deduplicazione dei percorsi prima dei controlli.
  expect(sql).toMatch(/visti oid\[\] := '\{\}';/);
  expect(sql).toMatch(/n_percorsi := n_percorsi \+ 1;\s+if not \(rec\.ruolo = any\(visti\)\) then\s+visti := visti \|\| rec\.ruolo;/);
  const ciclo = sql.slice(sql.indexOf('with recursive catena(ruolo_app, ruolo, livello'), sql.indexOf('if rec.troncata then'));
  expect(ciclo).not.toMatch(/\bdistinct\b|group by/i);
});

test('005: privilegi di colonna residui (effettivi) fermano la migrazione con diagnosi dell\'origine, senza revoche', () => {
  const sql = code('005_privilegi_minimi.sql');
  expect(sql).toContain("has_any_column_privilege('anon', t, 'SELECT,INSERT,UPDATE,REFERENCES')");
  expect(sql).toContain("has_any_column_privilege('authenticated', t, 'REFERENCES')");
  expect(sql).toMatch(/with recursive catena\(ruolo_app, ruolo, percorso, livello\) as/);
  expect(sql).toMatch(/join pg_auth_members m on m\.member = c\.ruolo\s+where m\.inherit_option and c\.livello < 20/);
  expect(sql).toMatch(/when a\.grantee = 0 then 'grant a PUBLIC'/);
  expect(sql).toMatch(/when k\.livello = 0 then 'grant diretto'/);
  expect(sql).toMatch(/else 'ereditato tramite ' \|\| k\.percorso/);
  expect(sql).toMatch(/join catena k on \(a\.grantee = k\.ruolo\) or \(a\.grantee = 0 and k\.livello = 0\)/);
  expect(sql).toMatch(/\(k\.ruolo_app = 'anon' or a\.privilege_type = 'REFERENCES'\)/);
  expect(sql).toMatch(/pg_get_userbyid\(a\.grantor\)/);
  expect(sql).toMatch(/origine non trovata nelle ACL di colonna/);
  expect(sql).toMatch(/raise exception '005: privilegi di colonna residui/);
  // La verifica delle appartenenze (con blocco sulle catene troncate) viene PRIMA della diagnosi delle colonne.
  expect(sql.indexOf('as troncata')).toBeLessThan(sql.indexOf('origine non trovata nelle ACL di colonna'));
});

test('nessuna migrazione concede o revoca privilegi di colonna', () => {
  for (const f of FILES) expect(executable(f), f).not.toMatch(/(grant|revoke)\s+[\w ,]+\s*\([^)]*\)\s+on\b/i);
});

test('trigger: 001 crea esattamente un <tabella>_synced_at per ciascuna tabella dati e nessuna migrazione successiva li tocca', () => {
  const loop = code('001_init.sql').match(/foreach t in array array\[([^\]]+)\] loop([\s\S]*?)end loop/i)!;
  const tabelle = splitList(loop[1]).map((x) => x.replace(/'/g, ''));
  expect(tabelle.sort()).toEqual([...DATA_TABLES].sort());
  const creazioni = [...loop[2].matchAll(/create trigger %I before insert or update on public\.%I for each row execute function public\.set_synced_at\(\)', t \|\| '_synced_at', t\)/gi)];
  expect(creazioni).toHaveLength(1); // una per iterazione del ciclo = una per tabella
  for (const f of FILES.filter((x) => x !== '001_init.sql')) {
    expect(executable(f), f).not.toMatch(/(create|drop|alter)\s+trigger|(enable|disable)\s+trigger/i);
  }
});

test('005: la verifica controlla per ogni tabella esattamente un trigger attivo con nome, funzione e tipo attesi', () => {
  const sql = code('005_privilegi_minimi.sql');
  const ciclo = sql.match(/foreach t in array array\['public\.exercises'[^\]]+\]::regclass\[\] loop([\s\S]*?)\n  end loop;/);
  expect(ciclo).not.toBeNull();
  const corpo = ciclo![1];
  expect(corpo).toMatch(/select count\(\*\) from pg_trigger tr where tr\.tgrelid = t and not tr\.tgisinternal\) <> 1/);
  expect(corpo).toMatch(/tr\.tgname = \(select c\.relname from pg_class c where c\.oid = t\) \|\| '_synced_at'/);
  expect(corpo).toMatch(/tr\.tgfoid = 'public\.set_synced_at\(\)'::regprocedure/);
  expect(corpo).toMatch(/tr\.tgenabled = 'O' and tr\.tgtype = 23/);
});

test('003 e 004 non sono modificate da 005 (stato del modello dopo 004 su app_config invariato)', () => {
  expect(diretti(buildModel(4), 'app_config', 'anon')).toEqual(diretti(buildModel(), 'app_config', 'anon'));
  expect(diretti(buildModel(4), 'app_config', 'authenticated')).toEqual(diretti(buildModel(), 'app_config', 'authenticated'));
});

test('nessuna tabella resta con i privilegi predefiniti per anon/authenticated alla fine delle migrazioni', () => {
  const m = buildModel();
  for (const [obj] of m.diretti) {
    if (obj.endsWith('()')) continue;
    for (const r of ['anon', 'authenticated']) expect(effettivi(m, obj, r), `${obj}/${r}`).not.toEqual(sorted(TABLE_PRIVS));
  }
});

test('regola per il futuro: dalla 004 in poi ogni create table revoca tutto ad anon e authenticated nello stesso file', () => {
  const m = buildModel();
  for (const file of FILES.filter((f) => f >= '004')) {
    for (const [, t] of code(file).matchAll(/create table public\.(\w+)/gi)) {
      expect(m.revokedAllPerFile.get(file)?.has(t.toLowerCase()), `${file}: ${t} senza revoke esplicito`).toBe(true);
    }
  }
});

// ---------------------------------------------------------------------------
// Documento privato di 005 (docs/ è esclusa da Git): in CI il file non c'è e questi controlli risultano
// SALTATI in modo dichiarato; in locale vengono eseguiti.
// ---------------------------------------------------------------------------
const DOC = resolve(__dirname, '../../docs/sicurezza/005-privilegi-minimi.md');
const docPresente = existsSync(DOC);
const sezione = (titolo: string, successivo: string) => {
  const t = readFileSync(DOC, 'utf8');
  return t.slice(t.indexOf(titolo), t.indexOf(successivo, t.indexOf(titolo) + 1));
};

describe.skipIf(!docPresente)('documento 005 (solo in locale)', () => {
  test('F2: anche senza voci da ripristinare lo SQL di ripristino non diventa NULL (COALESCE)', () => {
    const f2 = sezione('## F2', '## R1.9');
    expect(f2).toMatch(/\|\| E'\\n' \|\| coalesce\(\(select string_agg\(stmt, E'\\n' order by ordine, stmt\) from voci\), ''\) as sql_di_ripristino/);
    expect(f2).not.toMatch(/\|\| E'\\n' \|\| \(select string_agg/);
  });

  test('F2: restano le condizioni di blocco (grantor diverso, impostazioni non ripristinabili)', () => {
    const f2 = sezione('## F2', '## R1.9');
    expect(f2).toMatch(/\(select count\(\*\) from voci where grantor_diverso\) as voci_con_grantor_diverso_dal_proprietario/);
    expect(f2).toMatch(/-- BLOCCO: proconfig non nullo/);
    expect(f2).toMatch(/\*\*BLOCCO\*\*/);
  });

  test('F1c: catene indirette, INHERIT e SET accumulati su ogni legame, catena troncata segnalata', () => {
    const f1c = sezione('### F1c', '## F2');
    expect(f1c).toMatch(/with recursive catena/);
    expect(f1c).toMatch(/c\.eredita and m\.inherit_option, c\.set_possibile and m\.set_option/);
    expect(f1c).not.toMatch(/c\.eredita and m\.inherit_option, m\.set_option/);
    expect(f1c).toMatch(/\(k\.livello = 20 and exists \(select 1 from pg_auth_members x where x\.member = k\.ruolo\)\) as catena_troncata/);
    expect(f1c).toMatch(/r\.rolsuper as superuser, r\.rolbypassrls as bypassrls/);
  });

  test('R1.10/R1.11: authenticator con SET accumulato, elenco chiuso, nessun valore segreto mostrato; R1.7 non dichiarata completa', () => {
    const r110 = sezione('## R1.10', '## R1.11');
    expect(r110).toContain("where m.member = 'authenticator'::regrole");
    expect(r110).toContain('c.eredita and m.inherit_option, c.set_possibile and m.set_option');
    expect(r110).toContain("fuori dall'elenco `anon`, `authenticated`, `service_role`");
    expect(r110).toContain("else '(valore non mostrato)' end as valore");
    const r111 = sezione('## R1.11', '## R2.2-post');
    expect(r111).toContain("has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')");
    expect(r111).toContain('**Non esiste un inventario completo**');
  });
});
