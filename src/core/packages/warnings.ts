// Crochets de pacman en échec : la mise à jour est faite, mais quelque chose d'annexe a raté. Expliqué dans le bilan, au lieu de
// rester au milieu de milliers de lignes.
import type { FailedHook } from './progress';
import type { RunWarning } from './types';

const ERROR = /^(?:==> )?error:?\s+/i;
const MODULE = /module not found: '([^']+)'/;
const day = (at: number) => new Date(at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });

/** Texte à chercher dans le journal de pacman : le même avertissement a-t-il déjà été suivi d'un démarrage ? */
export const warningKey = (h: FailedHook): string | null => h.lines.find((l) => MODULE.test(l))?.match(MODULE)?.[0] ?? null;

/** `survived` : date d'un avertissement identique, antérieur au dernier démarrage de l'ordinateur ; null : jamais vu. */
export function explainHook(h: FailedHook, survived: number | null): RunWarning {
  const errors = [...new Set(h.lines.filter((l) => ERROR.test(l)).map((l) => l.replace(ERROR, '')))];
  const modules = [...new Set(errors.flatMap((l) => l.match(MODULE)?.[1] ?? []))];
  if (/initcpio|dracut|initramfs/i.test(h.hook)) {
    const built = h.lines.some((l) => /initcpio image: '/.test(l)) && !errors.some((l) => /image generation failed|failed to (create|write)/i.test(l));
    if (modules.length && modules.length === errors.length && built) {
      return {
        title: `Image de démarrage créée sans ${modules.join(', ')}`,
        detail: `/etc/mkinitcpio.conf demande ce module, que le nouveau noyau n’a pas. ${survived !== null ? `Même message le ${day(survived)}, et l’ordinateur a bien démarré depuis.` : 'Avant de redémarrer, vérifie qu’il ne sert pas à lire ton disque.'}`,
        calm: survived !== null,
      };
    }
    return { title: 'L’image de démarrage a peut-être un problème', detail: `Règle-le avant de redémarrer. ${errors.slice(0, 3).join(' ; ') || h.hook}`, calm: false };
  }
  return { title: `Étape finale en échec : ${h.hook}`, detail: errors.slice(0, 3).join(' ; ') || 'Les paquets sont bien installés. Le détail est dans le journal.', calm: false };
}

/** Dernière ligne du journal de pacman contenant `text` et antérieure à `boot` (ms). */
export function seenBeforeBoot(log: string, text: string, boot: number): number | null {
  let found: number | null = null;
  for (let i = log.indexOf(text); i >= 0; i = log.indexOf(text, i + text.length)) {
    const line = log.slice(log.lastIndexOf('\n', i) + 1, i);
    const at = Date.parse(line.match(/^\[([^\]]+)\]/)?.[1]?.replace(/([+-]\d{2})(\d{2})$/, '$1:$2') ?? '');
    if (at < boot) found = Math.max(found ?? 0, at);
  }
  return found;
}
