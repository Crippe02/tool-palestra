-- Tool Palestra: privilegi minimi (rilievi R1-A e R1-B delle verifiche del 4/12/2026).
--
-- NON APPLICARE senza autorizzazione esplicita. Prima dell'applicazione acquisire la fotografia delle ACL
-- e lo SQL di ripristino (docs/sicurezza/005-privilegi-minimi.md, sezioni F1 e F2).
--
-- Compatibilità: le versioni 0.1.0 e 0.2.0 dell'app usano sulle tabelle dati solo upsert
-- (INSERT ... ON CONFLICT DO UPDATE: servono INSERT, UPDATE e SELECT) e select. Nessuna cancellazione.
-- La funzione Strava usa service_role, che questa migrazione non tocca.
-- Non modifica: service_role, strava_tokens, app_config, policy, trigger, codice di set_synced_at().
--
-- Transazione: niente BEGIN/COMMIT (la CLI esegue ogni migrazione in una transazione). Dal SQL Editor
-- incollare il contenuto tra `begin;` e `commit;`. Il blocco di verifica finale solleva un errore se lo
-- stato ottenuto non è quello atteso: la transazione viene annullata per intero.

-- R1-A: tabelle dati. anon nessun privilegio; authenticated solo SELECT, INSERT, UPDATE (niente DELETE).
revoke all on table public.exercises, public.set_logs, public.body_logs, public.run_logs, public.profile
  from anon, authenticated;
grant select, insert, update on table public.exercises, public.set_logs, public.body_logs, public.run_logs, public.profile
  to authenticated;

-- R1-B: funzione dei trigger. Codice invariato, resta SECURITY INVOKER; search_path vuoto
-- (pg_catalog, quindi now(), resta sempre risolvibile); non eseguibile dai ruoli dell'app.
alter function public.set_synced_at() set search_path = '';
revoke execute on function public.set_synced_at() from public, anon, authenticated;

-- Verifica nella stessa transazione: qualsiasi differenza annulla tutta la migrazione.
do $verifica$
declare
  t regclass;
  p text;
  residui text;
  rec record;
  v_tabelle constant regclass[] := array['public.exercises', 'public.set_logs', 'public.body_logs', 'public.run_logs', 'public.profile']::regclass[];
  v_privilegi constant text[] := array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
  n_percorsi int := 0;   -- percorsi esaminati (un ruolo raggiunto per due strade conta due volte)
  visti oid[] := '{}';   -- ruoli distinti raggiunti, per oid (non per nome né per percorso)
  n_eredita int := 0;    -- percorsi con INHERIT su ogni legame
  n_set int := 0;        -- percorsi con SET su ogni legame
