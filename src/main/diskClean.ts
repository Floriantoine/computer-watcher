// Ménage du disque (page Disque, lot 1) : tout se décide ici, dans le main. Le renderer n'envoie que des ids de familles ;
// les chemins sont recalculés depuis HOME / XDG. Avant la confirmation native, puis de nouveau juste avant de supprimer :
// existence, type, jamais de lien, même disque que le dossier personnel, aucun point de montage dessous, personne ne
// l'utilise (cwd, fd ou mmap d'un processus de l'utilisateur ; outil de la famille en cours). Suppression par descripteurs
// (safeFs : O_NOFOLLOW, jamais de lien suivi ni de montage traversé). Familles root : script figé via pkexec (diskRoot.ts).
import { execFile } from 'node:child_process';
import { closeSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { appProfileDirs, cacheSignature, familyDef, familyPaths, familyRootRefusal, isFamilyRequest, profileOverlapRefusal, toolName, JOURNAL_DIR, PKG_CACHE_DIRS, PKG_KEEP_TEXT, usedByText, type FamilyId, type FamilyRoots, type PkgKeep } from '../core/disk/families';
import { browserDropPaths } from '../core/disk/measure';
import type { DiskCleanEvent } from '../core/history/events';
import { parseMountinfo } from '../core/mountinfo';
import { rootUnavailable, type RootAction, type RootRequest, type RootResults } from './diskRoot';
import { listDirSafe, LockedTreeError, mountPointsOf, openDirSafe, removeTreeSafe } from './safeFs';

export type { RootAction };
export interface Holder { pid: number; name: string }

/**
 * `freedKB` : place libérée mesurée (statfs avant / après) ; `estimatedKB` : somme des estimations des familles traitées
 * (certains systèmes de fichiers, btrfs notamment, ne montrent la place libérée qu'après quelques secondes).
 */
export interface CleanResult { freedKB: number; estimatedKB?: number; done: FamilyId[]; refused: { id: FamilyId; reason: string }[]; cancelled: boolean }

export interface CleanDeps {
  roots: FamilyRoots;
  /** Confirmation native unique (récapitulatif) ; vrai pour supprimer. */
  confirm(summary: { message: string; detail: string }): Promise<boolean>;
  /** Processus de l'utilisateur (hors l'app) qui a son cwd, un fd ou un mmap sous ce dossier (realDirUser). */
  dirUser(dir: string): Holder | null;
  /** Processus de l'utilisateur dont le nom (comm) est dans la liste. */
  procByName(names: readonly string[]): Holder | null;
  statfs(p: string): { availKB: number };
  /** Fait valider les suppressions par le système de fichiers, pour que `statfs` dise vrai tout de suite (flushFs). */
  flush?(p: string): Promise<void>;
  /** Tout ce qui a besoin de l'administrateur, en un seul appel (un seul mot de passe). */
  runRoot(req: RootRequest): Promise<RootResults>;
  /** La corbeille contient des fichiers que l'utilisateur ne peut pas supprimer (annoncé dans la confirmation). */
  trashLocked?(dir: string): Promise<boolean>;
  /** Contenu de /proc/self/mountinfo. */
  mountinfo(): string;
  /** Versions gardées dans le cache de pacman (défaut : deux). */
  pkgKeep?: PkgKeep;
  /** Place libérée estimée par famille (dernière mesure), pour la confirmation. */
  sizes?: Partial<Record<FamilyId, number | null>>;
  /** Famille root présente sur ce système (défaut : son dossier existe). */
  rootPresent?(id: RootAction): boolean;
  /** Taille de chaque chemin à supprimer, pour la confirmation (absent : « taille inconnue »). */
  pathSizes?(paths: string[]): Promise<Map<string, number>>;
  /** Plafond de cette mesure (défaut 30 s) ; au-delà : « taille inconnue (mesure trop longue) ». */
  sizeTimeoutMs?: number;
  /** Étape en cours, pour l'interface : mesure des tailles, confirmation, suppression. */
  onPhase?(phase: 'measuring' | 'confirming' | 'cleaning'): void;
  /** Famille root indisponible (outil manquant) : raison, ou null (défaut : rootUnavailable de diskRoot.ts). */
  rootUnavailable?(id: RootAction): string | null;
}

/**
 * Revue m-1 : archives .asar désactivées seulement pendant une suppression synchrone (jamais pendant une confirmation ni
 * pendant pkexec) ; un fichier .asar est alors un fichier comme un autre.
 */
export function withNoAsar<T>(fn: () => T): T {
  const proc = process as unknown as { noAsar?: boolean };
  const prev = proc.noAsar;
  try {
    proc.noAsar = true;
    return fn();
  } finally {
    proc.noAsar = prev;
  }
}

/** Plafond de la mesure des tailles avant la confirmation (revue n-3). */
const SIZE_TIMEOUT_MS = 30_000;

export const fmtKB = (kb: number) =>
  kb >= 1024 * 1024 ? `${(kb / (1024 * 1024)).toFixed(1).replace('.', ',')} Go` : kb >= 1024 ? `${Math.round(kb / 1024)} Mo` : `${Math.round(kb)} Ko`;

const isUnder = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const defaultRootPresent = (id: RootAction) =>
  id === 'pkg-cache' ? PKG_CACHE_DIRS.some((d) => existsSync(d)) : existsSync(JOURNAL_DIR) || existsSync('/run/log/journal');

/** Racine safeFs d'un chemin de famille : la racine XDG la plus longue qui le contient. */
function rootOf(r: FamilyRoots, p: string): string {
  return [r.cacheHome, r.dataHome, r.configHome, r.home].filter((x) => p.startsWith(`${x.replace(/\/+$/, '')}/`)).sort((a, b) => b.length - a.length)[0] ?? r.home;
}

/**
 * Raison de refus d'un chemin de famille (null : supprimable). Absent : null (rien à faire pour ce chemin).
 * Échec fermé : toute erreur de vérification refuse.
 */
function checkPath(p: string, homeDev: number, d: CleanDeps): string | null {
  // affichage : chemin abrégé sous le dossier personnel (« ~/.cache/uv »)
  const home = d.roots.home.replace(/\/+$/, '');
  const shown = p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p;
  let st;
  try {
    st = lstatSync(p);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : `vérification impossible (${(e as Error).message})`;
  }
  if (st.isSymbolicLink()) return `${shown} : lien symbolique, refusé (jamais suivi)`;
  if (!st.isDirectory()) return `${shown} : pas un dossier`;
  if (st.dev !== homeDev) return `${shown} : sur un autre disque que le dossier personnel`;
  let real: string;
  try {
    real = realpathSync(p);
    // aucun lien entre la racine (HOME ou XDG, qui peut en être un : choix de l'utilisateur) et le dossier
    const root = rootOf(d.roots, p);
    if (real !== join(realpathSync(root), p.slice(root.replace(/\/+$/, '').length + 1))) return `${shown} : lien symbolique dans le chemin, refusé`;
  } catch (e) {
    return `vérification impossible (${(e as Error).message})`;
  }
  let mounts: string[];
  try {
    mounts = mountPointsOf(d.mountinfo());
  } catch {
    return 'points de montage illisibles';
  }
  const m = mounts.find((x) => isUnder(x, real));
  if (m) return `point de montage sous ${shown}`;
  const user = d.dirUser(p);
  return user ? usedByText(user) : null;
}

/** Noms d'un dossier réel (jamais à travers un lien) ; null : absent, lien ou illisible. */
export function lsReal(p: string): string[] | null {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink() ? readdirSync(p) : null;
  } catch {
    return null;
  }
}

