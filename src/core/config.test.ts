import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { DEFAULT_CONFIG, configDir, loadConfig, saveConfig, validateConfig } from './config';
import { DEFAULT_RECORDER } from './defaults';

const tmp = () => mkdtempSync(join(tmpdir(), 'procwatch-cfg-'));

test('configDir suit XDG_CONFIG_HOME, sinon ~/.config', () => {
  expect(configDir({ XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe('/x/computer-watcher');
  expect(configDir({}, '/home/u')).toBe('/home/u/.config/computer-watcher');
});

test('premier lancement : crée le fichier avec les valeurs par défaut', () => {
  const dir = join(tmp(), 'computer-watcher');
  const r = loadConfig(dir);
  expect(r).toEqual({ config: DEFAULT_CONFIG, warning: null });
  expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))).toEqual(DEFAULT_CONFIG);
});

test('relit ce qui a été sauvegardé', () => {
  const dir = tmp();
  const cfg = { ...DEFAULT_CONFIG, protected: ['zsh', 'mon-app'] };
  saveConfig(dir, cfg);
  expect(loadConfig(dir).config).toEqual(cfg);
});

test('JSON corrompu → .bak, défauts, avertissement', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'config.json'), '{ pas du json');
  const r = loadConfig(dir);
  // jamais l'anti-gel Actif sur un fichier que l'utilisateur avait réglé : règles éteintes, aussi dans le fichier réécrit
  expect(r.config).toEqual({ ...DEFAULT_CONFIG, rules: { enabled: false, list: [], recommendedActive: true, recommendedInactive4h: true, recommendedSeeded: true, recommendedPsi: true }, antigel: { enabled: false, reserveMB: null, budgets: {} } });
  expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).rules).toEqual({ enabled: false, list: [], recommendedActive: true, recommendedInactive4h: true, recommendedSeeded: true, recommendedPsi: true });
  expect(r.warning).toMatch(/config\.json\.bak/);
  expect(readFileSync(join(dir, 'config.json.bak'), 'utf8')).toBe('{ pas du json');
});

test('JSON valide mais structure fausse → traité comme corrompu', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ version: 1, protected: 'zsh' }));
  expect(loadConfig(dir).warning).not.toBeNull();
});

test('fichier illisible → défauts et avertissement, sans écraser le fichier', () => {
  if (process.getuid?.() === 0) return; // root lit tout
  const dir = tmp();
  writeFileSync(join(dir, 'config.json'), JSON.stringify(DEFAULT_CONFIG));
  chmodSync(join(dir, 'config.json'), 0o000);
  const r = loadConfig(dir);
  expect(r.config).toEqual({ ...DEFAULT_CONFIG, rules: { enabled: false, list: [], recommendedActive: true, recommendedInactive4h: true, recommendedSeeded: true, recommendedPsi: true }, antigel: { enabled: false, reserveMB: null, budgets: {} } });
  expect(r.warning).toMatch(/illisible/);
  expect(existsSync(join(dir, 'config.json.bak'))).toBe(false);
});

test('fichier illisible, puis un enregistrement : l’original est gardé en .bak, jamais écrasé', () => {
  if (process.getuid?.() === 0) return; // root lit tout
  const dir = tmp();
  writeFileSync(join(dir, 'config.json'), '{"protected":["postgres"]}');
  chmodSync(join(dir, 'config.json'), 0o000);
  saveConfig(dir, loadConfig(dir).config);
  chmodSync(join(dir, 'config.json.bak'), 0o600);
  expect(readFileSync(join(dir, 'config.json.bak'), 'utf8')).toBe('{"protected":["postgres"]}');
  expect(loadConfig(dir).warning).toBeNull();
});

test('lecture seule (service) : fichier absent ou invalide → rien n’est créé, renommé ni réécrit', () => {
  const dir = tmp();
  expect(loadConfig(dir, { write: false })).toEqual({ config: DEFAULT_CONFIG, warning: null });
  expect(readdirSync(dir)).toEqual([]);
  writeFileSync(join(dir, 'config.json'), '{ pas du json');
  expect(loadConfig(dir, { write: false })).toMatchObject({ invalid: true, warning: expect.stringContaining('invalide') });
  expect(readdirSync(dir)).toEqual(['config.json']);
  expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('{ pas du json');
});

test('écriture atomique : aucun fichier temporaire ne reste', () => {
  const dir = tmp();
  saveConfig(dir, DEFAULT_CONFIG);
  expect(readdirSync(dir)).toEqual(['config.json']);
});

