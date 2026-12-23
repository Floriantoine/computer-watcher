import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPackages, findSnapshotTool, type CheckDeps, type ToolResult, dropPlan } from './packagesCheck';

let dir = '';
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
const tmp = () => (dir = mkdtempSync(join(tmpdir(), 'pkcheck-')));

const INFO: Record<string, string> = {
  'lib32-audit': 'Name : lib32-audit\nRequired By : lib32-pam\nOptional For : None\nInstall Reason : Installed as a dependency for another package\n',
  'lib32-pam': 'Name : lib32-pam\nRequired By : None\nOptional For : None\nInstall Reason : Installed as a dependency for another package\n',
};
/** Système factice, d'après les sorties réelles : audit bloqué par lib32-audit. */
function deps(over: (bin: string, args: string[]) => Partial<ToolResult> | null = () => null, missing: string[] = []): CheckDeps & { calls: string[] } {
  const calls: string[] = [];
  const ok = (stdout: string, code = 0, stderr = ''): ToolResult => ({ code, stdout, stderr, timedOut: false });
  return {
    calls, dbDir: join(tmp(), 'db'), now: () => 42, snapshot: () => null, bin: (n) => (missing.includes(n) || n === 'paru' ? null : `/usr/bin/${n}`),
    run: async (bin, args) => {
      const s = `${bin.split('/').at(-1)} ${args.join(' ')}`;
      calls.push(s);
      const o = over(bin, args);
      if (o) return { ...ok(''), ...o };
      if (s.startsWith('checkupdates')) return ok('audit 4.2.1-1 -> 4.2.2-1\nvim 9.1-1 -> 9.2-1\n');
      if (s === 'yay -Qua') return ok('lib32-audit 4.2.1-1 -> 4.2.2-1\n');
      if (s === 'pacman -Qdtq') return ok('lib32-pam\n');
      if (s.startsWith('pacman -Su --print')) {
        return s.includes('--assume-installed audit=4.2.1') ? ok('core audit 4.2.2-1 2048\nextra vim 9.2-1 4096\n')
          : ok('', 1, "error: failed to prepare transaction (could not satisfy dependencies)\n:: installing audit (4.2.2-1) breaks dependency 'audit=4.2.1' required by lib32-audit\n");
      }
      if (s.startsWith('pacman -Qi')) return ok(args.slice(2).map((n) => INFO[n]).join('\n'));
      if (s.startsWith('pacman -Rs --print')) return ok('lib32-pam\nlib32-audit\n');
      return ok('');
    },
  };
}

describe('checkPackages', () => {
  it('trouve le blocage, ses deux solutions, et ne demande jamais de droits', async () => {
    const d = deps();
    const c = await checkPackages(d);
    expect(c.preflight).toMatchObject({ ok: true, packages: 2, downloadKB: 6, problem: null });
    expect(c.preflight!.blockers).toEqual([{
      pkg: 'lib32-audit', needs: ['audit=4.2.1'], causes: ['audit (4.2.2-1)'],
      solutions: [{ kind: 'remove', packages: ['lib32-pam', 'lib32-audit'], targets: ['lib32-audit', 'lib32-pam'], harmless: true }, { kind: 'bridge', packages: ['lib32-audit'], targets: [], harmless: true }],
    }]);
    expect(c.sources.pacman.updates.map((u) => [u.name, u.sizeKB])).toEqual([['audit', 2], ['vim', 4]]);
    expect(d.calls.some((x) => /sudo|pkexec|-Sy\b/.test(x))).toBe(false);
  });
  it('jamais de retrait d’un paquet vital ; blocage sans solution signalé', async () => {
    const c = await checkPackages(deps((_b, a) => (a[0] === '-Rs' ? { stdout: 'lib32-audit\nsystemd\n' } : a[0] === '-Qua' ? { code: 1 } : null)));
    expect(c.preflight).toMatchObject({ ok: false, problem: expect.stringContaining('lib32-audit') });
  });
  it('retrait d’un paquet installé volontairement : pas « sans conséquence »', async () => {
    const c = await checkPackages(deps((_b, a) => (a[0] === '-Qi' && a.includes('lib32-pam') ? { stdout: INFO['lib32-pam']!.replace('Installed as a dependency for another package', 'Explicitly installed') } : null)));
    expect(c.preflight!.blockers[0]!.solutions[0]!.harmless).toBe(false);
  });
  it('outils absents ou en échec : expliqués, sans bloquer les autres sources', async () => {
    const c = await checkPackages(deps((b) => (b.endsWith('yay') ? { code: 1, stderr: 'error: request failed: timeout' } : null), ['checkupdates', 'flatpak']));
    expect([c.sources.pacman.unavailable, c.sources.flatpak.unavailable]).toEqual([expect.stringContaining('pacman-contrib'), expect.stringContaining('Flatpak')]);
    expect(c.sources.aur.error).toContain('timeout');
    expect(c.preflight).toBeNull();
  });
  it('aucune mise à jour : checkupdates 2, yay 1', async () => {
    const c = await checkPackages(deps((b) => (b.endsWith('checkupdates') ? { code: 2 } : b.endsWith('yay') ? { code: 1 } : null)));
    expect(Object.values(c.sources).map((s) => [s.updates.length, s.error])).toEqual([[0, null], [0, null], [0, null]]);
  });
});

it('retrait simulé : dépendances comprises, paquet vital refusé, paquet redevenu utile signalé', async () => {
  const plan = (stdout: string, code = 0) => dropPlan(deps((_b, a) => (a[0] === '-Rsu' ? { stdout, code, stderr: code ? 'error: target not found: x' : '' } : null)), ['webkit2gtk', 'argagg']);
  expect(await plan('webkit2gtk 134081333\nlibsoup 2790627\n')).toEqual({ targets: ['webkit2gtk'], packages: [{ name: 'webkit2gtk', sizeKB: 130939 }, { name: 'libsoup', sizeKB: 2725 }] });
  expect(await plan('webkit2gtk 1\nsystemd 2\n')).toContain('systemd');
  expect(await plan(' there is nothing to do\n')).toContain('s’en sert de nouveau');
  expect(await plan('', 1)).toContain('target not found');
});

describe('findSnapshotTool', () => {
  const root = (files: Record<string, string>) => {
    const r = tmp();
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(dirname(join(r, p)), { recursive: true });
      writeFileSync(join(r, p), t);
    }
    return findSnapshotTool(r);
  };
  const btrfs = { '/proc/mounts': '/dev/nvme0n1p2 / btrfs rw 0 0\n' };
  const hook = { '/usr/share/libalpm/hooks/00-timeshift-autosnap.hook': '', '/usr/bin/timeshift': '' };
  it.each<[string, Record<string, string>, unknown]>([
    ['rien', btrfs, null],
    ['crochet Timeshift', { ...btrfs, ...hook }, { tool: 'timeshift', auto: true }],
    ['crochet désactivé', { ...btrfs, ...hook, '/etc/timeshift-autosnap.conf': 'skipAutosnap=true\n' }, { tool: 'timeshift', auto: false }],
    ['crochet hors btrfs, Timeshift jamais réglé', hook, null],
    ['snap-pac (CachyOS)', { '/usr/share/libalpm/hooks/05-snap-pac-pre.hook': '', '/usr/bin/snapper': '' }, { tool: 'snapper', auto: true }],
    ['Snapper configuré', { '/usr/bin/snapper': '', '/etc/snapper/configs/root': '' }, { tool: 'snapper', auto: false }],
    ['Snapper sans configuration', { '/usr/bin/snapper': '' }, null],
  ])('%s', (_n, files, want) => expect(root(files)).toEqual(want));
});
