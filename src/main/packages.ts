// Déroulé d'une mise à jour (page Paquets) : une confirmation, une seule authentification, puis dépôts → AUR → Flatpak, avec
// correction automatique des échecs connus. Toute la mécanique système est injectée (voir packagesIpc) : rien ici ne lance
// de processus, ce qui rend chaque chemin testable.
import { diagnose, lastError, snapshotProblem } from '../core/packages/remedies';
import { buildPlan, isIds, isPackagesRequest, needsRoot, planSize, recommended, type Plan } from '../core/packages/plan';
import { createProgress, type LaneState, type ProgressView } from '../core/packages/progress';
import { type HealthReport, type RepairOutcome, type RepairPlan } from '../core/packages/health';
import { pickKernels, type KernelItem, type KernelPlan, type KernelReport } from '../core/packages/kernels';
import { explainHook, warningKey } from '../core/packages/warnings';
import type { Activity } from './packagesActivity';
import { stripAnsi } from '../core/packages/parse';
import type {
  ApplyOutcome, AurHelper, ConsoleLine, DropOutcome, DropPlan, Fix, PackagesCheck, PackagesView, PkgSource, PkgUpdate, Preflight, Problem, Remedy, RunSummary, SourceResult,
} from '../core/packages/types';
import type { Elevator, ElevatedOrder } from './packagesElevate';
import { SESSION_CODES, type RootSession, type SessionOpening } from './packagesSession';

export interface UserRun { args: string[]; onLine: (l: string) => void; signal: AbortSignal; onPid?: (pid: number) => void }
export interface PackagesDeps {
  check(): Promise<PackagesCheck>;
  /** Nouvelle simulation contre la vraie base, une fois rafraîchie par la session. */
  simulate(aur: ReadonlySet<string>): Promise<Preflight>;
  /** Paquets installés : nom → version. */
  installed(): Promise<Map<string, string>>;
  confirm(plan: Plan): Promise<boolean>;
  /** Simulation du retrait de paquets inutilisés ; un texte : pourquoi il est impossible. */
  dropPlan(names: readonly string[]): Promise<DropPlan | string>;
  confirmDrop(plan: DropPlan): Promise<boolean>;
  /** Examen de santé, lecture seule ; `updates` : paquets de l'AUR dont une mise à jour attend. */
  examine(updates: ReadonlySet<string>): Promise<HealthReport>;
  confirmRepair(plan: RepairPlan): Promise<boolean>;
  /** Noyaux installés et offerts, lecture seule. */
  kernels(): Promise<KernelReport>;
  /** Simulation d'un changement de noyaux par pacman ; un texte : pourquoi il est impossible. */
  kernelPlan(report: KernelReport, add: KernelItem[], drop: KernelItem[]): Promise<KernelPlan | string>;
  confirmKernels(plan: KernelPlan): Promise<boolean>;
  openSession(signal: AbortSignal): Promise<SessionOpening>;
  elevator(o: { helperPid: () => number | null; overwrite: () => readonly string[]; run: (x: ElevatedOrder) => Promise<number | null>; onRefused: (argv: string[]) => void }): Elevator;
  helper(): { name: AurHelper; path: string } | null;
  /** Outil lancé en tant qu'utilisateur ; code de fin (null : tué). */
  runUser(bin: string, o: UserRun): Promise<number | null>;
  flatpak: string;
  mirrorTool(): string | null;
  /** Le noyau en cours n'a plus ses modules sur le disque. */
  kernelGone(): boolean;
  /** Relevé des processus lancés (null : aucun). */
  activity(): Activity | null;
  /** Date du même message dans le journal de pacman, s'il est antérieur au dernier démarrage. */
  seenBeforeBoot(text: string): Promise<number | null>;
  log: { path: string | null; open(): void; write(line: string): void; close(): void };
  now(): number;
  sleep(ms: number): Promise<void>;
  onView(v: PackagesView): void;
  onProgress(p: ProgressView | null): void;
  onLines(l: ConsoleLine[]): void;
  onDone(s: RunSummary): void;
}

export const TICK_MS = 250;
const ACTIVITY_MS = 2_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_TRIES = 24;
const ANSWER_MS = 30 * 60_000;
const MAX_ATTEMPTS = 8;
const TAIL = 400;
/** Barres de progression : lues par le suivi, inutiles dans la console et le journal. */
const NOISE = /^\s*\d{1,3}\s+[\d.]+[kKMGT]?\s+\d{1,3}\s|[█▏▎▍▌▋▊▉]|^\s*\d{1,3}%\s|…\s*\d{0,3}%?\s*$/;

