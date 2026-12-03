// Controlli statici sulle migrazioni SQL (non provano il database reale: vedi R1–R3).
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(__dirname, '../../supabase/migrations');
const read = (f: string) => readFileSync(resolve(dir, f), 'utf8');
const code = (f: string) => read(f).split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
const DATA_TABLES = ['exercises', 'set_logs', 'body_logs', 'run_logs', 'profile'];

test('le migrazioni sono numerate in ordine', () => {
  expect(readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()).toEqual(['001_init.sql', '002_strava.sql', '003_user_id_esplicito.sql', '004_app_config.sql']);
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
