// Signe de vie d'une mise à jour : un outil peut se taire plusieurs minutes (mise en paquet de 200 000 fichiers) tout en
// travaillant. Lecture seule de /proc, limitée aux descendants des processus lancés par la page.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface Activity {
  active: boolean;
  /** makepkg : octets lus par bsdtar, sur la taille du paquet qu'il vient de calculer. */
  packing: { doneKB: number; totalKB: number } | null;
}
export interface ProcFs { pids(): number[]; read(path: string): string | null; link(path: string): string | null }

const attempt = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null; // processus terminé, ou d'un autre utilisateur
  }
};
const realFs: ProcFs = {
  pids: () => (attempt(() => readdirSync('/proc')) ?? []).filter((n) => /^\d+$/.test(n)).map(Number),
  read: (p) => attempt(() => readFileSync(p, 'utf8')),
  link: (p) => attempt(() => readlinkSync(p)),
};

/** Processeur utilisé entre deux relevés, en dessous duquel rien n'avance vraiment (centièmes de seconde). */
const MIN_TICKS = 2;

export function createActivity(roots: () => Iterable<number>, fs: ProcFs = realFs) {
  let before = new Map<number, number>();
  return (): Activity | null => {
    const tree = new Set(roots());
    if (!tree.size) {
      before = new Map();
      return null;
    }
    const all: { pid: number; ppid: number; name: string; state: string; ticks: number }[] = [];
    for (const pid of fs.pids()) {
      const s = fs.read(`/proc/${pid}/stat`);
      const end = s?.lastIndexOf(')') ?? -1;
      if (!s || end < 0) continue;
      const f = s.slice(end + 2).split(' ');
      all.push({ pid, name: s.slice(s.indexOf('(') + 1, end), state: f[0]!, ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]) });
    }
    for (let grown = true; grown; ) {
      grown = false;
      for (const p of all) if (!tree.has(p.pid) && tree.has(p.ppid)) grown = !!tree.add(p.pid);
    }
    const mine = all.filter((p) => tree.has(p.pid));
    const ticks = mine.reduce((n, p) => n + Math.max(0, p.ticks - (before.get(p.pid) ?? (before.size ? 0 : p.ticks))), 0);
    before = new Map(mine.map((p) => [p.pid, p.ticks]));
    let packing: Activity['packing'] = null;
    for (const p of mine) {
      if (p.name !== 'bsdtar') continue;
      const cwd = fs.link(`/proc/${p.pid}/cwd`);
      const size = Number(cwd && fs.read(join(cwd, '.PKGINFO'))?.match(/^size = (\d+)$/m)?.[1]);
      const read = Number(fs.read(`/proc/${p.pid}/io`)?.match(/^rchar: (\d+)$/m)?.[1]);
      if (size > 0 && Number.isFinite(read)) packing = { doneKB: Math.round(read / 1024), totalKB: Math.round(size / 1024) };
    }
    // « D » : attend le disque
    return { active: ticks >= MIN_TICKS || mine.some((p) => p.state === 'D'), packing };
  };
}
