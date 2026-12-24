import { describe, expect, it } from 'vitest';
import { bootHint, compareKernels, kernelConfirmation, kernelNames, kernelNotes, kernelOffers, kernelReport, kernelTags, parseGrub, pickKernels, twin, type FoundKernel, type KernelFacts } from './kernels';

const set = (k: string, ...more: string[]) => [k, `${k}-headers`, ...more.map((m) => `${k}-${m}`)];
const k73: FoundKernel = { release: '7.3.9-1-MANJARO', pkg: 'linux73', packages: set('linux73', 'nvidia', 'virtualbox-host-modules') };
const k618: FoundKernel = { release: '6.18.68-1-MANJARO', pkg: 'linux618', packages: set('linux618') };
const repo = (...names: string[]) => new Map(names.map((n) => [n, { linux73: '7.3.9-1', linux618: '6.18.68-1', linux612: '6.12.122-1', linux74: '7.4.0rc7-1' }[n] ?? '1-1']));
const facts = (x: Partial<KernelFacts> = {}): KernelFacts => {
  const offered = repo(...k73.packages, ...set('linux618'), ...set('linux612', 'nvidia', 'virtualbox-host-modules'), ...set('linux74', 'virtualbox-host-modules'), 'linux-api-headers', 'linux-firmware', 'linux-meta', 'linux-headers-meta');
  return {
    at: 1, release: k73.release, found: [k618, k73], versions: repo('linux73', 'linux618'), neededBy: new Map(), offered, boot: { hidden: true, newest: true },
    sizes: new Map([...k73.packages, ...k618.packages].map((n) => [n, '100.00 MiB'])), downloads: new Map([...offered.keys()].map((n) => [n, '50.00 MiB'])), ...x,
  };
};

describe('reconnaître les noyaux', () => {
  it('ceux qui ont leurs en-têtes : Manjaro, Arch et CachyOS ; jamais linux-firmware, linux-api-headers ni les méta-paquets', () => {
    expect(kernelNames(new Set([...set('linux612'), ...set('linux612-rt'), 'linux-api-headers', 'linux-firmware', 'linux-meta', 'linux-headers-meta', 'linux-lts-meta', 'linux-lts-headers-meta']))).toEqual(['linux612', 'linux612-rt']);
    expect(kernelNames(new Set([...set('linux'), ...set('linux-lts'), 'linux-docs', ...set('linux-cachyos'), ...set('linux-cachyos-lts-lto'), 'linux-cachyos-nvidia-open']))).toEqual(['linux', 'linux-lts', 'linux-cachyos', 'linux-cachyos-lts-lto']);
  });
  it.each<[string, string, string[]]>([
    ['linux618', '6.18.68-1', ['lts']], ['linux73', '7.3.9-1', []], ['linux74', '7.4.0rc7-1', ['test']], ['linux612-rt', '6.12.121_rt26-1', ['lts', 'rt']],
    ['linux-lts', '6.18.71-1', ['lts']], ['linux-cachyos-rc', '7.4.rc7-1', ['test']], ['linux-cachyos-lts-lto', '6.18.71-2', ['lts']], ['linux', '7.3.11.arch1-1', []],
  ])('étiquettes de %s %s', (pkg, version, tags) => expect(kernelTags(pkg, version)).toEqual(tags));
  it('ordre : le plus récent d’abord, une version d’essai avant sa version finale', () => {
    const l = ['6.6.165-1', '7.4.0rc7-1', '6.18.68-1', '7.4.0-1', '7.4.0rc6-1', '7.3.9-1'].map((version) => ({ pkg: 'x', version }));
    expect(l.sort(compareKernels).map((k) => k.version)).toEqual(['7.4.0-1', '7.4.0rc7-1', '7.4.0rc6-1', '7.3.9-1', '6.18.68-1', '6.6.165-1']);
  });
  it('mêmes compagnons pour un autre noyau', () => {
    const has = new Set(['linux612-zfs', 'linux-lts-headers', 'nvidia-open', 'nvidia-open-lts', 'linux-cachyos-lts-nvidia-open']);
    expect(twin('linux73-zfs', 'linux73', 'linux612', has)).toBe('linux612-zfs');
    expect(twin('linux73-nvidia', 'linux73', 'linux612', has)).toBeNull();
    expect(twin('nvidia-open', 'linux', 'linux-lts', has)).toBe('nvidia-open-lts');
    expect(twin('nvidia-open-lts', 'linux-lts', 'linux', has)).toBe('nvidia-open');
    expect(twin('nvidia-open', 'linux', 'linux-zen', has)).toBeNull();
    expect(twin('linux-cachyos-nvidia-open', 'linux-cachyos', 'linux-cachyos-lts', has)).toBe('linux-cachyos-lts-nvidia-open');
  });
  it('offre : référence = noyau en marche ; ce qui n’existe pas est dit', () => {
    expect(kernelOffers([k618, k73], k73.release, new Set(facts().offered.keys()))).toEqual([
      { pkg: 'linux612', packages: ['linux612', 'linux612-headers', 'linux612-nvidia', 'linux612-virtualbox-host-modules'], missing: [] },
      { pkg: 'linux74', packages: ['linux74', 'linux74-headers', 'linux74-virtualbox-host-modules'], missing: ['nvidia'] },
    ]);
  });
});

