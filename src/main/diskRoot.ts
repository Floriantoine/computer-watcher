// Partie administrateur du ménage (cache de paquets, journaux, éléments de la corbeille créés par root) : un seul pkexec d'un
// script figé pour tout le ménage, donc un seul mot de passe.
// `pkexec /usr/bin/bash -c SCRIPT computer-watcher-disk [pkg-cache[:installed|:one]] [journal] [trash <nom>…]` : aucun chemin en argument. La
// corbeille est passée ouverte, sur l'entrée standard ; les noms sont ceux d'éléments qui s'y trouvent directement.
import { spawn } from 'node:child_process';
import { cleanEnv } from '../core/childEnv';
import { isPkgKeep, type PkgKeep } from '../core/disk/families';
import { PKEXEC } from './earlyoom';

export type RootAction = 'pkg-cache' | 'journal';
export const ROOT_ACTIONS: readonly RootAction[] = ['pkg-cache', 'journal'];
/** Une demande : tout ce qui a besoin de l'administrateur dans un même ménage. `trash.fd` : dossier `Trash/files` ouvert. */
export interface RootRequest { actions: readonly RootAction[]; pkgKeep?: PkgKeep; trash?: { fd: number; names: readonly string[] } }
export interface RootOutcome { ok: boolean; cancelled: boolean; error?: string }
export type RootResults = Partial<Record<RootAction | 'trash', RootOutcome>>;
const isRootAction = (v: unknown): v is RootAction => typeof v === 'string' && (ROOT_ACTIONS as readonly string[]).includes(v);

/** Chemins absolus des outils (remplaçables seulement pour les tests du script, jamais à l'exécution réelle). */
export interface RootBins { paccache: string; pacman: string; aptGet: string; journalctl: string; osRelease: string }
const REAL_BINS: RootBins = {
  paccache: '/usr/bin/paccache', pacman: '/usr/bin/pacman', aptGet: '/usr/bin/apt-get', journalctl: '/usr/bin/journalctl', osRelease: '/etc/os-release',
};

for (const p of Object.values(REAL_BINS)) if (!/^\/[A-Za-z0-9/_.-]+$/.test(p)) throw new Error(`diskRoot : chemin non conforme ${p}`);

/**
 * Script root figé. Arguments comparés à l'identique, tous vérifiés avant d'agir ; tout le reste est constant. Environnement
 * vidé pour les outils (`env -i`), PATH et locale fixés, /etc/os-release lu ligne à ligne (jamais exécuté).
 * - pkg-cache : distribution de la famille Arch (ID / ID_LIKE), ou pacman seul présent → `paccache -rk2` (65 si paccache,
 *   du paquet pacman-contrib, manque) ; `:installed` retire en plus tout des paquets désinstallés (`-ruk0`), `:one` aussi, en
 *   ne gardant qu'une version des autres (`-rk1`) ; famille Debian, ou apt-get seul présent → `apt-get clean` ; sinon 66 ;
 * - journal : `journalctl --vacuum-size=500M` ;
 * - trash : `rm -rf --one-file-system` des seuls noms donnés, relatifs au dossier reçu ouvert sur l'entrée standard (le
 *   remplacer par un lien entre-temps ne change rien). 68 si ce n'est pas la corbeille de celui qui a demandé, 69 si un
 *   montage s'y trouve ;
 * - 64 : arguments refusés, rien n'est fait ; 67 : outil introuvable.
 * Réponse : une ligne `@@ <action> <code> <dernier message>` par action. Jamais 126 ni 127 (réservés à pkexec).
 */
