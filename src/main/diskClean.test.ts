import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { familyRoots, type FamilyId, type FamilyRoots } from '../core/disk/families';
import { cleanFamilies, defaultTrashLocked, diskCleanEvent, onePerDisk, realProcByName, removalReason, staticRefusal, type CleanDeps } from './diskClean';
import { runDiskRoot, type RootRequest, type RootResults } from './diskRoot';

// HOME et XDG temporaires sous ~/.cache/pw-disk-* (même disque que le dossier personnel, jamais les vrais caches)
mkdirSync(join(homedir(), '.cache'), { recursive: true });
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function fakeHome() {
  const base = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-disk-clean-')));
  made.push(base);
  const home = join(base, 'home');
  const roots: FamilyRoots = { home, configHome: join(home, '.config'), dataHome: join(home, '.local/share'), cacheHome: join(home, '.cache') };
  const fill = (p: string, kb = 4) => {
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, Buffer.alloc(kb * 1024, 1));
  };
  fill(join(home, '.npm/_cacache/content-v2/sha512/ab/cd'));
  fill(join(home, '.npm/_cacache/index-v5/ab/cd')); // signature de npm
  fill(join(home, '.npm/_logs/garde.log')); // voisin : jamais touché
  fill(join(home, '.cache/uv/wheels/x.whl'));
  fill(join(home, '.cache/uv/CACHEDIR.TAG'), 1); // signature de uv
  fill(join(home, '.cache/voisin/garde'));
  for (const v of ['chromium-1140', 'chromium-1155', 'firefox-1466']) fill(join(home, '.cache/ms-playwright', v, 'bin'));
  fill(join(home, '.cache/ms-playwright/.links/l'));
  fill(join(home, '.local/share/Trash/files/vieux.txt'));
  mkdirSync(join(home, '.local/share/Trash/files/dossier/sous'), { recursive: true });
  fill(join(home, '.local/share/Trash/info/vieux.txt.trashinfo'));
  const precious = join(base, 'precieux');
  fill(join(precious, 'these.odt'));
  return { base, home, roots, precious };
}

const OK = { ok: true, cancelled: false };
/** Tout réussit, un appel noté par passage administrateur. */
const rootOk = (calls: string[][]) => async (r: RootRequest): Promise<RootResults> => {
  calls.push([...r.actions, ...(r.trash ? ['trash', ...r.trash.names] : [])]);
  return Object.fromEntries([...r.actions, 'trash'].map((a) => [a, OK]));
};

/** Dépendances neutres : confirmation acceptée, personne n'utilise rien, statfs qui « libère » 1000 Ko par appel. */
function deps(roots: FamilyRoots, o: Partial<CleanDeps> = {}) {
  let avail = 5000;
  const asked: { message: string; detail: string }[] = [];
  const d: CleanDeps = {
    roots,
    confirm: async (s) => {
      asked.push(s);
      return true;
    },
    dirUser: () => null,
    procByName: () => null,
    statfs: () => ({ availKB: (avail += 1000) }),
    runRoot: rootOk([]),
    mountinfo: () => '',
    sizes: { npm: 8 * 1024 * 1024, uv: 1024 },
    rootUnavailable: () => null,
    ...o,
  };
  return { d, asked };
}

