// Historique et statistiques des mises à jour, lus dans le journal de pacman (/var/log/pacman.log, lisible par tous) : tout y est,
// y compris ce qui a été fait au terminal ou avant l'installation de l'app. Les passages de l'app (runs.jsonl) y ajoutent ce que
// pacman ignore : Flatpak, échecs, correctifs, instantané, téléchargement. Fonctions pures.
import type { PkgSource, RunSummary } from './types';

export interface Change { name: string; from: string | null; to: string | null; source?: PkgSource }
export interface HistoryEntry {
  at: number;
  /** full : mise à jour complète ; app : passage de la page Paquets ; other : le reste (installation, AUR, pamac…). */
  kind: 'app' | 'full' | 'other';
  updated: Change[];
  installed: Change[];
  removed: Change[];
  failed: { name: string; reason: string }[];
  fixes: string[];
  snapshot: string | null;
  durationMs: number | null;
  outcome: RunSummary['outcome'] | null;
}
export interface HistoryStats {
  /** Douze derniers mois, du plus ancien au mois en cours (« 2026-12 »). */
  months: { key: string; updated: number }[];
  updated12: number;
  updatedAll: number;
  since: number | null;
  lastFull: number | null;
  /** Écart moyen entre deux mises à jour complètes sur douze mois (jours) ; null : moins de deux. */
  everyDays: number | null;
  top: { name: string; count: number }[];
  app: { runs: number; downloadedKB: number; fixes: number };
}
export interface HistoryView { entries: HistoryEntry[]; more: number; stats: HistoryStats }

/** Passage de l'app, une ligne de runs.jsonl. */
export interface RunRecord extends Pick<HistoryEntry, 'failed' | 'fixes' | 'snapshot'> { at: number; durationMs: number; outcome: RunSummary['outcome']; downloadedKB: number; flatpak: Change[] }

const LINE = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)([+-]\d\d):?(\d\d)\] \[(PACMAN|ALPM|ALPM-SCRIPTLET)\] (.*)$/;
const CHANGE = /^(upgraded|downgraded|installed|removed) (\S+) \((.+?)(?: -> (.+))?\)$/;
/** Nom de l'instantané pris par le crochet de pacman (timeshift-autosnap, snap-pac). */
export const snapshotName = (line: string): string | null => line.match(/Tagged snapshot '([\w.:-]+)'/)?.[1] ?? line.match(/^==> root: (\d+)$/)?.[1] ?? null;
/** Transactions rapprochées (yay en fait plusieurs de suite) : une seule entrée. */
const GAP_MS = 5 * 60_000;

const entry = (at: number, kind: HistoryEntry['kind']): HistoryEntry => ({ at, kind, updated: [], installed: [], removed: [], failed: [], fixes: [], snapshot: null, durationMs: null, outcome: null });

/** Journal → entrées, de la plus ancienne à la plus récente. Une transaction interrompue est gardée : ce qui est écrit a eu lieu. */
export function parsePacmanLog(text: string): (HistoryEntry & { end: number })[] {
  const out: (HistoryEntry & { end: number })[] = [];
  let full = false;
  let cur: (HistoryEntry & { end: number }) | null = null;
  let snap: string | null = null;
  for (const l of text.split('\n')) {
    // tri rapide : les sorties de scripts et de pamac sont l'essentiel du fichier
    if (l.length < 40 || !(l.includes('[ALPM]') || l.includes('[PACMAN]') || l.includes('Tagged snapshot') || l.includes('==> root: '))) continue;
    const m = LINE.exec(l);
    if (!m) continue;
    const msg = m[5]!;
    if (m[4] === 'PACMAN') {
      if (msg.startsWith('Running ')) {
        full = false;
        snap = null;
      }
      else if (msg === 'starting full system upgrade') full = true;
      continue;
    }
    if (m[4] === 'ALPM-SCRIPTLET') {
      snap = snapshotName(msg) ?? snap;
      continue;
    }
    if (msg === 'transaction started') {
      const at = Date.parse(`${m[1]}${m[2]}:${m[3]}`);
      if (cur && at - cur.end <= GAP_MS && cur.kind === (full ? 'full' : 'other')) cur.end = at;
      else {
        cur = { ...entry(at, full ? 'full' : 'other'), end: at };
        out.push(cur);
      }
      // le crochet prend l'instantané juste avant : ses lignes précèdent la transaction
      cur.snapshot ??= snap;
      snap = null;
      continue;
    }
    const c = cur && CHANGE.exec(msg);
    if (!cur || !c) continue;
    cur.end = Date.parse(`${m[1]}${m[2]}:${m[3]}`);
    if (c[4]) cur.updated.push({ name: c[2]!, from: c[3]!, to: c[4] });
    else if (c[1] === 'removed') cur.removed.push({ name: c[2]!, from: c[3]!, to: null });
    else cur.installed.push({ name: c[2]!, from: null, to: c[3]! });
  }
  return out.filter((e) => e.updated.length || e.installed.length || e.removed.length);
}

