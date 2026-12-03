import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { supabase } from './data/supabaseClient';
import { LocalStore } from './data/localStore';
import { SyncEngine, type Remote } from './data/sync';
import { createSupabaseRemote } from './data/supabaseRemote';
import { seedIfEmpty } from './data/seed';
import { SyncContext } from './data/store';
import { authView, forgetUser, getRememberedUser, rememberUser, resolveOwner, snapshotLegacyHint } from './data/authGate';
import { checkLegacy, type LegacyCheck } from './data/legacyMigration';
import { APP_VERSION, fetchMinVersion, isOutdated } from './data/appVersion';
import { createStravaApi, StravaContext, stravaClientId, takeSavedState, type StravaApi } from './data/strava';
import { processStravaReturn } from './data/stravaBoot';
import { Login } from './ui/Login';
import { Shell } from './ui/Shell';
import { Screens } from './ui/Screens';
import { LegacyScreen } from './ui/LegacyScreen';

/**
 * Identità: il proprietario dell'archivio locale è l'UUID di Supabase (sessione) oppure, offline con
 * token scaduto, l'ultimo utente entrato. Gli eventi di accesso arrivano anche dalle altre schede
 * (auth-js usa un BroadcastChannel): un cambio di utente cambia ownerId e rimonta tutto l'archivio.
 */
function useAuth(client: SupabaseClient | null) {
  const [session, setSession] = useState<Session | null | undefined>(client ? undefined : null);
  // Prima di tutto: conserva l'indizio sull'ultimo utente della versione precedente.
  const [remembered, setRemembered] = useState<string | null>(() => { snapshotLegacyHint(); return getRememberedUser(); });
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    if (!client) return;
    const apply = (s: Session | null) => {
      setSession(s);
      if (s) { rememberUser(s.user.id); setRemembered(s.user.id); setSignedOut(false); }
    };
    client.auth.getSession().then(({ data }) => apply(data.session)).catch(() => setSession(null));
    const { data } = client.auth.onAuthStateChange((event, s) => {
      if (event === 'SIGNED_OUT') { forgetUser(); setRemembered(null); setSignedOut(true); }
      apply(s);
    });
    return () => data.subscription.unsubscribe();
  }, [client]);
  const view = authView({ session: session === undefined ? undefined : session != null, rememberedUser: remembered, signedOut });
  const ownerId = resolveOwner({ sessionUserId: session?.user.id, rememberedUser: remembered, signedOut });
  return { view: view === 'app' && !ownerId ? 'login' as const : view, ownerId };
}

interface EngineState { engine: SyncEngine; store: LocalStore; remote: Remote }

/**
 * Un motore per proprietario. Al cambio di utente (o allo smontaggio) il vecchio motore si ferma:
 * niente più scritture né invii, ascoltatori rimossi, archivio chiuso, memoria svuotata.
 */
function useEngine(client: SupabaseClient, ownerId: string, seedAllowed: React.MutableRefObject<boolean>) {
  const [state, setState] = useState<EngineState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const syncRef = useRef<() => void>(() => {});
  useEffect(() => {
    let cancelled = false;
    let engine: SyncEngine | null = null;
    let cleanup = () => {};
    (async () => {
      let store: LocalStore;
      try { store = await LocalStore.openForUser(ownerId); } catch (e) { if (!cancelled) setError((e as Error).message); return; }
      if (cancelled) { store.close(); return; }
      const remote = createSupabaseRemote(client, ownerId);
      const e = new SyncEngine(store, remote);
      engine = e;
      await e.init();
      if (cancelled || e.isStopped) return;
      store.onUnexpectedClose = () => { if (!cancelled) setError('L\'archivio è stato chiuso da un\'altra scheda o da un aggiornamento. Ricarica la pagina.'); };
      setState({ engine: e, store, remote });
      const syncAndSeed = async () => {
        try {
          const { pulled } = await e.sync();
          if (seedAllowed.current && !e.isStopped) await seedIfEmpty(e, pulled);
        } catch { /* motore fermato o rete assente: si riprova al prossimo evento */ }
      };
      const sync = () => { void syncAndSeed(); };
      syncRef.current = sync;
      const onVisibility = () => {
        if (document.visibilityState === 'visible') sync();
        else void e.flush(); // uscendo dall'app si prova a inviare subito
      };
      const onHide = () => { void e.flush(); };
      window.addEventListener('online', sync);
      window.addEventListener('offline', sync);
      window.addEventListener('pagehide', onHide);
      document.addEventListener('visibilitychange', onVisibility);
      const { data } = client.auth.onAuthStateChange((event, s) => {
        // Solo la sessione del proprietario fa partire una sincronizzazione.
        if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && s?.user.id === ownerId) sync();
      });
      cleanup = () => {
        window.removeEventListener('online', sync);
        window.removeEventListener('offline', sync);
        window.removeEventListener('pagehide', onHide);
        document.removeEventListener('visibilitychange', onVisibility);
        data.subscription.unsubscribe();
      };
      await syncAndSeed();
    })();
    return () => { cancelled = true; cleanup(); syncRef.current = () => {}; void engine?.stop(); };
  }, [client, ownerId, seedAllowed]);
  const syncNow = useCallback(() => syncRef.current(), []);
  return { state, error, syncNow };
}

