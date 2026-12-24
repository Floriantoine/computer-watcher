// Relevé des noyaux (onglet « Noyaux ») et simulation d'un changement par pacman : lecture seule, sans droit administrateur.
import { existsSync, readFileSync, readdirSync, statfsSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { kernelNotes, kernelOffers, kernelReport, parseGrub, type BootMenu, type FoundKernel, type KernelItem, type KernelPlan, type KernelReport } from '../core/packages/kernels';
import { PRINT_FORMAT, isPkgName, parseBreaks, parseField, parsePrinted, parseRepoList } from '../core/packages/parse';
import { lastError } from '../core/packages/remedies';
import type { CheckDeps } from './packagesCheck';

const EN = { env: { LC_ALL: 'C' }, timeout: 60_000 };
/** Place demandée dans /boot pour un noyau et son image de démarrage (pilotes graphiques compris). */
const BOOT_NEED_KB = 200 * 1024;

export interface KernelSystem {
  /** Version du noyau en marche (`uname -r`). */
  release: string;
  modules: string;
  boot: string;
  grubDefault: string;
  /** Place libre dans /boot, en Ko ; null : inconnue. */
  bootFreeKB: () => number | null;
}
export const realKernelSystem = (): KernelSystem => ({
  release: release(), modules: '/usr/lib/modules', boot: '/boot', grubDefault: '/etc/default/grub',
  bootFreeKB: () => {
    try {
      const s = statfsSync('/boot');
      return Math.round((s.bavail * s.bsize) / 1024);
    } catch {
      return null;
    }
  },
});

const read = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};
const words = (s: string) => s.split('\n').map((l) => l.trim()).filter(isPkgName);
/** Dossiers de modules d'un noyau complet ; un reste sans « vmlinuz » est ignoré. */
const releases = (modules: string): string[] => {
  try {
    return readdirSync(modules).filter((r) => existsSync(join(modules, r, 'vmlinuz')));
  } catch {
    return [];
  }
};

/** Noyaux installés, sans lancer pacman : le nom écrit par le paquet à côté de ses modules (service d'enregistrement). */
export const installedKernelNames = (modules = '/usr/lib/modules'): Set<string> => new Set(releases(modules).map((r) => read(join(modules, r, 'pkgbase'))?.trim() ?? '').filter(isPkgName));

function bootMenu(s: KernelSystem): BootMenu | null {
  if (!existsSync(join(s.boot, 'grub', 'grub.cfg'))) return null;
  return parseGrub(read(s.grubDefault) ?? '', read(join(s.boot, 'grub', 'grubenv')) ?? '');
}

export async function scanKernels(d: CheckDeps, s: KernelSystem): Promise<KernelReport> {
  const pacman = d.bin('pacman');
  if (!pacman) return { at: d.now(), running: { release: s.release, pkg: null }, installed: [], offered: [], boot: null };
  const owners = async (p: string) => words((await d.run(pacman, ['-Qqo', '--', p], EN)).stdout);
  const all = await Promise.all(releases(s.modules).map(async (rel): Promise<FoundKernel | null> => {
    const [[pkg], packages] = await Promise.all([owners(join(s.modules, rel, 'vmlinuz')), owners(join(s.modules, rel))]);
    return pkg ? { release: rel, pkg, packages: [pkg, ...packages.filter((p) => p !== pkg)] } : null;
  }));
  // un paquet présent chez plusieurs noyaux n'appartient à aucun en particulier
  const seen = all.flatMap((k) => k?.packages ?? []);
  const found = all.filter((k) => k !== null).map((k) => ({ ...k, packages: k.packages.filter((p) => p === k.pkg || seen.filter((x) => x === p).length === 1) }));
  const offered = parseRepoList((await d.run(pacman, ['-Sl'], EN)).stdout);
  const mine = found.flatMap((k) => k.packages);
  const theirs = [...new Set(kernelOffers(found, s.release, new Set(offered.keys())).flatMap((k) => k.packages))];
  // le noyau en marche est protégé de toute façon : pas de simulation pour lui
  const neededBy = new Map(await Promise.all(found.filter((k) => k.release !== s.release).map(async (k) => {
    const p = await d.run(pacman, ['-R', '--print', '--print-format', '%n', '--', ...k.packages], EN);
    return [k.pkg, p.code === 0 ? [] : [...new Set(parseBreaks(`${p.stdout}\n${p.stderr}`).map((b) => b.pkg))]] as const;
  })));
  const [have, get] = await Promise.all([mine.length ? d.run(pacman, ['-Qi', '--', ...mine], EN) : null, theirs.length ? d.run(pacman, ['-Si', '--', ...theirs], EN) : null]);
  return kernelReport({
    at: d.now(), release: s.release, found, offered, boot: bootMenu(s),
    versions: parseField(have?.stdout ?? '', 'Version'), sizes: parseField(have?.stdout ?? '', 'Installed Size'), neededBy,
    downloads: parseField(get?.stdout ?? '', 'Download Size'),
  });
}

/** Simulation, rien n'est modifié ; un texte : pourquoi le changement est impossible. */
export async function planKernels(d: CheckDeps, s: KernelSystem, r: KernelReport, add: KernelItem[], drop: KernelItem[]): Promise<KernelPlan | string> {
  const pacman = d.bin('pacman')!;
  const plan: KernelPlan = { add, drop, items: [], notes: kernelNotes(r, add, drop) };
  if (add.length) {
    const free = s.bootFreeKB();
    if (free !== null && free < BOOT_NEED_KB * add.length) return `Il ne reste que ${Math.round(free / 1024)} Mo dans /boot : retire d’abord un noyau dont tu ne te sers plus.`;
    const p = await d.run(pacman, ['-S', '--needed', '--print', '--print-format', PRINT_FORMAT, '--', ...add.flatMap((k) => k.packages)], EN);
    if (p.code !== 0) return `pacman refuserait cette installation : ${lastError(p.stderr || p.stdout)}. Fais d’abord les mises à jour du système, puis réessaie.`;
    plan.items = parsePrinted(p.stdout).map((x) => ({ id: x.name, name: x.name, label: x.name, from: null, to: x.version, sizeKB: Math.round(x.bytes / 1024), repo: x.repo }));
    if (!plan.items.length) return 'Rien à installer : actualise la vérification.';
  }
  if (drop.length) {
    const p = await d.run(pacman, ['-R', '--print', '--print-format', '%n', '--', ...drop.flatMap((k) => k.packages)], EN);
    if (p.code !== 0) return `pacman refuserait ce retrait : ${lastError(p.stderr || p.stdout)}.`;
  }
  return plan;
}
