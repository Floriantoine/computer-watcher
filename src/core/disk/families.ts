// Familles récupérables de la page Disque (lot 1, pur) : liste fermée, chemins recalculés depuis HOME / XDG, versions de
// navigateurs de test à garder, estimation du cache pacman. Le renderer n'envoie jamais que des ids de cette liste.
// Sans import Node : utilisé aussi par le renderer (libellés, badges).

const join = (a: string, b: string) => `${a.replace(/\/+$/, '')}/${b}`;
const isAbsolute = (p: string) => p.startsWith('/');

export type FamilyId =
  | 'npm' | 'pnpm' | 'yarn' | 'uv' | 'pip' | 'cargo' | 'paru' | 'yay' | 'test-browsers' | 'trash' | 'pkg-cache' | 'journal'
  | 'app-spotify' | 'app-chrome' | 'app-chromium' | 'app-firefox' | 'app-brave' | 'app-vscode' | 'app-discord' | 'app-slack';

export interface FamilyDef {
  id: FamilyId;
  label: string;
  badge: 'rebuild' | 'root' | 'keep-latest' | 'final';
  root: boolean;
  /**
   * Outils propres à la famille : l'un d'eux en cours (par nom, /proc/<pid>/comm) → famille refusée. Les processus plus
   * généraux (node, python, navigateurs) ne comptent que s'ils ont un cwd, un fd ou un mmap dans les chemins.
   */
  processNames: readonly string[];
  /** Cache d'une appli de bureau (section « Caches d'applis ») : refusé si l'appli tourne (son profil est utilisé). */
  app?: true;
}

export const FAMILIES: readonly FamilyDef[] = [
  { id: 'npm', label: 'Cache npm', badge: 'rebuild', root: false, processNames: ['npm', 'npx'] },
  { id: 'pnpm', label: 'Magasin pnpm', badge: 'rebuild', root: false, processNames: ['pnpm'] },
  { id: 'yarn', label: 'Cache Yarn', badge: 'rebuild', root: false, processNames: ['yarn'] },
  { id: 'uv', label: 'Cache uv', badge: 'rebuild', root: false, processNames: ['uv'] },
  { id: 'pip', label: 'Cache pip', badge: 'rebuild', root: false, processNames: ['pip', 'pip3'] },
  { id: 'cargo', label: 'Registre Cargo', badge: 'rebuild', root: false, processNames: ['cargo', 'rustc'] },
  { id: 'paru', label: 'Cache paru', badge: 'rebuild', root: false, processNames: ['paru', 'makepkg'] },
  { id: 'yay', label: 'Cache yay', badge: 'rebuild', root: false, processNames: ['yay', 'makepkg'] },
  { id: 'test-browsers', label: 'Navigateurs de test (anciennes versions)', badge: 'keep-latest', root: false, processNames: ['playwright', 'headless_shell'] },
  { id: 'trash', label: 'Corbeille', badge: 'final', root: false, processNames: [] },
  { id: 'pkg-cache', label: 'Cache de paquets', badge: 'root', root: true, processNames: ['pacman', 'paru', 'yay', 'makepkg', 'apt', 'apt-get', 'dpkg'] },
  { id: 'journal', label: 'Journaux systemd', badge: 'root', root: true, processNames: [] },
  { id: 'app-spotify', label: 'Cache de Spotify', badge: 'rebuild', root: false, processNames: ['spotify'], app: true },
  { id: 'app-chrome', label: 'Cache de Chrome', badge: 'rebuild', root: false, processNames: ['chrome', 'google-chrome'], app: true },
  { id: 'app-chromium', label: 'Cache de Chromium', badge: 'rebuild', root: false, processNames: ['chromium', 'chrome'], app: true },
  { id: 'app-firefox', label: 'Cache de Firefox', badge: 'rebuild', root: false, processNames: ['firefox', 'firefox-bin'], app: true },
  { id: 'app-brave', label: 'Cache de Brave', badge: 'rebuild', root: false, processNames: ['brave', 'brave-browser'], app: true },
  { id: 'app-vscode', label: 'Caches de VS Code', badge: 'rebuild', root: false, processNames: ['code', 'code-oss', 'codium'], app: true },
  { id: 'app-discord', label: 'Caches de Discord', badge: 'rebuild', root: false, processNames: ['Discord', 'discord'], app: true },
  { id: 'app-slack', label: 'Caches de Slack', badge: 'rebuild', root: false, processNames: ['slack'], app: true },
];

