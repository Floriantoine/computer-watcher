// IPC `packages:*` (page Paquets). Le renderer n'envoie que des identifiants de la dernière vérification et un choix de
// solution ; le main valide, demande confirmation (boîte native), puis déroule la mise à jour.
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { release, uptime } from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow, IpcMain, MessageBoxOptions } from 'electron';
import { historyView, type HistoryView, type RunRecord } from '../core/packages/history';
import { repairConfirmation } from '../core/packages/health';
import { kernelConfirmation } from '../core/packages/kernels';
import { parseInstalled } from '../core/packages/parse';
import { dropConfirmation, planConfirmation } from '../core/packages/plan';
import { seenBeforeBoot } from '../core/packages/warnings';
import type { PkgUpdate, RunSummary } from '../core/packages/types';
import { appEventsPath } from '../core/paths';
import { formatAppEvent, type PackagesRunEvent } from '../core/history/events';
import { fmtKB } from './diskClean';
import { PKEXEC } from './earlyoom';
import { createPackages, type Packages, type PackagesDeps } from './packages';
import { createActivity } from './packagesActivity';
import { checkPackages, dropPlan, findHelper, preflight, realCheckDeps, runTool, toolEnv } from './packagesCheck';
import { startElevator } from './packagesElevate';
import { examine } from './packagesHealth';
import { planKernels, realKernelSystem, scanKernels } from './packagesKernels';
import { fakeDeps } from './packagesFake';
import { SESSION_ARGV0, SESSION_SCRIPT, lineSplitter, openSession } from './packagesSession';

const KILL_AFTER_MS = 8_000;

/** Outils en cours, pour le signe de vie. */
const running = new Set<number>();
function follow<C extends ChildProcess>(c: C): C {
  const { pid } = c;
  if (pid) {
    running.add(pid);
    c.once('exit', () => running.delete(pid));
  }
  return c;
}

/** Le seul endroit de la page qui demande le mot de passe : une fois par mise à jour. `detached` : survit à un ^C du terminal. */
const spawnSession = () => follow(spawn(PKEXEC, ['/usr/bin/bash', '-c', SESSION_SCRIPT, SESSION_ARGV0], { stdio: 'pipe', detached: true, env: toolEnv() }) as ChildProcessWithoutNullStreams);

/** Outil de l'utilisateur dans son propre groupe : l'annulation arrête aussi les compilateurs qu'il a lancés. */
const runUser: PackagesDeps['runUser'] = (bin, o) =>
  new Promise((resolve) => {
    const c = follow(spawn(bin, o.args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: toolEnv({ PWD: process.env.HOME ?? '/' }), cwd: process.env.HOME ?? '/' }));
    if (c.pid) o.onPid?.(c.pid);
    let timer: NodeJS.Timeout | null = null;
    const signal = (s: NodeJS.Signals) => {
      try {
        if (c.pid) process.kill(-c.pid, s);
      } catch {
        // groupe déjà terminé
      }
    };
    const stop = () => {
      signal('SIGINT');
      timer = setTimeout(() => signal('SIGKILL'), KILL_AFTER_MS);
    };
    if (o.signal.aborted) stop();
    else o.signal.addEventListener('abort', stop, { once: true });
    for (const stream of [c.stdout, c.stderr]) {
      const lines = lineSplitter(o.onLine);
      stream.setEncoding('utf8').on('data', lines.push).on('end', lines.flush);
    }
    const end = (code: number | null) => {
      if (timer) clearTimeout(timer);
      o.signal.removeEventListener('abort', stop);
      setImmediate(() => resolve(code));
    };
    c.on('error', (e) => {
      o.onLine(`error: ${e.message}`);
      end(null);
    });
    c.on('exit', end);
  });

