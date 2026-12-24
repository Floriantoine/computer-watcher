import { describe, expect, it } from 'vitest';
import { assumeArg, isFlatpakRef, isPkgName, looksHeavy, parseBreaks, parseConflicts, parseFlatpakUpdates, parseInfo, parsePrinted, parseSize, parseUpdates, stripAnsi } from './parse';

describe('parseUpdates', () => {
  it('lit checkupdates et yay -Qua, sans l’âge ni les paquets ignorés', () => {
    const u = parseUpdates('zstd 1.5.7-1 -> 1.5.7-2\n\u001b[1margagg\u001b[0m 0.4.6-1 -> 0.4.7-1 [11d17h]\nfoo 1-1 -> 2-1 [ignored]\n:: bruit\ngtk+ 1:2.0-1 -> 1:2.1-1\n');
    expect(u.map((x) => [x.name, x.from, x.to])).toEqual([['argagg', '0.4.6-1', '0.4.7-1'], ['gtk+', '1:2.0-1', '1:2.1-1'], ['zstd', '1.5.7-1', '1.5.7-2']]);
  });
});

describe('simulation de pacman', () => {
  it('lit le format --print-format', () => {
    expect(parsePrinted(':: Starting full system upgrade...\nextra ada 4.1.1-1 449536\ncore x 1 0\n')).toEqual([
      { repo: 'extra', name: 'ada', version: '4.1.1-1', bytes: 449536 }, { repo: 'core', name: 'x', version: '1', bytes: 0 },
    ]);
  });
  it('lit les dépendances cassées et les conflits', () => {
    expect(parseBreaks("error: failed to prepare transaction (could not satisfy dependencies)\n:: installing audit (4.2.2-1) breaks dependency 'audit=4.2.1' required by lib32-audit\n:: removing jack2 breaks dependency 'jack' required by mpv\n")).toEqual([
      { pkg: 'lib32-audit', needs: 'audit=4.2.1', cause: 'audit (4.2.2-1)' }, { pkg: 'mpv', needs: 'jack', cause: 'jack2' },
    ]);
    expect(parseConflicts(':: pipewire-jack-1:1.2.7-1 and jack2-1.9.22-1 are in conflict (jack). Remove jack2? [y/N]')).toEqual([{ a: 'pipewire-jack', b: 'jack2' }]);
    expect(parseConflicts(':: iptables-nft and iptables are in conflict')).toEqual([{ a: 'iptables-nft', b: 'iptables' }]);
  });
  it('traduit une dépendance pour --assume-installed', () => {
    expect(['audit=4.2.1', 'libfoo.so>=3', 'jack', 'a<2', 'x y'].map(assumeArg)).toEqual(['audit=4.2.1', 'libfoo.so=3', 'jack', null, null]);
  });
});

describe('parseInfo', () => {
  it('lit les listes sur plusieurs lignes et la raison d’installation', () => {
    const t = 'Name            : lib32-audit\nRequired By     : lib32-pam  lib32-libcap\n                  autre\nOptional For    : None\nInstall Reason  : Installed as a dependency for another package\n\nName            : vim\nRequired By     : None\nOptional For    : None\nInstall Reason  : Explicitly installed\n';
    expect(parseInfo(t)).toEqual([
      { name: 'lib32-audit', requiredBy: ['lib32-pam', 'lib32-libcap', 'autre'], optionalFor: [], explicit: false }, { name: 'vim', requiredBy: [], optionalFor: [], explicit: true },
    ]);
  });
});

describe('Flatpak', () => {
  it('croise remote-ls et list, avec l’espace insécable des tailles', () => {
    const u = parseFlatpakUpdates(
      'runtime/org.gnome.Platform/x86_64/48\tGNOME Platform\t\t310.0\u00a0MB\napp/org.darktable.Darktable/x86_64/stable\tdarktable\t5.6.2\t83.3\u00a0MB\napp/pas.installe/x86_64/stable\tX\t1\t1 kB\n',
      'org.darktable.Darktable/x86_64/stable\tdarktable\t5.4.1\tsystem,current\norg.gnome.Platform/x86_64/48\tGNOME Platform\t\tsystem,runtime\n', 'system');
    expect(u.map((x) => [x.id, x.label, x.from, x.to, x.sizeKB, x.runtime])).toEqual([
      ['system:app/org.darktable.Darktable/x86_64/stable', 'darktable', '5.4.1', '5.6.2', 81348, undefined], ['system:runtime/org.gnome.Platform/x86_64/48', 'GNOME Platform', null, null, 302734, true],
    ]);
  });
});

describe('gardes', () => {
  it('refuse options, chemins et métacaractères', () => {
    expect(['ripgrep', 'gtk+', 'lib32-audit', 'a.b_c@1'].every(isPkgName)).toBe(true);
    expect(['-Rdd', '--root=/', 'a b', 'a;b', '', '.x', 'a/b', 3].some(isPkgName)).toBe(false);
    expect(isFlatpakRef('app/org.x.Y/x86_64/stable')).toBe(true);
    expect(['org.x.Y', 'app/x/../y', 'app/x/y/z --foo'].some(isFlatpakRef)).toBe(false);
  });
  it('tailles, ANSI, compilations lourdes', () => {
    expect([parseSize('10.89 MiB'), parseSize('< 14.8 MB'), parseSize('0 bytes'), parseSize('90.54M'), parseSize('abc')].map((x) => (x === null ? null : Math.round(x)))).toEqual([11418993, 14800000, 0, 94938071, null]);
    expect(stripAnsi('\u001b[1m\u001b[31mx\u001b[0m\u001e')).toBe('x');
    expect(['gcc14-libs', 'webkit2gtk', 'chromium', 'linux-git', 'llvm'].every(looksHeavy)).toBe(true);
    expect(['ungoogled-chromium-bin', 'visual-studio-code-bin', 'argagg', 'electron-cash'].some(looksHeavy)).toBe(false);
  });
});
