import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AlertEvent } from '../core/alerts';
import type { AntigelView } from '../core/antigel/state';
import type { EarlyoomSettings } from '../core/earlyoom';
import type { DeskRootResult, DeskRootStatus } from '../core/antigel/deskRoot';
import type { SunNode } from '../core/disk/sunTree';
import type { FamiliesFile, FamilyId } from '../core/disk/families';
import type { ProjectsView, RemoveResult, SizeList } from '../core/disk/protect';
import type { DiskCleanAllResult, DiskCleanRequest, ExtrasView } from '../core/disk/extras';
import type { EarlyoomReminderKind, EarlyoomSetupMode } from '../core/earlyoomSetup';
import type { AboutInfo, AutostartInfo, InstallOutcome, OnboardingInfo, UninstallItem, UninstallOptions, UninstallResult } from '../core/onboarding';
import type { ApplyOutcome, ConsoleLine, DropOutcome, PackagesCheck, PackagesRequest, PackagesView } from '../core/packages/types';
import type { RepairOutcome } from '../core/packages/health';
import type { HistoryView } from '../core/packages/history';
import type { ProgressView } from '../core/packages/progress';
import type { MigrationReport } from '../core/nameMigration';
import type { RuleStats } from '../core/rules/types';
import type { SwapView } from '../core/swap';
import type { TmpDeleteItem, TmpDeleteOutcome, TmpListing } from '../core/tmpClean';
import type { TmpCacheId, TmpCaches, TmpCachesOutcome } from '../core/tmpCaches';
import type { UpdateView } from '../core/update';
import type { WrapAction, WrapApplyResponse, WrapSetupStatus, WrapTarget } from '../core/wrapSetup';
import type {
  ApplyResult, Category, DiskHistory, EarlyoomStatus, Config, ConfigState, Culprit, InstanceTargets, ProcInfo, Watch, GroupHistory, GroupsHistory, HistoryEvent, KillResult, KillTarget, KillSignal, ProcsHistory, ProcTreeAt, RangePreset,
  RecorderRestartResult, RecorderState, Snapshot, SystemSeries, TimeRange, TmpFsStats, TmpUsage, TopOptions, TopResult,
} from '../core/types';

