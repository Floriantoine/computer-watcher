// Mise à jour simulée (PROC_WATCH_PACKAGES_FAKE=1, hors paquet seulement) : bout en bout et captures d'écran. Aucun processus,
// aucune authentification. Le scénario passe par les vrais chemins : blocage résolu, téléchargement coupé puis repris, tests d'un
// paquet AUR en échec puis recompilé sans eux, clé inconnue (question posée à la fin).
import type { PackagesCheck, PkgUpdate } from '../core/packages/types';
import { configItems, depsItems, libsItems, serviceItems } from '../core/packages/health';
import { kernelNotes, kernelReport, type FoundKernel, type KernelReport } from '../core/packages/kernels';
import type { PackagesDeps } from './packages';
import type { RootSession } from './packagesSession';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const OFFICIAL = ['audit', 'bash', 'cmake', 'curl', 'dbus', 'ffmpeg', 'firefox', 'git', 'glib2', 'gtk4', 'libdrm', 'linux-cachyos', 'mesa', 'nodejs', 'openssl', 'pipewire', 'plasma-desktop', 'python', 'qt6-base', 'systemd', 'vim', 'wayland', 'xz', 'zstd'];
const AUR = ['argagg', 'visual-studio-code-bin', 'tidal-hifi'];

const upd = (name: string, i: number, x: Partial<PkgUpdate> = {}): PkgUpdate => ({
  id: name, name, label: name, from: `${1 + (i % 7)}.${i % 5}.0-1`, to: `${1 + (i % 7)}.${(i % 5) + 1}.0-1`, sizeKB: 900 + ((i * 7919) % 48_000), repo: i % 3 ? 'extra' : 'core', ...x,
});
const flat = (id: string, label: string, sizeKB: number, x: Partial<PkgUpdate> = {}): PkgUpdate => {
  const ref = `${x.runtime ? 'runtime' : 'app'}/${id}/x86_64/stable`;
  return { id: `system:${ref}`, name: id, label, from: '1.0', to: '1.1', sizeKB, repo: 'stable', installation: 'system', ref, ...x };
};

export function fakeCheck(now: number): PackagesCheck {
  const official = OFFICIAL.map((n, i) => upd(n, i));
  return {
    at: now, helper: 'yay', snapshot: { tool: 'timeshift', auto: false },
    sources: {
      pacman: { source: 'pacman', unavailable: null, error: null, updates: official },
      aur: {
        source: 'aur', unavailable: null, error: null,
        updates: [...AUR.map((n, i) => upd(n, i + 3, { sizeKB: null, repo: 'aur' })), upd('gcc14-libs', 9, { sizeKB: null, repo: 'aur', orphan: true, heavy: true })],
      },
      flatpak: {
        source: 'flatpak', unavailable: null, error: null,
        updates: [flat('org.darktable.Darktable', 'darktable', 81_348), flat('com.unity.UnityHub', 'Unity Hub', 173_000), flat('org.gnome.Platform', 'GNOME Application Platform', 310_000, { runtime: true })],
      },
    },
    preflight: {
      ok: true, packages: official.length, downloadKB: official.reduce((s, u) => s + (u.sizeKB ?? 0), 0), problem: null,
      blockers: [{
        pkg: 'lib32-audit', needs: ['audit=4.2.1'], causes: ['audit (4.2.2-1)'],
        solutions: [{ kind: 'remove', packages: ['lib32-libcap', 'lib32-pam', 'lib32-audit'], targets: ['lib32-audit', 'lib32-pam', 'lib32-libcap'], harmless: true }],
      }],
    },
  };
}

