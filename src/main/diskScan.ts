// Parcours du dossier personnel pour le soleil de la page Disque : dans un processus enfant (le main reste fluide), à
// basse priorité (nice 19, ionice idle), avec budget de temps et d'entrées. Le résultat est gardé, aussi sur disque : la page
// le montre tout de suite, et seul ce qui a changé est relu.
import { execFile, fork } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnv, systemBin } from '../core/childEnv';
import { capTree, findNode, graft, isSunNode, rescanDirs, withMoved, type SunNode } from '../core/disk/sunTree';
import type { ScanRequest } from './diskScanWorker';

export interface ScanResult { tree: SunNode; truncated: boolean; at: number; priority: number | null }

export interface ScanDeps {
  /** Point d'entrée du processus enfant (défaut : diskScanWorker.js à côté du main construit). */
  workerPath?: string;
  /** Classe d'E/S « idle » pour le processus enfant (défaut : `ionice -c3 -p <pid>`, échec ignoré). */
  ionice?: (pid: number) => void;
  /** Tests : attente du processus enfant avant le parcours. */
  startDelayMs?: number;
}

export const SCAN_LIMITS = { nice: 19, maxDepth: 6, minShare: 0.005, maxEntries: 3_000_000, budgetMs: 120_000 } as const;

function idleIo(pid: number): void {
  const bin = systemBin('ionice', existsSync);
  if (!bin) return;
  execFile(bin, ['-c3', '-p', String(pid)], { timeout: 3000, env: cleanEnv(process.env) }, () => {});
}

const cancelled = () => new Error('Parcours annulé');

/** Parcourt `home`, ou un de ses sous-dossiers (`depth` : niveaux à y garder). */
export function scanHome(home: string, o: { onProgress(kb: number): void; signal: AbortSignal; depth?: number }, d: ScanDeps = {}): Promise<ScanResult> {
  return new Promise((resolve, reject) => {
    if (o.signal.aborted) return reject(cancelled());
    // execArgv vide : jamais les options de l'app (inspecteur…) ; ELECTRON_RUN_AS_NODE : le binaire d'Electron en Node
    const child = fork(d.workerPath ?? join(__dirname, 'diskScanWorker.js'), [], {
      execArgv: [], env: { ...cleanEnv(process.env), ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      o.signal.removeEventListener('abort', onAbort);
      fn();
    };
    const kill = () => {
      // par son PID, jamais par motif de nom
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    let aborted = false;
    // rejet après la fin effective du processus enfant (événement exit)
    const onAbort = () => {
      aborted = true;
      kill();
    };
    o.signal.addEventListener('abort', onAbort);
    child.on('spawn', () => {
      if (child.pid) (d.ionice ?? idleIo)(child.pid);
      if (aborted || o.signal.aborted) return kill();
      const req: ScanRequest = { type: 'scan', root: home, ...SCAN_LIMITS, maxDepth: o.depth ?? SCAN_LIMITS.maxDepth, ...(d.startDelayMs ? { startDelayMs: d.startDelayMs } : {}) };
      child.send(req);
    });
    child.on('message', (m: { type: string; kb?: number; tree?: SunNode; truncated?: boolean; priority?: number; message?: string }) => {
      if (m?.type === 'progress' && typeof m.kb === 'number') o.onProgress(m.kb);
      else if (aborted) return;
      else if (m?.type === 'done' && m.tree) finish(() => resolve({ tree: m.tree!, truncated: !!m.truncated, at: Date.now(), priority: m.priority ?? null }));
      else if (m?.type === 'error') finish(() => reject(new Error(m.message ?? 'parcours en échec')));
    });
    child.on('error', (e) => finish(() => reject(e)));
    child.on('exit', (code, sig) => finish(() => reject(aborted ? cancelled() : new Error(`parcours interrompu (${sig ?? `code ${code}`})`))));
  });
}

/** Dernier parcours gardé sur disque ; absent, abîmé ou d'un autre dossier personnel : `null`. */
export function readScanFile(path: string, home: string): ScanResult | null {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (typeof o.at !== 'number' || typeof o.truncated !== 'boolean' || !isSunNode(o.tree) || o.tree.path !== home) return null;
    return { tree: o.tree, truncated: o.truncated, at: o.at, priority: null };
  } catch {
    return null;
  }
}

/** Écriture atomique, 0600 (noms de dossiers personnels) ; en échec (disque plein…), rien ne traîne. */
export function writeScanFile(path: string, r: ScanResult): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ at: r.at, truncated: r.truncated, tree: r.tree }), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export const SCAN_CACHE_MS = 10 * 60_000;
export const SCAN_LEAVE_MS = 30_000;

const isRealDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

type Timer = unknown;
export interface ScanCacheDeps {
  /** Sans `dir` : tout le dossier personnel ; sinon ce sous-dossier seulement, sur `depth` niveaux. */
  scan(o: { onProgress(kb: number): void; dir?: string; depth?: number }, signal: AbortSignal): Promise<ScanResult>;
  /** Parcours gardé par un lancement précédent (lu une fois, à la première demande). */
  load?(): ScanResult | null;
  /** Arbre gardé changé : parcours fini, élément retiré. */
  save?(r: ScanResult): void;
  /** Vrai dossier, jamais un lien (défaut : lstat). */
  isDir?(p: string): boolean;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => Timer;
  clearTimeout?: (t: Timer) => void;
}