export const FAMILY_IDS: readonly FamilyId[] = FAMILIES.map((f) => f.id);
export const familyDef = (id: FamilyId): FamilyDef => FAMILIES.find((f) => f.id === id)!;
export const isFamilyId = (v: unknown): v is FamilyId => typeof v === 'string' && (FAMILY_IDS as readonly string[]).includes(v);
export const APP_CACHE_IDS: readonly FamilyId[] = FAMILIES.filter((f) => f.app).map((f) => f.id);

/** Requête du renderer : 1 à 12 ids connus, sans doublon. */
export function isFamilyRequest(v: unknown): v is FamilyId[] {
  return Array.isArray(v) && v.length >= 1 && v.length <= FAMILY_IDS.length && v.every(isFamilyId) && new Set(v).size === v.length;
}

export interface FamilyRoots { home: string; configHome: string; dataHome: string; cacheHome: string }

/** Racines XDG (variable seulement si chemin absolu, comme la spécification XDG). */
export function familyRoots(env: NodeJS.ProcessEnv, home: string): FamilyRoots {
  const x = (k: string, d: string) => {
    const v = env[k];
    return v && isAbsolute(v) ? v : join(home, d);
  };
  return { home, configHome: x('XDG_CONFIG_HOME', '.config'), dataHome: x('XDG_DATA_HOME', '.local/share'), cacheHome: x('XDG_CACHE_HOME', '.cache') };
}

/** Racines système des familles root (lecture seule pour la mesure ; la suppression passe par le script figé). */
export const PKG_CACHE_DIRS = ['/var/cache/pacman/pkg', '/var/cache/apt/archives'] as const;
export const JOURNAL_DIR = '/var/log/journal';

/** Chemins d'une famille, recalculés dans le main depuis son id. test-browsers : dossiers de base (versions dedans). */
export function familyPaths(id: FamilyId, r: FamilyRoots): string[] {
  switch (id) {
    case 'npm': return [join(r.home, '.npm/_cacache')];
    case 'pnpm': return [join(r.dataHome, 'pnpm/store')];
    case 'yarn': return [join(r.cacheHome, 'yarn')];
    case 'uv': return [join(r.cacheHome, 'uv')];
    case 'pip': return [join(r.cacheHome, 'pip')];
    case 'cargo': return [join(r.home, '.cargo/registry/cache'), join(r.home, '.cargo/registry/src'), join(r.home, '.cargo/git/checkouts')];
    case 'paru': return [join(r.cacheHome, 'paru')];
    case 'yay': return [join(r.cacheHome, 'yay')];
    case 'test-browsers': return [join(r.cacheHome, 'ms-playwright'), join(r.cacheHome, 'puppeteer')];
    case 'trash': return [join(r.dataHome, 'Trash/files'), join(r.dataHome, 'Trash/info')];
    case 'pkg-cache': return [...PKG_CACHE_DIRS];
    case 'journal': return [JOURNAL_DIR];
    case 'app-spotify': return [join(r.cacheHome, 'spotify')];
    case 'app-chrome': return [join(r.cacheHome, 'google-chrome')];
    case 'app-chromium': return [join(r.cacheHome, 'chromium')];
    case 'app-firefox': return [join(r.cacheHome, 'mozilla/firefox')];
    case 'app-brave': return [join(r.cacheHome, 'BraveSoftware/Brave-Browser')];
    case 'app-vscode': return ['Cache', 'CachedData', 'CachedExtensionVSIXs', 'Code Cache', 'GPUCache'].map((n) => join(r.configHome, `Code/${n}`));
    case 'app-discord': return ['Cache', 'Code Cache', 'GPUCache'].map((n) => join(r.configHome, `discord/${n}`));
    case 'app-slack': return ['Cache', 'Code Cache', 'GPUCache', 'Service Worker/CacheStorage'].map((n) => join(r.configHome, `Slack/${n}`));
  }
}

