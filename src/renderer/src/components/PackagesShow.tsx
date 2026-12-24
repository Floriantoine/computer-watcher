import { memo, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Check, CircleStop, Hammer, TerminalSquare, Wrench } from 'lucide-react';
import type { LaneView, ProgressView, SubView } from '../../../core/packages/progress';
import type { ConsoleLine, PkgSource, Problem } from '../../../core/packages/types';
import { formatKB } from '../format';
import { SOURCE_LABELS, formatElapsed, formatEta, formatSpeed, laneStep, measureText, quietText, versionText } from '../packages';
import { Sparkline } from './charts/Sparkline';
import { AnimatedNumber } from './ui';

const SIZE = 264;
const RADII: Record<PkgSource, number> = { pacman: 118, aur: 100, flatpak: 82 };

/** Anneau : un arc par source, l'avancement global au centre. */
export const PackagesRing = memo(function PackagesRing({ percent, lanes, children }: { percent: number; lanes: LaneView[]; children?: React.ReactNode }) {
  return (
    <div className="pk-ring" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="Avancement global">
      <span className="pk-halo" aria-hidden />
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} width={SIZE} height={SIZE}>
        {lanes.map((l) => {
          const r = RADII[l.source];
          const len = 2 * Math.PI * r;
          const f = l.state === 'done' ? 1 : l.fraction;
          return (
            <g key={l.source} className={`pk-arc src-${l.source} is-${l.state}`} transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}>
              <title>{`${SOURCE_LABELS[l.source]} : ${Math.round(f * 100)} %, ${l.step}`}</title>
              <circle className="track" cx={SIZE / 2} cy={SIZE / 2} r={r} />
              <circle className="value" cx={SIZE / 2} cy={SIZE / 2} r={r} strokeDasharray={len} strokeDashoffset={len * (1 - f)} style={{ opacity: f > 0 ? 1 : 0 }} />
            </g>
          );
        })}
      </svg>
      <div className="pk-ring-center">
        <span className="pk-percent"><AnimatedNumber value={percent} format={(n) => String(n)} /><small>%</small></span>
        {children}
      </div>
    </div>
  );
});

function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** Sous-étapes de l'élément en cours. Sans mesure de l'outil, la barre s'anime sans prétendre à un pourcentage. */
export function PackagesSteps({ sub, source, now }: { sub: SubView | null; source: PkgSource | null; now: number }) {
  return (
    <ol className={`pk-steps${source ? ` src-${source}` : ''}`} data-testid="packages-steps" aria-label="Sous-étapes">
      {(sub?.steps ?? []).map((s, i) => {
        const on = s.state === 'active';
        const m = on ? sub!.measure : null;
        const f = m?.total ? Math.min(1, m.done / m.total) : 0;
        return (
          <li key={i} className={`is-${s.state}${on && !m?.total ? ' is-blind' : ''}`} data-state={s.state} aria-current={on ? 'step' : undefined} title={s.state === 'skipped' ? `${s.label} : sans objet ici` : s.label}>
            <div className="bar"><i style={on && m?.total ? { width: `${f * 100}%` } : undefined} /></div>
            <span className="name">{s.state === 'done' && <Check size={11} strokeWidth={2.4} aria-label="fait" />}{s.label}</span>
            <small className="mono">{on ? `${m ? `${measureText(m)} · ` : ''}${formatElapsed(now - sub!.since)}` : s.state === 'skipped' ? 'sans objet' : '\u00a0'}</small>
          </li>
        );
      })}
    </ol>
  );
}

function Lane({ l }: { l: LaneView }) {
  const pct = Math.round((l.state === 'done' ? 1 : l.fraction) * 100);
  return (
    <li className={`pk-lane src-${l.source} is-${l.state}`} data-testid="packages-lane" data-source={l.source} data-state={l.state}>
      <i className="dot" aria-hidden />
      <b>{SOURCE_LABELS[l.source]}</b>
      <span className="step">{laneStep(l)}</span>
      <span className="mono">{l.done} / {l.total}{l.failed > 0 && ` · ${l.failed} en échec`}</span>
      <div className="bar"><i style={{ width: `${pct}%` }} /></div>
    </li>
  );
}

function Console({ lines }: { lines: ConsoleLine[] }) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <pre ref={ref} className="pk-console" onScroll={(e) => (stick.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 24)}>
      {lines.map((l, i) => (
        <span key={i} className={`src-${l.source}${/^(error|==> ERROR|erreur)/i.test(l.text) ? ' err' : ''}`}>{l.text}{'\n'}</span>
      ))}
    </pre>
  );
}

interface Props {
  progress: ProgressView;
  problem: Problem | null;
  fixing: string | null;
  lines: ConsoleLine[];
  onAnswer: (yes: boolean) => void;
  onCancel: () => void;
}