/** Chemin réel (liens résolus) ; inchangé s'il n'existe pas. */
export function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Ce qui sera supprimé, chemin par chemin (affiché dans la confirmation). Corbeille : le contenu de ses dossiers. */
function targetsOf(id: FamilyId, r: FamilyRoots): { path: string; contents?: true }[] {
  if (id === 'test-browsers') return browserDropPaths(r).map((path) => ({ path }));
  if (id === 'trash') return familyPaths(id, r).filter(exists).map((path) => ({ path, contents: true as const }));
  return familyPaths(id, r).filter(exists).map((path) => ({ path }));
}

/** Revérification complète d'une famille : null si supprimable, 'absent' si aucun de ses chemins n'existe, sinon la raison. */
function checkFamily(id: FamilyId, homeDev: number, d: CleanDeps): string | null | 'absent' {
  const def = familyDef(id);
  if (def.root) {
    if (!(d.rootPresent ?? defaultRootPresent)(id as RootAction)) return 'absent';
    const missing = (d.rootUnavailable ?? ((x: RootAction) => rootUnavailable(x, existsSync)))(id as RootAction);
    if (missing) return missing;
  } else {
    const xdg = familyRootRefusal(id, d.roots, { real: realOr, ls: lsReal });
    if (xdg) return xdg;
    // revue I-3 (b) : jamais un chemin égal à un profil d'appli, qui en contient un ou qui est dedans (chemins réels)
    const profile = profileOverlapRefusal(id, d.roots, realOr);
    if (profile) return profile;
    const paths = familyPaths(id, d.roots);
    // un cache vide n'a plus la signature de son outil : rien à y faire, pas une anomalie
    if (!paths.some((p) => exists(p) && (id === 'trash' || lsReal(p)?.length !== 0))) return 'absent';
    for (const p of paths) {
      const why = checkPath(p, homeDev, d);
      if (why) return why;
      // signature de l'outil (lecture des noms seulement ; checkPath a écarté liens et autres disques)
      if (exists(p) && lsReal(p)?.length !== 0 && !cacheSignature(id, p, lsReal)) return `ne ressemble pas à un cache de ${toolName[id]}`;
    }
    // caches d'applis : l'appli tourne si un processus utilise son profil (cwd, fichier ouvert, bibliothèque projetée)
    for (const dir of appProfileDirs(id, d.roots)) {
      if (!exists(dir)) continue;
      const h = d.dirUser(dir);
      if (h) return `${toolName[id]} est ouvert : ${usedByText(h)}`;
    }
  }
  const busy = def.processNames.length ? d.procByName(def.processNames) : null;
  return busy ? usedByText(busy) : null;
}

