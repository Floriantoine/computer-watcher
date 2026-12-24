// Page Paquets : sélection, demandes envoyées au main, textes. Fonctions pures.
import { checkedByDefault, recommended } from '../../core/packages/plan';
import { PKG_SOURCES, type Blocker, type PackagesCheck, type PackagesRequest, type PkgSource, type PkgUpdate, type RunSummary, type SolutionKind } from '../../core/packages/types';
import type { HistoryEntry } from '../../core/packages/history';
import type { LaneView, Measure, ProgressView } from '../../core/packages/progress';
import { formatKB } from './format';

export const SOURCE_LABELS: Record<PkgSource, string> = { pacman: 'Système', aur: 'AUR', flatpak: 'Flatpak' };
export const SOURCE_HINTS: Record<PkgSource, string> = {
  pacman: 'Dépôts officiels de la distribution', aur: 'Paquets de la communauté, compilés sur cette machine', flatpak: 'Applications isolées et leurs environnements',
};
/** Au-delà, la vérification est refaite à l'ouverture de la page. */
export const STALE_MS = 60 * 60_000;

export type Solutions = Record<string, SolutionKind>;
export const defaultOff = (c: PackagesCheck): Set<string> => new Set(PKG_SOURCES.flatMap((s) => c.sources[s].updates.filter((u) => !checkedByDefault(u)).map((u) => u.id)));
export const defaultSolutions = (c: PackagesCheck): Solutions => Object.fromEntries((c.preflight?.blockers ?? []).flatMap((b) => {
  const r = recommended(b);
  return r ? [[b.pkg, r.kind]] : [];
}));

const chosen = (c: PackagesCheck, s: PkgSource, off: ReadonlySet<string>) => c.sources[s].updates.filter((u) => !off.has(u.id));

/** Une source, ou toutes. Les dépôts officiels vont toujours ensemble (`-Syu`) : pas de sélection partielle ici. */
export function requestFor(c: PackagesCheck, source: PkgSource | 'all', off: ReadonlySet<string>, solutions: Solutions, snapshot = true): PackagesRequest {
  const want = (s: PkgSource) => source === 'all' || source === s;
  const ids = (s: PkgSource) => (want(s) ? chosen(c, s, off).map((u) => u.id) : []);
  return { pacman: want('pacman') && c.sources.pacman.updates.length ? 'all' : [], aur: ids('aur'), flatpak: ids('flatpak'), solutions, snapshot };
}
export const requestForOne = (source: PkgSource, id: string, snapshot = true): PackagesRequest => ({ pacman: [], aur: [], flatpak: [], solutions: {}, snapshot, [source]: [id] });

export function selection(c: PackagesCheck, off: ReadonlySet<string>): { count: number; sizeKB: number } {
  const all = PKG_SOURCES.flatMap((s) => (s === 'pacman' ? c.sources.pacman.updates : chosen(c, s, off)));
  return { count: all.length, sizeKB: all.reduce((n, u) => n + (u.sizeKB ?? 0), 0) };
}
/** Badge de l'onglet : ce que « Tout mettre à jour » prendrait par défaut. */
/** En-tête de la page : ce qui reste n'est pas « 0 mise à jour prête » quand seuls des paquets inutilisés attendent. */
export function heroText(c: PackagesCheck, count: number): { title: string; hint: string | null; done: boolean } {
  const all = PKG_SOURCES.flatMap((s) => c.sources[s].updates);
  if (!all.length) return { title: 'Tout est à jour', hint: 'Dépôts, AUR et Flatpak', done: true };
  if (count) return { title: `mise${count > 1 ? 's' : ''} à jour prête${count > 1 ? 's' : ''}`, hint: null, done: false };
  if (!all.every((u) => u.orphan)) return { title: 'Rien de coché', hint: `${all.length} mise${all.length > 1 ? 's' : ''} à jour disponible${all.length > 1 ? 's' : ''}`, done: false };
  const n = all.length;
  return { title: 'Tout ce qui te sert est à jour', hint: `${n} paquet${n > 1 ? 's' : ''} inutilisé${n > 1 ? 's' : ''} laissé${n > 1 ? 's' : ''} de côté : plus rien ne s’en sert`, done: true };
}
export const badgeCount = (c: PackagesCheck | null) => (c ? PKG_SOURCES.reduce((n, s) => n + c.sources[s].updates.filter(checkedByDefault).length, 0) : 0);

/** Blocages sans solution choisie : « Tout mettre à jour » attend une décision. */
export const undecided = (c: PackagesCheck, solutions: Solutions) => (c.preflight?.blockers ?? []).filter((b) => !b.solutions.some((s) => s.kind === solutions[b.pkg]));

export function solutionText(b: Blocker, kind: SolutionKind): { title: string; detail: string } {
  const s = b.solutions.find((x) => x.kind === kind)!;
  const others = s.packages.filter((p) => p !== b.pkg);
  if (kind === 'bridge') return { title: `Garder ${b.pkg}`, detail: 'Le système se met à jour quand même, puis ce paquet est recompilé depuis l’AUR.' };
  if (kind === 'replace') return { title: `Remplacer ${b.pkg}`, detail: `pacman le retire au profit de ${b.causes.join(', ')}.` };
  return {
    title: `Retirer ${b.pkg}${others.length ? ` et ${others.length} autre${others.length > 1 ? 's' : ''}` : ''}`,
    detail: `${s.harmless ? 'Sans conséquence : installés comme dépendances, plus rien ne s’en sert.' : 'Attention : tu as installé au moins un de ces paquets toi-même.'}${others.length ? ` (${others.join(', ')})` : ''}`,
  };
}

