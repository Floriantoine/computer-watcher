// Alerte « mises à jour disponibles » du service d'enregistrement (fausse vérification, fausse horloge, faux notificateur).
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import type { AlertChannel } from '../core/alerts';
import { makeProcRoot } from '../core/collector/fakeProc';
import { DEFAULT_CONFIG } from '../core/config';
import { formatAppEvent } from '../core/history/events';
import type { UpdatesDetail } from '../core/packages/updates';
import { appEventsPath } from '../core/paths';
import type { NotifyRequest } from './notify';
import { createRecorder } from './recorder';

const M = 60_000;
const H = 60 * M;
const found = (...keys: string[]): UpdatesDetail => ({ total: keys.length, pacman: keys.length, aur: 0, flatpak: 0, kernels: keys.filter((k) => k.startsWith('linux')).map((k) => k.split(' ')[0]!), keys });

function setup(first: UpdatesDetail | null | Error, channel: AlertChannel = 'both') {
  const base = mkdtempSync(join(tmpdir(), 'pw-ru-'));
  const [procRoot, configDir, dataDir] = [makeProcRoot(1000), join(base, 'cfg'), join(base, 'data')];
  writeFileSync(join(procRoot, 'meminfo'), 'MemTotal: 32000000 kB\nMemAvailable: 16000000 kB\nSwapTotal: 2000000 kB\nSwapFree: 1000000 kB\n');
  writeFileSync(join(procRoot, 'loadavg'), '1.00 1.00 1.00 1/100 999\n');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ ...DEFAULT_CONFIG, alerts: { ...DEFAULT_CONFIG.alerts, channels: { ...DEFAULT_CONFIG.alerts.channels, updates: channel } } }));
  let t = Date.parse('2026-12-23T12:00:00Z');
  let next = first;
  const log = vi.fn();
  const findUpdates = vi.fn(async () => {
    if (next instanceof Error) throw next;
    return next;
  });
  const notify = vi.fn(async (_r: NotifyRequest): Promise<string | null> => 'open');
  const launchApp = vi.fn();
  const rec = createRecorder({
    statfs: () => ({ sizeKB: 1e9, availKB: 5e8 }), diskMeasure: async () => [], dataDir, configDir, procRoot, now: () => t, cpuCount: 4, log,
    notifier: { notify, state: () => 'actions' }, launchApp, focusFile: join(dataDir, 'app-focus.json'), findUpdates,
  });
  rec.start();
  /** Avance de `ms`, puis fait le travail de la minute et laisse finir la vérification. */
  const pass = async (ms: number) => {
    t += ms;
    rec.minuteJob();
    await new Promise((r) => setTimeout(r, 5));
  };
  const rows = () => {
    const db = new DatabaseSync(join(dataDir, 'metrics.db'), { readOnly: true });
    try {
      return (db.prepare("SELECT id, ts, detail FROM events WHERE type = 'updates' ORDER BY id").all() as { id: number; ts: number; detail: string }[]).map((r) => ({ ...r, detail: JSON.parse(r.detail) as UpdatesDetail }));
    } finally {
      db.close();
    }
  };
  return { rec, notify, launchApp, findUpdates, log, pass, rows, now: () => t, dataDir, set: (x: typeof next) => (next = x) };
}

test('première vérification après 10 min, puis toutes les 6 h ; annonce discrète qui mène à la page Paquets', async () => {
  const s = setup(found('linux73 7.3.10', 'vim 9'));
  await s.pass(5 * M);
  expect(s.findUpdates).not.toHaveBeenCalled();
  await s.pass(5 * M);
  expect(s.rows()).toMatchObject([{ detail: { total: 2, kernels: ['linux73'] } }]);
  expect(s.notify.mock.calls[0]![0]).toMatchObject({ urgency: 'normal', icon: 'system-software-update', title: 'Computer Watcher — Mises à jour', actions: [{ id: 'open', label: 'Voir les mises à jour' }] });
  expect(s.notify.mock.calls[0]![0].body).toContain('dont le noyau linux73');
  expect(s.launchApp).toHaveBeenCalledWith([`--alert=${s.rows()[0]!.id}`]);
  await s.pass(5 * H);
  expect(s.findUpdates).toHaveBeenCalledTimes(1);
  await s.pass(H);
  expect(s.findUpdates).toHaveBeenCalledTimes(2);
  s.rec.stop();
});