test('premier lancement en dossier illisible → défauts et avertissement, sans crash', () => {
  if (process.getuid?.() === 0) return; // root écrit partout
  const parent = tmp();
  const dir = join(parent, 'computer-watcher');
  chmodSync(parent, 0o500);
  const r = loadConfig(dir);
  expect(r.config).toEqual(DEFAULT_CONFIG);
  expect(r.warning).not.toBeNull();
  expect(r.warning).toMatch(/Impossible d'écrire/);
  chmodSync(parent, 0o755); // cleanup pour teardown
});

test('fichier invalide en dossier illisible → défauts et avertissement, sans crash', () => {
  if (process.getuid?.() === 0) return; // root écrit partout
  const dir = tmp();
  writeFileSync(join(dir, 'config.json'), '{ pas du json');
  chmodSync(dir, 0o500);
  const r = loadConfig(dir);
  expect(r.config).toEqual({ ...DEFAULT_CONFIG, rules: { enabled: false, list: [], recommendedActive: true, recommendedInactive4h: true, recommendedSeeded: true, recommendedPsi: true }, antigel: { enabled: false, reserveMB: null, budgets: {} } });
  expect(r.warning).not.toBeNull();
  expect(r.warning).toMatch(/Impossible d'écrire/);
  chmodSync(dir, 0o755); // cleanup pour teardown
});

test('validateConfig rejette seuils négatifs et entrées non textuelles', () => {
  expect(validateConfig({ ...DEFAULT_CONFIG, othersThreshold: { memMB: -1, cpuPercent: 1 } })).toBeNull();
  expect(validateConfig({ ...DEFAULT_CONFIG, protected: [1] })).toBeNull();
  expect(validateConfig(DEFAULT_CONFIG)).toEqual(DEFAULT_CONFIG);
});

test('config v1 sans section recorder : valide, défauts ajoutés', () => {
  const { recorder: _r, ...v1 } = DEFAULT_CONFIG;
  expect(validateConfig(v1)).toEqual({ ...v1, recorder: DEFAULT_RECORDER });
});

test('config v1 existante sur disque sans recorder : relue sans .bak ni avertissement', () => {
  const dir = tmp();
  const { recorder: _r, ...v1 } = DEFAULT_CONFIG;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...v1, protected: ['zsh'] }));
  const r = loadConfig(dir);
  expect(r.warning).toBeNull();
  expect(r.config.protected).toEqual(['zsh']);
  expect(r.config.recorder).toEqual(DEFAULT_RECORDER);
  expect(existsSync(join(dir, 'config.json.bak'))).toBe(false);
});

test.each([
  ['intervalSec', 0], ['intervalSec', 61], ['intervalSec', 2.5],
  ['detailHours', 0], ['detailHours', 169],
  ['summaryDays', 0], ['summaryDays', 366],
  ['procMinMemMB', -1], ['procMinCpuPercent', -1],
  ['leakMinMinutes', 4], ['leakMinGrowthMB', -1],
  ['groupMinMemMB', -1], ['groupMinMemMB', 1025], ['groupMinMemMB', 'x'],
  ['enabled', 'oui'],
])('recorder.%s = %s → config invalide', (key, value) => {
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, [key]: value } })).toBeNull();
});

test('recorder valide modifié : conservé', () => {
  const recorder = { ...DEFAULT_RECORDER, intervalSec: 10, enabled: false };
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder })?.recorder).toEqual(recorder);
});

test('recorder.groupMinMemMB : 20 Mo par défaut, ajouté si absent (config d\'une version précédente)', () => {
  expect(DEFAULT_RECORDER.groupMinMemMB).toBe(20);
  const { groupMinMemMB: _g, ...old } = DEFAULT_RECORDER;
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...old, intervalSec: 10 } })?.recorder).toEqual({ ...DEFAULT_RECORDER, intervalSec: 10 });
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, groupMinMemMB: 0 } })?.recorder.groupMinMemMB).toBe(0);
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, groupMinMemMB: 1024 } })?.recorder.groupMinMemMB).toBe(1024);
});

