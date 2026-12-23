import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HardDrive, RefreshCw, Trash2 } from 'lucide-react';
import { FAMILIES, familyDef, isFamilyId, withKeep, type FamiliesFile, type FamilyId, type FamilyMeasure, type PkgKeep } from '../../../core/disk/families';
import type { ExtrasView } from '../../../core/disk/extras';
import { nearestNode, type SunNode } from '../../../core/disk/sunTree';
import {
  atText, badgeText, breadcrumb, cleanRequest, createLatest, emptyExtraSelection, extraCount, extraPaths, extrasTotal, familyNote, familyOfPath, freeButtonLabel, freedToast, highlighted, keepOptions, measuredAt,
  pruneExtras, reclaimText, removedToast, selectedTotal, toggleExtra, type CleanPhase, type ExtraKind, type ExtraSelection, type FamilyPaths,
} from '../disk';
import { formatKB } from '../format';
import { createSingleFlight } from '../tmpClean';
import { ipcErrorMessage } from '../viewModel';
import { DiskExtras } from './DiskExtras';
import { DiskBySize, DiskProjects } from './DiskMine';
import { SunburstChart } from './SunburstChart';

interface Props {
  onToast?: (message: string, kind: 'info' | 'error') => void;
  /** Lien « Réglages » de la section des projets : ouvre Réglages → Disque. */
  onOpenSettings?: () => void;
}

interface Band { mount: string; sizeKB: number; availKB: number; reclaimKB: number }
interface FamiliesView { file: FamiliesFile | null; refusals: Partial<Record<FamilyId, string>>; lastRefusals: Partial<Record<FamilyId, string>>; paths: FamilyPaths; home: string; measuring: boolean }
/** `done` + `updating` : dernier arbre connu, affiché pendant qu'il est refait ; `failed` : il n'a pas pu l'être. */
type Scan = { state: 'running' } | { state: 'done'; tree: SunNode; truncated: boolean; at: number; updating: boolean; failed?: string } | { state: 'error'; message: string };

/** Ko lus par le parcours en cours ; à part, pour ne pas redessiner toute la page quatre fois par seconde. */
function ScanProgress() {
  const [kb, setKb] = useState(0);
  useEffect(() => window.procWatch.disk.onScanProgress(setKb), []);
  return <>{formatKB(kb)} lus</>;
}

/** Bande d'une partition : utilisé / libre, place récupérable des familles qui s'y trouvent. */
function PartitionBand({ b }: { b: Band }) {
  const used = Math.max(0, b.sizeKB - b.availKB);
  return (
    <section className="chart-panel disk-band" data-testid="disk-band">
      <div className="disk-band-head">
        <b>
          {b.mount} · {formatKB(b.availKB)} libres sur {formatKB(b.sizeKB)}
        </b>
        <span className="sub">{b.reclaimKB > 0 ? `≈ ${formatKB(b.reclaimKB)} récupérables` : 'rien de récupérable mesuré'}</span>
      </div>
      <div className="disk-bar" role="img" aria-label={`${formatKB(used)} utilisés, ${formatKB(b.availKB)} libres`}>
        <div className="used" style={{ flex: used }}>{used / Math.max(1, b.sizeKB) > 0.12 && `utilisé ${formatKB(used)}`}</div>
        <div className="free" style={{ flex: b.availKB }}>{b.availKB / Math.max(1, b.sizeKB) > 0.12 && `libre ${formatKB(b.availKB)}`}</div>
      </div>
    </section>
  );
}

