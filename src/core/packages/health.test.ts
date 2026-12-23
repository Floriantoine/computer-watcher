import { describe, expect, it } from 'vitest';
import { configItems, depsItems, filesItems, healthCount, libsItems, parseLdconfig, parseNeeded, repairConfirmation, serviceItems, type HealthReport } from './health';

describe('lecture des outils', () => {
  it('dépendances manquantes : une ligne par dépendance, installable par son nom', () => {
    const items = depsItems("error: missing 'libei>=1.2' dependency for 'kwin'\nerror: missing 'libei>=1.2' dependency for 'mutter'\n");
    expect(items).toEqual([{ id: 'deps:libei>=1.2', kind: 'deps', title: 'Il manque libei>=1.2', detail: 'kwin, mutter en ont besoin pour fonctionner.', action: 'install', pkg: 'libei', safe: true }]);
    expect(depsItems('No database errors have been found!')).toEqual([]);
    expect(depsItems("error: missing '--root=/' dependency for 'x'")[0]).toMatchObject({ action: null, pkg: null });
  });
  it('fichiers effacés : réinstallation pour un paquet des dépôts seulement', () => {
    const text = 'warning: vim: /usr/bin/vim (No such file or directory)\nwarning: vim: /usr/share/vim/a b (No such file or directory)\nwarning: yay: /usr/bin/yay (No such file or directory)\nwarning: sudo: /etc/sudoers.d (Permission denied)\nvim: 2 total files, 2 missing files\n';
    const items = filesItems(text, new Set(['yay']));
    expect(items.map((i) => [i.pkg, i.action])).toEqual([['vim', 'reinstall'], ['yay', null]]);
    expect(items[0]!.detail).toContain('/usr/share/vim/a b');
  });
  it('bibliothèques : readelf d’un ou de plusieurs fichiers, dossiers propres au programme', () => {
    const line = (k: string, v: string) => ` 0x1 (${k})   Shared library: [${v}]\n`;
    expect(parseNeeded(`File: /a\n${line('NEEDED', 'libx.so.1')}${line('RUNPATH', '$ORIGIN/lib:/opt/a/lib')}\nFile: /b\n${line('NEEDED', 'liby.so')}`)).toEqual([
      { file: '/a', needs: ['libx.so.1'], paths: ['/opt/a/lib'] }, { file: '/b', needs: ['liby.so'], paths: [] },
    ]);
    expect(parseNeeded(line('NEEDED', 'libx.so.1'), '/seul')).toEqual([{ file: '/seul', needs: ['libx.so.1'], paths: [] }]);
    expect([...parseLdconfig('2 libs found\n\tlibz.so.1 (libc6,x86-64) => /usr/lib/libz.so.1\n')]).toEqual(['libz.so.1']);
  });
});

it('paquet cassé : retirer s’il ne sert plus, mettre à jour s’il le peut, sinon expliquer ; jamais coché d’office', () => {
  const p = { missing: ['liba.so.1'], required: false, explicit: true, hasUpdate: false };
  const items = libsItems([
    { ...p, name: 'vieux' }, { ...p, name: 'orphelin', explicit: false, hasUpdate: true }, { ...p, name: 'suivi', hasUpdate: true }, { ...p, name: 'requis', required: true }, { ...p, name: 'sain', missing: [] },
  ]);
  expect(items.map((i) => [i.pkg, i.action, i.safe])).toEqual([['vieux', 'drop', false], ['orphelin', 'drop', false], ['suivi', 'update', false], ['requis', null, false]]);
});

it('services : cause connue dite en clair, sinon où regarder', () => {
  const [a, b] = serviceItems([{ unit: 'mongodb.service', user: false, description: 'MongoDB Database Server', status: 62 }, { unit: 'x.service', user: true, description: 'x.service', status: 1 }]);
  expect(a!.detail).toMatch(/version trop ancienne/);
  expect(b!.detail).toBe('Pour voir pourquoi : journalctl --user -b -u x.service');
});

it('les fichiers de configuration sont un rappel, pas un problème', () => {
  const r: HealthReport = { at: 0, checked: { packages: 1, foreign: 0, services: true }, skipped: [], items: [...configItems(['/etc/a.pacnew']), ...depsItems("missing 'a' dependency for 'b'")] };
  expect([healthCount(r), healthCount(null), configItems([]).length]).toEqual([1, 0, 0]);
});

it('confirmation : tout ce qui va changer, un seul mot de passe', () => {
  const c = repairConfirmation({ reinstall: ['vim'], install: ['libei'], drop: { targets: ['khotkeys'], packages: [{ name: 'khotkeys', sizeKB: 1 }, { name: 'kemoticons', sizeKB: 1 }] } }, '3 Mo');
  expect(c.message).toBe('Réparer 3 problèmes ?');
  expect(c.detail).toMatch(/vim[\s\S]*libei[\s\S]*khotkeys[\s\S]*kemoticons[\s\S]*une seule fois/);
});
