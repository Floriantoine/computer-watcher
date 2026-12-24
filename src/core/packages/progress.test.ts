import { describe, expect, it } from 'vitest';
import { createProgress } from './progress';
import type { Plan } from './plan';
import type { PkgUpdate } from './types';

const u = (name: string, sizeKB: number | null = 1024): PkgUpdate => ({ id: name, name, label: name, from: '1', to: '2', sizeKB, repo: null });
const plan = (x: Partial<Plan>): Plan => ({ system: true, official: [], aur: [], flatpak: [], assume: [], removeTargets: [], removed: [], replace: false, snapshot: null, hookSnapshot: null, ...x });

describe('dépôts officiels', () => {
  it('octets réels, vitesse, puis paquets installés, sans jamais reculer', () => {
    const p = createProgress(plan({ official: [u('a'), u('b')] }), 0);
    const seen: number[] = [];
    const see = () => (seen.push(p.view().percent), p.view());
    p.start('pacman');
    p.phase('download');
    for (const l of ['Packages (3) a-2 b-2 c-1', 'Total Download Size:  10.00 MiB', ':: Retrieving packages...']) p.line('pacman', l, 0);
    p.bytes(0, 0);
    p.bytes(5 * 1024 ** 2, 1000);
    const v = see();
    expect(v.current).toMatchObject({ name: 'Paquets officiels', step: 'Téléchargement' });
    expect(v.download).toEqual({ doneKB: 5120, totalKB: 10240 });
    expect(v.speedKBs).toBe(5120);
    expect(v.etaSec).toBe(1);
    expect(v.cancellable).toBe(true);
    p.phase('install');
    expect(see().cancellable).toBe(false);
    for (const l of [':: Processing package changes...', 'upgrading a...', 'installing c...']) p.line('pacman', l, 2000);
    expect(see().lanes[0]).toMatchObject({ done: 1, total: 2, step: 'Installation' });
    p.line('pacman', 'upgrading b...', 2100);
    p.line('pacman', ':: Running post-transaction hooks...', 2200);
    p.line('pacman', '(3/4) Updating the desktop file MIME type cache...', 2300);
    expect(see().current?.step).toBe('Finalisation 3 / 4');
    p.finish('pacman', 'done', 2, 0, 'Terminé');
    expect(see().percent).toBe(99);
    p.end();
    expect(see()).toMatchObject({ percent: 100, done: 2, downloadedKB: 5120 });
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });
});

describe('AUR', () => {
  it('étapes de makepkg, curl et pourcentage du compilateur ; relancer une recette ne fait pas reculer', () => {
    const p = createProgress(plan({ aur: [u('x', null)] }), 0);
    p.start('aur');
    p.line('aur', '==> Making package: x 2-1 (date)', 0);
    p.line('aur', '==> Retrieving sources...', 0);
    p.line('aur', ' 83 90.54M  83 75.62M   0      0 58.29M      0   00:01   00:01         75.45M', 0);
    expect(p.view().download).toEqual({ doneKB: 77435, totalKB: 92713 });
    p.line('aur', '==> Starting build()...', 1);
    p.line('aur', '[ 50%] Building CXX object a.o', 1);
    const half = p.view();
    expect(half.current).toMatchObject({ name: 'x', step: 'Compilation 50 %' });
    p.line('aur', '==> Making package: x 2-1 (date)', 2);
    expect(p.view().percent).toBe(half.percent);
    p.line('aur', '[5/10] cc b.o', 3);
    p.line('aur', 'upgrading x...', 4);
    expect(p.view().lanes[0]!.done).toBe(1);
  });

  it('sous-étapes : sources de tous les paquets, puis construction un à un ; ce qui n’a pas lieu est dit', () => {
    const p = createProgress(plan({ aur: [u('a', null), u('b-bin', null)] }), 0);
    const steps = () => p.view().sub!.steps.map((s) => ({ todo: '.', active: '>', done: 'x', skipped: '-' })[s.state]).join('');
    const at = () => p.view().lanes[0]!.position;
    const say = (...l: string[]) => l.forEach((x) => p.line('aur', x, (t += 1000)));
    let t = 0;
    p.start('aur', 0);
    say('==> Making package: a 2-1 (date)', '==> Retrieving sources...');
    expect([steps(), at()]).toEqual(['>.....', { index: 1, total: 2 }]);
    say('==> Making package: b-bin 2-1 (date)', '==> Retrieving sources...', '==> Validating source files with sha256sums...');
    expect([steps(), at()]).toEqual(['>.....', { index: 2, total: 2 }]);
    say('==> Making package: b-bin 2-1 (date)', '==> Retrieving sources...');
    expect(at()).toEqual({ index: 1, total: 2 });
    say('==> Extracting sources...', '==> Sources are ready.', '==> Making package: b-bin 2-1 (date)', '==> Entering fakeroot environment...', '==> Creating package "b-bin"...', '  -> Compressing package...');
    expect(steps()).toBe('xx-->.');
    expect(p.view().sub).toMatchObject({ measure: null, since: t - 2000 });
    p.activity({ active: true, packing: { doneKB: 300, totalKB: 1200 } }, t + 5000);
    expect(p.view()).toMatchObject({ sub: { measure: { done: 300, total: 1200, unit: 'Ko' } }, activeAt: t + 5000, heardAt: t });
    say('==> Finished making: b-bin 2-1 (date)');
    expect(steps()).toBe('xx--x.');
    // waf aligne ses compteurs avec une espace (vu avec lib32-tdb)
    say('==> Making package: a 2-1 (date)', '==> Starting build()...', '[ 99/118] Compiling lib/a.c');
    expect(p.view().sub?.measure).toEqual({ done: 99, total: 118, unit: 'n' });
    expect(at()).toEqual({ index: 2, total: 2 });
    say('==> Starting check()...', 'installing vala...');
    expect(p.view()).toMatchObject({ sub: null, current: { name: 'vala', step: 'Outil nécessaire à la compilation' } });
    say('upgrading a...');
    expect(steps()).toBe('x-xx->');
  });

  it('plusieurs fichiers sources s’additionnent, et deux relevés trop proches ne donnent pas de vitesse absurde', () => {
    const p = createProgress(plan({ aur: [u('x', null)] }), 0);
    const curl = (pct: number, got: string, avg: string, at: number) => p.line('aur', `${pct} 100.0M ${pct} ${got}   0      0 ${avg}      0   00:01   00:01         ${avg}`, at);
    p.start('aur', 0);
    p.line('aur', '==> Making package: x 2-1 (date)', 0);
    p.line('aur', '  -> Downloading un.deb...', 0);
    curl(20, '20.0M', '20.0M', 1000);
    curl(100, '100.0M', '90.0M', 1100);
    expect(Math.max(...p.view().speeds)).toBeLessThan(100_000);
    p.line('aur', '  -> Downloading deux.deb...', 1200);
    curl(50, '50.0M', '50.0M', 2200);
    expect(p.view().downloadedKB).toBe(150 * 1024);
  });
});

