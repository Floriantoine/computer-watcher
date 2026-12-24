// src/recorder/recorder.ts
import { APP_DISPLAY_NAME } from '../core/appName';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, homedir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { appFocused, desktopMessage, desktopAllowed, desktopText, DESKTOP_TITLES, parseFocusState, type AlertEvent, type AlertsConfig } from '../core/alerts';
import { cachesOffer, cachesOutcomeMessage, tmpCachesEvent, type TmpCacheId, type TmpCaches, type TmpCachesOutcome } from '../core/tmpCaches';
import { createAntigel, type AntigelController, type AntigelDeps } from '../core/antigel/controller';
import type { AntigelConfig } from '../core/antigel/config';
import { parseAntigelState, type AntigelState } from '../core/antigel/state';
import { readStateFileBounded } from '../core/antigel/stateFile';
import { createFridge, type Fridge, type FridgeDeps } from '../core/antigel/fridge';
import { takeFridgeRequests } from '../core/antigel/fridgeRequest';
import { classifyGroups, type InstanceDecision } from '../core/classify/classify';
import { readPackageHints } from '../core/classify/packageJson';
import { CpuTracker } from '../core/collector/cpuTracker';
import { readListeningPorts } from '../core/collector/ports';
import { readProcesses, type CwdEntry } from '../core/collector/readProcesses';
import { readSystem } from '../core/collector/readSystem';
import { readInteractivePressure, type MemPressure } from '../core/collector/interactivePressure';
import { loadConfig } from '../core/config';
import { buildGroups } from '../core/grouping/buildGroups';
import { claudeDirs } from '../core/grouping/claudeDirs';
import { createProjectRootCache } from '../core/grouping/projectRootCache';
import { isDevTool } from '../core/grouping/rules';
import { readEarlyoomThresholds } from '../core/forecast/earlyoom';
import { diskThresholdKB, initialDiskAlertState, shouldRecordDiskLow, type DiskAlertState } from '../core/disk/alert';
import { watchedPartitions, type Partition } from '../core/disk/partitions';
import { familyRoots, type FamilyMeasure } from '../core/disk/families';
import { measureFamilies, readFamiliesFile, writeFamiliesFile } from '../core/disk/measure';
import { MarginBuffer, SNOOZE_MS, alertText, conditionHeld, forecast, stepAlert, type AlertState, type Forecast } from '../core/forecast/forecast';
import { readSnooze, writeSnooze } from '../core/forecast/snooze';
import { historyBackups, openHistoryDb, rollback } from '../core/history/db';
import {
  detectGap, insertEvent, lastDiskLowByMount, lastEventTs, lastSampleTs, parseEarlyoom, parseJournalLine, ruleEventsSince, shouldRecordPressure, shouldRecordTmpfs, takeAppEvents, lastSystemRunTs, lastUpdates,
  type TmpfsAlertState,
} from '../core/history/events';
import { shouldAnnounce, type UpdatesDetail } from '../core/packages/updates';
import { historyCovers, queryCulprits, queryInactive } from '../core/history/queries';
import type { ProcInfo } from '../core/types';
import type { KillFn } from '../core/kill';
import { compileProtection, type Protection } from '../core/protection';
import { ProcGrowth } from '../core/rules/growth';
import { accumulateSimulation, simulationCredit, type SimStats } from '../core/rules/simulation';
import { readSimStatsFile, writeSimStatsFile } from '../core/rules/simulationFile';
import { emptyRuleState, evaluateRules, memUsedPercent, needsClassification, restoreRuleState, ruleRevision, type RuleState } from '../core/rules/engine';
import type { Rule, RuleIssue, RulesConfig } from '../core/rules/types';
import type { Group, RecorderConfig as RecCfg } from '../core/types';
import { flattenGroup } from '../core/snapshot';
import { aggregateHour, aggregateMinute, clearAll, leakCandidates, purge } from '../core/history/maintenance';
import { HistoryWriter } from '../core/history/writer';
import { antigelStatePath, appEventsPath, clearRequestPath, dbPath, diskFamiliesPath, diskMeasureRequestPath, focusStatePath, forecastSnoozePath, rulesSimulationPath, statusPath } from '../core/paths';
import type { RecorderConfig, RecorderStatus, SystemInfo } from '../core/types';
import type { Notifier } from './notify';
import { createRuleRunner } from './ruleRunner';
import { BUILD_ID } from '../core/buildId';

/** Âge maximal d'un dossier de travail lu (comme l'app). */
const CWD_MAX_AGE_MS = 30_000;

/** Attente maximale de la mesure des caches de /tmp avant d'envoyer la notification tmpfs (sans le bouton). */
const TMP_CACHES_MEASURE_WAIT_MS = 5_000;

export interface RecorderDeps {
  dataDir: string;
  configDir: string;
  procRoot?: string;
  now?: () => number;
  cpuCount?: number;
  log?: (msg: string) => void;
  /** Notifications du bureau (absent : aucune). */
  notifier?: Notifier;
  /** Lance ou réveille l'app avec ces arguments (bouton « Ouvrir ») ; absent : notifications sans bouton. */
  launchApp?: (args: string[]) => void;
  /** Fichier d'état de focus de l'app (défaut : focusStatePath). */
  focusFile?: string;
  /** Seuils d'earlyoom pour la prévision (défaut : /etc/default/earlyoom). */
  earlyoomFile?: string;
  /**
   * Signal des règles actives. Absent : aucun signal possible (chaque envoi échoue en NOKILL). Le service réel passe
   * serviceKill() ; les tests un espion.
   */
  kill?: KillFn;
  /** Pid du service (défaut : process.pid) : lui et ses ancêtres ne sont jamais visés. */
  selfPid?: number;
  /** Uid courant (défaut : process.getuid()). */
  currentUid?: number;
  /** Dossier de l'app, jamais visée (défaut : null). */
  appRoot?: string | null;
  /** Minuterie de l'escalade SIGTERM → SIGKILL (défaut : setTimeout). */
  ruleTimers?: { setTimeout(fn: () => void, ms: number): unknown };
  /**
   * Horloge monotone des règles (cooldown, quotas, pauses, durées) ; défaut : performance.now() (CLOCK_MONOTONIC, ne recule
   * jamais). L'horloge murale (`now`) ne sert qu'à l'historique.
   */
  monoNow?: () => number;
  /** Taille et libre d'un point de montage, en Ko (défaut : statfs(2)). */
  statfs?: (mount: string) => { sizeKB: number; availKB: number };
  /** Contenu de /proc/self/mountinfo (défaut : lu à chaque relecture des partitions). */
  mountinfo?: () => string;
  /**
   * Racine des cgroups, pour la pression mémoire du bureau et des applis (session.slice, app.slice…). Défaut :
   * /sys/fs/cgroup avec le vrai /proc ; aucune avec un faux /proc (tests : jamais les vrais cgroups) ; null : aucune.
   */
  cgroupRoot?: string | null;
  /** Mesure des familles récupérables (défaut : du à basse priorité sous HOME / XDG). */
  diskMeasure?: () => Promise<FamilyMeasure[]>;
  /**
   * Anti-gel : client systemd et lectures de cgroups. Absent (tests, PROC_WATCH_NO_ANTIGEL=1) : anti-gel inactif, aucun
   * appel D-Bus, aucun fichier d'état.
   */
  antigel?: Omit<AntigelDeps, 'log' | 'monoNow' | 'initialSlices'>;
  /** Anti-gel lot 3 (« mettre au frigo ») : FreezeUnit / ThawUnit et memory.reclaim. Actif seulement avec `antigel`. */
  fridge?: Omit<FridgeDeps, 'log' | 'monoNow'>;
  /** Mises à jour du système en attente (réseau, sans droit administrateur) ; null : vérification incomplète. Absent : aucune. */
  findUpdates?: () => Promise<UpdatesDetail | null>;
  /**
   * Caches connus de /tmp (Jest, Node.js…) : mesurés avant la notification tmpfs (bouton « Vider les caches (X) » à partir
   * de 100 Mo vidables), vidés par le service lui-même au clic (rien à lancer, même sous pression). Absent : sans ce bouton.
   */
  tmpCaches?: { measure(): Promise<TmpCaches>; empty(ids: TmpCacheId[]): Promise<TmpCachesOutcome> };
}

