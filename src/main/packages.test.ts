import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Preflight, RunSummary } from '../core/packages/types';
import { createPackages, helperArgs, splitByRecipe, type PackagesDeps } from './packages';
import { parseElevated, startElevator } from './packagesElevate';
import { fakeCheck, fakeDeps } from './packagesFake';
import type { RootSession } from './packagesSession';

/** Dépendances du mode simulé, sans attente, avec tout ce qui est observé. */
function setup(x: Partial<PackagesDeps> = {}) {
  const seen = { opened: 0, confirmed: 0, fixing: [] as string[], questions: [] as string[], summary: null as RunSummary | null };
  let end!: (s: RunSummary) => void;
  const done = new Promise<RunSummary>((r) => (end = r));
  const none = () => {
    throw new Error('non simulé');
  };
  let asked: unknown = null;
  const base: PackagesDeps = {
    check: none, simulate: none, installed: none, openSession: none, elevator: none, helper: () => null, runUser: none, flatpak: '/usr/bin/flatpak', mirrorTool: () => null, kernelGone: () => false, activity: () => null, seenBeforeBoot: async () => null,
    kernels: none, kernelPlan: none, confirmKernels: async () => (seen.confirmed++, true), examine: none, confirmRepair: async () => (seen.confirmed++, true), dropPlan: none, confirmDrop: async () => (seen.confirmed++, true), confirm: async () => (seen.confirmed++, true), log: { path: '/journal', open() {}, write() {}, close() {} }, now: Date.now, sleep: async () => {},
    onView: (v) => {
      if (v.fixing) seen.fixing.push(v.fixing);
      // une même question peut être republiée (examen de santé terminé entre-temps)
      const again = v.problem === asked;
      asked = v.problem;
      if (v.problem && !again) {
        seen.questions.push(v.problem.remedy!.id);
        setTimeout(() => pk.answer(false), 0);
      }
    },
    onProgress() {}, onLines() {}, onDone: end,
  };
  const fake = fakeDeps(base, 1000);
  const open = fake.openSession;
  const pk = createPackages({ ...fake, openSession: async (s) => (seen.opened++, open(s)), ...x });
  return { pk, seen, done };
}
const everything = { pacman: 'all', aur: ['argagg', 'visual-studio-code-bin', 'tidal-hifi'], flatpak: fakeCheck(0).sources.flatpak.updates.map((u) => u.id), solutions: {}, snapshot: true };

describe('retirer les paquets inutilisés', () => {
  it('une confirmation, un mot de passe, dépendances comprises, et la liste se rafraîchit', async () => {
    const { pk, seen } = setup();
    await pk.refresh();
    expect(await pk.drop(['gcc14-libs'])).toEqual({ done: true, removed: ['gcc14-libs', 'libmpc'], sizeKB: 135_000 });
    expect([seen.confirmed, seen.opened, pk.busy()]).toEqual([1, 1, false]);
    expect((await pk.refresh()).sources.aur.updates.map((u) => u.name)).not.toContain('gcc14-libs');
  });
  it('jamais un paquet qui sert, ni un identifiant inconnu ; refus et échecs expliqués, rien de lancé', async () => {
    const { pk, seen } = setup();
    expect((await pk.drop(['gcc14-libs'])).done).toBe(false); // aucune vérification
    await pk.refresh();
    for (const ids of [['argagg'], ['gcc14-libs', 'tidal-hifi'], ['vim'], ['absent']]) expect(await pk.drop(ids)).toEqual({ done: false, message: expect.stringContaining('actualise') });
    await expect(pk.drop([])).rejects.toThrow('refusée');
    await expect(pk.drop('gcc14-libs')).rejects.toThrow('refusée');
    expect([seen.confirmed, seen.opened]).toEqual([0, 0]);
    const no = setup({ confirmDrop: async () => false });
    await no.pk.refresh();
    expect(await no.pk.drop(['gcc14-libs'])).toEqual({ done: false, message: null });
    expect(no.seen.opened).toBe(0);
    const vital = setup({ dropPlan: async () => 'emporterait systemd' });
    await vital.pk.refresh();
    expect(await vital.pk.drop(['gcc14-libs'])).toEqual({ done: false, message: 'emporterait systemd' });
    expect([vital.seen.confirmed, vital.pk.busy()]).toEqual([0, false]);
  });
  it('pacman refuse : son message, et rien n’est annoncé comme retiré', async () => {
    const run = async (_v: string, _a: unknown, on: { line?: (l: string) => void } = {}) => (on.line?.('error: failed to prepare transaction (could not satisfy dependencies)'), 71);
    const { pk } = setup({ openSession: async () => ({ ok: true, session: { alive: () => true, end() {}, cancel() {}, run } as unknown as RootSession }) });
    await pk.refresh();
    expect(await pk.drop(['gcc14-libs'])).toEqual({ done: false, message: expect.stringMatching(/Rien n’a été retiré.*could not satisfy/) });
  });
});

