// Vérification des mises à jour (dépôts, AUR, Flatpak) et simulation de la mise à jour du système, sans aucun droit
// administrateur : rien n'est modifié. Outils lancés par chemin absolu, en anglais pour que leur sortie soit lisible.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { cleanEnv, systemBin } from '../core/childEnv';
import {
  FLATPAK_LIST_COLUMNS, FLATPAK_UPDATE_COLUMNS, PRINT_FORMAT, assumeArg, isPkgName, looksHeavy, parseBreaks, parseConflicts, parseFlatpakUpdates, parseInfo,
  parseInstalled, parsePrinted, parseUpdates, stripAnsi, type PkgInfo, type PrintedPkg,
} from '../core/packages/parse';
import { lastError } from '../core/packages/remedies';
import { updatesDetail, type UpdatesDetail } from '../core/packages/updates';
import type { AurHelper, Blocker, BlockerSolution, DropPlan, PackagesCheck, PkgSource, PkgUpdate, Preflight, SourceState } from '../core/packages/types';

export interface ToolResult { code: number; stdout: string; stderr: string; timedOut: boolean }
export type RunTool = (bin: string, args: string[], opts?: { timeout?: number; env?: Record<string, string> }) => Promise<ToolResult>;

export const toolEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env = cleanEnv(process.env);
  delete env.LANGUAGE;
  return { ...env, LC_ALL: 'C.UTF-8', ...extra };
};
export const runTool: RunTool = (bin, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: opts.timeout ?? 30_000, maxBuffer: 32 << 20, encoding: 'utf8', env: toolEnv(opts.env) }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({ code: err ? (typeof c === 'number' ? c : -1) : 0, stdout, stderr: stderr || (err && typeof c === 'string' ? err.message : ''), timedOut: !!err && (err as { killed?: boolean }).killed === true });
    });
  });

export interface CheckDeps {
  run: RunTool;
  bin: (name: string) => string | null;
  /** Base temporaire de checkupdates : la vraie n'est jamais rafraîchie sans mise à jour (sinon : mise à jour partielle). */
  dbDir: string;
  now: () => number;
  snapshot: () => PackagesCheck['snapshot'];
}
export const realCheckDeps = (dbDir: string): CheckDeps => ({ run: runTool, bin: (n) => systemBin(n, existsSync), dbDir, now: Date.now, snapshot: () => findSnapshotTool() });

