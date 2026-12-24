import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, MotionConfig, motion, useIsPresent } from 'motion/react';
import { compileProtection } from '../../core/protection';
import type { Category, Config, ConfigState, Culprit, GroupSummary, InstanceSummary, KillResult, KillSignal, KillTarget, ProcNode, Snapshot } from '../../core/types';
import { bulkDialogTitle, chunkTargets, freeBlockedReason, freeCandidates, runBulkKill, type BulkRequest, type Preset } from './bulkKill';
import { AlertPopups, useAlertPopups } from './components/AlertPopups';
import { notificationTarget } from './alertPopups';
import { EarlyoomSetupPopup, useEarlyoomReminder } from './components/EarlyoomSetupPopup';
import { UpdatePopup, useUpdateActions, useUpdateView } from './components/UpdatePopup';
import { useWrapReminder, WrapReminderPopup } from './components/WrapReminderPopup';
import { BulkKillDialog } from './components/BulkKillDialog';
import { ConfirmDialog } from './components/ConfirmDialog';
import { DetailView } from './components/DetailView';
import { SettingsView } from './components/SettingsView';
import { OnboardingWizard } from './components/OnboardingWizard';
import type { OnboardingInfo } from '../../core/onboarding';
import { Toasts, type Toast } from './components/Toasts';
import { MainView } from './components/MainView';
import { MetricsView } from './components/MetricsView';
import { TmpPage } from './components/TmpPage';
import { DiskPage } from './components/DiskPage';
import { PackagesPage } from './components/PackagesPage';
import { badgeCount } from './packages';
import { usePackagesView } from './usePackagesView';
import type { SwapRow } from '../../core/swap';
import { freshSleepingKeys, sessionServiceIn, sleepingInstances, sleepLabel, stillAsleep, stopOneCheck } from './swapPanel';
import { SystemBar, type SystemSparks } from './components/SystemBar';
import { TopNav } from './components/TopNav';
import { LiveBuffer, setLive, useHistory } from './history';
import { instanceKillPlan, projectName, reclassifyMessage, reclassifyScope, skipInstanceKill } from './instances';
import { leakMemOf } from './memMetric';
import { readOthersOpen, writeOthersOpen } from './othersFold';
import type { OpenPort } from '../../core/openPorts';
import { parsePortQuery } from '../../core/portQuery';
import { freePortCheck } from './ports';
import type { SettingsSection } from './settingsNav';
import { leakTimes } from './recorderForm';
import { antigelMarks, defaultBudgetFor, withBudget } from './antigel';
import { budgetKey } from '../../core/antigel/config';
import { useAntigel } from './useAntigel';
import { fridgeEntry, newFridgeNotice } from './fridge';
import { findGroup, sortForTile, tileForSort, visibleGroups, ipcErrorMessage, killResultMessages, killRequestForGroup, killRequestForProc, projectDirOf, toggleProjectDir, trackKills, type KillRequest, type ViewFilter } from './viewModel';