describe('santé', () => {
  const ready = async (x: Partial<PackagesDeps> = {}) => {
    const s = setup(x);
    await s.pk.refresh();
    await vi.waitFor(() => expect(s.pk.view().health).not.toBeNull());
    return s;
  };
  it('examinée après chaque vérification ; réparation en une confirmation et un mot de passe, revérifiée', async () => {
    const { pk, seen } = await ready();
    expect(await pk.repair(['deps:libei', 'libs:khotkeys'])).toEqual({ done: true, fixed: 2, message: null });
    expect([seen.confirmed, seen.opened, pk.busy()]).toEqual([1, 1, false]);
    expect(pk.view().health!.items.map((i) => i.kind)).not.toContain('deps');
  });
  it('refuse ce qui n’est pas réparable d’ici, un identifiant inconnu, une demande mal formée', async () => {
    const { pk, seen } = await ready();
    for (const id of ['service:mongodb.service', 'config', 'libs:tidal-hifi', 'deps:absent']) expect(await pk.repair([id])).toMatchObject({ done: false, fixed: 0 });
    await expect(pk.repair([])).rejects.toThrow('refusée');
    expect([seen.confirmed, seen.opened]).toEqual([0, 0]);
  });
  it('jamais annoncé réparé si l’examen suivant retrouve le problème', async () => {
    const run = async (_v: string, _a: unknown, on: { line?: (l: string) => void } = {}) => (on.line?.('error: target not found: libei'), 71);
    const { pk } = await ready({ openSession: async () => ({ ok: true, session: { alive: () => true, end() {}, cancel() {}, run } as unknown as RootSession }) });
    expect(await pk.repair(['deps:libei'])).toEqual({ done: false, fixed: 0, message: expect.stringContaining('target not found') });
  });
  it('examen en échec : la page reste utilisable', async () => {
    const { pk } = setup({ examine: async () => { throw new Error('illisible'); } });
    await pk.refresh();
    expect(pk.view()).toMatchObject({ phase: 'idle', health: null });
  });
});