/** Profils d'une appli (jamais supprimés) : un processus qui les utilise veut dire que l'appli est ouverte. */
export function appProfileDirs(id: FamilyId, r: FamilyRoots): string[] {
  switch (id) {
    case 'app-spotify': return [join(r.configHome, 'spotify')];
    case 'app-chrome': return [join(r.configHome, 'google-chrome')];
    case 'app-chromium': return [join(r.configHome, 'chromium')];
    case 'app-firefox': return [join(r.home, '.mozilla/firefox'), join(r.configHome, 'mozilla/firefox')];
    case 'app-brave': return [join(r.configHome, 'BraveSoftware/Brave-Browser')];
    case 'app-vscode': return [join(r.configHome, 'Code')];
    case 'app-discord': return [join(r.configHome, 'discord')];
    case 'app-slack': return [join(r.configHome, 'Slack')];
    default: return [];
  }
}

/** Composants de version : nombres sans zéro en tête, 9 chiffres au plus (au-delà : nom aberrant, jamais retiré). */
const VERSIONED = /^(.+)-((?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8}))*)$/;
const cmpDotted = (a: string, b: string) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/**
 * Versions à retirer dans un dossier de navigateurs (`chromium-1140`, `linux-131.0.6778.85`) : par préfixe, toutes sauf
 * la plus grande version et, si `mtime` est donné, la plus récemment modifiée (les deux sont gardées si elles diffèrent).
 * Un nom sans version valide (zéros en tête, plus de 9 chiffres, lettres) n'est jamais retiré.
 */
export function browserVersionsToDrop(names: readonly string[], mtime?: (name: string) => number | null): string[] {
  const byPrefix = new Map<string, { name: string; v: string }[]>();
  for (const name of names) {
    const m = VERSIONED.exec(name);
    if (!m || name.startsWith('.')) continue;
    byPrefix.set(m[1], [...(byPrefix.get(m[1]) ?? []), { name, v: m[2] }]);
  }
  const out: string[] = [];
  for (const list of byPrefix.values()) {
    list.sort((a, b) => cmpDotted(b.v, a.v));
    const keep = new Set([list[0].name]);
    if (mtime) {
      let newest: { name: string; t: number } | null = null;
      for (const x of list) {
        const t = mtime(x.name);
        if (t !== null && (!newest || t > newest.t)) newest = { name: x.name, t };
      }
      if (newest) keep.add(newest.name);
    }
    out.push(...list.filter((x) => !keep.has(x.name)).map((x) => x.name));
  }
  return out;
}

/** Segments alternés chiffres / lettres (rpmvercmp simplifié) : chiffres comparés en nombre, et toujours plus récents que des lettres. */
function cmpSegments(a: string, b: string): number {
  const sa = a.match(/\d+|[A-Za-z]+/g) ?? [];
  const sb = b.match(/\d+|[A-Za-z]+/g) ?? [];
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i];
    const y = sb[i];
    if (x === undefined) return y !== undefined && /^\d/.test(y) ? -1 : 1; // « 1.0 » < « 1.0.1 » ; « 1.0a » < « 1.0 »
    if (y === undefined) return /^\d/.test(x) ? 1 : -1;
    const dx = /^\d/.test(x);
    const dy = /^\d/.test(y);
    if (dx && dy) {
      const d = Number(x) - Number(y);
      if (d) return d;
    } else if (dx !== dy) return dx ? 1 : -1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Comparaison de versions pacman simplifiée : époque (`1:`), version, release (`-n`). */
