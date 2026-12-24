// Page Paquets de bout en bout, mises à jour simulées : vérification, blocage, « Tout mettre à jour », progression, correctifs
// automatiques, question sur une clé, bilan, santé, retrait d'un paquet inutilisé, historique, section, paquet seul, annulation, fermeture pendant une mise à jour, noyaux.
// Usage : npm run test:packages (une minute environ)
//
// Rien de réel n'est touché : PROC_WATCH_PACKAGES_FAKE (hors paquet seulement) remplace pkexec, pacman, yay et flatpak ; HOME et
// XDG_* temporaires sous ~/.cache/pw-packages-page-* ; faux journal de pacman (PROC_WATCH_PACMAN_LOG). La session
// administrateur a son propre test, avec le vrai pacman : scripts/packages-session-e2e.mjs. Captures seulement si
// PACKAGES_SHOTS désigne un dossier (hors du dépôt). Sans ouvrir de fenêtre à l'écran (KDE) :
//   PACKAGES_ELECTRON_ARGS=--ozone-platform=wayland dbus-run-session -- kwin_wayland --virtual --no-lockscreen \
//     --no-global-shortcuts --socket wl-test --exit-with-session 'node scripts/packages-e2e.mjs'
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

mkdirSync(join(homedir(), '.cache'), { recursive: true });
const base = realpathSync(mkdtempSync(join(homedir(), '.cache', 'pw-packages-page-')));
const cleanup = () => rmSync(base, { recursive: true, force: true });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(130); });
const shots = process.env.PACKAGES_SHOTS;

/** Journal factice : une mise à jour complète par mois sur un an. */
const fakeLog = () => {
  const out = [];
  for (let i = 12; i >= 1; i--) {
    const d = new Date(Date.now() - i * 29 * 86_400_000).toISOString().slice(0, 19);
    const line = (tag, m) => out.push(`[${d}+0000] [${tag}] ${m}`);
    line('PACMAN', "Running 'pacman -Syu'");
    line('PACMAN', 'starting full system upgrade');
    line('ALPM-SCRIPTLET', "Tagged snapshot '2026-01-01_10-00-00': ondemand");
    line('ALPM', 'transaction started');
    for (let k = 0; k < 6 + ((i * 7) % 11); k++) line('ALPM', `upgraded ${['firefox', 'mesa', 'linux', 'bash', 'python', 'vim', 'curl', 'git', 'ffmpeg', 'glibc', 'zstd', 'qt6-base', 'gtk4', 'cmake', 'xz', 'dbus', 'gcc'][k]} (${13 - i}.0-1 -> ${14 - i}.0-1)`);
    line('ALPM', 'transaction completed');
  }
  return `${out.join('\n')}\n`;
};

async function open(name, speed) {
  const root = join(base, name);
  const [home, cfg, data] = ['home', 'cfg', 'data'].map((d) => join(root, d));
  for (const d of [home, join(cfg, 'computer-watcher'), data]) mkdirSync(d, { recursive: true });
  writeFileSync(join(cfg, 'computer-watcher', 'onboarding.json'), '{"version":1,"done":true}\n');
  const log = join(root, 'pacman.log');
  writeFileSync(log, fakeLog());
  const app = await electron.launch({
    args: ['.', ...(process.env.PACKAGES_ELECTRON_ARGS ?? '').split(' ').filter(Boolean)],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: cfg, XDG_DATA_HOME: data, XDG_CACHE_HOME: join(home, '.cache'), PROC_WATCH_NO_RECORDER_SYNC: '1', PROC_WATCH_NO_ANTIGEL: '1', PROC_WATCH_PACKAGES_FAKE: String(speed), PROC_WATCH_PACMAN_LOG: log },
  });
  const w = await app.firstWindow();
  const errors = [];
  w.on('pageerror', (e) => errors.push(e.message));
  // boîtes natives : réponse prévue, texte gardé
  await app.evaluate(({ dialog }) => {
    globalThis.boxes = [];
    globalThis.reply = 1;
    dialog.showMessageBox = async (...a) => (globalThis.boxes.push(a.at(-1)), { response: globalThis.reply, checkboxChecked: false });
  });
  await w.waitForSelector('[data-testid="snapshot-ready"]', { state: 'attached', timeout: 30_000 });
  await w.setViewportSize?.({ width: 1180, height: 860 });
  // rappel d'earlyoom (absent du faux système) : il couvrirait le haut de la page
  await w.click('[data-testid="earlyoom-popup-snooze"]', { timeout: 5_000 }).catch(() => {});
  await w.click('[data-testid="tab-packages"]');
  await w.waitForSelector('[data-testid="packages-run-all"]:not([disabled])', { timeout: 20_000 });
  const shot = async (n) => shots && (mkdirSync(shots, { recursive: true }), await w.screenshot({ path: join(shots, `${n}.png`) }));
  return { app, w, errors, shot, data, boxes: () => app.evaluate(() => globalThis.boxes), reply: (n) => app.evaluate((_e, x) => void (globalThis.reply = x), n) };
}
const phase = (w, p, timeout = 40_000) => w.waitForSelector(`[data-testid="packages-page"][data-phase="${p}"]`, { timeout });