describe('noyaux', () => {
  const ready = async (x: Partial<PackagesDeps> = {}) => {
    const s = setup(x);
    await s.pk.refresh();
    await vi.waitFor(() => expect(s.pk.view().kernels).not.toBeNull());
    return s;
  };
  const trio = (k: string) => [k, `${k}-headers`, `${k}-virtualbox-host-modules`].join(',');
  it('installer et retirer : une confirmation, un mot de passe, puis le relevé suit', async () => {
    const { pk, seen, done } = await ready();
    expect(await pk.changeKernels(['linux612'], ['linux618'])).toEqual({ started: true });
    const s = await done;
    expect([seen.confirmed, seen.opened, s.outcome]).toEqual([1, 1, 'done']);
    expect(s.kernels).toEqual({ added: ['linux612'], dropped: ['linux618'] });
    expect(s.removed).toEqual(trio('linux618').split(','));
    await vi.waitFor(() => expect(pk.view().kernels!.installed.map((k) => k.pkg)).toEqual(['linux73', 'linux612']));
  });
  it('un seul ordre pour le tout ; retrait seul : aucun téléchargement', async () => {
    const s = scripted({});
    const a = await ready({ openSession: s.openSession });
    await a.pk.changeKernels(['linux612'], ['linux618']);
    await a.done;
    const b = await ready({ openSession: s.openSession });
    await b.pk.changeKernels([], ['linux618']);
    expect((await b.done).outcome).toBe('done');
    expect(s.calls).toEqual([`kernels ${trio('linux612')} ${trio('linux618')}`, `kernels - ${trio('linux618')}`]);
  });
  it('jamais le noyau en marche, ni un nom inconnu ; refus et simulation impossible : rien de lancé', async () => {
    const { pk, seen } = await ready();
    expect(await pk.changeKernels([], ['linux73'])).toEqual({ started: false, message: expect.stringContaining('en marche') });
    expect(await pk.changeKernels(['absent'], [])).toEqual({ started: false, message: expect.stringContaining('actualise') });
    await expect(pk.changeKernels([], [])).rejects.toThrow('refusée');
    await expect(pk.changeKernels('linux612', [])).rejects.toThrow('refusée');
    expect([seen.confirmed, seen.opened, pk.busy()]).toEqual([0, 0, false]);
    const no = await ready({ confirmKernels: async () => false });
    expect(await no.pk.changeKernels(['linux612'], [])).toEqual({ started: false, message: null });
    const sim = await ready({ kernelPlan: async () => 'pacman refuserait' });
    expect(await sim.pk.changeKernels(['linux612'], [])).toEqual({ started: false, message: 'pacman refuserait' });
    expect([no.seen.opened, sim.seen.opened, sim.seen.confirmed, sim.pk.busy()]).toEqual([0, 0, 0, false]);
  });
  it('image de démarrage absente : annoncé comme défait, l’ancien noyau gardé, jamais retenté', async () => {
    const s = scripted({ kernels: [[73, 'error: aucune image de démarrage pour linux612']] });
    const { pk, done } = await ready({ openSession: s.openSession });
    await pk.changeKernels(['linux612'], ['linux618']);
    const r = await done;
    expect(r).toMatchObject({ outcome: 'failed', kernels: { added: [], dropped: [] }, removed: [] });
    expect(r.results[0]!.failed).toEqual([{ name: 'linux612', reason: expect.stringMatching(/retiré aussitôt.*comme avant/) }, { name: 'linux618', reason: expect.stringContaining('Gardé') }]);
    expect(s.calls).toHaveLength(1);
  });
  it('retrait seul en échec : jamais annoncé comme fait', async () => {
    const s = scripted({ kernels: [[66, 'error: le noyau en marche n’a plus ses fichiers']] });
    const { pk, done } = await ready({ openSession: s.openSession });
    await pk.changeKernels([], ['linux618']);
    const r = await done;
    expect([r.outcome, r.kernels, r.removed]).toEqual(['failed', { added: [], dropped: [] }, []]);
    expect(r.results[0]!.failed[0]!.reason).toContain('plus ses fichiers');
  });
  it('téléchargement coupé : repris d’office', async () => {
    const s = scripted({ kernels: [[70, 'error: failed retrieving file'], [0, '']] });
    const { pk, done } = await ready({ openSession: s.openSession });
    await pk.changeKernels(['linux612'], []);
    expect(await done).toMatchObject({ outcome: 'done', fixes: [{ label: 'Réessayer', ok: true }] });
  });
});

describe('tout mettre à jour', () => {
  it('une confirmation, une authentification, erreurs corrigées d’office, question posée seulement pour la clé', async () => {
    const { pk, seen, done } = setup();
    await pk.refresh();
    expect(await pk.run(everything)).toEqual({ started: true });
    const s = await done;
    expect([seen.confirmed, seen.opened]).toEqual([1, 1]);
    expect(seen.questions).toEqual(['import-key']);
    expect(s.fixes.map((f) => [f.source, f.label, f.auto, f.ok])).toEqual([['pacman', 'Réessayer', true, true], ['aur', 'Installer sans les tests', true, true]]);
    expect(s.outcome).toBe('partial');
    expect(Object.fromEntries(s.results.map((r) => [r.source, [r.ok.length, r.failed.map((f) => f.name)]]))).toEqual({ pacman: [24, []], aur: [2, ['tidal-hifi']], flatpak: [3, []] });
    expect(s.removed).toEqual(['lib32-libcap', 'lib32-pam', 'lib32-audit']);
    expect(s.reboot).toBe(true);
    expect(s.warnings).toEqual([expect.objectContaining({ title: 'Image de démarrage créée sans crc32c_intel', calm: true })]);
    expect(s.snapshot).toBe('2026-12-23_10-00-00');
  });

  it('refus de la confirmation ou du mot de passe : rien n’est lancé', async () => {
    const a = setup({ confirm: async () => false });
    await a.pk.refresh();
    expect(await a.pk.run(everything)).toEqual({ started: false, message: null });
    expect(a.seen.opened).toBe(0);
    const b = setup({ openSession: async () => ({ ok: false, cancelled: true, message: 'Annulé' }) });
    await b.pk.refresh();
    expect(await b.pk.run(everything)).toEqual({ started: false, message: 'Annulé' });
    expect(b.pk.busy()).toBe(false);
  });

  it('refuse sans vérification, en double, ou une demande mal formée', async () => {
    const { pk, done } = setup();
    expect((await pk.run(everything)).started).toBe(false);
    await pk.refresh();
    const [a, b] = await Promise.all([pk.run(everything), pk.run(everything)]);
    expect([a.started, b.started]).toEqual([true, false]);
    await expect(pk.run({ pacman: 'all' })).rejects.toThrow('refusée');
    await done;
  });
});

