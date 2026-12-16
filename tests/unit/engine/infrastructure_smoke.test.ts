import { describe, expect, test } from 'vitest';

// Инфраструктурный smoke-тест: проверяет, что Vitest 5 + TS работают и детерминированный
// PRNG воспроизводим. НЕ игровая механика — канон реализуется через /dev-story (ADR-0006).
// mulberry32 — кандидат PRNG для engine/core/rng (Math.imul/>>>, без Math.random).
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('test infrastructure smoke', () => {
  test('vitest runs TypeScript in node environment', () => {
    expect(1 + 1).toBe(2);
  });

  test('deterministic PRNG reproduces sequence for same seed', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const seqA = Array.from({ length: 10 }, () => a());
    const seqB = Array.from({ length: 10 }, () => b());
    expect(seqA).toEqual(seqB);
  });

  test('different seeds produce different sequences', () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    expect(a()).not.toBe(b());
  });
});