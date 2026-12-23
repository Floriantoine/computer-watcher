// Progression réelle et unifiée d'une mise à jour : octets mesurés sur le disque, paquets réellement installés, étapes de
// compilation. Suivi pur : il reçoit les lignes des outils et les mesures, et rend une vue (aucune estimation de durée inventée).
import { parseSize, stripAnsi } from './parse';
import type { PkgSource, PkgUpdate } from './types';
import { snapshotName } from './history';
import type { Plan } from './plan';

export type LaneState = 'waiting' | 'running' | 'done' | 'partial' | 'failed' | 'skipped' | 'cancelled';
export interface LaneView {
  source: PkgSource;
  state: LaneState;
  total: number;
  done: number;
  failed: number;
  /** Avancement de la source, 0 à 1. */
  fraction: number;
  /** Étape en cours, en clair. */
  step: string;
}
export interface ProgressView {
  percent: number;
  lanes: LaneView[];
  current: { source: PkgSource; name: string; from: string | null; to: string | null; step: string } | null;
  /** Téléchargement en cours (Ko) ; total null : inconnu. */
  download: { doneKB: number; totalKB: number | null } | null;
  /** Total téléchargé depuis le début, toutes sources (Ko). */
  downloadedKB: number;
  speedKBs: number | null;
  /** Dernières vitesses mesurées, pour la courbe. */
  speeds: number[];
  /** Fin du téléchargement en cours, d'après la vitesse mesurée (s). */
  etaSec: number | null;
  done: number;
  total: number;
  startedAt: number;
  /** « Annuler » arrêterait vraiment l'étape en cours (jamais pendant l'installation des paquets officiels). */
  cancellable: boolean;
}

/** Poids d'un élément dans le pourcentage global : compiler prend plus de temps qu'installer. */
export const WEIGHTS: Record<PkgSource, number> = { pacman: 1, aur: 6, flatpak: 3 };
const SPEED_WINDOW_MS = 4_000;
const MAX_SPEEDS = 90;

interface Lane extends LaneView { names: Map<string, PkgUpdate> }
type AurStage = { fraction: number; step: string };

const PACMAN_STEPS: [RegExp, string][] = [
  [/^:: Synchronizing package databases/, 'Lecture des dépôts'],
  [/^:: Starting full system upgrade/, 'Préparation'],
  [/^(resolving dependencies|looking for conflicting packages)/, 'Calcul des dépendances'],
  [/^:: Retrieving packages/, 'Téléchargement'],
  [/^checking keyring/, 'Vérification du trousseau'],
  [/^checking package integrity/, 'Vérification des paquets'],
  [/^loading package files/, 'Lecture des paquets'],
  [/^checking for file conflicts/, 'Recherche de conflits de fichiers'],
  [/^checking available disk space/, 'Vérification de la place'],
  [/^:: Processing package changes/, 'Installation'],
  [/^:: Running post-transaction hooks/, 'Finalisation'],
];
const AUR_STAGES: [RegExp, AurStage][] = [
  [/^==> Retrieving sources/, { fraction: 0.05, step: 'Téléchargement des sources' }],
  [/^==> Extracting sources/, { fraction: 0.22, step: 'Extraction' }],
  [/^==> Starting prepare\(\)/, { fraction: 0.26, step: 'Préparation' }],
  [/^==> Starting build\(\)/, { fraction: 0.3, step: 'Compilation' }],
  [/^==> Starting check\(\)/, { fraction: 0.8, step: 'Tests du paquet' }],
  [/^==> (Entering fakeroot|Starting package)/, { fraction: 0.86, step: 'Mise en paquet' }],
  [/^==> Finished making/, { fraction: 0.94, step: 'Prêt à installer' }],
];
const ACTION = /^(installing|upgrading|reinstalling|downgrading) (\S+?)\.\.\.$/;
const ACTION_STEP: Record<string, string> = { installing: 'Installation', upgrading: 'Mise à jour', reinstalling: 'Réinstallation', downgrading: 'Retour en arrière' };

const clamp = (n: number) => Math.min(1, Math.max(0, n));

