// src/main/crashReload.ts — fenêtre morte (processus d'affichage tué par earlyoom ou le noyau, ou planté) : rechargée toute
// seule, avec une limite pour ne pas boucler si la page plante à chaque chargement. Pur.

/** Renvoie true tant que moins de `max` rechargements ont eu lieu depuis `windowMs`. */
export function createReloadGuard(o: { max?: number; windowMs?: number } = {}): (now: number) => boolean {
  const { max = 3, windowMs = 60_000 } = o;
  let done: number[] = [];
  return (now) => {
    // horloge reculée : une date dans le futur ne compte plus
    done = done.filter((t) => now - t >= 0 && now - t < windowMs);
    if (done.length >= max) return false;
    done.push(now);
    return true;
  };
}
