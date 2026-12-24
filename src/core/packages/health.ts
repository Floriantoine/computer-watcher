// Onglet « Santé » de la page Paquets : lecture des outils et explication de ce qui est cassé. Aucun droit administrateur.
import { isPkgName } from './parse';

export type HealthKind = 'deps' | 'files' | 'libs' | 'service' | 'config';
/** install : dépendance manquante ; reinstall : fichiers effacés ; drop : retirer (rien n'en dépend) ; update : une mise à jour l'attend déjà. */
export type HealthAction = 'install' | 'reinstall' | 'drop' | 'update';
export interface HealthItem {
  id: string;
  kind: HealthKind;
  title: string;
  detail: string;
  action: HealthAction | null;
  /** Paquet visé par l'action. */
  pkg: string | null;
  /** Réparation sans perte, cochée d'office ; un retrait se décide. */
  safe: boolean;
}
export interface HealthReport {
  at: number;
  /** Ce qui a vraiment été examiné. */
  checked: { packages: number; foreign: number; services: boolean };
  items: HealthItem[];
  /** Examens impossibles, et pourquoi. */
  skipped: string[];
}
export interface RepairOutcome { done: boolean; fixed: number; message: string | null }

const some = (l: readonly string[], n = 3) => l.slice(0, n).join(', ') + (l.length > n ? ` et ${l.length - n} autre${l.length - n > 1 ? 's' : ''}` : '');

/** `pacman -Dk` : « error: missing 'x>=2' dependency for 'y' ». */
export function depsItems(text: string): HealthItem[] {
  const by = new Map<string, Set<string>>();
  for (const m of text.matchAll(/missing '([^']+)' dependency for '([^']+)'/g)) by.set(m[1]!, (by.get(m[1]!) ?? new Set()).add(m[2]!));
  return [...by].map(([dep, who]) => {
    const pkg = dep.split(/[<>=]/)[0]!;
    const ok = isPkgName(pkg);
    return { id: `deps:${dep}`, kind: 'deps', title: `Il manque ${dep}`, detail: `${some([...who])} en ${who.size > 1 ? 'ont' : 'a'} besoin pour fonctionner.`, action: ok ? 'install' : null, pkg: ok ? pkg : null, safe: true };
  });
}

/** `pacman -Qk` : « warning: paquet: /chemin (No such file or directory) ». `foreign` : paquets absents des dépôts, non réinstallables par pacman. */
export function filesItems(text: string, foreign: ReadonlySet<string>): HealthItem[] {
  const by = new Map<string, string[]>();
  for (const m of text.matchAll(/^warning: ([^:\s]+): (\/.*) \(No such file or directory\)$/gm)) by.set(m[1]!, [...(by.get(m[1]!) ?? []), m[2]!]);
  return [...by].filter(([p]) => isPkgName(p)).map(([pkg, files]) => {
    const own = !foreign.has(pkg);
    return {
      id: `files:${pkg}`, kind: 'files', title: `${pkg} est incomplet`, pkg, safe: true, action: own ? 'reinstall' : null,
      detail: `Fichier${files.length > 1 ? 's' : ''} effacé${files.length > 1 ? 's' : ''} : ${some(files)}.${own ? '' : ' Ce paquet ne vient pas des dépôts : réinstalle-le avec yay ou paru.'}`,
    };
  });
}

