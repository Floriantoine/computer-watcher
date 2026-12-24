import { expect, test } from 'vitest';
import { createReloadGuard } from './crashReload';

test('3 rechargements par minute au plus, puis de nouveau après une minute ; horloge reculée : pas de blocage', () => {
  const may = createReloadGuard();
  expect([0, 1000, 2000, 3000].map(may)).toEqual([true, true, true, false]);
  expect(may(61_500)).toBe(true);
  const back = createReloadGuard({ max: 1 });
  expect([back(1e9), back(1e9 + 1), back(5000)]).toEqual([true, false, true]);
});
