import { describe, expect, it } from 'vitest';
import { historyView, mergeRuns, parsePacmanLog, type RunRecord } from './history';

const LOG = `[2026-11-01T10:00:00-0400] [PACMAN] Running 'pacman -Suy'
[2026-11-01T10:00:01-0400] [PACMAN] starting full system upgrade
[2026-11-01T10:05:00-0400] [ALPM] running '00-timeshift-autosnap.hook'...
[2026-11-01T10:05:00-0400] [ALPM-SCRIPTLET] Tagged snapshot '2026-11-01_10-05-00': ondemand
[2026-11-01T10:05:01-0400] [ALPM] transaction started
[2026-11-01T10:05:03-0400] [ALPM] upgraded bash (5.3-1 -> 5.3-2)
[2026-11-01T10:05:04-0400] [ALPM] upgraded zlib (1:1.3-1 -> 1:1.3-2)
[2026-11-01T10:05:05-0400] [ALPM] transaction completed
[2026-11-20T09:00:00-0500] [PAMAC] synchronizing package lists
[2026-11-21T08:00:00-0500] [PACMAN] Running 'pacman -U --config /etc/pacman.conf -- /x/yay.pkg.tar.zst'
[2026-11-21T08:00:01-0500] [ALPM] transaction started
[2026-11-21T08:00:02-0500] [ALPM] installed go (2:1.26-1)
[2026-11-21T08:00:02-0500] [ALPM] transaction completed
[2026-11-21T08:02:00-0500] [PACMAN] Running 'pacman -Rs go'
[2026-11-21T08:02:01-0500] [ALPM] transaction started
[2026-11-21T08:02:02-0500] [ALPM] removed go (2:1.26-1)
[2026-11-21T08:02:02-0500] [ALPM] transaction completed
[2026-12-01T10:00:00-0500] [PACMAN] Running 'pacman -Syu'
[2026-12-01T10:00:01-0500] [PACMAN] starting full system upgrade
[2026-12-01T10:05:01-0500] [ALPM] transaction started
[2026-12-01T10:05:03-0500] [ALPM] upgraded bash (5.3-2 -> 5.3-3)
[2026-12-01T10:05:05-0500] [ALPM] transaction completed
`;
const T = (s: string) => Date.parse(s);
const now = T('2026-12-23T12:00:00-05:00');
const run: RunRecord = { at: T('2026-12-01T10:00:00-05:00'), durationMs: 600_000, outcome: 'partial', downloadedKB: 2048, snapshot: 'x', fixes: ['Réessayer'], failed: [{ name: 'argagg', reason: 'r' }], flatpak: [{ name: 'darktable', from: '5.4', to: '5.6' }] };

describe('historique', () => {
  it('lit le journal : mises à jour complètes, transactions rapprochées réunies', () => {
    const e = parsePacmanLog(LOG);
    expect(e.map((x) => [x.kind, x.updated.length, x.installed.length, x.removed.length])).toEqual([['full', 2, 0, 0], ['other', 0, 1, 1], ['full', 1, 0, 0]]);
    expect(e.slice(1).map((x) => x.snapshot)).toEqual([null, null]);
    expect(e[0]).toMatchObject({ at: T('2026-11-01T10:05:01-04:00'), snapshot: '2026-11-01_10-05-00', updated: [{ name: 'bash', from: '5.3-1', to: '5.3-2' }, { name: 'zlib', from: '1:1.3-1', to: '1:1.3-2' }] });
  });
  it('un passage de l’app absorbe les transactions faites pendant lui', () => {
    const m = mergeRuns(parsePacmanLog(LOG), [run]);
    expect(m).toHaveLength(3);
    expect(m[0]).toMatchObject({ kind: 'app', outcome: 'partial', updated: [{ name: 'bash' }, { name: 'darktable', source: 'flatpak' }], failed: [{ name: 'argagg' }] });
  });
  it('statistiques sur douze mois', () => {
    const { stats } = historyView(LOG, `${JSON.stringify(run)}\ncoupé{`, '', now);
    expect(stats.months).toHaveLength(12);
    expect(stats.months.slice(-2)).toEqual([{ key: '2026-11', updated: 2 }, { key: '2026-12', updated: 2 }]);
    expect(stats).toMatchObject({ updated12: 4, updatedAll: 4, lastFull: T('2026-12-01T10:05:01-05:00'), app: { runs: 1, downloadedKB: 2048, fixes: 1 } });
    expect(Math.round(stats.everyDays!)).toBe(30);
    expect(stats.top[0]).toEqual({ name: 'bash', count: 2 });
  });
  it('recherche d’un paquet dans tout l’historique, et limite', () => {
    const v = historyView(LOG, '', 'BASH', now);
    expect(v.entries.map((e) => e.updated.map((c) => c.to))).toEqual([['5.3-3'], ['5.3-2']]);
    expect(historyView(LOG, '', '', now, 1)).toMatchObject({ more: 2, entries: [{ kind: 'full' }] });
    expect(historyView('', '', '', now)).toMatchObject({ entries: [], stats: { lastFull: null, since: null, everyDays: null } });
  });
});