function Header() {
  return <h1>Tool Palestra</h1>;
}

/**
 * Ritorno da Strava dopo "Collega Strava", e aggiornamento delle corse all'apertura.
 * Finché il collegamento non è finito l'app non mostra le schermate: altrimenti la sezione Corsa
 * chiederebbe lo stato a Strava prima del collegamento e direbbe "non collegato".
 */
function useStravaBoot(engine: SyncEngine | null, strava: StravaApi | null) {
  const [notice, setNotice] = useState<string | null>(null);
  const [fromCallback] = useState(() => /[?&](code|error)=/.test(location.search));
  const [connecting, setConnecting] = useState(fromCallback && strava != null);
  useEffect(() => {
    if (!engine || !strava) return; // Strava spento: nessuna chiamata
    (async () => {
      if (fromCallback) {
        const search = location.search;
        history.replaceState(null, '', location.pathname);
        setNotice(await processStravaReturn(search, takeSavedState(), strava));
        setConnecting(false);
      }
      if (!navigator.onLine) return;
      try { const r = await strava.sync(); if (r.connected) await engine.pull(); } catch { /* Strava non raggiungibile: si riprova dopo */ }
    })();
  }, [engine, strava, fromCallback]);
  return { notice, fromCallback, connecting };
}

function Authenticated({ client, ownerId }: { client: SupabaseClient; ownerId: string }) {
  // La scheda iniziale si scrive solo quando i dati della versione precedente sono risolti.
  const seedAllowed = useRef(false);
  const { state, error, syncNow } = useEngine(client, ownerId, seedAllowed);
  const engine = state?.engine ?? null;
  const [legacy, setLegacy] = useState<LegacyCheck | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [strava] = useState(() => (stravaClientId ? createStravaApi(client) : null));
  const { notice, fromCallback, connecting } = useStravaBoot(engine, strava);

  useEffect(() => {
    if (!state) return;
    let live = true;
    checkLegacy(state.store).then((r) => { if (live) setLegacy(r); }).catch((e: Error) => { if (live) setLegacy({ kind: 'unknown', error: e.message }); });
    return () => { live = false; };
  }, [state]);

  // Scheda iniziale: solo con i dati precedenti risolti oppure dopo la scelta esplicita di non importarli.
  // Anche allora seedIfEmpty scrive solo dopo un pull riuscito di esercizi e profilo e con zero esercizi:
  // offline o con pull fallito il seed è rinviato alla sincronizzazione successiva.
  const seedOk = legacy?.kind === 'absent' || legacy?.kind === 'done' || skipped;
  useEffect(() => {
    seedAllowed.current = seedOk;
    if (seedOk) syncNow();
  }, [seedOk, syncNow]);

  if (error) {
    return (
      <div className="wrap"><Header />
        <section className="card stack" role="alert">
          <h2>Archivio locale non utilizzabile</h2>
          <p>{error}</p>
          <p className="muted">Nessun dato è stato cancellato. Ricarica la pagina; se il problema resta, esporta i dati da un altro dispositivo e contatta l'assistenza.</p>
          <button className="btn" onClick={() => location.reload()}>Ricarica</button>
        </section>
      </div>
    );
  }
  if (!engine || !state || !legacy) return <div className="wrap"><Header /><p className="muted">Carico i dati…</p></div>;
  if (legacy.kind === 'quarantine' && !skipped) {
    return (
      <div className="wrap"><Header />
        <LegacyScreen store={state.store} remote={state.remote} snapshot={legacy.snapshot} hash={legacy.hash}
          online={navigator.onLine}
          verifyServerUser={async () => (await client.auth.getUser()).data.user?.id ?? null}
          onDone={() => { void engine.init().then(() => { setLegacy({ kind: 'done' }); }); }}
          onSkip={() => setSkipped(true)} />
      </div>
    );
  }
  if (legacy.kind === 'unknown' && !skipped) {
    return (
      <div className="wrap"><Header />
        <section className="card stack" role="alert">
          <h2>Dati della versione precedente</h2>
          <p>Non riesco a verificare in modo affidabile l'archivio della versione precedente ({legacy.error}). Resta conservato e non viene usato.</p>
          <button className="btn secondary" onClick={() => setSkipped(true)}>Continua</button>
        </section>
      </div>
    );
  }
  if (connecting) return <div className="wrap"><Header /><p className="muted">Collego Strava…</p></div>;
  const quarantined = legacy.kind === 'quarantine' || legacy.kind === 'unknown';
  const banner = (
    <>
      {quarantined && (
        <p className="card notice" role="status">
          I dati della versione precedente sono conservati ma non ancora verificati.{' '}
          <button className="btn secondary" onClick={() => setSkipped(false)}>Verifica</button>
        </p>
      )}
      {notice && <p className="card notice" role="status">{notice}</p>}
    </>
  );
  return (
    <SyncContext.Provider value={engine}>
      <StravaContext.Provider value={strava}>
        <Shell initialTab={fromCallback ? 'corsa' : 'oggi'} banner={banner}
          screens={(tab, go) => <Screens tab={tab} go={go} />} />
      </StravaContext.Provider>
    </SyncContext.Provider>
  );
}

