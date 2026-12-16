/**
 * Draws поверх seeded PRNG-потоков (ADR-0006, ревизия 2026-11-20; story-003).
 *
 * `nextInt` — rejection sampling без modulo-bias (код ADR-0006 дословно);
 * `nextFloat` — один шаг mulberry32. Обе функции чистые: не мутируют входной
 * stream и возвращают новый RngState с обновлённым state (seed потока сохраняется).
 * Ядро PRNG (step/derive/createRngStreams) — модуль story-002 `./rng`.
 * Грани д6/д20 = `nextInt(...).value + 1` (потребитель — reducer, Story 008).
 */

import { step } from './rng';
import type { RngState } from './rng';

/**
 * Результат draw: значение и новое состояние потока (вход не мутируется).
 * `stream.seed` сохраняется — производный сид потока для сверки/аудита (ADR-0006).
 */
export interface DrawResult {
  readonly value: number;
  readonly stream: RngState;
}

/**
 * Целое в [0, bound) — rejection sampling без modulo-bias, код ADR-0006
 * дословно: limit = floor(2^32/bound)*bound; draws с x ≥ limit отбрасываются.
 * Ожидаемое число draws ≤ 2, O(1).
 *
 * Контракт: bound — целое, 1 ≤ bound ≤ 2^32. Нарушение (0, отрицательное,
 * дробное, NaN, > 2^32) → внутренняя ошибка контракта (throw), не игровой
 * reject: при bound > 2^32 limit=0 и цикл стал бы бесконечным — guard отсекает.
 * При bound=2^32 limit=2^32, всегда ровно 1 draw, value=x.
 */
export function nextInt(stream: RngState, bound: number): DrawResult {
  if (!Number.isInteger(bound) || bound < 1 || bound > 4294967296) {
    throw new Error(
      `Недопустимый bound nextInt: ожидается целое 1..2^32, получено ${String(bound)}`,
    );
  }
  // bound: целое >= 1; rejection sampling без modulo-bias
  const limit = Math.floor(4294967296 / bound) * bound; // кратно bound
  let s = stream.state, x: number;
  do { const r = step(s); s = r.state; x = Math.floor(r.value * 4294967296); } while (x >= limit);
  return { value: x % bound, stream: { ...stream, state: s } };
}

/**
 * Float [0,1) — один шаг mulberry32 с возвратом нового состояния;
 * чистая функция (ADR-0006). Ровно 1 draw на вызов.
 */
export function nextFloat(stream: RngState): DrawResult {
  const r = step(stream.state);
  return { value: r.value, stream: { ...stream, state: r.state } };
}