/** Raison lisible d'un échec de suppression : jamais le chemin interne `/proc/self/fd/…`. */
export function removalReason(e: unknown): string {
  const c = (e as NodeJS.ErrnoException)?.code;
  return c === 'EACCES' || c === 'EPERM' ? 'contient des fichiers créés par un autre utilisateur (souvent root)' : (e as Error).message;
}

/** Dossier d'un autre utilisateur, non modifiable, quelque part dans `dir` : la première trouvaille suffit. Échec : faux. */
export const defaultTrashLocked = (dir: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFile('/usr/bin/find', [dir, '-xdev', '-type', 'd', '!', '-user', String(process.getuid!()), '!', '-writable', '-print', '-quit'],
      { timeout: 20_000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }, (_err, out) => resolve(String(out).trim() !== ''));
  });

const trashDirs = (r: FamilyRoots) => familyPaths('trash', r) as [files: string, info: string];
const listed = (names: readonly string[]) => names.slice(0, 3).join(', ') + (names.length > 3 ? ` et ${names.length - 3} autre${names.length > 4 ? 's' : ''}` : '');

/**
 * Vide la corbeille élément par élément (les dossiers `files` et `info` restent) : un élément qui résiste n'arrête pas les
 * autres et garde sa fiche `.trashinfo`, donc reste restaurable. `locked` : fichiers d'un autre utilisateur, laissés intacts.
 */
function emptyTrash(d: CleanDeps): { locked: string[]; failed: { name: string; why: string }[] } {
  const mountinfo = d.mountinfo();
  const [files, info] = trashDirs(d.roots);
  const root = rootOf(d.roots, files);
  const locked: string[] = [];
  const failed: { name: string; why: string }[] = [];
  for (const name of listDirSafe([root], files)) {
    try {
      removeTreeSafe([root], join(files, name), { mountinfo, allowTopLink: true, ownerUid: process.getuid!() });
    } catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (e instanceof LockedTreeError || c === 'EACCES' || c === 'EPERM') locked.push(name);
      else failed.push({ name, why: (e as Error).message });
    }
  }
  const kept = new Set([...locked, ...failed.map((f) => f.name)].map((n) => `${n}.trashinfo`));
  for (const name of listDirSafe([root], info)) if (!kept.has(name)) removeTreeSafe([root], join(info, name), { mountinfo, allowTopLink: true });
  return { locked, failed };
}

/** Après le passage administrateur : fiches des éléments partis retirées ; renvoie ceux qui restent. */
function forgetTrashed(names: readonly string[], d: CleanDeps): string[] {
  const [files, info] = trashDirs(d.roots);
  const root = rootOf(d.roots, files);
  const left = new Set(listDirSafe([root], files));
  for (const n of names) if (!left.has(n)) removeTreeSafe([root], join(info, `${n}.trashinfo`), { mountinfo: d.mountinfo(), allowTopLink: true });
  return names.filter((n) => left.has(n));
}

