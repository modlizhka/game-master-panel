import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { equalModuloMode } from '../../../src/engine/src/core/mode-equality';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { reduce } from '../../../src/engine/src/core/reducer';
import { createInitialState, isScoringFace, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { DieId, DieInstance, Face, RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import type { ScoreRollResult } from '../../../src/engine/src/scoring/score-roll';

// Story-002 (dice-scoring): усечённая рука, пустой бросок и равенство режимов.
// Канон design/RULES.md §1/§3.1 (E1, НЕ редактируется); GDD design/gdd/dice-scoring.md;
// TR-dice-scoring-005/009/001; ADR-0006 (равенство режимов, ENTER_FACES не двигает
// потоки), ADR-0008 (числа data-driven: dice_count/tables). Тест-кейсы — QA story-002
// (AC-1..4). Все проверки детерминированы (фикстуры граней/seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях в os.tmpdir с откатом
// (rmSync), паттерн score_roll/policy_scaffold. Начисление банка/сгорание/Дубль —
// turn-machine (rollPolicy), здесь только чистая оценка и контракт остатка.
//
// SCOPE: алгоритм максимальной суммы и эталоны §1 — story-001 (score_roll.test.ts,
// импортируется поведение, не дублируется). Здесь — граничные случаи набора (E1):
// усечённая рука <dice_count, пустой/незачётный набор, равенство режимов и
// фактический остаток для классификации Дубля машиной хода.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const scoreRollPath = join(engineSrc, 'scoring', 'score-roll.ts');

const DICE_COUNT = registry.constants.dice_count;
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_MIN = D6_FACES[0];
const D6_MAX = D6_FACES[D6_FACES.length - 1];

/** Сид фикстур равенства режимов (QA: seed=42). */
const SEED = 42;

/** Позиционный идентификатор кости (контракт score-roll: вход — грани по индексу). */
function dieId(index: number): string {
  return `die-${index}`;
}

/** Индекс кости из позиционного идентификатора die-N. */
function dieIndex(id: string): number {
  return Number(id.slice('die-'.length));
}

/** Очки одиночной зачётной грани из реестра (незачётная → 0). */
function singleScore(face: Face): number {
  return isScoringFace(face) ? registry.tables.single_face_scores[face] : 0;
}

/** Сумма очков одиночных зачётных граней набора (реестр, без групп/стритов). */
function singlesTotal(faces: readonly Face[]): number {
  let sum = 0;
  for (const f of faces) sum += singleScore(f);
  return sum;
}

/** Есть ли в наборе стрит-экземпляр (для усечённой руки обязан отсутствовать). */
function hasStraight(r: ScoreRollResult): boolean {
  return r.breakdown.some(
    (e) => e.kind === 'combo' && (e.combo === 'small_straight' || e.combo === 'big_straight'),
  );
}

/** Есть ли в наборе групповой экземпляр (Сет/Каре/Роял). */
function hasGroup(r: ScoreRollResult): boolean {
  return r.breakdown.some(
    (e) => e.kind === 'combo' && (e.combo === 'set' || e.combo === 'quad' || e.combo === 'royal'),
  );
}

/**
 * Целостность разбивки (паттерн story-001 assertIntegrity): каждая кость ровно в
 * одном экземпляре/остатке; Σ очков = total; незачётные только в остатке;
 * JSON round-trip идентичен. Размеры групп/стритов адресуются dice_count.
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
      } else {
        expect(new Set(entryFaces).size).toBe(1);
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
  expect(ids.length).toBe(faces.length);
  expect(new Set(ids).size).toBe(faces.length);
  expect([...ids].sort()).toEqual(faces.map((_, i) => dieId(i)).sort());
  expect(sum).toBe(r.total);
  expect(JSON.parse(JSON.stringify(r))).toEqual(r);
}

// ─── Детерминированные фикстуры равенства режимов (паттерн replay_modes) ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Канонический INIT_RUN с материализованным сидом. */
function initAction(seed: number = SEED): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['char-a'] };
}

/**
 * Roll-фикстура: реальный INIT_RUN из blank-state, затем фаза 'roll' задаётся
 * напрямую (переход altar→roll DEFERRED Core turn-machine; конвенция
 * replay_modes/mode_equality). Стол пуст → покрытие — вся рука (dice_count).
 */
