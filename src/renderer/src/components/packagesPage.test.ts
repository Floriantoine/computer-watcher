import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HistoryEntry } from '../../../core/packages/history';
import type { RunSummary } from '../../../core/packages/types';
import { fakeCheck, fakeKernels } from '../../../main/packagesFake';
import { badgeCount, defaultOff, defaultSolutions, entryCounts, entryTitle, formatDays, formatElapsed, heroText, laneStep, measureText, monthLabel, quietText, requestFor, requestForOne, selection, snapshotText, summaryTitle, undecided, versionText } from '../packages';
import { MonthBars } from './PackagesHistory';
import { PackagesPage, PackagesSummary } from './PackagesPage';
import { configItems, depsItems, libsItems } from '../../../core/packages/health';
import { PackagesHealth } from './PackagesHealth';
import { PackagesKernels } from './PackagesKernels';
import { PackagesSteps } from './PackagesShow';
import { NAV_TABS } from './TopNav';

const check = fakeCheck(Date.now());
const summary = (x: Partial<RunSummary> = {}): RunSummary => ({
  at: 1, durationMs: 65_000, outcome: 'done', results: [{ source: 'pacman', ok: ['a', 'b'], failed: [], skipped: null }], removed: [], fixes: [], reboot: false, warnings: [], pacnew: [], snapshot: null, downloadedKB: 0, message: null, logPath: '/j', ...x,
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
    const html = renderToStaticMarkup(createElement(PackagesPage, { view: { phase: 'idle', problem: null, fixing: null, check, last: null, health: null, kernels: null } }));
    for (const t of ['Tout mettre à jour', 'un seul mot de passe', 'lib32-audit', 'Instantané'.toLowerCase(), 'data-source="pacman"', 'data-source="aur"', 'data-source="flatpak"']) expect(html).toContain(t);
  });
  it('seulement des paquets inutilisés : « à jour », et un bouton pour tout cocher plutôt qu’un bouton mort', () => {
    const only = (keep: (u: { orphan?: boolean }) => boolean) => ({
      ...check, preflight: null, sources: Object.fromEntries(Object.entries(check.sources).map(([k, s]) => [k, { ...s, updates: s.updates.filter(keep) }])) as typeof check.sources,
    });
    const unused = only((u) => !!u.orphan);
    expect(heroText(unused, 0)).toMatchObject({ title: 'Tout ce qui te sert est à jour', done: true });
    const html = renderToStaticMarkup(createElement(PackagesPage, { view: { phase: 'idle', problem: null, fixing: null, check: unused, last: null, health: null, kernels: null } }));
    expect(html).toContain('data-testid="packages-pick-all"');
    expect(html).toMatch(/data-testid="packages-unused"[\s\S]*gcc14-libs est inutilisé[\s\S]*plus aucun paquet ne s’en sert[\s\S]*data-testid="packages-drop"/);
    expect(html.match(/aria-label="Retirer /g)).toHaveLength(1);
    expect(html).not.toContain('data-testid="packages-run-all"');
    expect(heroText(unused, 1)).toEqual({ title: 'mise à jour prête', hint: null, done: false });
    expect(heroText(check, 0)).toMatchObject({ title: 'Rien de coché', done: false });
    expect(heroText(only(() => false), 0).title).toBe('Tout est à jour');
  });
  it('noyaux : celui en marche sans case, rien de coché d’office, module absent signalé, secours expliqué', () => {
    const html = (installed: string[]) => renderToStaticMarkup(createElement(PackagesKernels, { report: fakeKernels(installed, 1), phase: 'idle', onApply: () => {} }));
    const two = html(['linux73', 'linux618']);
    expect(two).toMatch(/linux73 7\.3\.9-1 est en marche[\s\S]*Rien de coché/);
    const row = (id: string) => two.match(new RegExp(`<li[^>]*data-id="${id}"[\\s\\S]*?</li>`))![0];
    expect(row('linux73')).not.toContain('checkbox');
    expect(row('linux618')).toMatch(/longue durée[\s\S]*en-têtes, virtualbox-host-modules[\s\S]*checkbox[\s\S]*Retirer/);
    expect(row('linux74')).toMatch(/version d’essai[\s\S]*Installer/);
    expect(row('linux66-rt')).toContain('Pas offert pour ce noyau : virtualbox-host-modules');
    expect(two).not.toContain('checked');
    expect(two).toMatch(/Garde toujours un deuxième noyau[\s\S]*Échap/);
    expect(html(['linux73'])).toContain('Tu n’as qu’un seul noyau');
    expect(html([])).toContain('Aucun noyau géré par pacman');
  });
  it('bilan d’un changement de noyau : ce qui a changé, et quand s’en servir', () => {
    const s = (kernels: RunSummary['kernels'], outcome: RunSummary['outcome'] = 'done') => summary({ kernels, outcome });
    expect(summaryTitle(s({ added: ['linux612'], dropped: ['linux618'] }))).toBe('linux612 installé, linux618 retiré');
    expect(summaryTitle(s({ added: ['linux612'], dropped: [] }, 'partial'))).toBe('linux612 installé, mais tout n’a pas été fait');
    expect(summaryTitle(s({ added: [], dropped: [] }, 'cancelled'))).toBe('Changement de noyau annulé');
    expect(summaryTitle(s({ added: [], dropped: [] }, 'failed'))).toContain('n’a pas abouti');
    expect(renderToStaticMarkup(createElement(PackagesSummary, { s: s({ added: ['linux612'], dropped: [] }), onClose: () => {} }))).toContain('Redémarre quand tu peux pour te servir de linux612');
  });
  it('santé : réparation sûre cochée, retrait jamais, rappel de configuration non compté', () => {
    const html = (items: ReturnType<typeof configItems>) => renderToStaticMarkup(createElement(PackagesHealth, { report: { at: 1, checked: { packages: 1768, foreign: 45, services: true }, skipped: [], items }, phase: 'idle', onRepair: () => {} }));
    const sick = html([...depsItems("missing 'libei' dependency for 'kwin'"), ...libsItems([{ name: 'khotkeys', missing: ['liba.so.5'], required: false, explicit: true, hasUpdate: false }]), ...configItems(['/etc/a.pacnew'])]);
    expect(sick).toMatch(/data-count="2"[\s\S]*Réparer la sélection \(1\)/);
    expect(sick).toMatch(/checked=""\/> Installer[\s\S]*type="checkbox"\/> Retirer/);
    const fine = html(configItems(['/etc/a.pacnew']));
    expect(fine).toContain('Aucun problème trouvé');
    expect(fine).not.toContain('packages-repair');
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
  it('sous-étapes : mesure et durée sur l’étape active, étapes sans objet dites en texte', () => {
    const steps = [{ label: 'Sources', state: 'done' as const }, { label: 'Compilation', state: 'active' as const }, { label: 'Tests', state: 'skipped' as const }];
    const html = (measure: Parameters<typeof measureText>[0] | null) => renderToStaticMarkup(createElement(PackagesSteps, { sub: { steps, measure, since: 1000 }, source: 'aur', now: 23_000 }));
    expect(html({ done: 97, total: 118, unit: 'n' })).toMatch(/aria-current="step"[\s\S]*width:82\.2[\s\S]*97 \/ 118 · 0:22[\s\S]*sans objet/);
    expect(html(null)).toMatch(/is-active is-blind[\s\S]*0:22/);
  });
  it('avertissement dans le bilan, rassurant quand il l’est', () => {
    const html = (calm: boolean) => renderToStaticMarkup(createElement(PackagesSummary, { s: summary({ warnings: [{ title: 'Image créée sans x', detail: 'd', calm }] }), onClose: () => {} }));
    expect(html(true)).toContain('(sans danger)');
    expect(html(false)).toMatch(/pk-why[\s\S]*Image créée sans x/);
  });
  it('barres par mois lisibles au clavier et sans couleur', () => {
    const html = renderToStaticMarkup(createElement(MonthBars, { months: [{ key: '2026-11', updated: 0 }, { key: '2026-12', updated: 692 }] }));
    expect(html).toContain('décembre 2026 : 692 paquets mis à jour');
  });
});

it('signe de vie, mesures, rang et versions', () => {
  const at = (heardAt: number, activeAt: number | null) => quietText({ heardAt, activeAt }, 300_000);
  expect([at(290_000, 0), at(120_000, 299_000), at(120_000, 200_000), at(0, null)]).toEqual([
    null, { text: 'toujours au travail, sans message depuis 3:00', stuck: false }, { text: 'aucune activité depuis 1:40', stuck: true }, null,
  ]);
  expect([measureText({ done: 50, total: 100, unit: '%' }), measureText({ done: 3, total: 8, unit: 'n' })]).toEqual(['50 %', '3 / 8']);
  const lane = { source: 'aur' as const, state: 'running' as const, total: 14, done: 0, failed: 0, fraction: 0, step: 'Compilation', position: { index: 3, total: 14 } };
  expect([laneStep(lane), laneStep({ ...lane, position: null }), laneStep({ ...lane, state: 'done', step: 'Terminé' })]).toEqual(['Compilation · paquet 3 sur 14', 'Compilation', 'Terminé']);
  expect([versionText('1', '2'), versionText('2.4.1', '2.4.1'), versionText(null, null), versionText(null, '3')]).toEqual(['1 → 2', '2.4.1 nouvelle révision', 'nouvelle révision', '? → 3']);
});

it('textes', () => {
  expect([summary(), summary({ outcome: 'cancelled', results: [] }), summary({ outcome: 'failed', results: [] })].map(summaryTitle)).toEqual(['2 éléments mis à jour', 'Mise à jour annulée', 'La mise à jour n’a pas abouti']);
  expect([formatElapsed(65_000), formatElapsed(3_725_000), formatDays(0.2), formatDays(1.5), formatDays(17.8), monthLabel('2026-12', true)]).toEqual(['1:05', '1:02:05', 'aujourd’hui', 'hier', 'il y a 17 jours', 'décembre 2026']);
  const e: HistoryEntry = { at: 0, kind: 'other', updated: [], installed: [{ name: 'a', from: null, to: '1' }], removed: [], failed: [], fixes: [], snapshot: null, durationMs: null, outcome: null };
  expect([entryTitle(e), entryCounts(e), entryTitle({ ...e, kind: 'full' })]).toEqual(['Installation', '1 installé', 'Mise à jour complète']);
  const k: HistoryEntry = { ...e, kind: 'app', outcome: 'done', installed: [{ name: 'linux612', from: null, to: '1' }] };
  expect([entryTitle(k), entryTitle({ ...k, updated: [{ name: 'vim', from: '1', to: '2' }] })]).toEqual(['Changement de noyau depuis cette page', 'Mise à jour depuis cette page']);
});
