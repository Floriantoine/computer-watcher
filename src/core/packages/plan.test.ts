import { describe, expect, it } from 'vitest';
import { buildPlan, dropConfirmation, isPackagesRequest, needsRoot, planConfirmation } from './plan';
import type { Blocker, PackagesCheck, PackagesRequest, PkgUpdate } from './types';

const u = (name: string, x: Partial<PkgUpdate> = {}): PkgUpdate => ({ id: name, name, label: name, from: '1', to: '2', sizeKB: 1, repo: 'extra', ...x });
const blocker: Blocker = {
  pkg: 'lib32-audit', needs: ['audit=4.2.1'], causes: ['audit (4.2.2-1)'],
  solutions: [{ kind: 'remove', packages: ['lib32-pam', 'lib32-audit'], targets: ['lib32-audit'], harmless: true }, { kind: 'bridge', packages: ['lib32-audit'], targets: [], harmless: true }],
};
const check = (x: Partial<PackagesCheck> = {}): PackagesCheck => ({
  at: 0, helper: 'yay',
  sources: {
    pacman: { source: 'pacman', unavailable: null, error: null, updates: [u('audit'), u('vim')] },
    aur: { source: 'aur', unavailable: null, error: null, updates: [u('lib32-audit'), u('argagg'), u('gcc14-libs', { heavy: true })] },
    flatpak: { source: 'flatpak', unavailable: null, error: null, updates: [u('user:app/a/b/c', { installation: 'user' })] },
  },
  preflight: { ok: true, packages: 2, downloadKB: 2, blockers: [blocker], problem: null }, snapshot: { tool: 'timeshift', auto: false }, ...x,
});
const req = (x: Partial<PackagesRequest> = {}): PackagesRequest => ({ pacman: [], aur: [], flatpak: [], solutions: {}, snapshot: true, ...x });
const plan = (r: PackagesRequest, c = check()) => {
  const b = buildPlan(r, c);
  if (!b.ok) throw new Error(b.error);
  return b.plan;
};

describe('buildPlan', () => {
  it('résout les blocages d’office et ne recompile pas un paquet retiré', () => {
    const p = plan(req({ pacman: 'all', aur: ['lib32-audit', 'argagg'] }));
    expect(p).toMatchObject({ system: true, assume: ['audit=4.2.1'], removeTargets: ['lib32-audit'], removed: ['lib32-pam', 'lib32-audit'] });
    expect(p.aur.map((x) => x.name)).toEqual(['argagg']);
  });
  it('garder le paquet : sa mise à jour AUR est ajoutée', () => {
    const p = plan(req({ pacman: 'all', solutions: { 'lib32-audit': 'bridge' } }));
    expect([p.removed, p.aur.map((x) => x.name)]).toEqual([[], ['lib32-audit']]);
  });
  it('refuse un identifiant inconnu, un blocage insoluble, un problème de pacman', () => {
    expect(buildPlan(req({ aur: ['inconnu'] }), check()).ok).toBe(false);
    const c = check();
    c.preflight!.blockers = [{ ...blocker, solutions: [{ ...blocker.solutions[0]!, harmless: false }] }];
    expect(buildPlan(req({ pacman: 'all' }), c)).toEqual({ ok: false, error: expect.stringContaining('lib32-audit') });
    expect(buildPlan(req({ pacman: 'all', solutions: { 'lib32-audit': 'remove' } }), c).ok).toBe(true);
    c.preflight!.problem = 'x';
    expect(buildPlan(req({ pacman: 'all' }), c).ok).toBe(false);
  });
  it('un paquet officiel seul : pas de -Syu, avertissement de mise à jour partielle', () => {
    const p = plan(req({ pacman: ['vim'] }));
    expect(p.system).toBe(false);
    expect(planConfirmation(p)).toMatchObject({ message: 'Mettre à jour vim ?', detail: expect.stringContaining('partielle') });
  });
  it('mot de passe : seulement si nécessaire', () => {
    expect(needsRoot(plan(req({ flatpak: ['user:app/a/b/c'] })))).toBe(false);
    expect(needsRoot(plan(req({ aur: ['argagg'] })))).toBe(true);
  });
  it('la confirmation annonce retraits, compilations longues et mot de passe unique', () => {
    const { detail } = planConfirmation(plan(req({ pacman: 'all', aur: ['gcc14-libs'] })));
    for (const t of ['lib32-pam, lib32-audit', 'plusieurs heures : gcc14-libs', 'une seule fois']) expect(detail).toContain(t);
  });
});

it('isPackagesRequest refuse tout ce qui n’a pas la forme attendue', () => {
  expect(isPackagesRequest(req({ pacman: 'all', solutions: { a: 'remove' } }))).toBe(true);
  for (const bad of [null, [], {}, req({ pacman: 'tout' as never }), req({ aur: [1] as never }), req({ solutions: { a: 'x' as never } }), req({ solutions: { '-x': 'remove' } })]) expect(isPackagesRequest(bad)).toBe(false);
});

it('retrait : tout ce qui part est écrit', () => {
  const c = dropConfirmation({ targets: ['webkit2gtk', 'argagg'], packages: ['webkit2gtk', 'libsoup', 'argagg'].map((name) => ({ name, sizeKB: 1 })) }, '144 Mo');
  expect(c.message).toBe('Retirer 3 paquets ?');
  expect(c.detail).toMatch(/s’en sert : webkit2gtk, argagg\.[\s\S]*qu’à eux : libsoup\.[\s\S]*144 Mo[\s\S]*une seule fois/);
  expect(dropConfirmation({ targets: ['argagg'], packages: [{ name: 'argagg', sizeKB: 1 }] }, '4 Mo')).toMatchObject({ message: 'Retirer argagg ?', detail: expect.not.stringContaining('Partent') });
});
