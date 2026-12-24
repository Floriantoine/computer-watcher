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
  /** AUR : rang du paquet en cours, à partir de 1. */
  position: { index: number; total: number } | null;
}
export type SubState = 'todo' | 'active' | 'done' | 'skipped';
/** Mesure donnée par l'outil ou lue sur le système ; jamais une estimation. */
export interface Measure { done: number; total: number | null; unit: 'Ko' | 'n' | '%' }
/** Sous-étapes de l'élément en cours ; `skipped` : passée sans avoir eu lieu (rien à compiler, pas de tests). */
export interface SubView {
  steps: { label: string; state: SubState }[];
  /** Avancement de l'étape active ; null : l'outil n'en donne pas. */
  measure: Measure | null;
  /** Début de l'étape active. */
  since: number;
}
export interface ProgressView {
  percent: number;
  lanes: LaneView[];
  current: { source: PkgSource; name: string; from: string | null; to: string | null; step: string } | null;
  sub: SubView | null;
  /** Dernier signe donné par l'outil (ligne, octets), et dernière activité constatée de ses processus (null : pas mesurée). */
  heardAt: number;
  activeAt: number | null;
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
  /** Passage de l'onglet « Noyaux » : des paquets installés ou retirés, rien de mis à jour. */
  kernels: boolean;
  startedAt: number;
  /** « Annuler » arrêterait vraiment l'étape en cours (jamais pendant l'installation des paquets officiels). */
  cancellable: boolean;
}

/** Poids d'un élément dans le pourcentage global : compiler prend plus de temps qu'installer. */
export const WEIGHTS: Record<PkgSource, number> = { pacman: 1, aur: 6, flatpak: 3 };
const SPEED_WINDOW_MS = 4_000;
/** En dessous, deux relevés trop proches donnent des vitesses absurdes. */
const SPEED_SPAN_MS = 1_000;
const MAX_SPEEDS = 90;

interface Lane extends LaneView { names: Map<string, PkgUpdate> }
const AUR_STEPS = ['Sources', 'Préparation', 'Compilation', 'Tests', 'Mise en paquet', 'Installation'];
type AurStage = { fraction: number; step: string; sub: number };
/** Étapes d'un élément : `at` ne recule jamais, sauf nouvel essai. */
interface Track { labels: string[]; at: number; seen: Set<number>; closed: boolean; since: number; measure: Measure | null }
/** Crochet de pacman en échec, avec ce qu'il a écrit. */
export interface FailedHook { hook: string; lines: string[] }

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
  [/^==> Retrieving sources/, { fraction: 0.05, step: 'Téléchargement des sources', sub: 0 }],
  [/^==> (Validating|Verifying) source/, { fraction: 0.2, step: 'Vérification des sources', sub: 0 }],
  [/^==> Extracting sources/, { fraction: 0.22, step: 'Extraction', sub: 1 }],
  [/^==> Starting prepare\(\)/, { fraction: 0.26, step: 'Préparation', sub: 1 }],
  [/^==> Starting build\(\)/, { fraction: 0.3, step: 'Compilation', sub: 2 }],
  [/^==> Starting check\(\)/, { fraction: 0.8, step: 'Tests du paquet', sub: 3 }],
  [/^==> (Entering fakeroot|Starting package)/, { fraction: 0.84, step: 'Mise en paquet', sub: 4 }],
  [/^\s+-> Generating \.PKGINFO/, { fraction: 0.86, step: 'Mise en paquet : calcul de la taille', sub: 4 }],
  [/^\s+-> Generating \.MTREE/, { fraction: 0.87, step: 'Mise en paquet : empreinte des fichiers', sub: 4 }],
  [/^\s+-> Compressing package/, { fraction: 0.88, step: 'Mise en paquet : compression', sub: 4 }],
  [/^==> Finished making/, { fraction: 0.94, step: 'Prêt à installer', sub: 4 }],
];
const ACTION = /^(installing|upgrading|reinstalling|downgrading) (\S+?)\.\.\.$/;
const ACTION_STEP: Record<string, string> = { installing: 'Installation', upgrading: 'Mise à jour', reinstalling: 'Réinstallation', downgrading: 'Retour en arrière' };