/** statfs(2) en Ko : taille totale et place disponible pour un utilisateur ordinaire (f_bavail). */
export function readStatfs(mount: string): { sizeKB: number; availKB: number } {
  const s = statfsSync(mount);
  return { sizeKB: Math.round((s.blocks * s.bsize) / 1024), availKB: Math.round((s.bavail * s.bsize) / 1024) };
}

/** Seuil d'activité de « inactive depuis T » : un processus sous procMinCpuPercent n'est pas enregistré, donc pas « actif ». */
export function inactiveCpuThreshold(cfg: RecCfg): number {
  return Math.max(1, cfg.procMinCpuPercent);
}

export interface Recorder {
  start(): void;
  tick(): void;
  minuteJob(): void;
  reloadConfig(): void;
  setEarlyoomSource(s: 'ok' | 'unavailable'): void;
  onEarlyoomLine(line: string): void;
  stop(): void;
  status(): RecorderStatus;
  config(): RecorderConfig;
  /**
   * Notification du bureau pour une alerte déjà enregistrée (id = id de l'événement) : selon son canal, sauf si l'app est
   * au premier plan, au plus une par type par `desktopMinIntervalMin`. Ne bloque jamais (promesse non attendue).
   * Point d'entrée de la prévision ② : insérer l'événement `forecast`, puis appeler `notifyAlert`.
   */
  notifyAlert(e: AlertEvent): void;
  /** Dernière prévision d'épuisement de la mémoire (null : pas assez d'échantillons). */
  forecast(): Forecast | null;
  /** Compteurs des règles (tests, mesures) : classements faits pour les règles, évaluations. */
  stats(): { classifyRuns: number; ruleEvaluations: number };
  /** Attend la fin des appels systemd de l'anti-gel en vol (tests). */
  antigelIdle(): Promise<void>;
  /** Délai avant une passe anti-gel rapprochée (racine de travail encore trop jeune au dernier passage), null sinon. */
  antigelRecheckMs(): number | null;
  /**
   * Passe anti-gel seule, entre deux ticks : lecture de /proc et regroupement, puis déplacements ; ni échantillon, ni
   * règles, ni prévision, ni CPU (la mesure de CPU du tick suivant n'est pas raccourcie).
   */
  antigelPass(): void;
}

const M = 60_000;
const H = 3600_000;
/** Le nettoyage des processus/groupes orphelins (parcours complet) ne tourne qu'une minute sur 10. */
const ORPHANS_EVERY = 10;
/** Au-delà, une alerte n'est plus envoyée sur le bureau (rattrapage). */
const MAX_DESKTOP_AGE_MS = 5 * M;
/** Seuils d'earlyoom relus toutes les 10 min (Réglages › earlyoom peut les changer). */
const THRESHOLDS_EVERY_MS = 10 * M;
/** Écriture d'une alerte de prévision en échec : nouvel essai après 10 s, puis 20 s, 40 s… jusqu'à 5 min. */
const RETRY_FIRST_MS = 10_000;
const RETRY_MAX_MS = 5 * M;
/** Sans prévision plus de 6 min après le démarrage : « indisponible » (moins de 5 échantillons en 5 min). */
const FORECAST_WARMUP_MS = 6 * M;
/** Partitions surveillées (mountinfo) relues au plus toutes les 60 s. */
const PARTITIONS_EVERY_MS = 60_000;
/** Au redémarrage, les alertes disk_low des dernières 24 h retiennent la suivante (pas de doublon). */
const DISK_LOW_MEMORY_MS = 24 * H;
/** Familles du disque mesurées une fois par jour ; après un échec, nouvel essai au plus tôt 1 h plus tard. */
const FAMILIES_EVERY_MS = 24 * H;
const FAMILIES_RETRY_MS = H;
/** Mises à jour du système : première vérification 10 min après le démarrage (réseau prêt), puis toutes les 6 h ; 1 h après un échec. */
const UPDATES_FIRST_MS = 10 * M;
const UPDATES_EVERY_MS = 6 * H;
const UPDATES_RETRY_MS = H;
/** Règles : ports en écoute relus au plus toutes les 60 s (classement des instances). */
const RULE_PORTS_EVERY_MS = 60_000;
/** Règles : cache des décisions de classement vidé toutes les 60 s (durée du cache de package.json). */
const RULE_DECISIONS_MAX_AGE_MS = 60_000;

