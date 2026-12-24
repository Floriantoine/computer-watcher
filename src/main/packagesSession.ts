// Session administrateur de la page Paquets : UN SEUL pkexec d'un script figé, donc une seule demande de mot de passe pour toute
// la mise à jour (dépôts, AUR, Flatpak système, correctifs). L'app ne voit jamais le mot de passe.
//
// `pkexec /usr/bin/bash -c SCRIPT computer-watcher-packages`, sans argument. Le script lit sur son entrée standard un jeton
// (première ligne), puis des ordres « <jeton> <verbe>⇥<arguments…> » pris dans une liste fermée, tous revalidés côté root.
// Il n'exécute jamais de texte reçu. Fin de l'entrée (app fermée ou tuée) : le téléchargement en cours est arrêté, une
// installation commencée va à son terme, puis la session se ferme.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const SESSION_ARGV0 = 'computer-watcher-packages';
/** Préfixe des lignes de contrôle du script ; retiré de la sortie des outils, qui ne peuvent donc pas les imiter. */
const CTL = '\u001e';

/** Chemins absolus des outils (remplaçables seulement pour les tests du script, jamais à l'exécution réelle). */
export interface SessionBins {
  pacman: string; pacmanConf: string; flatpak: string; paccache: string; inhibit: string; lock: string; run: string;
  cachyosMirrors: string; snapper: string; timeshift: string; manjaroMirrors: string; reflector: string;
  modules: string; boot: string; efi: string; grubCfg: string; grubMkconfig: string; mkinitcpio: string; presets: string;
}
export const REAL_BINS: SessionBins = {
  pacman: '/usr/bin/pacman', pacmanConf: '/usr/bin/pacman-conf', flatpak: '/usr/bin/flatpak', paccache: '/usr/bin/paccache',
  inhibit: '/usr/bin/systemd-inhibit', lock: '/var/lib/pacman/db.lck', run: '/run',
  snapper: '/usr/bin/snapper', timeshift: '/usr/bin/timeshift', cachyosMirrors: '/usr/bin/cachyos-rate-mirrors', manjaroMirrors: '/usr/bin/pacman-mirrors', reflector: '/usr/bin/reflector',
  modules: '/usr/lib/modules', boot: '/boot', efi: '/efi', grubCfg: '/boot/grub/grub.cfg', grubMkconfig: '/usr/bin/grub-mkconfig', mkinitcpio: '/usr/bin/mkinitcpio', presets: '/etc/mkinitcpio.d',
};

/** Codes de fin d'un ordre (« end <code> »). */
export const SESSION_CODES = { ok: 0, refused: 64, locked: 65, unavailable: 66, download: 70, install: 71, remove: 72, boot: 73, cancelled: 75 } as const;

/**
 * Script root figé. PATH, locale et umask fixés, environnement vidé pour chaque outil (`env -i`).
 * - `upgrade <dépendances tenues pour présentes|-> <retraits|-> <fichiers à remplacer|-> <0|1>` : `pacman -Syuw` (téléchargement seul, le seul moment annulable),
 *   puis `pacman -Su` (jamais interrompu), puis `pacman -Rs` des paquets bloquants ; listes séparées par des virgules ;
 *   dernier argument à 1 : `--ask 4`, pacman remplace le paquet installé en conflit avec un nouveau ;
 * - `install <fichiers à remplacer|-> <0|1> <noms…>` : ces paquets officiels seulement (mise à jour partielle, demandée explicitement) ;
 * - `aur-files <0|1> <fichiers à remplacer|-> <paquets…>`, `aur-deps`, `aur-mark`, `aur-drop` : les quatre appels root de yay et paru, relayés par packagesElevate ;
 *   un fichier de paquet doit être un vrai fichier appartenant à l'utilisateur de la session ;
 * - `reinstall <paquets…>` : paquets officiels dont des fichiers ont disparu, même version, base non rafraîchie ;
 * - `snapshot <timeshift|snapper>` : instantané du système avant l'installation ; `upgrade` et `install` reçoivent en plus <0|1> :
 *   à 1, le crochet d'instantané de pacman est sauté (échec déjà signalé, accord donné) ;
 * - `kernels <paquets à installer|-> <paquets à retirer|->` : noyaux et leurs modules, base non rafraîchie. Un retrait ne vise que des paquets
 *   d'un noyau qui n'est pas en marche. Chaque noyau installé doit obtenir son image de démarrage (sinon mkinitcpio est relancé, puis
 *   l'ajout est défait : 73) ; le menu de GRUB est refait si aucun crochet de pacman ne l'a fait ;
 * - `flatpak <ref>`, `flatpak-repair` ; `keyring`, `refresh-db`, `mirrors`, `clean-cache` : correctifs ; `cancel`, `end`.
 * Verrou de pacman (db.lck) : tenu par un processus → 65, rien n'est lancé ; tenu par personne (reste d'une opération
 * interrompue, vérifié deux fois dans /proc par root) → retiré.
 */
