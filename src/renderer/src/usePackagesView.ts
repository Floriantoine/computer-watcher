import { useEffect, useState } from 'react';
import type { PackagesView } from '../../core/packages/types';

/** État de la page Paquets (vérification, phase, bilan), gardé par l'app : badge de l'onglet et retour sur la page. */
export function usePackagesView(): PackagesView | null {
  const [view, setView] = useState<PackagesView | null>(null);
  useEffect(() => {
    let alive = true;
    const off = window.procWatch.packages.onView(setView);
    window.procWatch.packages.get().then((g) => alive && setView((v) => v ?? g.view), () => {});
    return () => {
      alive = false;
      off();
    };
  }, []);
  return view;
}
