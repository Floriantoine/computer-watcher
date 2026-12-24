import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { REAL_BINS, SESSION_SCRIPT, lineSplitter, openSession, sessionScript } from './packagesSession';

const sh = (script: string) => () => spawn('/usr/bin/bash', ['-c', script], { stdio: 'pipe' }) as ChildProcessWithoutNullStreams;

describe('ouverture de la session', () => {
  it.each<[string, string, boolean, RegExp]>([
    ['mot de passe annulé', 'exit 126', true, /annulée/],
    ['refus', 'exit 127', true, /refusée/],
    ['pkexec absent', 'echo "not found" >&2; exit 127', false, /introuvable/],
    ['erreur du script', 'exit 66', false, /66/],
  ])('%s', async (_n, script, cancelled, re) => expect(await openSession(sh(script))).toEqual({ ok: false, cancelled, message: expect.stringMatching(re) }));
  it('abandon pendant la demande de mot de passe', async () => {
    const a = new AbortController();
    const o = openSession(sh('exec sleep 20'), a.signal);
    a.abort();
    expect(await o).toMatchObject({ ok: false, cancelled: true });
  });
  it('protocole : lignes, phases, octets, code de fin ; session perdue → null ; arguments à caractères de contrôle refusés', async () => {
    const o = await openSession(sh(String.raw`read -r t; printf '\036ready\n'; read -r l; [[ "$l" == "$t install"* ]] || exit 9; printf 'a\rb\n\036phase install\n\036bytes 42\n\036end 71\n'; read -r l; exit 0`));
    if (!o.ok) throw new Error(o.message);
    const seen: unknown[] = [];
    expect(await o.session.run('install', ['x'], { line: (l) => seen.push(l), phase: (p) => seen.push(p), bytes: (n) => seen.push(n) })).toBe(71);
    expect(seen).toEqual(['a', 'b', 'install', 42]);
    expect(await o.session.run('install', ['x\nend'])).toBe(64);
    expect(await o.session.run('install', ['x'])).toBeNull();
    expect(o.session.alive()).toBe(false);
  });
});

describe('script root', () => {
  it('syntaxe valide, aucun texte reçu exécuté, codes 126 et 127 jamais rendus', () => {
    execFileSync('/usr/bin/bash', ['-n', '-c', SESSION_SCRIPT]);
    expect(SESSION_SCRIPT).not.toMatch(/\beval\b|\bsource\b|exit 12[67]|bash -c/);
  });
  it('refuse un chemin d’outil non conforme', () => expect(() => sessionScript({ ...REAL_BINS, pacman: '/usr/bin/pacman; id' })).toThrow('non conforme'));
  it.each(['', 'pas-un-jeton'])('jeton « %s » refusé', async (t) => {
    const c = spawn('/usr/bin/bash', ['-c', SESSION_SCRIPT, 'x'], { env: { PKEXEC_UID: '1000' }, stdio: ['pipe', 'ignore', 'ignore'] });
    c.stdin.end(`${t}\n`);
    expect(await new Promise((r) => c.on('exit', r))).toBe(64);
  });
});

it('lineSplitter : retours chariot, lignes coupées, reste', () => {
  const out: string[] = [];
  const s = lineSplitter((l) => out.push(l));
  s.push('un\r');
  s.push('\ndeux 10%\rdeux 20');
  s.push('%\nfin');
  s.flush();
  expect(out.filter(Boolean)).toEqual(['un', 'deux 10%', 'deux 20%', 'fin']);
});
