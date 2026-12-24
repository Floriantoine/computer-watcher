import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { defaultDu } from '../core/disk/measure';
import type { RemoveQuestion } from '../core/disk/protect';
import type { SunNode } from '../core/disk/sunTree';
import { createMine, mineEvent, type MineDeps } from './diskMine';
import { createGitRun } from './gitRun';
import { moveToTrash, trashInfo } from './trash';

mkdirSync(join(homedir(), '.cache'), { recursive: true });
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...a: string[]) => execFileSync('/usr/bin/git', a, {
  cwd, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
});

function setup(o: Partial<MineDeps> & { answer?: 'cancel' | 'trash' | 'delete' } = {}) {
  const home = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-disk-mine-')));
  made.push(home);
  const put = (p: string, kb = 8) => {
    mkdirSync(join(home, p, '..'), { recursive: true });
    writeFileSync(join(home, p), Buffer.alloc(kb * 1024, 1));
  };
  put('film.mkv', 400);
  put('vieux/a.bin', 200);
  put('Dev/seul/package.json', 4);
  put('Dev/seul/src/a.ts', 40);
  put('Dev/seul/node_modules/x/i.js', 80);
  put('Dev/copie/a.txt', 4);
  put('.config/obs/x', 4);
  symlinkSync(join(home, 'vieux'), join(home, 'lien'));
  const dataHome = join(home, '.local/share');
  const asked: RemoveQuestion[] = [];
  const events: unknown[] = [];
  const deps: MineDeps = {
    roots: () => ({ home, dataHome, configHome: join(home, '.config'), cacheHome: join(home, '.cache'), userDirs: [join(home, 'Dev')], own: [] }),
    projectRoots: () => [join(home, 'Dev')], tree: () => null, du: defaultDu, git: createGitRun(), dirUser: () => null, mountinfo: () => '',
    confirm: async (q) => (asked.push(q), o.answer ?? 'trash'), removed: (e) => events.push(e), now: () => new Date(2026, 11, 23, 5, 4, 3).getTime(), ...o,
  };
  return { home, dataHome, asked, events, mine: createMine(deps), at: (p: string) => join(home, p) };
}

describe('contenu par grosseur', () => {
  test('du plus gros au plus petit, sans les liens ; hors du dossier personnel refusé', async () => {
    const { mine, home, at } = setup();
    const l = await mine.list(home, false);
    expect(l.items.map((i) => i.name).slice(0, 2)).toEqual(['film.mkv', 'vieux']);
    expect(l.items.map((i) => i.name)).not.toContain('lien');
    expect(l.items.find((i) => i.name === 'Dev')!.guard).toHaveProperty('refuse');
    for (const p of ['/etc', `${home}/../x`, `${home}/Dev/..`, 3, at('absent')]) await expect(mine.list(p, false)).rejects.toThrow();
  });
  test('petits éléments regroupés d’après le parcours, puis mesurés à la demande', async () => {
    const s = setup();
    const kids = [{ name: 'film.mkv', path: s.at('film.mkv'), sizeKB: 400, children: [] }, { name: 'vieux', path: s.at('vieux'), sizeKB: 200_000, children: [] }];
    const tree = { name: 'h', path: s.home, sizeKB: 200_900, children: kids };
    const mine = createMine({ ...setupDeps(s), tree: () => tree });
    const l = await mine.list(s.home, false);
    expect(l.items.map((i) => i.name)).toEqual(['vieux']);
    expect(l.rest).toEqual({ count: 3, sizeKB: 900, more: true });
    expect((await mine.list(s.home, true)).items).toHaveLength(4);
  });
});
const setupDeps = (s: ReturnType<typeof setup>): MineDeps => ({
  roots: () => ({ home: s.home, dataHome: s.dataHome, configHome: s.at('.config'), cacheHome: s.at('.cache'), userDirs: [], own: [] }), projectRoots: () => [], tree: () => null, du: defaultDu,
  git: null, dirUser: () => null, mountinfo: () => '', confirm: async () => 'cancel', removed: () => {}, now: Date.now,
});