/** Options de yay et de paru : aucune question, aucune relecture, `sudo` remplacé par le relais. */
export function helperArgs(name: AurHelper, sudo: string, names: string[], o: { nocheck: boolean; rebuild: boolean; replace: boolean }): string[] {
  const common = ['-S', '--aur', '--noconfirm', '--needed', '--removemake', '--sudo', sudo];
  const own = name === 'yay'
    ? ['--color', 'never', '--sudoloop=false', '--answerclean', o.rebuild ? 'All' : 'None', '--answerdiff', 'None', '--answeredit', 'None']
    : ['--nosudoloop', '--skipreview', '--batchinstall'];
  const mflags = [...(o.nocheck ? ['--nocheck'] : []), ...(o.rebuild ? ['--cleanbuild'] : [])];
  return [...common, ...own, ...(mflags.length ? ['--mflags', mflags.join(' ')] : []), ...(o.rebuild ? ['--rebuild'] : []), ...(o.replace ? ['--useask'] : []), '--', ...names];
}

/** Sortie de yay/paru découpée par recette (« ==> Making package: X ») ; clé '' : hors recette. */
export function splitByRecipe(lines: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let key = '';
  for (const raw of lines) {
    const l = stripAnsi(raw);
    const m = l.match(/^==> Making package: (\S+) /);
    if (m) key = m[1]!;
    else if (/^:: |^ -> /.test(l)) key = '';
    out.set(key, [...(out.get(key) ?? []), l]);
  }
  return out;
}

