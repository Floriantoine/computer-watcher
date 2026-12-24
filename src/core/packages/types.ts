// Page Paquets : mises à jour du système (dépôts officiels, AUR, Flatpak). Types partagés par le main, le preload et le
// renderer ; aucune dépendance à Electron.

import type { HealthReport } from './health';
import type { KernelReport } from './kernels';

/** Sources, dans l'ordre d'exécution : le système d'abord (l'AUR se compile contre lui), Flatpak en dernier (indépendant). */
export const PKG_SOURCES = ['pacman', 'aur', 'flatpak'] as const;
export type PkgSource = (typeof PKG_SOURCES)[number];
export const isPkgSource = (v: unknown): v is PkgSource => typeof v === 'string' && (PKG_SOURCES as readonly string[]).includes(v);

export type AurHelper = 'yay' | 'paru';

export interface PkgUpdate {
  /** Unique dans sa source : nom du paquet, ou « installation:ref » pour Flatpak. */
  id: string;
  name: string;
  label: string;
  from: string | null;
  to: string | null;
  /** Taille du téléchargement (null : inconnue). */
  sizeKB: number | null;
  repo: string | null;
  /** Installé comme dépendance et plus requis par rien : le mettre à jour (souvent le recompiler) ne sert à rien. */
  orphan?: true;
  /** AUR : compilation de plusieurs heures, typiquement. */
  heavy?: true;
  /** Flatpak. */
  runtime?: true;
  installation?: 'system' | 'user';
  ref?: string;
}

export interface SourceState {
  source: PkgSource;
  /** Raison d'indisponibilité (outil absent), ou null. */
  unavailable: string | null;
  /** Vérification en échec (réseau…), ou null. */
  error: string | null;
  updates: PkgUpdate[];
}

/**
 * Solution d'un blocage : retirer le paquet qui bloque ; le garder et le mettre à jour juste après depuis l'AUR ; ou, pour deux
 * paquets en conflit, laisser pacman remplacer l'ancien par le nouveau.
 */
export type SolutionKind = 'remove' | 'bridge' | 'replace';
export interface BlockerSolution {
  kind: SolutionKind;
  /** remove, replace : tous les paquets retirés (celui qui bloque, ce qui en dépend, les dépendances devenues inutiles). */
  packages: string[];
  /** remove : cibles données à `pacman -Rs`. */
  targets: string[];
  /** remove : rien d'installé n'en a besoin et personne ne les a demandés. */
  harmless: boolean;
}

/** Paquet installé qui empêche la mise à jour du système (exige l'ancienne version d'un paquet mis à jour). */
export interface Blocker {
  /** Paquet installé qui bloque. */
  pkg: string;
  /** Ce qu'il exige, tel que pacman l'écrit : « audit=4.2.1 ». */
  needs: string[];
  /** Paquets officiels dont la mise à jour est bloquée : « audit (4.2.2-1) ». */
  causes: string[];
  solutions: BlockerSolution[];
}

/** Simulation de `pacman -Su` avant de demander quoi que ce soit. */
export interface Preflight {
  /** La transaction passe, une fois les blocages résolus. */
  ok: boolean;
  packages: number;
  downloadKB: number;
  blockers: Blocker[];
  /** Blocage que l'app ne sait pas résoudre : message de pacman. */
  problem: string | null;
}

export type SnapshotTool = 'timeshift' | 'snapper';
export interface PackagesCheck {
  at: number;
  helper: AurHelper | null;
  sources: Record<PkgSource, SourceState>;
  preflight: Preflight | null;
  /** Outil d'instantané utilisable ; `auto` : un crochet de pacman le lance déjà à chaque mise à jour. */
  snapshot: { tool: SnapshotTool; auto: boolean } | null;
}

/**
 * Demande de mise à jour. `pacman: 'all'` : mise à jour complète du système (`-Syu`), la seule prise en charge par Arch ;
 * une liste : ces paquets seulement (mise à jour partielle, signalée dans la confirmation).
 */
