import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { DISK_ROOT_SCRIPT, diskRootArgv, diskRootRunner, diskRootScript, rootUnavailable, runDiskRoot } from './diskRoot';

mkdirSync(join(homedir(), '.cache'), { recursive: true });
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

test('argv figé : pkexec n’est jamais dans l’argv, bash par chemin absolu, l’action seule en argument', () => {
  expect(diskRootArgv({ actions: ['pkg-cache'] })).toEqual(['/usr/bin/bash', '-c', DISK_ROOT_SCRIPT, 'computer-watcher-disk', 'pkg-cache']);
  expect(diskRootArgv({ actions: ['pkg-cache', 'journal'], trash: { fd: 5, names: ['a b'] } }).slice(4)).toEqual(['pkg-cache', 'journal', 'trash', 'a b']);
  // le script ne lit aucune variable d'environnement autre que celles qu'il fixe, et n'utilise que des chemins absolus
  expect(DISK_ROOT_SCRIPT).toContain('export PATH=/usr/bin:/bin');
  expect(DISK_ROOT_SCRIPT).toContain('/usr/bin/paccache');
  expect(DISK_ROOT_SCRIPT).toContain('/usr/bin/journalctl');
  expect(DISK_ROOT_SCRIPT).not.toMatch(/\$\{?(HOME|USER|XDG_|DISPLAY)/);
  expect(DISK_ROOT_SCRIPT).not.toMatch(/(^|[^.])\bsource\b|^\s*\. /m);
});

test('bash -n : script valide', () => {
  const r = spawnSync('/usr/bin/bash', ['-n', '-c', DISK_ROOT_SCRIPT]);
  expect(r.status).toBe(0);
});

describe('runDiskRoot (pkexec simulé)', () => {
  const runWith = (code: number, stderr = '', stdout = '') => {
    const calls: { cmd: string; args: string[] }[] = [];
    const run = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { code, stdout, stderr };
    };
    return { calls, run };
  };
  test('succès : pkexec /usr/bin/bash -c SCRIPT computer-watcher-disk <action>', async () => {
    const { calls, run } = runWith(0, '', '@@ journal 0 \n');
    expect(await runDiskRoot({ actions: ['journal'] }, run)).toEqual({ journal: { ok: true, cancelled: false } });
    expect(calls).toEqual([{ cmd: '/usr/bin/pkexec', args: diskRootArgv({ actions: ['journal'] }) }]);
  });
  test('plusieurs actions : un seul pkexec, un résultat chacune ; réponse manquante = échec ; rien à faire = rien lancé', async () => {
    const { calls, run } = runWith(0, '', '@@ pkg-cache 65 \n@@ journal 1 verrou occupé\n');
    expect(await runDiskRoot({ actions: ['pkg-cache', 'journal'], trash: { fd: 0, names: ['x'] } }, run)).toEqual({
      'pkg-cache': { ok: false, cancelled: false, error: expect.stringMatching(/installer pacman-contrib/) },
      journal: { ok: false, cancelled: false, error: expect.stringMatching(/code 1.*verrou occupé/) },
      trash: { ok: false, cancelled: false, error: expect.stringMatching(/aucune réponse/) },
    });
    expect(calls).toHaveLength(1);
    expect(await runDiskRoot({ actions: [] }, run)).toEqual({});
    expect(calls).toHaveLength(1);
  });
  test.each([126, 127])('pkexec %i (authentification annulée ou refusée) : annulé, pas une erreur', async (code) => {
    expect((await runDiskRoot({ actions: ['pkg-cache'] }, runWith(code, 'Error executing command as another user: Not authorized').run))['pkg-cache']).toEqual({ ok: false, cancelled: true });
    expect((await runDiskRoot({ actions: ['pkg-cache'] }, runWith(code).run))['pkg-cache']).toEqual({ ok: false, cancelled: true });
  });
  test('revue m-3 : outil introuvable dans le script → 67 « outil introuvable », jamais « annulé »', async () => {
    expect((await runDiskRoot({ actions: ['journal'] }, runWith(67, '/usr/bin/env').run))['journal']).toEqual({ ok: false, cancelled: false, error: expect.stringMatching(/outil introuvable/) });
    // 127 avec un message « not found » (commande introuvable) : pas un refus d'authentification
    expect((await runDiskRoot({ actions: ['journal'] }, runWith(127, 'env: not found').run))['journal']).toEqual({ ok: false, cancelled: false, error: expect.stringMatching(/introuvable/) });
  });
  test('65 : installer pacman-contrib ; 66 : distribution non prise en charge ; autre : code et dernier message', async () => {
    expect((await runDiskRoot({ actions: ['pkg-cache'] }, runWith(65).run))['pkg-cache']).toEqual({ ok: false, cancelled: false, error: expect.stringMatching(/installer pacman-contrib/) });
    expect((await runDiskRoot({ actions: ['pkg-cache'] }, runWith(66).run))['pkg-cache']).toEqual({ ok: false, cancelled: false, error: expect.stringMatching(/distribution non prise en charge/) });
    expect((await runDiskRoot({ actions: ['journal'] }, runWith(1, 'a\nverrou occupé\n').run))['journal']).toEqual({ ok: false, cancelled: false, error: expect.stringMatching(/code 1.*verrou occupé/) });
  });
  test('action inconnue (impossible à typer) : refusée sans rien lancer', async () => {
    const { calls, run } = runWith(0);
    expect(await runDiskRoot({ actions: ['rm -rf /' as never] }, run)).toEqual({ 'rm -rf /': { ok: false, cancelled: false, error: expect.stringMatching(/refusée/) } });
    expect(calls).toEqual([]);
  });
});

