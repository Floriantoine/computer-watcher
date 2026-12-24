// Vue « Par grosseur » et liste des projets (pur) : ce que l'app refuse de toucher, ce qui demande de la prudence, et ce qui
// n'existe peut-être qu'à cet endroit (projet sans git, travail jamais envoyé) : corbeille seulement, jamais définitif.
import type { FamilyRoots } from './families';

/** `refuse` : jamais proposé ; `caution` : corbeille seulement, avec cet avertissement. */
export type Guard = { refuse: string } | { caution: string } | null;

export interface ProtectRoots extends FamilyRoots {
  /** Bureau, Documents, Images… (user-dirs.dirs), et les dossiers de projets. */
  userDirs: readonly string[];
  /** Données, réglages et programme de l'app. */
  own: readonly string[];
}

const under = (p: string, dir: string) => p.startsWith(`${dir.replace(/\/+$/, '')}/`);
const at = (p: string, dir: string) => p === dir || under(p, dir);

const SECRETS = ['.ssh', '.gnupg', '.pki', '.password-store'];
const BASE = ['.local', '.local/bin', '.local/lib', '.local/share', '.local/state', '.mozilla', '.thunderbird', '.var', '.var/app', '.config', '.cache', '.bashrc', '.bash_profile', '.profile', '.zshrc', '.zprofile', '.gitconfig'];

export function guardOf(path: string, r: ProtectRoots): Guard {
  if (!under(path, r.home)) return { refuse: 'dossier personnel' };
  if ([r.configHome, r.dataHome, r.cacheHome, ...BASE.map((b) => `${r.home}/${b}`), ...r.userDirs].includes(path)) return { refuse: 'dossier de base : ouvre-le pour choisir dedans' };
  if (r.own.some((o) => at(path, o) || under(o, path))) return { refuse: 'cette app en a besoin' };
  if (SECRETS.some((s) => at(path, `${r.home}/${s}`)) || ['keyrings', 'kwalletd'].some((s) => at(path, `${r.dataHome}/${s}`))) return { refuse: 'clés et mots de passe' };
  if (at(path, `${r.dataHome}/Trash`)) return { refuse: 'c’est la corbeille : vide-la dans les familles récupérables' };
  if (path.slice(r.home.length).split('/').includes('.git')) return { refuse: 'historique d’un projet' };
  if (at(path, r.cacheHome)) return null;
  if (at(path, r.configHome) || at(path, r.dataHome) || path.slice(r.home.length + 1).startsWith('.')) return { caution: 'Ce sont les données ou les réglages d’une application.' };
  return null;
}

/** Dossiers de `user-dirs.dirs` (`XDG_…_DIR="$HOME/…"`) sous le dossier personnel ; sans fichier, les noms anglais. */
export function parseUserDirs(text: string | null, home: string): string[] {
  if (text === null) return ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Public', 'Templates', 'Videos'].map((n) => `${home}/${n}`);
  return [...text.matchAll(/^\s*XDG_[A-Z]+_DIR="(.*)"/gm)].map((m) => m[1]!.replace(/^\$HOME/, home).replace(/\/+$/, '')).filter((p) => under(p, home));
}

/** Fichiers qui font d'un dossier un projet. */
export const PROJECT_MARKERS: ReadonlySet<string> = new Set([
  '.git', 'package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Cargo.toml', 'go.mod', 'CMakeLists.txt', 'Makefile', 'composer.json', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'platformio.ini', 'CLAUDE.md',
]);

/** État git d'un projet. `inside` : sous-dossiers qui ont, eux, un dépôt ; `lost` : ce que git n'a pas enregistré ; `unpushed` : commits jamais envoyés (null : aucun dépôt distant). */
export type GitState = { git: false; inside?: readonly string[] } | { git: true; lost: string | null; unpushed: number | null };

/** Pourquoi ce projet n'existe peut-être qu'ici ; null : tout est aussi sur un dépôt distant. */
export function onlyCopy(s: GitState): string | null {
  if (!s.git) return s.inside?.length ? `git seulement dans ${s.inside.slice(0, 2).join(', ')}${s.inside.length > 2 ? '…' : ''}` : 'pas de git : peut-être la seule copie';
  if (s.lost) return s.lost;
  if (s.unpushed === null) return 'git sur ce PC seulement';
  return s.unpushed > 0 ? `${s.unpushed} commit${s.unpushed > 1 ? 's' : ''} jamais envoyé${s.unpushed > 1 ? 's' : ''}` : null;
}

export interface SizeItem {
  path: string;
  name: string;
  dir: boolean;
  sizeKB: number;
  guard: Guard;
}
/** Contenu d'un dossier, du plus gros au plus petit. `rest` : éléments non listés ; `more` : ils peuvent l'être (`all`). */
export interface SizeList { path: string; items: SizeItem[]; rest: { count: number; sizeKB: number; more: boolean } | null }

export interface ProjectItem {
  path: string;
  name: string;
  sizeKB: number | null;
  /** Dernier fichier source modifié ; null : trop de fichiers pour le dire, ou aucun. */
  changedAt: number | null;
  /** Raison pour laquelle c'est peut-être la seule copie ; null : tout est envoyé. */
  risk: string | null;
  guard: Guard;
}
export interface ProjectsView { at: number; roots: string[]; items: ProjectItem[] }

export type RemoveResult = { status: 'trashed' | 'deleted'; name: string; sizeKB: number } | { status: 'cancelled' } | { status: 'refused'; reason: string };

export interface RemoveQuestion { message: string; detail: string; permanent: boolean }
/** Question posée avant de retirer un élément ; `risks` : projets concernés dont c'est peut-être la seule copie. */
export function removeQuestion(o: { name: string; shown: string; size: string; guard: Guard; risks: readonly { label: string; why: string }[]; unchecked: boolean }): RemoveQuestion {
  const permanent = !o.guard && !o.risks.length && !o.unchecked;
  const more = o.risks.length - 6;
  return {
    permanent,
    message: `Mettre « ${o.name} » à la corbeille ?`,
    detail: [
      `${o.shown} — ${o.size}`,
      ...(o.guard && 'caution' in o.guard ? [o.guard.caution] : []),
      ...(o.risks.length ? [`Attention :\n${o.risks.slice(0, 6).map((r) => `• ${r.label} : ${r.why}`).join('\n')}${more > 0 ? `\n… et ${more} autre${more > 1 ? 's' : ''}` : ''}`] : []),
      ...(o.unchecked ? ['Trop de dossiers pour vérifier s’il contient des projets.'] : []),
      `Tu pourras le restaurer depuis la corbeille. La place sera libérée quand tu la videras.${permanent ? '\n« Supprimer définitivement » la libère tout de suite, sans retour possible.' : ''}`,
    ].join('\n\n'),
  };
}