describe('cleanFamilies', () => {
  test('npm et uv : arbres supprimés, voisins intacts, freedKB = différence statfs, confirmation récapitulative', async () => {
    const { home, roots } = fakeHome();
    const { d, asked } = deps(roots);
    const r = await cleanFamilies(['npm', 'uv'], d);
    expect(r).toEqual({ freedKB: 1000, estimatedKB: 8 * 1024 * 1024 + 1024, done: ['npm', 'uv'], refused: [], cancelled: false });
    expect(existsSync(join(home, '.npm/_cacache'))).toBe(false);
    expect(existsSync(join(home, '.cache/uv'))).toBe(false);
    expect(existsSync(join(home, '.npm/_logs/garde.log'))).toBe(true);
    expect(existsSync(join(home, '.cache/voisin/garde'))).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0].message).toMatch(/Libérer/);
    expect(asked[0].detail).toMatch(/Cache npm[^\n]*8,0 Go/);
    expect(asked[0].detail).toMatch(/Cache uv[^\n]*1 Mo/);
    expect(asked[0].detail).toMatch(/définitif/i);
  });

  test('cache remplacé par un lien vers un dossier précieux : refus « lien symbolique », rien hors du cache supprimé', async () => {
    const { home, roots, precious } = fakeHome();
    rmSync(join(home, '.cache/uv'), { recursive: true });
    symlinkSync(precious, join(home, '.cache/uv'));
    const { d } = deps(roots);
    const r = await cleanFamilies(['uv', 'npm'], d);
    expect(r.refused).toEqual([{ id: 'uv', reason: '~/.cache/uv : lien symbolique, refusé (jamais suivi)' }]);
    expect(r.done).toEqual(['npm']);
    expect(readdirSync(precious)).toEqual(['these.odt']);
    expect(existsSync(join(home, '.cache/uv'))).toBe(true); // le lien lui-même reste
  });

  test('cache utilisé (npm en cours) : refus avec nom et pid, rien supprimé, pas de confirmation', async () => {
    const { home, roots } = fakeHome();
    const npmDir = join(home, '.npm/_cacache');
    const { d, asked } = deps(roots, { dirUser: (dir) => (dir === npmDir ? { pid: 4242, name: 'npm' } : null) });
    const r = await cleanFamilies(['npm'], d);
    expect(r).toEqual({ freedKB: 0, done: [], refused: [{ id: 'npm', reason: 'utilisé par npm (pid 4242)' }], cancelled: false });
    expect(existsSync(npmDir)).toBe(true);
    expect(asked).toHaveLength(0);
  });

  test('outil de la famille en cours (par nom) : refus', async () => {
    const { home, roots } = fakeHome();
    const { d } = deps(roots, { procByName: (names) => (names.includes('uv') ? { pid: 77, name: 'uv' } : null) });
    const r = await cleanFamilies(['uv'], d);
    expect(r.refused).toEqual([{ id: 'uv', reason: 'utilisé par uv (pid 77)' }]);
    expect(existsSync(join(home, '.cache/uv'))).toBe(true);
  });

  test('utilisé juste après la confirmation (revérification) : refus, rien supprimé', async () => {
    const { home, roots } = fakeHome();
    let confirmed = false;
    const { d } = deps(roots, {
      confirm: async () => (confirmed = true),
      dirUser: () => (confirmed ? { pid: 9, name: 'node' } : null),
    });
    const r = await cleanFamilies(['npm'], d);
    expect(r.refused).toEqual([{ id: 'npm', reason: 'utilisé par node (pid 9)' }]);
    expect(existsSync(join(home, '.npm/_cacache'))).toBe(true);
  });

  test('point de montage sous un cache (mountinfo) : refus, rien supprimé', async () => {
    const { home, roots } = fakeHome();
    const mi = `1 2 0:99 / ${join(home, '.cache/uv/wheels')} rw - tmpfs t rw\n`;
    const { d } = deps(roots, { mountinfo: () => mi });
    const r = await cleanFamilies(['uv'], d);
    expect(r.refused).toEqual([{ id: 'uv', reason: expect.stringMatching(/point de montage/) }]);
    expect(existsSync(join(home, '.cache/uv/wheels/x.whl'))).toBe(true);
  });

  test('confirmation refusée : cancelled, rien supprimé', async () => {
    const { home, roots } = fakeHome();
    const { d } = deps(roots, { confirm: async () => false });
    const r = await cleanFamilies(['npm', 'uv'], d);
    expect(r).toEqual({ freedKB: 0, done: [], refused: [], cancelled: true });
    expect(existsSync(join(home, '.npm/_cacache'))).toBe(true);
    expect(existsSync(join(home, '.cache/uv'))).toBe(true);
  });

  test('navigateurs de test : seules les anciennes versions supprimées', async () => {
    const { home, roots } = fakeHome();
    const r = await cleanFamilies(['test-browsers'], deps(roots).d);
    expect(r.done).toEqual(['test-browsers']);
    expect(readdirSync(join(home, '.cache/ms-playwright')).sort()).toEqual(['.links', 'chromium-1155', 'firefox-1466']);
  });

  test('corbeille : contenu de files et info supprimé, dossiers gardés', async () => {
    const { home, roots } = fakeHome();
    const r = await cleanFamilies(['trash'], deps(roots).d);
    expect(r.done).toEqual(['trash']);
    expect(readdirSync(join(home, '.local/share/Trash/files'))).toEqual([]);
    expect(readdirSync(join(home, '.local/share/Trash/info'))).toEqual([]);
  });

  test('famille absente : refus « introuvable », sans confirmation', async () => {
    const { roots } = fakeHome();
    const { d, asked } = deps(roots);
    const r = await cleanFamilies(['cargo'], d);
    expect(r.refused).toEqual([{ id: 'cargo', reason: 'introuvable' }]);
    expect(asked).toHaveLength(0);
  });

  test('ids inconnus ou dupliqués : rejetés avant toute action', async () => {
    const { home, roots } = fakeHome();
    const { d, asked } = deps(roots);
    await expect(cleanFamilies(['npm', 'npm'] as FamilyId[], d)).rejects.toThrow(/refusée/);
    await expect(cleanFamilies(['npm', '../x'] as unknown as FamilyId[], d)).rejects.toThrow(/refusée/);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(home, '.npm/_cacache'))).toBe(true);
  });

  test('root : un seul passage administrateur pour toutes les familles, un résultat chacune ; annulation = « annulé »', async () => {
    const { roots } = fakeHome();
    const calls: string[][] = [];
    const both = await cleanFamilies(['pkg-cache', 'npm', 'journal'], deps(roots, { runRoot: rootOk(calls), rootPresent: () => true }).d);
    expect(calls).toEqual([['pkg-cache', 'journal']]);
    expect(both.done).toEqual(['npm', 'pkg-cache', 'journal']);
    const { d } = deps(roots, {
      runRoot: async () => ({ 'pkg-cache': { ok: false, cancelled: false, error: 'raté' }, journal: { ok: false, cancelled: true } }), rootPresent: () => true,
    });
    expect((await cleanFamilies(['pkg-cache', 'journal'], d)).refused).toEqual([{ id: 'pkg-cache', reason: 'raté' }, { id: 'journal', reason: 'annulé' }]);
  });

  describe('corbeille avec des fichiers créés par root', () => {
    /** « bolt » : dossier non modifiable ; l'utilisateur de l'app est simulé différent, il lui paraît donc étranger. */
    function lockedTrash() {
      const h = fakeHome();
      const trash = join(h.home, '.local/share/Trash');
      const deep = join(trash, 'files/bolt/node_modules');
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(trash, 'files/bolt/app.ts'), 'x');
      writeFileSync(join(deep, 'x.js'), 'x');
      chmodSync(deep, 0o555);
      writeFileSync(join(trash, 'info/bolt.trashinfo'), 'x');
      writeFileSync(join(trash, 'info/orpheline.trashinfo'), 'x');
      const uid = process.getuid!();
      const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
      return { ...h, trash, deep, uid, done: () => (spy.mockRestore(), existsSync(deep) && chmodSync(deep, 0o755)) };
    }

    test('mot de passe annulé : l’élément reste entier avec sa fiche, tout le reste est vidé, message lisible', async () => {
      const t = lockedTrash();
      try {
        const { d, asked } = deps(t.roots, { trashLocked: defaultTrashLocked, runRoot: async () => ({ trash: { ok: false, cancelled: true } }) });
        const r = await cleanFamilies(['trash'], d);
        expect(asked[0]!.detail).toContain('Corbeille — taille inconnue (une partie créée par root : mot de passe demandé)');
        expect(r.done).toEqual([]);
        expect(r.refused).toEqual([{ id: 'trash', reason: 'bolt : fichiers créés par root, mot de passe annulé (le reste est vidé)' }]);
        expect(readdirSync(join(t.trash, 'files'))).toEqual(['bolt']);
        expect(readdirSync(join(t.trash, 'files/bolt')).sort()).toEqual(['app.ts', 'node_modules']);
        expect(readdirSync(join(t.trash, 'info'))).toEqual(['bolt.trashinfo']);
      } finally {
        t.done();
      }
    });

    test('mot de passe donné : le vrai script finit le travail, dans le même passage que les autres familles', async () => {
      const t = lockedTrash();
      try {
        let passes = 0;
        const { d } = deps(t.roots, {
          rootPresent: () => true,
          runRoot: (req) => runDiskRoot({ actions: [], trash: req.trash }, async (_pkexec, args, o) => {
            passes++;
            expect(req.actions).toEqual(['journal']);
            chmodSync(t.deep, 0o755); // ce que root peut faire
            const p = spawnSync(args[0]!, args.slice(1), { stdio: [o.stdin!, 'pipe', 'pipe'], encoding: 'utf8', env: { PKEXEC_UID: String(t.uid) } });
            return { code: p.status!, stdout: p.stdout, stderr: p.stderr };
          }).then((r) => ({ ...r, journal: OK })),
        });
        const r = await cleanFamilies(['trash', 'journal'], d);
        expect(r.refused).toEqual([]);
        expect(r.done).toEqual(['journal', 'trash']);
        expect(passes).toBe(1);
        expect(readdirSync(join(t.trash, 'files'))).toEqual([]);
        expect(readdirSync(join(t.trash, 'info'))).toEqual([]);
      } finally {
        t.done();
      }
    });

    test('dossiers en lecture seule de l’utilisateur (cache Go…) : vidés sans administrateur', async () => {
      const { home, roots } = fakeHome();
      const ro = join(home, '.local/share/Trash/files/go/mod');
      mkdirSync(ro, { recursive: true });
      writeFileSync(join(ro, 'a.go'), 'x');
      chmodSync(ro, 0o555);
      chmodSync(join(ro, '..'), 0o555);
      const calls: string[][] = [];
      expect(await defaultTrashLocked(join(home, '.local/share/Trash/files'))).toBe(false);
      const r = await cleanFamilies(['trash'], deps(roots, { runRoot: rootOk(calls) }).d);
      expect(r.done).toEqual(['trash']);
      expect(calls).toEqual([]);
      expect(readdirSync(join(home, '.local/share/Trash/files'))).toEqual([]);
    });

    test('raison lisible : jamais « /proc/self/fd »', () => {
      expect(removalReason(Object.assign(new Error("EACCES: permission denied, unlink '/proc/self/fd/129/.gitignore'"), { code: 'EACCES' }))).toMatch(/^contient des fichiers créés par un autre utilisateur/);
      expect(removalReason(new Error('autre'))).toBe('autre');
    });
  });

  test('place libérée : les sous-volumes btrfs d’un même disque ne comptent qu’une fois', () => {
    const { home } = fakeHome();
    const mi = `30 1 0:31 /@ / rw - btrfs /dev/nvme0n1p2 rw\n31 30 0:31 /@home ${join(home, '.cache')} rw - btrfs /dev/nvme0n1p2 rw\n32 30 8:1 / ${join(home, '.npm')} rw - ext4 /dev/sda1 rw\n`;
    const paths = [home, join(home, '.cache/uv'), join(home, '.npm/_cacache'), join(home, 'absent')];
    expect(onePerDisk(paths, () => mi)).toEqual([home, join(home, '.npm/_cacache')]);
    expect(onePerDisk(paths, () => '')).toEqual([home]); // montages inconnus : par périphérique
    expect(onePerDisk(paths, () => { throw new Error('illisible'); })).toEqual([home]);
  });

  test('root : gestionnaire de paquets en cours → refus, pkexec jamais lancé', async () => {
    const { roots } = fakeHome();
    const calls: string[][] = [];
    const { d } = deps(roots, {
      runRoot: rootOk(calls),
      rootPresent: () => true,
      procByName: (names) => (names.includes('pacman') ? { pid: 5, name: 'pacman' } : null),
    });
    const r = await cleanFamilies(['pkg-cache'], d);
    expect(r.refused).toEqual([{ id: 'pkg-cache', reason: 'utilisé par pacman (pid 5)' }]);
    expect(calls).toEqual([]);
  });

  test('appli ouverte (profil utilisé) : cache refusé, rien supprimé', async () => {
    const { home, roots } = fakeHome();
    const put = (p: string) => {
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, 'x');
    };
    put(join(home, '.cache/google-chrome/Default/Cache/Cache_Data/f_000001'));
    put(join(home, '.config/google-chrome/Default/Preferences'));
    const { d } = deps(roots, { dirUser: (dir) => (dir === join(home, '.config/google-chrome') ? { pid: 4242, name: 'chrome' } : null) });
    const r = await cleanFamilies(['app-chrome'], d);
    expect(r.refused).toEqual([{ id: 'app-chrome', reason: 'Chrome est ouvert : utilisé par chrome (pid 4242)' }]);
    expect(existsSync(join(home, '.cache/google-chrome/Default/Cache/Cache_Data/f_000001'))).toBe(true);
  });

  test('appli fermée : seul le cache part, le profil reste', async () => {
    const { home, roots } = fakeHome();
    const put = (p: string) => {
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, 'x');
    };
    put(join(home, '.config/Code/Cache/Cache_Data/f_000001'));
    put(join(home, '.config/Code/GPUCache/data_0'));
    put(join(home, '.config/Code/User/settings.json'));
    const { d } = deps(roots);
    const r = await cleanFamilies(['app-vscode'], d);
    expect(r.done).toEqual(['app-vscode']);
    expect(existsSync(join(home, '.config/Code/Cache'))).toBe(false);
    expect(existsSync(join(home, '.config/Code/GPUCache'))).toBe(false);
    expect(existsSync(join(home, '.config/Code/User/settings.json'))).toBe(true);
  });

  test('cache d’appli qui ne ressemble pas à un cache : refusé', async () => {
    const { home, roots } = fakeHome();
    mkdirSync(join(home, '.cache/spotify/photos'), { recursive: true });
    const { d } = deps(roots);
    const r = await cleanFamilies(['app-spotify'], d);
    expect(r.refused[0]?.reason).toMatch(/ne ressemble pas à un cache de Spotify/);
    expect(existsSync(join(home, '.cache/spotify/photos'))).toBe(true);
  });
});