interface Run { full: boolean; again: boolean; left: boolean; ac: AbortController; listeners: Set<(kb: number) => void>; promise: Promise<ScanResult> }

/**
 * Un seul parcours à la fois (les demandes simultanées le partagent). Le résultat sert 10 min ; ensuite, ou s'il vient d'un
 * lancement précédent, `kept` le donne encore pendant qu'il est refait. Un retrait corrige l'arbre sans parcours, un ménage
 * ne fait relire que ses dossiers. Un changement pendant un parcours le recommence : il a pu passer avant ou après.
 * `leave` (page quittée) annule le parcours en cours après 30 s, sauf nouvelle demande d'ici là.
 */
export function createScanCache(d: ScanCacheDeps) {
  const now = d.now ?? Date.now;
  const isDir = d.isDir ?? isRealDir;
  const setT = d.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearT = d.clearTimeout ?? ((t: Timer) => clearTimeout(t as NodeJS.Timeout));
  /** `undefined` : fichier pas encore lu. */
  let cached: ScanResult | null | undefined;
  /** Parcours complet fait par ce lancement (celui du disque peut avoir manqué bien des changements). */
  let ours = false;
  /** Dossiers changés par un ménage, à relire. */
  let dirty: string[] = [];
  let running: Run | null = null;
  let leaveTimer: Timer | null = null;
  const stopLeave = () => {
    if (leaveTimer !== null) clearT(leaveTimer);
    leaveTimer = null;
  };
  const get = (): ScanResult | null => (cached === undefined ? (cached = d.load?.() ?? null) : cached);
  const keep = (r: ScanResult): ScanResult => {
    cached = r;
    d.save?.(r);
    return r;
  };
  const isRecent = () => {
    const c = get();
    const age = c ? now() - c.at : -1;
    return ours && age >= 0 && age < SCAN_CACHE_MS;
  };
  const restart = (r: Run) => {
    r.again = true;
    r.ac.abort();
  };

  /** Un passage : les dossiers changés si le reste est récent, sinon tout. */
  async function pass(run: Run): Promise<ScanResult> {
    const o = { onProgress: (kb: number) => run.listeners.forEach((l) => l(kb)) };
    const { signal } = run.ac;
    const c = get();
    const parts = run.full || !c ? null : rescanDirs(c.tree, dirty, SCAN_LIMITS.maxDepth);
    if (!c || !parts?.every((p) => isDir(p.dir))) {
      run.full = true;
      return { ...(await d.scan(o, signal)), at: now() };
    }
    let { tree, truncated } = c;
    for (const p of parts) {
      const r = await d.scan({ ...o, ...p }, signal);
      tree = graft(tree, r.tree);
      truncated ||= r.truncated;
    }
    return { ...c, tree: capTree(tree), truncated };
  }

  async function work(run: Run): Promise<ScanResult> {
    try {
      for (;;) {
        run.again = false;
        run.ac = new AbortController();
        try {
          const r = await pass(run);
          if (run.again) continue;
          if (run.full) ours = true;
          dirty = [];
          return keep(r);
        } catch (e) {
          if (run.again) continue;
          if (run.full || run.left) throw e;
          run.full = true; // dossier disparu entre-temps : tout relire
        }
      }
    } finally {
      running = null;
    }
  }

  return {
    scan(onProgress: (kb: number) => void, o: { force?: boolean } = {}): Promise<ScanResult> {
      stopLeave();
      const full = !!o.force || !isRecent();
      if (running) {
        running.listeners.add(onProgress);
        // devenu complet, ou en cours d'annulation (page quittée puis rouverte) : repris du début
        if ((full && !running.full) || running.left) {
          running.full ||= full;
          running.left = false;
          restart(running);
        }
        return running.promise;
      }
      if (!full && !dirty.length) return Promise.resolve(get()!);
      const run: Run = { full, again: false, left: false, ac: new AbortController(), listeners: new Set([onProgress]), promise: null! };
      running = run;
      return (run.promise = work(run));
    },
    leave() {
      stopLeave();
      if (!running) return;
      const r = running;
      leaveTimer = setT(() => {
        leaveTimer = null;
        r.left = true;
        r.ac.abort();
      }, SCAN_LEAVE_MS);
    },
    /** Élément retiré (ou déplacé vers `to`) : l'arbre gardé est corrigé tout de suite. */
    moved(path: string, kb: number, to?: string) {
      const c = get();
      if (c) keep({ ...c, tree: withMoved(c.tree, path, kb, to) });
      if (running) restart(running);
    },
    /** Dossiers qu'un ménage a pu changer : les disparus quittent l'arbre, les autres seront relus à la prochaine demande. */
    touched(paths: readonly string[]) {
      const c = get();
      if (!c) return;
      let { tree } = c;
      for (const p of paths) {
        if (!p.startsWith(`${tree.path}/`)) continue;
        const node = findNode(tree, p);
        if (node && !isDir(p)) tree = withMoved(tree, p, node.sizeKB);
        else dirty.push(p);
      }
      if (tree !== c.tree) keep({ ...c, tree });
      if (running) restart(running);
    },
    /** Dernier arbre connu, même vieux ; `stale` : un parcours est en cours ou nécessaire. */
    kept(): (ScanResult & { stale: boolean }) | null {
      const c = get();
      return c && { ...c, stale: !!running || !isRecent() || dirty.length > 0 };
    },
    cached: get,
  };
}
