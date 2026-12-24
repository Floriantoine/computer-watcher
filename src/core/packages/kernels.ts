// Onglet « Noyaux » de la page Paquets : quels noyaux sont installés ou offerts, ce qui va avec chacun, ce qui protège le
// démarrage. Rien ne dépend des noms d'une distribution : un noyau installé est le paquet qui possède son « vmlinuz », ses
// compagnons (en-têtes, modules) ceux qui ont des fichiers dans le même dossier de modules. Fonctions pures.
import { parseSize } from './parse';
import type { PkgUpdate } from './types';

/** lts : longue durée ; test : version d'essai ; rt : temps réel ; gone : absent des dépôts, donc plus mis à jour. */
export type KernelTag = 'lts' | 'test' | 'rt' | 'gone';
export interface KernelItem {
  pkg: string;
  version: string;
  running: boolean;
  tags: KernelTag[];
  /** Lui et ce qui va avec : ce qui partirait (installé) ou serait installé (offert). */
  packages: string[];
  /** Offert : modules du noyau actuel qui n'existent pas pour celui-ci. */
  missing: string[];
  /** Place occupée (installé) ou téléchargement (offert). */
  sizeKB: number | null;
  /** Installé : pourquoi il ne peut pas être retiré, ou null. */
  locked: string | null;
}
/** GRUB : menu caché ou non ; `newest` : il démarre toujours sur le noyau le plus récent. Null : autre chargeur. */
export interface BootMenu { hidden: boolean; newest: boolean }
export interface KernelReport {
  at: number;
  running: { release: string; pkg: string | null };
  installed: KernelItem[];
  offered: KernelItem[];
  boot: BootMenu | null;
}

/** Séries suivies plusieurs années (kernel.org), quand le nom du paquet ne le dit pas. */
const LTS_SERIES: ReadonlySet<string> = new Set(['5.4', '5.10', '5.15', '6.1', '6.6', '6.12', '6.18']);
export const kernelSeries = (version: string) => version.match(/^(?:\d+:)?(\d+\.\d+)/)?.[1] ?? '';
export function kernelTags(pkg: string, version: string): KernelTag[] {
  const test = /\d[._]?rc\d/i.test(version) || /-(rc|mainline)(-|$)/.test(pkg);
  return [
    ...(!test && (/-lts(-|$)/.test(pkg) || LTS_SERIES.has(kernelSeries(version))) ? ['lts' as const] : []),
    ...(test ? ['test' as const] : []),
    ...(/-rt(-|$)/.test(pkg) ? ['rt' as const] : []),
  ];
}

