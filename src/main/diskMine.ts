// Page Disque : contenu d'un dossier du plus gros au plus petit, liste des projets, et retrait d'un élément. Comme pour le
// ménage, le renderer ne renvoie que des chemins que le main vient de lister (même inode), tout est revérifié juste avant
// d'agir, et la corbeille est le choix par défaut. Définitif : seulement si rien ne dit que c'est la seule copie.
import { lstatSync, realpathSync, type Dirent, type Stats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { DiskCleanEvent } from '../core/history/events';
import { usedByText } from '../core/disk/families';
import type { DuFn } from '../core/disk/measure';
import { SOURCE_SKIP_DIRS } from '../core/disk/projects';
import {
  guardOf, onlyCopy, PROJECT_MARKERS, removeQuestion, type GitState, type ProjectItem, type ProjectsView, type ProtectRoots, type RemoveQuestion, type RemoveResult, type SizeItem, type SizeList,
} from '../core/disk/protect';
import { findNode, type SunNode } from '../core/disk/sunTree';
import { parseStatusZ, statusRefusal } from '../core/disk/worktrees';
import { fmtKB, withNoAsar, type Holder } from './diskClean';
import { newestMtime } from './diskProjects';
import { riskyGitConfig, type GitRun } from './gitRun';
import { mountPointsOf, removeTreeSafe } from './safeFs';
import { moveToTrash } from './trash';

const under = (p: string, dir: string) => p.startsWith(`${dir}/`);
const BATCH = 400;
/** Part du dossier sous laquelle un élément est regroupé avec les petits. */
const SMALL_SHARE = 0.005;
const MAX_ROWS = 300;

const lstatOr = (p: string): Stats | null => withNoAsar(() => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
});

type Entry = { path: string; name: string; dir: boolean; st: Stats };
/** Fichiers et dossiers directs, sans lien ni montage ; la boucle d'événements reste libre entre deux lots. */
async function entriesOf(dir: string): Promise<Entry[]> {
  const top = lstatOr(dir);
  if (!top?.isDirectory()) throw new Error('ce dossier n’existe plus');
  const names = await readdir(dir);
  const out: Entry[] = [];
  for (let i = 0; i < names.length; i += BATCH) {
    for (const name of names.slice(i, i + BATCH)) {
      const path = join(dir, name);
      const st = lstatOr(path);
      if (st && st.dev === top.dev && (st.isDirectory() || st.isFile())) out.push({ path, name, dir: st.isDirectory(), st });
    }
    await new Promise((r) => setImmediate(r));
  }
  return out;
}

async function measure(du: DuFn, paths: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < paths.length; i += BATCH) for (const [p, kb] of await du(paths.slice(i, i + BATCH))) out.set(p, kb);
  return out;
}

/**
 * Contenu de `dir` par taille. Les gros dossiers viennent du dernier parcours ; les petits sont regroupés, puis mesurés à la
 * demande (`all`). Dossier que le parcours n'a pas détaillé : tout est mesuré.
 */
export async function listBySize(dir: string, o: { all: boolean; tree: SunNode | null; du: DuFn; guard: (p: string) => SizeItem['guard'] }): Promise<{ list: SizeList; entries: Entry[] }> {
  const entries = await entriesOf(dir);
  const node = o.tree && findNode(o.tree, dir);
  const known = new Map((node?.children ?? []).filter((c) => !c.other).map((c) => [c.path, c.sizeKB]));
  const fold = !o.all && known.size > 0;
  const measured = fold ? new Map<string, number>() : await measure(o.du, entries.filter((e) => e.dir && !known.has(e.path)).map((e) => e.path));
  const sized = entries.map((e) => ({ e, kb: e.dir ? known.get(e.path) ?? measured.get(e.path) ?? null : e.st.blocks / 2 }));
  const min = fold ? node!.sizeKB * SMALL_SHARE : 0;
  const big = sized.filter((x): x is { e: Entry; kb: number } => x.kb !== null && x.kb >= min).sort((a, b) => b.kb - a.kb || a.e.name.localeCompare(b.e.name));
  const shown = big.slice(0, MAX_ROWS);
  const count = entries.length - shown.length;
  const sum = (l: readonly { kb: number }[]) => l.reduce((s, x) => s + x.kb, 0);
  const restKB = fold ? Math.max(0, node!.sizeKB - sum(shown)) : sum(big.slice(MAX_ROWS));
  return {
    entries,
    list: {
      path: dir, items: shown.map(({ e, kb }) => ({ path: e.path, name: e.name, dir: e.dir, sizeKB: kb, guard: o.guard(e.path) })),
      rest: count > 0 ? { count, sizeKB: restKB, more: fold } : null,
    },
  };
}