const BANDS_MS = 2000;
/** Bandes des disques, relues toutes les 2 s tant que la page est visible ; `view` changé (nouvelle mesure) : tout de suite. */
function PartitionBands({ view }: { view: FamiliesView | null }) {
  const [bands, setBands] = useState<Band[] | null>(null);
  useEffect(() => {
    let alive = true;
    let asking = false;
    const load = (freeOnly: boolean) => {
      if (document.hidden || asking) return;
      asking = true;
      window.procWatch.disk.partitions(freeOnly).then(
        (b) => alive && setBands((old) => (JSON.stringify(old) === JSON.stringify(b) ? old : b)),
        () => alive && setBands((old) => old ?? []),
      ).finally(() => {
        asking = false;
      });
    };
    load(false);
    const t = setInterval(() => load(true), BANDS_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [view]);
  return <div className="disk-bands">{bands === null ? <div className="chart-empty small">Lecture des partitions…</div> : bands.map((b) => <PartitionBand key={b.mount} b={b} />)}</div>;
}

/**
 * Page Disque : bandes des partitions, soleil du dossier personnel (dernier parcours connu, refait en arrière-plan),
 * familles récupérables à cocher, puis (lot 2) node_modules inactifs, worktrees fusionnés, dossiers inconnus de ~/.cache
 * et Docker. Le renderer n'envoie que des ids et des clés : le main ne supprime que ce que sa dernière analyse a trouvé,
 * fait confirmer une seule fois et revérifie tout.
 */
export function DiskPage({ onToast, onOpenSettings }: Props) {
  const [view, setView] = useState<FamiliesView | null>(null);
  const [famError, setFamError] = useState<string | null>(null);
  const [scan, setScan] = useState<Scan>({ state: 'running' });
  const [current, setCurrent] = useState<string | null>(null);
  /** Avance quand le contenu du dossier personnel a pu changer : les listes par grosseur se relisent. */
  const [rev, setRev] = useState(0);
  const [ticked, setSelected] = useState<ReadonlySet<FamilyId>>(new Set());
  const [keep, setKeep] = useState<PkgKeep>('two');
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<CleanPhase | null>(null);
  const [extras, setExtras] = useState<ExtrasView | null>(null);
  const [extrasError, setExtrasError] = useState<string | null>(null);
  const [extrasLoading, setExtrasLoading] = useState(false);
  const [extraSel, setExtraSel] = useState<ExtraSelection>(emptyExtraSelection);
  useEffect(() => window.procWatch.disk.onCleanPhase(setPhase), []);
  const flight = useRef(createSingleFlight()).current;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // page quittée : le parcours en cours est annulé 30 s plus tard, sauf retour d'ici là
      void window.procWatch.disk.leaveScan().catch(() => {});
    };
  }, []);

  const loadFamilies = useCallback((force = false) => {
    setFamError(null);
    window.procWatch.disk.families(force).then(
      (v) => {
        if (!alive.current) return;
        setView(v);
        const ok = new Set((v.file?.families ?? []).filter((m) => !v.refusals[m.id]).map((m) => m.id));
        setSelected((s) => new Set([...s].filter((id) => ok.has(id))));
      },
      (e: unknown) => alive.current && setFamError(ipcErrorMessage(e)),
    );
  }, []);
  const scanReq = useRef(createLatest()).current;
  const loadScan = useCallback((force = false) => {
    const req = scanReq.next();
    const live = () => alive.current && scanReq.isLatest(req);
    const show = (r: { tree: SunNode; truncated: boolean; at: number }, updating: boolean) => {
      setScan({ state: 'done', tree: r.tree, truncated: r.truncated, at: r.at, updating });
      setCurrent((c) => c ?? r.tree.path);
      setRev((n) => n + 1);
    };
    let ended = false;
    if (force) setScan((s) => (s.state === 'done' ? { ...s, updating: true, failed: undefined } : { state: 'running' }));
    // l'arbre connu d'abord (déjà corrigé après un retrait) : la page ne se vide jamais pendant un parcours
    else window.procWatch.disk.scanKept().then((r) => live() && !ended && r?.stale && show(r, true), () => {});
    window.procWatch.disk.scan(force).then(
      (r) => {
        ended = true;
        if (live()) show(r, false);
      },
      (e: unknown) => {
        ended = true;
        const message = ipcErrorMessage(e);
        if (live()) setScan((s) => (s.state === 'done' ? { ...s, updating: false, failed: message } : { state: 'error', message }));
      },
    );
  }, [scanReq]);
  const extrasReq = useRef(createLatest()).current;
  const loadExtras = useCallback((force = false) => {
    const req = extrasReq.next();
    setExtrasError(null);
    setExtrasLoading(true);
    window.procWatch.disk.extras(force).then(
      (x) => {
        if (!alive.current || !extrasReq.isLatest(req)) return;
        setExtras(x);
        setExtraSel((s) => pruneExtras(s, x));
        setExtrasLoading(false);
      },
      (e: unknown) => {
        if (!alive.current || !extrasReq.isLatest(req)) return;
        // Jamais d'élément coché invisible ou périmé envoyé au ménage.
        setExtraSel(emptyExtraSelection());
        setExtrasError(ipcErrorMessage(e));
        setExtrasLoading(false);
      },
    );
  }, [extrasReq]);
  useEffect(() => {
    loadFamilies();
    loadScan();
    loadExtras();
  }, [loadFamilies, loadScan, loadExtras]);

  const measures = useMemo(
    () => [...(view?.file?.families ?? [])].map((m) => withKeep(m, keep)).sort((a, b) => (b.reclaimKB ?? -1) - (a.reclaimKB ?? -1) || FAMILIES.findIndex((f) => f.id === a.id) - FAMILIES.findIndex((f) => f.id === b.id)),
    [view, keep],
  );
  // rien à libérer : jamais envoyé au ménage (ni mot de passe demandé pour rien)
  const selected = useMemo(() => new Set([...ticked].filter((id) => measures.find((m) => m.id === id)?.reclaimKB !== 0)), [ticked, measures]);
  const paths = view?.paths ?? {};
  const toggle = useCallback(
    (id: FamilyId) => {
      if (view?.refusals[id] || view?.file?.families.some((m) => m.id === id && !m.keeps && m.reclaimKB === 0)) return;
      setSelected((s) => {
        const n = new Set(s);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
    },
    [view],
  );
  const count = selected.size + extraCount(extraSel);
  const total = selectedTotal(measures, selected) + extrasTotal(extraSel, extras);
  const lit = useMemo(() => {
    const fam = highlighted(selected, paths);
    const dirs = extraPaths(extraSel, extras);
    return (p: string) => fam(p) || dirs.some((d) => p === d || p.startsWith(`${d}/`));
  }, [selected, paths, extraSel, extras]);

  const free = async () => {
    await flight(async () => {
      setBusy(true);
      try {
        const r = await window.procWatch.disk.clean(cleanRequest(selected, extraSel, keep));
        const t = freedToast(r);
        if (t) onToast?.(t.text, t.kind);
        if (r.done.length) {
          setSelected(new Set());
          setExtraSel(emptyExtraSelection());
          loadExtras(true);
        }
        // seuls les dossiers du ménage sont relus
        if (!r.cancelled) loadScan();
        // après un ménage de familles : attendre la nouvelle mesure (celle lancée par le main est partagée)
        loadFamilies(r.done.some(isFamilyId));
      } catch (e) {
        onToast?.(ipcErrorMessage(e), 'error');
      } finally {
        if (alive.current) {
          setBusy(false);
          setPhase(null);
        }
      }
    });
  };

  const remove = (path: string) =>
    void flight(async () => {
      setBusy(true);
      try {
        const r = await window.procWatch.disk.remove(path);
        const t = removedToast(r);
        if (t) onToast?.(t.text, t.kind);
        if (r.status === 'cancelled') return;
        loadScan();
        if (r.status !== 'refused') {
          loadExtras();
          loadFamilies(r.status === 'trashed');
        }
      } catch (e) {
        onToast?.(ipcErrorMessage(e), 'error');
      } finally {
        if (alive.current) setBusy(false);
      }
    });

  const familyRow = (m: FamilyMeasure) => {
    const def = familyDef(m.id);
    const why = view?.refusals[m.id];
    const last = view?.lastRefusals[m.id];
    const on = selected.has(m.id);
    const nothing = m.reclaimKB === 0;
    const note = why ? null : familyNote(m, keep);
    const options = why ? [] : keepOptions(view?.file?.families.find((x) => x.id === m.id) ?? m);
    return (
      <li key={m.id} className={`disk-family${on ? ' on' : ''}${why || nothing ? ' refused' : ''}`} data-testid="disk-family-row" data-id={m.id}>
        <input
          type="checkbox"
          id={`fam-${m.id}`}
          data-testid="disk-family-check"
          checked={on}
          disabled={!!why || nothing || busy}
          onChange={() => toggle(m.id)}
        />
        <label htmlFor={`fam-${m.id}`} className="name">
          {def.label}
          <span className={`disk-badge ${def.badge}`}>{badgeText(def.badge)}</span>
        </label>
        <span className="size mono" title="Taille mesurée">{m.sizeKB === null ? 'taille inconnue' : formatKB(m.sizeKB)}</span>
        <span className={`reclaim mono${nothing ? ' none' : ''}`}>{reclaimText(m.reclaimKB)}</span>
        <span className="when">{measuredAt(m.at)}</span>
        {options.length > 0 && (
          <select
            className="keep"
            aria-label="Ce qui est gardé dans le cache de paquets"
            data-testid="disk-keep"
            value={keep}
            disabled={busy}
            onChange={(e) => {
              setKeep(e.target.value as PkgKeep);
              setSelected((s) => new Set([...s, m.id]));
            }}
          >
            {options.map((o) => <option key={o.value} value={o.value}>{o.text}</option>)}
          </select>
        )}
        {note && <span className="note" data-testid="disk-family-note">{note}</span>}
        {(why || last || m.error) && <span className="why" data-testid="disk-family-why">{why ?? (last ? `dernier essai : ${last}` : m.error)}</span>}
      </li>
    );
  };

  const tree = scan.state === 'done' ? scan.tree : null;
  const scanning = scan.state === 'running' || (scan.state === 'done' && scan.updating);
  const crumbs = tree && current ? breadcrumb(tree.path, current) : [];

  return (
    <div className="disk-page" data-testid="disk-page">
      <div className="page-head">
        <h2>
          <HardDrive size={18} strokeWidth={2} />
          <span className="label">Disque</span>
        </h2>
        <span className="sub">Ce qui remplit le disque, et ce qui peut partir sans risque</span>
        <span className="spacer" />
        <button
          data-testid="disk-refresh"
          disabled={busy || scanning}
          title="Reparcourir le dossier personnel et remesurer les familles"
          onClick={() => {
            loadScan(true);
            loadFamilies(true);
            loadExtras(true);
          }}
        >
          <RefreshCw size={13} strokeWidth={2} /> Actualiser
        </button>
      </div>

      <PartitionBands view={view} />

      <div className="disk-main">
        <div className="disk-left">
        <section className="chart-panel disk-sun-panel">
          <div className="chart-panel-head">
            <nav className="crumb" aria-label="Dossier affiché">
              {crumbs.map((c, i) => (
                <span key={c.path}>
                  {i > 0 && <span className="sep"> › </span>}
                  <button className="crumb-link" disabled={c.path === current} onClick={() => setCurrent(c.path)}>{c.label}</button>
                </span>
              ))}
            </nav>
            <span className="spacer" />
            <span className="sub" data-testid="disk-scan-status">
              {scan.state === 'error' && `Parcours impossible : ${scan.message}`}
              {scan.state === 'done' && `Parcouru ${atText(scan.at)}${scan.truncated ? ' (incomplet : trop de fichiers)' : ''}${scan.failed ? ` · mise à jour impossible : ${scan.failed}` : ''}`}
              {scanning && <>{scan.state === 'done' ? ' · mise à jour… ' : 'Parcours… '}<ScanProgress /></>}
            </span>
          </div>
          {tree && current ? (
            <SunburstChart
              tree={tree}
              current={nearestNode(tree, current).path}
              onEnter={setCurrent}
              onUp={() => setCurrent((c) => (c && c !== tree.path ? c.slice(0, c.lastIndexOf('/')) || tree.path : c))}
              familyOf={(p) => familyOfPath(p, paths)}
              isHighlighted={lit}
              onToggleFamily={toggle}
              onOpen={(p) =>
                void window.procWatch.disk.open(p).then(
                  (r) => !r.ok && onToast?.(`Ouverture impossible : ${r.error}`, 'error'),
                  (e: unknown) => onToast?.(ipcErrorMessage(e), 'error'),
                )
              }
            />
          ) : (
            <div className="chart-empty tall">{scan.state === 'error' ? 'Soleil indisponible' : 'Parcours du dossier personnel…'}</div>
          )}
          {tree && current && (
            <>
              <h4 className="disk-sub">Par grosseur</h4>
              <DiskBySize path={current} rev={rev} busy={busy} familyOf={(p) => familyOfPath(p, paths)} onEnter={setCurrent} onRemove={remove} />
            </>
          )}
        </section>
        {tree && <DiskProjects rev={rev} busy={busy} onEnter={setCurrent} onRemove={remove} onOpenSettings={onOpenSettings} />}
        </div>

        <section className="chart-panel disk-families" data-testid="disk-families">
          <div className="chart-panel-head">
            <h3>Familles récupérables</h3>
            {view?.measuring && <span className="sub">mesure en cours…</span>}
          </div>
          {famError ? (
            <div className="chart-empty small" role="alert">{famError}</div>
          ) : !view ? (
            <div className="chart-empty small">Mesure des familles…</div>
          ) : !measures.length ? (
            <div className="chart-empty small">Aucune famille récupérable trouvée</div>
          ) : (
            <>
              <ul className="disk-family-list">{measures.filter((m) => !familyDef(m.id).app).map(familyRow)}</ul>
              {measures.some((m) => familyDef(m.id).app) && (
                <>
                  <h4 className="disk-sub">Caches d’applis (refusés si l’appli est ouverte)</h4>
                  <ul className="disk-family-list">{measures.filter((m) => familyDef(m.id).app).map(familyRow)}</ul>
                </>
              )}
            </>
          )}
          <DiskExtras extras={extras} error={extrasError} loading={extrasLoading} sel={extraSel} busy={busy}
            onToggle={(kind: ExtraKind, key: string) => setExtraSel((s) => toggleExtra(s, kind, key))} onOpenSettings={onOpenSettings} />
          <div className="disk-foot">
            <span className="sub">
              {count} coché{count > 1 ? 's' : ''}
              {count > 0 && ` · ≈ ${formatKB(total)}`}
            </span>
            <button className="danger" data-testid="disk-free-button" disabled={!count || busy} onClick={() => void free()}>
              <Trash2 size={13} strokeWidth={2} /> {freeButtonLabel(count, total, busy ? phase : null)}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
