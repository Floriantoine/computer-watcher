// Session administrateur de la page Paquets, avec le VRAI pacman dans une racine jetable : mise à jour complète (téléchargement
// mesuré, installation, retrait), annulation pendant le téléchargement, verrou périmé, verrou tenu, app fermée brutalement ; noyaux
// factices (petits paquets faits sur place) : ajout, image de démarrage, menu, retrait, noyau en marche intouchable, ajout défait.
// Usage : npm run test:packages-session (Arch et dérivées, réseau nécessaire, une minute environ) ; un seul scénario, par exemple
// les noyaux, sans réseau : node scripts/packages-session-e2e.mjs noyaux
//
// Rien du système n'est touché : aucun pkexec ; le script tourne dans un espace de noms utilisateur (`unshare -Ur` : « root »
// sans aucun droit réel), et le pacman qu'il appelle est une enveloppe qui impose --root, --dbpath, --cachedir et --config
// sous ~/.cache/pw-packages-*, supprimé à la fin.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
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

  const makeRoot = (name, repos = ['core', 'extra'].map((x) => `[${x}]\nInclude = /etc/pacman.d/mirrorlist\n`).join(''), bins = {}) => {
    const root = join(base, name);
    for (const d of ['var/lib/pacman', 'cache', 'hooks', 'tmp', 'run']) mkdirSync(join(root, d), { recursive: true });
    const conf = join(root, 'pacman.conf');
    writeFileSync(conf, `[options]\nArchitecture = auto\nParallelDownloads = 3\nSigLevel = Never\nCacheDir = ${root}/cache\n${repos}`);
    const opts = `--config ${conf} --root ${root} --dbpath ${root}/var/lib/pacman --cachedir ${root}/cache --logfile ${root}/log --hookdir ${root}/hooks --disable-sandbox`;
    const pacman = join(root, 'pacman');
    writeFileSync(pacman, `#!/bin/bash\n[[ "$1" == -Qq ]] && exec /usr/bin/pacman -Qq --root ${root} --dbpath ${root}/var/lib/pacman\n# options d'abord : après « -- », pacman les prendrait pour des noms de paquets et viserait la vraie base\ncase "$1" in -S*|-R*) d=-dd ;; *) d= ;; esac\nexec /usr/bin/pacman ${opts} $d "$@"\n`);
    const conf2 = join(root, 'pacman-conf');
    writeFileSync(conf2, `#!/bin/sh\necho ${root}/cache\n`);
    for (const f of [pacman, conf2]) chmodSync(f, 0o755);
    const lock = join(root, 'var/lib/pacman/db.lck');
    const script = sessionScript({ ...REAL_BINS, pacman, pacmanConf: conf2, lock, run: join(root, 'run'), inhibit: '/usr/bin/absent', ...bins });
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

  // Noyaux : paquets factices dans un dépôt local. « linux-marche » se fait passer pour le noyau en marche (même version de modules).
  const kernels = async () => {
    const root = join(base, 'noyaux');
    const repo = join(root, 'depot');
    const [modules, boot, efi, presets, grubCfg] = ['usr/lib/modules', 'boot', 'efi', 'etc/mkinitcpio.d', 'boot/grub/grub.cfg'].map((d) => join(root, d));
    for (const d of [repo, presets, efi, join(boot, 'grub')]) mkdirSync(d, { recursive: true });
    const exe = (name, text) => (writeFileSync(join(root, name), `#!/bin/bash\n${text}\n`), chmodSync(join(root, name), 0o755), join(root, name));
    // mkinitcpio factice : muet pour « linux612 » (image jamais créée) ; grub-mkconfig factice : liste les noyaux présents
    const mkinitcpio = exe('mkinitcpio', `echo "image $2"; [[ $2 == linux612 ]] || head -c 3000000 /dev/zero > ${boot}/initramfs-$2.img`);
    const grubMkconfig = exe('grub-mkconfig', `{ echo '# grub-mkconfig'; ls ${modules}; } > "$2"`);
    const rel = { 'linux-marche': release(), linux618: '6.18.68-1-ESSAI', linux612: '6.12.1-1-ESSAI', linux74: '7.4.0-1-ESSAI' };
    const pack = (name, files) => {
      const dir = join(root, 'paquets', name);
      for (const [f, text] of Object.entries(files)) (mkdirSync(join(dir, f, '..'), { recursive: true }), writeFileSync(join(dir, f), text));
      writeFileSync(join(dir, '.PKGINFO'), `pkgname = ${name}\npkgbase = ${name}\npkgver = 1-1\npkgdesc = essai\nurl = x\nbuilddate = 1\npackager = essai\nsize = 10\narch = any\n`);
      const file = join(repo, `${name}-1-1-any.pkg.tar.zst`);
      assert.equal(spawnSync('/usr/bin/bsdtar', ['--zstd', '-cf', file, '-C', dir, '.PKGINFO', ...new Set(Object.keys(files).map((f) => f.split('/')[0]))], { encoding: 'utf8' }).status, 0);
      return file;
    };
    const files = Object.entries(rel).flatMap(([k, r]) => [
      pack(k, { [`usr/lib/modules/${r}/vmlinuz`]: 'x', [`usr/lib/modules/${r}/pkgbase`]: `${k}\n` }), pack(`${k}-headers`, { [`usr/lib/modules/${r}/build/Makefile`]: 'x' }),
    ]);
    files.push(pack('autre', { 'usr/share/autre': 'x' }));
    const added = spawnSync('/usr/bin/repo-add', ['-q', join(repo, 'essai.db.tar.gz'), ...files], { encoding: 'utf8' });
    assert.equal(added.status, 0, added.stderr);
    const r = makeRoot('noyaux', `[essai]\nServer = file://${repo}\n`, { modules, boot, efi, presets, grubCfg, grubMkconfig, mkinitcpio });
    const o = await r.open();
    assert.ok(o.ok);
    const run = async (verb, args) => {
      const x = record();
      return { code: await o.session.run(verb, args, x.on), ...x.log, text: x.log.lines.join('\n') };
    };
    const has = (k) => new RegExp(`^${k} `, 'm').test(r.q());
    assert.equal((await run('refresh-db', [])).code, 0);
    // aucun noyau en marche reconnu : ajout permis sans rien conclure sur l'image, retrait refusé
    let x = await run('kernels', ['linux618,linux618-headers', '-']);
    assert.equal(x.code, 0, x.text);
    assert.match(x.text, /non vérifiée/);
    assert.deepEqual(x.phases, ['download', 'install']);
    assert.equal((await run('kernels', ['-', 'linux618'])).code, 66);
    x = await run('kernels', ['linux-marche,linux-marche-headers', '-']);
    assert.equal(x.code, 0, x.text);
    writeFileSync(join(boot, 'initramfs-linux-marche.img'), Buffer.alloc(3_000_000));
    writeFileSync(grubCfg, '# écrit par grub-mkconfig\n');
    for (const k of ['linux612', 'linux74']) writeFileSync(join(presets, `${k}.preset`), '');
    // aucun crochet n'a fait l'image : mkinitcpio relancé, menu refait, ancien noyau retiré dans le même ordre
    x = await run('kernels', ['linux74,linux74-headers', 'linux618,linux618-headers']);
    assert.equal(x.code, 0, x.text);
    assert.deepEqual(x.phases, ['download', 'install', 'remove']);
    assert.match(x.text, /image linux74/);
    assert.ok(has('linux74') && has('linux74-headers') && !has('linux618') && !has('linux618-headers'), r.q());
    assert.ok(!existsSync(join(modules, rel.linux618)));
    assert.match(readFileSync(grubCfg, 'utf8'), /7\.4\.0-1-ESSAI/);
    assert.doesNotMatch(readFileSync(grubCfg, 'utf8'), /6\.18/);
    // image impossible : ajout défait, rien d'autre n'est touché, l'ancien noyau n'est pas retiré
    x = await run('kernels', ['linux612,linux612-headers', 'linux74,linux74-headers']);
    assert.equal(x.code, 73, x.text);
    assert.ok(!has('linux612') && !has('linux612-headers') && has('linux74') && has('linux-marche'), r.q());
    assert.doesNotMatch(readFileSync(grubCfg, 'utf8'), /6\.12/);
    // jamais le noyau en marche ni ses modules, ni un paquet qui n'est pas d'un noyau ; ordres mal formés refusés
    assert.equal((await run('install', ['-', '0', '0', 'autre'])).code, 0);
    for (const args of [['-', 'linux-marche'], ['-', 'linux-marche-headers'], ['-', 'linux74,linux-marche'], ['-', 'autre'], ['-', '-'], ['--root=/', '-'], ['linux612'], ['-', '../x']]) assert.equal((await run('kernels', args)).code, 64, args.join(' '));
    assert.ok(has('linux-marche') && has('linux-marche-headers') && has('linux74') && has('autre'));
    // menu écrit à la main : jamais remplacé
    writeFileSync(grubCfg, 'menu personnel\n');
    x = await run('kernels', ['-', 'linux74,linux74-headers']);
    assert.equal(x.code, 0, x.text);
    assert.deepEqual(x.phases, ['remove']);
    assert.equal(readFileSync(grubCfg, 'utf8'), 'menu personnel\n');
    o.session.end();
  };

  const t0 = Date.now();
  const all = { 'mise à jour': upgrade, 'annulation et verrous': cancelled, 'app fermée': orphaned, noyaux: kernels };
  const names = process.argv[2] ? [process.argv[2]] : Object.keys(all);
  const results = await Promise.allSettled(names.map((n) => all[n]()));
  for (const [i, x] of results.entries()) console.log(names[i], x.status === 'fulfilled' ? 'OK' : `ÉCHEC\n${x.reason?.stack ?? x.reason}`);
  assert.ok(results.every((x) => x.status === 'fulfilled'));
  console.log(`PACKAGES SESSION OK (${Math.round((Date.now() - t0) / 1000)} s, ${tmpdir()} non utilisé)`);
} finally {
  cleanup();
}