const KERNEL_REPO: Record<string, string> = { linux66: '6.6.164-1', 'linux66-rt': '6.6.164_rt86-1', linux612: '6.12.122-1', linux618: '6.18.68-1', linux73: '7.3.9-1', linux74: '7.4.0rc7-1' };
const kernelSet = (k: string) => [k, `${k}-headers`, `${k}-virtualbox-host-modules`];
/** Noyaux factices : linux73 en marche ; linux66-rt n'a pas les modules de VirtualBox. */
export function fakeKernels(installed: readonly string[], now: number): KernelReport {
  const found = installed.map((k): FoundKernel => ({ release: `${KERNEL_REPO[k]}-MANJARO`, pkg: k, packages: kernelSet(k) }));
  const every = Object.keys(KERNEL_REPO).flatMap(kernelSet).filter((n) => n !== 'linux66-rt-virtualbox-host-modules');
  const size = (n: string) => (/headers$/.test(n) ? '38 MiB' : /modules$/.test(n) ? '1 MiB' : '152 MiB');
  return kernelReport({
    at: now, release: '7.3.9-1-MANJARO', found, boot: { hidden: true, newest: true },
    versions: new Map(installed.map((k) => [k, KERNEL_REPO[k]!])), sizes: new Map(every.map((n) => [n, size(n)])), downloads: new Map(every.map((n) => [n, size(n)])),
    offered: new Map(every.map((n) => [n, KERNEL_REPO[n] ?? '1-1'])), neededBy: new Map(),
  });
}