export function sessionScript(b: SessionBins): string {
  for (const p of Object.values(b)) if (!/^\/[A-Za-z0-9/_.@+-]+$/.test(p)) throw new Error(`packagesSession : chemin non conforme ${p}`);
  return `set -u
umask 022
export PATH=/usr/bin:/bin LC_ALL=C
(( $# == 0 )) || exit 64
trap : PIPE
pacman=${b.pacman}
flatpak=${b.flatpak}
lock=${b.lock}
name='^[A-Za-z0-9@_+][A-Za-z0-9@._+-]{0,127}$'
target='^([a-z0-9][a-z0-9._-]*/)?[A-Za-z0-9@_+][A-Za-z0-9@._+-]{0,127}$'
dep='^[A-Za-z0-9@._+-]{1,128}(=[A-Za-z0-9:._+~-]{1,64})?$'
path='^/(usr|etc|opt|var)/[A-Za-z0-9@._+:~/-]+$'
fref='^(app|runtime)/[A-Za-z0-9._-]+/[A-Za-z0-9_]+/[A-Za-z0-9._-]+$'
owner="\${PKEXEC_UID:-}"
[[ "$owner" =~ ^[0-9]+$ ]] || exit 64
IFS= read -r -t 30 token || exit 64
[[ "$token" =~ ^[0-9a-f]{64}$ ]] || exit 64
work=$(mktemp -d ${b.run}/computer-watcher.XXXXXX) || exit 66
trap 'rm -rf -- "$work"' EXIT
cache=$(${b.pacmanConf} CacheDir 2>/dev/null | head -n 1)
[[ -d "$cache" ]] || cache=/var/cache/pacman/pkg
cancelled=0
inhibitor=""
skip=()

ctl() { printf '\\036%s\\n' "$*" 2>/dev/null; return 0; }
say() { printf '%s\\n' "$*" 2>/dev/null; return 0; }
# Sortie d'un outil : une ligne par « retour chariot » aussi (progression de flatpak), lignes de contrôle neutralisées. Ce relais
# survit à la fermeture de l'app (SIGPIPE ignoré, y compris dans ses sous-shells) : l'outil n'écrit jamais dans un tube fermé.
relay() {
  trap '' PIPE
  local l
  /usr/bin/stdbuf -oL /usr/bin/tr '\\r' '\\n' | while IFS= read -r l || [[ -n "$l" ]]; do say "\${l//$'\\036'/}"; done
}
# Octets des paquets écrits depuis le début de l'ordre (finis ou en cours : *.part, dossiers download-* de pacman).
bytes() {
  local n t=0
  while IFS= read -r n; do t=$((t + n)); done < <(/usr/bin/find "$cache" -maxdepth 2 -type f -cnewer "$work/start" -name '*.pkg.tar*' ! -name '*.sig' -printf '%s\\n' 2>/dev/null)
  ctl "bytes $t"
}
# run_tool <annulable 0|1> <mesurer 0|1> <commande…> : code de l'outil ; cancelled=1 s'il a été arrêté à la demande.
run_tool() {
  local can="$1" meter="$2" fd rp pid rc line st eof=0 stop=0 i
  shift 2
  : > "$work/start"
  exec {fd}> >(relay)
  rp=$!
  /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C HOME=/root "$@" < /dev/null >&"$fd" 2>&1 {fd}>&- &
  pid=$!
  exec {fd}>&-
  while kill -0 "$pid" 2>/dev/null; do
    if (( eof )); then
      sleep 0.4
    else
      IFS= read -r -t 0.4 line
      st=$?
      if (( st == 0 )); then
        [[ "$line" == "$token cancel" ]] && stop=1
      elif (( st <= 128 )); then
        eof=1
        stop=1
      fi
    fi
    if (( stop && can )); then
      # HUP et non TERM : pacman ne libère son verrou que sur INT ou HUP
      kill -HUP "$pid" 2>/dev/null
      cancelled=1
      stop=0
    fi
    (( meter )) && bytes
  done
  wait "$pid"
  rc=$?
  # Un outil peut laisser un démon (gpg-agent…) qui garde la sortie ouverte : attente courte, jamais sans fin.
  for i in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$rp" 2>/dev/null || break
    sleep 0.1
  done
  return "$rc"
}
# Annulation arrivée entre deux étapes.
pending_cancel() {
  local line
  while IFS= read -r -t 0.05 line; do [[ "$line" == "$token cancel" ]] && cancelled=1; done
  (( cancelled ))
}
inhibit_on() {
  [[ -x ${b.inhibit} ]] || return 0
  ${b.inhibit} --what=shutdown:sleep --who='Computer Watcher' --why='Mise à jour du système en cours' --mode=block /usr/bin/tail --pid=$$ -f /dev/null > /dev/null 2>&1 < /dev/null &
  inhibitor=$!
}
inhibit_off() {
  [[ -n "$inhibitor" ]] && kill "$inhibitor" 2>/dev/null
  inhibitor=""
}
lock_held() { [[ -n "$(/usr/bin/find /proc/[0-9]*/fd -maxdepth 1 -lname "$lock" -print -quit 2>/dev/null)" ]]; }
unlocked() {
  [[ -e "$lock" ]] || return 0
  lock_held && return 1
  sleep 1
  [[ -e "$lock" ]] || return 0
  lock_held && return 1
  rm -f -- "$lock" || return 1
  say "Verrou périmé de pacman retiré : aucun processus ne le tenait."
}
# split <motif> <liste|-> : liste validée dans le tableau « items ».
split() {
  local x
  items=()
  [[ "$2" == - ]] && return 0
  IFS=, read -r -a items <<< "$2"
  (( \${#items[@]} > 0 )) || return 1
  for x in "\${items[@]}"; do [[ "$x" =~ $1 && "$x" != *..* ]] || return 1; done
}
valid() {
  local re="$1" x
  shift
  (( $# > 0 )) || return 1
  for x in "$@"; do [[ "$x" =~ $re ]] || return 1; done
}

do_upgrade() {
  (( $# == 5 )) || return 64
  local x rc a=() o=() drop=() ask=()
  skip=()
  split "$dep" "$1" || return 64
  for x in "\${items[@]}"; do a+=(--assume-installed "$x"); done
  split "$name" "$2" || return 64
  drop=("\${items[@]}")
  split "$path" "$3" || return 64
  for x in "\${items[@]}"; do o+=(--overwrite "$x"); done
  case "$4" in 0) ;; 1) ask=(--ask 4) ;; *) return 64 ;; esac
  case "$5" in 0) ;; 1) skip=(SKIP_AUTOSNAP=1 SNAP_PAC_SKIP=y) ;; *) return 64 ;; esac
  unlocked || return 65
  ctl 'phase download'
  run_tool 1 1 "$pacman" -Syuw --noconfirm --color never "\${a[@]}" "\${ask[@]}"
  rc=$?
  (( cancelled )) && return 75
  (( rc == 0 )) || return 70
  pending_cancel && return 75
  ctl 'phase install'
  inhibit_on
  run_tool 0 0 "\${skip[@]}" "$pacman" -Su --noconfirm --color never "\${a[@]}" "\${o[@]}" "\${ask[@]}" || { skip=(); inhibit_off; return 71; }
  skip=()
  if (( \${#drop[@]} )); then
    ctl 'phase remove'
    run_tool 0 0 "$pacman" -Rs --noconfirm --color never -- "\${drop[@]}" || { inhibit_off; return 72; }
  fi
  inhibit_off
}
do_install() {
  (( $# > 3 )) || return 64
  local x rc o=() ask=()
  skip=()
  split "$path" "$1" || return 64
  for x in "\${items[@]}"; do o+=(--overwrite "$x"); done
  case "$2" in 0) ;; 1) ask=(--ask 4) ;; *) return 64 ;; esac
  case "$3" in 0) ;; 1) skip=(SKIP_AUTOSNAP=1 SNAP_PAC_SKIP=y) ;; *) return 64 ;; esac
  shift 3
  valid "$name" "$@" || return 64
  unlocked || return 65
  ctl 'phase download'
  run_tool 1 1 "$pacman" -Syw --noconfirm --color never "\${ask[@]}" -- "$@"
  rc=$?
  (( cancelled )) && return 75
  (( rc == 0 )) || return 70
  pending_cancel && return 75
  ctl 'phase install'
  quiet_pacman 71 -S --needed --noconfirm --color never "\${ask[@]}" "\${o[@]}" -- "$@"
}
# quiet_pacman <code d'échec> <arguments> : opération courte, jamais interrompue.
quiet_pacman() {
  local code="$1" rc
  shift
  inhibit_on
  run_tool 0 0 "\${skip[@]}" "$pacman" "$@"
  rc=$?
  skip=()
  inhibit_off
  (( rc == 0 )) || return "$code"
}
do_aur_files() {
  local f x o=() ask=()
  (( $# > 2 )) || return 64
  case "$1" in 0) ;; 1) ask=(--ask 4) ;; *) return 64 ;; esac
  split "$path" "$2" || return 64
  for x in "\${items[@]}"; do o+=(--overwrite "$x"); done
  shift 2
  for f in "$@"; do
    [[ "$f" == /* && "$f" != *..* && "$f" =~ \\.pkg\\.tar(\\.[a-z0-9]+)?$ && -f "$f" && ! -L "$f" ]] || return 64
    [[ "$(stat -c %u -- "$f")" == "$owner" ]] || return 64
  done
  unlocked || return 65
  quiet_pacman 71 -U --needed --noconfirm --color never "\${ask[@]}" "\${o[@]}" -- "$@"
}
do_aur_mark() {
  local how="\${1:-}"
  [[ "$how" == asdeps || "$how" == asexplicit ]] || return 64
  shift
  valid "$name" "$@" || return 64
  unlocked || return 65
  quiet_pacman 71 -D -q "--$how" --noconfirm --color never -- "$@"
}
# do_names <motif> <options…> -- <noms…>
do_names() {
  local re="$1" opts=()
  shift
  while (( $# )) && [[ "$1" != -- ]]; do opts+=("$1"); shift; done
  shift
  valid "$re" "$@" || return 64
  unlocked || return 65
  quiet_pacman 71 "\${opts[@]}" --noconfirm --color never -- "$@"
}
do_flatpak() {
  (( $# == 1 )) && [[ "$1" =~ $fref ]] || return 64
  [[ -x "$flatpak" ]] || return 66
  run_tool 1 0 "$flatpak" update --system -y "$1"
  local rc=$?
  (( cancelled )) && return 75
  (( rc == 0 )) || return 71
}
do_snapshot() {
  case "\${1:-}" in
    snapper) [[ -x ${b.snapper} ]] || return 66
      run_tool 0 0 ${b.snapper} -c root create -c number -p -d 'Computer Watcher : avant mise à jour' || return 71 ;;
    timeshift) [[ -x ${b.timeshift} ]] || return 66
      run_tool 0 0 ${b.timeshift} --create --scripted --comments 'Computer Watcher : avant mise à jour' || return 71 ;;
    *) return 64 ;;
  esac
}
# Paquets installés qui ont des fichiers à cet endroit.
owners() { "$pacman" -Qqo -- "$1" 2>/dev/null; }
# boot_image <noyau> <version de ses modules> [critères de find…] : son image de démarrage (initramfs, initrd ou image UEFI).
boot_image() {
  local k="$1" rel="$2" s="\${2%%-*}"
  shift 2
  /usr/bin/find ${b.boot} ${b.efi} -type f -size +1M '(' -name '*.img' -o -name 'initr*' -o -name '*.efi' ')' '(' -path "*$k*" -o -path "*$rel*" -o -name "*-\${s%.*}-*" ')' "$@" -print -quit 2>/dev/null
}
# Chaque noyau posé a-t-il reçu son image ? Sinon mkinitcpio est relancé une fois. Emplacement inhabituel (même l'image du noyau
# en marche n'est pas reconnue) : rien à conclure.
boot_ready() {
  local k rel ref
  rel=$(/usr/bin/uname -r)
  ref=$(owners "${b.modules}/$rel/vmlinuz")
  if [[ -z "$ref" || -z "$(boot_image "$ref" "$rel")" ]]; then
    say "Image de démarrage non vérifiée : emplacement inhabituel."
    return 0
  fi
  for k in "$@"; do
    rel=$("$pacman" -Qlq -- "$k" 2>/dev/null | /usr/bin/grep -m 1 '/vmlinuz$') || continue
    rel=\${rel%/vmlinuz}
    rel=\${rel##*/}
    [[ -n "$(boot_image "$k" "$rel" -cnewer "$work/kernel")" ]] && continue
    [[ -x ${b.mkinitcpio} && -f "${b.presets}/$k.preset" ]] && run_tool 0 0 ${b.mkinitcpio} -p "$k"
    [[ -n "$(boot_image "$k" "$rel" -cnewer "$work/kernel")" ]] && continue
    say "error: aucune image de démarrage pour $k"
    return 1
  done
}
# Menu de GRUB : refait si pacman ne vient pas de le faire, et seulement s'il a été écrit par grub-mkconfig.
boot_menu() {
  [[ -f ${b.grubCfg} && -x ${b.grubMkconfig} ]] || return 0
  /usr/bin/grep -q grub-mkconfig ${b.grubCfg} || return 0
  [[ -n "$(/usr/bin/find ${b.grubCfg} -cnewer "$work/kernel")" ]] && return 0
  run_tool 0 0 ${b.grubMkconfig} -o ${b.grubCfg} || say "error: le menu de démarrage n'a pas pu être refait"
  return 0
}
do_kernels() {
  (( $# == 2 )) || return 64
  local x rc here used free="" add=() drop=() new=()
  split "$name" "$1" || return 64
  add=("\${items[@]}")
  split "$name" "$2" || return 64
  drop=("\${items[@]}")
  (( \${#add[@]} + \${#drop[@]} )) || return 64
  unlocked || return 65
  if (( \${#drop[@]} )); then
    here=${b.modules}/$(/usr/bin/uname -r)
    if [[ -z "$(owners "$here/vmlinuz")" ]]; then
      say "error: le noyau en marche n'a plus ses fichiers : redémarre avant d'en retirer un autre"
      return 66
    fi
    used=$'\\n'$(owners "$here")$'\\n'
    for x in ${b.modules}/*/; do [[ "$x" == "$here/" ]] || free+=$'\\n'$(owners "\${x%/}")$'\\n'; done
    for x in "\${drop[@]}"; do [[ "$used" != *$'\\n'"$x"$'\\n'* && "$free" == *$'\\n'"$x"$'\\n'* ]] || return 64; done
  fi
  if (( \${#add[@]} )); then
    for x in "\${add[@]}"; do "$pacman" -Q -- "$x" > /dev/null 2>&1 || new+=("$x"); done
    ctl 'phase download'
    run_tool 1 1 "$pacman" -Sw --noconfirm --color never -- "\${add[@]}"
    rc=$?
    (( cancelled )) && return 75
    (( rc == 0 )) || return 70
    pending_cancel && return 75
    ctl 'phase install'
    : > "$work/kernel"
    quiet_pacman 71 -S --needed --noconfirm --color never -- "\${add[@]}" || return 71
    if (( \${#new[@]} )) && ! boot_ready "\${new[@]}"; then
      say "Installation défaite : le système redevient comme avant."
      : > "$work/kernel"
      run_tool 0 0 "$pacman" -R --noconfirm --color never -- "\${new[@]}"
      boot_menu
      return 73
    fi
    boot_menu
  fi
  if (( \${#drop[@]} )); then
    ctl 'phase remove'
    : > "$work/kernel"
    quiet_pacman 72 -R --noconfirm --color never -- "\${drop[@]}" || return 72
    boot_menu
  fi
}
do_refresh() {
  unlocked || return 65
  quiet_pacman 71 -Syy --noconfirm --color never
}
do_keyring() {
  local k=() x
  unlocked || return 65
  while IFS= read -r x; do [[ "$x" =~ ^[a-z0-9-]+-keyring$ ]] && k+=("$x"); done < <("$pacman" -Qq)
  (( \${#k[@]} )) || return 66
  quiet_pacman 71 -Sy --needed --noconfirm --color never -- "\${k[@]}"
}
do_mirrors() {
  # copie de la liste actuelle avant tout changement
  [[ -f /etc/pacman.d/mirrorlist ]] && { cp -f -- /etc/pacman.d/mirrorlist /etc/pacman.d/mirrorlist.computer-watcher.bak || return 66; }
  if [[ -x ${b.cachyosMirrors} ]]; then run_tool 1 0 ${b.cachyosMirrors}
  elif [[ -x ${b.manjaroMirrors} ]]; then run_tool 1 0 ${b.manjaroMirrors} --fasttrack 5
  elif [[ -x ${b.reflector} ]]; then
    run_tool 1 0 ${b.reflector} --latest 20 --protocol https --sort rate --save /etc/pacman.d/mirrorlist
  else return 66
  fi
  local rc=$?
  (( cancelled )) && return 75
  (( rc == 0 )) || return 71
}

ctl ready
while IFS= read -r line; do
  [[ "$line" == "$token "* ]] || { ctl 'end 64'; continue; }
  IFS=$'\\t' read -r -a w <<< "\${line#"$token "}"
  args=("\${w[@]:1}")
  cancelled=0
  case "\${w[0]:-}" in
    upgrade) do_upgrade "\${args[@]}" ;;
    install) do_install "\${args[@]}" ;;
    aur-files) do_aur_files "\${args[@]}" ;;
    aur-deps) do_names "$target" -S --needed --asdeps -- "\${args[@]}" ;;
    aur-mark) do_aur_mark "\${args[@]}" ;;
    aur-drop) do_names "$name" -Rsu -- "\${args[@]}" ;;
    reinstall) do_names "$name" -S -- "\${args[@]}" ;;
    kernels) do_kernels "\${args[@]}" ;;
    flatpak) do_flatpak "\${args[@]}" ;;
    flatpak-repair) run_tool 0 0 "$flatpak" repair --system || (exit 71) ;;
    snapshot) do_snapshot "\${args[@]}" ;;
    keyring) do_keyring ;;
    refresh-db) do_refresh ;;
    mirrors) do_mirrors ;;
    clean-cache) if [[ -x ${b.paccache} ]]; then run_tool 0 0 ${b.paccache} -rk2 || (exit 71); else (exit 66); fi ;;
    cancel) continue ;;
    end) break ;;
    *) (exit 64) ;;
  esac
  ctl "end $?"
done
exit 0
`;
}
export const SESSION_SCRIPT = sessionScript(REAL_BINS);