export function diskRootScript(b: RootBins): string {
  for (const p of Object.values(b)) if (!/^\/[A-Za-z0-9/_.-]+$/.test(p)) throw new Error(`diskRoot : chemin non conforme ${p}`);
  return `set -u
umask 022
export PATH=/usr/bin:/bin LC_ALL=C
paccache=${b.paccache}
pacman=${b.pacman}
aptget=${b.aptGet}
journalctl=${b.journalctl}
osrelease=${b.osRelease}
actions=()
names=()
keep=
(( $# >= 1 )) || exit 64
while (( $# )); do
  for a in "\${actions[@]}"; do [[ "$a" != "\${1%%:*}" ]] || exit 64; done
  case "$1" in
    pkg-cache|pkg-cache:installed|pkg-cache:one) actions+=(pkg-cache); keep=\${1#pkg-cache}; shift ;;
    journal) actions+=(journal); shift ;;
    trash)
      actions+=(trash)
      shift
      (( $# >= 1 )) || exit 64
      names=("$@")
      break
      ;;
    *) exit 64 ;;
  esac
done
for n in "\${names[@]}"; do
  [[ -n "$n" && "$n" != */* && "$n" != . && "$n" != .. ]] || exit 64
done
[[ -x /usr/bin/env ]] || exit 67
exec 3<&0 < /dev/null
run() { [[ -x "$1" ]] || exit 67; /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C "$@" 3<&-; }
do_pkg_cache() {
  local ids="" arch=0 debian=0 l w words
  if [[ -f "$osrelease" ]]; then
    while IFS= read -r l || [[ -n "$l" ]]; do
      case "$l" in
        ID=*|ID_LIKE=*) ids+=" \${l#*=}" ;;
      esac
    done < "$osrelease"
  fi
  ids=\${ids//[\\"\\']/ }
  read -r -a words <<< "$ids"
  for w in "\${words[@]}"; do
    case "$w" in
      arch|manjaro|endeavouros|garuda|artix|cachyos) arch=1 ;;
      debian|ubuntu|linuxmint|pop|elementary|zorin) debian=1 ;;
    esac
  done
  if (( arch == 0 && debian == 0 )); then
    [[ -x "$pacman" && ! -x "$aptget" ]] && arch=1
    [[ -x "$aptget" && ! -x "$pacman" ]] && debian=1
  fi
  if (( arch == 1 && debian == 0 )) && [[ -x "$pacman" ]]; then
    [[ -x "$paccache" ]] || exit 65
    if [[ "$keep" == :one ]]; then run "$paccache" -rk1; else run "$paccache" -rk2; fi || exit $?
    [[ -z "$keep" ]] || run "$paccache" -ruk0
    exit $?
  fi
  if (( debian == 1 && arch == 0 )) && [[ -x "$aptget" ]]; then
    run "$aptget" clean
    exit $?
  fi
  exit 66
}
do_journal() { run "$journalctl" --vacuum-size=500M; }
do_trash() {
  local dir owner m
  dir=$(/usr/bin/readlink /proc/self/fd/3) || exit 68
  owner=$(/usr/bin/stat -Lc %u /proc/self/fd/3) || exit 68
  [[ "$dir" == /*/Trash/files && -d "$dir" && -n "\${PKEXEC_UID:-}" && "$owner" == "$PKEXEC_UID" ]] || exit 68
  while read -r _ _ _ _ m _; do
    printf -v m '%b' "$m"
    [[ "$m" != "$dir"/* ]] || exit 69
  done < /proc/self/mountinfo
  /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /usr/bin/rm -rf --one-file-system -- "\${names[@]/#//proc/self/fd/3/}"
}
for a in "\${actions[@]}"; do
  err=$("do_\${a//-/_}" 2>&1 > /dev/null)
  code=$?
  err=\${err##*$'\\n'}
  printf '@@ %s %s %s\\n' "$a" "$code" "\${err:0:300}"
done
exit 0
`;
}

export const DISK_ROOT_SCRIPT = diskRootScript(REAL_BINS);
export const DISK_ROOT_ARGV0 = 'computer-watcher-disk';

export function diskRootArgv(req: RootRequest): string[] {
  return ['/usr/bin/bash', '-c', DISK_ROOT_SCRIPT, DISK_ROOT_ARGV0, ...req.actions.map((a) => (a === 'pkg-cache' && req.pkgKeep && req.pkgKeep !== 'two' ? `${a}:${req.pkgKeep}` : a)), ...(req.trash ? ['trash', ...req.trash.names] : [])];
}

/** Délai : saisie du mot de passe et suppression de gros dossiers comprises. */
const ROOT_TIMEOUT_MS = 900_000;

/** `stdin` : descripteur donné tel quel au processus (la corbeille ouverte) ; sinon aucune entrée. */
export type RootRun = (cmd: string, args: string[], o: { timeout: number; stdin?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

const spawnRoot: RootRun = (cmd, args, o) =>
  new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: [o.stdin ?? 'ignore', 'pipe', 'pipe'], timeout: o.timeout, env: cleanEnv(process.env) });
    const out = { stdout: '', stderr: '' };
    for (const k of ['stdout', 'stderr'] as const) c[k]!.setEncoding('utf8').on('data', (t: string) => (out[k] = (out[k] + t).slice(-65_536)));
    c.once('error', reject);
    c.once('close', (code) => resolve({ code: code ?? -1, ...out }));
  });