describe('script exécuté sans root dans un faux système (chemins des outils remplacés)', () => {
  function fakeSystem(o: { paccache?: boolean; pacman?: boolean; aptGet?: boolean; osRelease?: string }) {
    const base = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-disk-root-')));
    made.push(base);
    const log = join(base, 'appels.log');
    const tool = (name: string) => {
      const p = join(base, name);
      writeFileSync(p, `#!/usr/bin/bash\necho "${name} $*" >> ${JSON.stringify(log)}\n`);
      chmodSync(p, 0o755);
      return p;
    };
    const bins = {
      paccache: o.paccache ? tool('paccache') : join(base, 'absent-paccache'),
      pacman: o.pacman ? tool('pacman') : join(base, 'absent-pacman'),
      aptGet: o.aptGet ? tool('apt-get') : join(base, 'absent-apt-get'),
      journalctl: tool('journalctl'),
      osRelease: join(base, 'os-release'),
    };
    if (o.osRelease !== undefined) writeFileSync(bins.osRelease, o.osRelease);
    const run = (...actions: string[]) => {
      const r = spawnSync('/usr/bin/bash', ['-c', diskRootScript(bins), 'computer-watcher-disk', ...actions], { encoding: 'utf8', env: {} });
      const codes = [...r.stdout.matchAll(/^@@ \S+ (\d+)/gm)].map((m) => Number(m[1]));
      return { code: r.status !== 0 ? r.status : codes.length === 1 ? codes[0] : codes, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
    };
    return { run, bins };
  }
  test('Arch avec paccache : paccache -rk2', () => {
    expect(fakeSystem({ paccache: true, pacman: true, osRelease: 'ID=arch\n' }).run('pkg-cache')).toEqual({ code: 0, calls: ['paccache -rk2'] });
  });
  test('cache réduit davantage : versions gardées, puis paquets désinstallés ; valeur inconnue ou en double refusée', () => {
    const s = () => fakeSystem({ paccache: true, pacman: true, osRelease: 'ID=arch\n' });
    expect(s().run('pkg-cache:installed')).toEqual({ code: 0, calls: ['paccache -rk2', 'paccache -ruk0'] });
    expect(s().run('pkg-cache:one')).toEqual({ code: 0, calls: ['paccache -rk1', 'paccache -ruk0'] });
    expect(s().run('pkg-cache:zero')).toEqual({ code: 64, calls: [] });
    expect(diskRootArgv({ actions: ['pkg-cache', 'journal'], pkgKeep: 'one' }).slice(4)).toEqual(['pkg-cache:one', 'journal']);
    expect(diskRootArgv({ actions: ['pkg-cache'], pkgKeep: 'two' }).slice(4)).toEqual(['pkg-cache']);
  });
  test('Manjaro (ID_LIKE=arch) sans paccache : 65, rien lancé', () => {
    expect(fakeSystem({ pacman: true, osRelease: 'ID=manjaro\nID_LIKE=arch\n' }).run('pkg-cache')).toEqual({ code: 65, calls: [] });
  });
  test('Debian : apt-get clean', () => {
    expect(fakeSystem({ aptGet: true, osRelease: 'ID=debian\n' }).run('pkg-cache')).toEqual({ code: 0, calls: ['apt-get clean'] });
  });
  test('distribution non reconnue sans gestionnaire : 66', () => {
    expect(fakeSystem({ osRelease: 'ID=autre\n' }).run('pkg-cache')).toEqual({ code: 66, calls: [] });
  });
  test('pacman et apt-get présents, os-release qui désigne Debian : apt-get', () => {
    expect(fakeSystem({ paccache: true, pacman: true, aptGet: true, osRelease: 'ID="ubuntu"\nID_LIKE=debian\n' }).run('pkg-cache')).toEqual({ code: 0, calls: ['apt-get clean'] });
  });
  test('revue m-3 : journalctl absent → 67, rien lancé (jamais 127)', () => {
    const s = fakeSystem({});
    const bins = s.bins;
    rmSync(bins.journalctl);
    expect(s.run('journal')).toEqual({ code: 67, calls: [] });
  });
  test('journal : journalctl --vacuum-size=500M', () => {
    expect(fakeSystem({}).run('journal')).toEqual({ code: 0, calls: ['journalctl --vacuum-size=500M'] });
  });
  test('action inconnue ou arguments en trop : 64, rien lancé', () => {
    const s = fakeSystem({ paccache: true, pacman: true, osRelease: 'ID=arch\n' });
    expect(s.run('tout')).toEqual({ code: 64, calls: [] });
    for (const bad of [[], ['journal', 'en-trop'], ['journal', 'journal'], ['trash'], ['journal', 'trash', '../x'], ['trash', 'a', '..'], ['trash', '']]) expect(s.run(...bad), bad.join(' ')).toEqual({ code: 64, calls: [] });
  });
  test('cache de paquets puis journaux : un échec n’empêche pas la suite', () => {
    expect(fakeSystem({ pacman: true, osRelease: 'ID=arch\n' }).run('pkg-cache', 'journal')).toEqual({ code: [65, 0], calls: ['journalctl --vacuum-size=500M'] });
  });
  test('corbeille : seuls les noms donnés partent, liens jamais suivis ; pas la corbeille du demandeur → 68', () => {
    const base = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-disk-root-')));
    made.push(base);
    const files = join(base, 'Trash/files');
    for (const d of ["l'un", '-rf', 'garde', 'copie']) mkdirSync(join(files, d, 'sous'), { recursive: true });
    mkdirSync(join(base, 'precieux'));
    writeFileSync(join(base, 'precieux/these.odt'), 'x');
    symlinkSync(join(base, 'precieux'), join(files, "l'un/lien"));
    symlinkSync(join(base, 'precieux'), join(files, 'lien'));
    const run = (dir: string, uid: string | undefined, ...names: string[]) => {
      const fd = openSync(dir, 'r');
      const r = spawnSync('/usr/bin/bash', ['-c', DISK_ROOT_SCRIPT, 'computer-watcher-disk', 'trash', ...names], { stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', env: uid === undefined ? {} : { PKEXEC_UID: uid } });
      closeSync(fd);
      return r.stdout.trim();
    };
    const me = String(process.getuid!());
    expect(run(files, undefined, 'copie')).toBe('@@ trash 68');
    expect(run(files, '0', 'copie')).toBe('@@ trash 68');
    expect(run(base, me, 'precieux')).toBe('@@ trash 68');
    expect(readdirSync(files)).toHaveLength(5);
    expect(run(files, me, "l'un", '-rf', 'lien', 'absent')).toBe('@@ trash 0');
    expect(readdirSync(files).sort()).toEqual(['copie', 'garde']);
    expect(readdirSync(join(base, 'precieux'))).toEqual(['these.odt']);
  });
});

test('pkexec simulé (PROC_WATCH_DISK_ROOT_FAKE=1) : seulement hors paquet, rien n’est lancé', async () => {
  const fake = diskRootRunner({ PROC_WATCH_DISK_ROOT_FAKE: '1' }, false);
  expect(fake.fake).toBe(true);
  expect(await runDiskRoot({ actions: ['pkg-cache'], trash: { fd: 0, names: ['journal'] } }, fake.run)).toEqual({ 'pkg-cache': { ok: true, cancelled: false }, trash: { ok: true, cancelled: false } });
  expect(diskRootRunner({ PROC_WATCH_DISK_ROOT_FAKE: '1' }, true).fake).toBe(false);
  expect(diskRootRunner({}, false).fake).toBe(false);
});

test('famille root indisponible : pacman sans paccache → « installer pacman-contrib »', () => {
  const has = (set: string[]) => (p: string) => set.includes(p);
  expect(rootUnavailable('pkg-cache', has(['/usr/bin/pacman']))).toMatch(/installer pacman-contrib/);
  expect(rootUnavailable('pkg-cache', has(['/usr/bin/pacman', '/usr/bin/paccache']))).toBeNull();
  expect(rootUnavailable('pkg-cache', has(['/usr/bin/apt-get']))).toBeNull();
  expect(rootUnavailable('pkg-cache', has([]))).toMatch(/non prise en charge/);
  expect(rootUnavailable('journal', has(['/usr/bin/journalctl']))).toBeNull();
  expect(rootUnavailable('journal', has([]))).toMatch(/journalctl/);
  void execFileSync;
});