export type SessionVerb =
  | 'upgrade' | 'install' | 'reinstall' | 'snapshot' | 'aur-files' | 'aur-deps' | 'aur-mark' | 'aur-drop' | 'kernels' | 'flatpak' | 'flatpak-repair' | 'keyring' | 'refresh-db' | 'mirrors' | 'clean-cache';
export interface SessionHandlers {
  line?: (l: string) => void;
  phase?: (p: string) => void;
  bytes?: (n: number) => void;
}
export interface RootSession {
  /** Un ordre à la fois ; rend son code (SESSION_CODES), ou null si la session s'est arrêtée. */
  run(verb: SessionVerb, args: string[], on?: SessionHandlers): Promise<number | null>;
  /** Arrête le téléchargement en cours ; sans effet pendant une installation. */
  cancel(): void;
  end(): void;
  alive(): boolean;
}
export type SessionOpening =
  | { ok: true; session: RootSession }
  | { ok: false; cancelled: boolean; message: string };
export type SessionSpawn = () => ChildProcessWithoutNullStreams;

/** Découpe un flux en lignes ; « retour chariot » compte comme une fin de ligne (barres de curl et de flatpak). */
export function lineSplitter(on: (l: string) => void): { push: (s: string) => void; flush: () => void } {
  let rest = '';
  return {
    push(s) {
      const parts = (rest + s).split(/\r\n|\n|\r/);
      rest = parts.pop()!;
      if (rest.length > 65_536) rest = rest.slice(-4096);
      for (const l of parts) on(l);
    },
    flush() {
      if (rest) on(rest);
      rest = '';
    },
  };
}