describe('section ui', () => {
  test('par défaut : effets visuels complets, mémoire en RSS', () => {
    expect(DEFAULT_CONFIG.ui).toEqual({ reducedEffects: false, memoryMetric: 'rss', trayIcon: true, closeToTray: true, swapSleepMinMB: 100, diskProjectRoots: [], diskInactiveDays: 30 });
  });
  test('config sans section ui : valide, défaut ajouté', () => {
    const { ui: _u, ...old } = DEFAULT_CONFIG;
    expect(validateConfig(old)?.ui).toEqual({ reducedEffects: false, memoryMetric: 'rss', trayIcon: true, closeToTray: true, swapSleepMinMB: 100, diskProjectRoots: [], diskInactiveDays: 30 });
  });
  test('reducedEffects conservé ; ui sans memoryMetric (config existante) → rss', () => {
    expect(validateConfig({ ...DEFAULT_CONFIG, ui: { reducedEffects: true } })?.ui).toEqual({ ...DEFAULT_CONFIG.ui, reducedEffects: true, memoryMetric: 'rss' });
  });
  test('memoryMetric « pss » conservé', () => {
    expect(validateConfig({ ...DEFAULT_CONFIG, ui: { reducedEffects: false, memoryMetric: 'pss' } })?.ui).toEqual({ ...DEFAULT_CONFIG.ui, memoryMetric: 'pss' });
  });
  test.each([['PSS'], [1], [null], ['']])('memoryMetric = %j → config invalide', (memoryMetric) => {
    expect(validateConfig({ ...DEFAULT_CONFIG, ui: { reducedEffects: false, memoryMetric } })).toBeNull();
  });
  test.each([[null], ['oui'], [{}], [{ reducedEffects: 'true' }]])('ui = %j → config invalide', (ui) => {
    expect(validateConfig({ ...DEFAULT_CONFIG, ui })).toBeNull();
  });
});

describe('ui : barre des tâches et swap endormi', () => {
  test('config existante sans ces champs → icône et fermeture vers la barre activées, 100 Mo', () => {
    const ui = validateConfig({ ...DEFAULT_CONFIG, ui: { reducedEffects: false, memoryMetric: 'pss' } })?.ui;
    expect(ui).toEqual({ reducedEffects: false, memoryMetric: 'pss', trayIcon: true, closeToTray: true, swapSleepMinMB: 100, diskProjectRoots: [], diskInactiveDays: 30 });
  });
  test('valeurs conservées', () => {
    const ui = { ...DEFAULT_CONFIG.ui, trayIcon: false, closeToTray: false, swapSleepMinMB: 65_536 };
    expect(validateConfig({ ...DEFAULT_CONFIG, ui })?.ui).toEqual(ui);
  });
  test.each<[string, unknown]>([
    ['closeToTray', 'oui'], ['trayIcon', 1], ['trayIcon', null], ['swapSleepMinMB', 0], ['swapSleepMinMB', 65_537], ['swapSleepMinMB', 1.5], ['swapSleepMinMB', '100'],
  ])('%s = %j → config invalide', (field, value) => {
    expect(validateConfig({ ...DEFAULT_CONFIG, ui: { ...DEFAULT_CONFIG.ui, [field]: value } })).toBeNull();
  });
});

test('ui.diskProjectRoots / diskInactiveDays : défauts ajoutés à une config existante, bornes', () => {
  const base = structuredClone(DEFAULT_CONFIG) as unknown as { ui: Record<string, unknown> } & Record<string, unknown>;
  delete base.ui.diskProjectRoots;
  delete base.ui.diskInactiveDays;
  expect(validateConfig(base)?.ui).toMatchObject({ diskProjectRoots: [], diskInactiveDays: 30 });
  expect(validateConfig({ ...base, ui: { ...base.ui, diskProjectRoots: ['/home/u/projets/'] } })?.ui.diskProjectRoots).toEqual(['/home/u/projets']);
  expect(validateConfig({ ...base, ui: { ...base.ui, diskProjectRoots: ['relatif'] } })).toBeNull();
  for (const d of [0, 366, 1.5, '30']) expect(validateConfig({ ...base, ui: { ...base.ui, diskInactiveDays: d } }), String(d)).toBeNull();
  expect(validateConfig({ ...base, ui: { ...base.ui, diskInactiveDays: 365 } })?.ui.diskInactiveDays).toBe(365);
  // jamais de tableau partagé avec DEFAULT_UI
  expect(validateConfig(base)?.ui.diskProjectRoots).not.toBe(DEFAULT_CONFIG.ui.diskProjectRoots);
});

test('config sans classify : défauts', () => {
  const { classify: _c, ...old } = DEFAULT_CONFIG;
  expect(validateConfig(old)?.classify).toEqual({ detectPorts: true, overrides: {} });
});

