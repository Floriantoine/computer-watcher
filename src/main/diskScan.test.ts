import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { SunNode } from '../core/disk/sunTree';
import { createScanCache, readScanFile, scanHome, writeScanFile, type ScanCacheDeps, type ScanResult } from './diskScan';

/** Le processus enfant charge le point d'entrée TypeScript (en production : diskScanWorker.js construit). */
function runner(dir: string): string {
  const p = join(dir, 'runner.mjs');
  writeFileSync(p, `import { registerHooks } from 'node:module';
registerHooks({ resolve(spec, ctx, next) { try { return next(spec, ctx); } catch (e) { if (spec.startsWith('.')) return next(spec + '.ts', ctx); throw e; } } });
await import(${JSON.stringify(join(__dirname, 'diskScanWorker.ts'))});`);
  return p;
}

function tree() {
  const base = mkdtempSync(join(tmpdir(), 'pw-scan-'));
  const home = join(base, 'home');
  mkdirSync(join(home, 'a', 'b'), { recursive: true });
  writeFileSync(join(home, 'a', 'b', 'gros'), Buffer.alloc(1024 * 1024, 1));
  writeFileSync(join(home, 'petit'), 'x');
  symlinkSync('/', join(home, 'racine'));
  return { base, home };
}

test('scanHome : processus enfant à basse priorité, taille ≈ 1 Mo, lien vers / ignoré, progression', async () => {
  const { base, home } = tree();
  const ioniced: number[] = [];
  const progress: number[] = [];
  const r = await scanHome(home, { onProgress: (kb) => progress.push(kb), signal: new AbortController().signal }, {
    workerPath: runner(base), ionice: (pid) => ioniced.push(pid),
  });
  expect(r.tree.sizeKB).toBeGreaterThanOrEqual(1024);
  expect(r.tree.sizeKB).toBeLessThan(1200);
  expect(r.tree.children.map((c) => c.name)).not.toContain('racine');
  expect(r.tree.children[0]).toMatchObject({ name: 'a', path: join(home, 'a') });
  expect(r.truncated).toBe(false);
  expect(r.priority).toBe(19);
  expect(ioniced).toHaveLength(1);
  expect(ioniced[0]).toBeGreaterThan(0);
  expect(progress.at(-1)).toBeGreaterThanOrEqual(1024);
});

test('scanHome : AbortSignal → processus enfant tué par son PID, promesse rejetée', async () => {
  const { base, home } = tree();
  const ac = new AbortController();
  let pid = 0;
  const p = scanHome(home, { onProgress: () => {}, signal: ac.signal }, {
    workerPath: runner(base), ionice: (x) => {
      pid = x;
      ac.abort();
    },
    // le processus enfant attend avant de parcourir : l'annulation arrive pendant le parcours
    startDelayMs: 2000,
  });
  await expect(p).rejects.toThrow(/annulé/);
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow(); // plus vivant
});

test('cache de 10 min, une seule exécution à la fois, annulé 30 s après avoir quitté la page', async () => {
  let t = 0;
  const timers: { fn: () => void; at: number }[] = [];
  let runs = 0;
  const signals: AbortSignal[] = [];
  const cache = createScanCache({
    now: () => t,
    setTimeout: (fn, ms) => {
      const h = { fn, at: t + ms };
      timers.push(h);
      return h;
    },
    clearTimeout: (h) => timers.splice(timers.indexOf(h as never), 1),
    scan: (_o, signal) => {
      runs++;
      signals.push(signal);
      return new Promise((res, rej) => {
        signal.addEventListener('abort', () => rej(new Error('annulé')));
        queueMicrotask(() => res({ tree: { name: 'h', path: '/h', sizeKB: runs, children: [] }, truncated: false, at: t, priority: 19 }));
      });
    },
  });
  const a = cache.scan(() => {});
  const b = cache.scan(() => {});
  expect((await a).tree.sizeKB).toBe(1);
  expect((await b).tree.sizeKB).toBe(1);
  t += 9 * 60_000;
  expect((await cache.scan(() => {})).tree.sizeKB).toBe(1); // cache
  t += 2 * 60_000;
  expect((await cache.scan(() => {}, { force: false })).tree.sizeKB).toBe(2); // > 10 min
  expect((await cache.scan(() => {}, { force: true })).tree.sizeKB).toBe(3); // « Actualiser »
  expect(runs).toBe(3);
  // page quittée pendant un parcours : annulé après 30 s seulement
  t += 11 * 60_000;
  const c = cache.scan(() => {});
  cache.leave();
  expect(timers.at(-1)!.at - t).toBe(30_000);
  timers.at(-1)!.fn();
  await expect(c).rejects.toThrow(/annulé/);
  expect(signals.at(-1)!.aborted).toBe(true);
});