function rollFixture(seed: number = SEED): RunState {
  const t = reduce(blankState(), initAction(seed));
  if (t.rejected !== null) throw new Error(t.rejected);
  return { ...t.state, phase: 'roll' };
}

/** Успех: rejected=null (каркасный контракт reduce). */
function accepted(state: RunState, action: Action): RunState {
  const t = reduce(state, action);
  if (t.rejected !== null) throw new Error(`Неожиданный reject: ${t.rejected}`);
  return t.state;
}

/** Экземпляр обычного кубика стола для фикстуры усечённой руки. */
function tableDie(id: DieId, face: Face, owner: string): DieInstance {
  return {
    id,
    face,
    type: 'normal',
    owner,
    enchant: null,
    enchantOwner: null,
    iceCounter: 0,
    flooded: false,
    temporary: false,
  };
}

/**
 * Roll-фикстура усечённой руки: стол из `handSize` незачётных костей (face=2) →
 * rollPolicy.requiredDice = все они (фактический набор <dice_count, E1). Покрытие
 * ENTER_FACES сверяется именно с этим набором; стрит при таком числе невозможен.
 */
function truncatedRollFixture(handSize: number, seed: number = SEED): RunState {
  const base = rollFixture(seed);
  const owner = base.active;
  const table = Array.from({ length: handSize }, (_, i) => tableDie(`trunc-${i}`, 2, owner));
  return { ...base, table };
}

/** Грань каждого покрытия по порядку requiredDice из стола после броска. */
function facesInCoverage(state: RunState, required: readonly DieId[]): Face[] {
  const byId = new Map(state.table.map((d) => [d.id, d.face]));
  return required.map((id) => {
    const face = byId.get(id);
    if (face === undefined) throw new Error(`Кость ${id} отсутствует на столе`);
    return face;
  });
}

/** Виртуальный прогон: ROLL от фикстуры; фактические грани извлекаются из стола. */
function virtualRoll(start: RunState): { state: RunState; faces: Face[]; required: DieId[] } {
  const required = [...rollPolicy(start).requiredDice];
  const state = accepted(start, { type: 'ROLL' });
  return { state, faces: facesInCoverage(state, required), required };
}

/** Физический прогон: ENTER_FACES тех же граней (Record id→face по покрытию). */
function physicalRoll(start: RunState, required: readonly DieId[], faces: readonly Face[]): RunState {
  const byId: Record<DieId, Face> = {};
  required.forEach((id, i) => {
    byId[id] = faces[i];
  });
  return accepted(start, { type: 'ENTER_FACES', faces: byId });
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync; паттерн story-001) ───

type ScoreRollModule = { scoreRoll: typeof scoreRoll };

