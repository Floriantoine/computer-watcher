// Diagnostic d'une étape en échec : ce qui s'est passé, en clair, et le correctif que l'app peut tenter. Sans danger, il est
// appliqué d'office ; s'il retire un paquet voulu, écrase un fichier ou fait confiance à une clé, il est demandé. Fonctions pures.
import { isPkgName, parseConflicts, stripAnsi } from './parse';
import type { PkgSource, Problem, Remedy } from './types';

/** Correctifs qui demandent toujours un accord. */
const ASK: ReadonlySet<Remedy['id']> = new Set(['overwrite', 'replace', 'import-key', 'no-snapshot']);
const R = (id: Remedy['id'], label: string, detail: string, args: string[] = []): Remedy => ({ id, label, detail, args, auto: !ASK.has(id) });

export interface DiagnoseContext {
  packages: string[];
  /** Outil de choix des miroirs présent sur ce système (nom affiché), ou null. */
  mirrorTool: string | null;
  /** Correctifs déjà tentés pour cette étape : jamais proposés deux fois (sauf « Réessayer »). */
  tried: ReadonlySet<Remedy['id']>;
  /** Solutions trouvées pour des dépendances bloquées (nouvelle simulation) ; null : aucune. */
  solve?: { detail: string; harmless: boolean } | null;
}

/** Chemin accepté par `--overwrite` : absolu, sous /usr, /etc, /opt ou /var, sans caractère de motif. */
export const isOverwritePath = (p: string) => /^\/(usr|etc|opt|var)\/[A-Za-z0-9@._+:~/-]+$/.test(p) && !p.split('/').includes('..');

/** Fichiers déjà présents : `null` si l'un d'eux appartient à un autre paquet (l'écraser casserait cet autre paquet). */
function strayFiles(text: string): string[] | null {
  const files: string[] = [];
  for (const m of text.matchAll(/^\S+: (\/\S+) exists in filesystem(.*)$/gm)) {
    if (/owned by/.test(m[2]!) || !isOverwritePath(m[1]!)) return null;
    files.push(m[1]!);
  }
  return files.length && files.length <= 200 ? files : null;
}

/** Dernière ligne d'erreur parlante, sans préfixe. */
export function lastError(text: string): string {
  const lines = stripAnsi(text).split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.filter((l) => /^(error:|==> ERROR:|E:|erreur)/i.test(l)).at(-1) ?? lines.at(-1) ?? '';
  const clean = err.replace(/^(error:|==> ERROR:|E:)\s*/i, '');
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
}

const NETWORK = /failed retrieving file|failed to synchronize|could not resolve host|connection (?:timed out|reset|refused)|operation too slow|download library error|curl: \(\d+\)|failure while downloading|RPC failed|early EOF|temporary failure in name resolution|unable to (?:access|connect)|network is unreachable/i;

/** Instantané impossible : la mise à jour ne continue sans filet qu'avec un accord. */
export const snapshotProblem = (text: string): Omit<Problem, 'source' | 'packages'> => ({
  title: 'L’instantané a échoué', detail: lastError(text) || 'L’outil d’instantané n’a donné aucun détail.',
  remedy: R('no-snapshot', 'Continuer sans instantané', 'La mise à jour se fera sans point de retour. Rien n’a encore été installé.'),
});