test('événement disk_clean : libéré, familles, refus (rien si aucune action)', () => {
  expect(diskCleanEvent({ freedKB: 10, done: ['npm'], refused: [{ id: 'uv', reason: 'x' }], cancelled: false }, 5)).toEqual({
    ts: 5, type: 'disk_clean', groupKey: null, detail: { freedKB: 10, done: ['npm'], refused: [{ id: 'uv', reason: 'x' }] },
  });
  expect(diskCleanEvent({ freedKB: 0, done: [], refused: [], cancelled: true }, 5)).toBeNull();
});

test('realProcByName : par nom (comm), utilisateur courant seulement, jamais l’app ni ses descendants', () => {
  const base = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-disk-proc-')));
  made.push(base);
  const proc = (pid: number, ppid: number, comm: string) => {
    mkdirSync(join(base, String(pid)));
    writeFileSync(join(base, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} 0 0`);
    writeFileSync(join(base, String(pid), 'comm'), `${comm}\n`);
  };
  proc(100, 1, 'computer-watche');
  proc(101, 100, 'npm'); // descendant de l'app : ignoré
  proc(200, 1, 'bash');
  proc(201, 200, 'npm');
  expect(realProcByName(['npm', 'npx'], { procRoot: base, selfPid: 100, uid: process.getuid!() })).toEqual({ pid: 201, name: 'npm' });
  expect(realProcByName(['cargo'], { procRoot: base, selfPid: 100, uid: process.getuid!() })).toBeNull();
  expect(realProcByName(['npm'], { procRoot: base, selfPid: 100, uid: process.getuid!() + 1 })).toBeNull();
});

test('staticRefusal : lien symbolique visible dans la liste, sans parcourir les processus', () => {
  const { home, roots, precious } = fakeHome();
  rmSync(join(home, '.cache/uv'), { recursive: true });
  symlinkSync(precious, join(home, '.cache/uv'));
  expect(staticRefusal('uv', { roots, mountinfo: () => '' })).toMatch(/lien symbolique/);
  expect(staticRefusal('npm', { roots, mountinfo: () => '' })).toBeNull();
});

test('root indisponible (pacman sans paccache) : refus avec la raison, pkexec jamais lancé', async () => {
  const { roots } = fakeHome();
  const calls: string[][] = [];
  const { d, asked } = deps(roots, {
    runRoot: rootOk(calls),
    rootPresent: () => true,
    rootUnavailable: (id) => (id === 'pkg-cache' ? 'indisponible : installer pacman-contrib (paccache)' : null),
  });
  const r = await cleanFamilies(['pkg-cache'], d);
  expect(r.refused).toEqual([{ id: 'pkg-cache', reason: 'indisponible : installer pacman-contrib (paccache)' }]);
  expect(calls).toEqual([]);
  expect(asked).toHaveLength(0);
});

test('lien symbolique au milieu du chemin (~/.npm → ailleurs) : refus avant la confirmation, rien supprimé', async () => {
  const { base, home, roots } = fakeHome();
  const elsewhere = join(base, 'ailleurs-npm');
  mkdirSync(join(elsewhere, '_cacache'), { recursive: true });
  writeFileSync(join(elsewhere, '_cacache', 'garde'), 'x');
  rmSync(join(home, '.npm'), { recursive: true });
  symlinkSync(elsewhere, join(home, '.npm'));
  const { d, asked } = deps(roots);
  const r = await cleanFamilies(['npm'], d);
  expect(r.refused).toEqual([{ id: 'npm', reason: expect.stringMatching(/lien symbolique dans le chemin/) }]);
  expect(asked).toHaveLength(0);
  expect(readdirSync(join(elsewhere, '_cacache'))).toEqual(['garde']);
});

describe('revue de sécurité (reproductions)', () => {
  test('I1 (a) : XDG_CACHE_HOME=$HOME — ~/uv/src/main.py (un projet) n’est jamais supprimé, refus « racine XDG inhabituelle »', async () => {
    const { home } = fakeHome();
    mkdirSync(join(home, 'uv/src'), { recursive: true });
    writeFileSync(join(home, 'uv/src/main.py'), 'mon projet');
    mkdirSync(join(home, 'pip'), { recursive: true });
    writeFileSync(join(home, 'pip/notes.txt'), 'n');
    const roots = familyRoots({ XDG_CACHE_HOME: home, XDG_DATA_HOME: home }, home);
    const { d, asked } = deps(roots);
    const r = await cleanFamilies(['uv', 'pip'], d);
    expect(r.done).toEqual([]);
    expect(r.refused.map((x) => x.id)).toEqual(['uv', 'pip']);
    for (const x of r.refused) expect(x.reason).toMatch(/racine XDG inhabituelle/);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(home, 'uv/src/main.py'))).toBe(true);
  });

  test('cache vidé par son outil : rien à faire, pas « ne ressemble pas à un cache »', () => {
    const home = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-disk-vide-')));
    try {
      mkdirSync(join(home, '.cache/yay'), { recursive: true });
      expect(staticRefusal('yay', { roots: familyRoots({}, home), mountinfo: () => '' })).toBeNull();
      writeFileSync(join(home, '.cache/yay/notes.txt'), 'x');
      expect(staticRefusal('yay', { roots: familyRoots({}, home), mountinfo: () => '' })).toMatch(/ne ressemble pas à un cache de yay/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  test('I1 (b) : dossier sans signature de l’outil (~/.cache/uv qui est un projet) : « ne ressemble pas à un cache de uv »', async () => {
    const { home, roots } = fakeHome();
    rmSync(join(home, '.cache/uv'), { recursive: true });
    mkdirSync(join(home, '.cache/uv/src'), { recursive: true });
    writeFileSync(join(home, '.cache/uv/src/main.py'), 'x');
    const { d, asked } = deps(roots);
    const r = await cleanFamilies(['uv'], d);
    expect(r.refused).toEqual([{ id: 'uv', reason: 'ne ressemble pas à un cache de uv' }]);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(home, '.cache/uv/src/main.py'))).toBe(true);
  });

  test('I1 (c) : la confirmation liste les chemins exacts qui seront supprimés, avec la taille de chacun', async () => {
    const { home, roots } = fakeHome();
    const sizes = new Map([[join(home, '.npm/_cacache'), 2048], [join(home, '.cache/ms-playwright/chromium-1140'), 1024]]);
    const { d, asked } = deps(roots, { pathSizes: async (ps) => new Map(ps.filter((p) => sizes.has(p)).map((p) => [p, sizes.get(p)!])) });
    await cleanFamilies(['npm', 'test-browsers', 'trash'], d);
    const t = asked[0].detail;
    expect(t).toContain(`${join(home, '.npm/_cacache')} (2 Mo)`);
    expect(t).toContain(`${join(home, '.cache/ms-playwright/chromium-1140')} (1 Mo)`);
    expect(t).not.toContain('chromium-1155');
    expect(t).toContain(`contenu de ${join(home, '.local/share/Trash/files')}`);
  });

  test('m-1 : process.noAsar jamais actif pendant la confirmation ni pendant pkexec, rétabli ensuite', async () => {
    const { roots } = fakeHome();
    const p = process as unknown as { noAsar?: boolean };
    const seen: (boolean | undefined)[] = [];
    const { d } = deps(roots, {
      confirm: async () => (seen.push(p.noAsar), true),
      runRoot: async () => (seen.push(p.noAsar), { journal: OK }),
      rootPresent: () => true,
    });
    const before = p.noAsar;
    await cleanFamilies(['npm', 'journal'], d);
    expect(seen.length).toBe(2);
    expect(seen.every((v) => !v)).toBe(true);
    expect(p.noAsar).toBe(before);
  });

  test('m-2 : nom de version aberrant — la vraie dernière version reste', async () => {
    const { home, roots } = fakeHome();
    mkdirSync(join(home, '.cache/ms-playwright/chromium-0999999999999999999999'), { recursive: true });
    const r = await cleanFamilies(['test-browsers'], deps(roots).d);
    expect(r.done).toEqual(['test-browsers']);
    expect(readdirSync(join(home, '.cache/ms-playwright')).sort()).toEqual(['.links', 'chromium-0999999999999999999999', 'chromium-1155', 'firefox-1466']);
  });
});

describe('revue n-1 à n-3 (reproductions)', () => {
  test('n-1 : XDG_CACHE_HOME=~/cachelink (lien vers HOME) — ~/pip gardé, refus avec le chemin réel', async () => {
    const { home } = fakeHome();
    mkdirSync(join(home, 'pip/wheels'), { recursive: true });
    writeFileSync(join(home, 'pip/README'), 'r');
    symlinkSync(home, join(home, 'cachelink'));
    const { d, asked } = deps(familyRoots({ XDG_CACHE_HOME: join(home, 'cachelink') }, home));
    const r = await cleanFamilies(['pip'], d);
    expect(r.refused).toEqual([{ id: 'pip', reason: `racine XDG inhabituelle (XDG_CACHE_HOME = ${join(home, 'cachelink')} → ${home}), refusé` }]);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(home, 'pip/README'))).toBe(true);
  });

  test('n-2 [Documents] : XDG_CACHE_HOME=~/Documents — ~/Documents/yarn/thesis.docx intact', async () => {
    const { home } = fakeHome();
    mkdirSync(join(home, 'Documents/yarn/v6'), { recursive: true });
    writeFileSync(join(home, 'Documents/yarn/v6/notes.md'), 'n');
    writeFileSync(join(home, 'Documents/yarn/thesis.docx'), 'T');
    const { d, asked } = deps(familyRoots({ XDG_CACHE_HOME: join(home, 'Documents') }, home));
    const r = await cleanFamilies(['yarn'], d);
    expect(r.done).toEqual([]);
    expect(r.refused[0].reason).toMatch(/racine XDG inhabituelle|ne ressemble pas/);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(home, 'Documents/yarn/thesis.docx'))).toBe(true);
  });

  test('n-1 : racine en lien vers le défaut (~/cache-lien → ~/.cache) acceptée ; la boîte montre le chemin réel', async () => {
    const { home } = fakeHome();
    symlinkSync(join(home, '.cache'), join(home, 'cache-lien'));
    const { d, asked } = deps(familyRoots({ XDG_CACHE_HOME: join(home, 'cache-lien') }, home));
    const r = await cleanFamilies(['uv'], d);
    expect(r.done).toEqual(['uv']);
    expect(asked[0].detail).toContain(`    ${join(home, '.cache/uv')} (`);
    expect(asked[0].detail).not.toContain('cache-lien');
  });

  test('n-3 : mesure des tailles plafonnée — au-delà, « taille inconnue (mesure trop longue) » ; phases signalées', async () => {
    const { roots } = fakeHome();
    const phases: string[] = [];
    const { d, asked } = deps(roots, { pathSizes: () => new Promise(() => {}), sizeTimeoutMs: 50, onPhase: (p) => phases.push(p) });
    await cleanFamilies(['npm'], d);
    expect(asked[0].detail).toContain('taille inconnue (mesure trop longue)');
    expect(phases).toEqual(['measuring', 'confirming', 'cleaning']);
  });
});

describe('revue de sécurité du lot 2 (reproductions)', () => {
  const put = (p: string) => {
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, 'x');
  };
  test('I-3 (a) : XDG_CACHE_HOME = ~/.config — le profil Chrome (~/.config/google-chrome) n’est jamais supprimé', async () => {
    const { home } = fakeHome();
    put(join(home, '.config/google-chrome/Default/Preferences'));
    put(join(home, '.config/BraveSoftware/Brave-Browser/Default/Preferences'));
    put(join(home, '.config/spotify/prefs'));
    const roots = familyRoots({ XDG_CACHE_HOME: join(home, '.config') }, home);
    const { d, asked } = deps(roots);
    const r = await cleanFamilies(['app-chrome', 'app-brave'], d);
    expect(r.done).toEqual([]);
    for (const x of r.refused) expect(x.reason).toMatch(/racine XDG inhabituelle.*même dossier que XDG_CONFIG_HOME/);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(home, '.config/google-chrome/Default/Preferences'))).toBe(true);
    expect(existsSync(join(home, '.config/BraveSoftware/Brave-Browser/Default/Preferences'))).toBe(true);
  });
  test('I-3 (b) : chemin de famille sous un profil d’appli (XDG_CACHE_HOME dans ~/.config/Code) : refus, rien supprimé', async () => {
    const { home } = fakeHome();
    const cache = join(home, '.config/Code/caches');
    put(join(cache, 'CACHEDIR.TAG'));
    put(join(cache, 'uv/CACHEDIR.TAG'));
    put(join(cache, 'uv/wheels/x.whl'));
    const roots = familyRoots({ XDG_CACHE_HOME: cache }, home);
    const { d, asked } = deps(roots);
    const r = await cleanFamilies(['uv'], d);
    expect(r.refused).toEqual([{ id: 'uv', reason: expect.stringMatching(/profil de VS Code/) }]);
    expect(asked).toHaveLength(0);
    expect(existsSync(join(cache, 'uv/wheels/x.whl'))).toBe(true);
  });
  test('I-3 (b) : cache d’appli qui contient un profil (XDG_CONFIG_HOME sous ~/.cache/spotify) : refus', async () => {
    const { home } = fakeHome();
    const cfg = join(home, '.cache/spotify/cfg');
    for (const n of ['autostart', 'dconf']) mkdirSync(join(cfg, n), { recursive: true });
    put(join(cfg, 'spotify/prefs'));
    put(join(home, '.cache/spotify/Data/x'));
    const roots = familyRoots({ XDG_CONFIG_HOME: cfg }, home);
    const { d } = deps(roots);
    const r = await cleanFamilies(['app-spotify'], d);
    expect(r.refused).toEqual([{ id: 'app-spotify', reason: expect.stringMatching(/profil de Spotify/) }]);
    expect(existsSync(join(cfg, 'spotify/prefs'))).toBe(true);
  });
});