export function vercmp(a: string, b: string): number {
  const parse = (s: string) => {
    const e = /^(\d+):(.*)$/.exec(s);
    const epoch = e ? Number(e[1]) : 0;
    const rest = e ? e[2] : s;
    const i = rest.lastIndexOf('-');
    return { epoch, ver: i < 0 ? rest : rest.slice(0, i), rel: i < 0 ? '' : rest.slice(i + 1) };
  };
  const x = parse(a);
  const y = parse(b);
  if (x.epoch !== y.epoch) return x.epoch - y.epoch;
  return cmpSegments(x.ver, y.ver) || (x.rel && y.rel ? cmpSegments(x.rel, y.rel) : 0);
}

const PKG = /^(.+)-([^-]+)-([^-]+)-([^-]+)\.pkg\.tar(?:\.[a-z0-9]+)?$/;

/**
 * Ce que le ménage garde du cache de pacman : deux versions de chaque paquet (défaut) ; pareil, sans rien des paquets
 * désinstallés ; une seule version, sans rien des paquets désinstallés.
 */
export type PkgKeep = 'two' | 'installed' | 'one';
export const PKG_KEEPS: readonly PkgKeep[] = ['two', 'installed', 'one'];
export const isPkgKeep = (v: unknown): v is PkgKeep => typeof v === 'string' && (PKG_KEEPS as readonly string[]).includes(v);
export const PKG_KEEP_TEXT: Record<PkgKeep, { label: string; detail: string }> = {
  two: { label: 'Garder 2 versions de chaque paquet', detail: 'Si une mise à jour casse un paquet, tu peux revenir à sa version précédente.' },
  installed: { label: '2 versions, sauf des paquets désinstallés', detail: 'Retire ce qui reste des paquets que tu as désinstallés. Le retour en arrière reste possible pour tous les autres.' },
  one: { label: 'Garder 1 seule version', detail: 'Retire aussi les versions précédentes : si une mise à jour casse un paquet, tu ne pourras plus revenir en arrière depuis ce PC.' },
};

/** Noms des paquets installés, d'après les dossiers `nom-version-release` de la base locale de pacman. */
export const installedNames = (entries: readonly string[]): Set<string> => new Set(entries.flatMap((e) => /^(.+)-[^-]+-[^-]+$/.exec(e)?.[1] ?? []));

/**
 * Place libérée par `paccache -rk<keep>` : tout sauf les `keep` versions les plus récentes de chaque paquet (et arch).
 * `installed` donné : rien n'est gardé des paquets qui n'y sont pas (`paccache -ruk0` en plus).
 */
export function pacmanReclaimKB(files: readonly { name: string; sizeKB: number }[], keep: number, installed?: ReadonlySet<string>): number {
  const pkgs = new Map<string, Map<string, number>>();
  for (const f of files) {
    const m = PKG.exec(f.name.replace(/\.sig$/, ''));
    if (!m) continue;
    const key = `${m[1]}\u0000${m[4]}`;
    const version = `${m[2]}-${m[3]}`;
    const versions = pkgs.get(key) ?? new Map<string, number>();
    versions.set(version, (versions.get(version) ?? 0) + f.sizeKB);
    pkgs.set(key, versions);
  }
  let total = 0;
  for (const [key, versions] of pkgs) {
    const sorted = [...versions].sort((a, b) => vercmp(b[0], a[0]));
    for (const [, kb] of sorted.slice(installed && !installed.has(key.slice(0, key.indexOf('\u0000'))) ? 0 : keep)) total += kb;
  }
  return total;
}

export interface FamilyMeasure {
  id: FamilyId; sizeKB: number | null; reclaimKB: number | null; at: number; error?: string;
  /** Cache de pacman : place libérée en gardant moins que le défaut (`reclaimKB`). */
  keeps?: Record<Exclude<PkgKeep, 'two'>, number>;
}
/** Mesure du cache de paquets pour le choix fait ; les autres familles sont rendues telles quelles. */
export const withKeep = (m: FamilyMeasure, keep: PkgKeep): FamilyMeasure => (m.keeps && keep !== 'two' ? { ...m, reclaimKB: m.keeps[keep] } : m);
/** Pourquoi une famille mesurée n'a rien à libérer. */
export function nothingText(id: FamilyId): string {
  if (id === 'pkg-cache') return 'Il ne reste que ce qui est gardé.';
  if (id === 'journal') return 'Les 500 derniers Mo sont gardés, pour retrouver la cause d’une panne.';
  if (id === 'test-browsers') return 'Il ne reste que la version la plus récente de chacun.';
  return 'Déjà vide.';
}
export interface FamiliesFile { at: number; families: FamilyMeasure[] }