const lastLine = (s: string) => {
  const l = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').split('\n').map((x) => x.trim()).filter(Boolean).at(-1) ?? '';
  return l.length > 200 ? `${l.slice(0, 200)}…` : l;
};

function outcome(code: number, stderr: string): RootOutcome {
  const failed = (error: string): RootOutcome => ({ ok: false, cancelled: false, error });
  const l = lastLine(stderr);
  switch (code) {
    case 0: return { ok: true, cancelled: false };
    case 64: return failed('demande refusée par le script');
    case 65: return failed('indisponible : installer pacman-contrib (paccache)');
    case 66: return failed('distribution non prise en charge (ni pacman, ni apt-get)');
    case 67: return failed('outil introuvable sur ce système (rien n’a été modifié)');
    case 68: return failed('ce dossier n’est pas ta corbeille : rien supprimé');
    case 69: return failed('un disque est monté dans la corbeille : rien supprimé');
    default: return failed(`échec (code ${code})${l ? ` : ${l}` : ''}`);
  }
}

/** Un seul pkexec pour toute la demande ; un résultat par action. */
export async function runDiskRoot(req: RootRequest, run: RootRun): Promise<RootResults> {
  const steps = [...req.actions, ...(req.trash ? (['trash'] as const) : [])];
  const all = (o: RootOutcome): RootResults => Object.fromEntries(steps.map((s) => [s, o]));
  if (!steps.length) return {};
  if (!req.actions.every(isRootAction) || new Set(req.actions).size !== req.actions.length || (req.pkgKeep !== undefined && !isPkgKeep(req.pkgKeep))) return all({ ok: false, cancelled: false, error: 'action refusée' });
  let r: Awaited<ReturnType<RootRun>>;
  try {
    r = await run(PKEXEC, diskRootArgv(req), { timeout: ROOT_TIMEOUT_MS, ...(req.trash ? { stdin: req.trash.fd } : {}) });
  } catch (e) {
    return all({ ok: false, cancelled: false, error: (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'pkexec indisponible' : (e as Error)?.message ?? String(e) });
  }
  // pkexec : 126 annulé, 127 refusé ; une commande introuvable (message « not found ») n'est pas un refus
  if (r.code === 126) return all({ ok: false, cancelled: true });
  if (r.code === 127) {
    return all(/not found|introuvable|no such file/i.test(r.stderr)
      ? { ok: false, cancelled: false, error: `outil introuvable (code 127)${lastLine(r.stderr) ? ` : ${lastLine(r.stderr)}` : ''}` }
      : { ok: false, cancelled: true });
  }
  if (r.code !== 0) return all(outcome(r.code, r.stderr));
  const answers = new Map([...r.stdout.matchAll(/^@@ (\S+) (\d+) ?(.*)$/gm)].map((m) => [m[1]!, outcome(Number(m[2]), m[3]!)]));
  return Object.fromEntries(steps.map((s) => [s, answers.get(s) ?? { ok: false, cancelled: false, error: 'échec (aucune réponse du script)' }]));
}

/**
 * Lanceur de pkexec. `PROC_WATCH_DISK_ROOT_FAKE=1` hors paquet (développement, bout en bout) : rien n'est lancé, succès
 * simulé. Une app empaquetée l'ignore toujours.
 */
export function diskRootRunner(env: NodeJS.ProcessEnv, isPackaged: boolean): { fake: boolean; run: RootRun } {
  if (isPackaged || env.PROC_WATCH_DISK_ROOT_FAKE !== '1') return { fake: false, run: spawnRoot };
  return {
    fake: true,
    run: async (_cmd, args) => {
      const asked = args.slice(args.indexOf(DISK_ROOT_ARGV0) + 1);
      const end = asked.indexOf('trash');
      return { code: 0, stdout: (end < 0 ? asked : asked.slice(0, end + 1)).map((a) => `@@ ${a.split(':')[0]} 0 \n`).join(''), stderr: '' };
    },
  };
}

/** Raison d'indisponibilité d'une famille root sur ce système (null : disponible). */
export function rootUnavailable(id: RootAction, exists: (p: string) => boolean): string | null {
  if (id === 'journal') return exists(REAL_BINS.journalctl) ? null : 'indisponible : journalctl absent';
  if (exists(REAL_BINS.pacman)) return exists(REAL_BINS.paccache) ? null : 'indisponible : installer pacman-contrib (paccache)';
  return exists(REAL_BINS.aptGet) ? null : 'indisponible : distribution non prise en charge';
}
