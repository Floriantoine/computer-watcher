import { describe, expect, it } from 'vitest';
import { createActivity, type ProcFs } from './packagesActivity';

type P = { ppid: number; name?: string; state?: string; ticks?: number; extra?: Record<string, string> };
const fake = (procs: () => Record<number, P>, files: Record<string, string> = {}): ProcFs => ({
  pids: () => Object.keys(procs()).map(Number),
  read: (path) => {
    const m = path.match(/^\/proc\/(\d+)\/(\w+)$/);
    const p = m && procs()[Number(m[1])];
    if (!p) return files[path] ?? null;
    return m![2] === 'stat' ? `${m![1]} (${p.name ?? 'x'}) ${p.state ?? 'S'} ${p.ppid} 0 0 0 0 0 0 0 0 0 ${p.ticks ?? 0} 0 0 0` : p.extra?.[m![2]!] ?? null;
  },
  link: (path) => procs()[Number(path.split('/')[2])]?.extra?.cwd ?? null,
});

describe('signe de vie', () => {
  it('ne regarde que les descendants des processus lancés', () => {
    let procs: Record<number, P> = { 10: { ppid: 1, name: 'yay' }, 11: { ppid: 10, name: 'mak(e) pkg', ticks: 50 }, 99: { ppid: 1, name: 'firefox', ticks: 10 } };
    const read = createActivity(() => [10], fake(() => procs));
    expect(read()).toEqual({ active: false, packing: null });
    procs = { ...procs, 99: { ppid: 1, ticks: 900 } };
    expect(read()?.active).toBe(false);
    procs = { ...procs, 11: { ppid: 10, ticks: 90 } };
    expect(read()?.active).toBe(true);
    expect(read()?.active).toBe(false);
    procs = { ...procs, 12: { ppid: 11, state: 'D' } };
    expect(read()?.active).toBe(true);
  });
  it('mise en paquet : octets lus par bsdtar sur la taille calculée par makepkg', () => {
    const procs = { 10: { ppid: 1 }, 12: { ppid: 10, name: 'bsdtar', extra: { cwd: '/b/pkg/anaconda', io: 'rchar: 1073741824\nwchar: 5\n' } } };
    expect(createActivity(() => [10], fake(() => procs, { '/b/pkg/anaconda/.PKGINFO': 'pkgname = anaconda\nsize = 7033847972\n' }))()?.packing).toEqual({ doneKB: 1048576, totalKB: 6868992 });
    expect(createActivity(() => [10], fake(() => procs))()?.packing).toBeNull();
  });
  it('rien de lancé : rien à dire ; et le vrai /proc se lit', () => {
    expect(createActivity(() => [])()).toBeNull();
    expect(createActivity(() => [process.pid])()).toMatchObject({ packing: null });
  });
});