const HOOK_DIRS = ['/usr/share/libalpm/hooks', '/etc/pacman.d/hooks'];
/** Crochet de pacman d'abord (timeshift-autosnap, snap-pac) ; sinon Snapper configuré pour « / », sinon Timeshift configuré ou racine btrfs. */
export function findSnapshotTool(root = ''): PackagesCheck['snapshot'] {
  const at = (p: string) => `${root}${p}`;
  const read = (p: string) => {
    try {
      return readFileSync(at(p), 'utf8');
    } catch {
      return '';
    }
  };
  const hooks = HOOK_DIRS.flatMap((d) => {
    try {
      return readdirSync(at(d));
    } catch {
      return [];
    }
  });
  const btrfs = /^\S+ \/ btrfs /m.test(read('/proc/mounts'));
  if (hooks.some((h) => /snap-pac.*\.hook$/.test(h)) && existsSync(at('/usr/bin/snapper'))) return { tool: 'snapper', auto: true };
  if (hooks.some((h) => /timeshift-autosnap.*\.hook$/.test(h)) && existsSync(at('/usr/bin/timeshift'))) {
    const conf = read('/etc/timeshift-autosnap.conf');
    // réglages du crochet : désactivé, ou limité à btrfs
    if (!/^skipAutosnap=true/m.test(conf) && (btrfs || /^skipRsyncAutosnap=false/m.test(conf))) return { tool: 'timeshift', auto: true };
  }
  if (existsSync(at('/usr/bin/snapper')) && existsSync(at('/etc/snapper/configs/root'))) return { tool: 'snapper', auto: false };
  if (existsSync(at('/usr/bin/timeshift')) && (btrfs || /"backup_device_uuid"\s*:\s*"[^"]+"/.test(read('/etc/timeshift/timeshift.json')))) return { tool: 'timeshift', auto: false };
  return null;
}

export function findHelper(bin: CheckDeps['bin']): { name: AurHelper; path: string } | null {
  for (const name of ['yay', 'paru'] as const) {
    const path = bin(name);
    if (path) return { name, path };
  }
  return null;
}

const failure = (r: ToolResult, tool: string) => (r.timedOut ? `${tool} n’a pas répondu à temps.` : `${tool} : ${lastError(r.stderr || r.stdout) || `échec (code ${r.code})`}`);
const state = (source: PkgSource, x: Partial<SourceState> = {}): SourceState => ({ source, unavailable: null, error: null, updates: [], ...x });

async function checkPacman(d: CheckDeps): Promise<SourceState> {
  if (!d.bin('pacman')) return state('pacman', { unavailable: 'Réservé à Arch Linux et à ses dérivées (Manjaro, CachyOS, EndeavourOS…).' });
  const tool = d.bin('checkupdates');
  if (!tool) return state('pacman', { unavailable: 'Installe le paquet « pacman-contrib » pour vérifier les mises à jour sans toucher au système.' });
  mkdirSync(d.dbDir, { recursive: true });
  const r = await d.run(tool, ['--nocolor'], { timeout: 180_000, env: { CHECKUPDATES_DB: d.dbDir } });
  // 2 : aucune mise à jour
  if (r.code !== 0 && r.code !== 2) return state('pacman', { error: failure(r, 'checkupdates') });
  return state('pacman', { updates: parseUpdates(r.stdout) });
}

async function checkAur(d: CheckDeps): Promise<SourceState> {
  const helper = findHelper(d.bin);
  const pacman = d.bin('pacman');
  if (!helper || !pacman) return state('aur', { unavailable: 'Installe « yay » ou « paru » pour les paquets de l’AUR.' });
  const [r, o] = await Promise.all([d.run(helper.path, ['-Qua'], { timeout: 120_000 }), d.run(pacman, ['-Qdtq'])]);
  const updates = parseUpdates(r.stdout);
  // code 1 et sortie vide : aucune mise à jour ; une vraie erreur s'explique sur la sortie d'erreur
  const err = stripAnsi(r.stderr).split('\n').some((l) => /error|failed|timeout|erreur/i.test(l));
  if (r.timedOut || (r.code !== 0 && !updates.length && err)) return state('aur', { error: failure(r, helper.name) });
  const orphans = new Set(o.stdout.split('\n').map((l) => l.trim()));
  return state('aur', {
    updates: updates.map((u): PkgUpdate => ({ ...u, repo: 'aur', ...(orphans.has(u.name) ? { orphan: true as const } : {}), ...(looksHeavy(u.name) ? { heavy: true as const } : {}) })),
  });
}

async function checkFlatpak(d: CheckDeps): Promise<SourceState> {
  const tool = d.bin('flatpak');
  if (!tool) return state('flatpak', { unavailable: 'Flatpak n’est pas installé.' });
  const one = async (inst: 'system' | 'user') => {
    const list = await d.run(tool, ['list', `--${inst}`, `--columns=${FLATPAK_LIST_COLUMNS}`]);
    if (list.code !== 0) return failure(list, 'flatpak');
    if (!list.stdout.includes('/')) return [];
    const up = await d.run(tool, ['remote-ls', '--updates', `--${inst}`, `--columns=${FLATPAK_UPDATE_COLUMNS}`], { timeout: 120_000 });
    return up.code !== 0 ? failure(up, 'flatpak') : parseFlatpakUpdates(up.stdout, list.stdout, inst);
  };
  const all = await Promise.all([one('system'), one('user')]);
  return state('flatpak', { updates: all.flatMap((x) => (typeof x === 'string' ? [] : x)), error: all.find((x): x is string => typeof x === 'string') ?? null });
}

/** Jamais proposés au retrait, même s'ils bloquent. */
const VITAL = /^(base|filesystem|glibc|gcc-libs|bash|coreutils|systemd(-libs)?|pacman|sudo|polkit|dbus|mkinitcpio|dracut|grub|networkmanager|linux(-.*)?|mesa|nvidia(-.*)?|plasma-desktop|gnome-shell|electron\d*|computer-watcher)$/;
const MAX_CLOSURE = 25;

async function infos(d: CheckDeps, pacman: string, names: string[]): Promise<PkgInfo[]> {
  return names.length ? parseInfo((await d.run(pacman, ['-Qi', '--', ...names], { env: { LC_ALL: 'C' } })).stdout) : [];
}

/** Retrait du paquet qui bloque : lui, tout ce qui en dépend et les dépendances devenues inutiles, simulés par pacman. */
async function removal(d: CheckDeps, pacman: string, pkg: string): Promise<BlockerSolution | null> {
  const seen = new Map<string, PkgInfo>();
  let next = [pkg];
  while (next.length) {
    const got = await infos(d, pacman, next);
    if (got.length !== next.length) return null;
    for (const i of got) seen.set(i.name, i);
    next = [...new Set(got.flatMap((i) => i.requiredBy))].filter((n) => !seen.has(n));
    if (seen.size + next.length > MAX_CLOSURE) return null;
  }
  const targets = [...seen.keys()];
  const r = await d.run(pacman, ['-Rs', '--print', '--print-format', '%n', '--', ...targets]);
  const packages = r.stdout.split('\n').map((l) => l.trim()).filter(isPkgName);
  if (r.code !== 0 || !packages.length || packages.some((p) => VITAL.test(p))) return null;
  return { kind: 'remove', packages, targets, harmless: [...seen.values()].every((i) => !i.explicit) };
}

/** Ce que `pacman -Rsu` retirerait vraiment ; un texte : pourquoi rien ne sera retiré. */
export async function dropPlan(d: CheckDeps, names: readonly string[]): Promise<DropPlan | string> {
  const r = await d.run(d.bin('pacman')!, ['-Rsu', '--print', '--print-format', '%n %s', '--', ...names], { env: { LC_ALL: 'C' } });
  if (r.code !== 0) return failure(r, 'pacman');
  const packages = [...r.stdout.matchAll(/^(\S+) (\d+)$/gm)].filter((m) => isPkgName(m[1]!)).map((m) => ({ name: m[1]!, sizeKB: Math.round(Number(m[2]) / 1024) }));
  const vital = packages.find((p) => VITAL.test(p.name));
  if (vital) return `Ce retrait emporterait ${vital.name}, dont le système a besoin : rien n’a été fait.`;
  const targets = names.filter((n) => packages.some((p) => p.name === n));
  return targets.length ? { targets, packages } : 'Un autre paquet s’en sert de nouveau : actualise la vérification.';
}

/**
 * Simule `pacman -Su` contre `dbPath` et cherche une solution à chaque blocage : tant que pacman refuse à cause d'une dépendance
 * cassée, elle est tenue pour présente et la simulation reprend, ce qui révèle les blocages suivants.
 */
export async function preflight(d: CheckDeps, dbPath: string, aurUpdates: ReadonlySet<string>): Promise<{ result: Preflight; printed: PrintedPkg[] }> {
  const pacman = d.bin('pacman')!;
  const blockers = new Map<string, Blocker>();
  const assume = new Set<string>();
  let ask = false;
  const end = (ok: boolean, printed: PrintedPkg[], problem: string | null) => ({
    result: { ok, packages: printed.length, downloadKB: Math.round(printed.reduce((s, p) => s + p.bytes, 0) / 1024), blockers: [...blockers.values()], problem }, printed,
  });
  for (let i = 0; i < 12; i++) {
    const r = await d.run(
      pacman,
      ['-Su', '--print', '--print-format', PRINT_FORMAT, '--noconfirm', '--dbpath', dbPath, '--logfile', '/dev/null', ...[...assume].flatMap((a) => ['--assume-installed', a]), ...(ask ? ['--ask', '4'] : [])],
      { timeout: 60_000, env: { LC_ALL: 'C' } },
    );
    const text = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0) {
      for (const b of blockers.values()) {
        if (b.solutions.length) continue;
        const rm = await removal(d, pacman, b.pkg);
        if (rm) b.solutions.push(rm);
        if (aurUpdates.has(b.pkg)) b.solutions.push({ kind: 'bridge', packages: [b.pkg], targets: [], harmless: true });
      }
      const stuck = [...blockers.values()].filter((b) => !b.solutions.length).map((b) => b.pkg);
      return end(!stuck.length, parsePrinted(r.stdout), stuck.length ? `${stuck.join(', ')} : aucune solution automatique sûre.` : null);
    }
    let progress = false;
    for (const x of parseBreaks(text)) {
      const a = assumeArg(x.needs);
      if (!a || assume.has(a)) continue;
      assume.add(a);
      progress = true;
      const b = blockers.get(x.pkg) ?? { pkg: x.pkg, needs: [], causes: [], solutions: [] };
      if (!b.needs.includes(x.needs)) b.needs.push(x.needs);
      if (!b.causes.includes(x.cause)) b.causes.push(x.cause);
      blockers.set(x.pkg, b);
    }
    const conflicts = parseConflicts(text);
    if (!progress && !ask && conflicts.length) {
      const have = parseInstalled((await d.run(pacman, ['-Q'])).stdout);
      for (const c of conflicts) {
        // l'ancien paquet : celui des deux qui est installé
        const old = have.has(c.b) ? c.b : have.has(c.a) ? c.a : null;
        if (!old || VITAL.test(old)) return end(false, [], lastError(text));
        blockers.set(old, { pkg: old, needs: [], causes: [old === c.b ? c.a : c.b], solutions: [{ kind: 'replace', packages: [old], targets: [], harmless: false }] });
      }
      ask = progress = true;
    }
    if (!progress) return end(false, [], r.timedOut ? 'pacman n’a pas répondu à temps.' : lastError(text) || 'échec de la simulation');
  }
  return end(false, [], 'trop de dépendances bloquées à la fois.');
}