export function parseRuns(text: string): RunRecord[] {
  const out: RunRecord[] = [];
  for (const l of text.split('\n')) {
    try {
      const r = JSON.parse(l) as RunRecord;
      if (Number.isFinite(r.at) && Number.isFinite(r.durationMs) && Array.isArray(r.flatpak) && Array.isArray(r.failed) && Array.isArray(r.fixes)) out.push(r);
    } catch {
      // ligne vide ou coupée
    }
  }
  return out;
}

/** Passages de l'app fondus dans le journal : les transactions faites pendant un passage lui appartiennent. */
export function mergeRuns(log: readonly (HistoryEntry & { end: number })[], runs: readonly RunRecord[]): HistoryEntry[] {
  const MARGIN = 2_000; // le journal est à la seconde
  const mine = runs.map((r): { r: RunRecord; e: HistoryEntry } => ({ r, e: { ...entry(r.at, 'app'), failed: r.failed, fixes: r.fixes, snapshot: r.snapshot, durationMs: r.durationMs, outcome: r.outcome, updated: r.flatpak.map((c) => ({ ...c, source: 'flatpak' })) } }));
  const rest: HistoryEntry[] = [];
  for (const { end: _end, ...l } of log) {
    const owner = mine.find(({ r }) => l.at >= r.at - MARGIN && l.at <= r.at + r.durationMs + MARGIN);
    if (!owner) {
      rest.push(l);
      continue;
    }
    owner.e.updated = [...l.updated, ...owner.e.updated];
    owner.e.installed.push(...l.installed);
    owner.e.removed.push(...l.removed);
    owner.e.snapshot ??= l.snapshot;
  }
  return [...rest, ...mine.map((x) => x.e)].sort((a, b) => b.at - a.at);
}

const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

export function historyStats(log: readonly HistoryEntry[], all: readonly HistoryEntry[], runs: readonly RunRecord[], now: number): HistoryStats {
  const d = new Date(now);
  const months = Array.from({ length: 12 }, (_, i) => ({ key: monthKey(new Date(d.getFullYear(), d.getMonth() - 11 + i, 1)), updated: 0 }));
  const from = new Date(d.getFullYear(), d.getMonth() - 11, 1).getTime();
  const by = new Map(months.map((m) => [m.key, m]));
  const count = new Map<string, number>();
  let updatedAll = 0;
  for (const e of all) {
    updatedAll += e.updated.length;
    if (e.at < from) continue;
    const m = by.get(monthKey(new Date(e.at)));
    if (m) m.updated += e.updated.length;
    for (const c of e.updated) count.set(c.name, (count.get(c.name) ?? 0) + 1);
  }
  const fulls = log.filter((e) => e.kind === 'full' && e.updated.length).map((e) => e.at).sort((a, b) => a - b);
  const recent = fulls.filter((t) => t >= from);
  return {
    months, updated12: months.reduce((s, m) => s + m.updated, 0), updatedAll, since: all.at(-1)?.at ?? null, lastFull: fulls.at(-1) ?? null,
    everyDays: recent.length > 1 ? (recent.at(-1)! - recent[0]!) / (recent.length - 1) / 86_400_000 : null,
    top: [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([name, n]) => ({ name, count: n })),
    app: { runs: runs.length, downloadedKB: runs.reduce((s, r) => s + (Number(r.downloadedKB) || 0), 0), fixes: runs.reduce((s, r) => s + r.fixes.length, 0) },
  };
}

export const PAGE = 40;
/** Vue envoyée à la page : `query` cherche un paquet dans tout l'historique (seuls ses changements sont alors gardés). */
export function historyView(logText: string, runsText: string, query: string, now: number, limit = PAGE): HistoryView {
  const log = parsePacmanLog(logText);
  const runs = parseRuns(runsText);
  const all = mergeRuns(log, runs);
  const q = query.trim().toLowerCase();
  const keep = (c: { name: string }) => c.name.toLowerCase().includes(q);
  const found = !q ? all : all.map((e) => ({ ...e, updated: e.updated.filter(keep), installed: e.installed.filter(keep), removed: e.removed.filter(keep), failed: e.failed.filter(keep) }))
    .filter((e) => e.updated.length || e.installed.length || e.removed.length || e.failed.length);
  return { entries: found.slice(0, limit), more: Math.max(0, found.length - limit), stats: historyStats(log, all, runs, now) };
}
