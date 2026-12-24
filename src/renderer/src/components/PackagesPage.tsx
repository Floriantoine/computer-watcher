import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowUpCircle, Camera, CheckCircle2, ChevronDown, ChevronRight, Package, RefreshCw, RotateCcw, Trash2, TriangleAlert, Wrench } from 'lucide-react';
import { healthCount } from '../../../core/packages/health';
import type { ProgressView } from '../../../core/packages/progress';
import { PKG_SOURCES, type ConsoleLine, type PackagesCheck, type PackagesRequest, type PackagesView, type PkgSource, type PkgUpdate, type RunSummary } from '../../../core/packages/types';
import { formatAge, formatKB } from '../format';
import { STALE_MS, SOURCE_HINTS, SOURCE_LABELS, defaultOff, defaultSolutions, formatElapsed, heroText, matches, requestFor, requestForOne, selection, snapshotText, solutionText, summaryTitle, undecided, versionText, type Solutions } from '../packages';
import { ipcErrorMessage } from '../viewModel';
import { PackagesHealth } from './PackagesHealth';
import { PackagesHistory } from './PackagesHistory';
import { PackagesKernels } from './PackagesKernels';
import { PackagesShow } from './PackagesShow';
import '../packages.css';

const MAX_LINES = 600;
const FIRST_ROWS = 60;

export function PackagesSummary({ s, onClose }: { s: RunSummary; onClose: () => void }) {
  const failed = s.results.flatMap((r) => r.failed.map((f) => ({ ...f, source: r.source })));
  // une même raison est dite une seule fois (mise à jour du système en échec : des centaines de paquets)
  const reasons = new Map<string, string[]>();
  for (const f of failed) reasons.set(f.reason, [...(reasons.get(f.reason) ?? []), f.name]);
  const skipped = s.results.filter((r) => r.skipped && s.outcome !== 'cancelled');
  const good = s.outcome === 'done';
  return (
    <section className={`chart-panel pk-summary ${good ? 'good' : 'warn'}`} data-testid="packages-summary" data-outcome={s.outcome}>
      <div className="pk-summary-head">
        {good ? <CheckCircle2 size={18} strokeWidth={2} /> : <TriangleAlert size={18} strokeWidth={2} />}
        <b>{summaryTitle(s)}</b>
        <span className="sub">en {formatElapsed(s.durationMs)}</span>
        <span className="spacer" />
        <button onClick={onClose}>Fermer</button>
      </div>
      {s.message && <p className="pk-why">{s.message}</p>}
      {!!s.kernels?.added.length && <p><RotateCcw size={13} strokeWidth={2} /> Redémarre quand tu peux pour te servir de {s.kernels.added.join(', ')}. D’ici là, rien ne change.</p>}
      {s.reboot && <p><RotateCcw size={13} strokeWidth={2} /> Le noyau a changé : redémarre l’ordinateur quand tu peux.</p>}
      {s.warnings.map((w) => <p key={w.title} className={w.calm ? '' : 'pk-why'} data-testid="packages-warning"><TriangleAlert size={13} strokeWidth={2} /> <b>{w.title}</b>{w.calm && ' (sans danger)'} : {w.detail}</p>)}
      {s.fixes.filter((f) => f.ok).map((f, i) => <p key={i}><Wrench size={13} strokeWidth={2} /> Corrigé tout seul ({SOURCE_LABELS[f.source]}{f.packages.length > 0 && `, ${f.packages.join(', ')}`}) : {f.label.toLowerCase()}</p>)}
      {s.snapshot && <p><Camera size={13} strokeWidth={2} /> Instantané pris avant l’installation : <span className="mono">{s.snapshot}</span></p>}
      {s.removed.length > 0 && <p>Paquets retirés : {s.removed.join(', ')}</p>}
      {skipped.map((r) => <p key={r.source} className="pk-why">{SOURCE_LABELS[r.source]} non lancé : {r.skipped}</p>)}
      {[...reasons].map(([why, names]) => (
        <p key={why} className="pk-why"><b>{names.slice(0, 5).join(', ')}{names.length > 5 && ` et ${names.length - 5} autres`}</b> : {why}</p>
      ))}
      {s.pacnew.length > 0 && <p>Fichiers de configuration à comparer : {s.pacnew.join(', ')}</p>}
      {!good && s.logPath && <p className="sub">Journal complet : <span className="mono">{s.logPath}</span></p>}
    </section>
  );
}

