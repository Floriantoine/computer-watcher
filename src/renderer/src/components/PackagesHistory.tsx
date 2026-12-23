import { useEffect, useRef, useState } from 'react';
import { Camera, ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import type { Change, HistoryEntry, HistoryStats, HistoryView } from '../../../core/packages/history';
import { formatKB } from '../format';
import { entryCounts, entryTitle, formatDays, formatElapsed, formatWhen, monthLabel, versionText } from '../packages';
import { ipcErrorMessage } from '../viewModel';

/** Paquets mis à jour par mois : une seule série, donc une seule couleur et pas de légende. */
export function MonthBars({ months }: { months: HistoryStats['months'] }) {
  const max = Math.max(1, ...months.map((m) => m.updated));
  const peak = months.findIndex((m) => m.updated === max);
  return (
    <div className="pk-months" data-testid="packages-months">
      {months.map((m, i) => (
        <div key={m.key} className="pk-month" tabIndex={0} aria-label={`${monthLabel(m.key, true)} : ${m.updated} paquets mis à jour`}>
          <span className={`tip${i === peak || i === months.length - 1 ? ' shown' : ''}`}>{m.updated}</span>
          <i style={{ height: `${(m.updated / max) * 100}%` }} />
          <small>{monthLabel(m.key)}</small>
        </div>
      ))}
    </div>
  );
}

function Stats({ s, now }: { s: HistoryStats; now: number }) {
  return (
    <>
      <div className="pk-tiles">
        <div className="stat">
          <small>Dernière mise à jour complète</small>
          <div className="stat-value"><span className="b">{s.lastFull ? formatDays((now - s.lastFull) / 86_400_000) : 'jamais'}</span></div>
          <span className="sub">{s.everyDays ? `en moyenne tous les ${Math.max(1, Math.round(s.everyDays))} jours` : '\u00a0'}</span>
        </div>
        <div className="stat">
          <small>Sur 12 mois</small>
          <div className="stat-value"><span className="b">{s.updated12.toLocaleString('fr-FR')}</span><span className="sub">paquets mis à jour</span></div>
          <span className="sub">&nbsp;</span>
        </div>
        <div className="stat">
          <small>{s.since ? `Depuis ${monthLabel(new Date(s.since).toISOString().slice(0, 7), true)}` : 'Au total'}</small>
          <div className="stat-value"><span className="b">{s.updatedAll.toLocaleString('fr-FR')}</span><span className="sub">au total</span></div>
          <span className="sub">&nbsp;</span>
        </div>
        <div className="stat">
          <small>Avec cette page</small>
          <div className="stat-value"><span className="b">{s.app.runs}</span><span className="sub">passage{s.app.runs > 1 ? 's' : ''}{s.app.downloadedKB > 0 && ` · ${formatKB(s.app.downloadedKB)}`}</span></div>
          <span className="sub">{s.app.fixes > 0 ? `${s.app.fixes} problème${s.app.fixes > 1 ? 's' : ''} corrigé${s.app.fixes > 1 ? 's' : ''} tout seul` : '\u00a0'}</span>
        </div>
      </div>
      <div className="pk-stat-row">
        <section className="chart-panel">
          <div className="chart-panel-head"><h3>Paquets mis à jour par mois</h3></div>
          <MonthBars months={s.months} />
        </section>
        <section className="chart-panel">
          <div className="chart-panel-head"><h3>Les plus souvent mis à jour</h3><span className="sub">12 mois</span></div>
          <ol className="pk-top">
            {s.top.map((t) => (
              <li key={t.name}><span>{t.name}</span><div className="bar"><i style={{ width: `${(t.count / s.top[0]!.count) * 100}%` }} /></div><span className="mono">{t.count}</span></li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}

const Changes = ({ title, list, versions }: { title: string; list: Change[]; versions?: true }) => (list.length === 0 ? null : (
  <>
    <h4>{title}</h4>
    <ul>{list.map((c, i) => <li key={`${c.name}-${i}`}><span>{c.name}</span><span className="mono">{versions ? versionText(c.from, c.to) : c.to ?? c.from}</span></li>)}</ul>
  </>
));

function Entry({ e, forced }: { e: HistoryEntry; forced: boolean }) {
  const [open, setOpen] = useState(false);
  const shown = open || forced;
  const Chevron = shown ? ChevronDown : ChevronRight;
  return (
    <li className={`pk-entry kind-${e.kind}${e.failed.length ? ' warn' : ''}`} data-testid="packages-history-entry">
      <button aria-expanded={shown} onClick={() => setOpen(!open)}>
        <Chevron size={13} strokeWidth={2} />
        <span className="when">{formatWhen(e.at)}</span>
        <b>{entryTitle(e)}</b>
        <span className="sub">{entryCounts(e)}{e.durationMs !== null && ` · ${formatElapsed(e.durationMs)}`}</span>
        <span className="spacer" />
        {e.fixes.length > 0 && <Wrench size={13} strokeWidth={2} aria-label="Problèmes corrigés" />}
        {e.snapshot && <Camera size={13} strokeWidth={2} aria-label="Instantané" />}
      </button>
      {shown && (
        <div className="pk-entry-body">
          {e.snapshot && <p>Instantané : <span className="mono">{e.snapshot}</span></p>}
          {e.fixes.length > 0 && <p>Corrigé tout seul : {e.fixes.join(', ').toLowerCase()}</p>}
          {e.failed.map((f, i) => <p key={i} className="pk-why"><b>{f.name}</b> : {f.reason}</p>)}
          <Changes title="Mis à jour" list={e.updated} versions />
          <Changes title="Installés" list={e.installed} />
          <Changes title="Retirés" list={e.removed} />
        </div>
      )}
    </li>
  );
}

/** Historique complet (journal de pacman et passages de la page), avec recherche d'un paquet dans toutes les années. */
export function PackagesHistory() {
  const [view, setView] = useState<HistoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const latest = useRef(0);
  useEffect(() => {
    const id = ++latest.current;
    const t = setTimeout(() => {
      window.procWatch.packages.history(query).then((v) => id === latest.current && (setView(v), setError(null)), (e: unknown) => id === latest.current && setError(ipcErrorMessage(e)));
    }, query ? 250 : 0);
    return () => clearTimeout(t);
  }, [query]);
  if (error) return <p className="pk-why">{error}</p>;
  if (!view) return <div className="chart-empty">Lecture de l’historique…</div>;
  return (
    <div className="pk-history" data-testid="packages-history">
      <Stats s={view.stats} now={Date.now()} />
      <input className="pk-search" type="search" placeholder="Quand un paquet a-t-il changé ? Ex. : firefox" aria-label="Chercher un paquet dans l’historique" value={query} onChange={(e) => setQuery(e.target.value)} />
      <section className="chart-panel">
        {view.entries.length === 0 ? <p className="sub">{query ? 'Aucun changement trouvé.' : 'Aucune mise à jour dans le journal de pacman.'}</p> : <ul className="pk-entries">{view.entries.map((e) => <Entry key={`${e.at}-${e.kind}`} e={e} forced={query !== '' && view.entries.length <= 40} />)}</ul>}
        {view.more > 0 && <p className="sub">{view.more} entrée{view.more > 1 ? 's' : ''} plus ancienne{view.more > 1 ? 's' : ''} : cherche un paquet pour les retrouver.</p>}
      </section>
    </div>
  );
}
