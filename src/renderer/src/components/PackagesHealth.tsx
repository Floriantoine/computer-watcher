import { useEffect, useState } from 'react';
import { CheckCircle2, FileCog, FileX2, Link2Off, PlugZap, Unplug, Wrench } from 'lucide-react';
import { healthCount, type HealthItem, type HealthKind, type HealthReport } from '../../../core/packages/health';
import type { PackagesPhase } from '../../../core/packages/types';

const ICONS: Record<HealthKind, typeof Wrench> = { deps: Unplug, files: FileX2, libs: Link2Off, service: PlugZap, config: FileCog };
const VERBS: Partial<Record<NonNullable<HealthItem['action']>, string>> = { install: 'Installer', reinstall: 'Réinstaller', drop: 'Retirer' };
const canRepair = (i: HealthItem) => !!i.action && i.action in VERBS;

/** Onglet « Santé » : ce qui est cassé, pourquoi, et ce que l'app peut réparer. Un retrait n'est jamais coché d'office. */
export function PackagesHealth({ report, phase, onRepair }: { report: HealthReport | null; phase: PackagesPhase; onRepair: (ids: string[]) => void }) {
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set(report?.items.filter((i) => i.safe && canRepair(i)).map((i) => i.id)));
  useEffect(() => setOn(new Set(report?.items.filter((i) => i.safe && canRepair(i)).map((i) => i.id))), [report?.at]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!report) return <div className="chart-empty">Examen du système en cours…</div>;
  const n = healthCount(report);
  const picked = report.items.filter((i) => on.has(i.id));
  const { packages, foreign, services } = report.checked;
  const toggle = (id: string) => setOn((s) => {
    const next = new Set(s);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  return (
    <>
      <section className="chart-panel pk-hero" data-testid="packages-health" data-count={n}>
        <div>
          <span className="pk-hero-n">{n ? n : <CheckCircle2 size={34} strokeWidth={1.8} />}</span>
          <span>
            <b>{n ? `problème${n > 1 ? 's' : ''} trouvé${n > 1 ? 's' : ''}` : 'Aucun problème trouvé'}</b>
            <small>Examinés : dépendances et fichiers de {packages.toLocaleString('fr-FR')} paquets{foreign > 0 && `, bibliothèques de ${foreign} paquets hors dépôts`}{services && ', services'}</small>
          </span>
        </div>
        {report.items.some(canRepair) && (
          <button className="primary pk-go" data-testid="packages-repair" disabled={phase !== 'idle' || !picked.length} onClick={() => onRepair(picked.map((i) => i.id))}>
            <Wrench size={17} strokeWidth={2} /> {phase === 'repairing' ? 'Réparation en cours…' : phase === 'auth' ? 'En attente du mot de passe…' : `Réparer la sélection (${picked.length})…`}
          </button>
        )}
      </section>
      {report.items.length > 0 && (
        <section className="chart-panel">
          <ul className="pk-health">
            {report.items.map((i) => {
              const Icon = ICONS[i.kind];
              return (
                <li key={i.id} data-testid="packages-health-item" data-id={i.id} className={i.kind === 'config' ? 'calm' : ''}>
                  <Icon size={17} strokeWidth={1.9} aria-hidden />
                  <span><b>{i.title}</b><small>{i.detail}</small></span>
                  {canRepair(i) && (
                    <label className="pk-all"><input type="checkbox" checked={on.has(i.id)} disabled={phase !== 'idle'} onChange={() => toggle(i.id)} /> {VERBS[i.action!]}</label>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {report.skipped.map((s) => <p key={s} className="sub">{s}</p>)}
    </>
  );
}
