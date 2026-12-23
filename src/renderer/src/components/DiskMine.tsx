import { useEffect, useRef, useState, type ReactNode } from 'react';
import { File, Folder, FolderGit2, Lock, Trash2 } from 'lucide-react';
import type { FamilyId } from '../../../core/disk/families';
import type { Guard, ProjectItem, ProjectsView, SizeList } from '../../../core/disk/protect';
import { changedText, createLatest, sortProjects, type ProjectSort } from '../disk';
import { formatKB } from '../format';
import { ipcErrorMessage } from '../viewModel';

interface RowProps {
  testid: string; path: string; name: string; icon: ReactNode; sizeKB: number | null; share: number; sub?: string | null; warn?: boolean; guard: Guard; busy: boolean;
  onOpen?: () => void; onRemove: (path: string) => void;
}
/** Un élément : nom (cliquable si c'est un dossier), part du plus gros, taille, corbeille ou cadenas. */
function SizeRow({ testid, path, name, icon, sizeKB, share, sub, warn, guard, busy, onOpen, onRemove }: RowProps) {
  const refuse = guard && 'refuse' in guard ? guard.refuse : null;
  return (
    <li className="size-row" data-testid={testid} data-path={path}>
      {icon}
      <span className="name">
        {onOpen ? <button className="crumb-link" onClick={onOpen} title={path}>{name}</button> : <span title={path}>{name}</span>}
        {sub && <small className={warn ? 'warn' : ''}>{sub}</small>}
      </span>
      <span className="size-bar" aria-hidden><i style={{ width: `${Math.max(1, Math.round(100 * share))}%` }} /></span>
      <span className="size mono">{sizeKB === null ? '?' : formatKB(sizeKB)}</span>
      {refuse ? (
        <span className="lock" title={`Protégé : ${refuse}`} aria-label={`Protégé : ${refuse}`}><Lock size={13} strokeWidth={2} /></span>
      ) : (
        <button className="trash" data-testid="disk-remove" disabled={busy} title="Mettre à la corbeille…" aria-label={`Mettre ${name} à la corbeille`} onClick={() => onRemove(path)}>
          <Trash2 size={14} strokeWidth={1.9} />
        </button>
      )}
    </li>
  );
}

/** Contenu du dossier affiché par le soleil, du plus gros au plus petit ; entrer dans un dossier déplace les deux. */
export function DiskBySize({ path, rev, busy, familyOf, onEnter, onRemove }: {
  path: string; rev: number; busy: boolean; familyOf: (p: string) => FamilyId | null; onEnter: (p: string) => void; onRemove: (p: string) => void;
}) {
  const [list, setList] = useState<SizeList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState<string | null>(null);
  const latest = useRef(createLatest()).current;
  const wantAll = all === path;
  useEffect(() => {
    const req = latest.next();
    setError(null);
    window.procWatch.disk.list(path, wantAll).then(
      (l) => latest.isLatest(req) && setList(l),
      (e: unknown) => latest.isLatest(req) && setError(ipcErrorMessage(e)),
    );
  }, [path, rev, wantAll, latest]);
  if (error) return <div className="chart-empty small" role="alert">{error}</div>;
  if (!list || list.path !== path) return <div className="chart-empty small">Mesure du dossier…</div>;
  const top = Math.max(1, list.items[0]?.sizeKB ?? 1);
  return (
    <ul className="size-list" data-testid="disk-by-size">
      {list.items.map((i) => (
        <SizeRow key={i.path} testid="disk-size-row" path={i.path} name={i.name} sizeKB={i.sizeKB} share={i.sizeKB / top} guard={i.guard} busy={busy} onRemove={onRemove}
          icon={i.dir ? <Folder size={14} strokeWidth={1.9} aria-hidden /> : <File size={14} strokeWidth={1.9} aria-hidden />}
          sub={familyOf(i.path) ? 'récupérable : à cocher dans les familles' : null} onOpen={i.dir ? () => onEnter(i.path) : undefined} />
      ))}
      {list.rest && (
        <li className="size-row rest">
          <span />
          {list.rest.more ? (
            <button className="crumb-link" data-testid="disk-size-more" onClick={() => setAll(path)}>{list.rest.count > 1 ? `${list.rest.count} petits éléments : les voir` : '1 petit élément : le voir'}</button>
          ) : <span>{list.rest.count} autre{list.rest.count > 1 ? 's éléments' : ' élément'}</span>}
          <span />
          <span className="size mono">{formatKB(list.rest.sizeKB)}</span>
          <span />
        </li>
      )}
      {!list.items.length && !list.rest && <li className="chart-empty small">Dossier vide</li>}
    </ul>
  );
}

const FIRST = 8;
/** Projets : taille, ancienneté, et ce qui n'existe peut-être qu'ici. */
export function DiskProjects({ rev, busy, onEnter, onRemove, onOpenSettings }: { rev: number; busy: boolean; onEnter: (p: string) => void; onRemove: (p: string) => void; onOpenSettings?: () => void }) {
  const [view, setView] = useState<ProjectsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<ProjectSort>('size');
  const [open, setOpen] = useState(false);
  const latest = useRef(createLatest()).current;
  useEffect(() => {
    const req = latest.next();
    window.procWatch.disk.projects().then(
      (v) => latest.isLatest(req) && (setView(v), setError(null)),
      (e: unknown) => latest.isLatest(req) && setError(ipcErrorMessage(e)),
    );
  }, [rev, latest]);
  const items = view ? sortProjects(view.items, sort) : [];
  const top = Math.max(1, ...items.map((i) => i.sizeKB ?? 0));
  const row = (i: ProjectItem) => (
    <SizeRow key={i.path} testid="disk-project-row" path={i.path} name={i.name} sizeKB={i.sizeKB} share={(i.sizeKB ?? 0) / top} guard={i.guard} busy={busy} onRemove={onRemove}
      icon={<FolderGit2 size={14} strokeWidth={1.9} aria-hidden />} sub={i.sizeKB === 0 ? 'vide' : [changedText(i.changedAt), i.risk ?? 'tout est envoyé (git)'].join(' · ')} warn={!!i.risk && i.sizeKB !== 0} onOpen={() => onEnter(i.path)} />
  );
  return (
    <section className="chart-panel" data-testid="disk-projects">
      <div className="chart-panel-head">
        <h3>Mes projets</h3>
        <span className="spacer" />
        <div className="view-toggle pk-tabs" role="group" aria-label="Trier les projets">
          <button className={sort === 'size' ? 'active' : ''} aria-pressed={sort === 'size'} onClick={() => setSort('size')}>Les plus gros</button>
          <button className={sort === 'age' ? 'active' : ''} aria-pressed={sort === 'age'} data-testid="disk-projects-age" onClick={() => setSort('age')}>Les plus vieux</button>
        </div>
      </div>
      {error ? <div className="chart-empty small" role="alert">{error}</div> : !view ? <div className="chart-empty small">Analyse des projets…</div> : !items.length ? (
        <div className="chart-empty small">
          Aucun dossier de projets.{onOpenSettings && <> <button className="crumb-link" onClick={onOpenSettings}>En choisir un</button></>}
        </div>
      ) : (
        <>
          <ul className="size-list">{(open ? items : items.slice(0, FIRST)).map(row)}</ul>
          {!open && items.length > FIRST && <button className="crumb-link size-all" data-testid="disk-projects-more" onClick={() => setOpen(true)}>Voir les {items.length - FIRST} autres</button>}
        </>
      )}
    </section>
  );
}
