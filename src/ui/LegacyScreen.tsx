import { useState } from 'react';
import type { LocalStore } from '../data/localStore';
import type { Remote } from '../data/sync';
import {
  backupJson, canExportLegacy, checkIntegrity, evaluateLegacy, fetchRemoteIndex, importLegacy, rehashLegacy, sha256Hex,
  type Evaluation, type LegacySnapshot,
} from '../data/legacyMigration';
import { getLegacyHint } from '../data/authGate';
import { todayLocal } from '../domain/dates';

export const ATTESTATION = 'Confermo che questi dati sono miei e che su questo dispositivo ho usato solo questo account.';

function download(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Dati della versione precedente. Restano intatti e non vengono usati finché non sono verificati.
 * Prima della verifica non si mostra nulla del loro contenuto (nemmeno i conteggi): potrebbero essere di un altro account.
 * Esportazione e importazione solo all'account che risulta proprietario (canExportLegacy / decision 'allowed').
 */
export function LegacyScreen({ store, remote, snapshot, hash, verifyServerUser, online, onDone, onSkip }: {
  store: LocalStore; remote: Remote; snapshot: LegacySnapshot; hash: string;
  verifyServerUser: () => Promise<string | null>; online: boolean; onDone: () => void; onSkip: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [ev, setEv] = useState<Evaluation | null>(null);
  const [serverUserId, setServerUserId] = useState<string | null>(null);
  const [backupSha, setBackupSha] = useState('');
  const [attested, setAttested] = useState(false);
  const [msg, setMsg] = useState('');
  const owner = store.ownerId ?? '';
  const hint = getLegacyHint();
  const exportAllowed = ev != null && canExportLegacy(ev, { ownerId: owner, serverUserId, hint });

  async function verify() {
    setBusy(true); setMsg('');
    try {
      const sid = await verifyServerUser().catch(() => null);
      setServerUserId(sid);
      const remoteRows = await fetchRemoteIndex(remote);
      setEv(evaluateLegacy({ snapshot, integrityIssues: checkIntegrity(snapshot), ownerId: owner, serverUserId: sid, hint, remoteRows }));
    } finally { setBusy(false); }
  }

  async function exportBackup() {
    if (!exportAllowed) return;
    const text = backupJson(snapshot, hash, hint);
    download(text, `tool-palestra-dati-precedenti-${todayLocal()}.json`);
    setBackupSha(await sha256Hex(text));
  }

  async function doImport() {
    if (!ev || ev.decision !== 'allowed') return;
    setBusy(true); setMsg('');
    try {
      const r = await importLegacy(store, snapshot, hash, ev, { backupSha256: backupSha, attestedAt: new Date().toISOString(), rehash: () => rehashLegacy() });
      setMsg(`Importate ${r.imported} modifiche non inviate${r.keptNewer ? `; ${r.keptNewer} erano già state superate da modifiche più recenti` : ''}.`);
      onDone();
    } catch (e) {
      setMsg(`Importazione non completata: ${(e as Error).message}. Il vecchio archivio è intatto.`);
    } finally { setBusy(false); }
  }

  return (
    <section className="card stack" aria-labelledby="legacy-title">
      <h2 id="legacy-title">Dati di un accesso precedente</h2>
      <p>
        Su questo dispositivo ci sono dati salvati dalla versione precedente dell'app. <strong>Sono conservati e non vengono cancellati.</strong>{' '}
        Prima di usarli verifico che appartengano a questo account; fino ad allora non vengono mostrati.
      </p>
      {!ev && (online
        ? <button className="btn" disabled={busy} onClick={() => void verify()}>Verifica</button>
        : <p className="muted">Serve la connessione per la verifica. I dati restano conservati.</p>)}

      {ev?.decision === 'allowed' && (
        <div className="stack">
          <p>
            Verifica superata: le righe già sincronizzate sono identiche a quelle del tuo account.
            Ci sono {ev.counts.pending} modifiche mai inviate da importare.
          </p>
          <p>
            <button className="btn secondary" onClick={() => void exportBackup()}>1. Esporta una copia</button>{' '}
            {backupSha ? <span className="muted">Copia creata (impronta {backupSha.slice(0, 12)}…). Conservala.</span> : <span className="muted">Obbligatorio prima di importare.</span>}
          </p>
          <label><input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} /> {ATTESTATION}</label>
          <button className="btn" disabled={busy || !attested || !backupSha} onClick={() => void doImport()}>2. Importa</button>
        </div>
      )}

      {ev?.decision === 'blocked' && (
        <div role="alert" className="stack">
          <p><strong>Non posso attribuire questi dati a questo account.</strong> Restano conservati sul dispositivo, intatti, e non vengono usati.</p>
          <ul>{ev.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
          {exportAllowed ? (
            <p>
              Sembrano tuoi ma alcune righe differiscono da quelle sul server (per esempio modifiche fatte da un altro dispositivo).
              Puoi esportarne una copia per il recupero assistito.{' '}
              <button className="btn secondary" onClick={() => void exportBackup()}>Esporta una copia</button>
              {backupSha && <span className="muted"> Copia creata (impronta {backupSha.slice(0, 12)}…).</span>}
            </p>
          ) : (
            <p className="muted">Se questi dati sono tuoi, entra con l'account che hai usato su questo dispositivo con la versione precedente: la verifica verrà ripetuta.</p>
          )}
        </div>
      )}
      {msg && <p role="status">{msg}</p>}
      <button className="btn secondary" onClick={onSkip}>Continua senza importarli (restano conservati)</button>
    </section>
  );
}
