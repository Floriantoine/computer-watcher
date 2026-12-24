import { describe, expect, it } from 'vitest';
import type { PkgSource, PkgUpdate, SourceState } from './types';
import { shouldAnnounce, updatesDetail, updatesText, type UpdatesDetail } from './updates';

const u = (name: string, to = '2', x: Partial<PkgUpdate> = {}): PkgUpdate => ({ id: name, name, label: name, from: '1', to, sizeKB: null, repo: null, ...x });
const src = (o: Partial<Record<PkgSource, Partial<SourceState>>>) => Object.fromEntries((['pacman', 'aur', 'flatpak'] as const).map((source) => [source, { source, unavailable: null, error: null, updates: [], ...o[source] }])) as Record<PkgSource, SourceState>;

describe('ce qui attend', () => {
  it('comme « Tout mettre à jour » : sans les paquets inutilisés ; noyaux nommés', () => {
    expect(updatesDetail(src({ pacman: { updates: [u('linux73', '7.3.10'), u('vim')] }, aur: { updates: [u('a'), u('vieux', '2', { orphan: true })] } }), new Set(['linux73', 'linux618'])))
      .toEqual({ total: 3, pacman: 2, aur: 1, flatpak: 0, kernels: ['linux73'], keys: ['linux73 7.3.10', 'vim 2', 'a 2'] });
  });
  it('vérification incomplète : aucune conclusion ; une source en panne ne cache pas les autres', () => {
    expect(updatesDetail(src({ pacman: { error: 'réseau' }, aur: { updates: [u('a')] } }), new Set())).toBeNull();
    expect(updatesDetail(src({ aur: { error: 'réseau' } }), new Set())).toBeNull();
    expect(updatesDetail(src({ pacman: { updates: [u('vim')] }, aur: { error: 'réseau' } }), new Set())).toMatchObject({ total: 1 });
    expect(updatesDetail(src({}), new Set())).toMatchObject({ total: 0, keys: [] });
  });
});

describe('quand annoncer', () => {
  const H = 3600_000;
  const now = 1_000 * 24 * H;
  const found = (...keys: string[]) => ({ total: keys.length, keys }) as UpdatesDetail;
  it.each<[string, string[], { h: number; keys: string[] } | null, number | null, boolean]>([
    ['première fois', ['a 2'], null, null, true],
    ['rien en attente', [], null, null, false],
    ['déjà annoncé il y a moins d’un jour, même avec du neuf', ['a 2', 'b 2'], { h: 5, keys: ['a 2'] }, null, false],
    ['du neuf le lendemain', ['a 2', 'b 2'], { h: 25, keys: ['a 2'] }, null, true],
    ['nouvelle version du même paquet', ['a 3'], { h: 25, keys: ['a 2'] }, null, true],
    ['rien de neuf : silence', ['a 2'], { h: 72, keys: ['a 2', 'b 2'] }, null, false],
    ['rien de neuf depuis une semaine : rappel', ['a 2'], { h: 7 * 24, keys: ['a 2'] }, null, true],
    ['mise à jour faite aujourd’hui', ['a 2'], null, 3, false],
    ['mise à jour faite avant-hier', ['a 2'], null, 48, true],
  ])('%s', (_n, keys, last, run, yes) => expect(shouldAnnounce(found(...keys), last && { at: now - last.h * H, keys: last.keys }, run === null ? null : now - run * H, now)).toBe(yes));
  it('horloge reculée : pas de silence sans fin', () => expect(shouldAnnounce(found('a 2'), { at: now + 90 * 24 * H, keys: ['a 2'] }, now + 90 * 24 * H, now)).toBe(true));
});

it('texte : nombres par source, noyau nommé ; détail illisible → texte général', () => {
  expect(updatesText({ total: 12, pacman: 8, aur: 3, flatpak: 1, kernels: ['linux73'] })).toEqual({ title: '12 mises à jour disponibles', body: 'Système : 8, dont le noyau linux73 · AUR : 3 · Flatpak : 1.' });
  expect(updatesText({ total: 1, flatpak: 1 })).toEqual({ title: '1 mise à jour disponible', body: 'Flatpak : 1.' });
  for (const d of [{}, { total: 'x' }, { total: -3 }]) expect(updatesText(d).title).toBe('Mises à jour disponibles');
});
