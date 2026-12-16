import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  createRngStreams,
  derive,
  normalizeSeed,
  SPLIT_PLAYER,
  SPLIT_WORLD,
  step,
} from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import * as rngModule from '../../../src/engine/src/core/rng';
import { scanSource } from './support/engine-isolation-scanner';

// Story-002 (foundation-engine-core): PRNG-контракт mulberry32/derive/SPLIT/
// нормализация сида. Код step/derive — дословно из ADR-0006 (ревизия 2026-11-20);
// эталонные векторы — из QA Test Cases story (вычислены ТОЧНО по коду ADR).
// nextInt/nextFloat — story-003, здесь не тестируются.

const repoRoot = resolve(import.meta.dirname, '../../..');
const rngSourcePath = join(repoRoot, 'src', 'engine', 'src', 'core', 'rng.ts');

/** Эталонные векторы step (QA story-002, AC-1): state/value/raw побитово. */
const STEP_VECTORS: ReadonlyArray<{ s: number; state: number; raw: number }> = [
  { s: 0x00000000, state: 0x6d2b79f5, raw: 1144304738 },
  { s: 0x00000001, state: 0x6d2b79f6, raw: 2693262067 },
  { s: 0x0000002a, state: 0x6d2b7a1f, raw: 2581720956 },
  { s: 0xffffffff, state: 0x6d2b79f4, raw: 3850105811 },
];

/** Эталонные векторы derive (QA story-002, AC-2): world/player для мастер-сида. */
const DERIVE_VECTORS: ReadonlyArray<{ seed: number; world: number; player: number }> = [
  { seed: 0, world: 0x64625032, player: 0x4d43e3cf },
  { seed: 1, world: 0xeb721c8a, player: 0x1a707eeb },
  { seed: 42, world: 0x78a1ece2, player: 0xb1a00e41 },
  { seed: 43, world: 0xb3027897, player: 0xd876145e },
  { seed: 0xffffffff, world: 0xd267144c, player: 0x98770523 },
];

/** raw = floor(value * 2^32) — побитовая сверка float без погрешности сравнения. */
function rawOf(value: number): number {
  return Math.floor(value * 4294967296);
}

/** Hamming distance двух uint32 (число различающихся бит). */
function hamming(a: number, b: number): number {
  let x = (a ^ b) >>> 0;
  let count = 0;
  while (x !== 0) {
    count += x & 1;
    x >>>= 1;
  }
  return count;
}

/** Продвигает поток на n шагов, возвращая raw-значения и финальное состояние. */
function drawSequence(initial: RngState, n: number): { raws: number[]; state: number } {
  const raws: number[] = [];
  let s = initial.state;
  for (let i = 0; i < n; i += 1) {
    const r = step(s);
    raws.push(rawOf(r.value));
    s = r.state;
  }
  return { raws, state: s };
}

/**
 * Мутационная проверка с откатом (конвенция story-001): мутант записывается
 * во временный файл в os.tmpdir (НЕ в src); реальный исходник не трогается,
 * временный каталог удаляется в finally.
 */
