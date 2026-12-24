// Lecture des sorties de checkupdates, pacman, yay/paru et flatpak, toujours lancés en anglais (LC_ALL=C ou C.UTF-8).
import type { PkgUpdate } from './types';

export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

const NAME = '[A-Za-z0-9@_+][A-Za-z0-9@._+-]*';
const NAME_RE = new RegExp(`^${NAME}$`);
export const isPkgName = (v: unknown): v is string => typeof v === 'string' && v.length <= 128 && NAME_RE.test(v);
export const isFlatpakRef = (v: unknown): v is string => typeof v === 'string' && v.length <= 300 && /^(app|runtime)\/[A-Za-z0-9._-]+\/[A-Za-z0-9_]+\/[A-Za-z0-9._-]+$/.test(v);

const UPDATE = new RegExp(`^(${NAME})\\s+(\\S+)\\s+->\\s+(\\S+)(.*)$`);

/** « nom ancienne -> nouvelle », avec un suffixe éventuel (« [11d17h] » de yay 13, « [ignored] »). Les ignorés sont écartés. */
export function parseUpdates(stdout: string): PkgUpdate[] {
  const out = new Map<string, PkgUpdate>();
  for (const raw of stripAnsi(stdout).split('\n')) {
    const m = raw.trim().match(UPDATE);
    if (!m || /\[ignored\]/i.test(m[4]!)) continue;
    out.set(m[1]!, { id: m[1]!, name: m[1]!, label: m[1]!, from: m[2]!, to: m[3]!, sizeKB: null, repo: null });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Format donné à `pacman --print-format` : dépôt, nom, version, octets à télécharger. */
export const PRINT_FORMAT = '%r %n %v %s';
export interface PrintedPkg { repo: string; name: string; version: string; bytes: number }
export function parsePrinted(stdout: string): PrintedPkg[] {
  const out: PrintedPkg[] = [];
  for (const l of stdout.split('\n')) {
    const m = l.match(/^(\S+) (\S+) (\S+) (\d+)$/);
    if (m && isPkgName(m[2])) out.push({ repo: m[1]!, name: m[2]!, version: m[3]!, bytes: Number(m[4]) });
  }
  return out;
}

const BREAKS = new RegExp(`(installing|removing) (${NAME})(?: \\(([^)]+)\\))? breaks dependency '([^']+)' required by (${NAME})`);
export interface Break { pkg: string; needs: string; cause: string }
/** Dépendances cassées par la transaction : « installing audit (4.2.2-1) breaks dependency 'audit=4.2.1' required by lib32-audit ». */
export function parseBreaks(output: string): Break[] {
  const out: Break[] = [];
  for (const l of stripAnsi(output).split('\n')) {
    const m = l.match(BREAKS);
    if (m) out.push({ pkg: m[5]!, needs: m[4]!, cause: m[3] ? `${m[2]} (${m[3]})` : m[2]! });
  }
  return out;
}

const CONFLICT = new RegExp(`(${NAME}?)(?:-[^\\s-]+-[^\\s-]+)? and (${NAME}?)(?:-[^\\s-]+-[^\\s-]+)? are in conflict`);
/** « a-1-1 and b-2-1 are in conflict (b) » : noms sans version. */
export function parseConflicts(output: string): { a: string; b: string }[] {
  const out: { a: string; b: string }[] = [];
  for (const l of stripAnsi(output).split('\n')) {
    const m = l.match(CONFLICT);
    if (m && !out.some((x) => x.a === m[1] && x.b === m[2])) out.push({ a: m[1]!, b: m[2]! });
  }
  return out;
}

/** Dépendance exigée → argument de `--assume-installed` (une version exacte ou aucune) ; null : pas exprimable. */
export function assumeArg(needs: string): string | null {
  const m = needs.match(/^([A-Za-z0-9@._+-]+)(?:(=|>=|<=)([A-Za-z0-9:._+~-]+))?$/);
  return m ? (m[2] ? `${m[1]}=${m[3]}` : m[1]!) : null;
}

/** Champs utiles de `pacman -Qi` (LC_ALL=C), un bloc par paquet ; les listes passent parfois sur plusieurs lignes. */
export interface PkgInfo { name: string; requiredBy: string[]; optionalFor: string[]; explicit: boolean }
export function parseInfo(stdout: string): PkgInfo[] {
  const out: PkgInfo[] = [];
  for (const block of stdout.split(/\n\s*\n/)) {
    const f = new Map<string, string>();
    let key = '';
    for (const l of block.split('\n')) {
      const m = l.match(/^([A-Z][A-Za-z ]*?)\s*: (.*)$/);
      if (m) f.set((key = m[1]!), m[2]!);
      else if (key && /^\s/.test(l)) f.set(key, `${f.get(key)} ${l.trim()}`);
    }
    const name = f.get('Name')?.trim();
    if (!isPkgName(name)) continue;
    const list = (k: string) => (f.get(k) ?? 'None').split(/\s+/).filter((x) => x && x !== 'None' && isPkgName(x));
    out.push({ name, requiredBy: list('Required By'), optionalFor: list('Optional For'), explicit: /explicitly/i.test(f.get('Install Reason') ?? 'explicitly') });
  }
  return out;
}

/** Un champ de `pacman -Qi` ou `-Si` (LC_ALL=C), par paquet ; présent dans plusieurs dépôts : le premier, celui que pacman prend. */
export function parseField(stdout: string, field: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of stdout.split(/\n\s*\n/)) {
    const get = (k: string) => block.split('\n').find((l) => l.startsWith(k) && /^\s*:/.test(l.slice(k.length)))?.replace(/^[^:]*:\s*/, '').trim();
    const [name, value] = [get('Name'), get(field)];
    if (isPkgName(name) && value !== undefined && !out.has(name)) out.set(name, value);
  }
  return out;
}

/** `pacman -Sl` : « dépôt nom version [installé] » → nom → version, premier dépôt d'abord. */
export function parseRepoList(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of stdout.split('\n')) {
    const [, n, v] = l.split(' ');
    if (n && v && !out.has(n)) out.set(n, v);
  }
  return out;
}

