// Place rendue par une suppression : btrfs ne la montre (statfs) qu'à sa prochaine validation, jusqu'à 30 s plus tard.
// `sync -f` la demande tout de suite, pour ce système de fichiers seulement.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cleanEnv, systemBin } from '../core/childEnv';

/** Attente au plus : un disque très occupé finit de son côté, le chiffre suivra. */
const FLUSH_MS = 5000;

/** Ne lève jamais ; rend la main dès que c'est fait, ou après `maxMs`. */
export function flushFs(path: string, maxMs: number = FLUSH_MS): Promise<void> {
  const bin = systemBin('sync', existsSync);
  if (!bin) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, maxMs);
    execFile(bin, ['-f', '--', path], { env: cleanEnv(process.env) }, () => {
      clearTimeout(t);
      resolve();
    });
  });
}