/** Session dont chaque ordre rend le prochain code prévu, avec la sortie qui va avec. */
const scripted = (script: Record<string, [number | null, string][]>) => {
  const calls: string[] = [];
  const session: RootSession = {
    alive: () => true, cancel() {}, end() {},
    run: async (verb, args, on) => {
      calls.push(`${verb} ${args.join(' ')}`);
      const [code, text] = script[verb]?.shift() ?? [0, ''];
      for (const l of text.split('\n')) on?.line?.(l);
      return code;
    },
  };
  return { calls, openSession: async () => ({ ok: true as const, session }) };
};
const system = { pacman: 'all', aur: ['argagg'], flatpak: [], solutions: {}, snapshot: false };

describe('corrections', () => {
  it('trousseau périmé : clés mises à jour puis reprise', async () => {
    const s = scripted({ upgrade: [[71, 'error: x: signature from "Y" is unknown trust'], [0, '']] });
    const { pk, done } = setup({ openSession: s.openSession });
    await pk.refresh();
    await pk.run({ ...system, aur: [] });
    expect((await done).fixes).toMatchObject([{ label: 'Mettre à jour le trousseau', ok: true }]);
    expect(s.calls.map((c) => c.split(' ')[0])).toEqual(['upgrade', 'keyring', 'upgrade']);
  });

  it('blocage apparu depuis la vérification : nouvelle simulation, solution sans conséquence appliquée d’office', async () => {
    const s = scripted({ upgrade: [[70, ":: installing z (2) breaks dependency 'z=1' required by vieux"], [0, '']] });
    const pre: Preflight = {
      ok: true, packages: 1, downloadKB: 1, problem: null,
      blockers: [{ pkg: 'vieux', needs: ['z=1'], causes: ['z (2)'], solutions: [{ kind: 'remove', packages: ['vieux'], targets: ['vieux'], harmless: true }] }],
    };
    const { pk, seen, done } = setup({ openSession: s.openSession, simulate: async () => pre });
    await pk.refresh();
    await pk.run({ ...system, aur: [] });
    expect((await done).removed).toEqual(['vieux']);
    expect(s.calls[1]).toBe('upgrade z=1 vieux - 0 0');
    expect(seen.questions).toEqual([]);
  });

  it('fichiers sans paquet : jamais écrasés sans accord ; l’AUR est sauté si le système n’a pas abouti', async () => {
    const s = scripted({ upgrade: [[71, 'a: /usr/lib/x exists in filesystem']] });
    const { pk, seen, done } = setup({ openSession: s.openSession });
    await pk.refresh();
    await pk.run(system);
    const r = await done;
    expect(seen.questions).toEqual(['overwrite']);
    expect(s.calls).toHaveLength(1);
    expect(r.outcome).toBe('failed');
    expect(r.results.find((x) => x.source === 'aur')?.skipped).toContain('n’a pas abouti');
  });

  it('instantané impossible : question avant de continuer sans filet, puis rien si refus', async () => {
    const s = scripted({ snapshot: [[71, 'E: Disque de sauvegarde introuvable']] });
    const { pk, seen, done } = setup({ openSession: s.openSession });
    await pk.refresh();
    await pk.run({ ...system, aur: [], snapshot: true });
    expect((await done).results[0]!.failed[0]!.reason).toContain('introuvable');
    expect([seen.questions, s.calls]).toEqual([['no-snapshot'], ['snapshot timeshift']]);
  });

  it('verrou tenu ailleurs : attend, puis reprend', async () => {
    const s = scripted({ upgrade: [[65, ''], [65, ''], [0, '']] });
    const { pk, seen, done } = setup({ openSession: s.openSession });
    await pk.refresh();
    await pk.run({ ...system, aur: [] });
    expect((await done).outcome).toBe('done');
    expect(seen.fixing[0]).toContain('autre gestionnaire');
  });

  it('session perdue : échec clair, sans tourner en rond', async () => {
    const s = scripted({ upgrade: [[null, '']] });
    const { pk, done } = setup({ openSession: s.openSession });
    await pk.refresh();
    await pk.run({ ...system, aur: [] });
    expect((await done).results[0]!.failed[0]!.reason).toContain('session administrateur');
    expect(s.calls).toHaveLength(1);
  });

  it('annulation : le reste n’est pas lancé', async () => {
    const s = scripted({});
    const { pk, done } = setup({ openSession: async () => ({ ok: true, session: { ...(await s.openSession()).session, run: async () => (pk.cancel(), 75) } }) });
    await pk.refresh();
    await pk.run(everything);
    const r = await done;
    expect(r.outcome).toBe('cancelled');
    expect(r.results.map((x) => x.skipped)).toEqual(['Annulé', 'Annulé', 'Annulé']);
  });
});