const api = {
  onSnapshot(cb: (s: Snapshot) => void): () => void {
    const handler = (_e: IpcRendererEvent, s: Snapshot) => cb(s);
    ipcRenderer.on('snapshot', handler);
    return () => {
      ipcRenderer.removeListener('snapshot', handler);
    };
  },
  /** false quand la collecte en direct est suspendue (fenêtre réduite ou cachée), true à la reprise. */
  onLive(cb: (live: boolean) => void): () => void {
    const handler = (_e: IpcRendererEvent, live: boolean) => cb(live);
    ipcRenderer.on('live', handler);
    return () => {
      ipcRenderer.removeListener('live', handler);
    };
  },
  /** Groupe ouvert dans le détail (son arbre arrive dans les snapshots) et recherche en cours. */
  watch: (w: Watch): Promise<void> => ipcRenderer.invoke('watch', w),
  /** Processus d'un groupe (dernier snapshot), pour préparer un kill de groupe. */
  groupProcs: (groupId: string): Promise<ProcInfo[]> => ipcRenderer.invoke('group:procs', groupId),
  kill: (targets: KillTarget[], signal: KillSignal): Promise<KillResult[]> => ipcRenderer.invoke('kill', targets, signal),
  getConfig: (): Promise<ConfigState> => ipcRenderer.invoke('config:get'),
  setConfig: (c: Config): Promise<ConfigState> => ipcRenderer.invoke('config:set', c),
  installDesktopEntry: (): Promise<string> => ipcRenderer.invoke('desktop:install'),
  classify: {
    /** Correction manuelle (`scope` = racine du projet ou id du groupe) ; `null` : retour à l'automatique. */
    set: (scope: string, signature: string, category: Category | null): Promise<ConfigState> =>
      ipcRenderer.invoke('classify:set', scope, signature, category),
    /** Clés (≤ 200) des instances sans CPU ≥ 1 % depuis `sinceMs` ; null si l'historique est absent. */
    inactive: (keys: string[], sinceMs: number): Promise<string[] | null> => ipcRenderer.invoke('classify:inactive', keys, sinceMs),
  },
  swap: {
    /** Vue swap (onglet Métriques) d'après le dernier snapshot ; null avant le premier snapshot. */
    view: (): Promise<SwapView | null> => ipcRenderer.invoke('swap:view'),
  },
  instances: {
    /** Cibles de kill (≤ 200 clés) du dernier snapshot : processus d'une instance, ou lanceurs (et instances couvertes) pour une clé de groupe. */
    targets: (keys: string[]): Promise<InstanceTargets[]> => ipcRenderer.invoke('instances:targets', keys),
  },
  history: {
    system: (r: RangePreset | TimeRange): Promise<SystemSeries | null> => ipcRenderer.invoke('history:system', r),
    /** Espace libre par partition surveillée (vide avant le schéma v6). */
    disk: (r: RangePreset | TimeRange): Promise<DiskHistory | null> => ipcRenderer.invoke('history:disk', r),
    groups: (r: RangePreset | TimeRange, keys?: string[]): Promise<GroupsHistory | null> => ipcRenderer.invoke('history:groups', r, keys),
    group: (key: string, r: RangePreset | TimeRange): Promise<GroupHistory | null> => ipcRenderer.invoke('history:group', key, r),
    procs: (key: string, r: RangePreset | TimeRange): Promise<ProcsHistory | null> => ipcRenderer.invoke('history:procs', key, r),
    /** Arbre enregistré du groupe à l'instant ts (rejeu) ; null sans base ou requête invalide. */
    procTree: (key: string, ts: number): Promise<ProcTreeAt | null> => ipcRenderer.invoke('history:procTree', key, ts),
    culprits: (ts: number): Promise<Culprit[]> => ipcRenderer.invoke('history:culprits', ts),
    top: (r: RangePreset | TimeRange, o?: TopOptions): Promise<TopResult> => ipcRenderer.invoke('history:top', r, o),
    /** Événements de la plage ; avec `groupKey`, seulement ceux du groupe et les pressions système. */
    events: (r: RangePreset | TimeRange, groupKey?: string): Promise<HistoryEvent[]> => ipcRenderer.invoke('history:events', r, groupKey),
  },
  earlyoom: {
    status: (): Promise<EarlyoomStatus> => ipcRenderer.invoke('earlyoom:status'),
    /**
     * Le main reconstruit la ligne (liste protégée de sa config), refuse si elle diffère de `expectedLine` (l'aperçu),
     * la montre dans une confirmation native, puis lance pkexec d'un script fixe avec la ligne en argument.
     */
    apply: (s: EarlyoomSettings, expectedLine: string): Promise<ApplyResult> => ipcRenderer.invoke('earlyoom:apply', s, expectedLine),
    /** Pop-up du lancement : mode à proposer (null : rien à faire, « Plus tard » ou pause de 7 jours) et état lu. */
    reminder: (): Promise<{ mode: EarlyoomReminderKind | null; status: EarlyoomStatus }> => ipcRenderer.invoke('earlyoom:reminder'),
    /** « Plus tard » (jusqu'au prochain lancement) ou « Ne plus rappeler pendant 7 jours » (config, horodatée par le main). */
    remindLater: (kind: 'later' | 'week'): Promise<ConfigState> => ipcRenderer.invoke('earlyoom:remindLater', kind),
    /**
     * Installer et configurer / Activer : le main relit l'état (le mot-clé doit y correspondre), construit la ligne, la montre
     * dans une confirmation native avec le paquet, puis un seul pkexec d'un script fixe.
     */
    setup: (mode: EarlyoomSetupMode): Promise<ApplyResult> => ipcRenderer.invoke('earlyoom:setup', mode),
    /**
     * « Protection anti-gel à mettre à jour » : aucun argument. Le main relit /etc/default/earlyoom, fusionne (motifs
     * recommandés ajoutés, SIGTERM monté à 10 s'il est plus bas, aucune exclusion retirée), confirme avec la ligne exacte,
     * puis le même pkexec que « Appliquer ».
     */
    upgrade: (): Promise<ApplyResult> => ipcRenderer.invoke('earlyoom:upgrade'),
  },
  alerts: {
    /** Alertes non vues (les 100 plus récentes d'abord) et leur nombre total. */
    unseen: (): Promise<{ total: number; alerts: AlertEvent[] }> => ipcRenderer.invoke('alerts:unseen'),
    get: (id: number): Promise<AlertEvent | null> => ipcRenderer.invoke('alerts:get', id),
    /** Pop-ups fermés : vues jusqu'à `upTo` inclus, et `ids` fermées au-delà. */
    markSeen: (req: { upTo?: number; ids?: number[] }): Promise<ConfigState> => ipcRenderer.invoke('alerts:markSeen', req),
    /** « Tout fermer ». */
    seenAll: (): Promise<ConfigState> => ipcRenderer.invoke('alerts:seenAll'),
    /** Alerte demandée au lancement (`--alert=<id>`), une seule fois. */
    takePending: (): Promise<number | null> => ipcRenderer.invoke('alerts:takePending'),
    /** Notification « Ouvrir » cliquée alors que l'app tournait déjà. */
    onOpen(cb: (id: number) => void): () => void {
      const handler = (_e: IpcRendererEvent, id: number) => cb(id);
      ipcRenderer.on('alert:open', handler);
      return () => {
        ipcRenderer.removeListener('alert:open', handler);
      };
    },
  },
  rules: {
    /** Dernier déclenchement et nombre sur 7 j, par id de règle ({} sans historique). */
    stats: (): Promise<Record<string, RuleStats>> => ipcRenderer.invoke('rules:stats'),
  },
  tray: {
    /** Le bureau a-t-il une zone de notification (StatusNotifierWatcher) ? Sinon fermer la fenêtre quitte l'app. */
    available: (): Promise<boolean> => ipcRenderer.invoke('tray:available'),
  },
  forecast: {
    /** « Ignorer 30 min » d'une alerte de prévision : le service n'en envoie plus avant cette heure (ms) renvoyée. */
    snooze: (): Promise<number> => ipcRenderer.invoke('forecast:snooze'),
  },
  free: {
    /** « Libérer de la mémoire » demandé (`--free`, barre des tâches) et pas encore pris : une seule fois. */
    takePending: (): Promise<boolean> => ipcRenderer.invoke('free:takePending'),
    /** « Libérer de la mémoire » demandé alors que l'app tournait déjà. */
    onFree(cb: () => void): () => void {
      const handler = () => cb();
      ipcRenderer.on('free', handler);
      return () => {
        ipcRenderer.removeListener('free', handler);
      };
    },
  },
  tmp: {
    /** Plus gros dossiers de /tmp à cet instant (lecture seule, au plus 100 000 entrées ou 2 s). */
    topDirs: (): Promise<TmpUsage> => ipcRenderer.invoke('tmp:topDirs'),
    /** Taille et occupation de /tmp (statfs) et RAM totale, en lecture seule (tuiles de la page /tmp). */
    stats: (): Promise<TmpFsStats> => ipcRenderer.invoke('tmp:stats'),
    /** Plus gros éléments de premier niveau, chacun avec sa raison de refus éventuelle. */
    entries: (): Promise<TmpListing> => ipcRenderer.invoke('tmp:entries'),
    /** Suppression définitive (au plus 50 éléments), revérifiée par le main élément par élément. */
    delete: (items: TmpDeleteItem[]): Promise<TmpDeleteOutcome> => ipcRenderer.invoke('tmp:delete', items),
    /** Vide les quarantaines restées (suppressions interrompues), après confirmation native du main. */
    emptyQuarantine: (): Promise<TmpDeleteOutcome> => ipcRenderer.invoke('tmp:emptyQuarantine'),
    /** Caches connus présents (Jest, Node.js…), avec leur taille ; lecture seule. */
    caches: (): Promise<TmpCaches> => ipcRenderer.invoke('tmp:caches'),
    /** Vide ces caches (fichiers supprimés, dossiers gardés), revérifiés par le main ; sans confirmation : ils se reconstruisent. */
    emptyCaches: (ids: TmpCacheId[]): Promise<TmpCachesOutcome> => ipcRenderer.invoke('tmp:emptyCaches', ids),
  },
  disk: {
    /** Dernier arbre connu, même d'un lancement précédent ; `stale` : `scan` va le refaire ou en relire une partie. */
    scanKept: (): Promise<{ tree: SunNode; truncated: boolean; at: number; stale: boolean } | null> => ipcRenderer.invoke('disk:scan-kept'),
    /** Arbre à jour du dossier personnel pour le soleil (gardé 10 min ; `force` : « Actualiser »). */
    scan: (force = false): Promise<{ tree: SunNode; truncated: boolean; at: number }> => ipcRenderer.invoke('disk:scan', force),
    /** Mesure des familles récupérables (relancée si plus de 24 h ou `force`) et raisons de refus déjà connues. */
    families: (force = false): Promise<{
      file: FamiliesFile | null; refusals: Partial<Record<FamilyId, string>>; lastRefusals: Partial<Record<FamilyId, string>>; paths: Partial<Record<FamilyId, string[]>>; home: string; measuring: boolean;
    }> =>
      ipcRenderer.invoke('disk:families', force),
    /** Ménage : ids de familles (lot 1) ou requête complète ; le main ne touche que ce qu'il a trouvé, après confirmation. */
    clean: (req: FamilyId[] | DiskCleanRequest): Promise<DiskCleanAllResult> => ipcRenderer.invoke('disk:clean', req),
    /** Projets (node_modules inactifs, worktrees fusionnés), dossiers inconnus de ~/.cache, Docker (gardé 10 min ; `force` : « Actualiser »). */
    extras: (force = false): Promise<ExtrasView> => ipcRenderer.invoke('disk:extras', force),
    /** Défaut des dossiers de projets (parents des projets vus dans l'historique) et dossier personnel. */
    projectRootsDefault: (): Promise<{ home: string; roots: string[] }> => ipcRenderer.invoke('disk:project-roots-default'),
    /** Disques réels surveillés : taille, libre, place récupérable des familles qui s'y trouvent ; `freeOnly` : tailles et libre relus seulement. */
    partitions: (freeOnly = false): Promise<{ mount: string; sizeKB: number; availKB: number; reclaimKB: number }[]> => ipcRenderer.invoke('disk:partitions', freeOnly),
    /** Ouvre un dossier du soleil dans le gestionnaire de fichiers (dossier réel sous HOME seulement). */
    open: (path: string): Promise<{ ok: true } | { ok: false; error: string }> => ipcRenderer.invoke('disk:open', path),
    /** Contenu d'un dossier, du plus gros au plus petit ; `all` : petits éléments compris. */
    list: (path: string, all = false): Promise<SizeList> => ipcRenderer.invoke('disk:list', path, all),
    /** Projets des dossiers de projets : taille, dernier changement, copie ailleurs ou non. */
    projects: (): Promise<ProjectsView> => ipcRenderer.invoke('disk:projects'),
    /** Retire un élément listé : confirmation native, corbeille par défaut. */
    remove: (path: string): Promise<RemoveResult> => ipcRenderer.invoke('disk:remove', path),
    /** Page quittée : le parcours en cours est annulé 30 s plus tard. */
    leaveScan: (): Promise<void> => ipcRenderer.invoke('disk:scan-cancel'),
    /** Étape du ménage en cours : mesure des tailles, confirmation, suppression. */
    onCleanPhase(cb: (phase: 'measuring' | 'confirming' | 'cleaning') => void): () => void {
      const handler = (_e: IpcRendererEvent, phase: 'measuring' | 'confirming' | 'cleaning') => cb(phase);
      ipcRenderer.on('disk:clean-phase', handler);
      return () => {
        ipcRenderer.removeListener('disk:clean-phase', handler);
      };
    },
    /** Ko lus par le parcours en cours. */
    onScanProgress(cb: (kb: number) => void): () => void {
      const handler = (_e: IpcRendererEvent, kb: number) => cb(kb);
      ipcRenderer.on('disk:scan-progress', handler);
      return () => {
        ipcRenderer.removeListener('disk:scan-progress', handler);
      };
    },
  },
  /** Mises à jour du système (page Paquets) : dépôts, AUR, Flatpak. */
  packages: {
    get: (): Promise<{ view: PackagesView; progress: ProgressView | null }> => ipcRenderer.invoke('packages:get'),
    /** Vérifie les mises à jour, sans aucun droit administrateur. */
    check: (): Promise<PackagesCheck> => ipcRenderer.invoke('packages:check'),
    /** Confirmation native, une seule authentification, puis la mise à jour ; rend la main dès qu'elle a démarré. */
    run: (req: PackagesRequest): Promise<ApplyOutcome> => ipcRenderer.invoke('packages:run', req),
    /** Réponse à un correctif qui demande un accord. */
    answer: (yes: boolean): Promise<void> => ipcRenderer.invoke('packages:answer', yes),
    /** Retire des paquets que plus rien n'utilise (identifiants de la dernière vérification). */
    drop: (ids: string[]): Promise<DropOutcome> => ipcRenderer.invoke('packages:drop', ids),
    /** Répare des problèmes du dernier examen de santé. */
    repair: (ids: string[]): Promise<RepairOutcome> => ipcRenderer.invoke('packages:repair', ids),
    /** Installe et retire des noyaux (noms du dernier relevé) : une confirmation et un seul mot de passe pour le tout. */
    kernels: (add: string[], drop: string[]): Promise<ApplyOutcome> => ipcRenderer.invoke('packages:kernels', add, drop),
    /** Arrête ce qui peut l'être sans risque (jamais une installation commencée). */
    cancel: (): Promise<void> => ipcRenderer.invoke('packages:cancel'),
    /** Historique et statistiques, depuis le journal de pacman ; `query` : un paquet dans tout l'historique. */
    history: (query = ''): Promise<HistoryView> => ipcRenderer.invoke('packages:history', query),
    onView(cb: (v: PackagesView) => void): () => void {
      const handler = (_e: IpcRendererEvent, v: PackagesView) => cb(v);
      ipcRenderer.on('packages:view', handler);
      return () => {
        ipcRenderer.removeListener('packages:view', handler);
      };
    },
    onProgress(cb: (p: ProgressView) => void): () => void {
      const handler = (_e: IpcRendererEvent, p: ProgressView) => cb(p);
      ipcRenderer.on('packages:progress', handler);
      return () => {
        ipcRenderer.removeListener('packages:progress', handler);
      };
    },
    /** Sortie des outils, par paquets de lignes. */
    onLines(cb: (l: ConsoleLine[]) => void): () => void {
      const handler = (_e: IpcRendererEvent, l: ConsoleLine[]) => cb(l);
      ipcRenderer.on('packages:lines', handler);
      return () => {
        ipcRenderer.removeListener('packages:lines', handler);
      };
    },
  },
  /** Assistant d'accueil (premier lancement, rouvrable depuis Réglages › À propos). */
  onboarding: {
    get: (): Promise<OnboardingInfo> => ipcRenderer.invoke('onboarding:get'),
    /** Terminé ou « Passer » : ne revient plus au lancement. */
    finish: (): Promise<void> => ipcRenderer.invoke('onboarding:finish'),
    /** AppImage seulement : copie dans ~/Applications/computer-watcher.AppImage et entrée de menu vers la copie. */
    install: (): Promise<InstallOutcome> => ipcRenderer.invoke('onboarding:install'),
    /** Relance depuis la copie ; `deleteOriginal` : supprime d'abord le fichier téléchargé (confirmation native du main). */
    relaunch: (deleteOriginal: boolean): Promise<{ relaunched: boolean }> => ipcRenderer.invoke('onboarding:relaunch', deleteOriginal),
  },
  /** Démarrer avec la session (~/.config/autostart/computer-watcher.desktop, `--hidden`). */
  autostart: {
    get: (): Promise<AutostartInfo> => ipcRenderer.invoke('autostart:get'),
    set: (on: boolean): Promise<AutostartInfo> => ipcRenderer.invoke('autostart:set', on),
  },
  about: {
    info: (): Promise<AboutInfo> => ipcRenderer.invoke('about:info'),
  },
  /** Migration depuis proc-watch (Réglages › À propos). */
  migration: {
    state: (): Promise<MigrationReport> => ipcRenderer.invoke('migration:state'),
    /** Refait les étapes restantes ; celles d'avant l'ouverture des dossiers (service, déplacement) relancent l'app. */
    retry: (): Promise<{ report: MigrationReport; relaunching: boolean }> => ipcRenderer.invoke('migration:retry'),
  },
  uninstall: {
    /** Aperçu : exactement ce qui sera retiré, et le texte de la confirmation native. */
    plan: (o: UninstallOptions): Promise<{ items: UninstallItem[]; message: string; detail: string }> => ipcRenderer.invoke('uninstall:plan', o),
    /** Confirmation native puis désinstallation ; tout retiré → l'app quitte. */
    run: (o: UninstallOptions): Promise<{ cancelled: true } | { cancelled: false; result: UninstallResult }> => ipcRenderer.invoke('uninstall:run', o),
  },
  update: {
    /** État des mises à jour (version, mode, dernière vérification, version proposée) et réglages. */
    get: (): Promise<UpdateView> => ipcRenderer.invoke('update:get'),
    /** « Vérifier maintenant » (même si la vérification automatique est désactivée). */
    check: (): Promise<UpdateView> => ipcRenderer.invoke('update:check'),
    /** AppImage seulement : téléchargement (sha512 vérifié), progression dans onView. */
    download: (): Promise<UpdateView> => ipcRenderer.invoke('update:download'),
    /** Version téléchargée et vérifiée : remplace l'AppImage et redémarre l'app. */
    install: (): Promise<void> => ipcRenderer.invoke('update:install'),
    /** « Réessayer » : réinstalle depuis le fichier vérifié en cache (installation échouée), sinon retélécharge. */
    retry: (): Promise<UpdateView> => ipcRenderer.invoke('update:retry'),
    later: (): Promise<UpdateView> => ipcRenderer.invoke('update:later'),
    ignore: (): Promise<UpdateView> => ipcRenderer.invoke('update:ignore'),
    setPrefs: (p: { enabled?: boolean; prerelease?: boolean }): Promise<UpdateView> => ipcRenderer.invoke('update:setPrefs', p),
    /** Page des versions du dépôt dans le navigateur (adresse vérifiée par le main). */
    openRelease: (url: string): Promise<void> => ipcRenderer.invoke('update:openRelease', url),
    onView(cb: (v: UpdateView) => void): () => void {
      const handler = (_e: IpcRendererEvent, v: UpdateView) => cb(v);
      ipcRenderer.on('update:view', handler);
      return () => {
        ipcRenderer.removeListener('update:view', handler);
      };
    },
  },
  antigel: {
    /** État du Plafond de travail (écrit par le service) ; `fresh` faux : service arrêté ou état trop vieux. */
    state: (): Promise<AntigelView> => ipcRenderer.invoke('antigel:state'),
    /** « Mettre au frigo » / « Réveiller » un projet (identifiant de groupe « project:<racine> ») : demande au service. */
    fridge: (groupId: string, action: 'freeze' | 'thaw'): Promise<{ queued: true }> => ipcRenderer.invoke('antigel:fridge', groupId, action),
  },
  /** Bureau prioritaire : protection mémoire des niveaux système (drop-ins root, Réglages → Plafond de travail). */
  deskRoot: {
    /** Lecture seule : nos trois fichiers, valeur voulue, memory.low effectif de user.slice, user-<uid>.slice, user@<uid>.service. */
    status: (): Promise<DeskRootStatus> => ipcRenderer.invoke('deskRoot:status'),
    /** Le main relit l'état, confirme (fichiers et commande exacts), puis un seul pkexec d'un script figé. */
    apply: (mode: 'install' | 'remove'): Promise<DeskRootResult> => ipcRenderer.invoke('deskRoot:apply', mode),
  },
  /** Lancer les commandes lourdes directement dans le budget (Réglages → Plafond de travail). */
  wrapSetup: {
    status: (): Promise<WrapSetupStatus> => ipcRenderer.invoke('wrapSetup:status'),
    /** Le main choisit les éléments, confirme (fichiers modifiés, sauvegardes) puis installe ou retire. */
    apply: (action: WrapAction, part: WrapTarget): Promise<WrapApplyResponse> => ipcRenderer.invoke('wrapSetup:apply', action, part),
    /** Rappel à montrer dans ce lancement ? */
    reminder: (): Promise<boolean> => ipcRenderer.invoke('wrapSetup:reminder'),
    /** « Plus tard » (revient au prochain lancement) ou « Ne plus afficher ». */
    remind: (kind: 'later' | 'never'): Promise<void> => ipcRenderer.invoke('wrapSetup:remind', kind),
  },
  recorder: {
    status: (): Promise<RecorderState> => ipcRenderer.invoke('recorder:status'),
    setEnabled: (enabled: boolean): Promise<RecorderState> => ipcRenderer.invoke('recorder:setEnabled', enabled),
    clearHistory: (): Promise<{ mode: 'deleted' | 'requested'; backups: number }> => ipcRenderer.invoke('recorder:clearHistory'),
    /** Unité réécrite si l'app a changé, service relancé ; résolu quand le nouveau processus a mesuré (ou au bout de 15 s). */
    restart: (): Promise<RecorderRestartResult> => ipcRenderer.invoke('recorder:restart'),
  },
};

contextBridge.exposeInMainWorld('procWatch', api);

export type ProcWatchApi = typeof api;
