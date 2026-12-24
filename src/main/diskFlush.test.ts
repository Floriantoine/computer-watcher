import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { flushFs } from './diskFlush';

test('flushFs : dossier réel, absent ou délai nul, ne lève jamais', async () => {
  await expect(flushFs(tmpdir())).resolves.toBeUndefined();
  await expect(flushFs('/absent/du/disque')).resolves.toBeUndefined();
  await expect(flushFs(tmpdir(), 0)).resolves.toBeUndefined();
});
