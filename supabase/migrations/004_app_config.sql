-- Tool Palestra: versione minima dell'app (P0, rilievo R-7).
--
-- NON APPLICARE senza autorizzazione esplicita. Si può applicare prima o dopo 003.
-- L'app legge `min_client_version`: se la propria versione è più vecchia mostra "Aggiorna l'app"
-- e non apre l'archivio. Se la tabella non esiste o non è leggibile l'app si apre comunque:
-- la barriera vera resta lato server (RLS e 003). Le versioni dell'app precedenti a questo controllo
-- non lo leggono: per quelle vale solo 003.
-- Il valore si alza a mano (SQL Editor) dopo un rilascio che deve escludere le versioni vecchie, es.:
--   update public.app_config set value = '0.2.0', updated_at = now() where key = 'min_client_version';
-- Ripristino: drop table public.app_config;

create table public.app_config (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table public.app_config enable row level security;
-- Sola lettura per tutti (anche prima dell'accesso). Nessuna policy di scrittura: si modifica solo dal pannello.
create policy "lettura configurazione" on public.app_config for select to anon, authenticated using (true);
revoke all on public.app_config from anon, authenticated;
grant select on public.app_config to anon, authenticated;

insert into public.app_config (key, value) values ('min_client_version', '0.1.0');