const n = (path: string, sizeKB: number, children: SunNode[] = []): SunNode => ({ name: path.split('/').pop()!, path, sizeKB, children });
/** Dossier personnel factice : `sizes` donne la taille de chaque dossier, `gone` ceux qui n'existent plus. */
function fake(o: Partial<ScanCacheDeps> = {}) {
  const s = { t: 1000, asked: [] as string[], saved: [] as ScanResult[], npm: 300, trash: 0, gone: new Set<string>(), hold: null as Promise<void> | null };
  const home = () => {
    const kids = [n('/h/docs', 500), n('/h/.cache', 200 + s.npm, [n('/h/.cache/vignettes', 200), n('/h/.cache/npm', s.npm)]), n('/h/.t', 100 + s.trash, [n('/h/.t/files', 100 + s.trash)])];
    return n('/h', kids.reduce((x, k) => x + k.sizeKB, 0), kids);
  };
  const cache = createScanCache({
    now: () => s.t, isDir: (p) => !s.gone.has(p), save: (r) => s.saved.push(r),
    scan: async ({ dir, depth, onProgress }, signal) => {
      s.asked.push(dir ? `${dir}:${depth}` : 'tout');
      onProgress(1);
      await s.hold;
      if (signal.aborted) throw new Error('annulé');
      const tree = home();
      const find = (x: SunNode): SunNode | undefined => (x.path === dir ? x : x.children.map(find).find(Boolean));
      return { tree: dir ? find(tree)! : tree, truncated: false, at: s.t, priority: 19 };
    },
    ...o,
  });
  const size = (tree: SunNode, p: string): number | undefined => (tree.path === p ? tree.sizeKB : tree.children.map((c) => size(c, p)).find((v) => v !== undefined));
  return { s, cache, size };
}
const noop = () => {};

test('arbre d’un lancement précédent : montré tout de suite, puis refait une fois', async () => {
  const old = { tree: n('/h', 42), truncated: false, at: 990, priority: null };
  let loads = 0;
  const { s, cache } = fake({ load: () => (loads++, old) });
  expect(cache.kept()).toMatchObject({ at: 990, stale: true, tree: { sizeKB: 42 } });
  expect((await cache.scan(noop)).tree.sizeKB).toBe(1100);
  expect(cache.kept()).toMatchObject({ at: 1000, stale: false });
  await cache.scan(noop);
  expect([s.asked, loads]).toEqual([['tout'], 1]);
});

test('retrait : arbre corrigé et gardé, sans aucun parcours', async () => {
  const { s, cache, size } = fake();
  await cache.scan(noop);
  cache.moved('/h/docs', 500, '/h/.t/files');
  const { tree } = await cache.scan(noop);
  expect([tree.sizeKB, size(tree, '/h/docs'), size(tree, '/h/.t/files')]).toEqual([1100, undefined, 600]);
  expect(s.asked).toEqual(['tout']);
  expect(s.saved.at(-1)!.tree).toBe(tree);
});

test('ménage : seuls les dossiers touchés sont relus ; disparus et hors du dossier personnel : aucun parcours', async () => {
  const { s, cache, size } = fake();
  await cache.scan(noop);
  s.npm = 10;
  s.t += 5000;
  cache.touched(['/h/.cache/npm', '/h/.cache/npm/dedans', '/var/cache/pacman/pkg']);
  expect(cache.kept()!.stale).toBe(true);
  const r = await cache.scan(noop);
  expect([r.tree.sizeKB, size(r.tree, '/h/.cache'), size(r.tree, '/h/.cache/npm'), r.at]).toEqual([810, 210, 10, 1000]);
  expect(s.asked).toEqual(['tout', '/h/.cache/npm:4']);
  s.gone.add('/h/.cache/npm');
  cache.touched(['/h/.cache/npm', '/var/cache/pacman/pkg']);
  expect(cache.kept()!.stale).toBe(false);
  expect((await cache.scan(noop)).tree.sizeKB).toBe(800);
  expect(s.asked).toHaveLength(2);
  // élément trop petit pour avoir son nœud, à la racine : tout est relu
  cache.touched(['/h/minuscule/x']);
  await cache.scan(noop);
  expect(s.asked.at(-1)).toBe('tout');
});