export interface PackagesRequest {
  pacman: 'all' | string[];
  aur: string[];
  flatpak: string[];
  solutions: Record<string, SolutionKind>;
  /** Instantané du système avant d'installer. */
  snapshot: boolean;
}

export type RunOutcome = 'done' | 'partial' | 'failed' | 'cancelled';
export interface SourceResult {
  source: PkgSource;
  ok: string[];
  failed: { name: string; reason: string }[];
  /** Source non lancée, et pourquoi. */
  skipped: string | null;
}
export interface RunSummary {
  at: number;
  durationMs: number;
  outcome: RunOutcome;
  results: SourceResult[];
  removed: string[];
  fixes: Fix[];
  /** Le noyau en cours n'a plus ses modules sur le disque. */
  reboot: boolean;
  /** Ce qui a raté à côté d'une installation réussie. */
  warnings: RunWarning[];
  /** Fichiers de configuration à fusionner (.pacnew). */
  pacnew: string[];
  /** Instantané pris avant l'installation (nom ou numéro), ou null. */
  snapshot: string | null;
  downloadedKB: number;
  /** Passage de l'onglet « Noyaux » : ce qui a vraiment changé. */
  kernels?: { added: string[]; dropped: string[] };
  /** Erreur générale (session refusée…), ou null. */
  message: string | null;
  logPath: string | null;
}

/** `calm` : sans conséquence, d'après ce qui s'est déjà passé sur cet ordinateur. */
export interface RunWarning { title: string; detail: string; calm: boolean }

/** Correctif que l'app sait tenter elle-même après un échec. */
export type RemedyId =
  | 'retry' | 'solve' | 'no-snapshot' | 'keyring' | 'refresh-db' | 'mirrors' | 'clean-cache' | 'overwrite' | 'replace' | 'nocheck' | 'rebuild' | 'import-key' | 'flatpak-repair';
export interface Remedy {
  id: RemedyId;
  label: string;
  /** Ce qui va être fait, en clair. */
  detail: string;
  /** Fichiers, clés ou paquets visés (validés par le diagnostic). */
  args: string[];
  /** Sans danger : appliqué d'office. Sinon (retirer un paquet voulu, écraser un fichier, faire confiance à une clé) : demandé. */
  auto: boolean;
}
/** Correctif tenté pendant la mise à jour, pour le bilan. */
export interface Fix { source: PkgSource; label: string; packages: string[]; auto: boolean; ok: boolean }
/** Échec d'une étape, expliqué ; `remedy` null : rien d'automatique à proposer. */
export interface Problem {
  source: PkgSource;
  title: string;
  detail: string;
  packages: string[];
  remedy: Remedy | null;
}

/** Retrait de paquets inutilisés, simulé par pacman : `packages` compte aussi les dépendances qui ne servaient qu'à eux. */
export interface DropPlan { targets: string[]; packages: { name: string; sizeKB: number }[] }
export type DropOutcome = { done: true; removed: string[]; sizeKB: number } | { done: false; message: string | null };

export type PackagesPhase = 'idle' | 'checking' | 'auth' | 'running' | 'removing' | 'repairing';
export interface PackagesView {
  phase: PackagesPhase;
  /** Échec en attente d'une réponse (corriger ou passer) : la mise à jour est en pause. */
  problem: Problem | null;
  /** Correctif en cours, en clair. */
  fixing: string | null;
  check: PackagesCheck | null;
  last: RunSummary | null;
  /** Dernier examen de santé (après chaque vérification). */
  health: HealthReport | null;
  /** Noyaux installés et offerts (après chaque vérification). */
  kernels: KernelReport | null;
}

export interface ConsoleLine { source: PkgSource; text: string }

export type ApplyOutcome = { started: true } | { started: false; message: string | null };
