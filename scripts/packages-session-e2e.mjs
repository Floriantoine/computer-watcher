// Session administrateur de la page Paquets, avec le VRAI pacman dans une racine jetable : mise à jour complète (téléchargement
// mesuré, installation, retrait), annulation pendant le téléchargement, verrou périmé, verrou tenu, app fermée brutalement.
// Usage : npm run test:packages-session (Arch et dérivées, réseau nécessaire, une minute environ)
//
// Rien du système n'est touché : aucun pkexec ; le script tourne dans un espace de noms utilisateur (`unshare -Ur` : « root »
// sans aucun droit réel), et le pacman qu'il appelle est une enveloppe qui impose --root, --dbpath, --cachedir et --config
// sous ~/.cache/pw-packages-*, supprimé à la fin.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

if (!existsSync('/usr/bin/pacman')) {
  console.log('PACKAGES SESSION : pacman absent, test ignoré');
  process.exit(0);
}
mkdirSync(join(homedir(), '.cache'), { recursive: true });
const base = mkdtempSync(join(homedir(), '.cache', 'pw-packages-'));
const cleanup = () => rmSync(base, { recursive: true, force: true });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(130); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const lib = join(base, 'session.mjs');
  await build({ entryPoints: ['src/main/packagesSession.ts'], bundle: true, platform: 'node', format: 'esm', outfile: lib, logLevel: 'error' });
  const { sessionScript, openSession, REAL_BINS, SESSION_ARGV0 } = await import(lib);

  const makeRoot = (name) => {
    const root = join(base, name);
    for (const d of ['var/lib/pacman', 'cache', 'hooks', 'tmp', 'run']) mkdirSync(join(root, d), { recursive: true });
    const conf = join(root, 'pacman.conf');
    writeFileSync(conf, `[options]\nArchitecture = auto\nParallelDownloads = 3\nSigLevel = Never\nCacheDir = ${root}/cache\n[core]\nInclude = /etc/pacman.d/mirrorlist\n[extra]\nInclude = /etc/pacman.d/mirrorlist\n`);
    const opts = `--config ${conf} --root ${root} --dbpath ${root}/var/lib/pacman --cachedir ${root}/cache --logfile ${root}/log --hookdir ${root}/hooks --disable-sandbox`;
    const pacman = join(root, 'pacman');
    writeFileSync(pacman, `#!/bin/bash\n[[ "$1" == -Qq ]] && exec /usr/bin/pacman -Qq --root ${root} --dbpath ${root}/var/lib/pacman\n# options d'abord : après « -- », pacman les prendrait pour des noms de paquets et viserait la vraie base\ncase "$1" in -S*|-R*) d=-dd ;; *) d= ;; esac\nexec /usr/bin/pacman ${opts} $d "$@"\n`);
    const conf2 = join(root, 'pacman-conf');
    writeFileSync(conf2, `#!/bin/sh\necho ${root}/cache\n`);
    for (const f of [pacman, conf2]) chmodSync(f, 0o755);
    const lock = join(root, 'var/lib/pacman/db.lck');
    const script = sessionScript({ ...REAL_BINS, pacman, pacmanConf: conf2, lock, run: join(root, 'run'), inhibit: '/usr/bin/absent' });
    let child;
    const open = () => openSession(() => (child = spawn('/usr/bin/unshare', ['-Ur', '/usr/bin/bash', '-c', script, SESSION_ARGV0], { stdio: 'pipe', env: { PATH: '/usr/bin', PKEXEC_UID: '0' } })));
    // `pacman -Q` rend 1 quand rien n'est installé
    const q = () => spawnSync('/usr/bin/pacman', ['--config', conf, '--root', root, '--dbpath', `${root}/var/lib/pacman`, '-Q'], { encoding: 'utf8' }).stdout.trim();
    return { root, lock, open, q, child: () => child, cache: () => readdirSync(join(root, 'cache')) };
  };

  const record = () => {
    const log = { lines: [], phases: [], bytes: [] };
    return { log, on: { line: (l) => log.lines.push(l), phase: (p) => log.phases.push(p), bytes: (n) => log.bytes.push(n) } };
  };

  const upgrade = async () => {
    const r = makeRoot('maj');
    const o = await r.open();
    assert.ok(o.ok, `session ouverte : ${JSON.stringify(o)}`);
    // paquets officiels : téléchargement mesuré puis installation
    const a = record();
    assert.equal(await o.session.run('install', ['-', '0', '0', 'ripgrep', 'jq', 'tree'], a.on), 0, a.log.lines.join('\n'));
    assert.deepEqual(a.log.phases, ['download', 'install']);
    assert.ok(a.log.lines.includes('installing tree...'), 'sortie de pacman relayée');
    assert.ok(a.log.bytes.at(-1) > 1_000_000, `octets mesurés : ${a.log.bytes}`);
    assert.ok(a.log.lines.every((l) => !l.includes('\u001e')));
    // mise à jour complète avec retrait d'un paquet bloquant, dans la même session (aucune autre authentification)
    const b = record();
    assert.equal(await o.session.run('upgrade', ['audit=4.2.1', 'tree', '-', '0', '1'], b.on), 0, b.log.lines.join('\n'));
    assert.deepEqual(b.log.phases, ['download', 'install', 'remove']);
    assert.match(r.q(), /^jq .*\nripgrep /);
    assert.doesNotMatch(r.q(), /^tree /m);
    // ordres refusés : rien n'est lancé
    for (const [verb, args] of [['install', ['-', '0', '0', '--root=/']], ['snapshot', ['autre']], ['upgrade', ['-', 'a;b', '-', '0', '0']], ['aur-files', ['0', '-', '/etc/passwd']], ['flatpak', ['x']], ['aur-mark', ['autre', 'jq']]]) {
      assert.equal(await o.session.run(verb, args), 64, `${verb} ${args}`);
    }
    // verrou périmé (personne ne le tient) : retiré, l'ordre passe
    writeFileSync(r.lock, '');
    const c = record();
    assert.equal(await o.session.run('aur-mark', ['asdeps', 'jq'], c.on), 0, c.log.lines.join('\n'));
    // fichier effacé : le même paquet réinstallé
    rmSync(join(r.root, 'usr/bin/jq'));
    assert.equal(await o.session.run('reinstall', ['jq'], c.on), 0, c.log.lines.join('\n'));
    assert.ok(existsSync(join(r.root, 'usr/bin/jq')));
    // paquet inutilisé retiré depuis la page
    assert.equal(await o.session.run('aur-drop', ['jq'], c.on), 0, c.log.lines.join('\n'));
    assert.doesNotMatch(r.q(), /^jq /m);
    assert.match(r.q(), /^ripgrep /m);
    assert.equal(await o.session.run('aur-drop', ['--root=/']), 64);
    assert.ok(c.log.lines.some((l) => l.startsWith('Verrou périmé')));
    assert.ok(!existsSync(r.lock));
    o.session.end();
  };

  const cancelled = async () => {
    const r = makeRoot('annule');
    const o = await r.open();
    assert.ok(o.ok);
    const a = record();
    const done = o.session.run('install', ['-', '0', '0', 'linux-firmware-nvidia', 'go'], { ...a.on, bytes: (n) => { a.log.bytes.push(n); if (n > 2_000_000) o.session.cancel(); } });
    assert.equal(await done, 75, a.log.lines.join('\n'));
    assert.ok(!existsSync(r.lock), 'verrou libéré par pacman');
    assert.equal(r.q(), '', 'rien d’installé');
    // la session reste utilisable après une annulation
    assert.equal(await o.session.run('install', ['-', '0', '0', 'tree']), 0);
    // verrou tenu par un processus vivant : refusé, jamais retiré (dans l'espace de noms de la session : ce « root » factice ne
    // voit pas les fichiers ouverts des autres processus, contrairement au vrai)
    const holder = spawn('/usr/bin/nsenter', ['-U', '--preserve-credentials', '-t', String(r.child().pid), '/usr/bin/bash', '-c', `exec 9> ${r.lock}; exec sleep 20`], { stdio: 'ignore' });
    await wait(300);
    assert.equal(await o.session.run('aur-mark', ['asdeps', 'tree']), 65);
    assert.ok(existsSync(r.lock));
    holder.kill();
    o.session.end();
  };

  // app tuée pendant l'installation : elle va à son terme ; pendant le téléchargement : arrêtée proprement
  const orphaned = async () => {
    const r = makeRoot('orpheline');
    const o = await r.open();
    assert.ok(o.ok);
    void o.session.run('install', ['-', '0', '0', 'go'], { phase: (p) => { if (p === 'install') { r.child().stdin.destroy(); r.child().stdout.destroy(); } } });
    for (let i = 0; i < 200 && r.child().exitCode === null; i++) await wait(200);
    assert.equal(r.child().exitCode, 0, 'la session se ferme d’elle-même');
    assert.match(r.q(), /^go /, 'installation terminée malgré la fermeture de l’app');
    assert.ok(!existsSync(r.lock));
    assert.deepEqual(readdirSync(join(r.root, 'run')), [], 'dossier de travail retiré');
  };

  const t0 = Date.now();
  const results = await Promise.allSettled([upgrade(), cancelled(), orphaned()]);
  for (const [i, x] of results.entries()) console.log(['mise à jour', 'annulation et verrous', 'app fermée'][i], x.status === 'fulfilled' ? 'OK' : `ÉCHEC\n${x.reason?.stack ?? x.reason}`);
  assert.ok(results.every((x) => x.status === 'fulfilled'));
  console.log(`PACKAGES SESSION OK (${Math.round((Date.now() - t0) / 1000)} s, ${tmpdir()} non utilisé)`);
} finally {
  cleanup();
}
