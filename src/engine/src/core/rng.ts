/**
 * Seeded PRNG-контракт движка (ADR-0006, ревизия 2026-11-20; story-002).
 *
 * Чистый TypeScript без runtime-зависимостей (ADR-0001): вся случайность —
 * через два раздельных seeded-потока `world` и `playerRolls` внутри RunState.rng.
 * Алгоритм закреплён ADR-0006 дословно: mulberry32 (`Math.imul`/`>>>`),
 * derive = splitmix32-финализатор от `(seed ^ split) >>> 0`. Смена алгоритма —
 * только новой ревизией ADR с перегенерацией golden-эталона.
 *
 * `nextInt`/`nextFloat` поверх step — story-003 (здесь НЕ реализуются).
 */

/**
 * Состояние одного потока mulberry32 (ADR-0006).
 * `seed` — производный сид потока (derive-результат, для сверки/аудита),
 * неизменен при продвижении; `state` — текущее 32-битное состояние.
 * Оба значения сериализуемы в JSON number (uint32 точны при ≤ 2^53).
 */
export interface RngState {
  readonly seed: number;
  readonly state: number;
}

/** Два раздельных seeded-потока внутри RunState.rng (ADR-0006). */
export interface RngStreams {
  /** Мировой поток: генерация маршрута/врагов/наград, мировые события. */
  readonly world: RngState;
  /** Поток бросков игрока: виртуальные ROLL/REROLL. */
  readonly playerRolls: RngState;
}

/** Результат нормализации мастер-сида (контракт INIT_RUN.seed). */
export type SeedNormalization =
  | { readonly ok: true; readonly seed: number }
  | { readonly ok: false; readonly reason: string };

/** Шаг mulberry32: float [0,1) и новое состояние; чистая функция (ADR-0006). */
export interface StepResult {
  readonly value: number;
  readonly state: number;
}

/** SPLIT-константы вывода потоков из мастер-сида (ADR-0006). */
export const SPLIT_WORLD = 0x9e3779b9; // золотое сечение 2^32
export const SPLIT_PLAYER = 0x85ebca6b; // финализатор-константа murmur3

/**
 * Шаг потока mulberry32 — код ADR-0006 дословно.
 * Возвращает float [0,1) и новое 32-битное состояние; вход не мутируется.
 */
export function step(s: number): StepResult {
  let a = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state: a };
}

/**
 * Вывод сида потока из мастер-сида — splitmix32-финализатор от
 * `(seed ^ split) >>> 0` (код ADR-0006 дословно). НЕ наивный XOR:
 * финализатор декоррелирует соседние сиды.
 */
export function derive(seed: number, split: number): number {
  let z = ((seed >>> 0) ^ (split >>> 0)) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
  return (z ^ (z >>> 15)) >>> 0;
}

/**
 * Нормализация мастер-сида (контракт INIT_RUN.seed; сам обработчик INIT_RUN —
 * эпик foundation-replay). Engine принимает готовый сид числом: целые
 * нормализуются `>>> 0` (uint32); нечисловой/нецелый сид отклоняется с русской
 * причиной, состояние RNG не создаётся. Случайный сид порождает app (crypto).
 */
export function normalizeSeed(seed: unknown): SeedNormalization {
  if (typeof seed !== 'number' || !Number.isInteger(seed)) {
    return { ok: false, reason: 'Недопустимый сид: ожидается целое число' };
  }
  return { ok: true, seed: seed >>> 0 };
}

/**
 * Создаёт оба потока из мастер-сида: world.state = derive(seed, SPLIT_WORLD),
 * playerRolls.state = derive(seed, SPLIT_PLAYER); seed каждого потока равен
 * соответствующему derive-результату и не меняется при продвижении.
 * Нечисловой/нецелый сид → отказ с русской причиной, состояние не создаётся.
 */
export function createRngStreams(seed: unknown):
  | { readonly ok: true; readonly streams: RngStreams }
  | { readonly ok: false; readonly reason: string } {
  const normalized = normalizeSeed(seed);
  if (!normalized.ok) return normalized;
  const worldSeed = derive(normalized.seed, SPLIT_WORLD);
  const playerSeed = derive(normalized.seed, SPLIT_PLAYER);
  return {
    ok: true,
    streams: {
      world: { seed: worldSeed, state: worldSeed },
      playerRolls: { seed: playerSeed, state: playerSeed },
    },
  };
}