export function createProgress(plan: Plan, startedAt: number) {
  const lane = (source: PkgSource, items: PkgUpdate[]): Lane => ({
    source, state: 'waiting', total: items.length, done: 0, failed: 0, fraction: 0, step: 'En attente', names: new Map(items.map((u) => [u.name, u])),
  });
  const lanes = [lane('pacman', plan.official), lane('aur', plan.aur), lane('flatpak', plan.flatpak)].filter((l) => l.total > 0);
  const of = (s: PkgSource) => lanes.find((l) => l.source === s);

  let percent = 0;
  let current: ProgressView['current'] = null;
  let download: ProgressView['download'] = null;
  let finishedKB = 0;
  let samples: { at: number; kb: number }[] = [];
  let speeds: number[] = [];
  let speedKBs: number | null = null;
  let cancellable = true;
  let ended = false;
  // pacman : phases de la session et transaction
  let installing = false;
  let packages = 0;
  const installed = new Set<string>();
  // AUR : étape de chaque recette (pkgbase), dans l'ordre de leur première apparition
  const stages = new Map<string, AurStage>();
  let base: string | null = null;
  const pacnew: string[] = [];
  let snapshot: string | null = null;

  const setSpeed = (kbs: number | null) => {
    speedKBs = kbs;
    if (kbs !== null) speeds = [...speeds, Math.round(kbs)].slice(-MAX_SPEEDS);
  };
  const endDownload = () => {
    if (download) finishedKB += download.doneKB;
    download = null;
    samples = [];
    speedKBs = null;
  };
  const measure = (kb: number, now: number) => {
    samples = [...samples.filter((s) => now - s.at <= SPEED_WINDOW_MS), { at: now, kb }];
    const first = samples[0]!;
    if (now > first.at) setSpeed(Math.max(0, ((kb - first.kb) * 1000) / (now - first.at)));
  };
  const aurFraction = (l: Lane) => {
    const n = Math.max(l.total, stages.size, 1);
    return clamp([...stages.values()].reduce((s, x) => s + x.fraction, 0) / n);
  };
  const stage = (s: AurStage) => {
    if (!base) return;
    const prev = stages.get(base);
    // makepkg est lancé deux ou trois fois par paquet (sources, préparation, compilation) : jamais en arrière
    stages.set(base, { fraction: Math.max(prev?.fraction ?? 0, s.fraction), step: s.step });
    const l = of('aur');
    if (!l) return;
    l.step = s.step;
    l.fraction = Math.max(l.fraction, aurFraction(l));
    const u = l.names.get(base);
    current = { source: 'aur', name: u?.label ?? base, from: u?.from ?? null, to: u?.to ?? null, step: s.step };
  };

  const pacmanLine = (l: Lane, line: string) => {
    const known = PACMAN_STEPS.find(([re]) => re.test(line));
    if (known) l.step = known[1];
    const n = line.match(/^Packages? \((\d+)\)/);
    if (n) packages = Number(n[1]);
    const size = line.match(/^Total Download Size:\s+(.+)$/);
    if (size) {
      const bytes = parseSize(size[1]!);
      download = { doneKB: download?.doneKB ?? 0, totalKB: bytes === null ? null : Math.round(bytes / 1024) };
    }
    const a = line.match(ACTION);
    if (a && installing) {
      installed.add(a[2]!);
      const u = l.names.get(a[2]!);
      l.done = Math.min(l.total, [...installed].filter((x) => l.names.has(x)).length);
      current = { source: 'pacman', name: a[2]!, from: u?.from ?? null, to: u?.to ?? null, step: ACTION_STEP[a[1]!]! };
      l.fraction = Math.max(l.fraction, 0.45 + 0.47 * clamp(installed.size / Math.max(packages, installed.size, 1)));
    }
    const h = line.match(/^\(\s*(\d+)\/(\d+)\) (.+?)(?:\.\.\.)?$/);
    if (h && installing && l.step === 'Finalisation') {
      l.fraction = Math.max(l.fraction, 0.92 + 0.08 * clamp(Number(h[1]) / Math.max(1, Number(h[2]))));
      current = { source: 'pacman', name: h[3]!, from: null, to: null, step: `Finalisation ${h[1]} / ${h[2]}` };
    }
  };

  const aurLine = (l: Lane, line: string, now: number) => {
    const making = line.match(/^==> Making package: (\S+) /);
    if (making) {
      if (base !== making[1]) endDownload();
      base = making[1]!;
      if (!stages.has(base)) stage({ fraction: 0.02, step: 'Ouverture de la recette' });
      return;
    }
    const s = AUR_STAGES.find(([re]) => re.test(line));
    if (s) {
      if (!/Retrieving/.test(line)) endDownload();
      stage(s[1]);
    }
    // curl : « 83 90.54M  83 75.62M   0      0 58.29M … » (total, reçu, vitesse moyenne)
    const c = line.match(/^\s*(\d{1,3})\s+([\d.]+[kKMGT]?)\s+\d{1,3}\s+([\d.]+[kKMGT]?)\s+\d{1,3}\s+\S+\s+([\d.]+[kKMGT]?)\s/);
    if (c) {
      const total = parseSize(c[2]!);
      const got = parseSize(c[3]!);
      if (total !== null && got !== null && total > 0) {
        download = { doneKB: Math.round(got / 1024), totalKB: Math.round(total / 1024) };
        measure(download.doneKB, now);
        stage({ fraction: 0.05 + 0.15 * clamp(got / total), step: 'Téléchargement des sources' });
      }
      return;
    }
    // compilation : « [ 45%] » (cmake, meson) ou « [123/456] » (ninja), donnés par l'outil lui-même
    if (base && (stages.get(base)?.step ?? '').startsWith('Compilation')) {
      const pct = line.match(/^\[\s*(\d{1,3})%\]/);
      const steps = line.match(/^\[(\d+)\/(\d+)\]/);
      const f = pct ? Number(pct[1]) / 100 : steps && Number(steps[2]) > 0 ? Number(steps[1]) / Number(steps[2]) : null;
      if (f !== null) stage({ fraction: 0.3 + 0.5 * clamp(f), step: `Compilation ${Math.round(clamp(f) * 100)} %` });
    }
    const a = line.match(ACTION);
    if (a) {
      installed.add(a[2]!);
      l.done = [...l.names.keys()].filter((x) => installed.has(x)).length;
      if (stages.has(a[2]!)) stages.set(a[2]!, { fraction: 1, step: 'Installé' });
      l.step = 'Installation';
      const u = l.names.get(a[2]!);
      current = { source: 'aur', name: a[2]!, from: u?.from ?? null, to: u?.to ?? null, step: ACTION_STEP[a[1]!]! };
      l.fraction = Math.max(l.fraction, aurFraction(l));
    }
  };

  const api = {
    /** Début d'une source (ou nouvel essai après un correctif). */
    start(source: PkgSource) {
      const l = of(source);
      if (!l) return;
      l.state = 'running';
      l.failed = 0;
      l.step = 'Démarrage';
      installing = false;
      cancellable = true;
      base = null;
      if (source === 'aur') installed.clear();
      endDownload();
    },
    /** Phases annoncées par la session administrateur. */
    phase(name: string) {
      installing = name === 'install';
      // l'installation des paquets officiels n'est jamais interrompue : un système à moitié à jour est cassé
      cancellable = name === 'download';
      if (name !== 'download') endDownload();
      const l = of('pacman');
      if (l?.state === 'running') {
        if (name === 'download') current = { source: 'pacman', name: 'Paquets officiels', from: null, to: null, step: 'Téléchargement' };
        if (name === 'install') l.fraction = Math.max(l.fraction, 0.45);
        if (name === 'remove') l.step = 'Retrait des paquets bloquants';
      }
    },
    setCancellable(v: boolean) {
      cancellable = v;
    },
    /** Octets présents sur le disque pour le téléchargement en cours (mesurés, pas estimés). */
    bytes(n: number, now: number) {
      const l = of('pacman');
      if (!l || l.state !== 'running' || installing) return;
      const kb = Math.round(n / 1024);
      download = { doneKB: Math.max(download?.doneKB ?? 0, kb), totalKB: download?.totalKB ?? null };
      if (download.totalKB !== null) download.doneKB = Math.min(download.doneKB, download.totalKB);
      measure(download.doneKB, now);
      if (download.totalKB) l.fraction = Math.max(l.fraction, 0.45 * clamp(download.doneKB / download.totalKB));
    },
    line(source: PkgSource, raw: string, now: number) {
      const l = of(source);
      const line = stripAnsi(raw).trimEnd();
      if (!l || !line) return;
      const p = line.match(/^warning: (\/\S+) installed as (\/\S+\.pacnew)$/);
      if (p) pacnew.push(p[2]!);
      snapshot = snapshotName(line) ?? snapshot;
      if (source === 'pacman') pacmanLine(l, line);
      else if (source === 'aur') aurLine(l, line, now);
    },
    /** Flatpak : élément `index` (à partir de 0) en cours. */
    flatpakItem(index: number, u: PkgUpdate) {
      const l = of('flatpak');
      if (!l) return;
      endDownload();
      l.step = `${index + 1} / ${l.total}`;
      l.fraction = Math.max(l.fraction, index / l.total);
      current = { source: 'flatpak', name: u.label, from: u.from, to: u.to, step: 'Téléchargement' };
      download = u.sizeKB ? { doneKB: 0, totalKB: u.sizeKB } : null;
    },
    /** « Updating 1/2… ████ 50%  3.2 MB/s » : pourcentage et vitesse donnés par flatpak. */
    flatpakLine(index: number, raw: string) {
      const l = of('flatpak');
      const m = stripAnsi(raw).match(/(\d{1,3})%(?:\s+([\d.,]+\s*[A-Za-z]+)\/s)?/);
      if (!l || !m) return;
      const f = clamp(Number(m[1]) / 100);
      l.fraction = Math.max(l.fraction, (index + f) / l.total);
      if (download?.totalKB) download = { ...download, doneKB: Math.max(download.doneKB, Math.round(download.totalKB * f)) };
      const bytes = m[2] ? parseSize(m[2]) : null;
      if (bytes !== null) setSpeed(bytes / 1024);
    },
    flatpakDone(ok: boolean) {
      const l = of('flatpak');
      if (!l) return;
      if (ok) l.done++;
      else l.failed++;
      if (download?.totalKB && ok) download = { ...download, doneKB: download.totalKB };
      endDownload();
    },
    /** Fin d'une source : comptes vérifiés sur les versions réellement installées. */
    finish(source: PkgSource, state: LaneState, done: number, failed: number, step: string) {
      const l = of(source);
      if (!l) return;
      endDownload();
      Object.assign(l, { state, done, failed, step });
      if (state === 'done') l.fraction = 1;
      if (current?.source === source) current = null;
    },
    pacnew: () => [...new Set(pacnew)],
    snapshot: () => snapshot,
    /** Étape hors des outils (instantané). */
    step(source: PkgSource, name: string, step: string) {
      const l = of(source);
      if (l) l.step = step;
      current = { source, name, from: null, to: null, step };
    },
    /** Plus rien ne sera lancé. */
    end() {
      ended = true;
    },
    downloadedKB: () => finishedKB + (download?.doneKB ?? 0),
    view(): ProgressView {
      const weight = lanes.reduce((s, l) => s + l.total * WEIGHTS[l.source], 0);
      const work = lanes.reduce((s, l) => s + l.total * WEIGHTS[l.source] * (l.state === 'waiting' ? 0 : l.state === 'running' ? l.fraction : 1), 0);
      // jamais en arrière, et 100 seulement quand tout est terminé (une question peut encore relancer une source)
      percent = !ended ? Math.min(99, Math.max(percent, Math.floor((work / Math.max(1, weight)) * 100))) : 100;
      const left = download?.totalKB ? download.totalKB - download.doneKB : null;
      return {
        percent, current, download, speedKBs, speeds, cancellable, startedAt,
        lanes: lanes.map(({ names: _names, ...l }) => ({ ...l })),
        downloadedKB: finishedKB + (download?.doneKB ?? 0),
        etaSec: left !== null && speedKBs && speedKBs > 1 ? Math.round(left / speedKBs) : null,
        done: lanes.reduce((s, l) => s + l.done, 0),
        total: lanes.reduce((s, l) => s + l.total, 0),
      };
    },
  };
  return api;
}
export type Progress = ReturnType<typeof createProgress>;