describe('commandes de yay et paru', () => {
  it('sans question, avec le relais à la place de sudo', () => {
    const y = helperArgs('yay', '/d/sudo', ['a'], { nocheck: true, rebuild: false, replace: false }).join(' ');
    expect(y).toContain('--noconfirm');
    expect(y).toContain('--sudo /d/sudo');
    expect(y).toContain('--mflags --nocheck');
    expect(y.endsWith('-- a')).toBe(true);
    expect(helperArgs('paru', '/d/sudo', ['a'], { nocheck: false, rebuild: true, replace: true }).join(' ')).toMatch(/--nosudoloop --skipreview .*--mflags --cleanbuild --rebuild --useask -- a$/);
  });
  it('découpe la sortie par recette', () => {
    expect([...splitByRecipe([':: a', '==> Making package: x 1 (d)', '==> ERROR: e', ' -> Failed', 'fin'])].map(([k, l]) => [k, l.length])).toEqual([['', 3], ['x', 2]]);
  });
});

describe('parseElevated', () => {
  const p = (s: string, over?: string[]) => {
    const r = parseElevated(s.split(' '), over);
    return r && `${r.verb} ${r.args.join(' ')}`;
  };
  it('traduit les appels réels de yay et leur forme longue (paru)', () => {
    expect(p('pacman --color never -U --needed --noconfirm --config /etc/pacman.conf -- /h/a-1-1-any.pkg.tar.zst')).toBe('aur-files 0 - /h/a-1-1-any.pkg.tar.zst');
    expect(p('pacman --color never -D -q --asdeps --noconfirm --config /etc/pacman.conf -- mongosh-bin')).toBe('aur-mark asdeps mongosh-bin');
    expect(p('pacman -S --asdeps --needed --noconfirm -- extra/cmake ninja')).toBe('aur-deps extra/cmake ninja');
    expect(p('pacman -Rsu --noconfirm -- cmake')).toBe('aur-drop cmake');
    expect(p('pacman --upgrade --ask=4 --noconfirm /h/a.pkg.tar.xz', ['/usr/x'])).toBe('aur-files 1 /usr/x /h/a.pkg.tar.xz');
  });
  it.each(['bash -c id', 'pacman -Syu', 'pacman -Sy a', 'pacman -U https://x/a.pkg.tar.zst', 'pacman -U /h/../a.pkg.tar.zst', 'pacman -S --root /tmp a', 'pacman -S --hookdir /tmp a', 'pacman -S --config /tmp/x a', 'pacman -Rdd glibc', 'pacman -S -U a', 'pacman -D a', 'pacman -v', '-v'])('refuse « %s »', (s) => expect(p(s)).toBeNull());
});

describe('relais de sudo', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const call = (path: string, args: string[]) => new Promise<number | null>((r) => spawn(path, args, { stdio: 'ignore' }).on('exit', r));
  it('n’accepte que l’outil attendu et rend le code de la session', async () => {
    dir = mkdtempSync(join(tmpdir(), 'elev-'));
    const run = vi.fn(async () => 71);
    const refused = vi.fn();
    let helper: number | null = process.pid;
    const e = startElevator({ baseDir: dir, helperPid: () => helper, overwrite: () => [], run, onRefused: refused });
    expect(await call(e.path, ['pacman', '-S', '--asdeps', '--', 'un paquet'])).toBe(64);
    expect(await call(e.path, ['pacman', '-S', '--asdeps', '--', 'cmake'])).toBe(71);
    expect(run).toHaveBeenCalledWith({ verb: 'aur-deps', args: ['cmake'] });
    helper = 1; // appelé par un autre processus que yay
    expect(await call(e.path, ['pacman', '-S', '--', 'cmake'])).toBe(64);
    expect([run.mock.calls.length, refused.mock.calls.length]).toEqual([1, 2]);
    e.close();
  });
});
