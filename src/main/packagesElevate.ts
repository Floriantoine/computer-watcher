// yay et paru appellent « sudo pacman … » plusieurs fois par exécution : autant de mots de passe possibles. Ils reçoivent à la
// place (`--sudo <fichier>`) une petite enveloppe qui dépose la commande dans un dossier privé ; le main la vérifie, la traduit
// en ordre de la session administrateur déjà ouverte, puis rend le code de fin. Aucune autre demande de mot de passe.
//
// Vérifications avant la session (qui revalide tout) : l'enveloppe est bien un enfant direct de yay ou paru, la commande est
// un `pacman` avec des options d'une liste fermée. Tout le reste est refusé.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPkgName } from '../core/packages/parse';
import type { SessionVerb } from './packagesSession';

const POLL_MS = 120;
export type ElevatedOrder = { verb: SessionVerb; args: string[] };

/** Options à valeur : seules les valeurs du système réel sont admises. */
const VALUES: Record<string, RegExp> = {
  '--color': /^(never|auto|always)$/, '--config': /^\/etc\/pacman\.conf$/, '--root': /^\/$/, '--dbpath': /^\/var\/lib\/pacman\/?$/, '--ask': /^\d{1,3}$/,
};
const LONG: Record<string, string> = { '--sync': 'S', '--upgrade': 'U', '--database': 'D', '--remove': 'R' };
const FLAGS = new Set(['--needed', '--noconfirm', '--asdeps', '--asexplicit', '--quiet', '--recursive', '--unneeded', '--nosave']);

/** « pacman … » demandé par yay ou paru → ordre de la session, ou null (refusé). */
export function parseElevated(argv: readonly string[], overwrite: readonly string[] = []): ElevatedOrder | null {
  if (argv[0] !== 'pacman' && argv[0] !== '/usr/bin/pacman') return null;
  let op: string | null = null;
  const letters = new Set<string>();
  const flags = new Set<string>();
  const targets: string[] = [];
  let ask = 0;
  let rest = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (rest || !a.startsWith('-')) targets.push(a);
    else if (a === '--') rest = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq > 0 ? a.slice(0, eq) : a;
      if (VALUES[key]) {
        const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
        if (v === undefined || !VALUES[key].test(v)) return null;
        if (key === '--ask') ask = Number(v);
      } else if (LONG[a]) {
        if (op) return null;
        op = LONG[a];
      } else if (FLAGS.has(a)) flags.add(a);
      else return null;
    } else {
      for (const c of a.slice(1)) {
        if ('SUDR'.includes(c)) {
          if (op) return null;
          op = c;
        } else letters.add(c);
      }
    }
  }
  if (!targets.length || targets.some((t) => /[\u0000-\u001f\u007f]/.test(t))) return null;
  const only = (allowed: string) => [...letters].every((c) => allowed.includes(c));
  if (op === 'U' && only('q') && targets.every((t) => t.startsWith('/') && !t.includes('..') && /\.pkg\.tar(\.[a-z0-9]+)?$/.test(t))) {
    return { verb: 'aur-files', args: [ask & 4 ? '1' : '0', overwrite.length ? overwrite.join(',') : '-', ...targets] };
  }
  // dépendances de compilation prises dans les dépôts : jamais de -y ni de -u ici (mise à jour partielle)
  if (op === 'S' && only('q') && targets.every((t) => isPkgName(t.replace(/^[a-z0-9][a-z0-9._-]*\//, '')))) return { verb: 'aur-deps', args: targets };
  if (op === 'D' && only('q') && targets.every(isPkgName) && flags.has('--asdeps') !== flags.has('--asexplicit')) {
    return { verb: 'aur-mark', args: [flags.has('--asdeps') ? 'asdeps' : 'asexplicit', ...targets] };
  }
  if (op === 'R' && only('sunq') && targets.every(isPkgName)) return { verb: 'aur-drop', args: targets };
  return null;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Enveloppe donnée à `--sudo` : dépose sa commande (arguments séparés par des octets nuls), attend le code. */
export function wrapperScript(dir: string, appPid: number): string {
  return `#!/usr/bin/bash
# Créé par Computer Watcher pour une seule mise à jour ; remplace sudo pour yay et paru.
dir=${quote(dir)}
(( $# > 0 )) || exit 64
printf '%s\\0' "$@" > "$dir/$$.tmp" && mv -- "$dir/$$.tmp" "$dir/$$.req" || exit 66
while kill -0 ${appPid} 2>/dev/null; do
  if [[ -f "$dir/$$.res" ]]; then
    IFS= read -r code < "$dir/$$.res"
    exit "\${code:-66}"
  fi
  sleep 0.1
done
exit 66
`;
}

const parentOf = (pid: number): number | null => {
  try {
    // « pid (nom) état ppid … » : le nom peut contenir des parenthèses
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[1]);
  } catch {
    return null;
  }
};

export interface Elevator {
  /** Fichier à donner à `--sudo`. */
  path: string;
  /** Une commande root est en cours (installation : à ne pas interrompre). */
  busy(): boolean;
  close(): void;
}

/** Relais actif jusqu'à `close` ; `helperPid` : pid de yay ou paru, connu après son lancement. */
export function startElevator(o: {
  baseDir: string;
  helperPid: () => number | null;
  overwrite: () => readonly string[];
  run: (order: ElevatedOrder) => Promise<number | null>;
  onRefused: (argv: string[]) => void;
  parent?: (pid: number) => number | null;
}): Elevator {
  const dir = mkdtempSync(join(o.baseDir, 'elevate-')); // 0700
  const path = join(dir, 'sudo');
  writeFileSync(path, wrapperScript(dir, process.pid), { mode: 0o700 });
  chmodSync(path, 0o700);
  const parent = o.parent ?? parentOf;
  let busy = false;
  let closed = false;
  const answer = (pid: string, code: number) => {
    if (closed) return;
    writeFileSync(join(dir, `${pid}.part`), `${code}\n`);
    renameSync(join(dir, `${pid}.part`), join(dir, `${pid}.res`));
  };
  const poll = async () => {
    if (busy || closed) return;
    const req = readdirSync(dir).find((f) => /^\d+\.req$/.test(f));
    if (!req) return;
    const pid = req.slice(0, -4);
    const argv = readFileSync(join(dir, req), 'utf8').split('\0').slice(0, -1);
    unlinkSync(join(dir, req));
    const helper = o.helperPid();
    const order = helper !== null && parent(Number(pid)) === helper ? parseElevated(argv, o.overwrite()) : null;
    if (!order) {
      o.onRefused(argv);
      return answer(pid, 64);
    }
    busy = true;
    try {
      answer(pid, (await o.run(order)) ?? 66);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void poll().catch(() => {}), POLL_MS);
  return {
    path,
    busy: () => busy,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
