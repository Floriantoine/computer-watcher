// Soleil de la page Disque (pur) : arbre des tailles du dossier personnel, élagué, puis arcs à dessiner.
// Le parcours ne suit jamais de lien et ne traverse jamais de montage (autre `dev` que la racine).

export interface SunNode { name: string; path: string; sizeKB: number; children: SunNode[]; other?: boolean }

/** Accès au système de fichiers (injectable) : `lstat` ne suit pas les liens ; `blocksKB` = place réellement occupée. */
export interface ScanFs {
  lstat(p: string): { isDir: boolean; isLink: boolean; dev: number; blocksKB: number };
  readdir(p: string): string[];
}

export interface SunTreeOptions {
  /** Niveaux gardés comme nœuds sous la racine ; plus bas, les tailles comptent sans nœud. */
  maxDepth: number;
  /** Enfants sous cette part de leur parent fusionnés en « autres » (0,005 = 0,5 %). */
  minShare: number;
  /** Budget d'entrées lues (lstat) ; au-delà, parcours arrêté, `truncated`. */
  maxEntries: number;
  /** Instant limite (même horloge que `now`). */
  deadline: number;
  now: () => number;
  /** Ko lus jusqu'ici (appelé toutes les PROGRESS_EVERY entrées et à la fin). */
  onProgress?: (kb: number) => void;
}

const PROGRESS_EVERY = 2000;
/** Garde-fou contre une arborescence anormalement profonde (pile d'appels). */
const MAX_DESCENT = 64;
export const OTHER_NAME = 'autres';

