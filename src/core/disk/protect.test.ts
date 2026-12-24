import { describe, expect, it } from 'vitest';
import { guardOf, onlyCopy, parseUserDirs, removeQuestion, type ProtectRoots } from './protect';
import { nearestNode, withMoved, type SunNode } from './sunTree';

const H = '/home/u';
const roots: ProtectRoots = {
  home: H, configHome: `${H}/.config`, dataHome: `${H}/.local/share`, cacheHome: `${H}/.cache`, userDirs: [`${H}/Bureau`, `${H}/Dev`],
  own: [`${H}/.local/share/computer-watcher`, `${H}/Applications/cw.AppImage`],
};
const g = (p: string) => guardOf(p, roots);

describe('protection', () => {
  it('refuse les dossiers de base, les clés, la corbeille, l’historique git, l’app et tout ce qui est hors du dossier personnel', () => {
    for (const p of [H, '/etc', '/home/un', `${H}/Bureau`, `${H}/Dev`, `${H}/.config`, `${H}/.local`, `${H}/.bashrc`]) expect(g(p), p).toHaveProperty('refuse');
    for (const p of [`${H}/.ssh`, `${H}/.gnupg/x`, `${H}/.local/share/kwalletd/a`]) expect(g(p), p).toEqual({ refuse: 'clés et mots de passe' });
    for (const p of [`${H}/.local/share/Trash/files/x`, `${H}/Dev/a/.git`, `${H}/Dev/a/.git/objects`, `${H}/Applications`, `${H}/.local/share/computer-watcher/metrics.db`]) expect(g(p), p).toHaveProperty('refuse');
  });
  it('prudence pour les données d’applis ; rien à redire pour le reste', () => {
    for (const p of [`${H}/.vscode`, `${H}/.config/obs`, `${H}/.local/share/Steam`]) expect(g(p), p).toHaveProperty('caution');
    for (const p of [`${H}/anaconda3`, `${H}/Dev/vieux`, `${H}/.cache/truc`, `${H}/Bureau/film.mkv`]) expect(g(p), p).toBeNull();
  });
  it('dossiers de l’utilisateur : dans sa langue, sous le dossier personnel seulement', () => {
    expect(parseUserDirs('# x\nXDG_DESKTOP_DIR="$HOME/Bureau"\nXDG_MUSIC_DIR="/mnt/son"\nXDG_PUBLICSHARE_DIR="$HOME/"\n', H)).toEqual([`${H}/Bureau`]);
    expect(parseUserDirs(null, H)).toContain(`${H}/Documents`);
  });
});

it('seule copie : sans git, pas enregistré, sans dépôt distant, pas envoyé ; sinon rien', () => {
  expect(onlyCopy({ git: false })).toMatch(/seule copie/);
  expect(onlyCopy({ git: false, inside: ['a', 'b', 'c'] })).toBe('git seulement dans a, b…');
  expect(onlyCopy({ git: true, lost: 'changements', unpushed: 0 })).toBe('changements');
  expect(onlyCopy({ git: true, lost: null, unpushed: null })).toBe('git sur ce PC seulement');
  expect(onlyCopy({ git: true, lost: null, unpushed: 2 })).toBe('2 commits jamais envoyés');
  expect(onlyCopy({ git: true, lost: null, unpushed: 0 })).toBeNull();
});

it('question : le définitif n’est offert que si rien ne s’y oppose', () => {
  const q = (o: object) => removeQuestion({ name: 'x', shown: '~/x', size: '2 Go', guard: null, risks: [], unchecked: false, ...o });
  expect(q({})).toMatchObject({ permanent: true, detail: expect.stringMatching(/^~\/x — 2 Go[\s\S]*restaurer[\s\S]*sans retour/) });
  expect(q({ guard: { caution: 'Réglages.' } })).toMatchObject({ permanent: false, detail: expect.stringContaining('Réglages.') });
  expect(q({ risks: [{ label: '~/x', why: 'pas de git' }] })).toMatchObject({ permanent: false, detail: expect.stringContaining('• ~/x : pas de git') });
  expect(q({ unchecked: true })).toMatchObject({ permanent: false, detail: expect.not.stringContaining('définitivement') });
});

it('arbre corrigé après un retrait : tailles des parents, petits éléments, corbeille ; dossier absent → le plus proche', () => {
  const n = (path: string, sizeKB: number, children: SunNode[] = [], other?: true): SunNode => ({ name: path.split('/').pop()!, path, sizeKB, children, ...(other ? { other } : {}) });
  const tree = n(H, 100, [n(`${H}/a`, 60, [n(`${H}/a/gros`, 50), n(`${H}/a/\u0000autres`, 10, [], true)]), n(`${H}/.t`, 40, [n(`${H}/.t/files`, 5)])]);
  const t = withMoved(tree, `${H}/a/gros`, 50, `${H}/.t/files`);
  expect([t.sizeKB, t.children[0]!.sizeKB, t.children[0]!.children.length, t.children[1]!.sizeKB, t.children[1]!.children[0]!.sizeKB]).toEqual([100, 10, 1, 90, 55]);
  const small = withMoved(tree, `${H}/a/petit`, 4);
  expect([small.sizeKB, small.children[0]!.children[1]!.sizeKB, small.children[1]!.sizeKB]).toEqual([96, 6, 40]);
  expect(nearestNode(tree, `${H}/a/petit/dedans`).path).toBe(`${H}/a`);
  // corbeille vide, donc sans segment : elle en reçoit un
  const first = withMoved(n(H, 60, [n(`${H}/a`, 60, [n(`${H}/a/gros`, 50)])]), `${H}/a/gros`, 50, `${H}/.t/files`);
  expect(first).toMatchObject({ sizeKB: 60, children: [{ sizeKB: 10 }, { name: '.t', sizeKB: 50, children: [{ path: `${H}/.t/files`, sizeKB: 50, children: [] }] }] });
});