test('classify : overrides valides conservés', () => {
  const classify = { detectPorts: false, overrides: { '/a|node vite': 'front', 'g|x': 'db' } };
  expect(validateConfig({ ...DEFAULT_CONFIG, classify })?.classify).toEqual(classify);
});

test.each<[string, unknown]>([
  ['catégorie inconnue', { detectPorts: true, overrides: { a: 'nope' } }],
  ['> 500 entrées', { detectPorts: true, overrides: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`k${i}`, 'front'])) }],
  ['clé > 300 caractères', { detectPorts: true, overrides: { ['k'.repeat(301)]: 'front' } }],
  ['detectPorts non booléen', { detectPorts: 'yes', overrides: {} }],
  ['overrides absent', { detectPorts: true }],
])('classify invalide (%s) → config invalide', (_n, classify) => {
  expect(validateConfig({ ...DEFAULT_CONFIG, classify })).toBeNull();
});

test('recorder.tmpfsAlertMB : 4000 Mo par défaut, ajouté si absent, bornes 100 à 1 048 576, entier', () => {
  expect(DEFAULT_RECORDER.tmpfsAlertMB).toBe(4000);
  const { tmpfsAlertMB: _t, ...old } = DEFAULT_RECORDER;
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: old })?.recorder.tmpfsAlertMB).toBe(4000);
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, tmpfsAlertMB: 100 } })?.recorder.tmpfsAlertMB).toBe(100);
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, tmpfsAlertMB: 1_048_576 } })?.recorder.tmpfsAlertMB).toBe(1_048_576);
  for (const bad of [99, 1_048_577, 2.5, 'x']) {
    expect(validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, tmpfsAlertMB: bad } }), String(bad)).toBeNull();
  }
});

describe('règles (⑥)', () => {
  test('config v1 existante sans « rules » → valide, recommandées ajoutées une fois, comme une première installation', () => {
    const { rules: _r, ...old } = { ...DEFAULT_CONFIG, rules: undefined };
    const c = validateConfig(old);
    expect(c).not.toBeNull();
    expect(c!.rules).toEqual({ ...DEFAULT_CONFIG.rules, recommendedSeeded: true });
    expect(DEFAULT_CONFIG.rules.enabled).toBe(true);
    expect(DEFAULT_CONFIG.rules.list.map((r) => r.id)).toEqual(['rec-inactive-front-back', 'rec-test-memory', 'rec-antigel']);
  });

  test('une règle invalide écrite à la main → seule cette règle ignorée, erreur visible, reste de la config gardé', () => {
    const dir = tmp();
    const good = { id: 'r-ok', name: 'ok', enabled: true, mode: 'simulate', createdAt: 1, condition: { kind: 'forecast', underMin: 3, includeApps: [] } };
    const bad = { ...good, id: 'r-bad', name: 'cassée', condition: { kind: 'forecast', underMin: 99, includeApps: [] } };
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...DEFAULT_CONFIG, protected: ['x'], rules: { enabled: true, list: [bad, good], recommendedSeeded: true } }));
    const r = loadConfig(dir);
    expect(r.warning).toBeNull();
    expect(r.config.protected).toEqual(['x']);
    expect(r.config.rules).toEqual({ enabled: true, list: [good], recommendedActive: true, recommendedInactive4h: true, recommendedSeeded: true, recommendedPsi: true });
    expect(r.ruleIssues).toEqual([{ index: 0, id: 'r-bad', name: 'cassée', error: expect.stringMatching(/délai/) }]);
    expect(existsSync(join(dir, 'config.json.bak'))).toBe(false);
  });
});

describe('rappel earlyoom (« Ne plus rappeler pendant 7 jours »)', () => {
  test('absent par défaut, config existante sans le champ → valide, toujours absent', () => {
    expect(DEFAULT_CONFIG.earlyoomReminder).toBeUndefined();
    const c = validateConfig(structuredClone(DEFAULT_CONFIG));
    expect(c).not.toBeNull();
    expect(c && 'earlyoomReminder' in c).toBe(false);
  });
  test('horodatage conservé', () => {
    expect(validateConfig({ ...structuredClone(DEFAULT_CONFIG), earlyoomReminder: { snoozedAt: 1_800_000_000_000 } })?.earlyoomReminder).toEqual({ snoozedAt: 1_800_000_000_000 });
  });
  test.each([null, 'x', { snoozedAt: -1 }, { snoozedAt: 'demain' }, { snoozedAt: 1.5 }])('%j → champ ignoré, reste de la config gardé', (v) => {
    const c = validateConfig({ ...structuredClone(DEFAULT_CONFIG), protected: ['acme'], earlyoomReminder: v });
    expect(c?.protected).toEqual(['acme']);
    expect(c && 'earlyoomReminder' in c).toBe(false);
  });
});