export function createPackages(d: PackagesDeps) {
  let phase: PackagesView['phase'] = 'idle';
  let check: PackagesCheck | null = null;
  let last: RunSummary | null = null;
  let health: HealthReport | null = null;
  let kernels: KernelReport | null = null;
  let problem: Problem | null = null;
  let fixing: string | null = null;
  let answer: ((yes: boolean) => void) | null = null;
  let checking: Promise<PackagesCheck> | null = null;
  let abort: AbortController | null = null;
  let session: RootSession | null = null;
  let elevator: Elevator | null = null;
  let progress: ReturnType<typeof createProgress> | null = null;

  const view = (): PackagesView => ({ phase, problem, fixing, check, last, health, kernels });
  const publish = () => d.onView(view());

  async function refresh(): Promise<PackagesCheck> {
    if (phase === 'auth' || phase === 'running' || phase === 'removing' || phase === 'repairing') {
      if (check) return check;
      throw new Error('Une mise à jour est en cours.');
    }
    if (checking) return checking;
    phase = 'checking';
    publish();
    checking = d.check();
    try {
      check = await checking;
      void inspect();
      void lookKernels();
      return check;
    } finally {
      checking = null;
      if (phase === 'checking') phase = 'idle';
      publish();
    }
  }

  /** Examen de santé ; un échec garde le précédent. */
  async function inspect(): Promise<void> {
    try {
      health = await d.examine(new Set(check?.sources.aur.updates.map((u) => u.name)));
      publish();
    } catch {
      // outil absent ou illisible : la page reste utilisable
    }
  }

  /** Relevé des noyaux ; un échec garde le précédent. */
  async function lookKernels(): Promise<void> {
    try {
      kernels = await d.kernels();
      publish();
    } catch {
      // pacman illisible : la page reste utilisable
    }
  }

  /** Question à l'utilisateur ; sans réponse au bout d'une demi-heure, ou à l'annulation : non. */
  function ask(p: Problem, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (yes: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', no);
        answer = null;
        problem = null;
        publish();
        resolve(yes);
      };
      const no = () => done(false);
      const timer = setTimeout(no, ANSWER_MS);
      signal.addEventListener('abort', no, { once: true });
      answer = done;
      problem = p;
      publish();
    });
  }

  async function execute(plan: Plan, helper: { name: AurHelper; path: string } | null, signal: AbortSignal): Promise<void> {
    const startedAt = d.now();
    const p = (progress = createProgress(plan, startedAt));
    const results: SourceResult[] = [];
    const fixes: Fix[] = [];
    const removed = new Set<string>();
    let pending: ConsoleLine[] = [];
    let message: string | null = null;
    d.log.open();
    const print = (source: PkgSource, text: string) => {
      const l = stripAnsi(text).trimEnd();
      if (!l || NOISE.test(l)) return;
      d.log.write(`[${source}] ${l}`);
      pending = [...pending, { source, text: l }].slice(-300);
    };
    const flush = () => {
      if (pending.length) d.onLines(pending);
      pending = [];
      d.onProgress(p.view());
    };
    const timer = setInterval(flush, TICK_MS);
    const pulse = setInterval(() => {
      const a = d.activity();
      if (a) p.activity(a, d.now());
    }, ACTIVITY_MS);
    /** Sortie d'une étape, gardée pour le diagnostic. */
    const capture = () => {
      const lines: string[] = [];
      return {
        lines,
        text: () => lines.join('\n'),
        add(source: PkgSource, l: string) {
          p.line(source, l, d.now());
          print(source, l);
          if (!NOISE.test(l)) lines.push(l);
          if (lines.length > 20_000) lines.splice(0, 10_000);
        },
      };
    };
    const lost = 'La session administrateur s’est arrêtée.';

    /** Diagnostic, accord si nécessaire, puis correctif ; `true` : l'étape peut être retentée. */
    async function recover(source: PkgSource, text: string, packages: string[], tried: Set<Remedy['id']>, apply: (r: Remedy) => Promise<boolean> | boolean, solve?: { detail: string; harmless: boolean } | null) {
      const pb = diagnose(source, text, { packages, mirrorTool: d.mirrorTool(), tried, solve });
      return { pb, go: () => fix(pb, tried, apply) };
    }
    async function fix(pb: Problem, tried: Set<Remedy['id']>, apply: (r: Remedy) => Promise<boolean> | boolean): Promise<boolean> {
      const r = pb.remedy;
      if (!r || signal.aborted) return false;
      if (!r.auto && !(await ask(pb, signal))) return false;
      tried.add(r.id);
      print(pb.source, `── ${pb.title} : ${r.label}`);
      fixing = `${pb.title} : ${r.label.toLowerCase()}`;
      publish();
      let ok = false;
      try {
        ok = await apply(r);
      } finally {
        fixing = null;
        fixes.push({ source: pb.source, label: r.label, packages: pb.packages.slice(0, 20), auto: r.auto, ok });
        publish();
      }
      return ok && !signal.aborted;
    }
    const rootFix = async (source: PkgSource, verb: 'keyring' | 'refresh-db' | 'mirrors' | 'clean-cache' | 'flatpak-repair') => (await session?.run(verb, [], { line: (l) => print(source, l) })) === 0;
    /** Correctifs communs à pacman et aux installations de l'AUR. */
    const commonFix = async (source: PkgSource, r: Remedy, opt: { overwrite: string[]; replace: boolean }): Promise<boolean | null> => {
      if (r.id === 'retry') {
        await d.sleep(3_000);
        return true;
      }
      if (r.id === 'overwrite') return (opt.overwrite = [...new Set([...opt.overwrite, ...r.args])]).length > 0;
      if (r.id === 'replace') {
        for (const x of r.args) if (before.has(x) && !planned.has(x)) removed.add(x);
        return (opt.replace = true);
      }
      return r.id === 'keyring' || r.id === 'refresh-db' || r.id === 'mirrors' || r.id === 'clean-cache' ? rootFix(source, r.id) : null;
    };
    /** Ordre à la session, en attendant qu'un autre gestionnaire de paquets ait fini. */
    async function patient(run: () => Promise<number | null>): Promise<number | null> {
      for (let i = 0; ; i++) {
        const code = await run();
        if (code !== SESSION_CODES.locked || i >= LOCK_TRIES || signal.aborted) {
          fixing = null;
          return code;
        }
        fixing = 'Un autre gestionnaire de paquets travaille : j’attends qu’il ait fini';
        publish();
        await d.sleep(LOCK_WAIT_MS);
      }
    }

    let snapshot: string | null = null;
    /** Instantané du système ; un échec arrête la mise à jour, sauf accord. */
    async function takeSnapshot(): Promise<string | null> {
      if (!plan.snapshot) return null;
      const out = capture();
      p.setCancellable(false);
      p.step('pacman', 'Instantané du système', 'Point de retour avant la mise à jour');
      const code = await session!.run('snapshot', [plan.snapshot], { line: (l) => out.add('pacman', l) });
      p.setCancellable(true);
      if (code === 0) {
        // snapper écrit le numéro créé, seul sur sa ligne
        snapshot = p.snapshot() ?? out.lines.map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).at(-1) ?? 'pris';
        return null;
      }
      if (code === null) return lost;
      const pb: Problem = { source: 'pacman', packages: [], ...snapshotProblem(out.text()) };
      return (await fix(pb, new Set(), () => true)) ? null : `${pb.title}. ${pb.detail}`;
    }

    const before = await d.installed();
    const planned = new Set(plan.official.map((u) => u.name));
    const finish = (source: PkgSource, r: Omit<SourceResult, 'source'>, st?: LaneState) => {
      const i = results.findIndex((x) => x.source === source);
      if (i >= 0) results.splice(i, 1);
      results.push({ source, ...r });
      const s: LaneState = st ?? (r.failed.length ? (r.ok.length ? 'partial' : 'failed') : 'done');
      const label: Record<LaneState, string> = { waiting: '', running: '', done: 'Terminé', partial: 'Terminé avec des échecs', failed: 'Échec', skipped: r.skipped ?? 'Non lancé', cancelled: 'Annulé' };
      p.finish(source, s, r.ok.length, r.failed.length, label[s]);
    };

    async function runPacman(): Promise<boolean> {
      const names = plan.official.map((u) => u.name);
      const opt = { overwrite: [] as string[], replace: plan.replace, noHook: false };
      const tried = new Set<Remedy['id']>();
      p.start('pacman', d.now());
      const noSnapshot = await takeSnapshot();
      if (noSnapshot !== null || signal.aborted) {
        if (signal.aborted) finish('pacman', { ok: [], failed: [], skipped: 'Annulé' }, 'cancelled');
        else finish('pacman', { ok: [], failed: names.map((name) => ({ name, reason: noSnapshot! })), skipped: null });
        return false;
      }
      for (let n = 0; ; n++) {
        const out = capture();
        const on = { line: (l: string) => out.add('pacman', l), phase: (x: string) => p.phase(x, d.now()), bytes: (x: number) => p.bytes(x, d.now()) };
        const join = (a: readonly string[]) => (a.length ? a.join(',') : '-');
        const code = await patient(() => (plan.kernels ? session!.run('kernels', [join(plan.kernels.add), join(plan.kernels.drop)], on) : plan.system
          ? session!.run('upgrade', [join(plan.assume), join(plan.removeTargets), join(opt.overwrite), opt.replace ? '1' : '0', opt.noHook ? '1' : '0'], on)
          : session!.run('install', [join(opt.overwrite), opt.replace ? '1' : '0', opt.noHook ? '1' : '0', ...names], on)));
        if (code === 0 || code === SESSION_CODES.remove) {
          if (code === 0) for (const x of plan.removed) removed.add(x);
          finish('pacman', { ok: names, failed: code === 0 ? [] : plan.removeTargets.map((name) => ({ name, reason: `${plan.kernels ? 'Toujours installé' : 'Mis à jour, mais le retrait a échoué'} : ${lastError(out.text())}` })), skipped: null });
          return true;
        }
        const now = await d.installed();
        const ok = names.filter((x) => now.get(x) !== before.get(x));
        const kept = plan.kernels?.drop.filter((x) => now.has(x)) ?? [];
        if (code === SESSION_CODES.boot) {
          const why = ok.length
            ? 'Son image de démarrage n’a pas pu être créée, et il n’a pas pu être retiré : ne démarre pas dessus.'
            : 'Son image de démarrage n’a pas pu être créée : il a été retiré aussitôt. Ton noyau actuel démarre comme avant.';
          const failed = plan.kernels!.names.map((name) => ({ name, reason: kept.includes(name) ? 'Gardé, puisque le nouveau noyau n’est pas prêt.' : why }));
          finish('pacman', { ok: [], failed, skipped: null });
          return false;
        }
        if (code === SESSION_CODES.cancelled || signal.aborted) {
          finish('pacman', { ok, failed: [], skipped: 'Annulé' }, 'cancelled');
          return false;
        }
        const text = code === SESSION_CODES.locked ? 'error: unable to lock database' : out.text();
        let again = false;
        let reason = lost;
        if (code !== null) {
          const solve = plan.system && /breaks dependency/.test(text) && !tried.has('solve') ? await findSolution() : null;
          const r = await recover('pacman', text, [], tried, async (x) => {
            if (x.id === 'solve') {
              solve!.apply();
              return true;
            }
            if (x.id === 'no-snapshot') return (opt.noHook = true);
            return (await commonFix('pacman', x, opt)) ?? false;
          }, solve);
          reason = `${r.pb.title}. ${r.pb.detail}`;
          again = n < MAX_ATTEMPTS && (await r.go());
        }
        if (again) continue;
        if (signal.aborted) finish('pacman', { ok, failed: [], skipped: 'Annulé' }, 'cancelled');
        else finish('pacman', { ok, failed: [...names.filter((x) => !ok.includes(x)), ...kept].map((name) => ({ name, reason })), skipped: null });
        return false;
      }
    }

    /** Blocage apparu depuis la vérification (la base vient d'être rafraîchie) : nouvelle simulation, solutions recommandées. */
    async function findSolution(): Promise<{ detail: string; harmless: boolean; apply: () => void } | null> {
      const pre = await d.simulate(new Set(plan.aur.map((u) => u.name)));
      if (!pre.blockers.length || pre.problem) return null;
      const picks = pre.blockers.map((b) => ({ b, s: recommended(b) ?? b.solutions.find((s) => s.kind === 'remove') }));
      if (picks.some((x) => !x.s)) return null;
      const gone = picks.flatMap((x) => (x.s!.kind === 'bridge' ? [] : x.s!.packages));
      const kept = picks.flatMap((x) => (x.s!.kind === 'bridge' ? x.s!.packages : []));
      return {
        harmless: picks.every((x) => x.s!.harmless),
        detail: [gone.length ? `Retire ${gone.join(', ')}.` : '', kept.length ? `Garde ${kept.join(', ')}, mis à jour juste après depuis l’AUR.` : ''].filter(Boolean).join(' '),
        apply() {
          const one = buildPlan({ pacman: 'all', aur: [], flatpak: [], solutions: Object.fromEntries(picks.map((x) => [x.b.pkg, x.s!.kind])), snapshot: false }, { ...check!, preflight: pre });
          if (!one.ok) return;
          plan.assume = one.plan.assume;
          plan.removeTargets = one.plan.removeTargets;
          plan.removed = one.plan.removed;
          plan.replace ||= one.plan.replace;
          plan.aur = plan.aur.filter((u) => !plan.removed.includes(u.name));
        },
      };
    }

    type AurOpts = { nocheck: boolean; rebuild: boolean; replace: boolean; overwrite: string[] };
    const aurOk = new Set<string>();
    const aurReasons = new Map<string, string>();
    /** Une exécution de yay ou paru ; ce qui n'a pas changé de version a échoué, avec la sortie qui l'explique. */
    async function aurPass(items: PkgUpdate[], o: AurOpts): Promise<Map<string, string>> {
      const out = capture();
      let root: string[] = [];
      let pid: number | null = null;
      const el = (elevator = d.elevator({
        helperPid: () => pid,
        overwrite: () => o.overwrite,
        onRefused: (argv) => out.add('aur', `error: commande administrateur refusée : ${argv.slice(0, 6).join(' ')}`),
        run: async (x) => {
          root = [];
          p.setCancellable(false);
          const code = await patient(() => session!.run(x.verb, x.args, { line: (l) => { root.push(l); out.add('aur', l); } }));
          p.setCancellable(true);
          return code;
        },
      }));
      const now = await d.installed();
      try {
        await d.runUser(helper!.path, {
          args: helperArgs(helper!.name, el.path, items.map((u) => u.name), o), signal, onPid: (x) => (pid = x), onLine: (l) => out.add('aur', l),
        });
      } finally {
        el.close();
        elevator = null;
      }
      const after = await d.installed();
      const parts = splitByRecipe(out.lines);
      const own = [...parts].filter(([k, l]) => k && l.some((x) => x.startsWith('==> ERROR')));
      const failed = new Map<string, string>();
      for (const u of items) {
        const v = after.get(u.name);
        if (v !== undefined && (v !== now.get(u.name) || v === u.to)) {
          aurOk.add(u.name);
          continue;
        }
        const mine = own.find(([k]) => k === u.name) ?? (own.length === 1 && !items.some((x) => x.name === own[0]![0]) ? own[0] : undefined);
        failed.set(u.name, (mine ? mine[1] : root.some((l) => /^error:/.test(l)) ? root : out.lines).slice(-TAIL).join('\n'));
      }
      return failed;
    }
    /** Un paquet à la fois : un correctif ne concerne que lui. Les questions sont rendues, pour être posées à la toute fin. */
    async function aurFix(u: PkgUpdate, first: string, tried: Set<Remedy['id']>, o: AurOpts, pick?: Problem): Promise<(() => Promise<unknown>) | null> {
      let text = first;
      let asked = pick;
      for (let n = 0; n < MAX_ATTEMPTS && !signal.aborted; n++) {
        const apply = async (r: Remedy): Promise<boolean> => {
          if (r.id === 'nocheck') return (o.nocheck = true);
          if (r.id === 'rebuild') {
            o.rebuild = true;
            return true;
          }
          if (r.id === 'import-key') return (await d.runUser('/usr/bin/gpg', { args: ['--batch', '--keyserver', 'hkps://keyserver.ubuntu.com', '--recv-keys', ...r.args], signal, onLine: (l) => print('aur', l) })) === 0;
          return (await commonFix('aur', r, o)) ?? false;
        };
        const pb = asked ?? diagnose('aur', text, { packages: [u.name], mirrorTool: null, tried });
        aurReasons.set(u.name, `${pb.title}. ${pb.detail}`);
        // déjà retenté sans succès : inutile de demander encore, le paquet reste proposé à la prochaine mise à jour
        if (!pb.remedy || (pb.remedy.id === 'retry' && !pb.remedy.auto)) return null;
        if (!pb.remedy.auto && !asked) return () => aurFix(u, text, tried, o, pb);
        asked = undefined;
        if (!(await fix(pb, tried, apply))) return null;
        p.start('aur', d.now());
        const failed = await aurPass([u], o);
        if (!failed.size) return null;
        text = failed.get(u.name)!;
      }
      return null;
    }
    const questions: (() => Promise<unknown>)[] = [];
    const closeAur = () => {
      const failed = plan.aur.filter((u) => !aurOk.has(u.name));
      const ok = plan.aur.filter((u) => aurOk.has(u.name)).map((u) => u.name);
      if (signal.aborted) finish('aur', { ok, failed: [], skipped: 'Annulé' }, 'cancelled');
      else finish('aur', { ok, failed: failed.map((u) => ({ name: u.name, reason: aurReasons.get(u.name) ?? 'Raison inconnue : voir le journal.' })), skipped: null });
    };
    async function runAur(): Promise<void> {
      if (!helper) return finish('aur', { ok: [], failed: plan.aur.map((u) => ({ name: u.name, reason: 'yay et paru sont introuvables.' })), skipped: null });
      p.start('aur', d.now());
      const failed = await aurPass(plan.aur, { nocheck: false, rebuild: false, replace: false, overwrite: [] });
      for (const [name, text] of failed) {
        if (signal.aborted) break;
        const later = await aurFix(plan.aur.find((u) => u.name === name)!, text, new Set(), { nocheck: false, rebuild: false, replace: false, overwrite: [] });
        if (later) questions.push(later);
      }
      closeAur();
    }

    async function runFlatpak(): Promise<void> {
      p.start('flatpak', d.now());
      const ok: string[] = [];
      const failed: SourceResult['failed'] = [];
      const repaired = new Set<string>();
      for (const [i, u] of plan.flatpak.entries()) {
        const tried = new Set<Remedy['id']>(repaired.has(u.installation!) ? ['flatpak-repair'] : []);
        for (let n = 0; !signal.aborted; n++) {
          p.flatpakItem(i, u, d.now());
          const out = capture();
          const line = (l: string) => {
            p.flatpakLine(i, l, d.now());
            out.add('flatpak', l);
          };
          const code = u.installation === 'system' ? await session!.run('flatpak', [u.ref!], { line }) : await d.runUser(d.flatpak, { args: ['update', '--user', '-y', u.ref!], signal, onLine: line });
          if (code === 0) {
            ok.push(u.label);
            p.flatpakDone(true);
            break;
          }
          if (signal.aborted) break;
          const r = code === null && u.installation === 'system' ? null : await recover('flatpak', out.text(), [u.label], tried, async (x) => {
            if (x.id === 'flatpak-repair') {
              repaired.add(u.installation!);
              return u.installation === 'system' ? rootFix('flatpak', 'flatpak-repair') : (await d.runUser(d.flatpak, { args: ['repair', '--user'], signal, onLine: (l) => print('flatpak', l) })) === 0;
            }
            return (await commonFix('flatpak', x, { overwrite: [], replace: false })) ?? false;
          });
          // un second échec passe au suivant sans poser de question : rien d'autre n'en dépend
          if (r?.pb.remedy?.auto && n < MAX_ATTEMPTS && (await r.go())) continue;
          failed.push({ name: u.label, reason: r ? `${r.pb.title}. ${r.pb.detail}` : lost });
          p.flatpakDone(false);
          break;
        }
        if (signal.aborted) break;
      }
      if (signal.aborted) finish('flatpak', { ok, failed, skipped: 'Annulé' }, 'cancelled');
      else finish('flatpak', { ok, failed, skipped: null });
    }

    const skip = (source: PkgSource, why: string) => finish(source, { ok: [], failed: [], skipped: why }, signal.aborted ? 'cancelled' : 'skipped');
    try {
      const system = plan.official.length || plan.kernels ? await runPacman() : true;
      if (plan.aur.length) {
        if (signal.aborted) skip('aur', 'Annulé');
        else if (!system) skip('aur', 'La mise à jour du système n’a pas abouti : compiler contre un système à moitié à jour casserait des paquets.');
        else await runAur();
      }
      if (plan.flatpak.length) {
        if (signal.aborted) skip('flatpak', 'Annulé');
        else await runFlatpak();
      }
      for (const q of questions) if (!signal.aborted) await q();
      if (questions.length) closeAur();
    } catch (e) {
      message = (e as Error).message;
      print('pacman', `Erreur interne : ${message}`);
    }
    session?.end();
    session = null;
    clearInterval(timer);
    clearInterval(pulse);
    const warnings = await Promise.all(p.failedHooks().map(async (h) => {
      const key = warningKey(h);
      return explainHook(h, key ? await d.seenBeforeBoot(key).catch(() => null) : null);
    }));
    p.end();
    const okCount = results.reduce((s, r) => s + r.ok.length, 0);
    const bad = message !== null || results.some((r) => r.failed.length || (r.skipped !== null && r.skipped !== 'Annulé'));
    const did = new Set(results.flatMap((r) => r.ok));
    last = {
      ...(plan.kernels ? { kernels: { added: plan.kernels.names.filter((n) => did.has(n)), dropped: plan.kernels.names.filter((n) => removed.has(n)) } } : {}),
      at: d.now(), durationMs: d.now() - startedAt, outcome: signal.aborted ? 'cancelled' : bad ? (okCount ? 'partial' : 'failed') : 'done',
      results, removed: [...removed], fixes, reboot: d.kernelGone(), warnings, pacnew: p.pacnew(), snapshot: snapshot ?? p.snapshot(), downloadedKB: p.downloadedKB(), message, logPath: d.log.path,
    };
    flush();
    d.log.write(`Fin : ${last.outcome}, ${okCount} sur ${planSize(plan)}`);
    d.log.close();
    phase = 'idle';
    abort = null;
    progress = null;
    publish();
    d.onDone(last);
    void refresh().catch(() => {});
  }

  async function run(req: unknown): Promise<ApplyOutcome> {
    if (!isPackagesRequest(req)) throw new Error('Demande refusée');
    if (phase !== 'idle') return occupied();
    if (!check) return { started: false, message: 'Lance d’abord une vérification.' };
    const built = buildPlan(req, check);
    if (!built.ok) return { started: false, message: built.error };
    const { plan } = built;
    if (!planSize(plan)) return { started: false, message: 'Rien à mettre à jour.' };
    return launch(async () => ((await d.confirm(plan)) ? plan : null));
  }

  /** Noyaux à installer et à retirer, d'après le dernier relevé : simulés, confirmés, puis un seul mot de passe pour le tout. */
  async function changeKernels(add: unknown, drop: unknown): Promise<ApplyOutcome> {
    if (!isIds(add) || !isIds(drop) || !(add.length + drop.length)) throw new Error('Demande refusée');
    if (phase !== 'idle') return occupied();
    const picked = pickKernels(kernels, add, drop);
    if (typeof picked === 'string') return { started: false, message: picked };
    return launch(async () => {
      const k = await d.kernelPlan(kernels!, picked.add, picked.drop);
      if (typeof k === 'string') return k;
      if (!(await d.confirmKernels(k))) return null;
      const gone = k.drop.flatMap((x) => x.packages);
      return {
        system: false, official: k.items, aur: [], flatpak: [], assume: [], removeTargets: gone, removed: [...gone], replace: false, snapshot: null, hookSnapshot: null,
        kernels: { add: k.add.flatMap((x) => x.packages), drop: gone, names: [...k.add, ...k.drop].map((x) => x.pkg) },
      };
    });
  }
  const occupied = (): ApplyOutcome => ({ started: false, message: phase === 'checking' ? 'Vérification en cours : réessaie dans un instant.' : 'Une mise à jour est déjà en cours.' });

  /** `prepare` : plan confirmé, null (refusé) ou raison d'un refus ; puis une seule authentification, et le déroulé. */
  async function launch(prepare: () => Promise<Plan | string | null>): Promise<ApplyOutcome> {
    const helper = d.helper();
    let plan: Plan;
    phase = 'auth';
    publish();
    const stop = (m: string | null): ApplyOutcome => {
      phase = 'idle';
      abort = null;
      publish();
      return { started: false, message: m };
    };
    try {
      const ready = await prepare();
      if (ready === null || typeof ready === 'string') return stop(ready);
      plan = ready;
      abort = new AbortController();
      if (needsRoot(plan)) {
        const o = await d.openSession(abort.signal);
        if (!o.ok) return stop(o.message);
        session = o.session;
      }
    } catch (e) {
      return stop((e as Error).message);
    }
    phase = 'running';
    last = null;
    publish();
    void execute(plan, helper, abort.signal);
    return { started: true };
  }

  /** Retrait de paquets que plus rien n'utilise, d'après la dernière vérification ; simulé, confirmé, puis un seul mot de passe. */
  async function drop(ids: unknown): Promise<DropOutcome> {
    if (!isIds(ids) || !ids.length) throw new Error('Demande refusée');
    const no = (message: string | null): DropOutcome => ({ done: false, message });
    if (phase !== 'idle') return no(phase === 'checking' ? 'Vérification en cours : réessaie dans un instant.' : 'Une opération est déjà en cours.');
    const unused = new Set(check?.sources.aur.updates.filter((u) => u.orphan).map((u) => u.id));
    if (ids.some((id) => !unused.has(id))) return no('La liste a changé : actualise la vérification.');
    phase = 'auth';
    publish();
    let out: DropOutcome;
    try {
      out = await dropNow(ids, no);
    } catch (e) {
      out = no((e as Error).message);
    }
    session?.end();
    session = null;
    phase = 'idle';
    publish();
    if (out.done) void refresh().catch(() => {});
    return out;
  }
  /** Réparation de problèmes du dernier examen ; seuls ceux qui ont disparu à l'examen suivant comptent comme réparés. */
  async function repair(ids: unknown): Promise<RepairOutcome> {
    if (!isIds(ids) || !ids.length) throw new Error('Demande refusée');
    const no = (message: string | null): RepairOutcome => ({ done: false, fixed: 0, message });
    if (phase !== 'idle') return no(phase === 'checking' ? 'Vérification en cours : réessaie dans un instant.' : 'Une opération est déjà en cours.');
    const wanted = [...new Set(ids)].map((id) => health?.items.find((i) => i.id === id));
    if (wanted.some((i) => !i?.pkg || !i.action || i.action === 'update')) return no('L’examen a changé : actualise la vérification.');
    const of = (a: string) => [...new Set(wanted.filter((i) => i!.action === a).map((i) => i!.pkg!))];
    phase = 'auth';
    publish();
    let out: RepairOutcome;
    try {
      const drop = of('drop').length ? await d.dropPlan(of('drop')) : null;
      const plan: RepairPlan | null = typeof drop === 'string' ? null : { reinstall: of('reinstall'), install: of('install'), drop };
      const o = !plan || !(await d.confirmRepair(plan)) ? null : await d.openSession(new AbortController().signal);
      if (!plan) out = no(drop as string);
      else if (!o) out = no(null);
      else if (!o.ok) out = no(o.message);
      else {
        session = o.session;
        phase = 'repairing';
        publish();
        const lines: string[] = [];
        const errors: string[] = [];
        for (const [verb, names] of [['reinstall', plan.reinstall], ['aur-deps', plan.install], ['aur-drop', plan.drop?.targets ?? []]] as const) {
          if (!names.length) continue;
          const from = lines.length;
          const code = await session.run(verb, names, { line: (l) => lines.push(l) });
          if (code !== 0) errors.push(code === SESSION_CODES.locked ? 'Un autre gestionnaire de paquets travaille.' : lastError(lines.slice(from).join('\n')) || 'La session administrateur s’est arrêtée.');
        }
        await inspect();
        const left = new Set(health?.items.map((i) => i.id));
        const fixed = wanted.filter((i) => !left.has(i!.id)).length;
        out = { done: fixed === wanted.length, fixed, message: fixed === wanted.length ? null : errors[0] ?? 'Le problème est toujours là après la réparation.' };
      }
    } catch (e) {
      out = no((e as Error).message);
    }
    session?.end();
    session = null;
    phase = 'idle';
    publish();
    if (out.fixed) void refresh().catch(() => {});
    return out;
  }
  async function dropNow(names: string[], no: (m: string | null) => DropOutcome): Promise<DropOutcome> {
    const plan = await d.dropPlan(names);
    if (typeof plan === 'string') return no(plan);
    if (!(await d.confirmDrop(plan))) return no(null);
    const o = await d.openSession(new AbortController().signal);
    if (!o.ok) return no(o.message);
    session = o.session;
    phase = 'removing';
    publish();
    const lines: string[] = [];
    const code = await session.run('aur-drop', plan.targets, { line: (l) => lines.push(l) });
    if (code === SESSION_CODES.locked) return no('Un autre gestionnaire de paquets travaille : réessaie quand il aura fini.');
    const left = await d.installed();
    const removed = plan.packages.filter((p) => !left.has(p.name));
    if (code !== 0 || !removed.length) return no(`Rien n’a été retiré : ${lastError(lines.join('\n')) || 'la session administrateur s’est arrêtée.'}`);
    return { done: true, removed: removed.map((p) => p.name), sizeKB: removed.reduce((s, p) => s + p.sizeKB, 0) };
  }

  return {
    view,
    drop,
    repair,
    changeKernels,
    progress: () => progress?.view() ?? null,
    busy: () => phase === 'auth' || phase === 'running' || phase === 'removing' || phase === 'repairing',
    refresh,
    run,
    /** Réponse à la question en cours. */
    answer(yes: boolean) {
      answer?.(yes);
    },
    /** Arrête ce qui peut l'être sans risque : jamais une installation commencée, qui va à son terme. */
    cancel() {
      if (!abort || abort.signal.aborted) return;
      session?.cancel();
      const a = abort;
      const stop = () => {
        if (elevator?.busy()) setTimeout(stop, 300);
        else a.abort();
      };
      stop();
    },
  };
}
export type Packages = ReturnType<typeof createPackages>;