export interface NeededBy { file: string; needs: string[]; paths: string[] }
/** `readelf -d` de plusieurs fichiers : bibliothèques demandées et dossiers de recherche propres au programme. */
export function parseNeeded(text: string, only?: string): NeededBy[] {
  const out: NeededBy[] = only ? [{ file: only, needs: [], paths: [] }] : [];
  for (const l of text.split('\n')) {
    if (l.startsWith('File: ')) out.push({ file: l.slice(6), needs: [], paths: [] });
    const m = l.match(/\((NEEDED|RUNPATH|RPATH)\).*\[(.*)\]/);
    const cur = out.at(-1);
    if (!m || !cur) continue;
    if (m[1] === 'NEEDED') cur.needs.push(m[2]!);
    else cur.paths.push(...m[2]!.split(':').filter((p) => p.startsWith('/')));
  }
  return out;
}
export const parseLdconfig = (text: string): Set<string> => new Set([...text.matchAll(/^\s+(\S+) \(/gm)].map((m) => m[1]!));

export interface ForeignPkg { name: string; missing: string[]; required: boolean; explicit: boolean; hasUpdate: boolean }
/** Paquets hors dépôts dont une bibliothèque a disparu : typiquement compilés contre une version que le système n'a plus. */
export function libsItems(pkgs: readonly ForeignPkg[]): HealthItem[] {
  return pkgs.filter((p) => p.missing.length).map((p) => {
    const unused = !p.required && !p.explicit;
    const action = p.hasUpdate && !unused ? 'update' : p.required ? null : 'drop';
    const next = unused ? 'Plus aucun paquet ne s’en sert : mieux vaut le retirer.' : { update: 'Sa mise à jour le recompile : elle t’attend dans l’onglet Mises à jour.', drop: 'Aucun autre paquet n’en dépend : retire-le si tu ne t’en sers plus.', none: 'D’autres paquets en dépendent : recompile-le avec yay ou paru.' }[action ?? 'none'];
    return {
      id: `libs:${p.name}`, kind: 'libs', title: `${p.name} ne peut plus marcher normalement`, action, pkg: p.name, safe: false,
      detail: `Il cherche ${some(p.missing)}, que le système n’a plus. ${next}`,
    };
  });
}

/** Causes connues d'après le code de fin du service. */
const EXIT_HINTS: { unit?: RegExp; code: number; text: string }[] = [
  { unit: /^mongod?b?\.service$/, code: 62, text: 'Ses données viennent d’une version trop ancienne pour le MongoDB installé. Si tu ne t’en sers plus, désactive-le ; sinon, il faut passer par les versions intermédiaires.' },
  { code: 203, text: 'Le programme à lancer est introuvable.' },
];
export interface FailedUnit { unit: string; user: boolean; description: string; status: number }
export const serviceItems = (units: readonly FailedUnit[]): HealthItem[] => units.map((u) => ({
  id: `service:${u.user ? 'user:' : ''}${u.unit}`, kind: 'service', title: `${u.unit.replace(/\.service$/, '')} n’a pas démarré`, action: null, pkg: null, safe: false,
  detail: `${u.description && u.description !== u.unit ? `${u.description}. ` : ''}${EXIT_HINTS.find((h) => h.code === u.status && (h.unit?.test(u.unit) ?? true))?.text ?? `Pour voir pourquoi : journalctl ${u.user ? '--user ' : ''}-b -u ${u.unit}`}`,
}));

export const configItems = (files: readonly string[]): HealthItem[] => (files.length ? [{
  id: 'config', kind: 'config', title: `${files.length} fichier${files.length > 1 ? 's' : ''} de configuration à comparer`, action: null, pkg: null, safe: false,
  detail: `Une mise à jour a déposé sa nouvelle version à côté de la tienne : ${some(files, 6)}. Rien ne presse : ta configuration actuelle continue de servir.`,
}] : []);

/** Vrais problèmes, sans les fichiers de configuration, qui sont un rappel. */
export const healthCount = (r: HealthReport | null) => r?.items.filter((i) => i.kind !== 'config').length ?? 0;

export interface RepairPlan { reinstall: string[]; install: string[]; drop: { targets: string[]; packages: { name: string; sizeKB: number }[] } | null }
export function repairConfirmation(p: RepairPlan, size: string): { message: string; detail: string; confirm: string } {
  const n = p.reinstall.length + p.install.length + (p.drop?.targets.length ?? 0);
  const more = p.drop?.packages.map((x) => x.name).filter((x) => !p.drop!.targets.includes(x)) ?? [];
  return {
    message: n > 1 ? `Réparer ${n} problèmes ?` : 'Réparer ce problème ?', confirm: 'Réparer',
    detail: [
      ...(p.reinstall.length ? [`Réinstaller : ${p.reinstall.join(', ')}.`] : []),
      ...(p.install.length ? [`Installer ce qui manque : ${p.install.join(', ')}.`] : []),
      ...(p.drop ? [`Retirer (≈ ${size}) : ${p.drop.targets.join(', ')}${more.length ? `, et ce qui ne servait qu’à eux : ${more.join(', ')}` : ''}.`] : []),
      'Le mot de passe administrateur est demandé une seule fois.',
    ].join('\n\n'),
  };
}