function openingError(code: number | null, stderr: string): { cancelled: boolean; message: string } {
  if (code === 126) return { cancelled: true, message: 'Authentification annulée : rien n’a été modifié.' };
  if (code === 127) {
    return /not found|introuvable|no such file/i.test(stderr)
      ? { cancelled: false, message: 'pkexec ou bash introuvable : rien n’a été modifié.' }
      : { cancelled: true, message: 'Autorisation refusée : rien n’a été modifié.' };
  }
  return { cancelled: false, message: `La session administrateur n’a pas démarré (code ${code ?? 'inconnu'}) : rien n’a été modifié.` };
}

/** Demande l'autorisation (une seule fenêtre de mot de passe) ; `signal` abandonne tant qu'elle n'est pas donnée. */
export function openSession(spawnSession: SessionSpawn, signal?: AbortSignal): Promise<SessionOpening> {
  return new Promise((resolve) => {
    const token = randomBytes(32).toString('hex');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnSession();
    } catch (e) {
      return resolve({ ok: false, cancelled: false, message: (e as Error).message });
    }
    let ready = false;
    let ended = false;
    let stderr = '';
    let current: { on: SessionHandlers; done: (code: number | null) => void } | null = null;
    const finish = (code: number | null) => {
      const c = current;
      current = null;
      c?.done(code);
    };
    const session: RootSession = {
      run(verb, args, on = {}) {
        if (ended) return Promise.resolve(null);
        if (current) return Promise.reject(new Error('session occupée'));
        const bad = args.find((a) => a === '' || /[\u0000-\u001f\u007f]/.test(a));
        if (bad !== undefined) return Promise.resolve(SESSION_CODES.refused);
        return new Promise((done) => {
          current = { on, done };
          child.stdin.write(`${token} ${[verb, ...args].join('\t')}\n`);
        });
      },
      cancel: () => void (!ended && child.stdin.write(`${token} cancel\n`)),
      end: () => void (!ended && child.stdin.end(`${token} end\n`)),
      alive: () => !ended,
    };
    const abort = () => {
      if (!ready) child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', abort, { once: true });
    const out = lineSplitter((l) => {
      if (!l.startsWith(CTL)) return void current?.on.line?.(l);
      const [kind, value = ''] = l.slice(1).split(' ');
      if (kind === 'ready' && !ready) {
        ready = true;
        signal?.removeEventListener('abort', abort);
        resolve({ ok: true, session });
      } else if (kind === 'phase') current?.on.phase?.(value);
      else if (kind === 'bytes') current?.on.bytes?.(Number(value) || 0);
      else if (kind === 'end') finish(Number(value));
    });
    child.stdout.setEncoding('utf8').on('data', out.push);
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr = (stderr + s).slice(-4000)));
    child.stdin.on('error', () => {}); // session finie pendant une écriture : signalée par « exit »
    const close = (code: number | null) => {
      if (ended) return;
      ended = true;
      signal?.removeEventListener('abort', abort);
      // dernières lignes encore dans le tube
      setImmediate(() => {
        finish(null);
        if (!ready) resolve({ ok: false, ...(signal?.aborted ? { cancelled: true, message: 'Annulé : rien n’a été modifié.' } : openingError(code, stderr)) });
      });
    };
    child.on('exit', close);
    child.on('error', (e: NodeJS.ErrnoException) => {
      stderr += e.message;
      close(e.code === 'ENOENT' ? 127 : null);
    });
    child.stdin.write(`${token}\n`);
  });
}
