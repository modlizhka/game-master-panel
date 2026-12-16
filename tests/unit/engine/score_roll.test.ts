import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { isScoringFace } from '../../../src/engine/src/core/state';
import type { Face } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import type { ScoreRollResult } from '../../../src/engine/src/scoring/score-roll';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-001 (dice-scoring): scoreRoll — алгоритм максимальной суммы и эталоны §1.
// Канон design/RULES.md §1 (НЕ редактируется); GDD design/gdd/dice-scoring.md;
// ADR-0002 (чистая детерминированная функция), ADR-0007 (база без множителей),
// ADR-0008 (числа data-driven из Registry). Тест-кейсы — QA story-001 (AC-1..5).
// Все проверки детерминированы (фикстуры граней, без Math.random/таймеров/DOM);
// мутации — во временных копиях в os.tmpdir с откатом (rmSync), как в
// policy_scaffold/reducer_contract. Начисление банка/сгорание/обязательства —
// turn-machine, здесь только чистая оценка.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const scoreRollPath = join(engineSrc, 'scoring', 'score-roll.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/scoring/score-roll.ts';

const DICE_COUNT = registry.constants.dice_count;
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

/** Позиционный идентификатор кости (контракт score-roll: вход — грани по индексу). */
function dieId(index: number): string {
  return `die-${index}`;
}

/** Индекс кости из позиционного идентификатора die-N. */
function dieIndex(id: string): number {
  return Number(id.slice('die-'.length));
}

// ─── Инварианты целостности (AC-3): каждая кость ровно в одном экземпляре/остатке ───

/**
 * Проверяет целостность разбивки: каждая кость ровно в одном экземпляре или
 * остатке; Σ очков экземпляров = total; экземпляры удовлетворяют условиям своего
 * типа §1 и адресуют очки реестром; незачётные только в остатке; JSON round-trip
 * идентичен. Используется и для мутационной чувствительности (обязана падать).
 */
function assertIntegrity(faces: readonly Face[], r: ScoreRollResult): void {
  const ids: string[] = [];
  let sum = 0;
  for (const e of r.breakdown) {
    sum += e.score;
    if (e.kind === 'combo') {
      ids.push(...e.dice);
      const entryFaces = e.dice.map((id) => faces[dieIndex(id)]);
      if (e.combo === 'small_straight' || e.combo === 'big_straight') {
        expect(entryFaces.length).toBe(DICE_COUNT);
        const sorted = [...entryFaces].sort((a, b) => a - b);
        const expected = e.combo === 'small_straight' ? [1, 2, 3, 4, 5] : [2, 3, 4, 5, 6];
        expect(sorted).toEqual(expected);
        expect(e.score).toBe(registry.tables.combo_scores[e.combo]);
      } else {
        if (e.combo !== 'royal' && e.combo !== 'quad' && e.combo !== 'set') {
          throw new Error(`Недопустимый тип групповой комбинации: ${e.combo}`);
        }
        const size = e.combo === 'royal' ? 5 : e.combo === 'quad' ? 4 : 3;
        expect(entryFaces.length).toBe(size);
        expect(new Set(entryFaces).size).toBe(1);
        expect(e.score).toBe(registry.tables.combo_scores[e.combo][entryFaces[0]]);
      }
    } else {
      ids.push(e.die);
      expect(faces[dieIndex(e.die)]).toBe(e.face);
      expect(isScoringFace(e.face)).toBe(true);
      expect(e.score).toBe(registry.tables.single_face_scores[e.face]);
    }
  }
  for (const l of r.leftover) {
    ids.push(l.die);
    expect(faces[dieIndex(l.die)]).toBe(l.face);
    expect(isScoringFace(l.face)).toBe(false);
  }
  // Каждая кость ровно один раз; набор идентификаторов = все кости броска.
  expect(ids.length).toBe(faces.length);
  expect(new Set(ids).size).toBe(faces.length);
  expect([...ids].sort()).toEqual(faces.map((_, i) => dieId(i)).sort());
  // Сумма очков экземпляров = возвращённая сумма.
  expect(sum).toBe(r.total);
  // Сериализуемость: JSON round-trip идентичен.
  expect(JSON.parse(JSON.stringify(r))).toEqual(r);
}