function Blockers({ check, solutions, onPick }: { check: PackagesCheck; solutions: Solutions; onPick: (pkg: string, kind: Solutions[string]) => void }) {
  const p = check.preflight;
  if (!p || (!p.blockers.length && !p.problem)) return null;
  return (
    <section className="chart-panel pk-blockers" data-testid="packages-blockers">
      <div className="chart-panel-head">
        <h3><Wrench size={14} strokeWidth={2} /> {p.problem ? 'Un blocage demande ton attention' : 'Blocage trouvé, solution prête'}</h3>
      </div>
      {p.problem && <p className="pk-why">pacman refuserait la mise à jour du système : {p.problem}</p>}
      {p.blockers.map((b) => (
        <fieldset key={b.pkg}>
          <legend><b>{b.pkg}</b> bloque la mise à jour de {b.causes.join(', ')}</legend>
          {b.solutions.map((s) => {
            const t = solutionText(b, s.kind);
            return (
              <label key={s.kind} className={solutions[b.pkg] === s.kind ? 'on' : ''}>
                <input type="radio" name={`pk-${b.pkg}`} checked={solutions[b.pkg] === s.kind} onChange={() => onPick(b.pkg, s.kind)} />
                <span><b>{t.title}</b><small>{t.detail}</small></span>
              </label>
            );
          })}
        </fieldset>
      ))}
    </section>
  );
}

