// De la demande du renderer au plan exécuté par le main : validation, solutions des blocages, texte de la confirmation.
import { assumeArg, isPkgName } from './parse';
import type { Blocker, BlockerSolution, DropPlan, PackagesCheck, PackagesRequest, PkgSource, PkgUpdate, SnapshotTool, SolutionKind } from './types';

const MAX_ITEMS = 5000;
export const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_ITEMS && v.every((x) => typeof x === 'string' && x.length <= 320);
const KINDS: readonly SolutionKind[] = ['remove', 'bridge', 'replace'];

export function isPackagesRequest(v: unknown): v is PackagesRequest {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (r.pacman !== 'all' && !isIds(r.pacman)) return false;
  if (!isIds(r.aur) || !isIds(r.flatpak) || typeof r.snapshot !== 'boolean') return false;
  const s = r.solutions;
  return typeof s === 'object' && s !== null && !Array.isArray(s) && Object.entries(s).every(([k, x]) => isPkgName(k) && (KINDS as readonly unknown[]).includes(x));
}

/** Solution présélectionnée : la moins risquée (retrait sans conséquence, sinon garder et mettre à jour, sinon rien d'office). */
export function recommended(b: Blocker): BlockerSolution | null {
  return b.solutions.find((s) => s.kind === 'remove' && s.harmless) ?? b.solutions.find((s) => s.kind === 'bridge') ?? b.solutions.find((s) => s.kind === 'replace') ?? null;
}

/** Proposés d'office par « Tout mettre à jour » : tout, sauf les orphelins de l'AUR (compilation inutile). */
export const checkedByDefault = (u: PkgUpdate) => !u.orphan;

export interface Plan {
  /** Mise à jour complète du système, ou liste de paquets officiels, ou rien. */
  system: boolean;
  official: PkgUpdate[];
  aur: PkgUpdate[];
  flatpak: PkgUpdate[];
  /** `--assume-installed` : dépendances tenues pour présentes pendant la transaction. */
  assume: string[];
  /** Paquets retirés après la mise à jour. */
  removeTargets: string[];
  removed: string[];
  /** Conflits où pacman remplace l'ancien paquet. */
  replace: boolean;
  /** Instantané à prendre avant d'installer (null : non demandé, aucun outil, ou déjà fait par un crochet de pacman). */
  snapshot: SnapshotTool | null;
  /** Un crochet de pacman en prendra un. */
  hookSnapshot: SnapshotTool | null;
  /** Onglet « Noyaux » : paquets installés et retirés d'un seul ordre ; `names` : les noyaux eux-mêmes, pour le bilan. */
  kernels?: { add: string[]; drop: string[]; names: string[] };
}

/** Demande + dernière vérification → plan ; un identifiant inconnu ou un blocage sans solution est refusé. */
export function buildPlan(req: PackagesRequest, check: PackagesCheck): { ok: true; plan: Plan } | { ok: false; error: string } {
  const pick = (source: PkgSource, ids: readonly string[]) => {
    const known = new Map(check.sources[source].updates.map((u) => [u.id, u]));
    return [...new Set(ids)].map((id) => known.get(id));
  };
  const system = req.pacman === 'all' && check.sources.pacman.updates.length > 0;
  const official = req.pacman === 'all' ? check.sources.pacman.updates : pick('pacman', req.pacman);
  let aur = pick('aur', req.aur);
  const flatpak = pick('flatpak', req.flatpak);
  if ([...official, ...aur, ...flatpak].includes(undefined)) return { ok: false, error: 'La liste des mises à jour a changé : actualise la vérification.' };

  const assume = new Set<string>();
  const removeTargets = new Set<string>();
  const removed = new Set<string>();
  let replace = false;
  if (system) {
    if (check.preflight?.problem) return { ok: false, error: `pacman refuserait la mise à jour : ${check.preflight.problem}` };
    for (const b of check.preflight?.blockers ?? []) {
      const kind = req.solutions[b.pkg] ?? recommended(b)?.kind;
      const s = b.solutions.find((x) => x.kind === kind);
      if (!s) return { ok: false, error: `Choisis une solution pour « ${b.pkg} », qui bloque la mise à jour.` };
      if (s.kind === 'replace') {
        replace = true;
        for (const p of s.packages) removed.add(p);
        continue;
      }
      for (const n of b.needs) {
        const a = assumeArg(n);
        if (a) assume.add(a);
      }
      if (s.kind === 'remove') {
        for (const t of s.targets) removeTargets.add(t);
        for (const p of s.packages) removed.add(p);
      } else {
        const u = check.sources.aur.updates.find((x) => x.id === b.pkg);
        if (u && !aur.includes(u)) aur = [...aur, u];
      }
    }
  }
  return {
    ok: true,
    plan: {
      system, official: official as PkgUpdate[], aur: (aur as PkgUpdate[]).filter((u) => !removed.has(u.name)), flatpak: flatpak as PkgUpdate[],
      assume: [...assume], removeTargets: [...removeTargets], removed: [...removed], replace,
      snapshot: official.length && req.snapshot && check.snapshot && !check.snapshot.auto ? check.snapshot.tool : null,
      hookSnapshot: official.length && check.snapshot?.auto ? check.snapshot.tool : null,
    },
  };
}