async function everything() {
  const t = await open('tout', 1.6);
  const { w } = t;
  try {
    await t.shot('1-accueil');
    assert.match(await w.textContent('[data-testid="packages-blockers"]'), /lib32-audit/);
    assert.equal(await w.textContent('[data-testid="packages-badge"]'), '30');
    await w.click('[data-testid="packages-run-all"]');
    await w.waitForSelector('[data-testid="packages-show"]');
    await w.waitForSelector('[data-testid="packages-fixing"]'); // téléchargement coupé, repris d'office
    await t.shot('2-correction');
    // jamais plus de téléchargé que le total annoncé, même le temps d'une animation
    await w.evaluate(() => {
      const kb = (s) => Number(s.replace(/[^\d,]/g, '').replace(',', '.')) * (/Go/.test(s) ? 1048576 : /Mo/.test(s) ? 1024 : 1);
      window.tropTelecharge = [];
      new MutationObserver(() => {
        const [done, total] = [...document.querySelectorAll('.pk-tiles .stat:first-child .stat-value > *')].map((e) => e.textContent);
        if (total && kb(done) > kb(total) * 1.02) window.tropTelecharge.push(`${done} ${total}`);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    // l'avancement ne recule jamais
    const seen = [];
    let asked = false;
    let shotAt = [12, 42, 55, 80, 93];
    const steps = new Set();
    for (;;) {
      const s = await w.evaluate(() => ({
        p: Number(document.querySelector('.pk-ring')?.getAttribute('aria-valuenow') ?? -1), ask: !!document.querySelector('[data-testid="packages-problem"]'), phase: document.querySelector('[data-testid="packages-page"]').dataset.phase,
        steps: [...document.querySelectorAll('[data-testid="packages-steps"] li')].map((l) => `${l.dataset.state} ${l.querySelector('.name').textContent}`),
      }));
      s.steps.forEach((x) => steps.add(x));
      if (s.phase !== 'running') break;
      if (s.p >= 0) seen.push(s.p);
      if (s.p >= shotAt[0]) await t.shot(`3-en-cours-${shotAt.shift()}`);
      if (s.ask && !asked) {
        asked = true;
        assert.match(await w.textContent('[data-testid="packages-problem"]'), /tidal-hifi[\s\S]*0123456789ABCDEF/);
        await w.click('[data-testid="packages-console-toggle"]');
        await t.shot('4-question');
        await w.click('[data-testid="packages-skip"]');
      }
      await w.waitForTimeout(120);
    }
    assert.ok(asked, 'question posée à la fin');
    assert.deepEqual(await w.evaluate(() => window.tropTelecharge), []);
    for (const x of ['active Téléchargement', 'done Instantané', 'active Installation', 'active Sources', 'active Compilation', 'skipped Compilation', 'active Mise en paquet', 'active GL.default', 'done Platform.Locale']) assert.ok(steps.has(x), `sous-étape « ${x} » : ${[...steps].join(', ')}`);
    assert.deepEqual([...seen].sort((a, b) => a - b), seen, 'avancement monotone');
    assert.ok(new Set(seen).size > 15, `avancement continu : ${[...new Set(seen)]}`);
    await w.waitForSelector('[data-testid="packages-summary"][data-outcome="partial"]');
    const text = await w.textContent('[data-testid="packages-summary"]');
    for (const re of [/29 éléments mis à jour, 1 en échec/, /noyau a changé/, /sans crc32c_intel \(sans danger\)[\s\S]*6 décembre/, /sans les tests/, /2026-12-23_10-00-00/, /lib32-pam/]) assert.match(text, re);
    await phase(w, 'idle');
    await t.shot('5-bilan');
    const boxes = await t.boxes();
    assert.equal(boxes.length, 1, 'une seule confirmation');
    assert.match(boxes[0].detail, /une seule fois/);
    // historique : passage enregistré et retrouvé
    // une simulation n'écrit jamais dans le vrai historique
    assert.match(readFileSync(join(t.data, 'computer-watcher', 'packages-demo', 'runs.jsonl'), 'utf8'), /"outcome":"partial"/);
    for (const p of ['app-events.jsonl', 'packages']) assert.ok(!existsSync(join(t.data, 'computer-watcher', p)), p);
    // plus rien de coché : pas de bouton mort, tout se recoche d'un coup, par section ou depuis l'en-tête
    const aur = '[data-testid="packages-section"][data-source="aur"]';
    await w.click(`${aur} [data-testid="packages-tick-all"]`);
    assert.equal(await w.locator(`${aur} .pk-row input:checked`).count(), 2, 'tout cocher');
    await w.click(`${aur} [data-testid="packages-tick-all"]`);
    assert.match(await w.innerText('[data-testid="packages-hero"]'), /Rien de coché/);
    assert.equal(await w.$('[data-testid="packages-run-all"]'), null);
    await t.shot('5b-rien-de-coche');
    await w.click('[data-testid="packages-pick-all"]');
    await w.waitForSelector('[data-testid="packages-run-all"]:not([disabled])');
    assert.equal(await w.locator(`${aur} .pk-row input:checked`).count(), 2);
    // santé : examen après la vérification, réparation cochée d'office, retrait coché à la main, le tout en une boîte
    await w.click('[data-testid="packages-tab-health"]');
    await w.waitForSelector('[data-testid="packages-health"][data-count="4"]');
    await t.shot('7-sante');
    await w.click('[data-id="libs:khotkeys"] input');
    await t.reply(1);
    await w.click('[data-testid="packages-repair"]');
    await w.waitForSelector('[data-testid="packages-health"][data-count="2"]', { timeout: 15_000 });
    assert.match((await t.boxes()).at(-1).detail, /libei[\s\S]*khotkeys[\s\S]*une seule fois/);
    assert.match(await w.innerText('body'), /2 problèmes réparés/);
    await phase(w, 'idle');
    await w.click('.pk-tabs [role="tab"]:first-child');
    // paquet inutilisé : retiré sur place, une seule boîte qui dit tout ce qui part
    await t.reply(1);
    await w.click('[data-testid="packages-drop"]');
    await w.waitForFunction(() => !document.querySelector('[data-id="gcc14-libs"]'), null, { timeout: 15_000 });
    assert.match((await t.boxes()).at(-1).detail, /gcc14-libs[\s\S]*libmpc/);
    assert.match(await w.innerText('body'), /2 paquets retirés/);
    assert.equal(await w.$('[data-testid="packages-unused"]'), null);
    await phase(w, 'idle');
    await w.click('[data-testid="packages-tab-history"]');
    await w.waitForSelector('[data-testid="packages-history-entry"]');
    assert.match(await w.textContent('.pk-entry.kind-app'), /depuis cette page/);
    await t.shot('6-historique');
    await w.fill('.pk-history .pk-search', 'mesa');
    await w.waitForFunction(() => [...document.querySelectorAll('.pk-entry-body li')].length > 0 && [...document.querySelectorAll('.pk-entry-body li')].every((l) => l.textContent.includes('mesa')));
    assert.deepEqual(t.errors, []);
  } finally {
    await t.app.close();
  }
}

async function parts() {
  const t = await open('parties', 6);
  const { w } = t;
  try {
    // refus dans la boîte native : rien ne démarre
    await t.reply(0);
    await w.click('[data-source="flatpak"] [data-testid="packages-run-section"]');
    await phase(w, 'idle');
    assert.equal(await w.$('[data-testid="packages-show"]'), null);
    // une section
    await t.reply(1);
    await w.click('[data-source="flatpak"] [data-testid="packages-run-section"]');
    await w.waitForSelector('[data-testid="packages-summary"][data-outcome="done"]', { timeout: 30_000 });
    await phase(w, 'idle');
    await w.waitForFunction(() => /À jour/.test(document.querySelector('[data-testid="packages-section"][data-source="flatpak"]').textContent));
    // un seul paquet officiel : averti
    await w.click('[data-source="pacman"] .pk-fold');
    await w.click('[data-id="vim"] .pk-one');
    await phase(w, 'running');
    await phase(w, 'idle');
    assert.match((await t.boxes()).at(-1).detail, /mise à jour partielle/);
    // fermeture pendant une mise à jour : demandée, puis refusée
    await w.waitForSelector('[data-testid="packages-run-all"]:not([disabled])');
    await w.click('[data-testid="packages-run-all"]');
    await phase(w, 'running');
    await t.reply(0);
    await t.app.evaluate(({ app }) => app.quit());
    await w.waitForTimeout(300);
    assert.match((await t.boxes()).at(-1).message, /en cours/);
    // désinstallation de l'app refusée tant que la mise à jour tourne, sans même poser la question
    const asked = (await t.boxes()).length;
    assert.match(await w.evaluate(() => window.procWatch.uninstall.run({ history: false, config: false }).then(() => 'acceptée', (e) => e.message)), /mise à jour du système est en cours/);
    assert.equal((await t.boxes()).length, asked);
    // annulation pendant le téléchargement
    await w.click('[data-testid="packages-cancel"]');
    await w.waitForSelector('[data-testid="packages-summary"][data-outcome="cancelled"]', { timeout: 20_000 });
    assert.deepEqual(t.errors, []);
  } finally {
    await t.app.close();
  }
}

async function kernels() {
  const t = await open('noyaux', 2);
  const { w } = t;
  const row = (id) => `[data-testid="packages-kernel"][data-id="${id}"]`;
  try {
    await w.click('[data-testid="packages-tab-kernels"]');
    await w.waitForSelector('[data-testid="packages-kernels"][data-installed="linux73 linux618"]');
    await t.shot('8-noyaux');
    // noyau en marche : aucune case ; rien de coché d'office
    assert.equal(await w.$(`${row('linux73')} input`), null);
    assert.ok(await w.isDisabled('[data-testid="packages-kernels-apply"]'));
    assert.match(await w.innerText(row('linux66-rt')), /Pas offert pour ce noyau : virtualbox-host-modules/);
    // refus dans la boîte : rien ne démarre
    await w.click(`${row('linux612')} input`);
    await w.click(`${row('linux618')} input`);
    await t.shot('9-noyaux-coches');
    await t.reply(0);
    await w.click('[data-testid="packages-kernels-apply"]');
    await w.waitForFunction(() => document.querySelector('[data-testid="packages-page"]').dataset.phase === 'idle');
    assert.equal(await w.$('[data-testid="packages-show"]'), null);
    // un ajout et un retrait : une seule boîte, avancement qui ne recule pas, bilan dans l'onglet
    await t.reply(1);
    await w.click('[data-testid="packages-kernels-apply"]');
    await w.waitForSelector('[data-testid="packages-show"]');
    const seen = [];
    const steps = new Set();
    let shot = false;
    for (;;) {
      const s = await w.evaluate(() => ({
        p: Number(document.querySelector('.pk-ring')?.getAttribute('aria-valuenow') ?? -1), phase: document.querySelector('[data-testid="packages-page"]').dataset.phase,
        steps: [...document.querySelectorAll('[data-testid="packages-steps"] li')].map((l) => `${l.dataset.state} ${l.querySelector('.name').textContent}`),
      }));
      if (s.phase !== 'running') break;
      s.steps.forEach((x) => steps.add(x));
      if (s.p >= 0) seen.push(s.p);
      if (!shot && s.steps.includes('active Retrait')) (shot = true), await t.shot('10-noyaux-en-cours');
      await w.waitForTimeout(80);
    }
    for (const x of ['active Téléchargement', 'active Installation', 'active Finalisation', 'active Retrait']) assert.ok(steps.has(x), `sous-étape « ${x} » : ${[...steps].join(', ')}`);
    assert.deepEqual([...seen].sort((a, b) => a - b), seen, 'avancement monotone');
    assert.ok(new Set(seen).size > 8, `avancement continu : ${[...new Set(seen)]}`);
    await w.waitForSelector('[data-testid="packages-summary"][data-outcome="done"]');
    assert.match(await w.innerText('[data-testid="packages-summary"]'), /linux612 installé, linux618 retiré[\s\S]*Redémarre quand tu peux pour te servir de linux612/);
    await w.waitForSelector('[data-testid="packages-kernels"][data-installed="linux73 linux612"]', { timeout: 15_000 });
    await t.shot('11-noyaux-bilan');
    const boxes = await t.boxes();
    assert.equal(boxes.length, 2, 'une boîte par demande');
    assert.match(boxes[1].message, /2 changements/);
    assert.match(boxes[1].detail, /linux612-virtualbox-host-modules[\s\S]*linux618-headers[\s\S]*une seule fois/);
    // le bilan d'un noyau reste dans son onglet
    await phase(w, 'idle');
    await w.click('.pk-tabs [role="tab"]:first-child');
    await w.waitForSelector('[data-testid="packages-hero"]');
    assert.equal(await w.$('[data-testid="packages-summary"]'), null);
    assert.deepEqual(t.errors, []);
  } finally {
    await t.app.close();
  }
}

try {
  const t0 = Date.now();
  const all = { 'tout mettre à jour': everything, 'section, paquet, annulation, fermeture': parts, noyaux: kernels };
  const names = process.argv[2] ? [process.argv[2]] : Object.keys(all);
  const r = await Promise.allSettled(names.map((n) => all[n]()));
  r.forEach((x, i) => console.log(names[i], x.status === 'fulfilled' ? 'OK' : `ÉCHEC\n${x.reason?.stack ?? x.reason}`));
  if (r.some((x) => x.status === 'rejected')) process.exitCode = 1;
  else console.log(`PACKAGES PAGE OK (${Math.round((Date.now() - t0) / 1000)} s)`);
} finally {
  cleanup();
}
