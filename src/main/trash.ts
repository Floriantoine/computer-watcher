// Mise à la corbeille du bureau (spécification freedesktop) : la fiche `.trashinfo` d'abord, puis un simple renommage, par
// descripteurs de dossier (safeFs : jamais de lien suivi). Rien n'est copié : sur un autre disque, c'est refusé.
import { closeSync, constants as C, lstatSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withNoAsar } from './diskClean';
import { fdPath, openParent } from './safeFs';

const p2 = (n: number) => String(n).padStart(2, '0');
export function trashInfo(path: string, at: Date): string {
  const day = `${at.getFullYear()}-${p2(at.getMonth() + 1)}-${p2(at.getDate())}`;
  return `[Trash Info]\nPath=${path.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=${day}T${p2(at.getHours())}:${p2(at.getMinutes())}:${p2(at.getSeconds())}\n`;
}

const MAX_TRIES = 1000;

/** Déplace `path` (sous `home`) dans `<dataHome>/Trash` ; renvoie son nom dans la corbeille. Échec : rien n'a bougé. */
export function moveToTrash(o: { home: string; dataHome: string; path: string; now?: Date }): string {
  const trash = join(o.dataHome, 'Trash');
  const fds: number[] = [];
  const open = (roots: string[], p: string, create: boolean) => {
    const r = openParent(roots, p, create);
    if (!r) throw new Error('introuvable');
    fds.push(r.fd);
    return r;
  };
  try {
    const from = open([o.home], o.path, false);
    // openParent crée les dossiers manquants : `x` n'est qu'un nom de fichier
    const files = open([o.dataHome], join(trash, 'files', 'x'), true).fd;
    const info = open([o.dataHome], join(trash, 'info', 'x'), true).fd;
    const text = trashInfo(join(dirname(o.path), from.name), o.now ?? new Date());
    for (let i = 1; i <= MAX_TRIES; i++) {
      const name = i === 1 ? from.name : `${from.name}.${i}`;
      const card = `${name}.trashinfo`;
      let fd: number;
      try {
        fd = openSync(fdPath(info, card), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw e;
      }
      try {
        writeSync(fd, text);
      } finally {
        closeSync(fd);
      }
      try {
        // un élément sans fiche porte déjà ce nom : rename l'écraserait
        if (withNoAsar(() => lstatSync(fdPath(files, name), { throwIfNoEntry: false }))) {
          unlinkSync(fdPath(info, card));
          continue;
        }
        withNoAsar(() => renameSync(fdPath(from.fd, from.name), fdPath(files, name)));
        return name;
      } catch (e) {
        unlinkSync(fdPath(info, card));
        const c = (e as NodeJS.ErrnoException).code;
        if (c === 'EXDEV') throw new Error('la corbeille est sur un autre disque');
        if (c === 'EACCES' || c === 'EPERM') throw new Error('il appartient à un autre utilisateur (souvent root)');
        throw e;
      }
    }
    throw new Error('trop d’éléments du même nom dans la corbeille');
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}