/** Supprime une famille hors root et hors corbeille (déjà revérifiée) ; lève en cas d'échec (une partie a pu être supprimée). */
function removeFamily(id: FamilyId, d: CleanDeps): void {
  const mountinfo = d.mountinfo();
  const r = d.roots;
  if (id === 'test-browsers') {
    // anciennes versions seulement, une par une
    for (const p of browserDropPaths(r)) removeTreeSafe([rootOf(r, p)], p, { mountinfo });
    return;
  }
  for (const p of familyPaths(id, r)) removeTreeSafe([rootOf(r, p)], p, { mountinfo });
}

/**
 * Un point de mesure par disque réel. Les sous-volumes btrfs ont chacun leur `dev` mais partagent la même place libre : les
 * compter séparément multiplierait la place libérée. Montage inconnu de mountinfo : par `dev`.
 */
export function onePerDisk(paths: readonly string[], mountinfo: () => string): string[] {
  let mounts: ReturnType<typeof parseMountinfo> = [];
  try {
    mounts = parseMountinfo(mountinfo());
  } catch {
    // illisible : par `dev`
  }
  const seen = new Map<string, string>();
  for (const p of paths) {
    let key: string;
    try {
      key = `dev:${lstatSync(p).dev}`;
    } catch {
      continue; // absent
    }
    const real = realOr(p);
    const host = mounts.filter((m) => isUnder(real, m.mount)).sort((a, b) => b.mount.length - a.mount.length)[0];
    if (host) key = host.source.startsWith('/dev/') ? host.source : host.majmin;
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()];
}

/** Dossiers dont le libre peut changer : le dossier personnel et ceux des familles root. */
export const statfsPoints = (ids: readonly FamilyId[], r: FamilyRoots): string[] => [r.home, ...ids.filter((id) => familyDef(id).root).flatMap((id) => familyPaths(id, r))];

export interface PreparedFamilies {
  ok: FamilyId[];
  refused: CleanResult['refused'];
  homeDev: number;
  targets: Map<FamilyId, { path: string; contents?: true }[]>;
  pathKB: Map<string, number>;
  timedOut: boolean;
  /** Une partie de la corbeille demande l'administrateur. */
  trashLocked: boolean;
}

/** Vérifications avant la confirmation et taille de chaque chemin (plafonnée) ; lève si la requête est invalide. */
export async function prepareFamilies(ids: readonly FamilyId[], d: CleanDeps): Promise<PreparedFamilies> {
  if (!isFamilyRequest(ids)) throw new Error('requête refusée : familles inconnues ou en double');
  const homeDev = lstatSync(d.roots.home).dev;
  const refused: CleanResult['refused'] = [];
  const ok: FamilyId[] = [];
  for (const id of ids) {
    const why = checkFamily(id, homeDev, d);
    if (why === 'absent') refused.push({ id, reason: 'introuvable' });
    else if (why) refused.push({ id, reason: why });
    else ok.push(id);
  }
  const targets = new Map(ok.filter((id) => !familyDef(id).root).map((id) => [id, targetsOf(id, d.roots)] as const));
  let pathKB = new Map<string, number>();
  let timedOut = false;
  if (ok.length && d.pathSizes) d.onPhase?.('measuring');
  const locking = ok.includes('trash') && d.trashLocked ? d.trashLocked(trashDirs(d.roots)[0]).catch(() => false) : Promise.resolve(false);
  if (ok.length && d.pathSizes) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((res) => (timer = setTimeout(() => res('late'), d.sizeTimeoutMs ?? SIZE_TIMEOUT_MS)));
    try {
      const r = await Promise.race([d.pathSizes([...targets.values()].flat().map((t) => t.path)), late]);
      if (r === 'late') timedOut = true;
      else pathKB = r;
    } catch {
      // tailles inconnues
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok, refused, homeDev, targets, pathKB, timedOut, trashLocked: await locking };
}