function diagnosePacman(text: string, ctx: DiagnoseContext): Omit<Problem, 'source' | 'packages'> {
  // timeshift-autosnap annule toute la transaction quand il échoue (AbortOnFail)
  if (/failed to run transaction hooks/i.test(text) && /timeshift|snapper|snap-pac|autosnap/i.test(text)) return snapshotProblem(text);
  if (/unknown trust|unknown public key|invalid or corrupted package \(PGP|signature from .* is|key .* could not be (?:looked up|imported)|required key missing/i.test(text) && !/invalid or corrupted database/i.test(text)) {
    return {
      title: 'Signature non reconnue', detail: 'Le trousseau de clés des dépôts est probablement trop vieux pour vérifier les nouveaux paquets.',
      remedy: R('keyring', 'Mettre à jour le trousseau', 'Installe d’abord les trousseaux de clés de la distribution (paquets « keyring »), puis reprend la mise à jour.'),
    };
  }
  if (/invalid or corrupted database|unrecognized archive format|database .* is not valid|could not open database/i.test(text)) {
    return {
      title: 'Base des paquets abîmée', detail: 'La liste des paquets téléchargée est incomplète ou corrompue.',
      remedy: R('refresh-db', 'Retélécharger les bases', 'Force le téléchargement complet des bases (pacman -Syy), puis reprend.'),
    };
  }
  if (/exists in filesystem/i.test(text)) {
    const files = strayFiles(text);
    return files
      ? {
        title: 'Fichiers déjà présents', detail: `${files.length} fichier${files.length > 1 ? 's' : ''} sur le disque n’appartien${files.length > 1 ? 'nent' : 't'} à aucun paquet et empêche${files.length > 1 ? 'nt' : ''} l’installation : ${files.slice(0, 4).join(', ')}${files.length > 4 ? '…' : ''}`,
        remedy: R('overwrite', 'Les remplacer', 'Remplace seulement ces fichiers par ceux du paquet, puis reprend.', files),
      }
      : { title: 'Fichiers d’un autre paquet', detail: `Un fichier à installer appartient déjà à un autre paquet. ${lastError(text)}`, remedy: null };
  }
  if (/not enough free disk space|partition .* too full|no space left on device/i.test(text)) {
    return {
      title: 'Disque plein', detail: 'Il manque de la place pour télécharger ou installer les paquets.',
      remedy: R('clean-cache', 'Vider les vieux paquets du cache', 'Garde les deux dernières versions de chaque paquet en cache et supprime les autres (paccache -rk2), puis reprend.'),
    };
  }
  if (/are in conflict/i.test(text)) {
    const c = parseConflicts(text);
    return {
      title: 'Paquets en conflit', detail: c.map((x) => `${x.a} et ${x.b} ne peuvent pas être installés ensemble.`).join(' '),
      remedy: R('replace', 'Remplacer l’ancien paquet', 'Laisse pacman retirer le paquet déjà installé au profit du nouveau, puis reprend.', c.flatMap((x) => [x.a, x.b]).filter(isPkgName)),
    };
  }
  if (/is corrupted|invalid or corrupted package/i.test(text)) {
    return { title: 'Paquet téléchargé abîmé', detail: 'Un téléchargement était incomplet ; pacman l’a écarté.', remedy: R('retry', 'Retélécharger', 'Télécharge de nouveau ce paquet, puis reprend.') };
  }
  if (NETWORK.test(text)) {
    const mirrors = ctx.mirrorTool !== null && ctx.tried.has('retry') && !ctx.tried.has('mirrors');
    return {
      title: mirrors ? 'Les miroirs ne répondent pas bien' : 'Problème de téléchargement', detail: lastError(text) || 'Le réseau ou le miroir a coupé.',
      remedy: mirrors
        ? R('mirrors', 'Choisir des miroirs plus rapides', `Mesure les miroirs et garde les plus rapides (${ctx.mirrorTool}), puis reprend.`)
        : R('retry', 'Réessayer', 'Reprend le téléchargement là où il s’est arrêté.'),
    };
  }
  if (/breaks dependency|unable to satisfy dependency|could not satisfy dependencies/i.test(text)) {
    return {
      title: 'Dépendances bloquées', detail: `${stripAnsi(text).split('\n').find((l) => /breaks dependency|unable to satisfy/.test(l))?.replace(/^::\s*/, '').trim() ?? lastError(text)}.`,
      remedy: ctx.solve ? { ...R('solve', 'Débloquer les dépendances', ctx.solve.detail), auto: ctx.solve.harmless } : null,
    };
  }
  if (/unable to lock database/i.test(text)) {
    return { title: 'pacman déjà occupé', detail: 'Un autre gestionnaire de paquets (pamac, Octopi, un terminal…) travaille en ce moment.', remedy: R('retry', 'Réessayer', 'À tenter une fois l’autre opération terminée.') };
  }
  return { title: 'Échec de pacman', detail: lastError(text) || 'Aucun détail donné par pacman.', remedy: null };
}

function diagnoseAur(text: string, ctx: DiagnoseContext): Omit<Problem, 'source' | 'packages'> {
  const key = text.match(/unknown public key ([0-9A-F]{16,40})/i)?.[1];
  if (key) {
    return {
      title: 'Clé de signature inconnue', detail: `L’auteur signe ses sources avec la clé ${key}, absente de ton trousseau personnel.`,
      remedy: R('import-key', 'Importer la clé', `Ajoute la clé ${key} à ton trousseau GPG, puis relance la compilation. À faire seulement si tu fais confiance à ce paquet.`, [key.toUpperCase()]),
    };
  }
  if (/failure occurred in check\(\)/i.test(text)) {
    return {
      title: 'Les tests du paquet échouent', detail: 'La compilation a réussi, mais les tests fournis par l’auteur échouent sur cette machine.',
      remedy: R('nocheck', 'Installer sans les tests', 'Recompile sans lancer les tests du paquet (makepkg --nocheck).'),
    };
  }
  if (/did not pass the validity check|one or more files (?:did|do) not|bad patch|patch .* failed|hunk .* failed|cannot find .*\.patch/i.test(text)) {
    return {
      title: 'Sources périmées ou abîmées', detail: 'Les fichiers téléchargés ne correspondent pas à ceux attendus par la recette du paquet.',
      remedy: R('rebuild', 'Repartir de zéro', 'Supprime les sources déjà téléchargées de ce paquet, les reprend et recompile.'),
    };
  }
  if (NETWORK.test(text)) return { title: 'Problème de téléchargement', detail: lastError(text), remedy: R('retry', 'Réessayer', 'Relance le téléchargement et la compilation.') };
  if (/no space left on device|exists in filesystem|are in conflict|unable to lock database/i.test(text)) return diagnosePacman(text, ctx);
  if (/failure occurred in (?:build|prepare|package)\(\)/i.test(text)) {
    return {
      title: 'La compilation a échoué', detail: lastError(text),
      remedy: R('rebuild', 'Recompiler de zéro', 'Supprime les restes de compilation de ce paquet et recommence. Si ça échoue encore, la recette de l’AUR est probablement cassée.'),
    };
  }
  return { title: 'Paquet AUR en échec', detail: lastError(text) || 'Aucun détail donné.', remedy: R('retry', 'Réessayer', 'Relance la compilation de ce paquet.') };
}

function diagnoseFlatpak(text: string): Omit<Problem, 'source' | 'packages'> {
  if (/corrupt|missing object|checksum|repair|invalid (?:commit|object)/i.test(text)) {
    return { title: 'Installation Flatpak abîmée', detail: lastError(text), remedy: R('flatpak-repair', 'Réparer Flatpak', 'Vérifie et répare les fichiers de Flatpak (flatpak repair), puis reprend.') };
  }
  return { title: 'Mise à jour Flatpak en échec', detail: lastError(text) || 'Aucun détail donné.', remedy: R('retry', 'Réessayer', 'Relance cette mise à jour.') };
}

/** Explique un échec. « Réessayer » est appliqué d'office une fois ; ensuite il est proposé, pour ne jamais tourner en rond. */
export function diagnose(source: PkgSource, output: string, ctx: DiagnoseContext): Problem {
  const text = stripAnsi(output);
  const p = source === 'pacman' ? diagnosePacman(text, ctx) : source === 'aur' ? diagnoseAur(text, ctx) : diagnoseFlatpak(text);
  const again = p.remedy !== null && ctx.tried.has(p.remedy.id);
  const remedy = again ? (p.remedy!.id === 'retry' ? { ...p.remedy!, auto: false } : null) : p.remedy;
  return { source, packages: ctx.packages, ...p, remedy };
}