/** « org.freedesktop.Platform.GL.default » → « GL.default » : le dernier mot, avec le précédent s'il ne dit rien seul. */
const short = (name: string) => name.split('.').slice(/\.(Locale|default|Debug|Intel|i386|Extension)$/.test(name) ? -2 : -1).join('.');
const clamp = (n: number) => Math.min(1, Math.max(0, n));

export function createProgress(plan: Plan, startedAt: number) {
  const lane = (source: PkgSource, items: PkgUpdate[]): Lane => ({
    source, state: 'waiting', total: items.length, done: 0, failed: 0, fraction: 0, step: 'En attente', position: null, names: new Map(items.map((u) => [u.name, u])),
  });
  // noyaux : ceux qui partent comptent aussi ; l'installation garde alors 85 % de l'avancement
  const leaving = plan.kernels?.drop ?? [];
  const share = !leaving.length ? 1 : plan.official.length ? 0.85 : 0;
  const lanes = [lane('pacman', [...plan.official, ...leaving.map((name): PkgUpdate => ({ id: name, name, label: name, from: null, to: null, sizeKB: null, repo: null }))]), lane('aur', plan.aur), lane('flatpak', plan.flatpak)].filter((l) => l.total > 0);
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
  let removing = false;
  let packages = 0;
  const installed = new Set<string>();
  const left = new Set<string>();
  // AUR : étape de chaque recette (pkgbase), dans l'ordre de leur première apparition
  const stages = new Map<string, AurStage>();
  let base: string | null = null;
  const pacnew: string[] = [];
  let snapshot: string | null = null;
  let clock = startedAt;
  let heardAt = startedAt;
  let activeAt: number | null = null;
  // sous-étapes : une piste par élément (« pacman », « aur:nom », « flatpak:0 »), une seule affichée
  const tracks = new Map<string, Track>();
  let shown: string | null = null;
  const builds: string[] = [];
  const hooks: FailedHook[] = [];
  let hook: FailedHook | null = null;
  // Flatpak : morceaux annoncés pour l'élément en cours, et octets mesurés (vitesse moyenne donnée × durée)
  let pieces: { name: string; kb: number }[] = [];
  let piece = 0;
  let pieceAt = startedAt;
  let flat: { doneKB: number; pieceKB: number } | null = null;
  const systemSteps = [
    ...(plan.snapshot ? ['Instantané'] : []), ...(plan.official.length ? ['Téléchargement', 'Vérification'] : []), ...(plan.hookSnapshot && !plan.snapshot ? ['Instantané'] : []),
    ...(plan.official.length ? ['Installation', 'Finalisation'] : []), ...(plan.removeTargets.length ? ['Retrait'] : []),
  ];

  const at = (now: number | undefined) => (clock = Math.max(clock, now ?? clock));
  /** Étape `i` de la piste `key`, avec sa mesure ; une étape déjà dépassée est ignorée. */
  const enter = (key: string, labels: string[], i: number, measure: Measure | null = null) => {
    let t = tracks.get(key);
    if (!t) tracks.set(key, (t = { labels, at: -1, seen: new Set(), closed: false, since: clock, measure: null }));
    if (shown !== key) t.since = clock;
    shown = key;
    if (i < t.at) return;
    if (i > t.at) Object.assign(t, { at: i, since: clock, closed: false });
    t.seen.add(i);
    t.measure = measure;
  };
  const system = (label: string, measure: Measure | null = null) => {
    const i = systemSteps.indexOf(label);
    if (i >= 0) enter('pacman', systemSteps, i, measure);
  };

  const setSpeed = (kbs: number | null) => {
    speedKBs = kbs;
    if (kbs !== null) speeds = [...speeds, Math.round(kbs)].slice(-MAX_SPEEDS);
  };
  const downloadingKB = () => (flat ? flat.doneKB + flat.pieceKB : download?.doneKB ?? 0);
  const endDownload = () => {
    finishedKB += downloadingKB();
    download = null;
    flat = null;
    samples = [];
    speedKBs = null;
  };
  /** `told` : vitesse donnée par l'outil, pour un fichier trop court à mesurer. */
  const measure = (kb: number, now: number, told: number | null = null) => {
    samples = [...samples.filter((s) => now - s.at <= SPEED_WINDOW_MS), { at: now, kb }];
    const first = samples[0]!;
    if (now - first.at >= SPEED_SPAN_MS) setSpeed(Math.max(0, ((kb - first.kb) * 1000) / (now - first.at)));
    else if (told !== null && speedKBs === null) setSpeed(told);
  };
  const aurFraction = (l: Lane) => {
    const n = Math.max(l.total, stages.size, 1);
    return clamp([...stages.values()].reduce((s, x) => s + x.fraction, 0) / n);
  };
  const stage = (s: AurStage, m: Measure | null = null) => {
    if (!base) return;
    const prev = stages.get(base);
    // makepkg est lancé deux ou trois fois par paquet (sources, préparation, compilation) : jamais en arrière
    stages.set(base, { ...s, fraction: Math.max(prev?.fraction ?? 0, s.fraction) });
    enter(`aur:${base}`, AUR_STEPS, s.sub, m);
    const l = of('aur');
    if (!l) return;
    l.step = s.step;
    // toutes les sources sont d'abord téléchargées, puis les paquets sont construits un à un
    if (s.sub > 0 && !builds.includes(base)) builds.push(base);
    const order = builds.includes(base) ? builds : [...stages.keys()];
    l.position = { index: order.indexOf(base) + 1, total: Math.max(l.total, stages.size) };
    l.fraction = Math.max(l.fraction, aurFraction(l));
    const u = l.names.get(base);
    current = { source: 'aur', name: u?.label ?? base, from: u?.from ?? null, to: u?.to ?? null, step: s.step };
  };

  /** Crochets de pacman (mise à jour du système ou installation d'un paquet de l'AUR) : ceux qui échouent sont gardés. */
  const watchHook = (line: string) => {
    const h = line.match(/^\(\s*\d+\/\d+\) (.+?)(?:\.\.\.)?$/);
    if (h) hook = { hook: h[1]!, lines: [] };
    else if (/^:: /.test(line)) hook = null;
    else if (hook && line === 'error: command failed to execute correctly') {
      hooks.push(hook);
      hook = null;
    } else if (hook) hook.lines = [...hook.lines, line].slice(-400);
  };

  const pacmanLine = (l: Lane, line: string) => {
    watchHook(line);
    const known = PACMAN_STEPS.find(([re]) => re.test(line));
    if (known) {
      l.step = known[1];
      if (current?.name === 'Paquets officiels') current = { ...current, step: known[1] };
      if (/^V[ée]rification|^Lecture des paquets|^Recherche/.test(known[1])) system('Vérification');
      if (installing && (known[1] === 'Installation' || known[1] === 'Finalisation')) system(known[1]);
      if (installing && known[1] === 'Installation') current = { source: 'pacman', name: 'Paquets officiels', from: null, to: null, step: 'Installation' };
    }
    if (installing && !installed.size && /^\(\s*\d+\/\d+\) .*(snapshot|snapper|timeshift)/i.test(line)) {
      system('Instantané');
      current = { source: 'pacman', name: 'Instantané du système', from: null, to: null, step: 'Point de retour avant la mise à jour' };
    }
    const n = line.match(/^Packages? \((\d+)\)/);
    if (n) packages = Number(n[1]);
    const size = line.match(/^Total Download Size:\s+(.+)$/);
    if (size) {
      const bytes = parseSize(size[1]!);
      download = { doneKB: download?.doneKB ?? 0, totalKB: bytes === null ? null : Math.round(bytes / 1024) };
    }
    const gone = removing && line.match(/^removing (\S+?)\.\.\.$/);
    if (gone) {
      left.add(gone[1]!);
      current = { source: 'pacman', name: gone[1]!, from: null, to: null, step: 'Retrait' };
      if (leaving.length) {
        const n = leaving.filter((x) => left.has(x)).length;
        l.done = Math.min(l.total, [...installed].filter((x) => l.names.has(x)).length + n);
        l.fraction = Math.max(l.fraction, share + (1 - share) * 0.9 * (n / leaving.length));
        system('Retrait', { done: n, total: leaving.length, unit: 'n' });
      }
    }
    const a = line.match(ACTION);
    if (a && installing) {
      installed.add(a[2]!);
      const u = l.names.get(a[2]!);
      l.done = Math.min(l.total, [...installed].filter((x) => l.names.has(x)).length);
      current = { source: 'pacman', name: a[2]!, from: u?.from ?? null, to: u?.to ?? null, step: ACTION_STEP[a[1]!]! };
      l.fraction = Math.max(l.fraction, share * (0.45 + 0.47 * clamp(installed.size / Math.max(packages, installed.size, 1))));
      system('Installation', { done: installed.size, total: Math.max(packages, installed.size), unit: 'n' });
    }
    const h = line.match(/^\(\s*(\d+)\/(\d+)\) (.+?)(?:\.\.\.)?$/);
    if (h && removing && leaving.length) current = { source: 'pacman', name: h[3]!, from: null, to: null, step: 'Finalisation' };
    if (h && installing && l.step === 'Finalisation') {
      l.fraction = Math.max(l.fraction, share * (0.92 + 0.08 * clamp(Number(h[1]) / Math.max(1, Number(h[2])))));
      current = { source: 'pacman', name: h[3]!, from: null, to: null, step: `Finalisation ${h[1]} / ${h[2]}` };
      system('Finalisation', { done: Number(h[1]), total: Number(h[2]), unit: 'n' });
    }
  };

  const aurLine = (l: Lane, line: string, now: number) => {
    watchHook(line);
    const making = line.match(/^==> Making package: (\S+) /);
    if (making) {
      if (base !== making[1]) endDownload();
      base = making[1]!;
      // déjà vu : ses sources sont prêtes, c'est son tour d'être construit
      const seen = stages.get(base);
      if (seen && !builds.includes(base)) builds.push(base);
      stage(seen ?? { fraction: 0.02, step: 'Ouverture de la recette', sub: 0 });
      return;
    }
    const s = AUR_STAGES.find(([re]) => re.test(line));
    if (s) {
      if (!/Retrieving/.test(line)) endDownload();
      stage(s[1]);
      const t = tracks.get(`aur:${base}`);
      if (t && /^==> Finished/.test(line)) t.closed = true;
    }
    if (/^\s+-> Downloading /.test(line)) endDownload(); // un paquet peut avoir plusieurs fichiers sources
    // curl : « 83 90.54M  83 75.62M   0      0 58.29M … » (total, reçu, vitesse moyenne)
    const c = line.match(/^\s*(\d{1,3})\s+([\d.]+[kKMGT]?)\s+\d{1,3}\s+([\d.]+[kKMGT]?)\s+\d{1,3}\s+\S+\s+([\d.]+[kKMGT]?)\s/);
    if (c) {
      const total = parseSize(c[2]!);
      const got = parseSize(c[3]!);
      if (total !== null && got !== null && total > 0) {
        const doneKB = Math.round(got / 1024);
        const totalKB = Math.round(total / 1024);
        if (download && doneKB < download.doneKB) endDownload();
        download = { doneKB, totalKB };
        const told = parseSize(c[4]!);
        measure(doneKB, now, told === null ? null : told / 1024);
        stage({ fraction: 0.05 + 0.15 * clamp(got / total), step: 'Téléchargement des sources', sub: 0 }, { done: doneKB, total: totalKB, unit: 'Ko' });
      }
      return;
    }
    // compilation : « [ 45%] » (cmake), « [123/456] » (ninja, meson) ou « [ 99/118] » (waf), donnés par l'outil lui-même
    if (base && (stages.get(base)?.step ?? '').startsWith('Compilation')) {
      const pct = line.match(/^\[\s*(\d{1,3})%\]/);
      const steps = line.match(/^\[\s*(\d+)\s*\/\s*(\d+)\]/);
      const f = pct ? Number(pct[1]) / 100 : steps && Number(steps[2]) > 0 ? Number(steps[1]) / Number(steps[2]) : null;
      const m: Measure = pct ? { done: Number(pct[1]), total: 100, unit: '%' } : { done: Number(steps?.[1]), total: Number(steps?.[2]), unit: 'n' };
      if (f !== null) stage({ fraction: 0.3 + 0.5 * clamp(f), step: `Compilation ${Math.round(clamp(f) * 100)} %`, sub: 2 }, m);
    }
    const a = line.match(ACTION);
    if (a) {
      installed.add(a[2]!);
      l.done = [...l.names.keys()].filter((x) => installed.has(x)).length;
      if (stages.has(a[2]!)) stages.set(a[2]!, { fraction: 1, step: 'Installé', sub: 5 });
      if (tracks.has(`aur:${a[2]}`)) enter(`aur:${a[2]}`, AUR_STEPS, 5);
      else shown = null; // dépendance installée au passage
      l.step = 'Installation';
      l.position = null;
      const u = l.names.get(a[2]!);
      current = { source: 'aur', name: a[2]!, from: u?.from ?? null, to: u?.to ?? null, step: u ? ACTION_STEP[a[1]!]! : 'Outil nécessaire à la compilation' };
      l.fraction = Math.max(l.fraction, aurFraction(l));
    }
  };

  const subView = (): SubView | null => {
    const t = shown === null ? undefined : tracks.get(shown);
    if (!t) return null;
    const state = (i: number): SubState => (i > t.at ? 'todo' : i === t.at && !t.closed ? 'active' : t.seen.has(i) ? 'done' : 'skipped');
    return { steps: t.labels.map((label, i) => ({ label, state: state(i) })), measure: t.closed ? null : t.measure, since: t.since };
  };

  const api = {
    /** Début d'une source (ou nouvel essai après un correctif). */
    start(source: PkgSource, now?: number) {
      heardAt = at(now);
      const l = of(source);
      if (!l) return;
      l.state = 'running';
      l.failed = 0;
      l.step = 'Démarrage';
      l.position = null;
      shown = null;
      current = null;
      if (source === 'aur') {
        // nouvel essai : ces paquets repartent vraiment du début
        tracks.clear();
        builds.length = 0;
      }
      installing = false;
      cancellable = true;
      base = null;
      if (source === 'aur') installed.clear();
      endDownload();
    },
    /** Phases annoncées par la session administrateur. */
    phase(name: string, now?: number) {
      heardAt = at(now);
      installing = name === 'install';
      removing = name === 'remove';
      // l'installation des paquets officiels n'est jamais interrompue : un système à moitié à jour est cassé
      cancellable = name === 'download';
      if (name !== 'download') endDownload();
      const l = of('pacman');
      if (l?.state === 'running') {
        if (name === 'download') {
          // reprise après un échec : on retélécharge vraiment
          const t = tracks.get('pacman');
          if (t) t.at = Math.min(t.at, systemSteps.indexOf('Téléchargement') - 1);
          system('Téléchargement');
        }
        if (name === 'remove') {
          system('Retrait');
          current = { source: 'pacman', name: leaving.length ? 'Ancien noyau' : 'Paquets bloquants', from: null, to: null, step: 'Retrait' };
        }
        if (name === 'download') current = { source: 'pacman', name: 'Paquets officiels', from: null, to: null, step: 'Téléchargement' };
        if (name === 'install') l.fraction = Math.max(l.fraction, share * 0.45);
        if (name === 'remove') l.step = leaving.length ? 'Retrait de l’ancien noyau' : 'Retrait des paquets bloquants';
      }
    },
    setCancellable(v: boolean) {
      cancellable = v;
    },
    /** Octets présents sur le disque pour le téléchargement en cours (mesurés, pas estimés). */
    bytes(n: number, now: number) {
      const l = of('pacman');
      if (!l || l.state !== 'running' || installing) return;
      at(now);
      const kb = Math.round(n / 1024);
      if (kb > (download?.doneKB ?? 0)) heardAt = clock;
      download = { doneKB: Math.max(download?.doneKB ?? 0, kb), totalKB: download?.totalKB ?? null };
      if (download.totalKB !== null) download.doneKB = Math.min(download.doneKB, download.totalKB);
      measure(download.doneKB, now);
      if (download.totalKB) system('Téléchargement', { done: download.doneKB, total: download.totalKB, unit: 'Ko' });
      if (download.totalKB) l.fraction = Math.max(l.fraction, share * 0.45 * clamp(download.doneKB / download.totalKB));
    },
    line(source: PkgSource, raw: string, now: number) {
      const l = of(source);
      const line = stripAnsi(raw).trimEnd();
      if (!l || !line) return;
      heardAt = at(now);
      const p = line.match(/^warning: (\/\S+) installed as (\/\S+\.pacnew)$/);
      if (p) pacnew.push(p[2]!);
      snapshot = snapshotName(line) ?? snapshot;
      if (source === 'pacman') pacmanLine(l, line);
      else if (source === 'aur') aurLine(l, line, now);
    },
    /** Flatpak : élément `index` (à partir de 0) en cours. */
    flatpakItem(index: number, u: PkgUpdate, now?: number) {
      heardAt = at(now);
      const l = of('flatpak');
      if (!l) return;
      endDownload();
      pieces = [];
      piece = 0;
      pieceAt = clock;
      l.step = `${index + 1} / ${l.total}`;
      l.fraction = Math.max(l.fraction, index / l.total);
      current = { source: 'flatpak', name: u.label, from: u.from, to: u.to, step: 'Préparation' };
      download = u.sizeKB ? { doneKB: 0, totalKB: u.sizeKB } : null;
      tracks.delete(`flatpak:${index}`);
      shown = null;
    },
    /**
     * Tableau annoncé (« 7. org.gnome.Platform 51 i flathub < 435.0 MB »), puis « Updating 3/8… ████ 50%  3.2 MB/s » : une
     * application entraîne souvent la mise à jour de plusieurs environnements, chacun avec son pourcentage.
     */
    flatpakLine(index: number, raw: string, now?: number) {
      heardAt = at(now);
      const l = of('flatpak');
      const line = stripAnsi(raw).replace(/\u00a0/g, ' ');
      const row = line.match(/^\s*(\d+)\.\s+(?:\[.\]\s+)?(\S+)\s+\S+\s+([iur])\b(?:\s+\S+\s+<?\s*([\d.,]+ ?[A-Za-z]+))?/);
      if (row) {
        if (row[1] === '1') pieces = [];
        pieces[Number(row[1]) - 1] = { name: row[2]!, kb: row[3] === 'r' ? 0 : Math.round((parseSize(row[4] ?? '') ?? 0) / 1024) };
        return;
      }
      const m = line.match(/(\d{1,3})%(?:\s+([\d.,]+\s*[A-Za-z]+)\/s)?/);
      if (!l || !m) return;
      const which = line.match(/^\s*[A-Za-z]+ (\d+)\/(\d+)/);
      const n = which ? Math.max(1, Number(which[2])) : 1;
      const i = which ? Math.min(n, Math.max(1, Number(which[1]))) : 1;
      const f = clamp(Number(m[1]) / 100);
      flat ??= { doneKB: 0, pieceKB: 0 };
      if (i !== piece) {
        flat = { doneKB: flat.doneKB + flat.pieceKB, pieceKB: 0 };
        piece = i;
        pieceAt = clock;
      }
      const known = pieces.length === n && pieces.some((x) => x?.kb);
      const totalKB = known ? pieces.reduce((s, x) => s + (x?.kb ?? 0), 0) : download?.totalKB ?? null;
      const before = known ? pieces.slice(0, i - 1).reduce((s, x) => s + (x?.kb ?? 0), 0) : ((totalKB ?? 0) * (i - 1)) / n;
      const size = known ? pieces[i - 1]?.kb ?? 0 : (totalKB ?? 0) / n;
      if (totalKB) download = { totalKB, doneKB: Math.max(download?.totalKB === totalKB ? download.doneKB : 0, Math.round(before + size * f)) };
      l.fraction = Math.max(l.fraction, (index + (known && totalKB ? (before + size * f) / totalKB : (i - 1 + f) / n)) / l.total);
      const bytes = m[2] ? parseSize(m[2]) : null;
      if (bytes !== null) {
        setSpeed(bytes / 1024);
        // la taille annoncée est un maximum : seuls les octets reçus sont comptés
        flat.pieceKB = Math.max(flat.pieceKB, Math.min(size || Infinity, Math.round(((bytes / 1024) * (clock - pieceAt)) / 1000)));
      }
      const labels = n > 1 ? Array.from({ length: n }, (_, k) => (pieces.length === n && pieces[k] ? short(pieces[k].name) : `Morceau ${k + 1}`)) : ['Téléchargement et installation'];
      for (let k = tracks.get(`flatpak:${index}`)?.at ?? -1; k < i - 1; k++) enter(`flatpak:${index}`, labels, k + 1);
      enter(`flatpak:${index}`, labels, i - 1, { done: Number(m[1]), total: 100, unit: '%' });
      if (current?.source === 'flatpak') current = { ...current, step: n > 1 ? `Morceau ${i} sur ${n}` : 'Téléchargement et installation' };
    },
    flatpakDone(ok: boolean) {
      const l = of('flatpak');
      if (!l) return;
      if (ok) l.done++;
      else l.failed++;
      endDownload();
    },
    /** Relevé des processus de l'outil : signe de vie, et avancement de la mise en paquet (octets lus sur la taille du paquet). */
    activity(a: { active: boolean; packing: { doneKB: number; totalKB: number } | null }, now: number) {
      at(now);
      activeAt = a.active ? clock : activeAt ?? startedAt;
      const s = base ? stages.get(base) : undefined;
      const t = tracks.get(`aur:${base}`);
      if (!a.packing || !s || s.sub !== 4 || !t || t.closed || shown !== `aur:${base}`) return;
      const f = clamp(a.packing.doneKB / Math.max(1, a.packing.totalKB));
      stage({ ...s, fraction: Math.max(s.fraction, 0.88 + 0.06 * (/compression$/.test(s.step) ? f : 0)) }, { done: Math.min(a.packing.doneKB, a.packing.totalKB), total: a.packing.totalKB, unit: 'Ko' });
    },
    /** Fin d'une source : comptes vérifiés sur les versions réellement installées. */
    finish(source: PkgSource, state: LaneState, done: number, failed: number, step: string) {
      const l = of(source);
      if (!l) return;
      endDownload();
      Object.assign(l, { state, done, failed, step, position: null });
      shown = null;
      if (state === 'done') l.fraction = 1;
      if (current?.source === source) current = null;
    },
    pacnew: () => [...new Set(pacnew)],
    snapshot: () => snapshot,
    failedHooks: () => hooks,
    /** Étape hors des outils (instantané). */
    step(source: PkgSource, name: string, step: string) {
      const l = of(source);
      if (l) l.step = step;
      if (source === 'pacman') system('Instantané');
      current = { source, name, from: null, to: null, step };
    },
    /** Plus rien ne sera lancé. */
    end() {
      ended = true;
    },
    downloadedKB: () => finishedKB + downloadingKB(),
    view(): ProgressView {
      const weight = lanes.reduce((s, l) => s + l.total * WEIGHTS[l.source], 0);
      const work = lanes.reduce((s, l) => s + l.total * WEIGHTS[l.source] * (l.state === 'waiting' ? 0 : l.state === 'running' ? l.fraction : 1), 0);
      // jamais en arrière, et 100 seulement quand tout est terminé (une question peut encore relancer une source)
      percent = !ended ? Math.min(99, Math.max(percent, Math.floor((work / Math.max(1, weight)) * 100))) : 100;
      const left = download?.totalKB ? download.totalKB - download.doneKB : null;
      return {
        percent, current, sub: subView(), heardAt, activeAt, download, speedKBs, speeds, cancellable, startedAt,
        lanes: lanes.map(({ names: _names, ...l }) => ({ ...l })),
        downloadedKB: finishedKB + downloadingKB(),
        etaSec: left !== null && speedKBs && speedKBs > 1 ? Math.round(left / speedKBs) : null,
        done: lanes.reduce((s, l) => s + l.done, 0),
        total: lanes.reduce((s, l) => s + l.total, 0),
        kernels: !!plan.kernels,
      };
    },
  };
  return api;
}
export type Progress = ReturnType<typeof createProgress>;