/** Une session administrateur est-elle nécessaire ? (Flatpak de l'utilisateur : non.) */
export const needsRoot = (p: Plan) => !!p.kernels || p.official.length > 0 || p.aur.length > 0 || p.flatpak.some((u) => u.installation === 'system');
export const planSize = (p: Plan) => p.official.length + p.aur.length + p.flatpak.length;

const list = (names: string[], max = 6) => `${names.slice(0, max).join(', ')}${names.length > max ? ` et ${names.length - max} autre${names.length - max > 1 ? 's' : ''}` : ''}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

export const SNAPSHOT_LABELS: Record<SnapshotTool, string> = { timeshift: 'Timeshift', snapper: 'Snapper' };

/** Confirmation du retrait de paquets inutilisés : la liste entière, dépendances comprises. */
export function dropConfirmation(p: DropPlan, size: string): { message: string; detail: string; confirm: string } {
  const more = p.packages.map((x) => x.name).filter((n) => !p.targets.includes(n));
  const n = p.packages.length;
  return {
    message: n === 1 ? `Retirer ${p.packages[0]!.name} ?` : `Retirer ${n} paquets ?`,
    detail: [
      `Plus aucun paquet installé ne s’en sert : ${p.targets.join(', ')}.`,
      ...(more.length ? [`Partent avec eux, parce qu’ils ne servaient qu’à eux : ${more.join(', ')}.`] : []),
      `Place libérée : ≈ ${size}. Tes fichiers personnels ne sont pas touchés, et un paquet retiré peut être réinstallé.`,
      'Le mot de passe administrateur est demandé une seule fois.',
    ].join('\n\n'),
    confirm: 'Retirer',
  };
}

/** Texte de la confirmation native : tout ce qui va changer, retraits compris. */
export function planConfirmation(p: Plan): { message: string; detail: string; confirm: string } {
  const heavy = p.aur.filter((u) => u.heavy).map((u) => u.name);
  const parts: string[] = [];
  if (p.system) parts.push(`Système : ${plural(p.official.length, 'paquet')} (pacman -Syu).`);
  else if (p.official.length) {
    parts.push(
      `Paquets officiels : ${list(p.official.map((u) => u.name))}.`,
      'Attention : mettre à jour un paquet officiel sans le reste du système est déconseillé sur Arch, Manjaro et CachyOS (mise à jour partielle).',
    );
  }
  if (p.aur.length) parts.push(`AUR : ${plural(p.aur.length, 'paquet')} à compiler ou reconditionner (${list(p.aur.map((u) => u.name))}).`);
  if (heavy.length) parts.push(`Compilation de plusieurs heures : ${list(heavy)}.`);
  if (p.flatpak.length) parts.push(`Flatpak : ${plural(p.flatpak.length, 'élément')}.`);
  if (p.removed.length) parts.push(`${p.replace && !p.removeTargets.length ? 'Paquets remplacés' : 'Paquets retirés'} parce qu’ils bloquent la mise à jour : ${list(p.removed, 12)}.`);
  const snap = p.snapshot ?? p.hookSnapshot;
  if (snap) parts.push(`Un instantané ${SNAPSHOT_LABELS[snap]} est pris juste avant l’installation.`);
  if (needsRoot(p)) parts.push('Le mot de passe administrateur est demandé une seule fois, au début.');
  const n = planSize(p);
  return { message: n === 1 ? `Mettre à jour ${[...p.official, ...p.aur, ...p.flatpak][0]!.label} ?` : `Mettre à jour ${n} éléments ?`, detail: parts.join('\n\n'), confirm: 'Mettre à jour' };
}