interface SectionProps {
  check: PackagesCheck;
  source: PkgSource;
  off: ReadonlySet<string>;
  query: string;
  busy: boolean;
  blocked: boolean;
  onToggle: (id: string) => void;
  onToggleAll: (ids: string[], on: boolean) => void;
  onRun: (r: PackagesRequest) => void;
  onDrop: (ids: string[]) => void;
  removing: boolean;
  solutions: Solutions;
  snapshot: boolean;
}
export function Section({ check, source, off, query, busy, blocked, onToggle, onToggleAll, onRun, onDrop, removing, solutions, snapshot }: SectionProps) {
  const st = check.sources[source];
  const [open, setOpen] = useState(source !== 'pacman');
  const [all, setAll] = useState(false);
  const rows = useMemo(() => st.updates.filter((u) => matches(u, query)), [st, query]);
  const on = source === 'pacman' ? st.updates.length : st.updates.filter((u) => !off.has(u.id)).length;
  const kb = st.updates.reduce((n, u) => n + (source !== 'pacman' && off.has(u.id) ? 0 : u.sizeKB ?? 0), 0);
  const shown = open || query !== '';
  const Chevron = shown ? ChevronDown : ChevronRight;
  const unused = st.updates.filter((u) => u.orphan);
  const ticked = rows.filter((u) => !off.has(u.id)).length;
  const row = (u: PkgUpdate) => (
    <li key={u.id} className="pk-row" data-testid="packages-row" data-id={u.id}>
      {source === 'pacman' ? <span /> : <input type="checkbox" aria-label={u.label} checked={!off.has(u.id)} disabled={busy} onChange={() => onToggle(u.id)} />}
      <span className="name" title={u.name}>
        {u.label}
        {u.heavy && <em className="pk-tag warn" title="Compilation de plusieurs heures, typiquement">long</em>}
        {u.orphan && <em className="pk-tag" title="Plus rien ne s’en sert : le mettre à jour est inutile">inutilisé</em>}
        {u.runtime && <em className="pk-tag">environnement</em>}
      </span>
      <span className="mono ver">{versionText(u.from, u.to)}</span>
      <span className="mono size">{u.sizeKB ? formatKB(u.sizeKB) : ''}</span>
      {u.orphan ? (
        <button className="pk-one pk-drop" disabled={busy} title="Retirer ce paquet" aria-label={`Retirer ${u.label}`} onClick={() => onDrop([u.id])}>
          <Trash2 size={14} strokeWidth={2} />
        </button>
      ) : <span />}
      <button className="pk-one" disabled={busy} title={source === 'pacman' ? 'Ce paquet seulement (mise à jour partielle, déconseillée)' : 'Ce paquet seulement'} aria-label={`Mettre à jour ${u.label}`} onClick={() => onRun(requestForOne(source, u.id, snapshot))}>
        <ArrowUpCircle size={14} strokeWidth={2} />
      </button>
    </li>
  );
  return (
    <section className={`chart-panel pk-section src-${source}`} data-testid="packages-section" data-source={source}>
      <div className="chart-panel-head">
        <button className="pk-fold" aria-expanded={shown} disabled={!st.updates.length} onClick={() => setOpen(!open)}>
          <Chevron size={14} strokeWidth={2} /> <i className="dot" aria-hidden /> <b>{SOURCE_LABELS[source]}</b>
        </button>
        <span className="sub">{st.updates.length ? `${st.updates.length} mise${st.updates.length > 1 ? 's' : ''} à jour${kb ? ` · ${formatKB(kb)}` : ''}` : SOURCE_HINTS[source]}</span>
        <span className="spacer" />
        {source !== 'pacman' && rows.length > 1 && (
          <label className="pk-all">
            <input
              type="checkbox" data-testid="packages-tick-all" checked={ticked === rows.length} disabled={busy}
              ref={(el) => { if (el) el.indeterminate = ticked > 0 && ticked < rows.length; }}
              onChange={() => onToggleAll(rows.map((u) => u.id), ticked < rows.length)}
            /> Tout cocher
          </label>
        )}
        {st.updates.length > 0 ? (
          <button data-testid="packages-run-section" disabled={busy || !on || (source === 'pacman' && blocked)} onClick={() => onRun(requestFor(check, source, off, solutions, snapshot))}>
            Mettre à jour {source === 'pacman' ? 'le système' : `${on} élément${on > 1 ? 's' : ''}`}
          </button>
        ) : (
          !st.error && !st.unavailable && <span className="pk-ok"><CheckCircle2 size={13} strokeWidth={2} /> À jour</span>
        )}
      </div>
      {st.unavailable && <p className="sub">{st.unavailable}</p>}
      {st.error && <p className="pk-why">{st.error}</p>}
      {shown && unused.length > 0 && (
        <div className="pk-unused" data-testid="packages-unused">
          <p>
            <b>{unused.length > 1 ? `${unused.length} paquets inutilisés` : `${unused[0]!.label} est inutilisé`}</b>
            {unused.length > 1
              ? 'Un autre logiciel les avait fait installer, et plus aucun paquet ne s’en sert. Mieux vaut les retirer que les recompiler à chaque mise à jour.'
              : 'Un autre logiciel l’avait fait installer, et plus aucun paquet ne s’en sert. Mieux vaut le retirer que le recompiler à chaque mise à jour.'}
            <small>À garder seulement si un programme installé à la main, hors de pacman, en a besoin.</small>
          </p>
          <button data-testid="packages-drop" disabled={busy} onClick={() => onDrop(unused.map((u) => u.id))}>
            <Trash2 size={14} strokeWidth={2} /> {removing ? 'Retrait en cours…' : unused.length > 1 ? `Retirer les ${unused.length}…` : 'Retirer…'}
          </button>
        </div>
      )}
      {shown && rows.length > 0 && <ul className="pk-rows">{(all ? rows : rows.slice(0, FIRST_ROWS)).map(row)}</ul>}
      {shown && !all && rows.length > FIRST_ROWS && <button className="pk-more" onClick={() => setAll(true)}>Afficher les {rows.length - FIRST_ROWS} autres</button>}
    </section>
  );
}

interface Props {
  view: PackagesView | null;
  onToast?: (message: string, kind?: 'error' | 'info') => void;
}

/**
 * Page Paquets : « Tout mettre à jour » (dépôts, AUR et Flatpak, un seul mot de passe), par section ou à l'unité. Le renderer
 * n'envoie que des identifiants de la dernière vérification ; le main revalide, confirme et exécute.
 */
