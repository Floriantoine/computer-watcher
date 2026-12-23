import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HistoryEntry } from '../../../core/packages/history';
import type { RunSummary } from '../../../core/packages/types';
import { fakeCheck } from '../../../main/packagesFake';
import { badgeCount, defaultOff, defaultSolutions, entryCounts, entryTitle, formatDays, formatElapsed, monthLabel, requestFor, requestForOne, selection, snapshotText, summaryTitle, undecided } from '../packages';
import { MonthBars } from './PackagesHistory';
import { PackagesPage, PackagesSummary } from './PackagesPage';
import { NAV_TABS } from './TopNav';

const check = fakeCheck(Date.now());
const summary = (x: Partial<RunSummary> = {}): RunSummary => ({
  at: 1, durationMs: 65_000, outcome: 'done', results: [{ source: 'pacman', ok: ['a', 'b'], failed: [], skipped: null }], removed: [], fixes: [], reboot: false, pacnew: [], snapshot: null, downloadedKB: 0, message: null, logPath: '/j', ...x,
});

describe('demandes', () => {
  it('tout, sauf les paquets AUR inutilisés ; blocage résolu d’office', () => {
    const off = defaultOff(check);
    expect([...off]).toEqual(['gcc14-libs']);
    const r = requestFor(check, 'all', off, defaultSolutions(check));
    expect(r).toMatchObject({ pacman: 'all', aur: ['argagg', 'visual-studio-code-bin', 'tidal-hifi'], solutions: { 'lib32-audit': 'remove' }, snapshot: true });
    expect(selection(check, off).count).toBe(30);
    expect(badgeCount(check)).toBe(30);
    expect(undecided(check, {}).map((b) => b.pkg)).toEqual(['lib32-audit']);
  });
  it('une section, un paquet', () => {
    expect(requestFor(check, 'aur', new Set(['argagg', 'gcc14-libs']), {}, false)).toEqual({ pacman: [], aur: ['visual-studio-code-bin', 'tidal-hifi'], flatpak: [], solutions: {}, snapshot: false });
    expect(requestForOne('pacman', 'vim')).toMatchObject({ pacman: ['vim'], aur: [], flatpak: [] });
  });
});

describe('page', () => {
  it('cinquième onglet', () => expect(NAV_TABS[4].id).toBe('packages'));
  it('accueil : bouton unique, blocage, trois sections', () => {
    const html = renderToStaticMarkup(createElement(PackagesPage, { view: { phase: 'idle', problem: null, fixing: null, check, last: null } }));
    for (const t of ['Tout mettre à jour', 'un seul mot de passe', 'lib32-audit', 'Instantané'.toLowerCase(), 'data-source="pacman"', 'data-source="aur"', 'data-source="flatpak"']) expect(html).toContain(t);
  });
  it('instantané : choix, automatique ou impossible', () => {
    expect([check, { ...check, snapshot: { tool: 'snapper' as const, auto: true } }, { ...check, snapshot: null }].map((c) => snapshotText(c).choice)).toEqual([true, false, false]);
  });
  it('bilan : une raison commune n’est dite qu’une fois', () => {
    const failed = Array.from({ length: 40 }, (_, i) => ({ name: `p${i}`, reason: 'Disque plein.' }));
    const html = renderToStaticMarkup(createElement(PackagesSummary, { s: summary({ outcome: 'failed', results: [{ source: 'pacman', ok: [], failed, skipped: null }] }), onClose: () => {} }));
    expect(html.match(/Disque plein\./g)).toHaveLength(1);
    expect(html).toContain('et 35 autres');
  });
  it('barres par mois lisibles au clavier et sans couleur', () => {
    const html = renderToStaticMarkup(createElement(MonthBars, { months: [{ key: '2026-11', updated: 0 }, { key: '2026-12', updated: 692 }] }));
    expect(html).toContain('décembre 2026 : 692 paquets mis à jour');
  });
});

it('textes', () => {
  expect([summary(), summary({ outcome: 'cancelled', results: [] }), summary({ outcome: 'failed', results: [] })].map(summaryTitle)).toEqual(['2 éléments mis à jour', 'Mise à jour annulée', 'La mise à jour n’a pas abouti']);
  expect([formatElapsed(65_000), formatElapsed(3_725_000), formatDays(0.2), formatDays(1.5), formatDays(17.8), monthLabel('2026-12', true)]).toEqual(['1:05', '1:02:05', 'aujourd’hui', 'hier', 'il y a 17 jours', 'décembre 2026']);
  const e: HistoryEntry = { at: 0, kind: 'other', updated: [], installed: [{ name: 'a', from: null, to: '1' }], removed: [], failed: [], fixes: [], snapshot: null, durationMs: null, outcome: null };
  expect([entryTitle(e), entryCounts(e), entryTitle({ ...e, kind: 'full' })]).toEqual(['Installation', '1 installé', 'Mise à jour complète']);
});