/** Ce qui attend, sans simulation ni taille (service d'enregistrement) ; null : vérification incomplète. */
export async function findUpdates(d: CheckDeps, kernels: ReadonlySet<string>): Promise<UpdatesDetail | null> {
  const [pacman, aur, flatpak] = await Promise.all([checkPacman(d), checkAur(d), checkFlatpak(d)]);
  return updatesDetail({ pacman, aur, flatpak }, kernels);
}

export async function checkPackages(d: CheckDeps): Promise<PackagesCheck> {
  const [pacman, aur, flatpak] = await Promise.all([checkPacman(d), checkAur(d), checkFlatpak(d)]);
  let pre: Preflight | null = null;
  if (pacman.updates.length) {
    const { result, printed } = await preflight(d, d.dbDir, new Set(aur.updates.map((u) => u.name)));
    pre = result;
    const by = new Map(printed.map((p) => [p.name, p]));
    pacman.updates = pacman.updates.map((u) => {
      const p = by.get(u.name);
      return p ? { ...u, repo: p.repo, sizeKB: Math.round(p.bytes / 1024) } : u;
    });
  }
  return { at: d.now(), helper: findHelper(d.bin)?.name ?? null, sources: { pacman, aur, flatpak }, preflight: pre, snapshot: pacman.unavailable ? null : d.snapshot() };
}