begin
  -- P6: attributi dei ruoli dell'app, controllati direttamente (indipendente dalla ricorsione sulle appartenenze,
  -- che esamina solo i ruoli raggiunti, livello > 0). Nessuna modifica dei ruoli: solo BLOCCO.
  if (select count(*) from pg_roles r where r.rolname in ('anon', 'authenticated')) <> 2 then
    raise exception '005: i ruoli anon e authenticated non sono entrambi presenti (situazione non prevista)';
  end if;
  for rec in
    select r.rolname, r.rolsuper, r.rolbypassrls
      from pg_roles r
     where r.rolname in ('anon', 'authenticated')
  loop
    if rec.rolsuper then
      raise exception '005: il ruolo % è SUPERUSER: non consentito per un ruolo dell''app (nessuna correzione automatica)', rec.rolname;
    end if;
    if rec.rolbypassrls then
      raise exception '005: il ruolo % ha BYPASSRLS: la RLS non lo limiterebbe (nessuna correzione automatica)', rec.rolname;
    end if;
  end loop;

  -- Appartenenze di anon e authenticated, dirette e indirette, su ogni legame (qualsiasi opzione).
  --   eredita = inherit_option su TUTTI i legami del percorso: i privilegi del ruolo raggiunto valgono per il ruolo
  --             dell'app (sono già inclusi nei has_*_privilege su anon/authenticated più sotto);
  --   set_ok  = set_option su TUTTI i legami: il ruolo raggiunto SAREBBE assumibile con SET ROLE se anon o
  --             authenticated fossero l'utente di sessione. Non lo sono: SET ROLE controlla le appartenenze
  --             dell'utente di sessione, che per le API PostgREST è authenticator. set_ok NON descrive quindi il
  --             percorso reale di SET ROLE delle API (authenticator -> ruolo scelto dal JWT firmato), che questa
  --             migrazione non verifica: vedi R1.10 in docs/sicurezza/005-privilegi-minimi.md.
  -- Controllo prudenziale: un ruolo con set_ok non deve avere privilegi oltre quelli consentiti al ruolo dell'app
  -- (di tabella, di colonna, con GRANT OPTION), né SUPERUSER/BYPASSRLS, né EXECUTE su set_synced_at().
  -- Ogni percorso è controllato singolarmente: nessuna deduplicazione prima dei controlli.
  -- Una catena oltre il limite di 20 livelli blocca tutto:
  -- la verifica sarebbe incompleta. Le catene non possono essere cicliche (PostgreSQL lo impedisce).
  -- Eseguito PRIMA degli altri controlli, così anche la diagnosi delle colonne opera su un grafo verificato per intero.
  for rec in
    with recursive catena(ruolo_app, ruolo, livello, eredita, set_ok, percorso) as (
      select r.rolname::text, r.oid, 0, true, true, r.rolname::text
        from pg_roles r
       where r.rolname in ('anon', 'authenticated')
      union all
      select c.ruolo_app, m.roleid, c.livello + 1, c.eredita and m.inherit_option, c.set_ok and m.set_option,
             c.percorso || ' -> ' || pg_get_userbyid(m.roleid)
        from catena c
        join pg_auth_members m on m.member = c.ruolo
       where c.livello < 20
    )
    select k.ruolo_app, k.ruolo, k.livello, k.eredita, k.set_ok, k.percorso,
           ro.rolname as nome, ro.rolsuper, ro.rolbypassrls,
           (k.livello = 20 and exists (select 1 from pg_auth_members x where x.member = k.ruolo)) as troncata
      from catena k
      join pg_roles ro on ro.oid = k.ruolo
     where k.livello > 0
  loop
    n_percorsi := n_percorsi + 1;
    if not (rec.ruolo = any(visti)) then
      visti := visti || rec.ruolo;
    end if;
    if rec.troncata then
      raise exception '005: catena di appartenenze troncata a 20 livelli, verifica incompleta: %', rec.percorso;
    end if;
    if rec.eredita then
      n_eredita := n_eredita + 1;
    end if;
    if rec.set_ok then
      n_set := n_set + 1;
      if rec.rolsuper or rec.rolbypassrls then
        raise exception '005: % raggiunge % con SET su ogni legame, che è SUPERUSER o BYPASSRLS: %', rec.ruolo_app, rec.nome, rec.percorso;
      end if;
      foreach t in array v_tabelle loop
        foreach p in array v_privilegi loop
          if has_table_privilege(rec.ruolo, t, p)
             and not (rec.ruolo_app = 'authenticated' and p in ('SELECT', 'INSERT', 'UPDATE')) then
            raise exception '005: % raggiunge % con SET su ogni legame, che ha % su % (non consentito): %', rec.ruolo_app, rec.nome, p, t, rec.percorso;
          end if;
          if p in ('SELECT', 'INSERT', 'UPDATE') and has_table_privilege(rec.ruolo, t, p || ' WITH GRANT OPTION') then
            raise exception '005: % raggiunge % con SET su ogni legame, che ha % WITH GRANT OPTION su %: %', rec.ruolo_app, rec.nome, p, t, rec.percorso;
          end if;
        end loop;
        if (rec.ruolo_app = 'anon' and has_any_column_privilege(rec.ruolo, t, 'SELECT,INSERT,UPDATE,REFERENCES'))
           or has_any_column_privilege(rec.ruolo, t, 'REFERENCES') then
          raise exception '005: % raggiunge % con SET su ogni legame, che ha privilegi di colonna non consentiti su %: %', rec.ruolo_app, rec.nome, t, rec.percorso;
        end if;
        -- GRANT OPTION di colonna (effettiva): non consentita a nessun ruolo raggiunto con SET. Nessuna revoca automatica.
        if has_any_column_privilege(rec.ruolo, t,
             'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,REFERENCES WITH GRANT OPTION') then
          raise exception '005: % raggiunge % con SET su ogni legame, che ha privilegi di colonna WITH GRANT OPTION su %: %', rec.ruolo_app, rec.nome, t, rec.percorso;
        end if;
      end loop;
      if has_function_privilege(rec.ruolo, 'public.set_synced_at()', 'EXECUTE') then
        raise exception '005: % raggiunge % con SET su ogni legame, che può eseguire set_synced_at(): %', rec.ruolo_app, rec.nome, rec.percorso;
      end if;
    end if;
  end loop;

  foreach t in array array['public.exercises', 'public.set_logs', 'public.body_logs', 'public.run_logs', 'public.profile']::regclass[] loop
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] loop
      if has_table_privilege('anon', t, p) then
        raise exception '005: anon ha ancora % su %', p, t;
      end if;
      if has_table_privilege('authenticated', t, p) <> (p in ('SELECT', 'INSERT', 'UPDATE')) then
        raise exception '005: privilegio % di authenticated su % diverso dall''atteso', p, t;
      end if;
    end loop;
    -- GRANT OPTION (effettiva, anche ereditata): authenticated non può ridistribuire i privilegi che conserva.
    foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
      if has_table_privilege('authenticated', t, p || ' WITH GRANT OPTION') then
        raise exception '005: authenticated ha % WITH GRANT OPTION su % (privilegio effettivo)', p, t;
      end if;
    end loop;
    if has_any_column_privilege('authenticated', t,
         'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,REFERENCES WITH GRANT OPTION') then
      raise exception '005: authenticated ha privilegi di colonna WITH GRANT OPTION su % (privilegio effettivo)', t;
    end if;
    -- Privilegi di colonna residui (effettivi): anon nessuno; authenticated nessun REFERENCES.
    -- Non si revocano qui: si interrompe con la diagnosi dell'origine di ogni voce: grant diretto, grant a PUBLIC,
    -- oppure ereditato tramite una catena di appartenenze a ruoli (solo i legami con inherit_option).
    -- Il limite di 20 livelli qui non può troncare: le catene più lunghe hanno già bloccato la migrazione all'inizio.
    if has_any_column_privilege('anon', t, 'SELECT,INSERT,UPDATE,REFERENCES')
       or has_any_column_privilege('authenticated', t, 'REFERENCES') then
      with recursive catena(ruolo_app, ruolo, percorso, livello) as (
        select r.rolname::text, r.oid, r.rolname::text, 0
          from pg_roles r
         where r.rolname in ('anon', 'authenticated')
        union all
        select c.ruolo_app, m.roleid, c.percorso || ' -> ' || pg_get_userbyid(m.roleid), c.livello + 1
          from catena c
          join pg_auth_members m on m.member = c.ruolo
         where m.inherit_option and c.livello < 20
      )
      select string_agg(format('%s.%s %s per %s: %s (grantor %s)', t, att.attname, a.privilege_type, k.ruolo_app,
                               case when a.grantee = 0 then 'grant a PUBLIC'
                                    when k.livello = 0 then 'grant diretto'
                                    else 'ereditato tramite ' || k.percorso end,
                               pg_get_userbyid(a.grantor)), '; ' order by att.attname, k.ruolo_app, k.livello)
        into residui
        from pg_attribute att
        cross join lateral aclexplode(att.attacl) as a
        join catena k on (a.grantee = k.ruolo) or (a.grantee = 0 and k.livello = 0)
       where att.attrelid = t and att.attnum > 0 and not att.attisdropped and att.attacl is not null
         and (k.ruolo_app = 'anon' or a.privilege_type = 'REFERENCES');
      raise exception '005: privilegi di colonna residui su % (non revocati, da valutare): %', t,
        coalesce(residui, 'origine non trovata nelle ACL di colonna: verificare privilegi di tabella e appartenenze (F1b, F1c)');
    end if;
    -- Esattamente un trigger non interno per tabella: <tabella>_synced_at, attivo, BEFORE INSERT OR UPDATE FOR EACH ROW.
    if (select count(*) from pg_trigger tr where tr.tgrelid = t and not tr.tgisinternal) <> 1
       or not exists (select 1 from pg_trigger tr
                       where tr.tgrelid = t and not tr.tgisinternal
                         and tr.tgname = (select c.relname from pg_class c where c.oid = t) || '_synced_at'
                         and tr.tgfoid = 'public.set_synced_at()'::regprocedure
                         and tr.tgenabled = 'O' and tr.tgtype = 23) then
      raise exception '005: il trigger di % non è esattamente uno, attivo e uguale all''atteso', t;
    end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE'] loop
      if not has_table_privilege('service_role', t, p) then
        raise exception '005: service_role ha perso % su %', p, t;
      end if;
    end loop;
    -- postgres resta il proprietario: il controllo dei privilegi della tabella non dipende dalle ACL.
    -- Non si usa has_table_privilege('postgres', ...): se postgres fosse SUPERUSER sarebbe sempre vero e non proverebbe nulla.
    if (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = t) <> 'postgres' then
      raise exception '005: il proprietario di % non è postgres (situazione non prevista)', t;
    end if;
  end loop;
  if has_function_privilege('anon', 'public.set_synced_at()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.set_synced_at()', 'EXECUTE') then
    raise exception '005: set_synced_at() ancora eseguibile da anon o authenticated';
  end if;
  if exists (select 1 from pg_proc pr, aclexplode(coalesce(pr.proacl, acldefault('f', pr.proowner))) a
              where pr.oid = 'public.set_synced_at()'::regprocedure and a.grantee = 0) then
    raise exception '005: set_synced_at() ancora eseguibile da PUBLIC';
  end if;
  -- Il proprietario della funzione resta postgres (stessa motivazione delle tabelle: niente has_function_privilege).
  if (select pg_get_userbyid(pr.proowner) from pg_proc pr where pr.oid = 'public.set_synced_at()'::regprocedure) <> 'postgres' then
    raise exception '005: il proprietario di set_synced_at() non è postgres (situazione non prevista)';
  end if;
  if not exists (select 1 from pg_proc pr, unnest(pr.proconfig) as c(voce)
                  where pr.oid = 'public.set_synced_at()'::regprocedure
                    and c.voce in ('search_path=""', 'search_path=')) then
    raise exception '005: search_path di set_synced_at() non vuoto';
  end if;
  if (select prosecdef from pg_proc where oid = 'public.set_synced_at()'::regprocedure) then
    raise exception '005: set_synced_at() non deve essere SECURITY DEFINER';
  end if;
  -- Esito positivo esplicito, limitato al suo perimetro: il grafo delle appartenenze di anon e authenticated.
  raise notice '005: verifica completata. Perimetro: SOLO le appartenenze di anon e authenticated. Percorsi esaminati: %; ruoli distinti raggiunti: %; percorsi con INHERIT: %; percorsi con SET ROLE: %; nessun privilegio non consentito. NON certifica: il percorso authenticator, i ruoli selezionabili tramite JWT, la configurazione reale di PostgREST (subordinati a R1.10).',
    n_percorsi, cardinality(visti), n_eredita, n_set;
end $verifica$;

-- Ripristino: NON usare un GRANT ALL generico. Eseguire lo SQL di ripristino generato PRIMA
-- dell'applicazione (docs/sicurezza/005-privilegi-minimi.md, F2), che riproduce le ACL fotografate.
