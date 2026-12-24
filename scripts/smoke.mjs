import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

// Config temporaire (sous ~/.cache : /tmp est en RAM) : jamais la config réelle, et pas de collision avec le verrou
// d'instance unique d'une app déjà ouverte. PROC_WATCH_NO_RECORDER_SYNC : le service systemd réel n'est pas touché.
mkdirSync(join(homedir(), '.cache'), { recursive: true });
const cfg = mkdtempSync(join(homedir(), '.cache', 'pw-smoke-'));
// Accueil déjà fait (sauf SMOKE_ONBOARDING=1) : l'assistant du premier lancement ne recouvre pas la page vérifiée.
if (!process.env.SMOKE_ONBOARDING) {
  mkdirSync(join(cfg, 'computer-watcher'), { recursive: true });
  writeFileSync(join(cfg, 'computer-watcher', 'onboarding.json'), '{"version":1,"done":true}\n');
}
const env = { ...process.env, XDG_CONFIG_HOME: cfg, PROC_WATCH_NO_RECORDER_SYNC: '1', PROC_WATCH_NO_ANTIGEL: '1' };
const app = await electron.launch(
  process.env.SMOKE_EXECUTABLE ? { executablePath: process.env.SMOKE_EXECUTABLE, args: [], env } : { args: ['.'], env },
);
try {
  const win = await app.firstWindow();
  const selector = process.env.SMOKE_SELECTOR ?? '[data-testid="snapshot-ready"]';
  await win.waitForSelector(selector, { timeout: 15000 });
  await win.screenshot({ path: process.env.SMOKE_SCREENSHOT ?? 'smoke.png' });
  console.log('SMOKE OK:', await win.locator(selector).first().innerText());
  if (process.env.SMOKE_DETAIL) {
    await win.locator('[data-testid="group-card"]').first().click();
    await win.waitForSelector('table.tree, .subgroup', { timeout: 5000 });
    await win.screenshot({ path: 'smoke-detail.png' });
  }
  // Processus d'affichage tué (comme par earlyoom) : la fenêtre se recharge toute seule (lu par le main : la page de Playwright est morte avec lui)
  await app.evaluate(({ BrowserWindow }) => process.kill(BrowserWindow.getAllWindows()[0].webContents.getOSProcessId(), 'SIGKILL'));
  const back = () => app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0].webContents;
    return !w.isCrashed() && !w.isLoading() && w.executeJavaScript('!!document.querySelector(\'[data-testid="snapshot-ready"]\')');
  }).catch(() => false);
  await new Promise((r) => setTimeout(r, 500));
  let ok = false;
  for (let i = 0; i < 40 && !(ok = await back()); i++) await new Promise((r) => setTimeout(r, 250));
  if (!ok) throw new Error('fenêtre restée vide après la mort du processus d’affichage');
  console.log('SMOKE RECHARGEMENT OK');
} finally {
  // Fermer la fenêtre la garderait dans la barre des tâches : quitter explicitement.
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  await app.close();
  rmSync(cfg, { recursive: true, force: true });
}
