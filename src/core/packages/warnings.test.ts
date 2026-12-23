import { describe, expect, it } from 'vitest';
import { explainHook, seenBeforeBoot, warningKey } from './warnings';

// sortie réelle de mkinitcpio 40
const missing = {
  hook: 'Updating linux initcpios',
  lines: ["==> ERROR: module not found: 'crc32c_intel'", '==> Generating module dependencies', "==> Creating zstd-compressed initcpio image: '/boot/initramfs-7.3-x86_64.img'", '==> WARNING: errors were encountered during the build. The image may not be complete.', "==> ERROR: module not found: 'crc32c_intel'"],
};

describe('crochets en échec', () => {
  it('module absent : rassurant seulement si l’ordinateur a déjà démarré avec', () => {
    const at = Date.parse('2026-12-06T12:13:35-05:00');
    expect(explainHook(missing, at)).toMatchObject({ title: 'Image de démarrage créée sans crc32c_intel', calm: true });
    expect(explainHook(missing, at).detail).toContain('6 décembre');
    const first = explainHook(missing, null);
    expect(first.calm).toBe(false);
    expect(first.detail).toContain('Avant de redémarrer');
  });
  it('image non créée, ou autre erreur : jamais rassurant', () => {
    expect(explainHook({ ...missing, lines: missing.lines.slice(0, 1) }, 1)).toMatchObject({ title: 'L’image de démarrage a peut-être un problème', calm: false });
    expect(explainHook({ ...missing, lines: [...missing.lines, '==> ERROR: Hook \'zfs\' cannot be found'] }, 1).calm).toBe(false);
  });
  it('autre crochet : dernières erreurs, sans doublon', () => {
    expect(explainHook({ hook: 'Updating icon theme caches', lines: ['error: boom', 'error: boom'] }, null)).toEqual({ title: 'Étape finale en échec : Updating icon theme caches', detail: 'boom', calm: false });
  });
  it('déjà vu avant le dernier démarrage', () => {
    const key = warningKey(missing)!;
    const log = `[2026-12-06T12:13:35-0500] [ALPM-SCRIPTLET] ==> ERROR: ${key}\n[2026-12-23T03:39:57-0500] [ALPM-SCRIPTLET] ==> ERROR: ${key}\n`;
    const boot = Date.parse('2026-12-06T12:22:00-05:00');
    expect(seenBeforeBoot(log, key, boot)).toBe(Date.parse('2026-12-06T12:13:35-05:00'));
    expect(seenBeforeBoot(log, key, boot - 3_600_000)).toBeNull();
    expect(warningKey({ hook: 'x', lines: [] })).toBeNull();
  });
});