/** Chemin normalisé (« . », « .. », « / » répétés ou final), sans accès au disque. */
function normalize(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

/** Racine XDG dont dépendent les chemins d'une famille (null : chemins fixes sous HOME, ou système). */
function xdgRootOf(id: FamilyId, r: FamilyRoots): { name: XdgName; path: string } | null {
  if (['uv', 'pip', 'yarn', 'paru', 'yay', 'test-browsers', 'app-spotify', 'app-chrome', 'app-chromium', 'app-firefox', 'app-brave'].includes(id)) return { name: 'XDG_CACHE_HOME', path: r.cacheHome };
  if (id === 'pnpm' || id === 'trash') return { name: 'XDG_DATA_HOME', path: r.dataHome };
  if (id === 'app-vscode' || id === 'app-discord' || id === 'app-slack') return { name: 'XDG_CONFIG_HOME', path: r.configHome };
  return null;
}

/** Sous-dossiers d'outils connus dans un dossier de caches (XDG_CACHE_HOME). */
const KNOWN_CACHE_DIRS = new Set([
  'uv', 'pip', 'yarn', 'pnpm', 'paru', 'yay', 'ms-playwright', 'puppeteer', 'mozilla', 'chromium', 'google-chrome', 'fontconfig',
  'mesa_shader_cache', 'thumbnails', 'electron', 'electron-builder', 'node-gyp', 'go-build', 'typescript', 'JNA', 'gstreamer-1.0',
  'matplotlib', 'pre-commit', 'huggingface', 'JetBrains', 'pypoetry', 'deno', 'bun', 'ccache', 'sccache', 'gradle', 'kdeconnect.app',
  'spotify', 'BraveSoftware',
]);
/** Sous-dossiers attendus dans un dossier de données (XDG_DATA_HOME). */
const KNOWN_DATA_DIRS = new Set(['applications', 'icons', 'Trash', 'pnpm', 'mime', 'fonts']);
/** Sous-dossiers attendus dans un dossier de configuration (XDG_CONFIG_HOME). */
const KNOWN_CONFIG_DIRS = new Set([
  'autostart', 'systemd', 'gtk-3.0', 'gtk-4.0', 'dconf', 'pulse', 'fontconfig', 'Code', 'discord', 'Slack', 'google-chrome', 'chromium',
  'mimeapps.list', 'user-dirs.dirs', 'kdeglobals',
]);

type XdgName = 'XDG_CACHE_HOME' | 'XDG_DATA_HOME' | 'XDG_CONFIG_HOME';

/** Racines d'autres sortes (variables et défauts, ~/.local/state compris) qu'une racine XDG ne doit jamais égaler. */
function otherRoots(name: XdgName, r: FamilyRoots): { label: string; path: string }[] {
  const all: { kind: XdgName | 'state'; label: string; path: string }[] = [
    { kind: 'XDG_CACHE_HOME', label: 'XDG_CACHE_HOME', path: r.cacheHome },
    { kind: 'XDG_CONFIG_HOME', label: 'XDG_CONFIG_HOME', path: r.configHome },
    { kind: 'XDG_DATA_HOME', label: 'XDG_DATA_HOME', path: r.dataHome },
    { kind: 'XDG_CACHE_HOME', label: '~/.cache', path: join(r.home, '.cache') },
    { kind: 'XDG_CONFIG_HOME', label: '~/.config', path: join(r.home, '.config') },
    { kind: 'XDG_DATA_HOME', label: '~/.local/share', path: join(r.home, '.local/share') },
    { kind: 'state', label: '~/.local/state', path: join(r.home, '.local/state') },
  ];
  return all.filter((o) => o.kind !== name);
}

/**
 * Revue I-3 (b) : un chemin de la famille (chemin réel) égal à un profil d'appli, qui en contient un ou qui est dedans
 * → refus. Seule exception : les caches Electron (VS Code, Discord, Slack) vivent par conception dans leur propre profil.
 */
export function profileOverlapRefusal(id: FamilyId, r: FamilyRoots, real: (p: string) => string = (p) => p): string | null {
  if (familyDef(id).root) return null;
  const rp = (p: string) => normalize(real(normalize(p)));
  const ownInside = xdgRootOf(id, r)?.name === 'XDG_CONFIG_HOME';
  const profiles = APP_CACHE_IDS.flatMap((a) => appProfileDirs(a, r).map((p) => ({ a, p: rp(p) })));
  for (const raw of familyPaths(id, r)) {
    const p = rp(raw);
    for (const x of profiles) {
      const inside = p.startsWith(`${x.p}/`);
      if (p === x.p || x.p.startsWith(`${p}/`) || (inside && !(ownInside && x.a === id))) {
        return `${raw} recouvre le profil de ${toolName[x.a]} (${x.p}), refusé`;
      }
    }
  }
  return null;
}

export interface RootCheckOptions {
  /** Chemin réel (liens résolus) ; défaut : le chemin normalisé, sans accès au disque. */
  real?: (p: string) => string;
  /** Noms d'un dossier (null : absent ou illisible) ; sans lui, une racine définie hors du défaut est refusée. */
  ls?: (p: string) => string[] | null;
}

/**
 * Revue I1 (a), n-1, n-2 : une racine XDG égale au dossier personnel, hors de lui (chemins réels comparés : un lien vers
 * HOME ou vers un parent compte comme HOME), ou définie ailleurs que le défaut sans ressembler à un dossier de caches
 * (CACHEDIR.TAG ou deux outils connus) / de données (deux dossiers parmi applications, icons, Trash, pnpm, mime, fonts)
 * ferait viser des dossiers de l'utilisateur : famille refusée, chemin réel affiché. Familles root et chemins fixes sous
 * HOME : non concernés.
 */
export function familyRootRefusal(id: FamilyId, r: FamilyRoots, o: RootCheckOptions = {}): string | null {
  const x = xdgRootOf(id, r);
  if (!x) return null;
  const real = (p: string) => normalize(o.real ? o.real(normalize(p)) : p);
  const home = real(r.home);
  const root = real(x.path);
  const shown = root === normalize(x.path) ? x.path : `${x.path} → ${root}`;
  const refuse = `racine XDG inhabituelle (${x.name} = ${shown}), refusé`;
  if (root === home || !root.startsWith(`${home}/`)) return refuse;
  // revue I-3 (a) : jamais le même dossier qu'une racine d'une autre sorte (ou que son défaut), même ressemblant à des caches
  const same = otherRoots(x.name, r).find((o) => real(o.path) === root);
  if (same) return `racine XDG inhabituelle (${x.name} = ${shown}, même dossier que ${same.label}), refusé`;
  const def = x.name === 'XDG_CACHE_HOME' ? '.cache' : x.name === 'XDG_DATA_HOME' ? '.local/share' : '.config';
  if (root === `${home}/${def}`) return null;
  const names = o.ls?.(root) ?? null;
  if (!names) return refuse;
  if (x.name === 'XDG_CACHE_HOME' && names.includes('CACHEDIR.TAG')) return null;
  const known = x.name === 'XDG_CACHE_HOME' ? KNOWN_CACHE_DIRS : x.name === 'XDG_DATA_HOME' ? KNOWN_DATA_DIRS : KNOWN_CONFIG_DIRS;
  return names.filter((n) => known.has(n)).length >= 2 ? null : refuse;
}

const anyName = (names: string[] | null, re: RegExp) => !!names && names.some((n) => re.test(n));
const parentOf = (p: string) => p.replace(/\/+$/, '').slice(0, p.replace(/\/+$/, '').lastIndexOf('/')) || '/';

/**
 * Revue I1 (b) : le dossier ressemble-t-il au cache de l'outil ? `ls` liste un dossier (null : absent ou illisible).
 * Corbeille et familles root : pas de signature exigée (chemins propres à la corbeille, ou fixes).
 */
export function cacheSignature(id: FamilyId, path: string, ls: (p: string) => string[] | null): boolean {
  const names = ls(path);
  switch (id) {
    case 'npm': return anyName(names, /^index-v\d+$/);
    case 'uv': return anyName(names, /^(CACHEDIR\.TAG|\.lock|(sdists|wheels|archive)-v\d+)$/);
    case 'pip': return anyName(names, /^(http-v2|http|wheels|selfcheck)$/);
    // un dossier v<n> qui contient bien des paquets (yarn : npm-* ou .tmp ; pnpm : files ou index)
    case 'yarn': return (names ?? []).some((n) => /^v\d+$/.test(n) && anyName(ls(join(path, n)), /^(npm-.+|\.tmp)$/));
    case 'pnpm': return (names ?? []).some((n) => /^v\d+$/.test(n) && anyName(ls(join(path, n)), /^(files|index)$/));
    case 'cargo': {
      const parent = parentOf(path);
      return parent.endsWith('/registry') ? anyName(ls(parent), /^(index|cache)$/) : anyName(ls(parent), /^db$/);
    }
    case 'paru':
    case 'yay':
      if (anyName(names, /^clone$/)) return true;
      return (names ?? []).slice(0, 200).some((n) => !n.startsWith('.') && anyName(ls(join(path, n)), /^PKGBUILD$/));
    case 'test-browsers':
      if (anyName(names, /^[a-z][a-z0-9_]*-\d{1,9}$/)) return true; // ms-playwright
      return (names ?? []).slice(0, 50).some((n) => anyName(ls(join(path, n)), /^[a-z0-9]+-\d{1,9}(\.\d{1,9})*$/)); // puppeteer
    case 'app-chrome':
    case 'app-chromium':
    case 'app-brave':
      return anyName(names, /^(Default|Profile \d{1,4}|System Profile|Guest Profile)$/);
    case 'app-firefox':
      return (names ?? []).slice(0, 50).some((n) => anyName(ls(join(path, n)), /^(cache2|startupCache|jumpListCache)$/));
    case 'app-spotify':
      return anyName(names, /^(Data|Storage|Browser|Default)$/);
    case 'app-vscode':
    case 'app-discord':
    case 'app-slack':
      return electronCacheSignature(path, names);
    default: return true;
  }
}

/** Dossiers de cache d'une appli Electron, reconnus à leur nom et à leur contenu. */
function electronCacheSignature(path: string, names: string[] | null): boolean {
  if (!names) return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  switch (base) {
    case 'Cache': return anyName(names, /^(Cache_Data|index|data_\d+|f_[0-9a-f]{6})$/);
    case 'Code Cache': return anyName(names, /^(js|wasm|webui_js)$/);
    case 'GPUCache': return anyName(names, /^(index|data_\d+)$/);
    case 'CachedData':
    case 'CacheStorage': return anyName(names, /^([0-9a-f]{40}|index\.txt)$/);
    case 'CachedExtensionVSIXs': return true;
    default: return false;
  }
}

/** Nom de l'outil dans le refus « ne ressemble pas à un cache de … ». */
export const toolName: Record<FamilyId, string> = {
  npm: 'npm', pnpm: 'pnpm', yarn: 'Yarn', uv: 'uv', pip: 'pip', cargo: 'Cargo', paru: 'paru', yay: 'yay',
  'test-browsers': 'Playwright / Puppeteer', trash: 'corbeille', 'pkg-cache': 'paquets', journal: 'journaux',
  'app-spotify': 'Spotify', 'app-chrome': 'Chrome', 'app-chromium': 'Chromium', 'app-firefox': 'Firefox', 'app-brave': 'Brave',
  'app-vscode': 'VS Code', 'app-discord': 'Discord', 'app-slack': 'Slack',
};

/** Raison de refus affichée : « utilisé par npm (pid 1234) ». */
export const usedByText = (h: { pid: number; name: string }) => `utilisé par ${h.name} (pid ${h.pid})`;