// ─── Оракул максимальности (AC-4): перебор всех допустимых разбивок ───

/** Сочетания k элементов из массива (перебор малых наборов, ≤5 костей). */
function combinations<T>(items: readonly T[], k: number): T[][] {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const out: T[][] = [];
  for (let i = 0; i <= items.length - k; i++) {
    for (const rest of combinations(items.slice(i + 1), k - 1)) {
      out.push([items[i], ...rest]);
    }
  }
  return out;
}

/**
 * Все достижимые суммы допустимых канонических разбивок набора граней (перебор):
 * одиночные зачётные / незачётный остаток; группы одинаковых граней размера 3/4/5
 * (Сет/Каре/Роял); стрит только при участии всех DICE_COUNT костей. Каждая
 * зачётная грань покрыта ровно одним экземпляром, незачётные в экземпляры не
 * входят — предикат легальности §1 (GDD dice-scoring).
 */
function admissibleTotals(faces: readonly Face[]): number[] {
  const groupBySize: Record<number, 'set' | 'quad' | 'royal'> = { 3: 'set', 4: 'quad', 5: 'royal' };
  function rec(remaining: readonly number[]): number[] {
    if (remaining.length === 0) return [0];
    const results: number[] = [];
    const i = remaining[0];
    const rest = remaining.slice(1);
    const face = faces[i];
    // Одиночная зачётная грань или незачётный остаток (очков не даёт).
    const singleScore = isScoringFace(face) ? registry.tables.single_face_scores[face] : 0;
    for (const t of rec(rest)) results.push(t + singleScore);
    // Группа одинаковых граней, содержащая кость i (размер 3..5).
    const same = rest.filter((j) => faces[j] === face);
    for (let size = 3; size <= 1 + same.length && size <= 5; size++) {
      const combo = groupBySize[size];
      for (const chosen of combinations(same, size - 1)) {
        const used = new Set([i, ...chosen]);
        const next = remaining.filter((j) => !used.has(j));
        for (const t of rec(next)) results.push(t + registry.tables.combo_scores[combo][face]);
      }
    }
    // Стрит: все кости набора участвуют и образуют последовательность.
    if (remaining.length === DICE_COUNT) {
      const sorted = remaining.map((j) => faces[j]).sort((a, b) => a - b);
      if (sorted.join(',') === '1,2,3,4,5') results.push(registry.tables.combo_scores.small_straight);
      if (sorted.join(',') === '2,3,4,5,6') results.push(registry.tables.combo_scores.big_straight);
    }
    return results;
  }
  return rec(faces.map((_, i) => i));
}