/**
 * Загружает мутант score-roll.ts: зависимости (state/rng/journal/registry)
 * стираются в .mjs рядом, спецификаторы импортов переписываются на них. Мутация
 * обязана найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadScoreRollMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ScoreRollModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-score-roll-trunc-mutant-'));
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as ScoreRollModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: стрит невозможен при <dice_count; оценка по фактическому набору ───

describe('story-002 AC-1: усечённая рука — стрит невозможен, комбинации/одиночные по фактическому набору', () => {
  test('4 кости 1,2,3,4 → стрит не распознаётся; одиночная 1 = 10; остаток 2,3,4', () => {
    const faces = [1, 2, 3, 4];
    const r = scoreRoll(faces);
    expect(hasStraight(r)).toBe(false);
    expect(r.total).toBe(singleScore(1));
    expect(r.breakdown).toEqual([{ kind: 'single', face: 1, die: dieId(0), score: singleScore(1) }]);
    expect(r.leftover).toEqual([
      { die: dieId(1), face: 2 },
      { die: dieId(2), face: 3 },
      { die: dieId(3), face: 4 },
    ]);
    assertIntegrity(faces, r);
  });

  test('3 кости 1,2,3 → стрит не распознаётся; одиночная 1 = 10; остаток 2,3', () => {
    const faces = [1, 2, 3];
    const r = scoreRoll(faces);
    expect(hasStraight(r)).toBe(false);
    expect(r.total).toBe(singleScore(1));
    expect(r.leftover.map((l) => l.face)).toEqual([2, 3]);
    assertIntegrity(faces, r);
  });

  test('2 кости 1,2 → стрит не распознаётся; одиночная 1 = 10; остаток 2', () => {
    const faces = [1, 2];
    const r = scoreRoll(faces);
    expect(hasStraight(r)).toBe(false);
    expect(r.total).toBe(singleScore(1));
    expect(r.leftover.map((l) => l.face)).toEqual([2]);
    assertIntegrity(faces, r);
  });

  test('граница: ровно dice_count костей 1,2,3,4,5 → Малый стрит (реестр), а не одиночные', () => {
    const faces = D6_FACES.slice(0, DICE_COUNT);
    const r = scoreRoll(faces);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'small_straight', dice: faces.map((_, i) => dieId(i)), score: registry.tables.combo_scores.small_straight },
    ]);
    expect(r.total).toBe(registry.tables.combo_scores.small_straight);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('граница: ровно dice_count костей 2,3,4,5,6 → Большой стрит (реестр)', () => {
    const faces = D6_FACES.slice(D6_FACES.length - DICE_COUNT);
    const r = scoreRoll(faces);
    expect(r.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'big_straight' });
    expect(r.total).toBe(registry.tables.combo_scores.big_straight);
    assertIntegrity(faces, r);
  });

  test('усечённая рука оценивает группы по фактическому набору: 3 кости 1,1,1 → Сет (реестр)', () => {
    const faces = [1, 1, 1];
    const r = scoreRoll(faces);
    expect(hasStraight(r)).toBe(false);
    expect(r.breakdown).toEqual([
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
    ]);
    expect(r.total).toBe(registry.tables.combo_scores.set[1]);
    expect(r.leftover).toEqual([]);
    assertIntegrity(faces, r);
  });

  test('усечённая рука: 4 кости 1,1,1,1 → Каре (реестр); 4 кости 1,1,1,5 → Сет + одиночная 5', () => {
    const quad = scoreRoll([1, 1, 1, 1]);
    expect(quad.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'quad' });
    expect(quad.total).toBe(registry.tables.combo_scores.quad[1]);
    const setPlus = scoreRoll([1, 1, 1, 5]);
    expect(setPlus.total).toBe(registry.tables.combo_scores.set[1] + singleScore(5));
    expect(setPlus.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'set' });
    expect(setPlus.leftover).toEqual([]);
    assertIntegrity([1, 1, 1, 5], setPlus);
  });

  test('перебор всех мультимножеств размеров 0..dice_count-1: стрит отсутствует всегда; целостность; без группы → сумма одиночных', () => {
    // Все мультимножества граней размера <dice_count (E1: стрит недостижим ни при
    // каких гранях). Для наборов без группы ≥3 сумма обязана равняться сумме
    // одиночных зачётных (реестр) — оценка идёт по фактическому набору.
    function rec(start: number, acc: number[], size: number): void {
      if (acc.length === size) {
        const faces = [...acc];
        const r = scoreRoll(faces);
        expect(hasStraight(r)).toBe(false);
        assertIntegrity(faces, r);
        if (!hasGroup(r)) expect(r.total).toBe(singlesTotal(faces));
        return;
      }
      for (let f = start; f <= D6_MAX; f++) {
        acc.push(f);
        rec(f, acc, size);
        acc.pop();
      }
    }
    for (let size = 0; size < DICE_COUNT; size++) rec(D6_MIN, [], size);
  });
});

// ─── AC-2: пустой/незачётный бросок → пустая разбивка, 0, остаток = все кости ───

describe('story-002 AC-2: пустой/незачётный бросок → сумма 0, пустая разбивка, остаток = все кости', () => {
  test('2,3,4,6,6 (нет зачётных) → сумма 0, разбивка пуста, остаток = все кости; оценщик не создаёт сгорание', () => {
    const faces = [2, 3, 4, 6, 6];
    const r = scoreRoll(faces);
    expect(r.total).toBe(0);
    expect(r.breakdown).toEqual([]);
    expect(r.leftover).toEqual(faces.map((face, i) => ({ die: dieId(i), face })));
    // Оценщик — чистая функция от граней: результат содержит только
    // total/breakdown/leftover, без полей фазы/сгорания/банка (их меняет turn-machine).
    expect(Object.keys(r).sort()).toEqual(['breakdown', 'leftover', 'total']);
    assertIntegrity(faces, r);
  });

  test('пустой массив → сумма 0, разбивка пуста, остаток пуст', () => {
    const r = scoreRoll([]);
    expect(r.total).toBe(0);
    expect(r.breakdown).toEqual([]);
    expect(r.leftover).toEqual([]);
    assertIntegrity([], r);
  });

  test('одна зачётная среди незачётных (2,3,1,6,6) → не пустой: одиночная 1 = 10, остаток 2,3,6,6', () => {
    const faces = [2, 3, 1, 6, 6];
    const r = scoreRoll(faces);
    expect(r.total).toBe(singleScore(1));
    expect(r.breakdown).toEqual([{ kind: 'single', face: 1, die: dieId(2), score: singleScore(1) }]);
    expect(r.leftover.map((l) => l.face)).toEqual([2, 3, 6, 6]);
    assertIntegrity(faces, r);
  });

  test('усечённый незачётный набор (2 кости 3,4) → сумма 0, остаток = все кости', () => {
    const faces = [3, 4];
    const r = scoreRoll(faces);
    expect(r.total).toBe(0);
    expect(r.breakdown).toEqual([]);
    expect(r.leftover).toEqual(faces.map((face, i) => ({ die: dieId(i), face })));
    assertIntegrity(faces, r);
  });

  test('чистота: пустой/незачётный вход не мутируется; повторный вызов идентичен', () => {
    const faces = [2, 3, 4, 6, 6];
    const before = structuredClone(faces);
    const first = scoreRoll(faces);
    expect(faces).toEqual(before);
    expect(scoreRoll(faces)).toEqual(first);
    scoreRoll([]);
    expect(scoreRoll(faces)).toEqual(first);
    expect(faces).toEqual(before);
  });
});

// ─── AC-3: равенство режимов — одинаковые грани → идентичный scoreRoll + equalModuloMode ───

describe('story-002 AC-3: ROLL и ENTER_FACES тех же граней → идентичный сериализуемый scoreRoll; equalModuloMode=true', () => {
  test('полная рука: виртуал(ROLL) vs физика(ENTER_FACES извлечённых граней) → scoreRoll идентичен (JSON), equalModuloMode=true', () => {
    const start = rollFixture();
    const v = virtualRoll(start);
    const p = physicalRoll(rollFixture(), v.required, v.faces);
    // Идентичность сериализуемого результата scoreRoll (JSON round-trip).
    const rv = scoreRoll(v.faces);
    const rp = scoreRoll(facesInCoverage(p, v.required));
    expect(JSON.stringify(rv)).toBe(JSON.stringify(rp));
    expect(rv).toEqual(rp);
    // Компаратор engine-core 009 импортируется, не дублируется.
    expect(equalModuloMode(v.state, p)).toBe(true);
    // Стол фактически идентичен (одинаковые грани).
    expect(v.state.table).toEqual(p.table);
  });

  test('ENTER_FACES не двигает потоки: rng физики идентичен исходному; ROLL продвигает только playerRolls', () => {
    const start = rollFixture();
    const v = virtualRoll(start);
    const p = physicalRoll(rollFixture(), v.required, v.faces);
    // Физический ввод: world и playerRolls те же объекты, что в исходной фикстуре.
    expect(p.rng).toEqual(start.rng);
    expect(p.rng.playerRolls).toEqual(start.rng.playerRolls);
    // Виртуальный бросок: world не тронут, playerRolls продвинут.
    expect(v.state.rng.world).toEqual(start.rng.world);
    expect(v.state.rng.playerRolls).not.toEqual(start.rng.playerRolls);
  });

  test('строгий deep-equal RunState падает by design (playerRolls/mode-записи); equalModuloMode=true', () => {
    const start = rollFixture();
    const v = virtualRoll(start);
    const p = physicalRoll(rollFixture(), v.required, v.faces);
    expect(equalModuloMode(v.state, p)).toBe(true);
    expect(v.state).not.toEqual(p);
    expect(JSON.stringify(v.state)).not.toBe(JSON.stringify(p));
  });

  test('усечённая рука (3 кости): ROLL vs ENTER_FACES тех же граней → scoreRoll идентичен, equalModuloMode=true, стрит невозможен', () => {
    const handSize = DICE_COUNT - 2;
    const start = truncatedRollFixture(handSize);
    expect(rollPolicy(start).requiredDice.length).toBe(handSize);
    const v = virtualRoll(start);
    const p = physicalRoll(truncatedRollFixture(handSize), v.required, v.faces);
    const rv = scoreRoll(v.faces);
    const rp = scoreRoll(facesInCoverage(p, v.required));
    expect(JSON.stringify(rv)).toBe(JSON.stringify(rp));
    expect(hasStraight(rv)).toBe(false);
    expect(equalModuloMode(v.state, p)).toBe(true);
    expect(p.rng).toEqual(start.rng);
  });

  test('чувствительность: намеренно иные грани ENTER_FACES → equalModuloMode=false (компаратор различает факт)', () => {
    const start = rollFixture();
    const v = virtualRoll(start);
    const wrong = v.faces.map((f) => (f === D6_MAX ? D6_MIN : f + 1));
    const p = physicalRoll(rollFixture(), v.required, wrong);
    expect(equalModuloMode(v.state, p)).toBe(false);
    expect(v.state.table).not.toEqual(p.table);
  });

  test('scoreRoll чистая → идентичность конструктивна: повторный вызов и чередование наборов не меняют результат', () => {
    const faces = [1, 1, 1, 5, 5];
    const first = scoreRoll(faces);
    expect(scoreRoll(faces)).toEqual(first);
    scoreRoll([2, 3, 4, 6, 6]);
    scoreRoll([]);
    expect(JSON.stringify(scoreRoll(faces))).toBe(JSON.stringify(first));
  });
});

// ─── AC-4: фактический набор для Дубля — остаток содержит 2 одинаковые незачётные ───

describe('story-002 AC-4: оценщик поставляет незачётный остаток для классификации Дубля (turn-machine)', () => {
  test('3 кости 2,2,5 → остаток содержит пару 2,2; зачётная 5 оценена (5); классификация Дубля — не здесь', () => {
    const faces = [2, 2, 5];
    const r = scoreRoll(faces);
    expect(r.total).toBe(singleScore(5));
    expect(r.breakdown).toEqual([{ kind: 'single', face: 5, die: dieId(2), score: singleScore(5) }]);
    expect(r.leftover).toEqual([
      { die: dieId(0), face: 2 },
      { die: dieId(1), face: 2 },
    ]);
    // Остаток содержит 2 одинаковые незачётные грани — материал для Дубля (§3.3).
    const leftoverFaces = r.leftover.map((l) => l.face);
    expect(leftoverFaces.filter((f) => f === 2).length).toBe(2);
    assertIntegrity(faces, r);
  });

  test('4 кости 3,3,1,5 → остаток содержит пару 3,3; зачётные 1,5 оценены (10+5)', () => {
    const faces = [3, 3, 1, 5];
    const r = scoreRoll(faces);
    expect(r.total).toBe(singleScore(1) + singleScore(5));
    expect(r.leftover).toEqual([
      { die: dieId(0), face: 3 },
      { die: dieId(1), face: 3 },
    ]);
    expect(r.leftover.map((l) => l.face).filter((f) => f === 3).length).toBe(2);
    assertIntegrity(faces, r);
  });

  test('Дубль при 2 костях на столе (2,2) → сумма 0, остаток = пара 2,2', () => {
    const faces = [2, 2];
    const r = scoreRoll(faces);
    expect(r.total).toBe(0);
    expect(r.breakdown).toEqual([]);
    expect(r.leftover).toEqual([
      { die: dieId(0), face: 2 },
      { die: dieId(1), face: 2 },
    ]);
    assertIntegrity(faces, r);
  });

  test('Дубль при 5 костях (1,1,1,2,2) → Сет единиц изымается; остаток = пара 2,2', () => {
    const faces = [1, 1, 1, 2, 2];
    const r = scoreRoll(faces);
    expect(r.total).toBe(registry.tables.combo_scores.set[1]);
    expect(r.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'set' });
    expect(r.leftover).toEqual([
      { die: dieId(3), face: 2 },
      { die: dieId(4), face: 2 },
    ]);
    assertIntegrity(faces, r);
  });

  test('оценщик не классифицирует Дубль: результат не содержит полей обязательства/фазы, только зачётность/остаток', () => {
    const r = scoreRoll([2, 2]);
    expect(Object.keys(r).sort()).toEqual(['breakdown', 'leftover', 'total']);
    // Пара незачётных присутствует в остатке, но никакого решения «Перебросить все»
    // оценщик не принимает — это rollPolicy turn-machine (out of scope story-002).
    expect(r.leftover.length).toBe(2);
  });
});

// ─── Мутационная чувствительность (QA story-002; os.tmpdir с откатом) ───

describe('story-002: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «стрит при 4 костях» (gate >= dice_count-1 + префикс) → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadScoreRollMutant([
      { from: 'if (faces.length === DICE_COUNT) {', to: 'if (faces.length >= DICE_COUNT - 1) {' },
      { from: 'D6_FACES.slice(0, DICE_COUNT)', to: 'D6_FACES.slice(0, DICE_COUNT - 1)' },
    ]);
    try {
      const faces = [1, 2, 3, 4];
      const r = mod.scoreRoll(faces);
      // Мутант распознаёт стрит при 4 костях — E1 нарушен.
      expect(hasStraight(r)).toBe(true);
      expect(() => expect(hasStraight(r)).toBe(false)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: стрит при 4 костях невозможен.
    expect(hasStraight(scoreRoll([1, 2, 3, 4]))).toBe(false);
    expect(scoreRoll([1, 2, 3, 4]).total).toBe(singleScore(1));
  });

  test('мутация «оценщик инициирует сгорание» (поле burn в результате) → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadScoreRollMutant([
      { from: 'return { total, breakdown, leftover };', to: 'return { total, breakdown, leftover, burn: total === 0 };' },
    ]);
    try {
      const r = mod.scoreRoll([2, 3, 4, 6, 6]) as ScoreRollResult & { burn?: boolean };
      // Мутант добавляет решение о сгорании — оценщик вторгается в turn-machine.
      expect(r.burn).toBe(true);
      expect(() => expect(Object.keys(r).sort()).toEqual(['breakdown', 'leftover', 'total'])).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: результат не содержит поля сгорания.
    expect(Object.keys(scoreRoll([2, 3, 4, 6, 6])).sort()).toEqual(['breakdown', 'leftover', 'total']);
  });

  test('мутация «незачётный остаток отбрасывается» → AC-4 (пара для Дубля) падает; откат чист', async () => {
    const { mod, cleanup } = await loadScoreRollMutant([
      { from: 'leftover.push({ die: id, face });', to: '// leftover отброшен мутантом' },
    ]);
    try {
      const r = mod.scoreRoll([2, 2]);
      // Мутант теряет незачётный остаток — машина хода не сможет классифицировать Дубль.
      expect(r.leftover).toEqual([]);
      expect(() => expect(r.leftover.length).toBe(2)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: пара незачётных сохранена в остатке.
    expect(scoreRoll([2, 2]).leftover.length).toBe(2);
  });

  test('мутация «источник граней влияет на оценку» (faces.length-зависимый бонус) → AC-3 идентичность падает; откат чист', async () => {
    const { mod, cleanup } = await loadScoreRollMutant([
      { from: 'let total = 0;', to: 'let total = faces.length;' },
    ]);
    try {
      // scoreRoll перестаёт быть чистой функцией только от граней: результат
      // зависит от длины набора (прокси «источника»), идентичность режимов ломается.
      const a = mod.scoreRoll([1, 5]);
      const b = mod.scoreRoll([1, 5, 2]);
      expect(a.total).not.toBe(singleScore(1) + singleScore(5));
      expect(() => expect(a.total).toBe(singlesTotal([1, 5]))).toThrow();
      expect(b.total - a.total).not.toBe(singleScore(2));
    } finally {
      cleanup();
    }
    // Реальный модуль: сумма — только очки граней, длина набора не влияет.
    expect(scoreRoll([1, 5]).total).toBe(singlesTotal([1, 5]));
    expect(scoreRoll([1, 5, 2]).total).toBe(singlesTotal([1, 5, 2]));
  });
});