/** État git d'un dépôt, ou d'une partie (`only`). Illisible : compté comme non enregistré. */
export async function gitState(git: GitRun | null, dir: string, only?: string): Promise<GitState> {
  const lost = (why: string): GitState => ({ git: true, lost: why, unpushed: null });
  if (!git) return lost('état git impossible à lire');
  try {
    if (await riskyGitConfig(git, dir)) return lost('état git à vérifier à la main');
    const st = await git(['status', '--porcelain=v1', '-z', '--ignored', ...(only ? ['--', only] : [])], { cwd: dir, timeoutMs: 20_000 });
    if (st.code !== 0) return lost('état git impossible à lire');
    const remotes = await git(['remote'], { cwd: dir });
    const ahead = remotes.stdout.trim() ? await git(['rev-list', '--count', '--branches', 'HEAD', '--not', '--remotes'], { cwd: dir }) : null;
    const changes = parseStatusZ(st.stdout);
    return { git: true, lost: changes.some((c) => c.code !== '!!') ? 'changements pas enregistrés dans git' : statusRefusal(changes), unpushed: ahead ? (ahead.code === 0 ? Number(ahead.stdout.trim()) : 1) : null };
  } catch {
    return lost('état git impossible à lire');
  }
}

/** État d'un dossier de projet : son dépôt, sinon ceux de ses sous-dossiers directs. */
async function projectState(git: GitRun | null, dir: string): Promise<GitState> {
  if (lstatOr(join(dir, '.git'))) return gitState(git, dir);
  const names = await readdir(dir).catch(() => []);
  return { git: false, inside: names.filter((n) => lstatOr(join(dir, n, '.git'))) };
}

/** Logiciels installés et non projets : jamais fouillés à la recherche de projets. */
const NOT_PROJECTS = new Set([...SOURCE_SKIP_DIRS, 'lib', 'lib64', 'share', 'include', 'pkgs', 'site-packages']);
const MAX_INSPECT = 3000;
const INSPECT_DEPTH = 3;

/** Projets touchés par le retrait de `path` : lui-même, ceux qu'il contient, ou à défaut celui qui le contient. */
export async function projectsAt(path: string, o: { home: string; projectRoots: readonly string[]; git: GitRun | null }): Promise<{ risks: { label: string; why: string }[]; unchecked: boolean }> {
  const found: string[] = [];
  let seen = 0;
  let unchecked = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (++seen > MAX_INSPECT) {
      unchecked = true;
      return;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      unchecked = true; // illisible : on ne peut pas dire ce qu'il contient
      return;
    }
    if (o.projectRoots.includes(dirname(dir)) || entries.some((e) => PROJECT_MARKERS.has(e.name))) {
      found.push(dir);
      return;
    }
    if (depth >= INSPECT_DEPTH) return;
    for (const e of entries) if (e.isDirectory() && !NOT_PROJECTS.has(e.name)) await walk(join(dir, e.name), depth + 1);
  };
  const rebuildable = path.slice(o.home.length).split('/').some((s) => SOURCE_SKIP_DIRS.has(s));
  if (rebuildable) return { risks: [], unchecked };
  if (lstatOr(path)?.isDirectory()) await walk(path, 0);
  const label = (p: string) => (under(p, o.home) ? `~/${p.slice(o.home.length + 1)}` : p);
  const risks: { label: string; why: string }[] = [];
  for (const dir of found) {
    const why = onlyCopy(await projectState(o.git, dir));
    if (why) risks.push({ label: label(dir), why });
  }
  if (!found.length) {
    for (let dir = dirname(path); under(dir, o.home); dir = dirname(dir)) {
      const git = !!lstatOr(join(dir, '.git'));
      if (!git && !o.projectRoots.includes(dirname(dir)) && ![...PROJECT_MARKERS].some((m) => lstatOr(join(dir, m)))) continue;
      const why = onlyCopy(git ? await gitState(o.git, dir, path) : { git: false });
      if (why) risks.push({ label: `partie de ${label(dir)}`, why });
      break;
    }
  }
  return { risks, unchecked };
}