/** Все мультимножества граней размера DICE_COUNT (C(6+5-1,5)=252) — перебор AC-3/4. */
function allMultisets(): number[][] {
  const out: number[][] = [];
  function rec(start: number, acc: number[]): void {
    if (acc.length === DICE_COUNT) {
      out.push([...acc]);
      return;
    }
    for (let f = start; f <= 6; f++) {
      acc.push(f);
      rec(f, acc);
      acc.pop();
    }
  }
  rec(1, []);
  return out;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ScoreRollModule = { scoreRoll: typeof scoreRoll };

/**
 * Загружает мутант score-roll.ts: зависимости (state/rng/journal/registry)
 * стираются в .mjs рядом, спецификаторы импортов мутанта и state переписываются
 * на них (state импортирует rng/journal/registry значениями). Мутация обязана
 * найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadScoreRollMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ScoreRollModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-score-roll-mutant-'));
  try {
    const deps = [
      ['state', 'core/state.ts'],
      ['rng', 'core/rng.ts'],
      ['journal', 'core/journal.ts'],
      ['registry', 'data/registry.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(scoreRollPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в score-roll.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from '../core/state'", "from './state.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'score-roll-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в
    // policy_scaffold/reducer_contract). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ScoreRollModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: эталоны §1 (табличный тест каждого примера канона) ───

describe('story-001 AC-1: эталоны RULES.md §1 — сумма, тип и состав каждого экземпляра', () => {
  test('1,1,1,5,5 → Сет единиц 100 + две пятёрки 10 = 110; незачётных нет', () => {
    const faces = [1, 1, 1, 5, 5];
    const r = scoreRoll(faces);
    expect(r.total).toBe(110);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: 100 },
      { kind: 'single', face: 5, die: dieId(3), score: 5 },
      { kind: 'single', face: 5, die: dieId(4), score: 5 },
    ]);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('5,5,5,5,1 → Каре пятерок 100 + единица 10 = 110; незачётных нет', () => {
    const faces = [5, 5, 5, 5, 1];
    const r = scoreRoll(faces);
    expect(r.total).toBe(110);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'quad', dice: [dieId(0), dieId(1), dieId(2), dieId(3)], score: 100 },
      { kind: 'single', face: 1, die: dieId(4), score: 10 },
    ]);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('1,1,1,1,1 → именно Роял единиц 1000, а не Сет + 2 одиночные (110)', () => {
    const faces = [1, 1, 1, 1, 1];
    const r = scoreRoll(faces);
    expect(r.total).toBe(1000);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'royal', dice: faces.map((_, i) => dieId(i)), score: 1000 },
    ]);
    expect(r.leftover).toEqual([]);
    // Не Сет: единственный экземпляр — Роял из всех 5 костей.
    expect(r.breakdown.length).toBe(1);
    assertIntegrity(faces, r);
  });

  test('1,5,3,3,4 → 15 (10+5); кости 3,3,4 незачётные и перечислены в остатке', () => {
    const faces = [1, 5, 3, 3, 4];
    const r = scoreRoll(faces);
    expect(r.total).toBe(15);
    expect(r.breakdown).toEqual([
      { kind: 'single', face: 1, die: dieId(0), score: 10 },
      { kind: 'single', face: 5, die: dieId(1), score: 5 },
    ]);
    expect(r.leftover).toEqual([
      { die: dieId(2), face: 3 },
      { die: dieId(3), face: 3 },
      { die: dieId(4), face: 4 },
    ]);
    assertIntegrity(faces, r);
  });

  test('2,3,4,6,6 → 0, пустая разбивка, все кости незачётные (сгорание — turn-machine)', () => {
    const faces = [2, 3, 4, 6, 6];
    const r = scoreRoll(faces);
    expect(r.total).toBe(0);
    expect(r.breakdown).toEqual([]);
    expect(r.leftover).toEqual(faces.map((face, i) => ({ die: dieId(i), face })));
    assertIntegrity(faces, r);
  });
});

// ─── AC-2: алгоритм максимальной суммы §1 (порядок шагов) ───

describe('story-001 AC-2: алгоритм §1 — стрит всем составом, группа ≥3 изымается, остаток одиночные', () => {
  test('1,2,3,4,5 → только Малый стрит 125, ничего больше не добавляется', () => {
    const faces = [1, 2, 3, 4, 5];
    const r = scoreRoll(faces);
    expect(r.total).toBe(125);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'small_straight', dice: faces.map((_, i) => dieId(i)), score: 125 },
    ]);
    expect(r.leftover).toEqual([]);
    // Шаг 1 приоритетнее одиночных: 1 и 5 в стрите не дают отдельных 10+5.
    expect(r.breakdown.length).toBe(1);
    assertIntegrity(faces, r);
  });

  test('2,3,4,5,6 → только Большой стрит 250, ничего больше не добавляется', () => {
    const faces = [2, 3, 4, 5, 6];
    const r = scoreRoll(faces);
    expect(r.total).toBe(250);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'big_straight', dice: faces.map((_, i) => dieId(i)), score: 250 },
    ]);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('2,2,2,2,5 → Каре двоек 40 + одиночная пятёрка 5 = 45; кости Каре изъяты', () => {
    const faces = [2, 2, 2, 2, 5];
    const r = scoreRoll(faces);
    expect(r.total).toBe(45);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'quad', dice: [dieId(0), dieId(1), dieId(2), dieId(3)], score: 40 },
      { kind: 'single', face: 5, die: dieId(4), score: 5 },
    ]);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('3,3,3,1,5 → Сет троек 30 изымается; остаток — одиночные 10+5 = 45', () => {
    const faces = [3, 3, 3, 1, 5];
    const r = scoreRoll(faces);
    expect(r.total).toBe(45);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: 30 },
      { kind: 'single', face: 1, die: dieId(3), score: 10 },
      { kind: 'single', face: 5, die: dieId(4), score: 5 },
    ]);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('1,1,1,2,2 → Сет единиц 100; пара двоек — незачётный остаток (второго Сета нет)', () => {
    const faces = [1, 1, 1, 2, 2];
    const r = scoreRoll(faces);
    expect(r.total).toBe(100);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: 100 },
    ]);
    expect(r.leftover).toEqual([
      { die: dieId(3), face: 2 },
      { die: dieId(4), face: 2 },
    ]);
    assertIntegrity(faces, r);
  });

  test('перебор 252 мультимножеств: групповой экземпляр не более одного (3+3=6>5)', () => {
    for (const faces of allMultisets()) {
      const r = scoreRoll(faces);
      const combos = r.breakdown.filter((e) => e.kind === 'combo');
      expect(combos.length).toBeLessThanOrEqual(1);
    }
  });
});

// ─── AC-3: целостность разбивки (каждая кость ровно один раз, Σ=total, JSON) ───

describe('story-001 AC-3: целостность — каждая кость в одном экземпляре/остатке, Σ очков = сумма, сериализуемость', () => {
  test('перебор 252 мультимножеств: целостность и JSON round-trip на каждом наборе', () => {
    const multisets = allMultisets();
    expect(multisets.length).toBe(252);
    for (const faces of multisets) {
      assertIntegrity(faces, scoreRoll(faces));
    }
  });

  test('все зачётные грани → пустой остаток (1,5,1,5,1: Сет + 2 пятёрки)', () => {
    const faces = [1, 5, 1, 5, 1];
    const r = scoreRoll(faces);
    expect(r.leftover).toEqual([]);
    expect(r.total).toBe(110);
    assertIntegrity(faces, r);
  });

  test('чистота: вход не мутируется; повторный вызов и чередование наборов дают идентичный результат', () => {
    const faces = [1, 1, 1, 5, 5];
    const before = structuredClone(faces);
    const first = scoreRoll(faces);
    expect(faces).toEqual(before);
    expect(scoreRoll(faces)).toEqual(first);
    // Скрытого состояния нет: другой набор между вызовами не меняет результат.
    scoreRoll([2, 3, 4, 6, 6]);
    scoreRoll([1, 2, 3, 4, 5]);
    expect(scoreRoll(faces)).toEqual(first);
    expect(faces).toEqual(before);
  });
});

// ─── AC-4: максимальность и канонический приоритет при равенстве ───

describe('story-001 AC-4: авто-разбивка не уступает любой допустимой; приоритет §1', () => {
  test('перебор 252 мультимножеств: авто-сумма = максимуму перебора допустимых разбивок', () => {
    for (const faces of allMultisets()) {
      const auto = scoreRoll(faces).total;
      const totals = admissibleTotals(faces);
      const max = Math.max(...totals);
      // Авто не уступает любой допустимой (≥ каждой) и сама допустима (= максимуму).
      for (const t of totals) expect(auto).toBeGreaterThanOrEqual(t);
      expect(auto).toBe(max);
    }
  });

  test('1,1,1,5,5: несколько интерпретаций — авто 110 ≥ «все одиночные» 40; приоритет §1', () => {
    const faces = [1, 1, 1, 5, 5];
    const totals = admissibleTotals(faces);
    expect(totals).toContain(110); // Сет + 2 пятёрки
    expect(totals).toContain(40); // все одиночные (оверрайд ГМа, story-003)
    const r = scoreRoll(faces);
    expect(r.total).toBe(110);
    // Канонический порядок §1: сначала группа (шаг 2), затем одиночные (шаг 3).
    expect(r.breakdown[0].kind).toBe('combo');
    expect(r.breakdown.slice(1).every((e) => e.kind === 'single')).toBe(true);
  });

  test('группа максимального размера: Роял > Каре > Сет (1,1,1,1,1 → 1000, не 210/120)', () => {
    const faces = [1, 1, 1, 1, 1];
    const r = scoreRoll(faces);
    expect(r.total).toBe(1000);
    expect(r.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'royal' });
    // Альтернативы уступают: Каре+одиночная 210, Сет+2 одиночные 120.
    expect(r.total).toBeGreaterThan(registry.tables.combo_scores.quad[1] + registry.tables.single_face_scores[1]);
    expect(r.total).toBeGreaterThan(registry.tables.combo_scores.set[1] + 2 * registry.tables.single_face_scores[1]);
  });

  test('оба стрита различимы: Малый 125 vs Большой 250; приоритет стрита над одиночными', () => {
    const small = scoreRoll([1, 2, 3, 4, 5]);
    const big = scoreRoll([2, 3, 4, 5, 6]);
    expect(small.total).toBe(125);
    expect(big.total).toBe(250);
    expect(small.total).not.toBe(big.total);
    // Стрит (шаг 1) строго приоритетнее одиночных зачётных в составе.
    expect(small.total).toBeGreaterThan(registry.tables.single_face_scores[1] + registry.tables.single_face_scores[5]);
  });

  test('детерминированный приоритет: перестановка граней не меняет сумму; порядок входа фиксирован', () => {
    const a = scoreRoll([5, 1, 5, 1, 1]);
    const b = scoreRoll([1, 1, 1, 5, 5]);
    expect(a.total).toBe(b.total);
    expect(a.total).toBe(110);
    // Состав группы — первые встреченные кости грани (детерминизм по входу).
    expect(a.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'set' });
    expect(a.breakdown[0].kind === 'combo' && a.breakdown[0].dice).toEqual([dieId(1), dieId(3), dieId(4)]);
  });
});

// ─── AC-5: data-driven — очки из реестра, hardcode guard модуля чист ───

describe('story-001 AC-5: очки адресуются реестром; игровых литералов в модуле нет', () => {
  test('статический скан: score-roll.ts чист от игровых литералов (100/200/1000/125/250/10/5 и граней)', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(scoreRollPath, 'utf8');
    expect(scanSource(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('изоляция engine: score-roll.ts без запрещённых импортов/обращений (RNG/часы/DOM)', () => {
    const source = readFileSync(scoreRollPath, 'utf8');
    expect(scanIsolation(source, moduleReportPath)).toEqual([]);
  });

  test('очки каждой комбинации/одиночной грани совпадают с реестром (все 6 граней)', () => {
    for (const f of D6_FACES) {
      // Роял: все 5 костей одной грани.
      expect(scoreRoll([f, f, f, f, f]).total).toBe(registry.tables.combo_scores.royal[f]);
      // Каре + одна другая грань (зачётная добавляет одиночные очки).
      const g = (f % 6) + 1;
      const quadExpected = registry.tables.combo_scores.quad[f]
        + (isScoringFace(g) ? registry.tables.single_face_scores[g] : 0);
      expect(scoreRoll([f, f, f, f, g]).total).toBe(quadExpected);
      // Сет + две другие различные грани.
      const others = D6_FACES.filter((x) => x !== f);
      const [h1, h2] = [others[0], others[1]];
      const setExpected = registry.tables.combo_scores.set[f]
        + (isScoringFace(h1) ? registry.tables.single_face_scores[h1] : 0)
        + (isScoringFace(h2) ? registry.tables.single_face_scores[h2] : 0);
      expect(scoreRoll([f, f, f, h1, h2]).total).toBe(setExpected);
    }
    // Стриты — реестр.
    expect(scoreRoll([1, 2, 3, 4, 5]).total).toBe(registry.tables.combo_scores.small_straight);
    expect(scoreRoll([2, 3, 4, 5, 6]).total).toBe(registry.tables.combo_scores.big_straight);
    // Одиночные зачётные — реестр; незачётные очков не дают. Фикстура [f,2,3,4]
    // (4 кости): стрит невозможен (<dice_count), группа ≥3 невозможна ни при какой
    // f (различные спутники) — оценивается только одиночная зачётная f.
    for (const f of D6_FACES) {
      const expected = isScoringFace(f) ? registry.tables.single_face_scores[f] : 0;
      expect(scoreRoll([f, 2, 3, 4]).total).toBe(expected);
    }
  });

  test('адресация реестра в модуле: dice_count/combo_scores/single_face_scores/isScoringFace', () => {
    const source = readFileSync(scoreRollPath, 'utf8');
    expect(source).toContain('registry.constants.dice_count');
    expect(source).toContain('registry.tables.combo_scores');
    expect(source).toContain('registry.tables.single_face_scores');
    expect(source).toContain('isScoringFace');
  });
});

// ─── Мутационная чувствительность (QA story-001; os.tmpdir с откатом) ───

describe('story-001: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «Роял разбирается как Сет» → эталон 1000 и целостность падают', async () => {
    const { mod, cleanup } = await loadScoreRollMutant([
      {
        from: "const GROUP_COMBOS = ['royal', 'quad', 'set'] as const;",
        to: "const GROUP_COMBOS = ['set', 'quad', 'royal'] as const;",
      },
    ]);
    try {
      const faces = [1, 1, 1, 1, 1];
      const r = mod.scoreRoll(faces);
      // Мутант классифицирует 5 одинаковых как Сет — эталон §1 нарушен.
      expect(r.total).not.toBe(1000);
      expect(() => assertIntegrity(faces, r)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: эталон Роял 1000 и целостность выполняются.
    const faces = [1, 1, 1, 1, 1];
    expect(scoreRoll(faces).total).toBe(1000);
    assertIntegrity(faces, scoreRoll(faces));
  });

  test('мутация «кость в двух экземплярах» → целостность (ровно один раз) падает', async () => {
    const { mod, cleanup } = await loadScoreRollMutant([
      { from: 'if (inGroup.has(id)) continue;', to: 'if (false) continue;' },
    ]);
    try {
      const faces = [1, 1, 1, 5, 5];
      const r = mod.scoreRoll(faces);
      // Мутант выпускает кости группы повторно как одиночные — двойное использование.
      expect(() => assertIntegrity(faces, r)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: каждая кость ровно в одном экземпляре.
    assertIntegrity([1, 1, 1, 5, 5], scoreRoll([1, 1, 1, 5, 5]));
  });

  test('мутация «зашить 100 за Сет» → hardcode guard падает и data-driven ожидание нарушено; откат чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const original = readFileSync(scoreRollPath, 'utf8');
    const { mod, source, cleanup } = await loadScoreRollMutant([
      {
        from: 'score: registry.tables.combo_scores[groupCombo][groupFace],',
        to: "score: groupCombo === 'set' ? 100 : registry.tables.combo_scores[groupCombo][groupFace],",
      },
    ]);
    try {
      // Статический скан обязан найти зашитое игровое значение 100.
      const violations = scanSource(source, moduleReportPath, gameValues);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.value === 100 && v.kind === 'hardcoded-game-value')).toBe(true);
      // Поведенчески: Сет двоек оценивается 100 вместо реестровых 20.
      const r = mod.scoreRoll([2, 2, 2, 3, 4]);
      expect(r.total).toBe(100);
      expect(() => expect(r.total).toBe(registry.tables.combo_scores.set[2])).toThrow();
    } finally {
      cleanup();
    }
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanSource(original, moduleReportPath, gameValues)).toEqual([]);
    expect(scoreRoll([2, 2, 2, 3, 4]).total).toBe(registry.tables.combo_scores.set[2]);
  });
});
