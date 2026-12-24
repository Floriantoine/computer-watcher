// Alerte « mises à jour disponibles » (service d'enregistrement) : ce qui est annoncé, et quand. Fonctions pures.
import { checkedByDefault } from './plan';
import { PKG_SOURCES, type PkgSource, type SourceState } from './types';

/** Détail de l'événement `updates`. `keys` (« paquet version ») : ce qui a été annoncé, pour ne pas le redire. */
export interface UpdatesDetail extends Record<string, unknown> {
  total: number;
  pacman: number;
  aur: number;
  flatpak: number;
  /** Noyaux installés dont une mise à jour attend. */
  kernels: string[];
  keys: string[];
}
const MAX_KEYS = 2_000;

/** Mêmes éléments que « Tout mettre à jour » par défaut. Null : vérification incomplète (réseau…), rien à en conclure. */
export function updatesDetail(sources: Record<PkgSource, SourceState>, kernels: ReadonlySet<string>): UpdatesDetail | null {
  const by = (s: PkgSource) => sources[s].updates.filter(checkedByDefault);
  const all = PKG_SOURCES.flatMap((s) => by(s).map((u) => `${u.id} ${u.to ?? ''}`.trim()));
  if (sources.pacman.error || (!all.length && PKG_SOURCES.some((s) => sources[s].error))) return null;
  return {
    total: all.length, pacman: by('pacman').length, aur: by('aur').length, flatpak: by('flatpak').length,
    kernels: by('pacman').map((u) => u.name).filter((n) => kernels.has(n)), keys: all.slice(0, MAX_KEYS),
  };
}

const DAY = 24 * 3600_000;
/** Rien de neuf depuis la dernière annonce : simple rappel au bout d'une semaine. */
const REMIND_MS = 7 * DAY;
/** Au plus une annonce par jour, jamais dans les 24 h qui suivent une mise à jour faite depuis l'app. */
export function shouldAnnounce(found: UpdatesDetail, last: { at: number; keys: readonly string[] } | null, lastRunAt: number | null, now: number): boolean {
  if (!found.total) return false;
  const recent = (at: number | null | undefined) => typeof at === 'number' && now >= at && now - at < DAY;
  if (recent(last?.at) || recent(lastRunAt)) return false;
  if (!last || now < last.at || now - last.at >= REMIND_MS) return true;
  const told = new Set(last.keys);
  return found.keys.some((k) => !told.has(k));
}

/** Texte de l'alerte ; un détail illisible donne un texte général. */
export function updatesText(d: Record<string, unknown>): { title: string; body: string } {
  const n = (k: string) => (Number.isSafeInteger(d[k]) && Number(d[k]) > 0 ? Number(d[k]) : 0);
  const total = n('total');
  if (!total) return { title: 'Mises à jour disponibles', body: 'Des mises à jour du système attendent.' };
  const kernels = Array.isArray(d.kernels) ? d.kernels.filter((k): k is string => typeof k === 'string').slice(0, 3) : [];
  const parts = [
    ...(n('pacman') ? [`Système : ${n('pacman')}${kernels.length ? `, dont le noyau ${kernels.join(', ')}` : ''}`] : []),
    ...(n('aur') ? [`AUR : ${n('aur')}`] : []), ...(n('flatpak') ? [`Flatpak : ${n('flatpak')}`] : []),
  ];
  return { title: `${total} mise${total > 1 ? 's' : ''} à jour disponible${total > 1 ? 's' : ''}`, body: `${parts.join(' · ')}.` };
}
