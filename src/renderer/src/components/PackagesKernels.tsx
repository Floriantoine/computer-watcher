import { useEffect, useState } from 'react';
import { Cpu, Download, LifeBuoy, Lock, TriangleAlert } from 'lucide-react';
import { bootHint, short, type KernelItem, type KernelReport, type KernelTag } from '../../../core/packages/kernels';
import type { PackagesPhase } from '../../../core/packages/types';
import { formatKB } from '../format';

const TAGS: Record<KernelTag, { text: string; title: string; warn?: true }> = {
  lts: { text: 'longue durée', title: 'Suivi pendant plusieurs années : le meilleur choix comme noyau de secours.' },
  test: { text: 'version d’essai', title: 'Pas encore terminé : il peut être instable.', warn: true },
  rt: { text: 'temps réel', title: 'Pour l’audio professionnel ou les machines : inutile dans la plupart des cas.' },
  gone: { text: 'plus suivi', title: 'Absent de tes dépôts : il ne reçoit plus de mises à jour.', warn: true },
};
const extras = (k: KernelItem) => k.packages.filter((p) => p !== k.pkg).map((p) => short(p, k.pkg)).join(', ');

function Row({ k, verb, on, busy, onToggle }: { k: KernelItem; verb: string; on: boolean; busy: boolean; onToggle: () => void }) {
  const Icon = k.running ? Cpu : k.locked ? Lock : k.tags.includes('test') || k.tags.includes('gone') ? TriangleAlert : Cpu;
  return (
    <li data-testid="packages-kernel" data-id={k.pkg} className={k.tags.some((t) => TAGS[t].warn) ? '' : 'calm'}>
      <Icon size={17} strokeWidth={1.9} aria-hidden />
      <span>
        <b>
          {k.pkg} <span className="mono">{k.version}</span>
          {k.running && <em className="pk-tag on">en marche</em>}
          {k.tags.map((t) => <em key={t} className={`pk-tag${TAGS[t].warn ? ' warn' : ''}`} title={TAGS[t].title}>{TAGS[t].text}</em>)}
        </b>
        <small>
          {k.sizeKB !== null && formatKB(k.sizeKB)}{extras(k) && `${k.sizeKB !== null ? ' · ' : ''}avec ${extras(k)}`}
          {k.locked && <><br />{k.locked}</>}
          {k.missing.length > 0 && <><br /><span className="pk-miss">Pas offert pour ce noyau : {k.missing.join(', ')}</span></>}
        </small>
      </span>
      {!k.locked && <label className="pk-all"><input type="checkbox" checked={on} disabled={busy} onChange={onToggle} /> {verb}</label>}
    </li>
  );
}

/** Onglet « Noyaux » : ce qui est installé, ce qui est offert, et tout changement coché appliqué en une fois. */
export function PackagesKernels({ report, phase, onApply }: { report: KernelReport | null; phase: PackagesPhase; onApply: (add: string[], drop: string[]) => void }) {
  const [on, setOn] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setOn(new Set()), [report?.at]);
  if (!report) return <div className="chart-empty">Lecture des noyaux…</div>;
  const { installed, offered, running, boot } = report;
  if (!installed.length) return <div className="chart-empty">Aucun noyau géré par pacman n’a été trouvé sur ce système.</div>;
  const add = offered.filter((k) => on.has(k.pkg)).map((k) => k.pkg);
  const drop = installed.filter((k) => on.has(k.pkg)).map((k) => k.pkg);
  const n = add.length + drop.length;
  const busy = phase !== 'idle';
  const toggle = (id: string) => setOn((s) => {
    const next = new Set(s);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const now = installed.find((k) => k.running);
  const list = (items: KernelItem[], verb: string) => <ul className="pk-health pk-kernels">{items.map((k) => <Row key={k.pkg} k={k} verb={verb} on={on.has(k.pkg)} busy={busy} onToggle={() => toggle(k.pkg)} />)}</ul>;
  return (
    <>
      <section className="chart-panel pk-hero" data-testid="packages-kernels" data-installed={installed.map((k) => k.pkg).join(' ')}>
        <div>
          <span className="pk-hero-n"><Cpu size={34} strokeWidth={1.8} /></span>
          <span>
            <b>{now ? `${now.pkg} ${now.version} est en marche` : `Noyau ${running.release} en marche`}</b>
            <small>{now ? 'Coche ce que tu veux installer ou retirer : un seul mot de passe pour le tout' : 'Il vient d’être mis à jour : redémarre l’ordinateur pour passer au nouveau'}</small>
          </span>
        </div>
        <button className="primary pk-go" data-testid="packages-kernels-apply" disabled={busy || !n} onClick={() => onApply(add, drop)}>
          <Cpu size={17} strokeWidth={2} /> {phase === 'auth' ? 'En attente du mot de passe…' : n ? `Appliquer ${n} changement${n > 1 ? 's' : ''}…` : 'Rien de coché'}
        </button>
      </section>
      <section className="chart-panel">
        <div className="chart-panel-head"><h3><Cpu size={14} strokeWidth={2} /> Installés</h3></div>
        {list(installed, 'Retirer')}
        <p>
          <LifeBuoy size={13} strokeWidth={2} /> {installed.length > 1 ? 'Garde toujours un deuxième noyau : si l’un démarre mal, l’autre te dépanne.' : 'Tu n’as qu’un seul noyau : installe aussi un noyau longue durée, il te dépannera si celui-ci démarre mal.'} {bootHint(boot)}
        </p>
      </section>
      {offered.length > 0 && (
        <section className="chart-panel">
          <div className="chart-panel-head"><h3><Download size={14} strokeWidth={2} /> Offerts par tes dépôts</h3></div>
          {list(offered, 'Installer')}
          <p>Un noyau s’installe avec les mêmes modules que celui en marche, à côté de lui : rien n’est remplacé. Il sert après un redémarrage.</p>
        </section>
      )}
    </>
  );
}