export function packagesRunEvent(s: RunSummary): PackagesRunEvent {
  return {
    ts: s.at, type: 'packages_run', groupKey: null,
    detail: { outcome: s.outcome, updated: s.results.reduce((n, r) => n + r.ok.length, 0), failed: s.results.flatMap((r) => r.failed.map((f) => f.name)).slice(0, 200), removed: s.removed.slice(0, 200), durationMs: s.durationMs, ...(s.kernels ? { kernels: s.kernels } : {}) },
  };
}

/** Ligne de runs.jsonl : ce que le journal de pacman ne dit pas. */
export function runRecord(s: RunSummary, flatpak: RunRecord['flatpak']): RunRecord {
  return {
    at: s.at - s.durationMs, durationMs: s.durationMs, outcome: s.outcome, downloadedKB: s.downloadedKB, snapshot: s.snapshot, fixes: s.fixes.filter((f) => f.ok).map((f) => f.label), flatpak,
    failed: s.results.flatMap((r) => r.failed).slice(0, 200).map((f) => ({ name: f.name, reason: f.reason.slice(0, 300) })),
  };
}

export interface PackagesIpcDeps {
  ipcMain: IpcMain;
  data: string;
  env: NodeJS.ProcessEnv;
  packaged: boolean;
  window: () => BrowserWindow | null;
  messageBox: (o: MessageBoxOptions) => Promise<number>;
}