test('M-2 : XDG_CONFIG_HOME relatif ignoré', async () => {
  const { configDir } = await import('./config');
  expect(configDir({ XDG_CONFIG_HOME: 'rel' }, '/home/u')).toBe('/home/u/.config/computer-watcher');
});

test('recorder.diskAlertPercent et diskAlertGB : 10 % et 20 Go par défaut, ajoutés si absents, bornes 1–50 et 1–10 000', () => {
  expect(DEFAULT_RECORDER.diskAlertPercent).toBe(10);
  expect(DEFAULT_RECORDER.diskAlertGB).toBe(20);
  const { diskAlertPercent: _p, diskAlertGB: _g, ...old } = DEFAULT_RECORDER;
  expect(validateConfig({ ...DEFAULT_CONFIG, recorder: old })?.recorder).toMatchObject({ diskAlertPercent: 10, diskAlertGB: 20 });
  const ok = (r: Partial<typeof DEFAULT_RECORDER>) => validateConfig({ ...DEFAULT_CONFIG, recorder: { ...DEFAULT_RECORDER, ...r } })?.recorder;
  expect(ok({ diskAlertPercent: 1, diskAlertGB: 1 })).toMatchObject({ diskAlertPercent: 1, diskAlertGB: 1 });
  expect(ok({ diskAlertPercent: 50, diskAlertGB: 10_000 })).toMatchObject({ diskAlertPercent: 50, diskAlertGB: 10_000 });
  for (const bad of [0, 51, 2.5, -1, NaN, '10']) expect(ok({ diskAlertPercent: bad as number }), String(bad)).toBeUndefined();
  for (const bad of [0, 10_001, 1.5, '20']) expect(ok({ diskAlertGB: bad as number }), String(bad)).toBeUndefined();
});

test('antigel : absent d’une config existante → allumé ; section invalide → config refusée ; repli d’une config invalide → éteint', () => {
  const base = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>;
  delete base.antigel;
  expect(validateConfig(base)?.antigel).toEqual({ enabled: true, reserveMB: null, budgets: {}, defaultBudgetMB: 5120 });
  expect(validateConfig({ ...base, antigel: { enabled: 'oui' } })).toBeNull();
  expect(DEFAULT_CONFIG.antigel).toEqual({ enabled: true, reserveMB: null, budgets: {}, defaultBudgetMB: 5120 });
  const dir = mkdtempSync(join(tmpdir(), 'pw-cfg-antigel-'));
  writeFileSync(join(dir, 'config.json'), '{ illisible');
  expect(loadConfig(dir).config.antigel.enabled).toBe(false);
});

test('antigel : budget par défaut absent d’une config existante → 5 Go ; choix écrit (null compris) relu tel quel', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-cfg-defbudget-'));
  const old = structuredClone(DEFAULT_CONFIG) as unknown as { antigel: Record<string, unknown> };
  old.antigel = { enabled: true, reserveMB: null, budgets: { '/home/u/demo': 2048 } };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(old));
  const r = loadConfig(dir);
  expect(r.config.antigel.defaultBudgetMB).toBe(5120);
  expect(r.config.antigel.budgets).toEqual({ '/home/u/demo': 2048 });
  saveConfig(dir, { ...r.config, antigel: { ...r.config.antigel, defaultBudgetMB: null } });
  expect(loadConfig(dir).config.antigel.defaultBudgetMB).toBeNull();
  saveConfig(dir, { ...r.config, antigel: { ...r.config.antigel, defaultBudgetMB: 8192 } });
  expect(loadConfig(dir).config.antigel.defaultBudgetMB).toBe(8192);
});

describe('protectedProjects', () => {
  const { protectedProjects: _omit, ...withoutField } = DEFAULT_CONFIG;
  test('absent (ancienne config) → []', () => {
    expect(validateConfig(withoutField)?.protectedProjects).toEqual([]);
  });
  test('illisible → [], la config reste valide', () => {
    expect(validateConfig({ ...withoutField, protectedProjects: 'oops' })?.protectedProjects).toEqual([]);
  });
  test('normalisé', () => {
    expect(validateConfig({ ...DEFAULT_CONFIG, protectedProjects: ['/x/', 'rel'] })?.protectedProjects).toEqual(['/x']);
  });
});