/** Lignes de la confirmation pour les familles retenues : libellé, taille, chemins réels avec leur taille. */
export function familyLines(p: PreparedFamilies, sizes: CleanDeps['sizes'], keep: PkgKeep = 'two'): string[] {
  return p.ok.map((id) => {
    const def = familyDef(id);
    const s = sizes?.[id];
    const head = `• ${def.label} — ${typeof s === 'number' ? `≈ ${fmtKB(s)}` : 'taille inconnue'}${def.root ? ' (administrateur : mot de passe demandé)' : id === 'trash' && p.trashLocked ? ' (une partie créée par root : mot de passe demandé)' : ''}`;
    const paths = (p.targets.get(id) ?? []).map((t) => {
      const kb = p.pathKB.get(t.path);
      const unknown = p.timedOut ? 'taille inconnue (mesure trop longue)' : 'taille inconnue';
      return `    ${t.contents ? 'contenu de ' : ''}${realOr(t.path)} (${kb === undefined ? unknown : fmtKB(kb)})`;
    });
    return [head, ...(id === 'pkg-cache' && keep !== 'two' ? [`    ${PKG_KEEP_TEXT[keep].label}. ${PKG_KEEP_TEXT[keep].detail}`] : []), ...paths].join('\n');
  });
}

function confirmSummary(p: PreparedFamilies, { sizes, pkgKeep }: Pick<CleanDeps, 'sizes' | 'pkgKeep'>): { message: string; detail: string } {
  const known = p.ok.map((id) => sizes?.[id]).filter((v): v is number => typeof v === 'number');
  const total = known.reduce((s, v) => s + v, 0);
  const n = p.ok.length;
  const message = known.length ? `Libérer ≈ ${fmtKB(total)} ?` : `Libérer l’espace de ${n} famille${n > 1 ? 's' : ''} ?`;
  const lines = familyLines(p, sizes, pkgKeep);
  for (const r of p.refused) lines.push(`Refusé : ${familyDef(r.id).label} — ${r.reason}`);
  lines.push('', 'C’est définitif : la corbeille ne libérerait rien.');
  return { message, detail: lines.join('\n') };
}

/** Exécution après la confirmation : hors root d'abord, puis tout ce qui est root en un seul passage ; chaque famille revérifiée juste avant. */
export async function runFamilies(p: PreparedFamilies, d: CleanDeps): Promise<{ done: FamilyId[]; refused: CleanResult['refused'] }> {
  const done: FamilyId[] = [];
  const refused: CleanResult['refused'] = [];
  const actions: RootAction[] = [];
  let trash: ReturnType<typeof emptyTrash> | null = null;
  for (const id of [...p.ok.filter((x) => !familyDef(x).root), ...p.ok.filter((x) => familyDef(x).root)]) {
    const why = checkFamily(id, p.homeDev, d);
    if (why) {
      refused.push({ id, reason: why === 'absent' ? 'introuvable' : why });
      continue;
    }
    if (familyDef(id).root) {
      actions.push(id as RootAction);
      continue;
    }
    try {
      if (id === 'trash') {
        trash = withNoAsar(() => emptyTrash(d));
        if (!trash.locked.length && !trash.failed.length) done.push(id);
      } else {
        withNoAsar(() => removeFamily(id, d));
        done.push(id);
      }
    } catch (e) {
      refused.push({ id, reason: `${removalReason(e)} (arrêté ; une partie a pu être supprimée)` });
    }
  }
  const locked = trash?.locked ?? [];
  const results: RootResults = actions.length || locked.length ? await runRootOnce(actions, locked, d) : {};
  for (const id of actions) {
    const r = results[id];
    if (r?.ok) done.push(id);
    else refused.push({ id, reason: r?.cancelled ? 'annulé' : r?.error ?? 'échec' });
  }
  if (trash && (locked.length || trash.failed.length)) {
    const why = trash.failed.map((f) => `${f.name} : ${f.why}`);
    if (locked.length) {
      const left = forgetTrashed(locked, d);
      const r = results.trash;
      if (left.length) why.push(`${listed(left)} : fichiers créés par root, ${r?.cancelled ? 'mot de passe annulé' : r?.error ?? 'toujours là'}`);
    }
    if (why.length) refused.push({ id: 'trash', reason: `${why.slice(0, 3).join(' ; ')} (le reste est vidé)` });
    else done.push('trash');
  }
  return { done, refused };
}