test('une seule annonce à la fois : nombres tenus à jour sans déranger, remplacée le lendemain s’il y a du neuf, retirée quand tout est à jour', async () => {
  const s = setup(found('a 2'));
  await s.pass(10 * M);
  const [first] = s.rows();
  s.set(found('a 2', 'b 2'));
  await s.pass(6 * H);
  expect(s.rows()).toMatchObject([{ id: first!.id, ts: first!.ts, detail: { total: 2, keys: ['a 2'] } }]);
  expect(s.notify).toHaveBeenCalledTimes(1);
  await s.pass(20 * H);
  expect(s.rows()).toHaveLength(1);
  expect(s.rows()[0]!.ts).toBe(s.now());
  expect(s.notify).toHaveBeenCalledTimes(2);
  s.set(found());
  await s.pass(6 * H);
  expect(s.rows()).toEqual([]);
  s.rec.stop();
});

test('mise à jour faite depuis l’app : revue dans la minute, et silence pendant 24 h', async () => {
  const s = setup(found('a 2'));
  await s.pass(10 * M);
  s.set(found());
  appendFileSync(appEventsPath(s.dataDir), formatAppEvent({ ts: s.now(), type: 'packages_run', groupKey: null, detail: { outcome: 'done', updated: 1, failed: [], removed: [], durationMs: 1 } }));
  await s.pass(M);
  expect(s.rows()).toEqual([]);
  s.set(found('c 3'));
  await s.pass(6 * H);
  expect(s.rows()).toEqual([]);
  await s.pass(19 * H);
  expect(s.rows()).toHaveLength(1);
  s.rec.stop();
});

test('changement de noyau depuis l’app : ce n’est pas une mise à jour, l’annonce n’est pas retenue', async () => {
  const s = setup(found());
  await s.pass(10 * M);
  s.set(found('a 2'));
  appendFileSync(appEventsPath(s.dataDir), formatAppEvent({ ts: s.now(), type: 'packages_run', groupKey: null, detail: { outcome: 'done', updated: 3, failed: [], removed: [], durationMs: 1, kernels: { added: ['linux612'], dropped: [] } } }));
  await s.pass(M);
  expect(s.rows()).toHaveLength(1);
  s.rec.stop();
});

test('réseau coupé ou erreur : rien d’annoncé, rien d’effacé, nouvel essai une heure plus tard', async () => {
  const s = setup(null);
  await s.pass(10 * M);
  expect(s.rows()).toEqual([]);
  s.set(new Error('boum'));
  await s.pass(H);
  expect(s.log).toHaveBeenCalledWith('mises à jour: boum');
  s.set(found('a 2'));
  await s.pass(59 * M);
  expect(s.findUpdates).toHaveBeenCalledTimes(2);
  await s.pass(M);
  expect(s.rows()).toHaveLength(1);
  s.set(null);
  await s.pass(6 * H);
  expect(s.rows()).toHaveLength(1);
  s.rec.stop();
});

test('canal « Rien » : aucune vérification, donc aucun réseau ; pop-up seulement : pas de notification', async () => {
  const none = setup(found('a 2'), 'none');
  await none.pass(7 * H);
  expect(none.findUpdates).not.toHaveBeenCalled();
  none.rec.stop();
  const popup = setup(found('a 2'), 'popup');
  await popup.pass(10 * M);
  expect([popup.rows().length, popup.notify.mock.calls.length]).toEqual([1, 0]);
  popup.rec.stop();
});