test('projets : une seule analyse partagée, tailles suivies quand l’arbre change, refaite si elle est vieille ou si les dossiers changent', async () => {
  const s = setup();
  let kb = 500;
  let t = 0;
  let runs = 0;
  let roots = [s.at('Dev')];
  const node = (path: string, sizeKB: number, children: SunNode[] = []): SunNode => ({ name: 'x', path, sizeKB, children });
  const mine = createMine({
    ...setupDeps(s), now: () => t, projectRoots: () => roots,
    // « copie » n'a pas de nœud : mesurée une fois par analyse
    du: async (paths) => (runs++, new Map(paths.map((p) => [p, 300]))),
    tree: () => node(s.home, 9000, [node(s.at('Dev'), 9000, [node(s.at('Dev/seul'), kb)])]),
  });
  const [a, b] = await Promise.all([mine.projects(), mine.projects()]);
  expect(a).toBe(b);
  expect(a.items.map((p) => [p.name, p.sizeKB])).toEqual([['seul', 500], ['copie', 300]]);
  expect(runs).toBe(1);
  kb = 100;
  mine.resized();
  expect((await mine.projects()).items.map((p) => [p.name, p.sizeKB])).toEqual([['copie', 300], ['seul', 100]]);
  expect(runs).toBe(1);
  t = 11 * 60_000;
  mine.resized();
  await mine.projects();
  expect(runs).toBe(2);
  roots = [];
  expect((await mine.projects()).items).toEqual([]);
  roots = [s.at('Dev')];
  expect((await mine.projects()).items).toHaveLength(2);
  expect(runs).toBe(3);
});

describe('retrait', () => {
  test('corbeille : fiche au format du bureau, élément restaurable, rien d’autre touché', async () => {
    const { mine, home, at, dataHome, asked, events } = setup();
    await mine.list(home, true);
    expect(await mine.remove(at('vieux'))).toMatchObject({ status: 'trashed', name: 'vieux' });
    expect(asked[0]).toMatchObject({ permanent: true, message: 'Mettre « vieux » à la corbeille ?' });
    expect(existsSync(at('vieux'))).toBe(false);
    expect(statSync(join(dataHome, 'Trash/files/vieux/a.bin')).size).toBe(200 * 1024);
    expect(readFileSync(join(dataHome, 'Trash/info/vieux.trashinfo'), 'utf8')).toBe(`[Trash Info]\nPath=${at('vieux')}\nDeletionDate=2026-12-23T05:04:03\n`);
    expect(events).toEqual([{ path: at('vieux'), sizeKB: expect.any(Number), to: 'trash' }]);
    expect(await mine.remove(at('vieux'))).toMatchObject({ status: 'refused' });
  });
  test('seulement ce qui a été listé, inchangé, libre et non protégé', async () => {
    const s = setup();
    expect(await s.mine.remove(s.at('vieux'))).toMatchObject({ status: 'refused', reason: expect.stringContaining('plus dans la liste') });
    await s.mine.list(s.home, true);
    expect(await s.mine.remove(s.at('Dev'))).toMatchObject({ status: 'refused', reason: expect.stringContaining('dossier de base') });
    renameSync(s.at('vieux'), s.at('ancien'));
    mkdirSync(s.at('vieux'));
    expect(await s.mine.remove(s.at('vieux'))).toMatchObject({ status: 'refused', reason: expect.stringContaining('a changé') });
    const used = setup({ dirUser: () => ({ pid: 7, name: 'code' }) });
    await used.mine.list(used.home, true);
    expect(await used.mine.remove(used.at('vieux'))).toMatchObject({ status: 'refused', reason: 'utilisé par code (pid 7)' });
    expect([s.asked, used.asked]).toEqual([[], []]);
  });
  test('annuler ne fait rien ; définitif seulement s’il était offert', async () => {
    const no = setup({ answer: 'cancel' });
    await no.mine.list(no.home, true);
    expect(await no.mine.remove(no.at('film.mkv'))).toEqual({ status: 'cancelled' });
    expect(existsSync(no.at('film.mkv'))).toBe(true);
    const s = setup({ answer: 'delete' });
    await s.mine.list(s.home, true);
    expect(await s.mine.remove(s.at('film.mkv'))).toMatchObject({ status: 'deleted' });
    expect([existsSync(s.at('film.mkv')), existsSync(join(s.dataHome, 'Trash'))]).toEqual([false, false]);
    await s.mine.projects();
    expect(await s.mine.remove(s.at('Dev/seul'))).toEqual({ status: 'refused', reason: 'corbeille seulement' });
    expect(existsSync(s.at('Dev/seul/src/a.ts'))).toBe(true);
  });
});

