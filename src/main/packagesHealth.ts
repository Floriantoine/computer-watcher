// Examen de santé des paquets (onglet « Santé ») : lecture seule, sans droit administrateur, outils lancés par chemin absolu.
import { existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { configItems, depsItems, filesItems, libsItems, parseLdconfig, parseNeeded, serviceItems, type FailedUnit, type ForeignPkg, type HealthReport } from '../core/packages/health';
import { parseInfo } from '../core/packages/parse';
import type { CheckDeps } from './packagesCheck';

const EN = { env: { LC_ALL: 'C' }, timeout: 60_000 };
const BATCH = 150;
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

async function isElf(path: string): Promise<boolean> {
  try {
    const st = await stat(path);
    if (!st.isFile() || !((st.mode & 0o111) || /\.so(\.|$)/.test(path))) return false;
    const f = await open(path, 'r');
    try {
      const b = Buffer.alloc(4);
      await f.read(b, 0, 4, 0);
      return b.equals(ELF);
    } finally {
      await f.close();
    }
  } catch {
    return false;
  }
}

/** Bibliothèques introuvables, par paquet installé hors des dépôts. */
async function missingLibs(d: CheckDeps, readelf: string, ldconfig: string, names: string[]): Promise<Map<string, string[]>> {
  const [cache, list] = await Promise.all([d.run(ldconfig, ['-p'], EN), d.run(d.bin('pacman')!, ['-Ql', '--', ...names], EN)]);
  const system = parseLdconfig(cache.stdout);
  const files = new Map<string, string[]>();
  for (const l of list.stdout.split('\n')) {
    const i = l.indexOf(' ');
    if (i > 0 && !l.endsWith('/')) files.set(l.slice(0, i), [...(files.get(l.slice(0, i)) ?? []), l.slice(i + 1)]);
  }
  const out = new Map<string, string[]>();
  for (const [pkg, all] of files) {
    const elf: string[] = [];
    for (let i = 0; i < all.length; i += BATCH) {
      const part = all.slice(i, i + BATCH);
      const yes = await Promise.all(part.map(isElf));
      elf.push(...part.filter((_, k) => yes[k]));
    }
    const own = new Set(all.map((f) => basename(f)));
    const missing = new Set<string>();
    for (let i = 0; i < elf.length; i += BATCH) {
      const part = elf.slice(i, i + BATCH);
      const r = await d.run(readelf, ['-d', '--', ...part], EN);
      for (const b of parseNeeded(r.stdout, part.length === 1 ? part[0] : undefined)) {
        for (const n of b.needs) if (!n.startsWith('/') && !system.has(n) && !own.has(n) && !b.paths.some((p) => existsSync(join(p, n)))) missing.add(n);
      }
    }
    if (missing.size) out.set(pkg, [...missing]);
  }
  return out;
}

async function failedUnits(d: CheckDeps, systemctl: string): Promise<FailedUnit[]> {
  const one = async (user: boolean): Promise<FailedUnit[]> => {
    const at = user ? ['--user'] : [];
    const r = await d.run(systemctl, [...at, 'list-units', '--failed', '--type=service', '--plain', '--no-legend', '--no-pager'], EN);
    const units = r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]!).filter((u) => /^[A-Za-z0-9@:_.\\-]+\.service$/.test(u));
    return Promise.all(units.map(async (unit) => {
      const s = (await d.run(systemctl, [...at, 'show', unit, '-p', 'Description', '-p', 'ExecMainStatus'], EN)).stdout;
      return { unit, user, description: s.match(/^Description=(.*)$/m)?.[1] ?? '', status: Number(s.match(/^ExecMainStatus=(\d+)$/m)?.[1] ?? 0) };
    }));
  };
  return (await Promise.all([one(false), one(true)])).flat();
}

/** `updates` : paquets de l'AUR dont une mise à jour attend. */
export async function examine(d: CheckDeps, updates: ReadonlySet<string>): Promise<HealthReport> {
  const pacman = d.bin('pacman');
  if (!pacman) return { at: d.now(), checked: { packages: 0, foreign: 0, services: false }, items: [], skipped: ['Réservé à Arch Linux et à ses dérivées.'] };
  const skipped: string[] = [];
  const [readelf, ldconfig, systemctl, find] = ['readelf', 'ldconfig', 'systemctl', 'find'].map((n) => d.bin(n));
  const [all, foreignList] = await Promise.all([d.run(pacman, ['-Qq'], EN), d.run(pacman, ['-Qmq'], EN)]);
  const names = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
  const foreign = names(foreignList.stdout);
  const [deps, files, libs, units, config] = await Promise.all([
    d.run(pacman, ['-Dk'], EN),
    d.run(pacman, ['-Qk'], EN),
    readelf && ldconfig && foreign.length ? missingLibs(d, readelf, ldconfig, foreign) : null,
    systemctl ? failedUnits(d, systemctl) : null,
    find ? d.run(find, ['/etc', '-xdev', '-name', '*.pacnew'], EN) : null,
  ]);
  if (foreign.length && !libs) skipped.push('Bibliothèques des paquets de l’AUR : installe « binutils » pour les examiner.');
  if (files.timedOut) skipped.push('Fichiers des paquets : lecture trop longue.');
  const broken = libs?.size ? parseInfo((await d.run(pacman, ['-Qi', '--', ...libs.keys()], EN)).stdout) : [];
  const pkgs: ForeignPkg[] = broken.map((i) => ({ name: i.name, missing: libs!.get(i.name) ?? [], required: i.requiredBy.length > 0, explicit: i.explicit, hasUpdate: updates.has(i.name) }));
  return {
    at: d.now(), skipped, checked: { packages: names(all.stdout).length, foreign: libs ? foreign.length : 0, services: !!units },
    items: [
      ...depsItems(`${deps.stdout}\n${deps.stderr}`), ...filesItems(`${files.stdout}\n${files.stderr}`, new Set(foreign)), ...libsItems(pkgs), ...serviceItems(units ?? []),
      ...configItems(names(config?.stdout ?? '')),
    ],
  };
}