/** Mise à jour en cours : tout ce qui est affiché est mesuré (octets sur le disque, paquets installés, étapes des outils). */
export function PackagesShow({ progress: p, problem, fixing, lines, onAnswer, onCancel }: Props) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const c = p.current;
  const now = useNow();
  const quiet = problem || fixing ? null : quietText(p, now);
  const eta = formatEta(p.etaSec);
  const peak = p.speeds.length ? Math.max(...p.speeds) : 0;
  return (
    <section className="chart-panel pk-show" data-testid="packages-show">
      <div className="pk-stage">
        <PackagesRing percent={p.percent} lanes={p.lanes}>
          <span className="pk-count mono">{p.done} / {p.total}</span>
        </PackagesRing>
        <div className="pk-live">
          <div className={`pk-now${c ? ` src-${c.source}` : ''}`} data-testid="packages-current">
            <small>{problem ? 'En pause' : c ? c.step : fixing ?? 'Préparation'}</small>
            <motion.b key={problem ? 'question' : c?.name ?? 'rien'} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22 }}>{problem ? 'J’attends ta réponse' : c?.name ?? 'Un instant…'}</motion.b>
            <span className="mono">
              {!problem && c?.from ? versionText(c.from, c.to) : '\u00a0'}
              {quiet && <em className={quiet.stuck ? 'stuck' : ''} data-testid="packages-quiet">{quiet.text}</em>}
            </span>
          </div>
          {/* clé : au paquet suivant, les étapes repartent de zéro au lieu de se vider depuis celles du précédent */}
          <PackagesSteps key={`${c?.source}/${c?.name}`} sub={problem ? null : p.sub} source={c?.source ?? null} now={now} />
          <div className="pk-tiles">
            <div className="stat">
              <small>{p.download ? 'Téléchargement en cours' : 'Téléchargé'}</small>
              <div className="stat-value">{/* clé : un autre téléchargement est une autre mesure, le nombre n'y glisse pas depuis l'ancienne (« 697 Mo sur 91 Mo ») */}
                <AnimatedNumber key={p.download ? `en cours ${p.download.totalKB}` : 'total'} className="b" value={p.download?.doneKB ?? p.downloadedKB} />{p.download?.totalKB ? <span className="sub">sur {formatKB(p.download.totalKB)}</span> : null}</div>
              {p.download?.totalKB ? <div className="bar"><i className="tone-mem" style={{ width: `${Math.min(100, (p.download.doneKB / p.download.totalKB) * 100)}%` }} /></div> : <span className="sub">depuis le début</span>}
            </div>
            <div className="stat">
              <small>Vitesse</small>
              <div className="stat-value"><span className="b">{formatSpeed(p.speedKBs)}</span>{peak > 0 && <span className="sub">max {formatSpeed(peak)}</span>}</div>
              <Sparkline values={p.speeds} tone="mem" height={22} />
            </div>
            <div className="stat">
              <small>{p.kernels ? 'Paquets' : 'Mis à jour'}</small>
              <div className="stat-value"><AnimatedNumber className="b" value={p.done} format={String} /><span className="sub">sur {p.total}</span></div>
              <div className="bar"><i className="tone-psi" style={{ width: `${(p.done / Math.max(1, p.total)) * 100}%` }} /></div>
            </div>
            <div className="stat">
              <small>Temps écoulé</small>
              <div className="stat-value"><span className="b">{formatElapsed(now - p.startedAt)}</span></div>
              <span className="sub">{eta ? `téléchargé dans ${eta}` : '\u00a0'}</span>
            </div>
          </div>
          <ul className="pk-lanes">{p.lanes.map((l) => <Lane key={l.source} l={l} />)}</ul>
        </div>
      </div>

      {fixing && (
        <div className="pk-fix" role="status" data-testid="packages-fixing">
          <Wrench size={14} strokeWidth={2} /> <b>Correction automatique</b> {fixing}
        </div>
      )}
      {problem?.remedy && (
        <div className="pk-ask" role="alertdialog" aria-label={problem.title} data-testid="packages-problem">
          <Hammer size={16} strokeWidth={2} />
          <div>
            <b>{problem.title}{problem.packages.length > 0 && ` : ${problem.packages.join(', ')}`}</b>
            <p>{problem.detail}</p>
            <p>{problem.remedy.detail}</p>
          </div>
          <button data-testid="packages-skip" onClick={() => onAnswer(false)}>Passer</button>
          <button className="primary" data-testid="packages-fix" onClick={() => onAnswer(true)}>{problem.remedy.label}</button>
        </div>
      )}

      <div className="disk-foot">
        <button aria-expanded={open} data-testid="packages-console-toggle" onClick={() => setOpen(!open)}>
          <TerminalSquare size={13} strokeWidth={2} /> {open ? 'Masquer les détails' : 'Voir les détails'}
        </button>
        <button
          className="danger"
          data-testid="packages-cancel"
          disabled={stopping}
          title={p.cancellable ? 'Arrêter maintenant' : 'Une installation commencée va toujours à son terme : l’interrompre casserait le système'}
          onClick={() => {
            setStopping(true);
            onCancel();
          }}
        >
          <CircleStop size={13} strokeWidth={2} /> {stopping ? 'Arrêt demandé…' : p.cancellable ? 'Arrêter' : 'Arrêter après l’installation'}
        </button>
      </div>
      {open && <Console lines={lines} />}
    </section>
  );
}