/** Du plus récent au plus ancien ; une version d'essai passe avant la version finale du même numéro. */
export function compareKernels(a: { pkg: string; version: string }, b: { pkg: string; version: string }): number {
  const n = (v: string) => (v.replace(/^\d+:/, '').match(/^[\d.]+/)?.[0] ?? '').split('.').filter(Boolean).map(Number);
  const [x, y] = [n(a.version), n(b.version)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  const rc = (v: string) => Number(v.match(/rc(\d+)/i)?.[1] ?? Infinity);
  return rc(a.version) !== rc(b.version) ? (rc(b.version) > rc(a.version) ? 1 : -1) : a.pkg.localeCompare(b.pkg);
}

/** Noyaux d'une liste de paquets : chaque noyau est accompagné de ses en-têtes (« X » et « X-headers »). */
export function kernelNames(names: ReadonlySet<string>): string[] {
  return [...names].filter((n) => /^linux/.test(n) && !/-(headers|meta|docs)$/.test(n) && names.has(`${n}-headers`));
}

/** Même compagnon pour un autre noyau : « linux73-zfs » → « linux612-zfs », « nvidia-open » → « nvidia-open-lts » ; null : absent. */
export function twin(companion: string, from: string, to: string, offered: ReadonlySet<string>): string | null {
  const tail = (k: string) => k.replace(/^linux/, '');
  const base = tail(from) && companion.endsWith(tail(from)) ? companion.slice(0, -tail(from).length) : companion;
  const names = companion.startsWith(`${from}-`) ? [`${to}${companion.slice(from.length)}`] : [`${base}${tail(to)}`];
  return names.find((n) => n !== companion && offered.has(n)) ?? null;
}

/** Noyau trouvé sur le disque : version de ses modules, son paquet, et tous ceux qui ont des fichiers avec lui. */
export interface FoundKernel { release: string; pkg: string; packages: string[] }

/** Noyaux offerts et pas encore installés, avec les mêmes compagnons que le noyau de référence (celui en marche, sinon le premier). */
export function kernelOffers(found: readonly FoundKernel[], release: string, offered: ReadonlySet<string>): { pkg: string; packages: string[]; missing: string[] }[] {
  const have = new Set(found.map((f) => f.pkg));
  const ref = found.find((f) => f.release === release) ?? found[0];
  const others = ref?.packages.filter((p) => p !== ref.pkg) ?? [];
  return kernelNames(offered).filter((k) => !have.has(k)).map((pkg) => {
    const pairs = others.map((c) => [c, twin(c, ref!.pkg, pkg, offered)] as const);
    return { pkg, packages: [pkg, ...pairs.flatMap(([, t]) => (t ? [t] : []))], missing: pairs.filter(([, t]) => !t).map(([c]) => short(c, ref!.pkg)) };
  });
}
/** « linux73-virtualbox-host-modules » → « virtualbox-host-modules » ; les en-têtes en français. */
export function short(companion: string, kernel: string): string {
  const s = companion.startsWith(`${kernel}-`) ? companion.slice(kernel.length + 1) : companion;
  return s === 'headers' ? 'en-têtes' : s;
}

const META = /^linux.*-meta$/;
function lockReason(f: FoundKernel, running: string | null, by: readonly string[]): string | null {
  if (f.pkg === running) return 'C’est le noyau en marche : démarre sur un autre pour pouvoir le retirer.';
  if (!running) return 'Le noyau en marche vient d’être mis à jour : redémarre d’abord.';
  if (!by.length) return null;
  return by.some((n) => META.test(n))
    ? `Gardé par ${by.filter((n) => META.test(n)).join(', ')}, qui installe d’office le noyau conseillé par ta distribution.`
    : `Requis par ${by.join(', ')}.`;
}

export interface KernelFacts {
  at: number;
  release: string;
  found: readonly FoundKernel[];
  /** Paquets installés concernés : version et taille. */
  versions: ReadonlyMap<string, string>;
  sizes: ReadonlyMap<string, string>;
  /** Par noyau, les paquets que son retrait casserait, d'après une simulation de pacman (un autre noyau peut les satisfaire). */
  neededBy: ReadonlyMap<string, readonly string[]>;
  /** Dépôts : nom → version, et taille à télécharger. */
  offered: ReadonlyMap<string, string>;
  downloads: ReadonlyMap<string, string>;
  boot: BootMenu | null;
}
const total = (names: readonly string[], sizes: ReadonlyMap<string, string>): number | null => {
  const b = names.map((n) => parseSize(sizes.get(n) ?? ''));
  return b.some((x) => x === null) ? null : Math.round(b.reduce((s: number, x) => s + x!, 0) / 1024);
};
export function kernelReport(f: KernelFacts): KernelReport {
  const names = new Set(f.offered.keys());
  const running = f.found.find((k) => k.release === f.release)?.pkg ?? null;
  const installed = f.found.map((k): KernelItem => {
    const version = f.versions.get(k.pkg) ?? k.release;
    const tags: KernelTag[] = [...kernelTags(k.pkg, version), ...(names.size && !names.has(k.pkg) ? ['gone' as const] : [])];
    return { pkg: k.pkg, version, running: k.pkg === running, tags, packages: k.packages, missing: [], sizeKB: total(k.packages, f.sizes), locked: lockReason(k, running, f.neededBy.get(k.pkg) ?? []) };
  });
  const offered = kernelOffers(f.found, f.release, names).map((k): KernelItem => {
    const version = f.offered.get(k.pkg)!;
    return { ...k, version, running: false, tags: kernelTags(k.pkg, version), sizeKB: total(k.packages, f.downloads), locked: null };
  });
  return { at: f.at, running: { release: f.release, pkg: running }, installed: installed.sort(compareKernels), offered: offered.sort(compareKernels), boot: f.boot };
}

/** /etc/default/grub et grubenv : menu caché, et choix du plus récent (aucune entrée retenue). */
export function parseGrub(defaults: string, env: string): BootMenu {
  const get = (k: string) => defaults.match(new RegExp(`^\\s*${k}=["']?([^"'\\n#]*)`, 'm'))?.[1]?.trim() ?? '';
  const pick = get('GRUB_DEFAULT') || '0';
  return { hidden: get('GRUB_TIMEOUT_STYLE') === 'hidden' || get('GRUB_TIMEOUT') === '0', newest: pick === '0' || (pick === 'saved' && !/^saved_entry=./m.test(env)) };
}

/** Changement demandé, vérifié contre le dernier relevé et simulé par pacman. */
export interface KernelPlan {
  add: KernelItem[];
  drop: KernelItem[];
  /** Tout ce que pacman installerait, dépendances comprises. */
  items: PkgUpdate[];
  notes: string[];
}
/** Demande → noyaux visés ; un texte : pourquoi c'est refusé. */
export function pickKernels(r: KernelReport | null, add: readonly string[], drop: readonly string[]): { add: KernelItem[]; drop: KernelItem[] } | string {
  const a = [...new Set(add)].map((p) => r?.offered.find((k) => k.pkg === p));
  const d = [...new Set(drop)].map((p) => r?.installed.find((k) => k.pkg === p));
  if (!r || a.includes(undefined) || d.includes(undefined)) return 'La liste des noyaux a changé : actualise la vérification.';
  const locked = d.find((k) => k!.locked);
  if (locked) return `${locked.pkg} ne peut pas être retiré. ${locked.locked}`;
  return { add: a as KernelItem[], drop: d as KernelItem[] };
}

/** Ce qu'il faut savoir avant de dire oui. */
export function kernelNotes(r: KernelReport, add: readonly KernelItem[], drop: readonly KernelItem[]): string[] {
  const gone = new Set(drop.map((k) => k.pkg));
  const after = [...r.installed.filter((k) => !gone.has(k.pkg)), ...add].sort(compareKernels);
  const out: string[] = [];
  for (const k of add) {
    if (k.tags.includes('test')) out.push(`${k.pkg} est une version d’essai : elle peut être instable.`);
    const gpu = k.missing.filter((m) => /nvidia/.test(m));
    const rest = k.missing.filter((m) => !/nvidia/.test(m));
    if (gpu.length) out.push(`Attention : ton pilote NVIDIA (${gpu.join(', ')}) n’existe pas pour ${k.pkg}. L’écran pourrait rester noir sur ce noyau.`);
    if (rest.length) out.push(`Pas offert pour ${k.pkg} : ${rest.join(', ')}. Ce qui s’en sert ne marchera pas sur ce noyau.`);
  }
  if (drop.length && after.length === 1) out.push(`Il ne restera que ${after[0]!.pkg} : aucun noyau de secours si une mise à jour tourne mal.`);
  // GRUB ne classe par numéro que des noms qui portent ce numéro (Manjaro)
  const next = after[0];
  if (add.length && r.boot?.newest && next && after.every((k) => /^linux\d/.test(k.pkg))) {
    out.push(add.includes(next) ? `Au prochain démarrage, ton ordinateur prendra ${next.pkg}, le plus récent.` : `Au démarrage, ton ordinateur continuera de prendre ${next.pkg}, le plus récent. ${bootHint(r.boot)}`);
  }
  return out;
}
/** Comment choisir un autre noyau au démarrage. */
export const bootHint = (b: BootMenu | null): string => (b
  ? `Pour en choisir un autre : ${b.hidden ? 'appuie sur Échap (ou garde Maj enfoncée) juste après l’allumage' : 'attends le menu de démarrage'}, puis « Options avancées ».`
  : 'Pour en choisir un autre : passe par le menu de démarrage, juste après l’allumage.');

const names = (l: readonly KernelItem[]) => l.map((k) => k.pkg).join(', ');
export function kernelConfirmation(p: KernelPlan, sizes: { download: string; freed: string }): { message: string; detail: string; confirm: string } {
  const n = p.add.length + p.drop.length;
  const extra = p.items.map((u) => u.name).filter((x) => !p.add.some((k) => k.pkg === x));
  const gone = p.drop.flatMap((k) => k.packages).filter((x) => !p.drop.some((k) => k.pkg === x));
  return {
    message: n > 1 ? `Appliquer ${n} changements de noyau ?` : p.add.length ? `Installer ${names(p.add)} ?` : `Retirer ${names(p.drop)} ?`,
    confirm: n > 1 && p.add.length && p.drop.length ? 'Appliquer' : p.add.length ? 'Installer' : 'Retirer',
    detail: [
      ...(p.add.length ? [`Installer (≈ ${sizes.download} à télécharger) : ${p.add.map((k) => `${k.pkg} ${k.version}`).join(', ')}${extra.length ? `, avec ${extra.join(', ')}` : ''}.`] : []),
      ...(p.drop.length ? [`Retirer (≈ ${sizes.freed} libérés) : ${names(p.drop)}${gone.length ? `, avec ${gone.join(', ')}` : ''}.`] : []),
      ...p.notes,
      ...(p.add.length ? ['Ton noyau actuel reste installé. Si le nouveau n’obtient pas son image de démarrage, il est retiré aussitôt.'] : []),
      'Le mot de passe administrateur est demandé une seule fois.',
    ].join('\n\n'),
  };
}