describe('relevé et protections', () => {
  it('versions, tailles, noyau en marche verrouillé, l’autre retirable', () => {
    const r = kernelReport(facts());
    expect(r.running).toEqual({ release: k73.release, pkg: 'linux73' });
    expect(r.installed.map((k) => [k.pkg, k.running, k.sizeKB, !!k.locked])).toEqual([['linux73', true, 409_600, true], ['linux618', false, 204_800, false]]);
    expect(r.offered.map((k) => [k.pkg, k.sizeKB])).toEqual([['linux74', 153_600], ['linux612', 204_800]]);
  });
  it('gardé par le méta-paquet de la distribution, ou par un autre ; plus suivi quand il a quitté les dépôts', () => {
    const at = (neededBy: string[]) => kernelReport(facts({ release: k618.release, neededBy: new Map([['linux73', neededBy]]) })).installed[0]!.locked;
    expect(at(['linux-headers-meta', 'linux-meta', 'autre'])).toBe('Gardé par linux-headers-meta, linux-meta, qui installe d’office le noyau conseillé par ta distribution.');
    expect(at(['autre'])).toBe('Requis par autre.');
    expect(at([])).toBeNull();
    expect(kernelReport(facts({ offered: repo(...set('linux73')) })).installed[1]!.tags).toEqual(['lts', 'gone']);
    // aucune base de dépôts lisible : ce n'est pas une raison de tout dire abandonné
    expect(kernelReport(facts({ offered: new Map() })).installed[1]!.tags).toEqual(['lts']);
  });
  it('noyau en marche mis à jour sans redémarrer : aucun retrait possible, l’ajout reste possible', () => {
    const r = kernelReport(facts({ release: '7.3.8-1-MANJARO' }));
    expect(r.running.pkg).toBeNull();
    expect(r.installed.every((k) => /redémarre d’abord/.test(k.locked!))).toBe(true);
    expect(r.offered).toHaveLength(2);
  });
  it('demande vérifiée contre le relevé', () => {
    const r = kernelReport(facts());
    expect(pickKernels(r, ['linux612'], ['linux618'])).toMatchObject({ add: [{ pkg: 'linux612' }], drop: [{ pkg: 'linux618' }] });
    expect(pickKernels(r, [], ['linux73'])).toContain('en marche');
    for (const [a, d] of [[['linux618'], []], [[], ['linux612']], [['--root=/'], []]] as [string[], string[]][]) expect(pickKernels(r, a, d)).toContain('actualise');
    expect(pickKernels(null, ['linux612'], [])).toContain('actualise');
  });
});

describe('ce qui est dit avant de changer', () => {
  const r = kernelReport(facts());
  const of = (p: string) => [...r.offered, ...r.installed].find((k) => k.pkg === p)!;
  it('version d’essai, pilote absent, prochain démarrage, dernier noyau', () => {
    expect(kernelNotes(r, [of('linux74')], []).join(' ')).toMatch(/version d’essai.*NVIDIA \(nvidia\) n’existe pas.*noir.*prendra linux74/);
    expect(kernelNotes(r, [of('linux612')], []).join(' ')).toMatch(/^Au démarrage, ton ordinateur continuera de prendre linux73.*Échap/);
    expect(kernelNotes(r, [], [of('linux618')])).toEqual(['Il ne restera que linux73 : aucun noyau de secours si une mise à jour tourne mal.']);
    expect(kernelNotes(r, [of('linux612')], [of('linux618')]).join(' ')).not.toContain('secours');
    // autre chargeur, entrée choisie à la main ou noms sans numéro : aucune promesse sur le prochain démarrage
    expect(kernelNotes({ ...r, boot: null }, [of('linux612')], [])).toEqual([]);
    expect(kernelNotes({ ...r, boot: { hidden: false, newest: false } }, [of('linux612')], [])).toEqual([]);
    expect(kernelNotes(r, [{ ...of('linux612'), pkg: 'linux-lts' }], [])).toEqual([]);
  });
  it('confirmation : tout ce qui arrive et tout ce qui part', () => {
    const items = of('linux612').packages.map((name) => ({ id: name, name, label: name, from: null, to: '1', sizeKB: 1, repo: 'core' }));
    const c = kernelConfirmation({ add: [of('linux612')], drop: [of('linux618')], items, notes: ['Note.'] }, { download: '200 Mo', freed: '300 Mo' });
    expect([c.message, c.confirm]).toEqual(['Appliquer 2 changements de noyau ?', 'Appliquer']);
    for (const s of ['200 Mo', 'linux612 6.12.122-1, avec linux612-headers, linux612-nvidia', 'linux618, avec linux618-headers', 'Note.', 'une seule fois']) expect(c.detail).toContain(s);
    expect(kernelConfirmation({ add: [], drop: [of('linux618')], items: [], notes: [] }, { download: '', freed: '' })).toMatchObject({ message: 'Retirer linux618 ?', confirm: 'Retirer' });
  });
  it('réglages de GRUB', () => {
    expect(parseGrub('GRUB_DEFAULT=saved\nGRUB_TIMEOUT=5\nGRUB_TIMEOUT_STYLE=hidden\n', 'menu_auto_hide=1\n')).toEqual({ hidden: true, newest: true });
    expect(parseGrub('GRUB_DEFAULT="saved"\nGRUB_TIMEOUT_STYLE=menu\n', 'saved_entry=abc\n')).toEqual({ hidden: false, newest: false });
    expect(parseGrub('#GRUB_DEFAULT=2\n', '')).toEqual({ hidden: false, newest: true });
    expect(parseGrub("GRUB_DEFAULT='Options avancées>2'\n", '')).toMatchObject({ newest: false });
    expect(bootHint(null)).toContain('menu de démarrage');
  });
});