it('Flatpak : pourcentage de flatpak × taille annoncée', () => {
  const p = createProgress(plan({ flatpak: [u('a', 1000), u('b', 1000)] }), 0);
  p.start('flatpak', 0);
  p.flatpakItem(0, u('a', 1000), 0);
  p.flatpakLine(0, 'Updating…                        0%  0 bytes/s', 0);
  p.flatpakLine(0, 'Updating… ██████████            50%  12.0 MB/s', 50);
  expect(p.view()).toMatchObject({ percent: 25, download: { doneKB: 500, totalKB: 1000 }, speedKBs: 12e6 / 1024 });
  p.flatpakLine(0, 'Updating… ████████████████████ 100%  12.0 MB/s', 100);
  p.flatpakDone(true);
  p.flatpakItem(1, u('b', 1000), 100);
  expect(p.view()).toMatchObject({ percent: 50, done: 1, downloadedKB: 1000 });
});

it('Flatpak : une application et ses environnements, chacun avec son pourcentage ; octets reçus, pas le maximum annoncé', () => {
  const p = createProgress(plan({ flatpak: [u('Flatseal', 1100)] }), 0);
  p.start('flatpak', 0);
  p.flatpakItem(0, u('Flatseal', 1100), 0);
  // sortie réelle de flatpak 1.16 (espaces insécables)
  for (const l of [
    ' 1.\t   \torg.freedesktop.Platform.GL.default\t25.08\tu\tflathub\t< 100.0\u00a0MB', ' 2.\t   \torg.gnome.Platform.Locale\t50\tu\tflathub\t< 300.0\u00a0MB (partial)',
    ' 3.\t   \tcom.github.tchx84.Flatseal\tstable\tu\tflathub\t< 1.1\u00a0MB', ' 4.\t   \torg.gnome.Platform\t49\tr', 'Updating 1/4…                        0%  0 bytes/s',
  ]) p.flatpakLine(0, l, 0);
  p.flatpakLine(0, 'Updating 1/4… ████████████████████ 100%  50.0\u00a0MB/s', 2000);
  p.flatpakLine(0, 'Updating 2/4…                        0%  0 bytes/s', 2000);
  p.flatpakLine(0, 'Updating 2/4… ██████████            50%  10.0\u00a0MB/s', 3000);
  const v = p.view();
  expect(v.sub?.steps).toEqual([{ label: 'GL.default', state: 'done' }, { label: 'Platform.Locale', state: 'active' }, { label: 'Flatseal', state: 'todo' }, { label: 'Platform', state: 'todo' }]);
  expect(v.sub?.measure).toEqual({ done: 50, total: 100, unit: '%' });
  expect(v.current?.step).toBe('Morceau 2 sur 4');
  expect(v.lanes[0]!.fraction).toBeCloseTo(250 / 401.1, 2);
  expect(v.downloadedKB).toBe(Math.round(100e6 / 1024) + Math.round(10e6 / 1024));
});

