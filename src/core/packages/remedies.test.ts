import { describe, expect, it } from 'vitest';
import { diagnose, isOverwritePath, type DiagnoseContext } from './remedies';
import type { PkgSource, RemedyId } from './types';

const ctx = (tried: RemedyId[] = [], x: Partial<DiagnoseContext> = {}): DiagnoseContext => ({ packages: [], mirrorTool: 'pacman-mirrors', tried: new Set(tried), ...x });
const id = (source: PkgSource, text: string, c = ctx()) => {
  const r = diagnose(source, text, c).remedy;
  return r ? `${r.id}${r.auto ? '' : ' ?'}` : null;
};

describe('diagnose : pacman', () => {
  it.each<[string, string, string | null]>([
    ['trousseau', 'error: foo: signature from "X <x@y>" is unknown trust\nerror: failed to commit transaction (invalid or corrupted package (PGP signature))', 'keyring'],
    ['base abîmée', "error: could not open file /var/lib/pacman/sync/core.db: Unrecognized archive format\nerror: database 'core' is not valid (invalid or corrupted database (PGP signature))", 'refresh-db'],
    ['disque plein', 'error: Partition / too full: 1200 blocks needed, 3 blocks free\nerror: failed to commit transaction (not enough free disk space)', 'clean-cache'],
    ['réseau', "error: failed retrieving file 'x.pkg.tar.zst' from miroir : Operation too slow\nerror: failed to commit transaction (download library error)", 'retry'],
    ['téléchargement abîmé', ':: File /var/cache/x.pkg.tar.zst is corrupted (invalid or corrupted package (checksum)).', 'retry'],
    ['fichiers orphelins', 'error: failed to commit transaction (conflicting files)\npython-x: /usr/lib/python3/x.py exists in filesystem', 'overwrite ?'],
    ['fichier d’un autre paquet', 'a: /usr/bin/x exists in filesystem (owned by b)', null],
    ['conflit', ':: a-1-1 and b-2-1 are in conflict\nerror: unresolvable package conflicts detected', 'replace ?'],
    ['crochet d’instantané en échec', '(1/3) Creating Timeshift snapshot before upgrade...\nUnable to run timeshift-autosnap!\nerror: failed to commit transaction (failed to run transaction hooks)', 'no-snapshot ?'],
    ['inconnu', 'error: quelque chose', null],
  ])('%s', (_n, text, want) => expect(id('pacman', text)).toBe(want));

  it('réseau : nouvel essai d’office, puis miroirs, puis demande', () => {
    const t = 'error: failed retrieving file';
    expect([id('pacman', t), id('pacman', t, ctx(['retry'])), id('pacman', t, ctx(['retry', 'mirrors'])), id('pacman', t, ctx(['retry'], { mirrorTool: null }))]).toEqual(['retry', 'mirrors', 'retry ?', 'retry ?']);
  });
  it('un correctif déjà tenté n’est pas reproposé', () => expect(id('pacman', 'invalid or corrupted database', ctx(['refresh-db']))).toBeNull());
  it('dépendances : d’office seulement si le retrait est sans conséquence', () => {
    const t = ":: installing audit (2) breaks dependency 'audit=1' required by lib32-audit";
    expect(id('pacman', t)).toBeNull();
    expect(id('pacman', t, ctx([], { solve: { detail: 'Retire x.', harmless: true } }))).toBe('solve');
    expect(id('pacman', t, ctx([], { solve: { detail: 'Retire x.', harmless: false } }))).toBe('solve ?');
  });
});

describe('diagnose : AUR et Flatpak', () => {
  it.each<[PkgSource, string, string | null]>([
    ['aur', '==> ERROR: A failure occurred in check().', 'nocheck'],
    ['aur', '    x.tar.gz ... FAILED (unknown public key 0123456789ABCDEF)', 'import-key ?'],
    ['aur', '==> ERROR: One or more files did not pass the validity check!', 'rebuild'],
    ['aur', '==> ERROR: A failure occurred in build().', 'rebuild'],
    ['aur', 'curl: (6) Could not resolve host: github.com', 'retry'],
    ['aur', 'a: /usr/bin/zz exists in filesystem', 'overwrite ?'],
    ['flatpak', 'error: Checksum mismatch, corrupt object', 'flatpak-repair'],
    ['flatpak', 'error: While pulling: timeout', 'retry'],
  ])('%s %s', (s, t, want) => expect(id(s, t)).toBe(want));
  it('la clé est transmise telle quelle, en majuscules', () => expect(diagnose('aur', 'unknown public key abcdef0123456789', ctx()).remedy?.args).toEqual(['ABCDEF0123456789']));
});

it('--overwrite : chemins absolus simples seulement', () => {
  expect(isOverwritePath('/usr/lib/a.so')).toBe(true);
  expect(['/usr/*', '/usr/../etc/shadow', '/home/x', 'usr/x', '/usr/a,b'].some(isOverwritePath)).toBe(false);
});