async function loadMutant(mutatedSource: string): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-rng-mutation-'));
  try {
    const file = join(dir, 'rng-mutant.mjs');
    writeFileSync(file, mutatedSource);
    // Динамический импорт оправдан: путь создаётся в runtime (mkdtemp), файла
    // не существует на момент написания кода — статический импорт невозможен;
    // тест намеренно упражняет границу загрузки мутированного модуля.
    return (await import(file)) as Record<string, unknown>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Исходник rng.ts со стёртыми TS-типами (чистый JS для мутационных прогонов).
 * Стирание — канонический node:module.stripTypeScriptTypes (как в сканере
 * story-001), не самописные regex: fail-closed на старых Node.
 */
function rngSourceJs(): string {
  const stripTypes = nodeModule.stripTypeScriptTypes;
  expect(stripTypes, 'node:module.stripTypeScriptTypes требуется для мутационных проверок').toBeTypeOf('function');
  return stripTypes(readFileSync(rngSourcePath, 'utf8'));
}

describe('PRNG-контракт (story-002, ADR-0006)', () => {
  describe('AC-1: step = mulberry32 по коду ADR-0006, побитовые эталонные векторы', () => {
    test('step(0/1/42/0xFFFFFFFF) → state и raw совпадают с эталонами побитово', () => {
      for (const v of STEP_VECTORS) {
        const r = step(v.s);
        expect(r.state, `state для s=0x${v.s.toString(16)}`).toBe(v.state);
        expect(rawOf(r.value), `raw для s=0x${v.s.toString(16)}`).toBe(v.raw);
        expect(r.value).toBeGreaterThanOrEqual(0);
        expect(r.value).toBeLessThan(1);
        expect(Number.isInteger(r.state)).toBe(true);
        expect(r.state).toBeGreaterThanOrEqual(-2147483648);
        expect(r.state).toBeLessThanOrEqual(2147483647);
      }
    });

    test('edge: переполнение (s+0x6D2B79F5)|0 при s=0xFFFFFFFF → state=0x6D2B79F4; отрицательное s эквивалентно >>>0', () => {
      expect(step(0xffffffff).state).toBe(0x6d2b79f4);
      // step(-1) === step(0xFFFFFFFF): (s + const) | 0 даёт одинаковый a.
      expect(step(-1)).toEqual(step(0xffffffff));
    });

    test('цепочка step(step(s).state) детерминирована и не мутирует вход', () => {
      const s0 = 42;
      const chainA: number[] = [];
      const chainB: number[] = [];
      let a = s0;
      let b = s0;
      for (let i = 0; i < 100; i += 1) {
        const ra = step(a);
        const rb = step(b);
        chainA.push(rawOf(ra.value));
        chainB.push(rawOf(rb.value));
        a = ra.state;
        b = rb.state;
      }
      expect(chainA).toEqual(chainB);
      expect(s0).toBe(42);
      // Повторный вызов с тем же входом даёт тот же результат (чистота).
      expect(step(42)).toEqual(step(42));
    });

    test('мутация Math.imul → * во временной копии → эталонный вектор падает; после отката исходник чист', async () => {
      const original = readFileSync(rngSourcePath, 'utf8');
      expect(original.includes('Math.imul')).toBe(true);
      const mutated = rngSourceJs().replaceAll('Math.imul', 'mulMutant');
      // Наивное умножение вместо imul: теряет 32-битную точность.
      const mutant = await loadMutant(
        `function mulMutant(a, b) { return (a * b) | 0; }\n${mutated}`,
      );
      const mutantStep = mutant.step as (s: number) => { value: number; state: number };
      const r = mutantStep(0);
      // Мутант обязан НЕ воспроизвести эталон (чувствительность проверки).
      expect(rawOf(r.value)).not.toBe(STEP_VECTORS[0].raw);
      // Откат: реальный исходник не изменялся, эталон снова воспроизводится.
      expect(readFileSync(rngSourcePath, 'utf8')).toBe(original);
      expect(rawOf(step(0).value)).toBe(STEP_VECTORS[0].raw);
    });
  });

  describe('AC-2: derive = splitmix32-финализатор; SPLIT-константы; seed потока неизменен', () => {
    test('SPLIT_WORLD=0x9E3779B9, SPLIT_PLAYER=0x85EBCA6B', () => {
      expect(SPLIT_WORLD).toBe(0x9e3779b9);
      expect(SPLIT_PLAYER).toBe(0x85ebca6b);
    });

    test('derive(seed,split) для эталонов 0/1/42/43/0xFFFFFFFF → побитовое совпадение', () => {
      for (const v of DERIVE_VECTORS) {
        expect(derive(v.seed, SPLIT_WORLD), `world для seed=${v.seed}`).toBe(v.world);
        expect(derive(v.seed, SPLIT_PLAYER), `player для seed=${v.seed}`).toBe(v.player);
      }
    });

    test('createRngStreams(42) → world.state=derive(42,WORLD), playerRolls.state=derive(42,PLAYER); seed=derive-результат', () => {
      const created = createRngStreams(42);
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.streams.world.state).toBe(0x78a1ece2);
      expect(created.streams.playerRolls.state).toBe(0xb1a00e41);
      expect(created.streams.world.seed).toBe(derive(42, SPLIT_WORLD));
      expect(created.streams.playerRolls.seed).toBe(derive(42, SPLIT_PLAYER));
      expect(created.streams.world.seed).toBe(created.streams.world.state);
      expect(created.streams.playerRolls.seed).toBe(created.streams.playerRolls.state);
    });

    test('seed потока НЕ меняется при продвижении (state меняется, seed — нет)', () => {
      const created = createRngStreams(42);
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const worldSeed = created.streams.world.seed;
      const playerSeed = created.streams.playerRolls.seed;
      let world = created.streams.world;
      let player = created.streams.playerRolls;
      for (let i = 0; i < 50; i += 1) {
        const rw = step(world.state);
        const rp = step(player.state);
        world = { ...world, state: rw.state };
        player = { ...player, state: rp.state };
        expect(world.seed).toBe(worldSeed);
        expect(player.seed).toBe(playerSeed);
      }
      expect(world.state).not.toBe(worldSeed);
      expect(player.state).not.toBe(playerSeed);
    });

    test('edge: seed=0 и seed=0xFFFFFFFF → векторы; мутация SPLIT-константы роняет вектор', async () => {
      const w0 = createRngStreams(0);
      const wMax = createRngStreams(0xffffffff);
      expect(w0.ok && w0.streams.world.state).toBe(0x64625032);
      expect(w0.ok && w0.streams.playerRolls.state).toBe(0x4d43e3cf);
      expect(wMax.ok && wMax.streams.world.state).toBe(0xd267144c);
      expect(wMax.ok && wMax.streams.playerRolls.state).toBe(0x98770523);

      // Мутация SPLIT_WORLD во временной копии → derive-вектор не воспроизводится.
      const original = readFileSync(rngSourcePath, 'utf8');
      const mutated = rngSourceJs().replace('0x9e3779b9', '0x9e3779b8');
      const mutant = await loadMutant(mutated);
      const mutantDerive = mutant.derive as (seed: number, split: number) => number;
      const mutantSplit = mutant.SPLIT_WORLD as number;
      expect(mutantDerive(42, mutantSplit)).not.toBe(0x78a1ece2);
      // Откат: исходник не тронут, эталон воспроизводится.
      expect(readFileSync(rngSourcePath, 'utf8')).toBe(original);
      expect(derive(42, SPLIT_WORLD)).toBe(0x78a1ece2);
    });
  });

  describe('AC-3: нормализация >>>0; нечисловой/нецелый сид → русская причина', () => {
    test('целые 42/0/0xFFFFFFFF/-1/2^32 → uint32 через >>>0', () => {
      expect(normalizeSeed(42)).toEqual({ ok: true, seed: 42 });
      expect(normalizeSeed(0)).toEqual({ ok: true, seed: 0 });
      expect(normalizeSeed(0xffffffff)).toEqual({ ok: true, seed: 0xffffffff });
      expect(normalizeSeed(-1)).toEqual({ ok: true, seed: 0xffffffff });
      expect(normalizeSeed(4294967296)).toEqual({ ok: true, seed: 0 });
    });

    test('нечисловые/нецелые "42"/1.5/NaN/Infinity/null → отказ с непустой русской причиной', () => {
      const invalid: unknown[] = ['42', 1.5, NaN, Infinity, null, undefined, {}, true, -Infinity];
      for (const bad of invalid) {
        const result = normalizeSeed(bad);
        expect(result.ok, `сид ${String(bad)} должен быть отклонён`).toBe(false);
        if (result.ok) continue;
        expect(result.reason.length).toBeGreaterThan(0);
        expect(result.reason).toMatch(/[а-яё]/i);
      }
    });

    test('отказ не создаёт состояние RNG: createRngStreams на невалидном сиде → только причина', () => {
      for (const bad of ['42', 1.5, NaN, Infinity, null] as unknown[]) {
        const created = createRngStreams(bad);
        expect(created.ok).toBe(false);
        if (created.ok) continue;
        expect(created.reason).toMatch(/[а-яё]/i);
        expect('streams' in created).toBe(false);
      }
    });

    test('createRngStreams нормализует -1 и 2^32 так же, как normalizeSeed', () => {
      const neg = createRngStreams(-1);
      const max = createRngStreams(0xffffffff);
      expect(neg.ok && max.ok).toBe(true);
      if (!neg.ok || !max.ok) return;
      expect(neg.streams).toEqual(max.streams);
      const wrap = createRngStreams(4294967296);
      const zero = createRngStreams(0);
      expect(wrap.ok && zero.ok).toBe(true);
      if (!wrap.ok || !zero.ok) return;
      expect(wrap.streams).toEqual(zero.streams);
    });
  });

  describe('AC-4: два запуска одного сида идентичны; derive декоррелирует соседние сиды', () => {
    test('два запуска сида 42: по 1000 draws обоих потоков → побитово идентичны', () => {
      const runA = createRngStreams(42);
      const runB = createRngStreams(42);
      expect(runA.ok && runB.ok).toBe(true);
      if (!runA.ok || !runB.ok) return;
      const worldA = drawSequence(runA.streams.world, 1000);
      const worldB = drawSequence(runB.streams.world, 1000);
      const playerA = drawSequence(runA.streams.playerRolls, 1000);
      const playerB = drawSequence(runB.streams.playerRolls, 1000);
      expect(worldA.raws).toEqual(worldB.raws);
      expect(playerA.raws).toEqual(playerB.raws);
      expect(worldA.state).toBe(worldB.state);
      expect(playerA.state).toBe(playerB.state);
      // Потоки независимы: последовательности world и playerRolls различаются.
      expect(worldA.raws).not.toEqual(playerA.raws);
    });

    test('Hamming(derive(42), derive(43)) ≥ 8 для обоих SPLIT; эталон финализатора = 17 бит', () => {
      const hw = hamming(derive(42, SPLIT_WORLD), derive(43, SPLIT_WORLD));
      const hp = hamming(derive(42, SPLIT_PLAYER), derive(43, SPLIT_PLAYER));
      expect(hw).toBeGreaterThanOrEqual(8);
      expect(hp).toBeGreaterThanOrEqual(8);
      expect(hw).toBe(17);
      expect(hp).toBe(17);
    });

    test('edge: соседние сиды 0/1 и 0xFFFFFFFE/0xFFFFFFFF декоррелированы для обоих SPLIT', () => {
      for (const [a, b] of [
        [0, 1],
        [0xfffffffe, 0xffffffff],
      ] as ReadonlyArray<readonly [number, number]>) {
        expect(hamming(derive(a, SPLIT_WORLD), derive(b, SPLIT_WORLD))).toBeGreaterThanOrEqual(8);
        expect(hamming(derive(a, SPLIT_PLAYER), derive(b, SPLIT_PLAYER))).toBeGreaterThanOrEqual(8);
      }
    });

    test('мутация: наивный XOR вместо финализатора → Hamming=1 (<8) → проверка декорреляции падает; откат восстанавливает 17', async () => {
      const original = readFileSync(rngSourcePath, 'utf8');
      // Мутант: derive = наивный XOR (без финализатора) — во временном файле.
      const mutant = await loadMutant(
        'export function derive(seed, split) { return ((seed >>> 0) ^ (split >>> 0)) >>> 0; }\n' +
          `export const SPLIT_WORLD = 0x9e3779b9;\nexport const SPLIT_PLAYER = 0x85ebca6b;\n`,
      );
      const mutantDerive = mutant.derive as (seed: number, split: number) => number;
      const hw = hamming(mutantDerive(42, SPLIT_WORLD), mutantDerive(43, SPLIT_WORLD));
      const hp = hamming(mutantDerive(42, SPLIT_PLAYER), mutantDerive(43, SPLIT_PLAYER));
      // Наивный XOR даёт 1 бит → мутация обязана провалить порог ≥8.
      expect(hw).toBe(1);
      expect(hp).toBe(1);
      expect(hw).toBeLessThan(8);
      expect(hp).toBeLessThan(8);
      // Откат: реальный исходник не тронут, финализатор снова даёт 17 бит.
      expect(readFileSync(rngSourcePath, 'utf8')).toBe(original);
      expect(hamming(derive(42, SPLIT_WORLD), derive(43, SPLIT_WORLD))).toBe(17);
      expect(hamming(derive(42, SPLIT_PLAYER), derive(43, SPLIT_PLAYER))).toBe(17);
    });
  });

  describe('изоляция: rng.ts не содержит запрещённых паттернов (ADR-0001, story-001)', () => {
    test('скан исходника rng.ts → 0 нарушений; Math.imul/>>> допустимы', () => {
      const src = readFileSync(rngSourcePath, 'utf8');
      expect(scanSource(src, 'core/rng.ts')).toEqual([]);
      expect(src.includes('Math.imul')).toBe(true);
      expect(src.includes('>>>')).toBe(true);
      // nextInt/nextFloat — story-003: не экспортируются этим модулем
      // (упоминание в doc-комментарии допустимо, реализация — нет).
      expect(Object.keys(rngModule)).not.toContain('nextInt');
      expect(Object.keys(rngModule)).not.toContain('nextFloat');
    });
  });
});
