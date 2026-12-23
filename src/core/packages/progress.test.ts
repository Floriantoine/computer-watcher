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
});

it('Flatpak : pourcentage de flatpak × taille annoncée', () => {
  const p = createProgress(plan({ flatpak: [u('a', 1000), u('b', 1000)] }), 0);
  p.start('flatpak');
  p.flatpakItem(0, u('a', 1000));
  p.flatpakLine(0, 'Updating… ██████████            50%  12.0 MB/s');
  expect(p.view()).toMatchObject({ percent: 25, download: { doneKB: 500, totalKB: 1000 }, speedKBs: 12e6 / 1024 });
  p.flatpakDone(true);
  p.flatpakItem(1, u('b', 1000));
  expect(p.view()).toMatchObject({ percent: 50, done: 1, downloadedKB: 1000 });
});

it('jamais 100 % avant la fin, et les .pacnew sont relevés', () => {
  const p = createProgress(plan({ official: [u('a')], aur: [u('x')] }), 0);
  p.start('pacman');
  p.line('pacman', 'warning: /etc/pacman.conf installed as /etc/pacman.conf.pacnew', 0);
  p.finish('pacman', 'done', 1, 0, '');
  expect(p.view().percent).toBeLessThan(100);
  expect(p.pacnew()).toEqual(['/etc/pacman.conf.pacnew']);
});
