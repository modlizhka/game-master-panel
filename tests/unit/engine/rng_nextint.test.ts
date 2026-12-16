import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  createRngStreams,
  step,
} from '../../../src/engine/src/core/rng';
import type { RngState, RngStreams } from '../../../src/engine/src/core/rng';
import { nextFloat, nextInt } from '../../../src/engine/src/core/rng-draws';
import type { DrawResult } from '../../../src/engine/src/core/rng-draws';
import { scanSource } from './support/engine-isolation-scanner';

// Story-003 (foundation-engine-core): nextInt — rejection sampling без
// modulo-bias; nextFloat (ADR-0006, ревизия 2026-11-20). Код nextInt — дословно
// из ADR; эталонные фикстуры — из QA Test Cases story (вычислены ТОЧНО по коду
// ADR). Ядро PRNG (step/derive/createRngStreams) — story-002, здесь не меняется.

const repoRoot = resolve(import.meta.dirname, '../../..');
const drawsSourcePath = join(repoRoot, 'src', 'engine', 'src', 'core', 'rng-draws.ts');
const rngSourcePath = join(repoRoot, 'src', 'engine', 'src', 'core', 'rng.ts');

/** Инкремент состояния mulberry32 (step: a = (s + 0x6D2B79F5) | 0). */
const STEP_INCREMENT = 0x6d2b79f5;
const TWO32 = 4294967296;

/**
 * Мультипликативная инверсия нечётной константы по модулю 2^32 (итерации
 * Ньютона: точность удваивается за шаг). Позволяет ТОЧНО восстановить число
 * draws по дельте состояния: state продвигается на STEP_INCREMENT за шаг.
 */
function modInverse32(a: number): bigint {
  const mod = 1n << 32n;
  let x = 1n;
  for (let i = 0; i < 6; i += 1) {
    x = (x * (2n - BigInt(a) * x)) % mod;
  }
  return ((x % mod) + mod) % mod;
}

const INCREMENT_INVERSE = modInverse32(STEP_INCREMENT);

/** Число шагов step между двумя состояниями потока (точное, O(1)). */
function drawsBetween(before: number, after: number): number {
  const delta = BigInt((after - before) >>> 0);
  return Number((delta * INCREMENT_INVERSE) % (1n << 32n));
}

/** raw = floor(value * 2^32) — побитовая сверка float без погрешности сравнения. */
function rawOf(value: number): number {
  return Math.floor(value * TWO32);
}

/** Эталонная rejection-фикстура (QA story-003): bound=3e9, limit=3e9, state=2. */
const REJECTION_FIXTURE = {
  bound: 3_000_000_000,
  stream: { seed: 2, state: 2 } as RngState,
  draw1Raw: 3153583793, // >= limit → REJECT
  draw1State: 0x6d2b79f7,
  draw2Raw: 1395857638, // < limit → ACCEPT
  value: 1395857638,
  state: 0xda56f3ec,
  naiveValue: 153583793, // наивный % bound принял бы draw1
} as const;

/** playerRolls(seed=42) — поток граней игрока для статистических фикстур. */
function playerSeed42(): RngState {
  const created = createRngStreams(42);
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error('seed 42 обязан нормализоваться');
  return created.streams.playerRolls;
}

/** Частоты граней и точное суммарное число draws для N вызовов nextInt(bound). */
function sampleFaces(
  initial: RngState,
  bound: number,
  n: number,
): { freq: number[]; totalDraws: number; finalState: number } {
  const freq = new Array<number>(bound).fill(0);
  let stream = initial;
  let totalDraws = 0;
  for (let i = 0; i < n; i += 1) {
    const before = stream.state;
    const r = nextInt(stream, bound);
    freq[r.value] += 1;
    totalDraws += drawsBetween(before, r.stream.state);
    stream = r.stream;
  }
  return { freq, totalDraws, finalState: stream.state };
}

/** χ² статистика равномерности относительно N/bound. */
function chiSquare(freq: readonly number[], n: number): number {
  const expected = n / freq.length;
  let sum = 0;
  for (const f of freq) sum += ((f - expected) * (f - expected)) / expected;
  return sum;
}