export const matches = (u: PkgUpdate, q: string) => !q || `${u.name} ${u.label}`.toLowerCase().includes(q.trim().toLowerCase());
export const formatSpeed = (kbs: number | null) => (kbs === null ? '–' : `${formatKB(Math.round(kbs))}/s`);
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`;
}
/** Mesure d'une sous-étape, telle que l'outil la donne. */
export function measureText(m: Measure): string {
  if (m.unit === '%') return `${m.done} %`;
  const f = m.unit === 'Ko' ? formatKB : String;
  return m.total === null ? f(m.done) : m.unit === 'Ko' ? `${f(m.done)} sur ${f(m.total)}` : `${m.done} / ${m.total}`;
}
export const laneStep = (l: LaneView) => (l.state === 'running' && l.position && l.position.total > 1 ? `${l.step} · paquet ${l.position.index} sur ${l.position.total}` : l.step);
/** Au-delà, le silence d'un outil inquiète : l'app dit s'il travaille encore. */
export const QUIET_MS = 20_000;
export const STUCK_MS = 60_000;
export function quietText(p: Pick<ProgressView, 'heardAt' | 'activeAt'>, now: number): { text: string; stuck: boolean } | null {
  const quiet = now - p.heardAt;
  if (quiet < QUIET_MS || p.activeAt === null) return null;
  const idle = now - p.activeAt;
  if (idle >= STUCK_MS) return { text: `aucune activité depuis ${formatElapsed(idle)}`, stuck: true };
  return { text: `toujours au travail, sans message depuis ${formatElapsed(quiet)}`, stuck: false };
}
/** Même numéro de version : Flatpak a reconstruit l'application sans la renommer. */
export const versionText = (from: string | null, to: string | null) => (to === null || from === to ? `${from ?? to ?? ''} nouvelle révision`.trim() : `${from ?? '?'} → ${to}`);
export const formatEta = (sec: number | null) => (sec === null ? null : sec < 60 ? 'moins d’1 min' : `≈ ${Math.round(sec / 60)} min`);

export function summaryTitle(s: RunSummary): string {
  const ok = s.results.reduce((n, r) => n + r.ok.length, 0);
  const bad = s.results.reduce((n, r) => n + r.failed.length, 0);
  if (s.kernels) {
    const { added, dropped } = s.kernels;
    const did = [...(added.length ? [`${added.join(', ')} installé${added.length > 1 ? 's' : ''}`] : []), ...(dropped.length ? [`${dropped.join(', ')} retiré${dropped.length > 1 ? 's' : ''}`] : [])].join(', ');
    if (s.outcome === 'done') return did;
    return did ? `${did}, mais tout n’a pas été fait` : s.outcome === 'cancelled' ? 'Changement de noyau annulé' : 'Le changement de noyau n’a pas abouti';
  }
  const done = `${ok} élément${ok > 1 ? 's' : ''} mis à jour`;
  if (s.outcome === 'cancelled') return ok ? `Mise à jour annulée, ${done}` : 'Mise à jour annulée';
  if (s.outcome === 'done') return done;
  return bad ? `${done}, ${bad} en échec` : ok ? `${done}, mais tout n’a pas été fait` : 'La mise à jour n’a pas abouti';
}

const DATE = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export const formatWhen = (at: number) => DATE.format(new Date(at));
export const formatDays = (d: number) => (d < 1 ? 'aujourd’hui' : d < 2 ? 'hier' : `il y a ${Math.floor(d)} jours`);
/** « 2026-12 » → « déc. » ou « décembre 2026 ». */
export function monthLabel(key: string, long = false): string {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return new Date(y, m - 1, 1).toLocaleDateString('fr-FR', long ? { month: 'long', year: 'numeric' } : { month: 'short' });
}
export function entryTitle(e: HistoryEntry): string {
  // un passage de l'onglet « Noyaux » ne met rien à jour : il installe ou retire
  if (e.kind === 'app' && e.outcome === 'done' && !e.updated.length && [...e.installed, ...e.removed].some((c) => /^linux/.test(c.name))) return 'Changement de noyau depuis cette page';
  if (e.kind === 'app') return e.outcome === 'cancelled' ? 'Mise à jour annulée' : e.outcome === 'failed' ? 'Mise à jour en échec' : 'Mise à jour depuis cette page';
  if (e.kind === 'full') return 'Mise à jour complète';
  return e.updated.length ? 'Mise à jour de paquets' : e.installed.length ? 'Installation' : 'Retrait';
}
export function entryCounts(e: HistoryEntry): string {
  const n = (x: number, one: string, many = `${one}s`) => (x ? [`${x} ${x > 1 ? many : one}`] : []);
  return [...n(e.updated.length, 'mis à jour', 'mis à jour'), ...n(e.installed.length, 'installé'), ...n(e.removed.length, 'retiré'), ...n(e.failed.length, 'en échec', 'en échec')].join(', ');
}
/** Ligne « instantané » de l'accueil. */
export function snapshotText(c: PackagesCheck): { text: string; choice: boolean } {
  if (!c.snapshot) return { text: 'Pas d’instantané possible : ni Snapper ni Timeshift n’est prêt sur ce système.', choice: false };
  const tool = c.snapshot.tool === 'snapper' ? 'Snapper' : 'Timeshift';
  return c.snapshot.auto ? { text: `Instantané ${tool} automatique avant l’installation`, choice: false } : { text: `Prendre un instantané ${tool} avant d’installer`, choice: true };
}