describe('projets', () => {
  test('seule copie signalée, projet envoyé reconnu ; les dépendances s’enlèvent sans avertissement, les sources non', async () => {
    const s = setup();
    const bare = s.at('distant.git');
    git(s.home, 'init', '-q', '--bare', bare);
    const copie = s.at('Dev/copie');
    git(copie, 'init', '-q', '-b', 'main');
    git(copie, 'add', '.');
    git(copie, 'commit', '-qm', 'a');
    git(copie, 'remote', 'add', 'origin', bare);
    git(copie, 'push', '-q', 'origin', 'main');
    const v = await s.mine.projects();
    expect(v.items.map((i) => [i.name, i.risk])).toEqual([['seul', expect.stringMatching(/pas de git/)], ['copie', null]]);
    expect(v.items[0]!.changedAt).toBeGreaterThan(0);
    await s.mine.list(s.at('Dev/seul'), true);
    await s.mine.remove(s.at('Dev/seul/src'));
    expect(s.asked[0]).toMatchObject({ permanent: false, detail: expect.stringContaining('partie de ~/Dev/seul : pas de git') });
    await s.mine.remove(s.at('Dev/seul/node_modules'));
    expect(s.asked[1]).toMatchObject({ permanent: true });
    writeFileSync(join(copie, 'nouveau.txt'), 'x');
    expect((await s.mine.projects()).items.find((i) => i.name === 'copie')!.risk).toBe('changements pas enregistrés dans git');
  });
});

describe('corbeille', () => {
  test('même nom déjà pris (avec ou sans fiche) : numéroté, jamais écrasé ; nom encodé', () => {
    const { home, dataHome, at } = setup();
    mkdirSync(join(dataHome, 'Trash/files/vieux'), { recursive: true });
    expect(moveToTrash({ home, dataHome, path: at('vieux') })).toBe('vieux.2');
    expect(readdirSync(join(dataHome, 'Trash/files')).sort()).toEqual(['vieux', 'vieux.2']);
    expect(readdirSync(join(dataHome, 'Trash/info'))).toEqual(['vieux.2.trashinfo']);
    expect(trashInfo('/h/été 100%', new Date(2026, 0, 2, 3, 4, 5))).toBe('[Trash Info]\nPath=/h/%C3%A9t%C3%A9%20100%25\nDeletionDate=2026-01-02T03:04:05\n');
  });
  test('échec : rien n’a bougé et aucune fiche ne reste', () => {
    const { home, dataHome, at } = setup();
    mkdirSync(at('verrou'));
    renameSync(at('vieux'), at('verrou/vieux'));
    chmodSync(at('verrou'), 0o500);
    expect(() => moveToTrash({ home, dataHome, path: at('verrou/vieux') })).toThrow(/autre utilisateur/);
    chmodSync(at('verrou'), 0o700);
    expect([existsSync(at('verrou/vieux/a.bin')), readdirSync(join(dataHome, 'Trash/info'))]).toEqual([true, []]);
  });
});

test('historique : rien n’est compté libéré tant que c’est dans la corbeille', () => {
  expect(mineEvent({ path: '/h/x', sizeKB: 9, to: 'trash' }, 1).detail).toEqual({ freedKB: 0, done: ['trashed:/h/x'], refused: [] });
  expect(mineEvent({ path: '/h/x', sizeKB: 9, to: 'gone' }, 1).detail).toEqual({ freedKB: 9, done: ['deleted:/h/x'], refused: [] });
});
