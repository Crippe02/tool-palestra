-- Tool Palestra: user_id sempre esplicito (P0 isolamento tra account).
--
-- NON APPLICARE senza autorizzazione esplicita. Va applicata DOPO che la versione dell'app con gli
-- archivi per utente (che invia sempre user_id) è stata pubblicata e i dispositivi si sono aggiornati.
--
-- Perché: con `default auth.uid()` un client che omette user_id (le versioni precedenti dell'app)
-- scrive sempre a nome della sessione corrente, e la policy `with check (user_id = auth.uid())`
-- lo accetta. Senza default, user_id resta NULL e la riga viene rifiutata: la policy `with check`
-- (valutata prima dei vincoli) dà errore RLS 42501, altrimenti scatta NOT NULL 23502. I client vecchi
-- vengono bloccati (la loro coda resta sul dispositivo, non va persa) invece di attribuire dati all'account sbagliato.
--
-- Transazione: il file NON contiene BEGIN/COMMIT perché la CLI di Supabase (`supabase db push`)
-- esegue già ogni migrazione in una transazione. Se la applichi dal SQL Editor, incolla il contenuto
-- tra `begin;` e `commit;` (procedura in docs/sicurezza/verifiche-remote-R1-R3.sql, sezione 003).
-- Le policy restano quelle di 001 (for all to authenticated, using + with check su user_id = auth.uid()).
-- Ripristino (rollback): eseguire per ogni tabella `alter column user_id set default auth.uid()`.

alter table public.exercises alter column user_id drop default;
alter table public.set_logs  alter column user_id drop default;
alter table public.body_logs alter column user_id drop default;
alter table public.run_logs  alter column user_id drop default;
alter table public.profile   alter column user_id drop default;

-- Controllo nella stessa transazione: nessuna tabella deve avere ancora un default su user_id.
do $$
declare n int;
begin
  select count(*) into n from information_schema.columns
   where table_schema = 'public' and column_name = 'user_id' and column_default is not null
     and table_name in ('exercises','set_logs','body_logs','run_logs','profile');
  if n <> 0 then raise exception 'user_id ha ancora un default in % tabelle', n; end if;
end $$;