/** Versione minima dal server: se questa app è più vecchia non apre l'archivio. Senza risposta, si apre (offline compreso). */
const VERSION_CHECK_MS = 3000;
function useVersionGate(client: SupabaseClient | null): 'checking' | 'ok' | 'outdated' {
  const [state, setState] = useState<'checking' | 'ok' | 'outdated'>(() => (client && navigator.onLine ? 'checking' : 'ok'));
  useEffect(() => {
    if (!client || !navigator.onLine) return;
    let live = true;
    const timer = setTimeout(() => { if (live) setState((s) => (s === 'checking' ? 'ok' : s)); }, VERSION_CHECK_MS);
    void fetchMinVersion(client).then((min) => { if (live) setState(isOutdated(min) ? 'outdated' : 'ok'); });
    return () => { live = false; clearTimeout(timer); };
  }, [client]);
  return state;
}

export default function App() {
  const { view, ownerId } = useAuth(supabase);
  const gate = useVersionGate(supabase);
  if (gate === 'checking') return <div className="wrap"><Header /></div>;
  if (gate === 'outdated') {
    return (
      <div className="wrap"><Header />
        <section className="card stack" role="alert">
          <h2>Aggiorna l'app</h2>
          <p>Questa versione ({APP_VERSION}) non è più supportata. I tuoi dati sul dispositivo sono conservati: ricarica per scaricare la versione nuova.</p>
          <button className="btn" onClick={() => location.reload()}>Ricarica</button>
        </section>
      </div>
    );
  }
  if (!supabase) {
    return (
      <div className="wrap">
        <Header />
        <p className="card">Manca la configurazione di Supabase: segui <code>docs/setup-supabase.md</code>.</p>
      </div>
    );
  }
  if (view === 'loading') return <div className="wrap"><Header /></div>;
  if (view === 'login' || !ownerId) return <div className="wrap"><Header /><Login client={supabase} /></div>;
  return <Authenticated key={ownerId} client={supabase} ownerId={ownerId} />;
}