export function createRecorder(deps: RecorderDeps): Recorder {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.error(m));
  const procRoot = deps.procRoot ?? '/proc';
  const cgroupRoot = deps.cgroupRoot !== undefined ? deps.cgroupRoot : procRoot === '/proc' ? '/sys/fs/cgroup' : null;
  const ncpu = deps.cpuCount ?? Math.max(1, cpus().length);
  const tracker = new CpuTracker();
  const cmdlineCache = new Map<string, string>();
  const projectRootOf = createProjectRootCache();
  // Dossier de travail : lu pour les outils de dev (projets) ; pour tous les processus dès qu'un dossier de projet est
  // protégé (sinon next-server, php, ruby… d'un projet protégé arriveraient au moteur et à l'anti-gel sans cwd). Lectures
  // gardées 30 s par processus, comme dans l'app.
  let anyProjectProtected = false;
  const wantCwd = (name: string, cmdline: string) => anyProjectProtected || isDevTool(name, cmdline);
  const cwdEntries = new Map<string, CwdEntry>();
  const readOpts = () => ({ wantCwd, cmdlineCache, cwdCache: { entries: cwdEntries, now: now(), maxAgeMs: CWD_MAX_AGE_MS } });
  // Outils Claude détachés : rangés dans Claude (seuls les outils de dev ont leur dossier de travail lu ici, sauf projet protégé).
  const claudeConfigDirs = claudeDirs();
  const loadedInitial = loadConfig(deps.configDir, { write: false });
  /** Config illisible ou invalide : dit dans l'état du service (Réglages) et le journal, jamais corrigé ici. */
  let configWarning = loadedInitial.warning;
  let dbWarning: string | null = null;
  const initial = loadedInitial.config;
  let cfg: RecorderConfig = initial.recorder;
  let alertsCfg: AlertsConfig = initial.alerts;
  let rulesCfg: RulesConfig = initial.rules;
  let overrides = initial.classify.overrides;
  let detectPorts = initial.classify.detectPorts;
  let protection: Protection = compileProtection(initial.protected, initial.protectedProjects ?? []);
  anyProjectProtected = (initial.protectedProjects ?? []).length > 0;
  let antigelCfg: AntigelConfig = initial.antigel;
  /** Une seule ligne par ensemble de règles invalides, et seulement quand il change (la config est relue à chaque écriture). */
  let lastIssues = '';
  const logRuleIssues = (issues: RuleIssue[] | undefined) => {
    const key = JSON.stringify(issues ?? []);
    if (key === lastIssues) return;
    lastIssues = key;
    const list = issues ?? [];
    if (!list.length) return;
    const n = list.filter((i) => i.index >= 0).length;
    const parts = list.slice(0, 5).map((i) => (i.index < 0 ? i.error : `${i.name ? `« ${i.name} »` : `n° ${i.index + 1}`} (${i.error})`));
    log(`règles: ${n} règle${n > 1 ? 's' : ''} ignorée${n > 1 ? 's' : ''} : ${parts.join(' ; ')}${list.length > 5 ? ' ; …' : ''}`);
  };
  logRuleIssues(loadedInitial.ruleIssues);
  /** Dernière notification du bureau par type (anti-spam). */
  const lastDesktop = new Map<string, number>();
  let db: DatabaseSync | null = null;
  let writer: HistoryWriter | null = null;
  let lastMinute = 0;
  /** Première heure pas encore close dans les tables horaires. */
  let lastHour = 0;
  let purges = 0;
  const st: RecorderStatus = { pid: process.pid, startedAt: now(), lastSampleAt: null, lastError: null, earlyoomSource: 'unavailable', dbSizeBytes: 0, warning: null, buildId: BUILD_ID };

  type Job = 'tick' | 'minute' | 'earlyoom' | 'rules' | 'antigel';
  const jobErrors: Record<Job, string | null> = { tick: null, minute: null, earlyoom: null, rules: null, antigel: null };
  const errorAt: Record<Job, number> = { tick: 0, minute: 0, earlyoom: 0, rules: 0, antigel: 0 };
  let errSeq = 0;
  st.jobErrors = jobErrors;
  let lastPressureTs: number | null = null;
  let tmpfs: TmpfsAlertState = { lastTs: null, armed: false, belowSince: null };
  // Prévision ② : marge glissante sur 6 min, seuils d'earlyoom, anti-répétition (30 min) et « Ignorer 30 min ».
  const margins = new MarginBuffer();
  let thresholds = readEarlyoomThresholds(deps.earlyoomFile);
  let thresholdsAt = now();
  let lastForecast: Forecast | null = null;
  let forecastState: AlertState = { lastAlertAt: null, snoozedUntil: null, holdingSince: null };
  /** Échec durable de l'écriture de l'alerte : délai courant (0 : pas d'échec), prochain essai, dernier message journalisé. */
  let retryMs = 0;
  let retryAt = 0;
  const snoozeFile = () => forecastSnoozePath(deps.dataDir);
  // Disque : partitions surveillées, état de l'alerte par point de montage, dernière erreur journalisée (une ligne par changement).
  const statfs = deps.statfs ?? readStatfs;
  const readMountinfo = deps.mountinfo ?? (() => readFileSync('/proc/self/mountinfo', 'utf8'));
  let partitions: Partition[] = [];
  let partitionsAt: number | null = null;
  let diskAlerts = new Map<string, DiskAlertState>();
  let diskLastLow = new Map<string, number>();
  let diskError = '';
  let measuring = false;
  let measureTriedAt: number | null = null;
  const measure = deps.diskMeasure ?? (() => measureFamilies(familyRoots(process.env, homedir())));
  let updatesAt = now() + UPDATES_FIRST_MS;
  let lookingForUpdates = false;
  const diskLog = (msg: string) => {
    if (msg === diskError) return;
    diskError = msg;
    if (msg) log(msg);
  };

  const writeStatus = () => {
    try {
      const size = (p: string) => (existsSync(p) ? statSync(p).size : 0);
      st.dbSizeBytes = size(dbPath(deps.dataDir)) + size(`${dbPath(deps.dataDir)}-wal`);
      const tmp = `${statusPath(deps.dataDir)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
      renameSync(tmp, statusPath(deps.dataDir));
    } catch (e) {
      log(`status: ${(e as Error).message}`);
    }
  };

  /** lastError = erreur non nulle la plus récente ; chaque travail n'efface que la sienne. */
  const refreshLastError = () => {
    let best: Job | null = null;
    for (const j of ['tick', 'minute', 'earlyoom', 'rules', 'antigel'] as Job[]) if (jobErrors[j] && (!best || errorAt[j] > errorAt[best])) best = j;
    st.lastError = best ? jobErrors[best] : null;
  };
  const ok = (job: Job) => {
    jobErrors[job] = null;
    refreshLastError();
  };
  const fail = (job: Job, where: string, e: unknown) => {
    jobErrors[job] = `${where}: ${(e as Error).message ?? String(e)}`;
    errorAt[job] = ++errSeq;
    refreshLastError();
    log(jobErrors[job]!);
    writeStatus();
  };

  const readFocus = () => {
    try {
      return parseFocusState(readFileSync(deps.focusFile ?? focusStatePath(deps.dataDir), 'utf8'));
    } catch {
      return null;
    }
  };

  /** `always` : sans l'anti-spam par type (une notification à chaque action d'une règle). */
  const notifyAlert = (e: AlertEvent, always = false): void => {
    const notifier = deps.notifier;
    if (!notifier) return;
    try {
      if (alertsCfg.channels[e.type] !== 'both') return;
      const t = now();
      // ligne de journal rattrapée en retard : l'alerte reste dans l'app (pop-up), pas sur le bureau
      if (t - e.ts > MAX_DESKTOP_AGE_MS) return;
      if (appFocused(readFocus(), t)) return; // l'app au premier plan montre déjà le pop-up
      if (!always && !desktopAllowed(lastDesktop, e.type, t, alertsCfg.desktopMinIntervalMin)) return;
      lastDesktop.set(e.type, t);
      const launch = deps.launchApp;
      const { title, body } = desktopMessage(e);
      // Prévision : « Libérer… » ouvre l'app sur l'alerte (kill groupé pré-rempli, rien sans confirmation) ; « Ignorer 30 min ».
      const actions = e.type === 'forecast'
        ? [...(launch ? [{ id: 'free', label: 'Libérer…' }] : []), { id: 'snooze', label: 'Ignorer 30 min' }]
        : launch ? [{ id: 'open', label: e.type === 'disk_low' ? 'Voir le disque' : e.type === 'updates' ? 'Voir les mises à jour' : 'Ouvrir' }] : [];
      const send = (offer: ReturnType<typeof cachesOffer>) =>
        notifier
          .notify({ title, body, ...(e.type === 'updates' ? { urgency: 'normal' as const, icon: 'system-software-update' } : { urgency: 'critical' as const }), actions: offer ? [...actions, { id: 'empty-caches', label: offer.label }] : actions })
          .then(
            (choice) => {
              if (choice === 'open' || choice === 'free') launch?.([`--alert=${e.id}`]);
              else if (choice === 'snooze') snooze(now() + SNOOZE_MS);
              else if (choice === 'empty-caches' && offer) emptyCachesFromNotification(offer.ids);
            },
            (err: unknown) => log(`notification: ${(err as Error)?.message ?? String(err)}`),
          );
      // tmpfs : caches connus mesurés d'abord (≤ 3 s, en arrière-plan) ; mesure en échec ou bloquée plus de 5 s :
      // notification sans le bouton (l'alerte n'attend jamais davantage)
      if (e.type === 'tmpfs' && deps.tmpCaches) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), TMP_CACHES_MEASURE_WAIT_MS)));
        void Promise.race([deps.tmpCaches.measure().then(cachesOffer, () => null), timeout])
          .then((offer) => {
            clearTimeout(timer);
            return send(offer);
          })
          // jamais de rejet non géré : il ferait tomber le service
          .catch((err: unknown) => log(`notification: ${(err as Error)?.message ?? String(err)}`));
      } else void send(null);
    } catch (err) {
      log(`notification: ${(err as Error).message}`);
    }
  };
  const alert = (id: number, ts: number, type: AlertEvent['type'], groupKey: string | null, groupLabel: string | null, detail: Record<string, unknown>) =>
    notifyAlert({ id, ts, type, groupKey, groupLabel, detail });

  /**
   * Mises à jour trouvées : une seule annonce existe à la fois. Plus rien en attente : elle disparaît ; rien de neuf : ses nombres
   * sont tenus à jour sans déranger ; du neuf : elle est remplacée et annoncée (au plus une fois par jour).
   */
  const announceUpdates = (d: DatabaseSync, found: UpdatesDetail) => {
    const ts = now();
    const prev = lastUpdates(d);
    if (shouldAnnounce(found, prev, lastSystemRunTs(d), ts)) {
      d.exec("DELETE FROM events WHERE type = 'updates'");
      alert(insertEvent(d, ts, 'updates', null, found), ts, 'updates', null, null, found);
    } else if (prev && !found.total) d.exec("DELETE FROM events WHERE type = 'updates'");
    else if (prev) d.prepare('UPDATE events SET detail = ? WHERE id = ?').run(JSON.stringify({ ...found, keys: prev.keys }), prev.id);
  };

  /** « Vider les caches (X) » d'une notification tmpfs : vidage par le service, événement tmp_clean, notification du résultat. */
  const emptyCachesFromNotification = (ids: TmpCacheId[]) => {
    deps.tmpCaches
      ?.empty(ids)
      .then((out) => {
        const ev = tmpCachesEvent(out, now());
        if (ev && db) {
          try {
            insertEvent(db, ev.ts, 'tmp_clean', null, ev.detail);
          } catch (err) {
            log(`caches de /tmp : événement non enregistré : ${(err as Error).message}`);
          }
        }
        const m = cachesOutcomeMessage(out);
        void deps.notifier?.notify({ title: `${APP_DISPLAY_NAME} — ${DESKTOP_TITLES.tmpfs}`, body: desktopText(m.message), urgency: 'normal', actions: [] });
      })
      // vidage en échec ou résultat inattendu : journalisé, jamais un rejet non géré (il ferait tomber le service)
      .catch((err: unknown) => log(`caches de /tmp : ${(err as Error)?.message ?? String(err)}`));
  };

  /** « Ignorer 30 min » : retenu en mémoire et dans le fichier d'état (survit à un redémarrage du service). */
  const snooze = (until: number) => {
    forecastState = { ...forecastState, snoozedUntil: Math.max(forecastState.snoozedUntil ?? 0, until) };
    try {
      writeSnooze(snoozeFile(), forecastState.snoozedUntil!, now());
    } catch (e) {
      log(`prévision: « Ignorer » non enregistré : ${(e as Error).message}`);
    }
  };

  /** Prévision après l'écriture du tick ; une erreur ici ne fait pas échouer le tick. */
  const runForecast = (d: DatabaseSync, ts: number, system: SystemInfo) => {
    try {
      margins.push({ ts, memAvailableKB: system.memAvailableKB, swapFreeKB: system.swapFreeKB, memTotalKB: system.memTotalKB, swapTotalKB: system.swapTotalKB });
      const f = forecast(margins.samples(), thresholds, ts);
      lastForecast = f;
      st.forecast = f ? 'ok' : ts - st.startedAt < FORECAST_WARMUP_MS ? 'warming' : 'unavailable';
      const r = stepAlert(f, forecastState, ts);
      if (!r.alert) {
        forecastState = r.state;
        return;
      }
      // pas d'alerte : la condition reste « tenue » (holdingSince), lastAlertAt inchangé
      const holding = { ...forecastState, holdingSince: r.state.holdingSince };
      // « Ignorer 30 min » cliqué dans le pop-up de l'app (fichier écrit par le main)
      const fileSnooze = readSnooze(snoozeFile(), ts);
      if (fileSnooze !== null && ts < fileSnooze) {
        forecastState = { ...holding, snoozedUntil: Math.max(holding.snoozedUntil ?? 0, fileSnooze) };
        return;
      }
      if (ts < retryAt) {
        forecastState = holding;
        return;
      }
      let id: number;
      let detail: Record<string, unknown>;
      try {
        const top = queryCulprits(d, ts, { now: ts, detailHours: cfg.detailHours, intervalSec: cfg.intervalSec }, 5, 5)
          .filter((c) => c.deltaKB > 0)
          .slice(0, 2)
          .map((c) => ({ key: c.key, label: c.label, deltaKB: c.deltaKB }));
        const swapPct = system.swapTotalKB > 0 ? (100 * (system.swapTotalKB - system.swapFreeKB)) / system.swapTotalKB : null;
        const { body } = alertText(f!, top, swapPct);
        detail = {
          etaMin: Math.round(f!.etaMin! * 10) / 10, marginKB: Math.round(f!.marginKB), slopeKBPerMin: Math.round(f!.slopeKBPerMin),
          decliningMinutes: f!.decliningMinutes, top, body,
        };
        id = insertEvent(d, ts, 'forecast', null, detail);
      } catch (e) {
        // base verrouillée ou pleine : nouvel essai espacé, une ligne de journal par changement de délai
        const next = retryMs ? Math.min(retryMs * 2, RETRY_MAX_MS) : RETRY_FIRST_MS;
        if (next !== retryMs) log(`prévision: alerte non enregistrée (${(e as Error).message}), nouvel essai dans ${Math.round(next / 1000)} s`);
        retryMs = next;
        retryAt = ts + retryMs;
        forecastState = holding;
        return;
      }
      if (retryMs) log("prévision: enregistrement des alertes rétabli");
      retryMs = 0;
      retryAt = 0;
      forecastState = r.state;
      alert(id, ts, 'forecast', null, null, detail);
    } catch (e) {
      log(`prévision: ${(e as Error).message}`);
    }
  };

  // Règles automatiques (⑥) : état (quotas, dépassements), classement à la demande, exécution.
  const selfPid = deps.selfPid ?? process.pid;
  const currentUid = deps.currentUid ?? process.getuid?.() ?? -1;
  const appRoot = deps.appRoot ?? null;
  let ruleState: RuleState = emptyRuleState();
  const counters = { classifyRuns: 0, ruleEvaluations: 0 };
  const decisions = new Map<string, InstanceDecision>();
  let decisionsAt = 0;
  let rulePorts = new Map<number, number[]>();
  let rulePortsAt = 0;
  const noKill: KillFn = (pid, signal) => {
    log(`règles: aucun kill injecté, ${signal} non envoyé au processus ${pid}`);
    throw Object.assign(new Error('kill absent'), { code: 'NOKILL' });
  };
  const mono = deps.monoNow ?? (() => performance.now());
  /** Pids du groupe Claude au dernier tick (revérifiés avant chaque signal). */
  let claudePids: ReadonlySet<number> = new Set();
  /**
   * Crédit de Simulation (m-3) : accumulé ici seulement, tick après tick, pour chaque règle en Simulation activée avec
   * l'interrupteur allumé (durée monotone plafonnée à 4 × intervalle par tick, et une évaluation). Persisté dans
   * rules-simulation.json (lu par le main au passage en Active) au plus une fois par minute.
   */
  let simStats: SimStats = {};
  let simDirty = false;
  let simSavedAt: number | null = null;
  let lastRulesMono: number | null = null;
  const saveSim = (force = false) => {
    if (!simDirty) return;
    const m = mono();
    if (!force && simSavedAt !== null && m - simSavedAt >= 0 && m - simSavedAt < 60_000) return;
    try {
      writeSimStatsFile(rulesSimulationPath(deps.dataDir), simStats);
      simDirty = false;
      simSavedAt = m;
    } catch (e) {
      log(`règles: crédit de Simulation non enregistré : ${(e as Error).message}`);
    }
  };
  /** Croissance par processus sur 5 min, pour (c) ; alimentée seulement si une règle de prévision est activée. */
  let growth: ProcGrowth | null = null;
  /**
   * Mode effectif : une règle Active sans crédit de Simulation (≥ 10 min et ≥ 1 évaluation, même condition) est traitée
   * en Simulation, avec une ligne de journal par règle.
   */
  const demoted = new Set<string>();
  const effective = (r: Rule): Rule => {
    if (r.mode !== 'active') {
      demoted.delete(r.id);
      return r;
    }
    const c = simulationCredit(simStats, r);
    if (c.ok) {
      demoted.delete(r.id);
      return r;
    }
    if (!demoted.has(r.id)) {
      demoted.add(r.id);
      log(`règles: « ${r.name} » Active traitée en Simulation : crédit de Simulation insuffisant (encore ${c.minutesLeft} min, ${c.evaluations} évaluation${c.evaluations > 1 ? 's' : ''})`);
    }
    return { ...r, mode: 'simulate' };
  };
  /** Révision de la règle si elle peut encore agir maintenant (sinon null) : relue avant SIGTERM et SIGKILL. */
  const currentRevision = (ruleId: string): string | null => {
    if (!rulesCfg.enabled) return null;
    const r = rulesCfg.list.find((x) => x.id === ruleId);
    if (!r || !r.enabled) return null;
    const e = effective(r);
    return e.mode === 'active' ? ruleRevision(e) : null;
  };
  let runner: ReturnType<typeof createRuleRunner> | null = null;
  const ruleRunner = (d: DatabaseSync) =>
    (runner ??= createRuleRunner({
      // relecture complète (dossier de travail de chaque processus : appartenance à Claude par ~/.claude)
      db: d, kill: deps.kill ?? noKill, readProcs: () => readProcesses(procRoot, { cmdlineCache }), selfPid, currentUid, appRoot,
      isProtected: (name, cwd) => protection.isProtected(name, cwd),
      notify: (e) => notifyAlert(e, e.type === 'rule_action'),
      setTimeout: (fn, ms) => (deps.ruleTimers ?? { setTimeout: (f: () => void, t: number) => setTimeout(f, t) }).setTimeout(fn, ms),
      now, monoNow: mono, log, ruleRevision: currentRevision, claudeDirs: claudeConfigDirs, claudePids: () => claudePids,
      frozenPids: () => fridge?.frozenPids() ?? noPids,
    }));

  const classifyForRules = (groups: Group[], ts: number) => {
    counters.classifyRuns++;
    if (!(ts - decisionsAt >= 0 && ts - decisionsAt < RULE_DECISIONS_MAX_AGE_MS)) {
      decisions.clear();
      decisionsAt = ts;
    }
    if (!detectPorts) rulePorts = new Map();
    else if (!(ts - rulePortsAt >= 0 && ts - rulePortsAt < RULE_PORTS_EVERY_MS)) {
      rulePortsAt = ts;
      const pids = groups.filter((g) => g.kind === 'project' || g.kind === 'deleted').flatMap((g) => flattenGroup(g).map((p) => p.pid));
      rulePorts = pids.length ? readListeningPorts(pids, procRoot) : new Map();
      decisions.clear();
    }
    return classifyGroups(groups, { overrides, ports: rulePorts, pkg: (root) => readPackageHints(root), isProtected: protection.isProtected, memo: decisions });
  };

  /**
   * Espace libre de chaque partition surveillée (une ligne par disque réel et par tick) et alerte disk_low. Dans son propre
   * try : une erreur ici ne casse jamais l'échantillonnage de la mémoire.
   */
  const runDisk = (d: DatabaseSync, ts: number) => {
    try {
      if (partitionsAt === null || !(ts - partitionsAt >= 0 && ts - partitionsAt < PARTITIONS_EVERY_MS)) {
        partitions = watchedPartitions(readMountinfo(), (m) => {
          try {
            return statfs(m).sizeKB;
          } catch {
            return null;
          }
        });
        partitionsAt = ts;
      }
      const ins = d.prepare('INSERT OR REPLACE INTO disk_samples(ts, mount, size_kb, avail_kb) VALUES (?, ?, ?, ?)');
      const errors: string[] = [];
      for (const p of partitions) {
        let s: { sizeKB: number; availKB: number };
        try {
          s = statfs(p.mount);
        } catch (e) {
          errors.push(`${p.mount} : ${(e as Error).message}`);
          continue;
        }
        const sizeKB = Math.round(s.sizeKB);
        const availKB = Math.round(s.availKB);
        if (!(sizeKB > 0) || !(availKB >= 0)) continue;
        ins.run(ts, p.mount, sizeKB, availKB);
        const thresholdKB = Math.round(diskThresholdKB(sizeKB, cfg.diskAlertPercent, cfg.diskAlertGB));
        const prev = diskAlerts.get(p.mount) ?? initialDiskAlertState(diskLastLow.get(p.mount) ?? null, ts);
        const r = shouldRecordDiskLow({ mount: p.mount, sizeKB, availKB }, thresholdKB, prev, ts);
        if (r.record) {
          const detail = { mount: p.mount, availKB, sizeKB, thresholdKB };
          // état retenu seulement après l'écriture : un échec est retenté au tick suivant
          try {
            alert(insertEvent(d, ts, 'disk_low', null, detail), ts, 'disk_low', null, null, detail);
          } catch (e) {
            errors.push(`alerte ${p.mount} non enregistrée : ${(e as Error).message}`);
            diskAlerts.set(p.mount, prev);
            continue;
          }
        }
        diskAlerts.set(p.mount, r.state);
      }
      diskLog(errors.length ? `disque: ${errors.join(' ; ')}` : '');
    } catch (e) {
      diskLog(`disque: ${(e as Error).message}`);
    }
  };

  /**
   * Règles après l'écriture du tick, dans leur propre try : une erreur ici ne casse jamais l'échantillonnage. `m` : instant
   * monotone du début du tick, lu avec `ts` (un tick lent pendant un étouffement n'est jamais pris pour une veille).
   */
  const runRules = (
    d: DatabaseSync, ts: number, m: number, groups: Group[], procs: readonly ProcInfo[], system: SystemInfo, cpuPercent: number, pressure: MemPressure | null,
  ) => {
    // interrupteur général éteint, ou aucune règle activée : rien (pas même de classement ni de simulation, ni de crédit)
    if (!rulesCfg.enabled || !rulesCfg.list.some((r) => r.enabled)) {
      lastRulesMono = null;
      growth = null;
      return;
    }
    try {
      counters.ruleEvaluations++;
      const intervalMs = cfg.intervalSec * 1000;
      const delta = lastRulesMono === null ? 0 : Math.min(Math.max(0, m - lastRulesMono), 4 * intervalMs);
      lastRulesMono = m;
      const before = JSON.stringify(simStats);
      simStats = accumulateSimulation(simStats, rulesCfg.list, rulesCfg.enabled, delta);
      if (JSON.stringify(simStats) !== before) simDirty = true;
      saveSim();
      claudePids = new Set(groups.filter((g) => g.kind === 'claude').flatMap((g) => g.pids));
      const rules = rulesCfg.list.map((r) => (r.enabled ? effective(r) : r));
      const classification = needsClassification(rules, rulesCfg.enabled) ? classifyForRules(groups, ts) : null;
      const wantsForecast = rulesCfg.list.some((r) => r.enabled && r.condition.kind === 'forecast');
      const fc = wantsForecast && lastForecast ? { forecast: lastForecast, held: conditionHeld(lastForecast, forecastState, ts) } : null;
      const opts = { now: ts, detailHours: cfg.detailHours, intervalSec: cfg.intervalSec };
      if (wantsForecast) {
        growth ??= new ProcGrowth(intervalMs);
        growth.push(m, procs);
      } else growth = null;
      const procGrowthKB = fc?.held && growth ? growth.growth(m) : null;
      const out = evaluateRules({
        // ralentissement toléré jusqu'à 4 × intervalle ; veille ou saut d'horloge (écart murale/monotone) dès 2 ×
        now: m, wallNow: ts, maxGapMs: 4 * intervalMs, maxSkewMs: 2 * intervalMs,
        enabled: rulesCfg.enabled, rules, groups, classification, forecast: fc, procGrowthKB,
        // (d) anti-gel : RAM utilisée d'après MemAvailable, CPU total du tick (premier tick : 0 %, aucune mesure de CPU),
        // pression mémoire du bureau et des applis (repli : la machine ; null sans PSI)
        system: {
          memUsedPercent: memUsedPercent(system), cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : null, memTotalKB: system.memTotalKB, cpuCount: ncpu,
          pressure,
        },
        // sans historique couvrant toute la période (service récent, trou d'enregistrement) : null, rien n'est « inactif »
        inactive: (targets, since) => {
          const active = historyCovers(d, since, ts) ? queryInactive(d, targets, since, opts, inactiveCpuThreshold(cfg)) : null;
          // lot 3 : une période au frigo (0 % de CPU) n'est jamais de l'inactivité : vu au frigo depuis `since` → actif
          if (active && fridge) for (const t of targets) if (fridge.frozenSince(t.pid, since)) active.add(`${t.pid}:${t.startTicks}`);
          return active;
        },
        isProtected: protection.isProtected, appRoot, currentUid, selfPid, frozenPids: fridge?.frozenPids() ?? noPids,
      }, ruleState);
      ruleRunner(d).run(out);
      if (jobErrors.rules) ok('rules');
    } catch (e) {
      fail('rules', 'règles', e);
    }
  };

  // Anti-gel (lot 1) : plafond global du travail, budgets, déplacements ; état écrit pour la fenêtre (0600).
  let antigel: AntigelController | null = null;
  let fridge: Fridge | null = null;
  const noPids: ReadonlySet<number> = new Set();
  const readAntigelSlices = (): Record<string, string | null> => {
    try {
      // même lecture bornée que le main : jamais un lien symbolique suivi, jamais bloqué sur un FIFO
      const text = readStateFileBounded(antigelStatePath(deps.dataDir));
      return (text === null ? null : parseAntigelState(text))?.slices ?? {};
    } catch {
      return {};
    }
  };
  const writeAntigelState = (s: AntigelState) => {
    const p = antigelStatePath(deps.dataDir);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    renameSync(tmp, p);
  };
  /**
   * Lot 3 (« mettre au frigo ») : à chaque tick, dans son propre try et même si l'échantillonnage a échoué (disque plein, base
   * en erreur, service sans base) : demandes de la fenêtre, réveils, balayage des gelés oubliés, état publié.
   */
  let lastSwapFreeKB = 0;
  const runFridge = () => {
    if (!fridge) return;
    try {
      const ts = now();
      const state: AntigelState = antigel?.state() ?? {
        version: 1, at: ts, enabled: false, status: 'unavailable', reason: 'service d’enregistrement sans base', memTotalKB: 0, reserveKB: null,
        slice: null, projects: [], slices: {}, lastError: null, tickMs: 0, dbusCalls: 0,
      };
      fridge.tick({ ts, antigel: state, swapFreeKB: lastSwapFreeKB, requests: takeFridgeRequests(deps.dataDir, ts) });
      if (antigel) writeAntigelState({ ...antigel.state(), ...fridge.publish() });
    } catch (e) {
      log(`anti-gel (frigo) : ${(e as Error).message}`);
    }
  };
  /** Après l'écriture du tick, dans son propre try : une erreur ici ne casse jamais l'échantillonnage. */
  const runAntigel = (d: DatabaseSync, ts: number, procs: readonly ProcInfo[], groups: Group[], system: SystemInfo) => {
    if (!antigel) return;
    try {
      const ooms = antigel.tick({
        ts, procs, groups, system, config: antigelCfg, currentUid, selfPid, appRoot, isProtected: protection.isProtected, home: homedir(),
        claudeDirs: claudeConfigDirs, projectRootOf, frozenSlices: fridge?.frozenSlices(),
      });
      lastSwapFreeKB = system.swapFreeKB;
      for (const o of ooms) insertEvent(d, ts, 'antigel_oom', o.root ? `project:${o.root}` : null, { unit: o.unit, root: o.root, kills: o.kills, ...(o.budget ? { budget: true } : {}) });
      // avec le frigo, l'état est écrit par runFridge (après lui, même si l'échantillonnage échoue)
      if (!fridge) writeAntigelState(antigel.state());
      if (jobErrors.antigel) ok('antigel');
    } catch (e) {
      // texte affiché dans Réglages (erreurs du service) : nom de la fonctionnalité dans l'interface
      fail('antigel', 'Plafond de travail', e);
    }
  };

  const rec: Recorder = {
    config: () => cfg,
    notifyAlert: (e) => notifyAlert(e),
    forecast: () => lastForecast,
    status: () => ({ ...st }),
    stats: () => ({ ...counters }),
    antigelIdle: async () => {
      await antigel?.idle();
      await fridge?.idle();
    },
    antigelRecheckMs: () => (db ? (antigel?.recheckMs() ?? null) : null),
    antigelPass() {
      const d = db;
      if (!d || !antigel) return;
      try {
        const ts = now();
        // cpuPercent à 0 : l'anti-gel ne s'en sert pas, et le CpuTracker garde l'intervalle du tick
        const procs = readProcesses(procRoot, readOpts()).map((p) => ({ ...p, cpuPercent: 0 }));
        const groups = buildGroups(procs, {
          home: homedir(), currentUid, isProtected: protection.isProtected, othersThreshold: { memMB: 0, cpuPercent: 0 }, projectRootOf, claudeDirs: claudeConfigDirs,
        });
        runAntigel(d, ts, procs, groups, readSystem(procRoot));
        if (fridge) writeAntigelState({ ...antigel.state(), ...fridge.publish() });
      } catch (e) {
        fail('antigel', 'Plafond de travail', e);
      }
    },

    start() {
      mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
      // lot 3 : avant tout ce qui peut échouer (base…) : aucun projet ne reste gelé d'une vie précédente du service
      if (deps.antigel && deps.fridge) {
        fridge = createFridge({ ...deps.fridge, log, monoNow: mono });
        try {
          fridge.startupThawSync();
        } catch (e) {
          log(`anti-gel (frigo) : ${(e as Error).message}`);
        }
      }
      // crédit de Simulation des règles (accumulé par ce service seulement)
      simStats = readSimStatsFile(rulesSimulationPath(deps.dataDir)) ?? {};
      lastRulesMono = null;
      let opened: ReturnType<typeof openHistoryDb>;
      try {
        opened = openHistoryDb(dbPath(deps.dataDir), { now });
      } catch (e) {
        if ((e as { code?: string }).code !== 'HISTORY_DB_NEWER') throw e;
        // base d'une version plus récente : on reste inactif (aucune écriture), sans planter en boucle
        jobErrors.tick = `Base d'historique créée par une version plus récente de ${APP_DISPLAY_NAME} : enregistrement suspendu`;
        errorAt.tick = ++errSeq;
        refreshLastError();
        log(jobErrors.tick);
        writeStatus();
        return;
      }
      db = opened.db;
      writer = new HistoryWriter(db);
      dbWarning = opened.warning;
      st.warning = configWarning ?? dbWarning;
      if (configWarning) log(configWarning);
      if (opened.warning) log(opened.warning);
      if (opened.recreated) {
        insertEvent(db, now(), 'gap', null, { reason: 'base illisible, recréée', backup: opened.recreated });
      }
      const gap = detectGap(lastSampleTs(db), now(), cfg.intervalSec);
      if (gap) insertEvent(db, now(), 'gap', null, gap);
      const last = lastSampleTs(db);
      const current = Math.floor(now() / M) * M;
      // reprend à la minute du dernier échantillon (l'agrégation est idempotente) ; les échantillons plus vieux que detailHours sont déjà purgés
      // dernier échantillon daté dans le futur (horloge reculée depuis) : on reprend à maintenant
      lastMinute = last === null ? current : last > now() ? current - M : Math.max(Math.floor(last / M) * M, current - cfg.detailHours * 3600_000);
      lastHour = Math.floor(lastMinute / H) * H;
      lastPressureTs = lastEventTs(db, 'pressure');
      tmpfs = { lastTs: lastEventTs(db, 'tmpfs'), armed: false, belowSince: null };
      diskAlerts = new Map();
      diskLastLow = lastDiskLowByMount(db, now() - DISK_LOW_MEMORY_MS);
      partitionsAt = null;
      // pas de nouvelle alerte de prévision juste après un redémarrage du service
      forecastState = { lastAlertAt: lastEventTs(db, 'forecast'), snoozedUntil: readSnooze(snoozeFile(), now()), holdingSince: null };
      // quotas et pauses des règles : survivent à un redémarrage du service
      try {
        // tout ce qui est daté dans le futur (horloge revenue en arrière) est relu aussi, compté comme « maintenant »
        // m-1 : référence = la dernière mesure enregistrée (un saut d'horloge en avant pendant l'arrêt ne libère rien)
        const lastRecorded = lastSampleTs(db);
        const ref = lastRecorded !== null && lastRecorded < now() ? lastRecorded : now();
        ruleState = restoreRuleState(ruleEventsSince(db, ref - H), now(), mono(), lastRecorded);
      } catch (e) {
        log(`règles: état non restauré : ${(e as Error).message}`);
      }
      if (deps.antigel) antigel = createAntigel({ ...deps.antigel, log, monoNow: mono, initialSlices: readAntigelSlices() });
      writeStatus();
    },

    tick() {
      if (!db || !writer) return;
      try {
        const ts = now();
        // instant monotone du tick, lu avec l'heure murale : les règles comparent les deux pour détecter une veille
        const tickMono = mono();
        const procs = tracker.update(readProcesses(procRoot, readOpts()), ts);
        const system = readSystem(procRoot);
        // pression mémoire du bureau et des applis (PSI full de session.slice, app.slice, sessions) : un projet freiné par
        // son budget dans cwatch.slice n'y compte pas ; repli sur la machine sans cgroups lisibles
        const pressure = readInteractivePressure({ cgroupRoot, uid: currentUid, globalFull10: system.psiFull10 ?? null });
        const groups = buildGroups(procs, {
          home: homedir(),
          currentUid,
          isProtected: protection.isProtected,
          othersThreshold: { memMB: 0, cpuPercent: 0 },
          projectRootOf,
          claudeDirs: claudeConfigDirs,
        });
        const cpuPercent = procs.reduce((s, p) => s + p.cpuPercent, 0) / ncpu;
        try {
          writer.writeTick({ ts, system, cpuPercent, groups, procs }, cfg);
        } catch (e) {
          // historique impossible à écrire (disque plein…) : la prévision, le plafond et les règles protègent quand même la
          // machine, avec les mesures en mémoire ; chacun a son propre try
          runForecast(db, ts, system);
          runAntigel(db, ts, procs, groups, system);
          runRules(db, ts, tickMono, groups, procs, system, cpuPercent, pressure);
          throw e;
        }
        // alerte « Pression mémoire » : même signal que la règle (la colonne d'historique reste la PSI some de la machine)
        if (pressure && shouldRecordPressure(pressure.percent, lastPressureTs, ts)) {
          const detail = { psi: pressure.percent, scope: pressure.scope };
          alert(insertEvent(db, ts, 'pressure', null, detail), ts, 'pressure', null, null, detail);
          lastPressureTs = ts;
        }
        const thresholdKB = cfg.tmpfsAlertMB * 1024;
        const r = shouldRecordTmpfs(system.shmemKB, thresholdKB, tmpfs, ts);
        // état retenu seulement après l'écriture : un échec est retenté au tick suivant
        if (r.record) {
          const detail = { shmemKB: system.shmemKB, thresholdKB };
          alert(insertEvent(db, ts, 'tmpfs', null, detail), ts, 'tmpfs', null, null, detail);
        }
        tmpfs = r.state;
        runDisk(db, ts);
        runForecast(db, ts, system);
        runAntigel(db, ts, procs, groups, system);
        runRules(db, ts, tickMono, groups, procs, system, cpuPercent, pressure);
        st.lastSampleAt = ts;
        ok('tick');
        writeStatus();
      } catch (e) {
        fail('tick', 'tick', e);
      }
    },

    minuteJob() {
      const d = db;
      const w = writer;
      if (!d || !w) return;
      const t = now();
      let firstError: string | null = null;
      // chaque étape est isolée : une étape en échec ne bloque pas les suivantes (notamment la purge)
      const step = (name: string, fn: () => void) => {
        try {
          fn();
        } catch (e) {
          log(`minute(${name}): ${(e as Error).message}`);
          firstError ??= `${name}: ${(e as Error).message ?? String(e)}`;
        }
      };
      step('seuils earlyoom', () => {
        if (t - thresholdsAt < THRESHOLDS_EVERY_MS && t >= thresholdsAt) return;
        thresholds = readEarlyoomThresholds(deps.earlyoomFile);
        thresholdsAt = t;
      });
      step('clear-request', () => {
        if (existsSync(clearRequestPath(deps.dataDir))) {
          clearAll(d);
          w.forget();
          lastMinute = Math.floor(t / M) * M;
          lastHour = Math.floor(lastMinute / H) * H;
          rmSync(clearRequestPath(deps.dataDir), { force: true });
        }
      });
      step('familles disque', () => {
        if (measuring) return;
        const req = diskMeasureRequestPath(deps.dataDir);
        const requested = existsSync(req);
        const f = readFamiliesFile(diskFamiliesPath(deps.dataDir));
        const stale = !f || !(t - f.at >= 0 && t - f.at < FAMILIES_EVERY_MS);
        const retryOk = measureTriedAt === null || !(t - measureTriedAt >= 0 && t - measureTriedAt < FAMILIES_RETRY_MS);
        if (!requested && !(stale && retryOk)) return;
        if (requested) rmSync(req, { force: true });
        measuring = true;
        measureTriedAt = t;
        // en arrière-plan (du à basse priorité) : la minute suivante n'attend pas
        measure()
          .then((families) => writeFamiliesFile(diskFamiliesPath(deps.dataDir), { at: t, families }))
          .catch((e: unknown) => log(`disque: mesure des familles : ${(e as Error)?.message ?? String(e)}`))
          .finally(() => {
            measuring = false;
          });
      });
      step('agrégation', () => {
        const current = Math.floor(t / M) * M;
        // horloge reculée (heure matérielle locale corrigée par NTP après le démarrage) : sans cela, plus rien ne serait agrégé
        // avant d'avoir rattrapé l'ancienne heure
        if (lastMinute > current) {
          lastMinute = current - M;
          lastHour = Math.floor(lastMinute / H) * H;
        }
        while (lastMinute < current) {
          aggregateMinute(d, lastMinute);
          lastMinute += M;
        }
      });
      step('agrégation horaire', () => {
        // heures dont toutes les minutes sont agrégées, puis l'heure en cours (recalculée à chaque minute)
        const open = Math.floor(lastMinute / H) * H;
        while (lastHour < open) {
          aggregateHour(d, lastHour);
          lastHour += H;
        }
        aggregateHour(d, open);
      });
      step('événements app', () => {
        const taken = takeAppEvents(appEventsPath(deps.dataDir));
        d.exec('BEGIN');
        try {
          for (const e of taken.events) insertEvent(d, e.ts, e.type, e.groupKey, e.detail);
          d.exec('COMMIT');
        } catch (e) {
          rollback(d);
          throw e;
        }
        taken.ack();
        // mise à jour faite depuis l'app : l'annonce est revue tout de suite
        if (taken.events.some((e) => e.type === 'packages_run')) updatesAt = t;
      });
      step('mises à jour', () => {
        // horloge reculée : jamais plus d'un intervalle d'attente
        updatesAt = Math.min(updatesAt, t + UPDATES_EVERY_MS);
        if (!deps.findUpdates || lookingForUpdates || t < updatesAt || alertsCfg.channels.updates === 'none') return;
        lookingForUpdates = true;
        updatesAt = t + UPDATES_EVERY_MS;
        // en arrière-plan : la minute suivante n'attend pas le réseau
        deps.findUpdates()
          .then((found) => {
            if (found && db) announceUpdates(db, found);
            if (!found) updatesAt = now() + UPDATES_RETRY_MS;
          })
          .catch((e: unknown) => {
            updatesAt = now() + UPDATES_RETRY_MS;
            log(`mises à jour: ${(e as Error)?.message ?? String(e)}`);
          })
          .finally(() => {
            lookingForUpdates = false;
          });
      });
      step('fuites', () => {
        for (const l of leakCandidates(d, t, cfg.leakMinMinutes, cfg.leakMinGrowthMB)) {
          const detail = { growthKB: l.growthKB, memKB: l.memKB, minutes: cfg.leakMinMinutes };
          alert(insertEvent(d, t, 'leak', l.key, detail), t, 'leak', l.key, l.label, detail);
        }
      });
      step('purge', () => {
        const orphans = purges++ % ORPHANS_EVERY === 0;
        purge(d, t, cfg.detailHours, cfg.summaryDays, { orphans });
        if (orphans) w.forget(); // des lignes procs ont pu disparaître
      });
      step('copies de sécurité', () => {
        const cut = t - cfg.summaryDays * 86400_000;
        for (const b of historyBackups(dbPath(deps.dataDir))) if (b.ts < cut) rmSync(b.file, { force: true });
      });
      if (firstError) fail('minute', 'minute', new Error(firstError));
      else {
        ok('minute');
        writeStatus();
      }
    },

    reloadConfig() {
      const loaded = loadConfig(deps.configDir, { write: false });
      if (loaded.warning !== configWarning) {
        configWarning = loaded.warning;
        if (configWarning) log(`${configWarning} ; règles et plafond éteints en attendant, autres réglages gardés`);
        st.warning = configWarning ?? dbWarning;
        writeStatus();
      }
      const c = loaded.config;
      // fichier abîmé (virgule de trop…) : règles et plafond éteints (repli), le reste garde ses dernières valeurs valides,
      // liste protégée comprise
      if (loaded.invalid) {
        rulesCfg = c.rules;
        antigelCfg = c.antigel;
        return;
      }
      cfg = c.recorder;
      alertsCfg = c.alerts;
      if (JSON.stringify(c.classify.overrides) !== JSON.stringify(overrides) || c.classify.detectPorts !== detectPorts) decisions.clear();
      overrides = c.classify.overrides;
      detectPorts = c.classify.detectPorts;
      protection = compileProtection(c.protected, c.protectedProjects ?? []);
      anyProjectProtected = (c.protectedProjects ?? []).length > 0;
      logRuleIssues(loaded.ruleIssues);
      rulesCfg = c.rules;
      antigelCfg = c.antigel;
    },

    setEarlyoomSource(s) {
      st.earlyoomSource = s;
      writeStatus();
    },

    onEarlyoomLine(line) {
      if (!db) return;
      const j = parseJournalLine(line);
      const k = j && parseEarlyoom(j.message);
      if (!j || !k) return;
      let id: number;
      try {
        id = insertEvent(db, j.ts, 'earlyoom_kill', null, k);
      } catch (e) {
        fail('earlyoom', 'earlyoom', e);
        return;
      }
      ok('earlyoom');
      alert(id, j.ts, 'earlyoom_kill', null, null, k);
    },

    stop() {
      // lot 3 : rien ne reste au frigo quand le service s'arrête (dégel synchrone, borné), avant tout ce qui peut lever
      try {
        fridge?.thawAllSync();
      } catch (e) {
        log(`anti-gel (frigo) : ${(e as Error).message}`);
      }
      fridge = null;
      db?.close();
      db = null;
      writer = null;
      runner = null;
      antigel = null;
      saveSim(true);
    },
  };
  // lot 3 : le frigo tourne à chaque tick, dans son propre try, même si l'échantillonnage échoue ou n'a pas de base
  const sample = rec.tick;
  rec.tick = () => {
    try {
      sample();
    } finally {
      runFridge();
    }
  };
  return rec;
}