export function PackagesPage({ view, onToast }: Props) {
  const [progress, setProgress] = useState<ProgressView | null>(null);
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [off, setOff] = useState<ReadonlySet<string>>(() => (view?.check ? defaultOff(view.check) : new Set()));
  const [solutions, setSolutions] = useState<Solutions>(() => (view?.check ? defaultSolutions(view.check) : {}));
  const [query, setQuery] = useState('');
  const [snapshot, setSnapshot] = useState(true);
  const [tab, setTab] = useState<'updates' | 'kernels' | 'health' | 'history'>('updates');
  const [closed, setClosed] = useState<number | null>(null);
  const check = view?.check ?? null;
  const phase = view?.phase ?? 'idle';
  const busy = phase !== 'idle';

  useEffect(() => {
    const offs = [window.procWatch.packages.onProgress(setProgress), window.procWatch.packages.onLines((l) => setLines((x) => [...x, ...l].slice(-MAX_LINES)))];
    void window.procWatch.packages.get().then((g) => g.progress && setProgress(g.progress), () => {});
    return () => offs.forEach((f) => f());
  }, []);
  const refresh = useCallback(() => {
    window.procWatch.packages.check().catch((e: unknown) => onToast?.(ipcErrorMessage(e), 'error'));
  }, [onToast]);
  const stale = view !== null && phase === 'idle' && (!check || Date.now() - check.at > STALE_MS);
  useEffect(() => {
    if (stale) refresh();
    // seulement à l'ouverture (ou à la première vue reçue) : pas de boucle si la vérification échoue
  }, [view === null]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!check) return;
    setOff(defaultOff(check));
    setSolutions(defaultSolutions(check));
  }, [check?.at]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = (r: PackagesRequest) => {
    setProgress(null);
    setLines([]);
    window.procWatch.packages.run(r).then(
      (o) => !o.started && o.message && onToast?.(o.message, 'error'),
      (e: unknown) => onToast?.(ipcErrorMessage(e), 'error'),
    );
  };
  const drop = (ids: string[]) => {
    window.procWatch.packages.drop(ids).then(
      (o) => {
        if (o.done) onToast?.(`${o.removed.length} paquet${o.removed.length > 1 ? 's' : ''} retiré${o.removed.length > 1 ? 's' : ''}, ${formatKB(o.sizeKB)} libérés.`, 'info');
        else if (o.message) onToast?.(o.message, 'error');
      },
      (e: unknown) => onToast?.(ipcErrorMessage(e), 'error'),
    );
  };
  const repair = (ids: string[]) => {
    window.procWatch.packages.repair(ids).then(
      (o) => {
        if (o.done) onToast?.(`${o.fixed} problème${o.fixed > 1 ? 's' : ''} réparé${o.fixed > 1 ? 's' : ''}, vérifié${o.fixed > 1 ? 's' : ''} après coup.`, 'info');
        else if (o.message) onToast?.(`${o.fixed ? `${o.fixed} réparé${o.fixed > 1 ? 's' : ''}, mais pas tout : ` : ''}${o.message}`, 'error');
      },
      (e: unknown) => onToast?.(ipcErrorMessage(e), 'error'),
    );
  };
  const changeKernels = (add: string[], drop: string[]) => {
    setProgress(null);
    setLines([]);
    window.procWatch.packages.kernels(add, drop).then(
      (o) => !o.started && o.message && onToast?.(o.message, 'error'),
      (e: unknown) => onToast?.(ipcErrorMessage(e), 'error'),
    );
  };
  const toggle = (id: string) => setOff((s) => {
    const n = new Set(s);
    if (!n.delete(id)) n.add(id);
    return n;
  });

  const toggleAll = (ids: string[], on: boolean) => setOff((s) => {
    const n = new Set(s);
    for (const id of ids) if (on) n.delete(id); else n.add(id);
    return n;
  });

  const running = phase === 'running';
  const sick = healthCount(view?.health ?? null);
  const sel = check ? selection(check, off) : { count: 0, sizeKB: 0 };
  const total = check ? PKG_SOURCES.reduce((n, s) => n + check.sources[s].updates.length, 0) : 0;
  const hero = check && heroText(check, sel.count);
  const waiting = check ? undecided(check, solutions) : [];
  const blocked = waiting.length > 0 || !!check?.preflight?.problem;
  const snap = check && snapshotText(check);
  const last = view?.last && view.last.at !== closed ? view.last : null;

  return (
    <div className="disk-page packages-page" data-testid="packages-page" data-phase={phase}>
      <div className="page-head">
        <h2><Package size={18} strokeWidth={2} /> <span className="label">Paquets</span></h2>
        <span className="sub">Tout le système à jour, en une fois : dépôts, AUR et Flatpak</span>
        <span className="spacer" />
        {!running && (
          <div className="view-toggle pk-tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'updates'} className={tab === 'updates' ? 'active' : ''} onClick={() => setTab('updates')}>Mises à jour</button>
            <button role="tab" aria-selected={tab === 'kernels'} className={tab === 'kernels' ? 'active' : ''} data-testid="packages-tab-kernels" onClick={() => setTab('kernels')}>Noyaux</button>
            <button role="tab" aria-selected={tab === 'health'} className={tab === 'health' ? 'active' : ''} data-testid="packages-tab-health" onClick={() => setTab('health')}>
              Santé{sick > 0 && <span className="pk-count">{sick}</span>}
            </button>
            <button role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'active' : ''} data-testid="packages-tab-history" onClick={() => setTab('history')}>Historique</button>
          </div>
        )}
        {check && !running && <span className="sub">vérifié il y a {formatAge(Math.max(0, Math.round((Date.now() - check.at) / 1000)))}</span>}
        <button data-testid="packages-refresh" disabled={busy} onClick={refresh}>
          <RefreshCw size={13} strokeWidth={2} className={phase === 'checking' ? 'pk-spin' : ''} /> {phase === 'checking' ? 'Vérification…' : 'Vérifier'}
        </button>
      </div>
      <div className="pk-body">
        {running && progress && (
          <PackagesShow progress={progress} problem={view!.problem} fixing={view!.fixing} lines={lines} onAnswer={(y) => void window.procWatch.packages.answer(y)} onCancel={() => void window.procWatch.packages.cancel()} />
        )}
        {!running && tab === 'history' && <PackagesHistory />}
        {!running && tab === 'health' && <PackagesHealth report={view?.health ?? null} phase={phase} onRepair={repair} />}
        {!running && tab === 'kernels' && last?.kernels && <PackagesSummary s={last} onClose={() => setClosed(last.at)} />}
        {!running && tab === 'kernels' && <PackagesKernels report={view?.kernels ?? null} phase={phase} onApply={changeKernels} />}
        {!running && tab === 'updates' && last && !last.kernels && <PackagesSummary s={last} onClose={() => setClosed(last.at)} />}
        {!running && tab === 'updates' && !check && <div className="chart-empty">{phase === 'checking' || view === null ? 'Vérification des mises à jour…' : 'Aucune vérification pour l’instant.'}</div>}
        {!running && tab === 'updates' && check && (
          <>
            <section className="chart-panel pk-hero" data-testid="packages-hero">
              <div>
                <span className="pk-hero-n">{hero!.done ? <CheckCircle2 size={34} strokeWidth={1.8} /> : sel.count}</span>
                <span>
                  <b>{hero!.title}</b>
                  <small>
                    {hero!.hint ? hero!.hint : waiting.length ? `À décider d’abord : ${waiting.map((b) => b.pkg).join(', ')}` : `${sel.sizeKB ? `${formatKB(sel.sizeKB)} à télécharger · ` : ''}un seul mot de passe, au début`}
                  </small>
                  {check.sources.pacman.updates.length > 0 && (snap!.choice ? (
                    <label className="pk-snap"><input type="checkbox" data-testid="packages-snapshot" checked={snapshot} disabled={busy} onChange={(e) => setSnapshot(e.target.checked)} /> {snap!.text}</label>
                  ) : (
                    <span className="pk-snap"><Camera size={13} strokeWidth={2} /> {snap!.text}</span>
                  ))}
                </span>
              </div>
              {total > 0 && !sel.count && (
                <button data-testid="packages-pick-all" disabled={busy} onClick={() => setOff(new Set())}>Tout cocher quand même</button>
              )}
              {sel.count > 0 && (
                <button className="primary pk-go" data-testid="packages-run-all" disabled={busy || blocked} onClick={() => run(requestFor(check, 'all', off, solutions, snapshot))}>
                  <ArrowUpCircle size={18} strokeWidth={2} /> {phase === 'auth' ? 'En attente du mot de passe…' : 'Tout mettre à jour'}
                </button>
              )}
            </section>
            <Blockers check={check} solutions={solutions} onPick={(pkg, kind) => setSolutions((s) => ({ ...s, [pkg]: kind }))} />
            {total > 12 && <input className="pk-search" type="search" placeholder="Chercher un paquet" aria-label="Chercher un paquet" value={query} onChange={(e) => setQuery(e.target.value)} />}
            {PKG_SOURCES.map((s) => (
              <Section key={s} check={check} source={s} off={off} query={query} busy={busy} blocked={blocked} onToggle={toggle} onToggleAll={toggleAll} onRun={run} onDrop={drop} removing={phase === 'removing'} solutions={solutions} snapshot={snapshot} />
            ))}
          </>
        )}
      </div>
    </div>
  );
}