const join = (dir: string, name: string) => (dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`);
const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;

/** Trie par taille décroissante et fusionne les enfants sous `minShare` du total en un nœud « autres ». */
function prune(path: string, children: SunNode[], total: number, minShare: number): SunNode[] {
  children.sort((a, b) => b.sizeKB - a.sizeKB);
  const keep: SunNode[] = [];
  let small = 0;
  for (const c of children) {
    if (c.sizeKB <= 0) continue;
    if (total > 0 && c.sizeKB < total * minShare) small += c.sizeKB;
    else keep.push(c);
  }
  if (small > 0) keep.push({ name: OTHER_NAME, path: `${join(path, '')}\u0000${OTHER_NAME}`, sizeKB: small, children: [], other: true });
  return keep;
}

export function buildSunTree(root: string, fs: ScanFs, o: SunTreeOptions): { tree: SunNode; truncated: boolean } {
  let entries = 0;
  let totalKB = 0;
  let truncated = false;
  const rootDev = fs.lstat(root).dev;
  const out = () => truncated || (entries >= o.maxEntries || o.now() > o.deadline ? (truncated = true) : false);

  const walk = (dir: string, depth: number): SunNode => {
    const node: SunNode = { name: baseName(dir), path: dir, sizeKB: 0, children: [] };
    let names: string[];
    try {
      names = fs.readdir(dir);
    } catch {
      return node; // illisible : ignoré
    }
    const kids: SunNode[] = [];
    for (const name of names) {
      if (out()) break;
      const p = join(dir, name);
      let st;
      try {
        st = fs.lstat(p);
      } catch {
        continue; // disparu entre-temps
      }
      entries++;
      if (entries % PROGRESS_EVERY === 0) o.onProgress?.(totalKB);
      if (st.isLink) continue; // jamais suivi, compté 0
      let k: SunNode;
      if (st.isDir) {
        if (st.dev !== rootDev || depth + 1 > MAX_DESCENT) continue; // montage : jamais parcouru
        k = walk(p, depth + 1);
        k.sizeKB += st.blocksKB; // le dossier lui-même
        totalKB += st.blocksKB;
      } else {
        totalKB += st.blocksKB;
        k = { name, path: p, sizeKB: st.blocksKB, children: [] };
      }
      node.sizeKB += k.sizeKB;
      if (depth < o.maxDepth) kids.push(k);
    }
    node.children = depth < o.maxDepth ? prune(dir, kids, node.sizeKB, o.minShare) : [];
    return node;
  };

  const tree = walk(root, 0);
  o.onProgress?.(totalKB);
  return { tree, truncated };
}

export interface Arc { path: string; name: string; depth: number; a0: number; a1: number; sizeKB: number; other: boolean }

/** Arcs des descendants de `node` sur `levels` niveaux, angles en degrés (enfants triés par taille décroissante). */
export function sunArcs(node: SunNode, levels: number): Arc[] {
  const out: Arc[] = [];
  const place = (n: SunNode, depth: number, a0: number, a1: number) => {
    if (depth > levels) return;
    const kids = [...n.children].sort((a, b) => b.sizeKB - a.sizeKB);
    const total = kids.reduce((s, k) => s + k.sizeKB, 0);
    if (total <= 0) return;
    let a = a0;
    for (const k of kids) {
      const b = a + ((a1 - a0) * k.sizeKB) / total;
      out.push({ path: k.path, name: k.name, depth, a0: a, a1: b, sizeKB: k.sizeKB, other: !!k.other });
      place(k, depth + 1, a, b);
      a = b;
    }
  };
  place(node, 1, 0, 360);
  return out;
}

/** Nœud au chemin donné sous `root` (null si absent ou élagué). */
export function findNode(root: SunNode, path: string): SunNode | null {
  if (root.path === path) return root;
  for (const c of root.children) {
    if (path === c.path || path.startsWith(`${c.path}/`)) return findNode(c, path);
  }
  return null;
}

/** Nœud le plus profond de l'arbre qui contient `path` (un petit dossier fusionné dans « autres » n'a pas le sien). */
export function nearestNode(root: SunNode, path: string): SunNode {
  const next = root.children.find((c) => !c.other && (path === c.path || path.startsWith(`${c.path}/`)));
  return next ? nearestNode(next, path) : root;
}

/** Arbre sans `path` (`kb`), et, s'il est allé ailleurs sous la racine (corbeille), avec sa taille comptée là-bas. */
export function withMoved(tree: SunNode, path: string, kb: number, to?: string): SunNode {
  const on = (n: SunNode, p: string) => p === n.path || p.startsWith(`${n.path}/`);
  const cut = (n: SunNode): SunNode => {
    if (!on(n, path)) return n;
    const parent = path.slice(0, path.lastIndexOf('/')) === n.path;
    const listed = n.children.some((c) => c.path === path);
    const children = n.children.filter((c) => c.path !== path).map((c) => (parent && !listed && c.other ? { ...c, sizeKB: Math.max(0, c.sizeKB - kb) } : cut(c)));
    return { ...n, sizeKB: Math.max(0, n.sizeKB - kb), children };
  };
  // corbeille encore vide ou trop petite pour avoir son segment : il est créé
  const add = (n: SunNode, p: string): SunNode => {
    if (!on(n, p)) return n;
    const grown = { ...n, sizeKB: n.sizeKB + kb };
    if (n.path === p) return grown;
    if (n.children.some((c) => !c.other && on(c, p))) return { ...grown, children: n.children.map((c) => add(c, p)) };
    const name = p.slice(n.path.length + 1).split('/')[0]!;
    return { ...grown, children: [...n.children, add({ name, path: join(n.path, name), sizeKB: 0, children: [] }, p)] };
  };
  const out = cut(tree);
  return to ? add(out, to) : out;
}

/** Au-delà, un seul parcours complet coûte moins cher que des parcours partiels. */
const MAX_RESCANS = 8;

/**
 * Sous-dossiers à relire quand le contenu de `paths` a changé, avec les niveaux à y garder : le nœud le plus proche de
 * chacun, sans doublon ni emboîtement. Chemins hors de l'arbre ignorés. `null` : il faut tout relire.
 */
export function rescanDirs(tree: SunNode, paths: readonly string[], maxDepth: number): { dir: string; depth: number }[] | null {
  const dirs = [...new Set(paths.filter((p) => p.startsWith(`${tree.path}/`)).map((p) => nearestNode(tree, p).path))];
  const top = dirs.filter((a) => !dirs.some((b) => a.startsWith(`${b}/`)));
  if (top.includes(tree.path) || top.length > MAX_RESCANS) return null;
  return top.map((dir) => ({ dir, depth: Math.max(0, maxDepth - dir.slice(tree.path.length + 1).split('/').length) }));
}

/** Arbre où `sub`, relu à part, remplace le nœud de même chemin ; les parents suivent la différence de taille. */
export function graft(tree: SunNode, sub: SunNode): SunNode {
  const old = findNode(tree, sub.path);
  if (!old) return tree;
  const delta = sub.sizeKB - old.sizeKB;
  const put = (n: SunNode): SunNode => {
    if (n.path === sub.path) return sub;
    if (!sub.path.startsWith(`${n.path}/`)) return n;
    return { ...n, sizeKB: Math.max(0, n.sizeKB + delta), children: n.children.map(put).filter((c) => c.sizeKB > 0) };
  };
  return put(tree);
}

/** Arbre relu d'un fichier : forme vérifiée en entier. */
export function isSunNode(v: unknown): v is SunNode {
  if (typeof v !== 'object' || v === null) return false;
  const n = v as Record<string, unknown>;
  return typeof n.name === 'string' && typeof n.path === 'string' && typeof n.sizeKB === 'number' && Number.isFinite(n.sizeKB) && n.sizeKB >= 0
    && (n.other === undefined || n.other === true) && Array.isArray(n.children) && n.children.every(isSunNode);
}

/** Plafond de nœuds envoyés au renderer (revue : un arbre énorme ne doit pas le figer). */
export const MAX_TREE_NODES = 20_000;

/**
 * Garde au plus `max` nœuds, en largeur d'abord (les plus gros d'abord à chaque niveau) ; les enfants qui ne tiennent plus
 * sont fusionnés en un nœud « autres » de leur parent (tailles conservées). Arbre déjà assez petit : rendu tel quel.
 */
export function capTree(tree: SunNode, max: number = MAX_TREE_NODES): SunNode {
  let total = 0;
  const countAll = (n: SunNode) => {
    total++;
    n.children.forEach(countAll);
  };
  countAll(tree);
  if (total <= max) return tree;
  const root: SunNode = { ...tree, children: [] };
  let used = 1;
  const queue: [SunNode, SunNode][] = [[tree, root]];
  while (queue.length) {
    const [src, dst] = queue.shift()!;
    const kids = [...src.children].sort((a, b) => b.sizeKB - a.sizeKB);
    let i = 0;
    // une place gardée pour « autres » si tous les enfants ne tiennent pas
    for (; i < kids.length; i++) {
      const left = kids.length - i;
      if (used + 1 > max - (left > 1 ? 1 : 0)) break;
      const copy: SunNode = { ...kids[i], children: [] };
      dst.children.push(copy);
      used++;
      queue.push([kids[i], copy]);
    }
    const rest = kids.slice(i);
    if (rest.length && used < max) {
      dst.children.push({ name: OTHER_NAME, path: `${join(src.path, '')}\u0000${OTHER_NAME}`, sizeKB: rest.reduce((s, k) => s + k.sizeKB, 0), children: [], other: true });
      used++;
    } else if (rest.length) {
      // plus aucune place : le parent garde sa taille, sans détail
      dst.children = [];
    }
  }
  return root;
}