/** Remplace tout ce qui toucherait au système ; `speed` : 1 = une quinzaine de secondes. */
export function fakeDeps(real: PackagesDeps, speed = 1): PackagesDeps {
  const wait = (ms: number) => sleep(ms / speed);
  const versions = new Map<string, string>();
  const base = fakeCheck(0);
  for (const s of Object.values(base.sources)) for (const u of s.updates) versions.set(u.name, u.from ?? '1');
  for (const n of ['linux73', 'linux618'].flatMap(kernelSet)) versions.set(n, '1-1');
  const all = new Map(Object.values(base.sources).flatMap((s) => s.updates.map((u) => [u.name, u] as const)));
  const done = (n: string) => versions.set(n, all.get(n)?.to ?? '2');
  const left = (c: PackagesCheck): PackagesCheck => {
    for (const s of Object.values(c.sources)) s.updates = s.updates.filter((u) => versions.has(u.name) && versions.get(u.name) !== u.to);
    if (!c.sources.pacman.updates.length) c.preflight = null;
    return c;
  };
  let networkCut = true;
  const broken = new Set(['libei', 'khotkeys']);
  let kernels = ['linux73', 'linux618'];
  let packing: { doneKB: number; totalKB: number } | null = null;
  let cancelled = false;

  const session = (): RootSession => ({
    alive: () => true,
    end: () => {},
    cancel: () => void (cancelled = true),
    async run(verb, args, on = {}) {
      cancelled = false;
      if (verb === 'upgrade' || verb === 'install') {
        const names = verb === 'upgrade' ? base.sources.pacman.updates.map((u) => u.name) : args.slice(3);
        const total = names.reduce((s, n) => s + (all.get(n)?.sizeKB ?? 0) * 1024, 0);
        on.phase?.('download');
        on.line?.(':: Synchronizing package databases...');
        await wait(500);
        for (const l of ['resolving dependencies...', 'looking for conflicting packages...', `Packages (${names.length}) ${names.join(' ')}`, `Total Download Size:  ${(total / 1024 ** 2).toFixed(2)} MiB`, ':: Retrieving packages...']) on.line?.(l);
        for (let i = networkCut ? 0 : 10; i <= 30; i++) {
          if (cancelled) return 75;
          on.bytes?.((total * i) / 30);
          if (networkCut && i === 12) {
            networkCut = false;
            on.line?.('error: failed retrieving file \'mesa-1.2.0-1-x86_64.pkg.tar.zst\' from miroir.exemple : Operation too slow');
            on.line?.('error: failed to commit transaction (download library error)');
            return 70;
          }
          await wait(110 + 40 * Math.sin(i));
        }
        on.phase?.('install');
        for (const l of ['checking keyring...', 'checking package integrity...', 'loading package files...', 'checking for file conflicts...', ':: Processing package changes...']) {
          on.line?.(l);
          await wait(120);
        }
        for (const n of names) {
          on.line?.(`upgrading ${n}...`);
          done(n);
          await wait(110);
        }
        on.line?.(':: Running post-transaction hooks...');
        for (let i = 1; i <= 6; i++) {
          on.line?.(i === 3 ? '(3/6) Updating linux initcpios...' : `(${i}/6) Hook ${i}...`);
          if (i === 3) for (const l of ["==> ERROR: module not found: 'crc32c_intel'", "==> Creating zstd-compressed initcpio image: '/boot/initramfs-linux-cachyos.img'", 'error: command failed to execute correctly']) on.line?.(l);
          await wait(90);
        }
        if (verb === 'upgrade' && args[1] !== '-') on.phase?.('remove');
        return 0;
      }
      if (verb === 'kernels') {
        const [add, drop] = args.map((a) => (a === '-' ? [] : a.split(','))) as [string[], string[]];
        if (add.length) {
          on.phase?.('download');
          for (const l of [`Packages (${add.length}) ${add.join(' ')}`, 'Total Download Size:  191.00 MiB', ':: Retrieving packages...']) on.line?.(l);
          for (let i = 0; i <= 20; i++) {
            if (cancelled) return 75;
            on.bytes?.((191 * 1024 ** 2 * i) / 20);
            await wait(120);
          }
          on.phase?.('install');
          on.line?.(':: Processing package changes...');
          for (const n of add) {
            on.line?.(`installing ${n}...`);
            versions.set(n, '1-1');
            await wait(300);
          }
          on.line?.(':: Running post-transaction hooks...');
          for (const [i, h] of ['Updating module dependencies...', 'Updating linux initcpios...', 'Updating Grub-Bootmenu'].entries()) {
            on.line?.(`(${i + 1}/3) ${h}`);
            await wait(500);
          }
        }
        if (drop.length) {
          on.phase?.('remove');
          for (const n of drop) {
            on.line?.(`removing ${n}...`);
            versions.delete(n);
            await wait(300);
          }
        }
        kernels = [...kernels, ...add.filter((n) => n in KERNEL_REPO)].filter((n) => !drop.includes(n));
        return 0;
      }
      if (verb === 'flatpak') {
        const u = base.sources.flatpak.updates.find((x) => x.ref === args[0])!;
        const parts = u.runtime ? [u.name] : ['org.freedesktop.Platform.GL.default', 'org.gnome.Platform.Locale', u.name];
        parts.forEach((n, i) => on.line?.(` ${i + 1}.\t   \t${n}\tstable\tu\tflathub\t< ${(u.sizeKB! / 1000 / parts.length).toFixed(1)}\u00a0MB`));
        for (const [k] of parts.entries()) {
          for (let i = 0; i <= 8; i++) {
            if (cancelled) return 75;
            on.line?.(`Updating${parts.length > 1 ? ` ${k + 1}/${parts.length}` : ''}… ${'█'.repeat(i)} ${Math.round(i * 12.5)}%  ${(18 + 6 * Math.sin(i)).toFixed(1)}\u00a0MB/s`);
            await wait(60);
          }
        }
        done(u.name);
        return 0;
      }
      await wait(400);
      if (verb === 'aur-drop' || verb === 'aur-deps') {
        await wait(900);
        for (const n of args) broken.delete(n);
        if (verb === 'aur-deps') return 0;
        for (const n of [...args, 'libmpc']) versions.delete(n);
      }
      if (verb === 'snapshot') {
        await wait(900);
        on.line?.("Tagged snapshot '2026-12-23_10-00-00': ondemand");
      }
      return 0;
    },
  });
  let failedCheck = false;
  return {
    ...real,
    async check() {
      await wait(900);
      return left(fakeCheck(Date.now()));
    },
    simulate: async () => fakeCheck(0).preflight!,
    installed: async () => new Map(versions),
    examine: async (updates) => {
      await wait(300);
      return {
        at: Date.now(), checked: { packages: 1768, foreign: 45, services: true }, skipped: [],
        items: [
          ...(broken.has('libei') ? depsItems("error: missing 'libei' dependency for 'kwin'") : []),
          ...libsItems([
            ...(broken.has('khotkeys') ? [{ name: 'khotkeys', missing: ['libkworkspace5.so.5'], required: false, explicit: true, hasUpdate: false }] : []),
            ...(updates.has('tidal-hifi') ? [{ name: 'tidal-hifi', missing: ['libavcodec.so.61'], required: false, explicit: true, hasUpdate: true }] : []),
          ]),
          ...serviceItems([{ unit: 'mongodb.service', user: false, description: 'MongoDB Database Server', status: 62 }]),
          ...configItems(['/etc/default/grub.pacnew', '/etc/hosts.pacnew']),
        ],
      };
    },
    dropPlan: async (names) => ({ targets: [...names], packages: [...names, 'libmpc'].map((name, i) => ({ name, sizeKB: 90_000 / (i + 1) })) }),
    kernels: async () => fakeKernels(kernels, Date.now()),
    kernelPlan: async (r, add, drop) => ({ add, drop, notes: kernelNotes(r, add, drop), items: add.flatMap((k) => k.packages).map((n) => ({ ...upd(n, 1), from: null, to: '1-1', sizeKB: 65_000 })) }),
    openSession: async () => {
      await wait(700);
      return { ok: true, session: session() };
    },
    elevator: () => ({ path: '/nonexistent/sudo', busy: () => false, close: () => {} }),
    helper: () => ({ name: 'yay', path: '/usr/bin/yay' }),
    mirrorTool: () => null,
    kernelGone: () => versions.get('linux-cachyos') === all.get('linux-cachyos')!.to,
    sleep: (ms) => wait(ms / 4),
    activity: () => ({ active: true, packing }),
    seenBeforeBoot: async () => Date.parse('2026-12-06T12:13:35-05:00'),
    async runUser(bin, { args, onLine, signal }) {
      if (bin.endsWith('gpg')) return 0;
      const names = args.slice(args.indexOf('--') + 1);
      const nocheck = args.includes('--nocheck');
      const ready: string[] = [];
      for (const n of names) {
        const say = async (l: string, ms = 90) => {
          if (signal.aborted) return;
          onLine(l);
          await wait(ms);
        };
        await say(`==> Making package: ${n} ${all.get(n)?.to} (démonstration)`);
        await say('==> Retrieving sources...');
        for (let i = 1; i <= 8; i++) await say(` ${i * 12} 90.54M  ${i * 12} ${(i * 11).toFixed(2)}M   0      0 58.29M      0   00:01   00:01         75.45M`, 80);
        if (n === 'tidal-hifi') {
          await say('==> Verifying source file signatures with gpg...');
          await say('    tidal.tar.gz ... FAILED (unknown public key 0123456789ABCDEF)');
          await say('==> ERROR: One or more PGP signatures could not be verified!');
          if (!names.includes('argagg') && names.length === 1 && failedCheck) ready.push(n);
          continue;
        }
        await say('==> Validating source files with sha256sums...');
        await say('==> Extracting sources...');
        await say('==> Starting prepare()...');
        if (!n.endsWith('-bin')) {
          await say('==> Starting build()...');
          for (let i = 1; i <= 10; i++) await say(`[${String(i * 11).padStart(3)}/118] Compiling src/${n}-${i}.cpp`, 70);
        }
        if (n === 'argagg' && !nocheck) {
          failedCheck = true;
          await say('==> Starting check()...');
          await say('==> ERROR: A failure occurred in check().');
          continue;
        }
        for (const l of ['==> Entering fakeroot environment...', '==> Starting package()...', `==> Creating package "${n}"...`, '  -> Generating .PKGINFO file...', '  -> Generating .MTREE file...', '  -> Compressing package...']) await say(l);
        for (let i = 1; i <= 4; i++) {
          packing = { doneKB: i * 95_000, totalKB: 400_000 };
          await wait(400);
        }
        packing = null;
        await say(`==> Finished making: ${n} ${all.get(n)?.to}`);
        ready.push(n);
      }
      if (signal.aborted) return null;
      for (const n of ready) {
        onLine(`upgrading ${n}...`);
        done(n);
        await wait(150);
      }
      return ready.length === names.length ? 0 : 1;
    },
  };
}