test('changement pendant un parcours : recommencé, jamais un arbre d’avant le retrait', async () => {
  const { s, cache, size } = fake();
  await cache.scan(noop);
  let release = noop;
  s.hold = new Promise((r) => (release = r));
  const p = cache.scan(noop, { force: true });
  cache.moved('/h/docs', 500);
  expect(cache.kept()).toMatchObject({ stale: true, tree: { sizeKB: 600 } }); // déjà corrigé à l'écran
  s.hold = null;
  release();
  expect(size((await p).tree, '/h')).toBe(1100);
  expect(s.asked).toEqual(['tout', 'tout', 'tout']);
});

test('« Actualiser » pendant une relecture partielle : tout est relu ; dossier disparu en route : aussi', async () => {
  const { s, cache } = fake();
  await cache.scan(noop);
  cache.touched(['/h/.cache']);
  const a = cache.scan(noop);
  const b = cache.scan(noop, { force: true });
  expect(await a).toBe(await b);
  expect(s.asked).toEqual(['tout', '/h/.cache:5', 'tout']);
  const other = fake({
    scan: async ({ dir }) => {
      if (dir) throw new Error('ENOENT');
      return { tree: n('/h', 7, [n('/h/a', 7)]), truncated: false, at: 0, priority: 19 };
    },
  });
  await other.cache.scan(noop);
  other.cache.touched(['/h/a']);
  expect((await other.cache.scan(noop)).tree.sizeKB).toBe(7);
});

test('échec : l’arbre connu reste, la demande suivante réessaie', async () => {
  let bad = false;
  const { s, cache } = fake({ scan: async () => {
    if (bad) throw new Error('panne');
    return { tree: n('/h', 5), truncated: false, at: 0, priority: 19 };
  } });
  await cache.scan(noop);
  bad = true;
  await expect(cache.scan(noop, { force: true })).rejects.toThrow('panne');
  expect(cache.kept()!.tree.sizeKB).toBe(5);
  bad = false;
  s.t += 11 * 60_000;
  expect((await cache.scan(noop)).at).toBe(s.t);
});

test('page quittée puis rouverte pendant l’annulation : le parcours reprend', async () => {
  let fire = noop;
  const { s, cache } = fake({ setTimeout: (fn) => (fire = fn), clearTimeout: noop });
  let release = noop;
  s.hold = new Promise((r) => (release = r));
  const a = cache.scan(noop);
  cache.leave();
  fire();
  const b = cache.scan(noop);
  s.hold = null;
  release();
  expect((await a).tree.sizeKB).toBe(1100);
  expect(await b).toBe(await a);
});

test('scanHome sur un sous-dossier : mêmes tailles que dans le parcours complet, niveaux limités', async () => {
  const { base, home } = tree();
  const o = { onProgress: noop, signal: new AbortController().signal };
  const d = { workerPath: runner(base), ionice: noop };
  const all = await scanHome(home, o, d);
  const part = await scanHome(join(home, 'a'), { ...o, depth: 1 }, d);
  expect(part.tree).toMatchObject({ name: 'a', path: join(home, 'a'), children: [{ name: 'b', children: [] }] });
  expect(Math.abs(part.tree.sizeKB - all.tree.children[0]!.sizeKB)).toBeLessThanOrEqual(8);
});

test('fichier gardé : 0600, relu à l’identique ; abîmé, d’un autre dossier personnel ou impossible à écrire : ignoré, rien ne traîne', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-scan-file-'));
  const f = join(dir, 'disk-scan.json');
  const r: ScanResult = { tree: n('/h', 9, [n('/h/a', 9)]), truncated: true, at: 5, priority: 19 };
  writeScanFile(f, r);
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(readScanFile(f, '/h')).toEqual({ ...r, priority: null });
  expect(readScanFile(f, '/autre')).toBeNull();
  for (const bad of ['{', '{}', JSON.stringify({ ...r, tree: { ...r.tree, children: [{ name: 'x' }] } }), JSON.stringify({ ...r, tree: { ...r.tree, sizeKB: '9' } })]) {
    writeFileSync(f, bad);
    expect(readScanFile(f, '/h')).toBeNull();
  }
  mkdirSync(join(dir, 'pris', 'x'), { recursive: true });
  expect(() => writeScanFile(join(dir, 'pris'), r)).toThrow();
  expect(readdirSync(dir).sort()).toEqual(['disk-scan.json', 'pris']);
  expect(existsSync(join(dir, 'absent'))).toBe(false);
});