export function registerPackagesIpc(o: PackagesIpcDeps): Packages {
  const fake = !o.packaged && !!o.env.PROC_WATCH_PACKAGES_FAKE;
  // simulation : dossier à part, pour ne jamais mêler de faux passages au vrai historique
  const dir = join(o.data, fake ? 'packages-demo' : 'packages');
  const checkDeps = realCheckDeps(join(dir, 'db'));
  const send = (channel: string, v: unknown) => {
    const w = o.window();
    if (w && !w.isDestroyed()) w.webContents.send(channel, v);
  };
  const logPath = join(dir, 'derniere-mise-a-jour.log');
  const runsPath = join(dir, 'runs.jsonl');
  let flatpaks: PkgUpdate[] = [];
  let log: WriteStream | null = null;
  const real: PackagesDeps = {
    check: () => checkPackages(checkDeps),
    simulate: async (aur) => (await preflight(checkDeps, '/var/lib/pacman', aur)).result,
    installed: async () => parseInstalled((await runTool('/usr/bin/pacman', ['-Q'])).stdout),
    confirm: async (plan) => {
      flatpaks = plan.flatpak;
      const c = planConfirmation(plan);
      return (await o.messageBox({ type: 'question', title: 'Mises à jour', message: c.message, detail: c.detail, buttons: ['Annuler', c.confirm], defaultId: 0, cancelId: 0, noLink: true })) === 1;
    },
    dropPlan: (names) => dropPlan(checkDeps, names),
    confirmDrop: async (plan) => {
      const c = dropConfirmation(plan, fmtKB(plan.packages.reduce((s, p) => s + p.sizeKB, 0)));
      return (await o.messageBox({ type: 'question', title: 'Paquets inutilisés', message: c.message, detail: c.detail, buttons: ['Annuler', c.confirm], defaultId: 0, cancelId: 0, noLink: true })) === 1;
    },
    examine: (updates) => examine(checkDeps, updates),
    confirmRepair: async (plan) => {
      const c = repairConfirmation(plan, fmtKB(plan.drop?.packages.reduce((s, p) => s + p.sizeKB, 0) ?? 0));
      return (await o.messageBox({ type: 'question', title: 'Santé du système', message: c.message, detail: c.detail, buttons: ['Annuler', c.confirm], defaultId: 0, cancelId: 0, noLink: true })) === 1;
    },
    kernels: () => scanKernels(checkDeps, realKernelSystem()),
    kernelPlan: (report, add, drop) => planKernels(checkDeps, realKernelSystem(), report, add, drop),
    confirmKernels: async (plan) => {
      const c = kernelConfirmation(plan, { download: fmtKB(plan.items.reduce((s, u) => s + (u.sizeKB ?? 0), 0)), freed: fmtKB(plan.drop.reduce((s, k) => s + (k.sizeKB ?? 0), 0)) });
      return (await o.messageBox({ type: 'question', title: 'Noyaux', message: c.message, detail: c.detail, buttons: ['Annuler', c.confirm], defaultId: 0, cancelId: 0, noLink: true })) === 1;
    },
    openSession: (signal) => openSession(spawnSession, signal),
    elevator: (x) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return startElevator({ ...x, baseDir: dir });
    },
    helper: () => findHelper(checkDeps.bin),
    runUser,
    flatpak: '/usr/bin/flatpak',
    mirrorTool: () => (['cachyos-rate-mirrors', 'pacman-mirrors', 'reflector'] as const).find((n) => checkDeps.bin(n)) ?? null,
    kernelGone: () => existsSync('/usr/lib/modules') && !existsSync(join('/usr/lib/modules', release(), 'kernel')) && !existsSync(join('/usr/lib/modules', release(), 'modules.dep')),
    activity: createActivity(() => running),
    seenBeforeBoot: async (text) => seenBeforeBoot(await readFile('/var/log/pacman.log', 'utf8'), text, Date.now() - uptime() * 1000),
    log: {
      path: logPath,
      open() {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        log = createWriteStream(logPath, { mode: 0o600 });
        log.on('error', () => (log = null)); // disque plein : la mise à jour continue sans journal
      },
      write: (l) => void log?.write(`${l}\n`),
      close: () => void log?.end(),
    },
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    onView: (v) => send('packages:view', v),
    onProgress: (p) => send('packages:progress', p),
    onLines: (l) => send('packages:lines', l),
    onDone: (s) => {
      try {
        const done = new Set(s.results.find((r) => r.source === 'flatpak')?.ok);
        const flat = flatpaks.filter((u) => done.has(u.label)).map((u) => ({ name: u.label, from: u.from, to: u.to }));
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        appendFileSync(runsPath, `${JSON.stringify(runRecord(s, flat))}\n`);
        if (!fake) appendFileSync(appEventsPath(o.data), formatAppEvent(packagesRunEvent(s)));
      } catch {
        // historique indisponible : le bilan reste affiché
      }
    },
  };
  if (fake) console.error('Paquets : mises à jour simulées (PROC_WATCH_PACKAGES_FAKE)');
  const pkgs = createPackages(fake ? fakeDeps(real, Number(o.env.PROC_WATCH_PACKAGES_FAKE) || 1) : real);
  o.ipcMain.handle('packages:get', () => ({ view: pkgs.view(), progress: pkgs.progress() }));
  o.ipcMain.handle('packages:check', () => pkgs.refresh());
  o.ipcMain.handle('packages:run', (_e, req: unknown) => pkgs.run(req));
  o.ipcMain.handle('packages:drop', (_e, ids: unknown) => pkgs.drop(ids));
  o.ipcMain.handle('packages:repair', (_e, ids: unknown) => pkgs.repair(ids));
  o.ipcMain.handle('packages:kernels', (_e, add: unknown, drop: unknown) => pkgs.changeKernels(add, drop));
  o.ipcMain.handle('packages:answer', (_e, yes: unknown) => pkgs.answer(yes === true));
  o.ipcMain.handle('packages:history', async (_e, query: unknown): Promise<HistoryView> => {
    const text = (p: string) => readFile(p, 'utf8').catch(() => '');
    const [l, r] = await Promise.all([text((!o.packaged && o.env.PROC_WATCH_PACMAN_LOG) || '/var/log/pacman.log'), text(runsPath)]);
    return historyView(l, r, typeof query === 'string' ? query.slice(0, 100) : '', Date.now());
  });
  o.ipcMain.handle('packages:cancel', () => pkgs.cancel());
  return pkgs;
}