const PARALLEL = 4;
/** Dossiers directs des racines de projets : taille, dernier fichier source modifié, et s'il en existe une autre copie. */
export async function listProjects(roots: readonly string[], o: { tree: SunNode | null; du: DuFn; git: GitRun | null; guard: (p: string) => SizeItem['guard'] }): Promise<{ items: ProjectItem[]; entries: Entry[] }> {
  const entries = (await Promise.all(roots.map((r) => entriesOf(r).catch(() => [])))).flat().filter((e) => e.dir && !e.name.startsWith('.'));
  const known = (p: string) => (o.tree && findNode(o.tree, p)?.sizeKB) || null;
  const measured = await measure(o.du, entries.filter((e) => known(e.path) === null).map((e) => e.path));
  const items: ProjectItem[] = [];
  const queue = [...entries];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let e = queue.shift(); e; e = queue.shift()) {
      const at = await newestMtime(e.path, { since: Infinity, maxEntries: 100_000 });
      items.push({
        path: e.path, name: e.name, sizeKB: known(e.path) ?? measured.get(e.path) ?? null, changedAt: typeof at === 'number' ? at : null,
        risk: onlyCopy(await projectState(o.git, e.path)), guard: o.guard(e.path),
      });
    }
  }));
  return { items: items.sort((a, b) => (b.sizeKB ?? 0) - (a.sizeKB ?? 0)), entries };
}

export interface MineDeps {
  roots(): ProtectRoots;
  projectRoots(): readonly string[];
  tree(): SunNode | null;
  du: DuFn;
  git: GitRun | null;
  dirUser(dir: string): Holder | null;
  mountinfo(): string;
  confirm(q: RemoveQuestion): Promise<'cancel' | 'trash' | 'delete'>;
  /** Après un retrait : arbre, listes et historique. */
  removed(e: { path: string; sizeKB: number; to: 'trash' | 'gone' }): void;
  now(): number;
}

/** Âge au-delà duquel un nouveau parcours fait refaire la liste des projets, pas seulement leurs tailles. */
const PROJECTS_MS = 10 * 60_000;