/** Un seul passage administrateur ; la corbeille est passée ouverte (jamais par son chemin). */
async function runRootOnce(actions: readonly RootAction[], locked: readonly string[], d: CleanDeps): Promise<RootResults> {
  const [files] = trashDirs(d.roots);
  let fd: number | null = null;
  try {
    if (locked.length) fd = openDirSafe([rootOf(d.roots, files)], files);
    return await d.runRoot({ actions, ...(d.pkgKeep ? { pkgKeep: d.pkgKeep } : {}), ...(fd === null ? {} : { trash: { fd, names: locked } }) });
  } catch (e) {
    const o = { ok: false, cancelled: false, error: (e as Error).message };
    return Object.fromEntries([...actions, 'trash'].map((a) => [a, o]));
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export async function cleanFamilies(ids: readonly FamilyId[], d: CleanDeps): Promise<CleanResult> {
  const p = await prepareFamilies(ids, d);
  if (!p.ok.length) return { freedKB: 0, done: [], refused: p.refused, cancelled: false };
  d.onPhase?.('confirming');
  if (!(await d.confirm(confirmSummary(p, d)))) return { freedKB: 0, done: [], refused: p.refused, cancelled: true };
  d.onPhase?.('cleaning');
  const points = onePerDisk(statfsPoints(p.ok, d.roots), d.mountinfo);
  const avail = () => points.map((x) => {
    try {
      return d.statfs(x).availKB;
    } catch {
      return null;
    }
  });
  const before = avail();
  const r = await runFamilies(p, d);
  const after = avail();
  const freedKB = Math.max(0, before.reduce<number>((s, b, i) => (b === null || after[i] === null ? s : s + (after[i]! - b)), 0));
  const estimatedKB = r.done.reduce((t, id) => t + (d.sizes?.[id] ?? 0), 0);
  return { freedKB, ...(estimatedKB > 0 ? { estimatedKB } : {}), done: r.done, refused: [...p.refused, ...r.refused], cancelled: false };
}

/** Événement d'historique (app-events.jsonl) : rien si aucune famille traitée ni refusée (annulé). */
export function diskCleanEvent(r: CleanResult, ts: number): DiskCleanEvent | null {
  if (!r.done.length && !r.refused.length) return null;
  return { ts, type: 'disk_clean', groupKey: null, detail: { freedKB: r.freedKB, done: [...r.done], refused: r.refused.map((x) => ({ id: x.id, reason: x.reason })) } };
}

/**
 * Processus de l'utilisateur (hors l'app : `selfPid` et ses descendants) dont le nom (/proc/<pid>/comm, 15 caractères)
 * est dans la liste. Lecture de /proc seulement.
 */
export function realProcByName(names: readonly string[], o: { selfPid?: number; uid?: number; procRoot?: string } = {}): Holder | null {
  const proc = o.procRoot ?? '/proc';
  const want = new Set(names.map((n) => n.slice(0, 15)));
  const selfPid = o.selfPid ?? process.pid;
  const uid = o.uid ?? process.getuid!();
  let pids: number[];
  try {
    pids = readdirSync(proc).filter((e) => /^\d+$/.test(e)).map(Number);
  } catch {
    return null;
  }
  const parent = new Map<number, number>();
  const comm = new Map<number, string>();
  for (const pid of pids) {
    try {
      const st = readFileSync(`${proc}/${pid}/stat`, 'utf8');
      parent.set(pid, Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]));
      comm.set(pid, readFileSync(`${proc}/${pid}/comm`, 'utf8').trim());
    } catch {
      // disparu
    }
  }
  const ours = new Set([selfPid]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [pid, pp] of parent) if (!ours.has(pid) && ours.has(pp)) (ours.add(pid), (changed = true));
  }
  for (const [pid, name] of comm) {
    if (ours.has(pid) || !want.has(name)) continue;
    try {
      if (lstatSync(`${proc}/${pid}`).uid !== uid) continue;
    } catch {
      continue;
    }
    return { pid, name };
  }
  return null;
}

/** Raison de refus visible sans parcourir les processus (lien, autre disque, montage) : pour la liste de la page. */
export function staticRefusal(id: FamilyId, d: Pick<CleanDeps, 'roots' | 'mountinfo' | 'rootPresent' | 'rootUnavailable'>): string | null {
  const why = checkFamily(id, lstatSync(d.roots.home).dev, { ...d, dirUser: () => null, procByName: () => null } as unknown as CleanDeps);
  return why === 'absent' ? null : why;
}