export type Route = { view: 'main' } | { view: 'detail'; groupId: string } | { view: 'settings'; section?: SettingsSection } | { view: 'metrics'; at?: number } | { view: 'tmp' } | { view: 'disk' } | { view: 'packages' };

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [configState, setConfigState] = useState<ConfigState | null>(null);
  const [route, setRoute] = useState<Route>({ view: 'main' });
  const [filter, setFilter] = useState<ViewFilter>({ query: '', sort: 'mem', minAgeSec: 0 });
  // Carte « Autres » dépliée (mémorisée) : le main n'en résume les sous-groupes que sur la page Processus.
  const [othersOpen, setOthersOpen] = useState(readOthersOpen);
  const [stuckPids, setStuckPids] = useState<Set<number>>(new Set());
  // Miroir d'affichage de `pending` (SIGTERM envoyé, processus encore là) : fait pulser les boutons kill.
  const [pendingPids, setPendingPids] = useState<Set<number>>(new Set());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);
  const [confirm, setConfirm] = useState<KillRequest | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const pending = useRef(new Map<number, number>());
  // startTicks relevé à l'envoi du SIGTERM : le SIGKILL « Forcer » le réutilise pour ne pas viser un PID réutilisé.
  const sentTicks = useRef(new Map<number, number>());
  // Kills d'instance en cours de préparation (garde contre le double clic).
  const instKillsInFlight = useRef(new Set<string>());
  // Dialogue de kill groupé ouvert, et envoi groupé en cours (un seul à la fois : garde contre le double clic).
  const [bulk, setBulk] = useState<{ instances: InstanceSummary[]; launchersOf?: string; title: string; initialPreset?: Preset; ordered?: boolean } | null>(null);
  // « Libérer de la mémoire » demandé (alerte de prévision, `--free`) : traité dès qu'un snapshot est là.
  const [freeRequest, setFreeRequest] = useState(0);
  const requestFree = useCallback(() => setFreeRequest((n) => n + 1), []);
  const bulkRef = useRef(bulk);
  bulkRef.current = bulk;
  const bulkInFlight = useRef(false);
  // « Redémarrer le service » (carte, ligne du processus) : un seul à la fois, bouton qui tourne jusqu'à la réponse du main.
  const [restartingService, setRestartingService] = useState(false);
  const restartingRef = useRef(false);

  // Assistant d'accueil : ouvert au premier lancement (ou à la reprise après relance), rouvrable depuis Réglages › À propos.
  const [onboarding, setOnboarding] = useState<OnboardingInfo | null>(null);
  const [onboardingAtLaunch, setOnboardingAtLaunch] = useState(false);
  useEffect(() => {
    window.procWatch.onboarding.get().then((i) => {
      if (!i.open) return;
      setOnboardingAtLaunch(true);
      setOnboarding(i);
    }, () => {});
  }, []);
  const reopenOnboarding = useCallback(() => {
    window.procWatch.onboarding.get().then((i) => setOnboarding({ ...i, start: 0 }), () => {});
  }, []);

  const live = useRef(new LiveBuffer());
  const alertPopups = useAlertPopups({
    alerts: configState?.config.alerts,
    onState: setConfigState,
    onOpenAlert: (e) => {
      const target = notificationTarget(e);
      if (target === 'free') requestFree();
      else setRoute(target);
    },
  });

  useEffect(() => {
    window.procWatch.getConfig().then(setConfigState, (e: unknown) => setConfigError(ipcErrorMessage(e)));
    const offLive = window.procWatch.onLive(setLive);
    const offSnapshot = window.procWatch.onSnapshot((s) => {
      live.current.push(s.takenAt, s.system, s.groups.filter((g) => g.kind !== 'others'));
      setSnapshot(s);
      const present = new Set(s.groups.flatMap((g) => g.pids));
      const r = trackKills(pending.current, present, Date.now());
      pending.current = r.pending;
      for (const pid of [...sentTicks.current.keys()]) if (!r.pending.has(pid)) sentTicks.current.delete(pid);
      setStuckPids(r.stuck);
      setPendingPids(new Set(r.pending.keys()));
    });
    return () => {
      offLive();
      offSnapshot();
    };
  }, []);

  // Le main n'envoie l'arbre que du groupe ouvert, et fait la recherche plein texte (commandes, dossiers).
  const detailId = route.view === 'detail' ? route.groupId : null;
  const othersShown = othersOpen && route.view === 'main';
  // Panneau « Ports ouverts » (onglet Métriques) : le main lit alors les ports de tous les processus de l'utilisateur.
  const portsShown = route.view === 'metrics';
  // Une recherche `:port` ne compte que sur la page Processus (ailleurs, pas de lecture des ports de tous les processus).
  const sentQuery = route.view === 'main' || parsePortQuery(filter.query) === null ? filter.query : '';
  useEffect(() => {
    window.procWatch.watch({ groupId: detailId, query: sentQuery, othersOpen: othersShown, ports: portsShown }).catch(() => {});
  }, [detailId, sentQuery, othersShown, portsShown]);
  // Actions stables pour les lignes de ports mémoïsées (elles appellent la version du dernier rendu).
  const freePortRef = useRef<(row: OpenPort) => void>(() => {});
  const onFreePort = useCallback((row: OpenPort) => freePortRef.current(row), []);
  const onOpenPortGroup = useCallback((groupId: string) => setRoute({ view: 'detail', groupId }), []);
  // Actions stables du panneau « Swap » (mémoïsé : il ne se redessine pas à chaque snapshot).
  const swapActions = useRef({ stopSleeping: (_keys: readonly string[]) => {}, stopOne: (_row: SwapRow) => {}, setMinMB: (_mb: number) => {} });
  const onStopSleeping = useCallback((keys: readonly string[]) => swapActions.current.stopSleeping(keys), []);
  const onStopSwapRow = useCallback((row: SwapRow) => swapActions.current.stopOne(row), []);
  const onSetSwapMinMB = useCallback((mb: number) => swapActions.current.setMinMB(mb), []);
  // Dernier snapshot, pour les actions qui reprennent après une relecture asynchrone (vue swap relue au clic).
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const openSettings = useCallback((section: SettingsSection) => setRoute({ view: 'settings', section }), []);
  // « Voir /tmp » (alertes, explorateur du swap) : page /tmp (stable : le panneau Swap est mémoïsé).
  const openTmp = useCallback(() => setRoute({ view: 'tmp' }), []);
  // Résultat de recherche valable seulement pour la requête en cours ; en attente de la réponse du main : pas de filtre.
  const query = filter.query.trim();
  const matches = useMemo(
    () => (snapshot?.matches && snapshot.query === query ? new Set(snapshot.matches) : null),
    [snapshot, query],
  );

  // Clés des cartes affichées (hors « Autres »), triées pour ne relancer la requête que si l'ensemble change.
  const visibleKeys = useMemo(
    () => (snapshot ? visibleGroups(snapshot.groups, filter, matches).filter((g) => g.kind !== 'others').map((g) => g.id).sort() : []),
    [snapshot, filter, matches],
  );
  const keysId = visibleKeys.join('|');
  const sysHist = useHistory(() => window.procWatch.history.system('1h'), []);
  const groupHist = useHistory(
    () => (visibleKeys.length ? window.procWatch.history.groups('1h', visibleKeys) : Promise.resolve(null)),
    [keysId],
  );
  const histByKey = useMemo(() => new Map((groupHist?.series ?? []).map((s) => [s.key, s.memKB])), [groupHist]);
  const sparkOf = (id: string): (number | null)[] => {
    const h = histByKey.get(id);
    return h && h.length >= 2 ? h : live.current.group(id);
  };

  const events24h = useHistory(() => window.procWatch.history.events('24h'), [], 60_000);
  const leakAt = useMemo(() => {
    const mem = new Map((snapshot?.groups ?? []).map((g) => [g.id, g.rssKB + g.swapKB]));
    // En PSS, la mémoire affichée n'est pas comparable à celle enregistrée (RSS) : pas de filtre sur la baisse.
    return leakTimes(events24h, snapshot?.takenAt ?? Date.now(), leakMemOf(snapshot?.memMetric ?? 'rss', mem));
  }, [events24h, snapshot]);

  const groupIds = useMemo(() => new Set(snapshot?.groupIds ?? []), [snapshot]);
  // Stable pour les pop-ups mémoïsés : lit les groupes du dernier snapshot au rendu.
  const groupIdsRef = useRef(groupIds);
  groupIdsRef.current = groupIds;
  const groupPresent = useCallback((key: string) => groupIdsRef.current.has(key), []);
  // Clés des instances du dernier snapshot (sous-groupes compris) : le dialogue groupé grise celles qui ont disparu.
  const liveKeys = useMemo(() => {
    const out = new Set<string>();
    const walk = (gs: readonly GroupSummary[]) => {
      for (const g of gs) {
        for (const i of g.instances) out.add(i.key);
        walk(g.subgroups);
      }
    };
    walk(snapshot?.groups ?? []);
    return out;
  }, [snapshot]);

  // Instances du dernier snapshot par clé (sous-groupes compris) : « Libérer :port » vise l'instance quand elle est connue.
  const instancesByKey = useMemo(() => {
    const out = new Map<string, InstanceSummary>();
    const walk = (gs: readonly GroupSummary[]) => {
      for (const g of gs) {
        for (const i of g.instances) out.set(i.key, i);
        walk(g.subgroups);
      }
    };
    walk(snapshot?.groups ?? []);
    return out;
  }, [snapshot]);

  const isProtected = useMemo(() => compileProtection(configState?.config.protected ?? [], configState?.config.protectedProjects ?? []).isProtected, [configState]);

  const pushToast = (message: string, kind: Toast['kind'] = 'error') => {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.slice(1)), 5000);
  };
  // stable pour les pop-ups d'alerte (mémoïsés) : pushToast ne dépend que de setToasts et d'une ref, stables eux aussi
  const popupToast = useCallback((m: string, kind: Toast['kind']) => pushToast(m, kind), []);

  // B8 bis : earlyoom absent, arrêté ou à mettre à jour → pop-up au lancement (élément mémoïsé : AlertPopups reste mémoïsé entre deux snapshots).
  const eoReminder = useEarlyoomReminder({ onState: setConfigState, onToast: (m, kind) => pushToast(m, kind) });
  // Accueil ouvert au lancement : il a sa propre étape earlyoom, pas de pop-up en plus pendant ce lancement.
  const eoLead = useMemo(
    () => !onboardingAtLaunch && eoReminder.mode && (
      <EarlyoomSetupPopup key="earlyoom-setup" mode={eoReminder.mode} upgrade={eoReminder.upgrade} busy={eoReminder.busy} onSetup={eoReminder.setup} onLater={eoReminder.remindLater} />
    ),
    [onboardingAtLaunch, eoReminder.mode, eoReminder.upgrade, eoReminder.busy, eoReminder.setup, eoReminder.remindLater],
  );
  // Lancer les commandes lourdes dans le budget : rappel unique au lancement (anti-gel actif, installation incomplète).
  const openWrapSetting = useCallback(() => openSettings('antigel'), [openSettings]);
  const wrapReminder = useWrapReminder(openWrapSetting);
  const wrapLead = useMemo(
    () => !onboardingAtLaunch && wrapReminder.shown && <WrapReminderPopup key="wrap-reminder" onAnswer={wrapReminder.answer} />,
    [onboardingAtLaunch, wrapReminder.shown, wrapReminder.answer],
  );
  // Mise à jour disponible : pop-up en tête de pile, après celui d'earlyoom.
  const [updateView, setUpdateView] = useUpdateView();
  const packagesView = usePackagesView();
  const onUpdateAction = useUpdateActions(setUpdateView, (m, kind) => pushToast(m, kind));
  const leads = useMemo(
    () => [eoLead, wrapLead, updateView?.popup && <UpdatePopup key="update" view={updateView} onAction={onUpdateAction} />],
    [eoLead, wrapLead, updateView, onUpdateAction],
  );

  /** Mémorise les SIGTERM envoyés (boutons qui pulsent, puis « Forcer » avec le même startTicks). */
  function noteSent(targets: KillTarget[], results: KillResult[], signal: KillSignal) {
    if (signal !== 'SIGTERM') return;
    const now = Date.now();
    const ticks = new Map(targets.map((t) => [t.pid, t.startTicks]));
    for (const r of results) {
      if (!r.ok) continue;
      pending.current.set(r.pid, now);
      const t = ticks.get(r.pid);
      if (t !== undefined) sentTicks.current.set(r.pid, t);
    }
    setPendingPids(new Set(pending.current.keys()));
  }

  /** Un appel du handler `kill` (≤ 2 000 cibles). */
  async function killBatch(batch: KillTarget[], signal: KillSignal): Promise<KillResult[]> {
    const results = await window.procWatch.kill(batch, signal);
    noteSent(batch, results, signal);
    return results;
  }

  /** Envoie un signal par lots de 2 000 au plus ; une erreur IPC n'efface pas les erreurs des lots déjà envoyés. */
  async function sendKill(targets: KillTarget[], signal: KillSignal) {
    const results: KillResult[] = [];
    let error: string | null = null;
    for (const batch of chunkTargets(targets)) {
      try {
        results.push(...(await killBatch(batch, signal)));
      } catch (e) {
        error = ipcErrorMessage(e);
        break;
      }
    }
    for (const msg of killResultMessages(results)) pushToast(msg);
    if (error) pushToast(error);
  }

  // « Forcer » : on réutilise le startTicks du SIGTERM ; sans lui, on ne vise rien.
  function forceKill(pids: number[]) {
    const targets = pids.flatMap((pid) => {
      const startTicks = sentTicks.current.get(pid);
      return startTicks === undefined ? [] : [{ pid, startTicks }];
    });
    if (targets.length) void sendKill(targets, 'SIGKILL');
  }

  function requestKill(req: KillRequest) {
    if (req.targets.length === 0) return;
    if (req.needsConfirm) setConfirm(req);
    else void sendKill(req.targets, 'SIGTERM');
  }

  // « Ignorer 30 min » du pop-up de prévision : le service n'alerte plus pendant 30 min, puis le pop-up se ferme.
  const closeAlert = alertPopups.close;
  const snoozeForecast = useCallback(
    (id: number) => {
      void window.procWatch.forecast.snooze().then(() => closeAlert(id), () => {});
    },
    [closeAlert],
  );
  useEffect(() => {
    window.procWatch.free.takePending().then((p) => p && requestFree(), () => {});
    return window.procWatch.free.onFree(() => {
      void window.procWatch.free.takePending().catch(() => {});
      requestFree();
    });
  }, [requestFree]);
  // Kill groupé pré-rempli : instances de projet, groupes qui grossissent (5 dernières minutes) d'abord. Rien n'est tué sans « Tuer (n) ».
  useEffect(() => {
    if (!freeRequest || !snapshot) return;
    setFreeRequest(0);
    const groups = snapshot.groups;
    void window.procWatch.history
      .culprits(Date.now())
      .catch((): Culprit[] => [])
      .then((cs) => {
        const instances = freeCandidates(groups, cs.filter((c) => c.deltaKB > 0).map((c) => c.key));
        if (instances.length === 0) {
          pushToast('Rien à proposer : aucune instance de projet', 'info');
          return;
        }
        const blocked = freeBlockedReason({ sending: bulkInFlight.current, dialogOpen: bulkRef.current !== null });
        if (blocked) {
          pushToast(blocked, 'info');
          return;
        }
        setBulk({ instances, title: 'Libérer de la mémoire', initialPreset: 'free', ordered: true });
      });
  }, [freeRequest, snapshot]);

  const reducedEffects = !!configState?.config.ui.reducedEffects;
  useEffect(() => {
    if (reducedEffects) document.documentElement.dataset.effects = 'reduced';
    else delete document.documentElement.dataset.effects;
  }, [reducedEffects]);

  // Plafond de travail : état relu toutes les 5 s (hooks avant les retours anticipés).
  const antigel = useAntigel();
  const marks = useMemo(() => antigelMarks(antigel), [antigel]);
  // Frigo (lot 3) : résultat d'une demande annoncé par un toast (jamais à la première lecture de l'état)
  const fridgeSeen = useRef<number | null>(null);
  useEffect(() => {
    if (!antigel?.state) return;
    const n = newFridgeNotice(antigel, fridgeSeen.current);
    fridgeSeen.current = Math.max(fridgeSeen.current ?? 0, antigel.state.fridgeNotice?.at ?? 0);
    if (n) pushToast(n.text, n.ok ? 'info' : 'error');
  }, [antigel]);

  if (configError) return <p className="empty">Impossible de charger la configuration : {configError}</p>;
  if (!snapshot || !configState) return <p className="empty">Chargement…</p>;

  const routeKey = route.view === 'detail' ? `detail:${route.groupId}` : route.view;

  const currentUid = snapshot.currentUid;
  const killGroup = (g: GroupSummary) => {
    window.procWatch.groupProcs(g.id).then(
      (procs) => {
        if (procs.length === 0) pushToast("Ce groupe n'existe plus");
        else requestKill(killRequestForGroup(g, procs, isProtected, currentUid));
      },
      (e: unknown) => pushToast(ipcErrorMessage(e)),
    );
  };
  const killProc = (n: ProcNode) => requestKill(killRequestForProc(n.proc, isProtected, snapshot.currentUid));
  // Kill d'une instance : cibles {pid, startTicks} du dernier snapshot côté main, puis le chemin habituel (confirmation si protégée).
  // Un second clic pendant la demande, ou après un SIGTERM déjà envoyé à tous ses processus, est ignoré.
  const killInstance = (inst: InstanceSummary) => {
    if (skipInstanceKill(inst, instKillsInFlight.current, pending.current)) return;
    instKillsInFlight.current.add(inst.key);
    Promise.all([window.procWatch.instances.targets([inst.key]), window.procWatch.groupProcs(inst.groupId)])
      .then(
        ([entries, procs]) => {
          const plan = instanceKillPlan(inst, entries, procs, isProtected, currentUid);
          if ('error' in plan) pushToast(plan.error);
          else requestKill(plan.request);
        },
        (e: unknown) => pushToast(ipcErrorMessage(e)),
      )
      .finally(() => instKillsInFlight.current.delete(inst.key));
  };
  // « Libérer :port » : seulement une instance non protégée d'un projet qui tient toujours ce port (garde en plus du rendu),
  // puis le chemin habituel du kill d'instance.
  freePortRef.current = (row: OpenPort) => {
    const r = freePortCheck(row, snapshot.openPorts, instancesByKey, (id) => findGroup(snapshot.groups, id)?.kind);
    if (r.ok) killInstance(r.inst);
    else pushToast(r.message);
  };
  const portQuery = parsePortQuery(filter.query);
  const groupLabel = (id: string) => findGroup(snapshot.groups, id)?.label ?? id;
  const nameOf = (inst: InstanceSummary) => projectName(inst, groupLabel(inst.groupId));
  // Kill groupé : ouvre le dialogue (ignoré pendant un envoi groupé en cours).
  const killInstances = (instances: InstanceSummary[], launchersOf?: string) => {
    if (bulkInFlight.current || bulk || instances.length === 0) return;
    const one = instances.every((i) => i.groupId === instances[0]!.groupId) ? nameOf(instances[0]!) : null;
    setBulk({ instances, launchersOf, title: bulkDialogTitle(instances, launchersOf, one) });
  };
  // Le main réécrit l'unité si l'app a changé, relance le service et attend sa première mesure (15 s au plus).
  const restartService = async () => {
    if (restartingRef.current) return;
    restartingRef.current = true;
    setRestartingService(true);
    try {
      const r = await window.procWatch.recorder.restart();
      pushToast(r.message, r.ok ? 'info' : 'error');
    } catch (e) {
      pushToast(ipcErrorMessage(e));
    } finally {
      restartingRef.current = false;
      setRestartingService(false);
    }
  };
  // « Tuer (n) » : cibles fraîches du main, puis le handler `kill` (≤ 2 000 cibles par appel), puis un toast récapitulatif.
  const confirmBulk = async (req: BulkRequest) => {
    if (bulkInFlight.current) return;
    bulkInFlight.current = true;
    setBulk(null);
    try {
      const s = await runBulkKill(req, {
        targets: (k) => window.procWatch.instances.targets(k),
        kill: (batch) => killBatch(batch, 'SIGTERM'),
        isProtected,
        errorMessage: ipcErrorMessage,
      });
      pushToast(s.message, s.kind);
    } finally {
      bulkInFlight.current = false;
    }
  };
  // Vue swap, « Arrêter les endormis » : le kill groupé habituel (instances de projets du dernier snapshot seulement, cibles
  // fraîches, « Tuer (n) »).
  // Au clic, la vue swap est relue : une instance ou une appli réveillée entre-temps n'est plus visée.
  swapActions.current.stopSleeping = (keys) => {
    if (bulkInFlight.current || bulk) return;
    window.procWatch.swap.view().then(
      (fresh) => {
        if (bulkInFlight.current || bulkRef.current) return;
        const latest = snapshotRef.current?.groups ?? [];
        const instances = sleepingInstances({ sleepingKeys: freshSleepingKeys(fresh, keys) }, latest);
        if (instances.length === 0) pushToast('Plus aucune instance endormie à arrêter', 'info');
        else setBulk({ instances, title: 'Arrêter les endormis' });
      },
      (e: unknown) => pushToast(ipcErrorMessage(e)),
    );
  };
  // « Arrêter » d'une appli endormie : kill de groupe avec confirmation ; refusé si le groupe a changé, s'est réveillé,
  // contient un processus protégé ou un service de session (jamais Claude : garde de stopOneCheck).
  swapActions.current.stopOne = (row: SwapRow) => {
    const g = findGroup(snapshot.groups, row.groupId);
    const check = stopOneCheck(row, g ?? (groupIds.has(row.groupId) ? row : undefined));
    if (!check.ok) {
      pushToast(check.message);
      return;
    }
    Promise.all([window.procWatch.swap.view(), window.procWatch.groupProcs(row.groupId)]).then(
      ([fresh, procs]) => {
        if (procs.length === 0) return pushToast(`« ${row.label} » a disparu`);
        if (!stillAsleep(fresh, row)) return pushToast(`« ${row.label} » n'est plus endormi : rien n'est arrêté`, 'info');
        const svc = sessionServiceIn(procs);
        if (svc) return pushToast(`« ${row.label} » contient un service de session (${svc}) : non arrêtable depuis la vue swap`);
        const freshRow = fresh!.rows.find((x) => x.key === row.key)!;
        const req = killRequestForGroup(g ?? { label: row.label }, procs, isProtected, currentUid);
        if (req.protectedProcs.length > 0) pushToast(`« ${row.label} » contient un processus protégé : à arrêter depuis son détail`);
        else requestKill({ ...req, title: `${req.title} (${sleepLabel(freshRow.state, Date.now(), fresh!.coveredFrom)})` });
      },
      (e: unknown) => pushToast(ipcErrorMessage(e)),
    );
  };
  swapActions.current.setMinMB = (mb) => {
    const cfg = configState.config;
    if (cfg.ui.swapSleepMinMB !== mb) void saveConfig({ ...cfg, ui: { ...cfg.ui, swapSleepMinMB: mb } });
  };
  const reclassify = (inst: InstanceSummary, category: Category | null) => {
    const name = projectName(inst, findGroup(snapshot.groups, inst.groupId)?.label ?? inst.groupId);
    window.procWatch.classify.set(reclassifyScope(inst), inst.signature, category).then(
      (state) => {
        setConfigState(state);
        pushToast(reclassifyMessage(category, name), 'info');
      },
      (e: unknown) => pushToast(ipcErrorMessage(e)),
    );
  };

  const projectRoot = (groupId: string | null) => (groupId?.startsWith('project:') ? groupId.slice('project:'.length) : null);
  function requestFridge(groupId: string, action: 'freeze' | 'thaw') {
    window.procWatch.antigel.fridge(groupId, action).then(
      () => pushToast(action === 'freeze' ? 'Mise au frigo demandée : le service s’en charge dans quelques secondes.' : 'Réveil demandé : le service s’en charge dans quelques secondes.', 'info'),
      (e: unknown) => pushToast(ipcErrorMessage(e)),
    );
  }
  function setBudget(root: string, mb: number | null) {
    const c = configState!.config;
    void saveConfig({ ...c, antigel: { ...c.antigel, budgets: withBudget(c.antigel.budgets, root, mb) } });
  }

  async function saveConfig(next: Config) {
    try {
      setConfigState(await window.procWatch.setConfig(next));
    } catch (e) {
      pushToast(`Réglages non enregistrés : ${ipcErrorMessage(e)}`);
    }
  }

  function toggleProtect(g: GroupSummary) {
    const cfg = configState!.config;
    const list = cfg.protected.includes(g.rootName) ? cfg.protected.filter((x) => x !== g.rootName) : [...cfg.protected, g.rootName];
    void saveConfig({ ...cfg, protected: list });
  }

  function toggleProtectProject(g: GroupSummary) {
    const dir = projectDirOf(g);
    if (dir === null) return;
    const cfg = configState!.config;
    void saveConfig({ ...cfg, protectedProjects: toggleProjectDir(cfg.protectedProjects ?? [], dir) });
  }

  const sparks: SystemSparks =
    sysHist && sysHist.ts.length >= 2
      ? { mem: sysHist.memUsedKB, swap: sysHist.swapUsedKB, psi: sysHist.psi, load: sysHist.load }
      : (() => {
          const pts = live.current.system();
          return { mem: pts.map((p) => p.memUsedKB), swap: pts.map((p) => p.swapUsedKB), psi: pts.map((p) => p.psi), load: pts.map((p) => p.load) };
        })();
  const detailGroup = route.view === 'detail' ? findGroup(snapshot.groups, route.groupId) : undefined;

  return (
    <MotionConfig reducedMotion={reducedEffects ? 'always' : 'user'}>
      <div data-testid="snapshot-ready">
        <TopNav route={route} onNavigate={setRoute} unseen={alertPopups.badge} updates={badgeCount(packagesView?.check ?? null)} />
        <SystemBar
          system={snapshot.system}
          sparks={sparks}
          sortTile={route.view === 'main' ? tileForSort(filter.sort) : null}
          onSortTile={route.view === 'main' ? (t) => setFilter((f) => ({ ...f, sort: sortForTile(t, f.sort) })) : undefined}
        />
        <AnimatePresence mode="wait" initial={false}>
          <RouteFade key={routeKey}>
            {route.view === 'main' && (
              <MainView
                groups={snapshot.groups}
                matches={matches}
                memTotalKB={snapshot.system.memTotalKB}
                filter={filter}
                onFilter={setFilter}
                stuckPids={stuckPids}
                pendingPids={pendingPids}
                onOpen={(g) => setRoute({ view: 'detail', groupId: g.id })}
                onKillGroup={killGroup}
                onForce={forceKill}
                sparkOf={sparkOf}
                leakAt={leakAt}
                onLeak={(ts) => setRoute({ view: 'metrics', at: ts })}
                antigelMarks={marks}
                onKillInstances={killInstances}
                othersOpen={othersOpen}
                memMetric={snapshot.memMetric}
                openPorts={portQuery !== null && snapshot.query === query ? snapshot.openPorts : null}
                onFreePort={onFreePort}
                onOpenPortGroup={onOpenPortGroup}
                servicePid={snapshot.recorderPid}
                restartingService={restartingService}
                onRestartService={restartService}
                onToggleOthers={(open) => {
                  writeOthersOpen(open);
                  setOthersOpen(open);
                }}
              />
            )}
            {route.view === 'detail' && (
              <DetailView
                group={detailGroup}
                roots={snapshot.detail?.groupId === route.groupId ? snapshot.detail.roots : null}
                pending={snapshot.watched !== route.groupId}
                stuckPids={stuckPids}
                pendingPids={pendingPids}
                currentUid={snapshot.currentUid}
                rootProtectedByName={!!detailGroup && configState.config.protected.includes(detailGroup.rootName)}
                onBack={() => setRoute({ view: 'main' })}
                onOpenGroup={(id) => setRoute({ view: 'detail', groupId: id })}
                onKillGroup={killGroup}
                onKillProc={killProc}
                onForce={forceKill}
                onToggleProtect={toggleProtect}
                protectedProjects={configState.config.protectedProjects ?? []}
                onToggleProtectProject={toggleProtectProject}
                onReclassify={reclassify}
                onKillInstance={killInstance}
                onKillInstances={killInstances}
                memMetric={snapshot.memMetric}
                antigel={marks.get(route.groupId)}
                budgetMB={(() => {
                  const r = projectRoot(route.groupId);
                  const k = r ? budgetKey(r) : null;
                  return k ? configState.config.antigel.budgets[k] ?? null : null;
                })()}
                budgetDefaultMB={(() => {
                  const r = projectRoot(route.groupId);
                  return r ? defaultBudgetFor(configState.config.antigel, r) : null;
                })()}
                onSetBudget={projectRoot(route.groupId) ? (mb) => setBudget(projectRoot(route.groupId)!, mb) : undefined}
                fridge={fridgeEntry(antigel, projectRoot(route.groupId))}
                fridgeProcs={antigel?.state?.projects.find((p) => p.root !== null && p.root === projectRoot(route.groupId))?.procs ?? null}
                onFridge={projectRoot(route.groupId) ? (action) => requestFridge(route.groupId, action) : undefined}
                servicePid={snapshot.recorderPid}
                restartingService={restartingService}
                onRestartService={restartService}
              />
            )}
            {route.view === 'metrics' && (
              <MetricsView
                at={route.at}
                onConfigChanged={() => void window.procWatch.getConfig().then(setConfigState, () => {})}
                canOpen={(key) => groupIds.has(key)}
                onOpenGroup={(key) => groupIds.has(key) && setRoute({ view: 'detail', groupId: key })}
                onOpenSettings={openSettings}
                openPorts={snapshot.openPorts}
                antigel={antigel}
                pendingPids={pendingPids}
                onFreePort={onFreePort}
                onOpenPortGroup={onOpenPortGroup}
                swapMinMB={configState.config.ui.swapSleepMinMB}
                onStopSleeping={onStopSleeping}
                onStopSwapRow={onStopSwapRow}
                onSetSwapMinMB={onSetSwapMinMB}
                onOpenTmp={openTmp}
              />
            )}
            {route.view === 'tmp' && <TmpPage onToast={pushToast} />}
            {route.view === 'disk' && <DiskPage onToast={pushToast} onOpenSettings={() => openSettings('disk')} />}
            {route.view === 'packages' && <PackagesPage view={packagesView} onToast={pushToast} />}
            {route.view === 'settings' && (
              <SettingsView
                request={route}
                state={configState}
                onSave={(c) => void saveConfig(c)}
                onBack={() => setRoute({ view: 'main' })}
                onToast={pushToast}
                onConfigChanged={() => void window.procWatch.getConfig().then(setConfigState, () => {})}
                onReopenOnboarding={reopenOnboarding}
                onInstallDesktop={() =>
                  window.procWatch.installDesktopEntry().then(
                    (file) => pushToast(`Raccourci créé : ${file}`, 'info'),
                    (e: unknown) => pushToast(ipcErrorMessage(e)),
                  )
                }
              />
            )}
          </RouteFade>
        </AnimatePresence>
        <AnimatePresence>
          {confirm && (
            <ConfirmDialog
              key="confirm"
              request={confirm}
              onConfirm={() => {
                void sendKill(confirm.targets, 'SIGTERM');
                setConfirm(null);
              }}
              onCancel={() => setConfirm(null)}
            />
          )}
          {bulk && (
            <BulkKillDialog
              key="bulk"
              title={bulk.title}
              instances={bulk.instances}
              launchersOf={bulk.launchersOf}
              initialPreset={bulk.initialPreset}
              ordered={bulk.ordered}
              liveKeys={liveKeys}
              pendingPids={pending.current}
              nameOf={nameOf}
              onConfirm={(req) => void confirmBulk(req)}
              onCancel={() => setBulk(null)}
            />
          )}
        </AnimatePresence>
        <AnimatePresence>
          {onboarding && (
            <OnboardingWizard
              key="onboarding"
              info={onboarding}
              onClose={() => {
                setOnboarding(null);
                void window.procWatch.getConfig().then(setConfigState, () => {}); // historique activé ou non pendant l'accueil
              }}
              onToast={pushToast}
            />
          )}
        </AnimatePresence>
        <Toasts toasts={toasts} />
        <AlertPopups
          pending={alertPopups.pending}
          onClose={alertPopups.close}
          onCloseAll={alertPopups.closeAll}
          groupPresent={groupPresent}
          onNavigate={setRoute}
          onFree={requestFree}
          onSnooze={snoozeForecast}
          lead={leads}
          onToast={popupToast}
        />
      </div>
    </MotionConfig>
  );
}

/** Transition de route : fondu + glissement de 8 px ; la vue sortante n'accepte plus de clics. */
function RouteFade({ children }: { children: ReactNode }) {
  const isPresent = useIsPresent();
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      style={{ pointerEvents: isPresent ? undefined : 'none' }}
    >
      {children}
    </motion.div>
  );
}