export function createMine(d: MineDeps) {
  /** Éléments montrés au renderer : seuls ceux-là peuvent être retirés. */
  const shown = new Map<string, { ino: number; dev: number; sizeKB: number }>();
  let projects: ProjectsView | null = null;
  /** Avance quand la liste des projets est oubliée : une analyse commencée avant n'est pas gardée. */
  let gen = 0;
  /** Dossiers de projets de la dernière demande : changés (Réglages, projet vu pour la première fois), la liste est refaite. */
  let rootsKey = '';
  let pending: { gen: number; promise: Promise<ProjectsView> } | null = null;
  let busy = false;
  const guard = (p: string) => guardOf(p, d.roots());
  const remember = (entries: readonly Entry[], sizes: ReadonlyMap<string, number | null>) => {
    for (const e of entries) if (sizes.has(e.path)) shown.set(e.path, { ino: e.st.ino, dev: e.st.dev, sizeKB: sizes.get(e.path) ?? 0 });
  };
  /** Liste avec les tailles de l'arbre actuel, du plus gros au plus petit. */
  const sized = (v: ProjectsView): ProjectsView => {
    const tree = d.tree();
    const items = v.items.map((p) => ({ ...p, sizeKB: (tree && findNode(tree, p.path)?.sizeKB) || p.sizeKB }));
    for (const p of items) {
      const s = shown.get(p.path);
      if (s) shown.set(p.path, { ...s, sizeKB: p.sizeKB ?? 0 });
    }
    return { ...v, items: items.sort((a, b) => (b.sizeKB ?? 0) - (a.sizeKB ?? 0)) };
  };
  async function analyse(g: number): Promise<ProjectsView> {
    const roots = [...d.projectRoots()];
    const { items, entries } = await listProjects(roots, { tree: d.tree(), du: d.du, git: d.git, guard });
    remember(entries, new Map(items.map((i) => [i.path, i.sizeKB])));
    const view = sized({ at: d.now(), roots, items });
    if (g === gen) projects = view;
    return view;
  }
  const inHome = (v: unknown): v is string => {
    const { home } = d.roots();
    return typeof v === 'string' && (v === home || under(v, home)) && !v.includes('\0') && !v.split('/').some((s) => s === '..' || s === '.');
  };

  /** Raison de ne pas toucher `path` maintenant ; null : c'est bien l'élément montré, et personne ne s'en sert. */
  function refusal(path: string, item: { ino: number; dev: number }): string | null {
    const st = lstatOr(path);
    if (!st) return 'il n’existe plus';
    if (st.ino !== item.ino || st.dev !== item.dev) return 'il a changé depuis l’affichage : actualise la page';
    const g = guard(path);
    if (g && 'refuse' in g) return g.refuse;
    try {
      const { home } = d.roots();
      // le dossier personnel peut être un lien (choix de l'utilisateur) ; plus bas, jamais
      const real = `${realpathSync(home)}${path.slice(home.length)}`;
      if (realpathSync(dirname(path)) !== dirname(real)) return 'lien symbolique dans le chemin';
      if (mountPointsOf(d.mountinfo()).some((m) => m === real || under(m, real))) return 'un disque est monté dedans';
    } catch {
      return 'vérification impossible';
    }
    const user = d.dirUser(path);
    return user ? usedByText(user) : null;
  }

  async function removeNow(path: string, item: { ino: number; dev: number; sizeKB: number }): Promise<RemoveResult> {
    const { home, dataHome } = d.roots();
    const before = refusal(path, item);
    if (before) return { status: 'refused', reason: before };
    const { risks, unchecked } = await projectsAt(path, { home, projectRoots: d.projectRoots(), git: d.git });
    const name = basename(path);
    const q = removeQuestion({ name, shown: `~/${path.slice(home.length + 1)}`, size: fmtKB(item.sizeKB), guard: guard(path), risks, unchecked });
    const choice = await d.confirm(q);
    if (choice === 'cancel') return { status: 'cancelled' };
    const after = refusal(path, item);
    if (after) return { status: 'refused', reason: after };
    if (choice === 'delete' && !q.permanent) return { status: 'refused', reason: 'corbeille seulement' };
    try {
      if (choice === 'trash') moveToTrash({ home, dataHome, path, now: new Date(d.now()) });
      else withNoAsar(() => removeTreeSafe([home], path, { mountinfo: d.mountinfo(), ownerUid: process.getuid!() }));
    } catch (e) {
      const why = (e as Error).name === 'LockedTreeError' ? 'il contient des fichiers créés par root : mets-le à la corbeille, elle peut être vidée avec ton mot de passe' : (e as Error).message;
      return { status: 'refused', reason: why };
    }
    shown.delete(path);
    // retrait à l'intérieur d'un projet : sa taille et son état changent, la liste est refaite
    gen++;
    projects = projects && !projects.items.some((p) => under(path, p.path)) ? { ...projects, items: projects.items.filter((p) => p.path !== path) } : null;
    d.removed({ path, sizeKB: item.sizeKB, to: choice === 'trash' ? 'trash' : 'gone' });
    return { status: choice === 'trash' ? 'trashed' : 'deleted', name, sizeKB: item.sizeKB };
  }

  return {
    async list(path: unknown, all: unknown): Promise<SizeList> {
      if (!inHome(path)) throw new Error('dossier refusé');
      const { list, entries } = await listBySize(path, { all: all === true, tree: d.tree(), du: d.du, guard });
      remember(entries, new Map(list.items.map((i) => [i.path, i.sizeKB])));
      return list;
    },
    async projects(): Promise<ProjectsView> {
      const key = d.projectRoots().join('\0');
      if (key !== rootsKey) {
        rootsKey = key;
        gen++;
        projects = null;
      }
      if (projects) return projects;
      if (pending?.gen === gen) return pending.promise;
      const mine = { gen, promise: analyse(gen) };
      pending = mine;
      try {
        return await mine.promise;
      } finally {
        if (pending === mine) pending = null;
      }
    },
    /** L'arbre a changé : tailles reprises de lui ; liste trop vieille : refaite à la prochaine demande. */
    resized() {
      if (!projects) return;
      const age = d.now() - projects.at;
      projects = age >= 0 && age < PROJECTS_MS ? sized(projects) : null;
    },
    /** Actualisation ou ménage : la liste des projets sera refaite. */
    forget() {
      gen++;
      projects = null;
    },
    async remove(path: unknown): Promise<RemoveResult> {
      const item = typeof path === 'string' ? shown.get(path) : undefined;
      if (!item) return { status: 'refused', reason: 'plus dans la liste : actualise la page' };
      if (busy) return { status: 'refused', reason: 'un autre retrait est en cours' };
      busy = true;
      try {
        return await removeNow(path as string, item);
      } finally {
        busy = false;
      }
    },
  };
}

/** Événement d'historique d'un retrait : rien n'est libéré tant que c'est dans la corbeille. */
export const mineEvent = (e: { path: string; sizeKB: number; to: 'trash' | 'gone' }, ts: number): DiskCleanEvent =>
  ({ ts, type: 'disk_clean', groupKey: null, detail: { freedKB: e.to === 'gone' ? e.sizeKB : 0, done: [`${e.to === 'gone' ? 'deleted' : 'trashed'}:${e.path}`], refused: [] } });