/**
 * Мутационная проверка с откатом (конвенция story-001/002): мутант записывается
 * во временный каталог os.tmpdir (НЕ в src); реальный исходник не трогается,
 * каталог удаляется в finally. Зависимость './rng' подменяется стёртой копией
 * реального rng.ts рядом с мутантом (Node ESM требует явного расширения).
 */
async function loadDrawsMutant(mutatedSource: string): Promise<Record<string, unknown>> {
  const stripTypes = nodeModule.stripTypeScriptTypes;
  expect(stripTypes, 'node:module.stripTypeScriptTypes требуется для мутационных проверок').toBeTypeOf('function');
  const dir = mkdtempSync(join(tmpdir(), 'gm-rng-draws-mutation-'));
  try {
    const rngJs = join(dir, 'rng.mjs');
    writeFileSync(rngJs, stripTypes(readFileSync(rngSourcePath, 'utf8')));
    const file = join(dir, 'rng-draws-mutant.mjs');
    writeFileSync(file, mutatedSource.replaceAll("'./rng'", `'${pathToFileURL(rngJs).href}'`));
    // Динамический импорт оправдан: путь создаётся в runtime (mkdtemp), файла
    // не существует на момент написания кода — статический импорт невозможен.
    return (await import(file)) as Record<string, unknown>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Исходник rng-draws.ts со стёртыми TS-типами (чистый JS для мутантов). */
function drawsSourceJs(): string {
  const stripTypes = nodeModule.stripTypeScriptTypes;
  expect(stripTypes).toBeTypeOf('function');
  return stripTypes(readFileSync(drawsSourcePath, 'utf8'));
}

/** Продвигает поток на n draws nextInt(bound), возвращая финальный stream. */
function advance(stream: RngState, bound: number, n: number): RngState {
  let s = stream;
  for (let i = 0; i < n; i += 1) s = nextInt(s, bound).stream;
  return s;
}

describe('nextInt/nextFloat (story-003, ADR-0006)', () => {
  describe('AC-1: nextInt — rejection sampling по коду ADR-0006; guard bound 1..2^32', () => {
    test('rejection-фикстура bound=3e9/state=2 → ровно 2 draws: draw1 REJECT (0x6D2B79F7), draw2 ACCEPT value=1395857638/state=0xDA56F3EC', () => {
      const f = REJECTION_FIXTURE;
      // state в step — знаковое int32 ((s+C)|0, контракт story-002); QA-эталоны
      // записаны как uint32 hex → сверка побитово через >>>0.
      const d1 = step(f.stream.state);
      expect(rawOf(d1.value)).toBe(f.draw1Raw);
      expect(d1.state >>> 0).toBe(f.draw1State);
      expect(f.draw1Raw).toBeGreaterThanOrEqual(f.bound); // зона rejection
      const d2 = step(d1.state);
      expect(rawOf(d2.value)).toBe(f.draw2Raw);
      expect(d2.state >>> 0).toBe(f.state);

      const r = nextInt(f.stream, f.bound);
      expect(r.value).toBe(f.value);
      expect(r.stream.state >>> 0).toBe(f.state);
      expect(drawsBetween(f.stream.state, r.stream.state)).toBe(2);
      expect(r.stream.seed).toBe(f.stream.seed);
    });

    test('edge: bound=1 → value=0, ровно 1 draw; bound=2^32 → value=x, ровно 1 draw (limit=2^32)', () => {
      const p = playerSeed42();
      const one = nextInt(p, 1);
      expect(one.value).toBe(0);
      expect(drawsBetween(p.state, one.stream.state)).toBe(1);

      const max = nextInt(p, TWO32);
      expect(max.value).toBe(rawOf(step(p.state).value));
      expect(drawsBetween(p.state, max.stream.state)).toBe(1);
      expect(max.value).toBeGreaterThanOrEqual(0);
      expect(max.value).toBeLessThan(TWO32);
    });

    test('bound=0/-1/1.5/NaN/2^32+1 → throw внутренней ошибки контракта (русское сообщение), НЕ игровой reject; вход не мутирован', () => {
      const p = playerSeed42();
      const before = { ...p };
      for (const bad of [0, -1, 1.5, NaN, TWO32 + 1, Infinity, -Infinity]) {
        expect(() => nextInt(p, bad), `bound=${String(bad)} обязан бросить ошибку контракта`).toThrow(
          /[а-яё]/i,
        );
      }
      expect(p).toEqual(before);
    });

    test('грани д6/д20 из playerRolls(seed=42): первые 5 = [1,4,2,5,2]/[13,4,8,1,8], финальный state=0xD379700A; value∈[0,bound)', () => {
      const p = playerSeed42();
      const faces6: number[] = [];
      let s6 = p;
      for (let i = 0; i < 5; i += 1) {
        const r = nextInt(s6, 6);
        expect(r.value).toBeGreaterThanOrEqual(0);
        expect(r.value).toBeLessThan(6);
        faces6.push(r.value + 1);
        s6 = r.stream;
      }
      expect(faces6).toEqual([1, 4, 2, 5, 2]);
      expect(s6.state >>> 0).toBe(0xd379700a);

      const faces20: number[] = [];
      let s20 = p;
      for (let i = 0; i < 5; i += 1) {
        const r = nextInt(s20, 20);
        expect(r.value).toBeGreaterThanOrEqual(0);
        expect(r.value).toBeLessThan(20);
        faces20.push(r.value + 1);
        s20 = r.stream;
      }
      expect(faces20).toEqual([13, 4, 8, 1, 8]);
      expect(s20.state >>> 0).toBe(0xd379700a);
    });
  });

  describe('AC-2: равномерность д6/д20 (χ²) + детерминированная rejection-чувствительность', () => {
    test('равномерность seed=42 playerRolls N=600000 → χ²(д6)≈4.73<20.515 (df5), χ²(д20)≈24.54<40.79 (df19); все частоты >0', () => {
      const p = playerSeed42();
      const N = 600_000;
      const s6 = sampleFaces(p, 6, N);
      const s20 = sampleFaces(p, 20, N);

      const chi6 = chiSquare(s6.freq, N);
      const chi20 = chiSquare(s20.freq, N);
      // Эталоны QA (вычислены по коду ADR): ≈4.73 / ≈24.54.
      expect(chi6).toBeGreaterThan(4.7);
      expect(chi6).toBeLessThan(4.8);
      expect(chi20).toBeGreaterThan(24.5);
      expect(chi20).toBeLessThan(24.6);
      // Критические χ² при p=0.001.
      expect(chi6).toBeLessThan(20.515);
      expect(chi20).toBeLessThan(40.79);
      for (const f of s6.freq) expect(f).toBeGreaterThan(0);
      for (const f of s20.freq) expect(f).toBeGreaterThan(0);
      // Первые 5 граней совпадают с фикстурой AC-1 (тот же поток/seed).
      expect(s6.freq.reduce((a, b) => a + b, 0)).toBe(N);
      expect(s20.freq.reduce((a, b) => a + b, 0)).toBe(N);
    });

    test('мутация наивный % bound (без rejection) во временной копии → фикстура принимает draw1 value=153583793/state=0x6D2B79F7 → РАСХОЖДЕНИЕ; откат восстанавливает эталон', async () => {
      const original = readFileSync(drawsSourcePath, 'utf8');
      const f = REJECTION_FIXTURE;
      const loop = 'do { const r = step(s); s = r.state; x = Math.floor(r.value * 4294967296); } while (x >= limit);';
      expect(original.includes(loop)).toBe(true);
      // Мутант: один draw + наивный % (rejection удалён).
      const mutated = drawsSourceJs().replace(
        loop,
        '{ const r = step(s); s = r.state; x = Math.floor(r.value * 4294967296); }',
      );
      const mutant = await loadDrawsMutant(mutated);
      const mutantNextInt = mutant.nextInt as (stream: RngState, bound: number) => DrawResult;
      const r = mutantNextInt(f.stream, f.bound);
      // Наивный % принимает draw1 → детерминированное расхождение с эталоном.
      expect(r.value).toBe(f.naiveValue);
      expect(r.stream.state >>> 0).toBe(f.draw1State);
      expect(r.value).not.toBe(f.value);
      expect(drawsBetween(f.stream.state, r.stream.state)).toBe(1);
      // Откат: реальный исходник не изменялся, эталон снова воспроизводится.
      expect(readFileSync(drawsSourcePath, 'utf8')).toBe(original);
      const real = nextInt(f.stream, f.bound);
      expect(real.value).toBe(f.value);
      expect(real.stream.state >>> 0).toBe(f.state);
    });

    test('мутация limit→2^32 (rejection никогда не срабатывает) во временной копии → фикстура падает (value=153583793); откат восстанавливает эталон', async () => {
      const original = readFileSync(drawsSourcePath, 'utf8');
      const f = REJECTION_FIXTURE;
      const limitLine = 'const limit = Math.floor(4294967296 / bound) * bound;';
      expect(original.includes(limitLine)).toBe(true);
      const mutated = drawsSourceJs().replace(limitLine, 'const limit = 4294967296;');
      const mutant = await loadDrawsMutant(mutated);
      const mutantNextInt = mutant.nextInt as (stream: RngState, bound: number) => DrawResult;
      const r = mutantNextInt(f.stream, f.bound);
      expect(r.value).toBe(f.naiveValue);
      expect(r.value).not.toBe(f.value);
      expect(r.stream.state >>> 0).toBe(f.draw1State);
      // Откат: исходник не тронут, rejection снова отбрасывает draw1.
      expect(readFileSync(drawsSourcePath, 'utf8')).toBe(original);
      expect(nextInt(f.stream, f.bound).value).toBe(f.value);
    });
  });

  describe('AC-3: E[draws]≤2 (O(1)); nextFloat∈[0,1); чистота обеих функций', () => {
    test('E[draws] N=100000 вызовов nextInt(6)/nextInt(20) → среднее ≤2 (эталоны ≈1.0000000009/≈1.0000000037)', () => {
      const p = playerSeed42();
      const N = 100_000;
      const s6 = sampleFaces(p, 6, N);
      const s20 = sampleFaces(p, 20, N);
      const mean6 = s6.totalDraws / N;
      const mean20 = s20.totalDraws / N;
      expect(mean6).toBeLessThanOrEqual(2);
      expect(mean20).toBeLessThanOrEqual(2);
      // Для bound=6/20 зона rejection ничтожна → среднее практически 1.
      expect(mean6).toBeLessThan(1.001);
      expect(mean20).toBeLessThan(1.001);
      expect(s6.totalDraws).toBeGreaterThanOrEqual(N);
      expect(s20.totalDraws).toBeGreaterThanOrEqual(N);
    });

    test('nextFloat(state=0) → value=0.26642920868471265/state=0x6D2B79F5; value∈[0,1); повторный вызов с тем же stream → тот же результат', () => {
      const zero: RngState = { seed: 0, state: 0 };
      const r = nextFloat(zero);
      expect(r.value).toBe(0.26642920868471265);
      expect(r.stream.state).toBe(0x6d2b79f5);
      expect(r.stream.seed).toBe(0);
      expect(r.value).toBeGreaterThanOrEqual(0);
      expect(r.value).toBeLessThan(1);
      // Повторный вызов с тем же входом идентичен (чистота/детерминизм).
      expect(nextFloat(zero)).toEqual(r);

      let s = playerSeed42();
      for (let i = 0; i < 1000; i += 1) {
        const f = nextFloat(s);
        expect(f.value).toBeGreaterThanOrEqual(0);
        expect(f.value).toBeLessThan(1);
        expect(drawsBetween(s.state, f.stream.state)).toBe(1);
        s = f.stream;
      }
    });

    test('чистота: nextInt/nextFloat не мутируют входной stream (deep equal до/после); результат — новый объект; seed сохраняется', () => {
      const p = playerSeed42();
      const before = { ...p };
      const frozen = Object.freeze({ ...p });

      const ri = nextInt(frozen, 6);
      expect(frozen).toEqual(before);
      expect(p).toEqual(before);
      expect(ri.stream).not.toBe(frozen);
      expect(ri.stream.seed).toBe(before.seed);
      expect(ri.stream.state).not.toBe(before.state);

      const rf = nextFloat(frozen);
      expect(frozen).toEqual(before);
      expect(rf.stream).not.toBe(frozen);
      expect(rf.stream.seed).toBe(before.seed);

      // Rejection-путь тоже чист: входной stream фикстуры не тронут.
      const f = REJECTION_FIXTURE;
      const fixtureBefore = { ...f.stream };
      nextInt(f.stream, f.bound);
      expect(f.stream).toEqual(fixtureBefore);
    });
  });

  describe('AC-4: потоки независимы — продвижение одного не меняет другой', () => {
    test('продвижение playerRolls на 100 draws → world побитово 0x78A1ECE2; продвижение world на 100 draws → playerRolls побитово 0xB1A00E41; seed обоих неизменен', () => {
      const created = createRngStreams(42);
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const streams: RngStreams = created.streams;
      expect(streams.world.state).toBe(0x78a1ece2);
      expect(streams.playerRolls.state).toBe(0xb1a00e41);

      const worldAfterPlayer = advance(streams.playerRolls, 6, 100);
      expect(streams.world.state).toBe(0x78a1ece2);
      expect(streams.world.seed).toBe(0x78a1ece2);
      expect(worldAfterPlayer.state).not.toBe(streams.playerRolls.state);

      const playerAfterWorld = advance(streams.world, 20, 100);
      expect(streams.playerRolls.state).toBe(0xb1a00e41);
      expect(streams.playerRolls.seed).toBe(0xb1a00e41);
      expect(playerAfterWorld.state).not.toBe(streams.world.state);

      // Результат world-draw не зависит от числа playerRolls-draws.
      const worldDirect = nextInt(streams.world, 6);
      const worldAfter100Player = nextInt(
        { ...streams.world },
        6,
      );
      expect(worldDirect).toEqual(worldAfter100Player);
      // И после фактического продвижения playerRolls объект world не изменился.
      advance(streams.playerRolls, 6, 100);
      expect(nextInt(streams.world, 6)).toEqual(worldDirect);
    });

    test('edge: 0 draws и чередование world/playerRolls → каждый поток эквивалентен своей последовательной цепочке', () => {
      const created = createRngStreams(42);
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      let world = created.streams.world;
      let player = created.streams.playerRolls;
      const worldSeq: number[] = [];
      const playerSeq: number[] = [];
      for (let i = 0; i < 50; i += 1) {
        const rw = nextInt(world, 6);
        worldSeq.push(rw.value);
        world = rw.stream;
        const rp = nextInt(player, 20);
        playerSeq.push(rp.value);
        player = rp.stream;
      }
      // Последовательные цепочки из исходных состояний дают те же значения.
      let w = created.streams.world;
      let p = created.streams.playerRolls;
      for (let i = 0; i < 50; i += 1) {
        const rw = nextInt(w, 6);
        expect(rw.value).toBe(worldSeq[i]);
        w = rw.stream;
        const rp = nextInt(p, 20);
        expect(rp.value).toBe(playerSeq[i]);
        p = rp.stream;
      }
      expect(w.state).toBe(world.state);
      expect(p.state).toBe(player.state);
      // 0 draws: состояние не меняется.
      expect(advance(created.streams.world, 6, 0)).toEqual(created.streams.world);
    });
  });

  describe('изоляция: rng-draws.ts не содержит запрещённых паттернов (ADR-0001, story-001)', () => {
    test('скан исходника rng-draws.ts → 0 нарушений; импорт только относительный ./rng', () => {
      const src = readFileSync(drawsSourcePath, 'utf8');
      expect(scanSource(src, 'core/rng-draws.ts')).toEqual([]);
      expect(src.includes("from './rng'")).toBe(true);
      expect(src.includes('Math.imul')).toBe(false); // ядро PRNG — в rng.ts
    });
  });
});