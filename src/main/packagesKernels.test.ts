import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CheckDeps, ToolResult } from './packagesCheck';
import { installedKernelNames, planKernels, scanKernels, type KernelSystem } from './packagesKernels';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Racine factice : linux73 en marche, linux618 à côté, un reste sans noyau, et un paquet de modules commun aux deux. */
function setup(o: { free?: number | null; answers?: Record<string, Partial<ToolResult>> } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'pw-kern-'));
  dirs.push(base);
  const modules = join(base, 'modules');
  for (const [rel, pkg] of [['7.3.9-1-MANJARO', 'linux73'], ['6.18.68-1-MANJARO', 'linux618']]) {
    mkdirSync(join(modules, rel!), { recursive: true });
    writeFileSync(join(modules, rel!, 'vmlinuz'), '');
    writeFileSync(join(modules, rel!, 'pkgbase'), `${pkg}\n`);
  }
  mkdirSync(join(modules, '6.6.46-1-MANJARO'));
  mkdirSync(join(base, 'boot/grub'), { recursive: true });
  writeFileSync(join(base, 'boot/grub/grub.cfg'), '');
  writeFileSync(join(base, 'grub'), 'GRUB_DEFAULT=saved\nGRUB_TIMEOUT_STYLE=hidden\n');
  const sys: KernelSystem = { release: '7.3.9-1-MANJARO', modules, boot: join(base, 'boot'), grubDefault: join(base, 'grub'), bootFreeKB: () => (o.free === undefined ? 1e7 : o.free) };
  const calls: string[] = [];
  const reply = (args: string[]): Partial<ToolResult> => {
    const line = args.join(' ');
    for (const [k, v] of Object.entries(o.answers ?? {})) if (line.startsWith(k)) return v;
    const path = args.at(-1)!;
    if (args[0] === '-Qqo') return { stdout: path.endsWith('vmlinuz') ? (path.includes('7.3.9') ? 'linux73\n' : 'linux618\n') : path.includes('7.3.9') ? 'commun\nlinux73\nlinux73-headers\n' : 'commun\nlinux618\nlinux618-headers\n' };
    if (args[0] === '-Sl') return { stdout: 'core linux73 7.3.9-1 [installed]\ncore linux73-headers 7.3.9-1 [installed]\ncore linux612 6.12.122-1\nextra linux612 6.12.1-1\ncore linux612-headers 6.12.122-1\ncore linux-firmware 1-1\n' };
    if (args[0] === '-Qi') return { stdout: args.slice(2).map((n) => `Name            : ${n}\nVersion         : ${n.startsWith('linux73') ? '7.3.9-1' : '6.18.68-1'}\nInstalled Size  : 100.00 MiB\n`).join('\n') };
    if (args[0] === '-Si') return { stdout: args.slice(2).map((n) => `Repository      : core\nName            : ${n}\nDownload Size   : 50.00 MiB\n`).join('\n') };
    if (args[0] === '-S') return { stdout: 'core linux612 6.12.122-1 1048576\ncore linux612-headers 6.12.122-1 1048576\n' };
    return {};
  };
  const d: CheckDeps = {
    run: async (_bin, args) => (calls.push(args.join(' ')), { code: 0, stdout: '', stderr: '', timedOut: false, ...reply(args) }),
    bin: (n) => `/usr/bin/${n}`, dbDir: base, now: () => 5, snapshot: () => null,
  };
  return { d, sys, calls };
}

it('relevé : propriétaires des fichiers, reste ignoré, paquet partagé jamais rattaché à un noyau', async () => {
  const { d, sys, calls } = setup();
  const r = await scanKernels(d, sys);
  expect(r).toMatchObject({ at: 5, running: { pkg: 'linux73' }, boot: { hidden: true, newest: true } });
  expect(r.installed.map((k) => [k.pkg, k.packages, k.sizeKB, k.tags])).toEqual([['linux73', ['linux73', 'linux73-headers'], 204_800, []], ['linux618', ['linux618', 'linux618-headers'], 204_800, ['lts', 'gone']]]);
  expect(r.offered.map((k) => [k.pkg, k.version, k.packages, k.sizeKB])).toEqual([['linux612', '6.12.122-1', ['linux612', 'linux612-headers'], 102_400]]);
  // lecture seule : toute opération est une simulation
  for (const c of calls) expect(c).toMatch(/^-(Q|Sl|Si)|--print/);
  expect([...installedKernelNames(sys.modules)].sort()).toEqual(['linux618', 'linux73']);
  expect(installedKernelNames('/absent').size).toBe(0);
});

it('retrait refusé par pacman : verrouillé, avec le vrai responsable', async () => {
  const { d, sys } = setup({ answers: { '-R --print': { code: 1, stderr: "error: failed to prepare transaction\n:: removing linux618 breaks dependency 'linux618' required by linux-lts-meta\n" } } });
  expect((await scanKernels(d, sys)).installed[1]!.locked).toContain('Gardé par linux-lts-meta');
});

it('plan : simulé, dépendances comprises ; refusé si /boot est presque plein ou si pacman refuse', async () => {
  const a = setup();
  const r = await scanKernels(a.d, a.sys);
  expect(await planKernels(a.d, a.sys, r, r.offered, [r.installed[1]!])).toMatchObject({ items: [{ name: 'linux612', from: null, to: '6.12.122-1', sizeKB: 1024 }, { name: 'linux612-headers' }] });
  expect(a.calls.at(-1)).toBe('-R --print --print-format %n -- linux618 linux618-headers');
  expect(await planKernels(a.d, { ...a.sys, bootFreeKB: () => 50 * 1024 }, r, r.offered, [])).toMatch(/50 Mo dans \/boot/);
  expect(await planKernels(a.d, { ...a.sys, bootFreeKB: () => null }, r, r.offered, [])).toMatchObject({ add: [{ pkg: 'linux612' }] });
  const b = setup({ answers: { '-S --needed': { code: 1, stderr: 'error: target not found: linux612' } } });
  expect(await planKernels(b.d, b.sys, r, r.offered, [])).toMatch(/target not found.*mises à jour du système/);
});

it('sans pacman : rien, sans erreur', async () => {
  const { d, sys } = setup();
  expect(await scanKernels({ ...d, bin: () => null }, sys)).toMatchObject({ installed: [], offered: [], boot: null });
});