describe('sous-étapes du système', () => {
  const steps = (p: ReturnType<typeof createProgress>) => p.view().sub?.steps.map((s) => `${{ todo: '.', active: '>', done: 'x', skipped: '-' }[s.state]}${s.label}`).join(' ');
  it('instantané automatique, crochet en échec gardé, retrait ; une reprise revient au téléchargement', () => {
    const p = createProgress(plan({ official: [u('a')], removeTargets: ['b'], hookSnapshot: 'timeshift' }), 0);
    p.start('pacman');
    p.phase('download');
    expect(steps(p)).toBe('>Téléchargement .Vérification .Instantané .Installation .Finalisation .Retrait');
    p.line('pacman', 'checking keyring...', 1);
    p.phase('download');
    expect(steps(p)).toMatch(/^>Téléchargement \.Vérification/);
    p.phase('install');
    for (const l of ['checking keyring...', ':: Running pre-transaction hooks...', '(1/3) Creating Timeshift snapshot before upgrade...']) p.line('pacman', l, 2);
    expect(steps(p)).toMatch(/^xTéléchargement xVérification >Instantané/);
    for (const l of [':: Processing package changes...', 'upgrading a...', ':: Running post-transaction hooks...', '(1/2) Arming ConditionNeedsUpdate...', '(2/2) Updating linux initcpios...', "==> ERROR: module not found: 'crc32c_intel'", 'error: command failed to execute correctly']) p.line('pacman', l, 3);
    expect(p.view().sub?.measure).toEqual({ done: 2, total: 2, unit: 'n' });
    expect(p.failedHooks()).toEqual([{ hook: 'Updating linux initcpios', lines: ["==> ERROR: module not found: 'crc32c_intel'"] }]);
    p.phase('remove');
    p.line('pacman', 'removing b...', 4);
    expect(steps(p)).toMatch(/xFinalisation >Retrait$/);
    expect(p.view().current).toMatchObject({ name: 'b', step: 'Retrait' });
  });
  it('instantané pris par la page : première étape', () => {
    const p = createProgress(plan({ official: [u('a')], snapshot: 'snapper' }), 0);
    p.start('pacman');
    p.step('pacman', 'Instantané du système', 'Point de retour');
    expect(steps(p)).toMatch(/^>Instantané \.Téléchargement/);
  });
});

it('jamais 100 % avant la fin, et les .pacnew sont relevés', () => {
  const p = createProgress(plan({ official: [u('a')], aur: [u('x')] }), 0);
  p.start('pacman');
  p.line('pacman', 'warning: /etc/pacman.conf installed as /etc/pacman.conf.pacnew', 0);
  p.finish('pacman', 'done', 1, 0, '');
  expect(p.view().percent).toBeLessThan(100);
  expect(p.pacnew()).toEqual(['/etc/pacman.conf.pacnew']);
});

describe('noyaux', () => {
  const kernels = (add: string[], drop: string[]) => plan({ system: false, official: add.map((n) => u(n)), removeTargets: drop, kernels: { add, drop, names: [] } });
  it('ajout puis retrait : l’avancement continue pendant le retrait, sans reculer', () => {
    const p = createProgress(kernels(['linux612', 'linux612-headers'], ['linux618', 'linux618-headers']), 0);
    const seen: number[] = [];
    const see = () => (seen.push(p.view().percent), p.view());
    p.start('pacman');
    p.phase('download');
    p.line('pacman', 'Total Download Size:  10.00 MiB', 0);
    p.bytes(10 * 1024 ** 2, 1000);
    expect(see().percent).toBe(38);
    p.phase('install');
    for (const l of ['Packages (2) linux612-1 linux612-headers-1', ':: Processing package changes...', 'installing linux612...', 'installing linux612-headers...', ':: Running post-transaction hooks...', '(2/2) Updating Grub-Bootmenu']) p.line('pacman', l, 2000);
    expect(see().percent).toBe(85);
    p.phase('remove');
    expect(see().current).toMatchObject({ name: 'Ancien noyau' });
    p.line('pacman', 'removing linux618...', 3000);
    const v = see();
    expect(v.percent).toBeGreaterThan(85);
    expect(v).toMatchObject({ done: 3, total: 4, current: { name: 'linux618', step: 'Retrait' }, sub: { measure: { done: 1, total: 2, unit: 'n' } } });
    p.line('pacman', 'removing linux618-headers...', 3100);
    expect(see().percent).toBeLessThan(100);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });
  it('retrait seul : une seule étape, aucun téléchargement annoncé', () => {
    const p = createProgress(kernels([], ['linux618', 'linux618-headers']), 0);
    p.start('pacman');
    p.phase('remove');
    p.line('pacman', 'removing linux618...', 10);
    expect(p.view()).toMatchObject({ percent: 45, done: 1, total: 2, cancellable: false });
    expect(p.view().sub!.steps).toEqual([{ label: 'Retrait', state: 'active' }]);
  });
});