/** `pacman -Q` : nom → version installée. */
export function parseInstalled(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of stdout.split('\n')) {
    const [n, v] = l.trim().split(/\s+/);
    if (n && v) out.set(n, v);
  }
  return out;
}

const UNITS: Record<string, number> = { b: 1, bytes: 1, o: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** « 177.2 MB », « 10.89 MiB », « 90.54M » (curl), « 0 bytes » → octets ; null si illisible. */
export function parseSize(text: string): number | null {
  const m = text.replace(/[\u00a0\u202f]/g, ' ').trim().match(/^[<~≤]?\s*([\d.,]+)\s*([A-Za-z]*)$/);
  if (!m) return null;
  const n = Number(m[1]!.replace(',', '.'));
  const u = m[2] ? UNITS[m[2].toLowerCase()] : 1;
  return Number.isFinite(n) && u !== undefined ? n * u : null;
}

export const FLATPAK_UPDATE_COLUMNS = 'ref,name,version,download-size';
export const FLATPAK_LIST_COLUMNS = 'ref,name,version,options';

/**
 * Mises à jour Flatpak d'une installation. `remote-ls` donne la ref complète (« app/… ») ; `list` la donne sans son préfixe,
 * que la colonne `options` (« runtime ») permet de retrouver. Une entrée qui n'est pas installée est écartée.
 */
export function parseFlatpakUpdates(updates: string, installed: string, installation: 'system' | 'user'): PkgUpdate[] {
  const rows = (s: string) => s.split('\n').map((l) => l.split('\t').map((c) => stripAnsi(c).trim())).filter((c) => c[0]?.includes('/'));
  const bare = (ref: string) => ref.replace(/^(app|runtime)\//, '');
  const now = new Map(rows(installed).map((c) => [bare(c[0]!), c]));
  const out = new Map<string, PkgUpdate>();
  for (const c of rows(updates)) {
    const cur = now.get(bare(c[0]!));
    if (!cur) continue;
    const ref = /^(app|runtime)\//.test(c[0]!) ? c[0]! : `${/\bruntime\b/.test(cur[3] ?? '') ? 'runtime' : 'app'}/${c[0]!}`;
    if (!isFlatpakRef(ref)) continue;
    const [kind, name, , branch] = ref.split('/') as [string, string, string, string];
    const bytes = parseSize(c[3] ?? '');
    out.set(ref, {
      id: `${installation}:${ref}`, name, label: c[1] || cur[1] || name, from: cur[2] || null, to: c[2] || null,
      sizeKB: bytes === null ? null : Math.round(bytes / 1024), repo: branch, installation, ref, ...(kind === 'runtime' ? { runtime: true as const } : {}),
    });
  }
  return [...out.values()].sort((a, b) => Number(!!a.runtime) - Number(!!b.runtime) || a.label.localeCompare(b.label));
}

/** Paquets AUR dont la compilation dure typiquement des heures. */
const HEAVY = /^(?:gcc\d*(?:-.*)?|webkit2?gtk(?:-.*)?|(?:ungoogled-)?chromium(?!.*-bin$)(?:-.*)?|qt\d?-web(?:engine|kit)|llvm\d*(?:-.*)?|libreoffice-(?!.*-bin$).*|electron\d*|rust(?:c)?(?:-git)?|linux(?:-[a-z0-9]+)*-git|firefox-(?:.*-)?source|cuda(?:-.*)?|mongodb)$/;
export const looksHeavy = (name: string) => HEAVY.test(name);
