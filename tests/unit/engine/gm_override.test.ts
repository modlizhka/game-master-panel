import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { journalsEqual } from '../../../src/engine/src/core/journal';
import type { Journal } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { replay, serializeRun } from '../../../src/engine/src/core/replay';
import { createInitialState, isScoringFace, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { Breakdown, DieInstance, Face, Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import { validateBreakdown } from '../../../src/engine/src/scoring/validate-breakdown';
import { collectGameValues, scanSource as scanHardcode } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-003 (dice-scoring): GM_OVERRIDE — предикат легальности, окно, инвалидация,
// отмена. Канон design/RULES.md §1 (НЕ редактируется); GDD design/gdd/dice-scoring.md;
// TR-dice-scoring-006/007; ADR-0002 (ревизия 2026-11-20: окно 'accepted', инвалидация
// GM_OVERRIDE после замены грани FISHING_ROD/CHEAT_FACE → авто новых граней + журнал;
// отмена повторным выбором авто; зачётность/обязательства не меняются). Тест-кейсы —
// QA story-003 (AC-1..5). Все проверки детерминированы (фикстуры граней/seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом (rmSync).
//
// SCOPE: начисление банка по выбранной разбивке — turn-machine-004 (EVALUATE_ROLL);
// запрет в Пустыне — story-004; полная механика Удочки/Мошенника (заряды/зачарование/
// превращение типа) — Feature artifacts/dice-types. Здесь — предикат, окно, выбор
// разбивки в состоянии (overrideBreakdown), инвалидация и отмена, журнал/replay.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const validatePath = join(engineSrc, 'scoring', 'validate-breakdown.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

const DICE_COUNT = registry.constants.dice_count;
const SEED = 42;

/** Позиционный идентификатор кости броска (контракт scoreRoll/validateBreakdown). */
function dieId(index: number): string {
  return `die-${index}`;
}

/** Очки одиночной зачётной грани из реестра (незачётная → undefined). */
function singleScore(face: Face): number | undefined {
  return registry.tables.single_face_scores[face];
}

/** Разбивка «все одиночные зачётные» позиционными die-N (легальна для любых граней). */
function allSingles(faces: readonly Face[]): Breakdown {
  const out: Breakdown[number][] = [];
  for (let i = 0; i < faces.length; i++) {
    const s = singleScore(faces[i]);
    if (s !== undefined) out.push({ kind: 'single', face: faces[i], die: dieId(i), score: s });
  }
  return out;
}

/** Сумма очков разбивки (база, без множителей). */
function breakdownTotal(b: Breakdown): number {
  let sum = 0;
  for (const e of b) sum += e.score;
  return sum;
}

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (конвенция reducer_contract). */
function makeState(phase: Phase, seed = SEED): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 без эффектов). */
function die(id: string, face: Face, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id, face, type: 'normal', owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false, ...overrides,
  };
}

/**
 * Состояние окна 'accepted' с заданным столом (идентификаторы стола die-0..die-N,
 * совпадают с позиционными для упрощения отображения). Партия/активный заполнены.
 */
function acceptedWithTable(faces: readonly Face[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState('accepted');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a'],
    party: [{ id: 'char-a', class: 'knight', level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory: [] }],
    table: faces.map((f, i) => die(dieId(i), f)),
    ...overrides,
  };
}

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): Array<{ type: string; text: string }> {
  const out: Array<{ type: string; text: string }> = [];
  for (const seg of j.segments) for (const e of seg) out.push({ type: e.type, text: e.text });
  for (const e of j.tail) out.push({ type: e.type, text: e.text });
  return out;
}

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before);
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.journal.length).toBe(before.journal.length);
  expect(t.state.journal.hash).toBe(before.journal.hash);
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

/** Выбранная разбивка состояния: оверрайд либо авто по фактическим граням. */
function effectiveBreakdown(state: RunState): Breakdown {
  return state.overrideBreakdown ?? scoreRoll(state.table.map(({ face }) => face)).breakdown;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };
type ValidateModule = { validateBreakdown: typeof validateBreakdown };

/** Зависимости мутантов reducer/validate-breakdown: имя .mjs → продуктовый файл. */
const MUTANT_DEPS: ReadonlyArray<readonly [string, string]> = [
  ['action', 'core/action.ts'],
  ['journal', 'core/journal.ts'],
  ['state', 'core/state.ts'],
  ['rng', 'core/rng.ts'],
  ['rng-draws', 'core/rng-draws.ts'],
  ['policy', 'core/policy.ts'],
  ['run', 'core/run.ts'],
  ['run-generate', 'run/generate.ts'],
  ['generate-enemy', 'run/generate-enemy.ts'],
  ['registry', 'data/registry.ts'],
  ['score-roll', 'scoring/score-roll.ts'],
  ['rewards-generate', 'rewards/generate.ts'],
  ['validate-breakdown', 'scoring/validate-breakdown.ts'],
  ['enchantment', 'classes/enchantment.ts'],
  ['electrify-blood', 'classes/electrify-blood.ts'],
  ['knight', 'classes/knight.ts'],
  ['burn', 'classes/burn.ts'],
  ['compute-damage', 'damage/compute-damage.ts'],
  ['damage-context', 'damage/damage-context.ts'],
  ['damage-journal', 'damage/damage-journal.ts'],
  ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
  ['enchant-transition', 'classes/enchant-transition.ts'],
];

/** Переписывает относительные спецификаторы на соседние .mjs-копии. */
function rewriteSpecifiers(text: string): string {
  return text
    .replaceAll("from './journal'", "from './journal.mjs'")
    .replaceAll("from './action'", "from './action.mjs'")
    .replaceAll("from './state'", "from './state.mjs'")
    .replaceAll("from './rng'", "from './rng.mjs'")
    .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
    .replaceAll("from './policy'", "from './policy.mjs'")
    .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
    .replaceAll("from '../core/run'", "from './run.mjs'")
    .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
    .replaceAll("from '../core/rng'", "from './rng.mjs'")
    .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
    .replaceAll("from './run'", "from './run.mjs'")
    .replaceAll("from '../classes/enchantment'", "from './enchantment.mjs'")
    .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
    .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
    .replaceAll("from '../classes/knight'", "from './knight.mjs'")
    .replaceAll("from '../classes/burn'", "from './burn.mjs'")
    .replaceAll("from '../damage/damage-context'", "from './damage-context.mjs'")
    .replaceAll("from '../damage/damage-journal'", "from './damage-journal.mjs'")
    .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
    .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
    .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
    .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
    .replaceAll("from '../scoring/validate-breakdown'", "from './validate-breakdown.mjs'")
    .replaceAll("from '../core/state'", "from './state.mjs'")
    .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
    .replaceAll("from '../core/run'", "from './run.mjs'")
    .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
    .replaceAll("from '../core/rng'", "from './rng.mjs'")
    .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
    .replaceAll("from '../data/registry'", "from './registry.mjs'");
}

/** Загружает мутант reducer.ts (зависимости .mjs рядом). Мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-override-reducer-mutant-'));
  try {
    for (const [name, rel] of MUTANT_DEPS) {
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(readFileSync(join(engineSrc, rel), 'utf8'), { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = rewriteSpecifiers(mutated);
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
      const f = join(dir, `${name}.mjs`);
      writeFileSync(f, rewriteSpecifiers(readFileSync(f, 'utf8')), 'utf8');
    }
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (конвенция
    // reducer_contract/reducer_rng_gate). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Загружает мутант validate-breakdown.ts (зависимости state/registry .mjs рядом). */
async function loadValidateMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ValidateModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-override-validate-mutant-'));
  try {
    for (const [name, rel] of [['state', 'core/state.ts'], ['rng', 'core/rng.ts'], ['journal', 'core/journal.ts'], ['registry', 'data/registry.ts']] as const) {
      const src = readFileSync(join(engineSrc, rel), 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(validatePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в validate-breakdown.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from '../core/state'", "from './state.mjs'")
      .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
      .replaceAll("from '../core/run'", "from './run.mjs'")
      .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
      .replaceAll("from '../core/rng'", "from './rng.mjs'")
      .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'validate-breakdown-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт
    // невозможен; намеренная загрузка модуля-мутанта. Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ValidateModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: предикат легальности validateBreakdown ───

describe('story-003 AC-1: validateBreakdown — предикат легальности разбивки §1', () => {
  const faces: Face[] = [1, 1, 1, 5, 5];

  test('легальная: Сет единиц (die-0..2) + две пятёрки (die-3/4) → true (авто 110)', () => {
    const b: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    expect(validateBreakdown(faces, b)).toBe(true);
    expect(breakdownTotal(b)).toBe(110);
  });

  test('легальная: «все одиночные» (три единицы + две пятёрки) → true (40)', () => {
    const b = allSingles(faces);
    expect(validateBreakdown(faces, b)).toBe(true);
    expect(breakdownTotal(b)).toBe(40);
  });

  test('нелегальная: Сет из 2 костей → false (размер группы не совпадает)', () => {
    const b: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 1, die: dieId(2), score: singleScore(1)! },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    expect(validateBreakdown(faces, b)).toBe(false);
  });

  test('нелегальная: стрит при 4 костях → false (условие всех dice_count не выполнено, E1)', () => {
    const four: Face[] = [1, 2, 3, 4];
    const b: Breakdown = [
      { kind: 'combo', combo: 'small_straight', dice: four.map((_, i) => dieId(i)), score: registry.tables.combo_scores.small_straight },
    ];
    expect(validateBreakdown(four, b)).toBe(false);
  });

  test('нелегальная: незачётная грань 2 одиночным экземпляром → false', () => {
    const withTwo: Face[] = [1, 1, 1, 5, 2];
    const b: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 2, die: dieId(4), score: 0 },
    ];
    expect(validateBreakdown(withTwo, b)).toBe(false);
  });

  test('нелегальная: кость в двух экземплярах (двойное использование) → false', () => {
    const b: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 1, die: dieId(0), score: singleScore(1)! },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    expect(validateBreakdown(faces, b)).toBe(false);
  });

  test('нелегальная: незакрытая зачётная грань (пятёрка не покрыта) → false', () => {
    const b: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      // die-4 (пятёрка) не покрыта.
    ];
    expect(validateBreakdown(faces, b)).toBe(false);
  });

  test('нелегальная: ссылка на кость вне броска → false', () => {
    const b: Breakdown = [
      { kind: 'single', face: 1, die: dieId(0), score: singleScore(1)! },
      { kind: 'single', face: 1, die: dieId(1), score: singleScore(1)! },
      { kind: 'single', face: 1, die: dieId(2), score: singleScore(1)! },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: 'die-99', score: singleScore(5)! },
    ];
    expect(validateBreakdown(faces, b)).toBe(false);
  });

  test('нелегальная: очки экземпляра не из реестра → false', () => {
    const b: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] + 1 },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    expect(validateBreakdown(faces, b)).toBe(false);
  });

  test('размеры групп: Роял 5 / Каре 4 / Сет 3 (условия типов §1)', () => {
    const royal: Face[] = [1, 1, 1, 1, 1];
    expect(validateBreakdown(royal, [
      { kind: 'combo', combo: 'royal', dice: royal.map((_, i) => dieId(i)), score: registry.tables.combo_scores.royal[1] },
    ])).toBe(true);
    // Роял из 4 костей — неверный размер.
    expect(validateBreakdown([1, 1, 1, 1, 5], [
      { kind: 'combo', combo: 'royal', dice: [dieId(0), dieId(1), dieId(2), dieId(3)], score: registry.tables.combo_scores.royal[1] },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ])).toBe(false);
    const quad: Face[] = [5, 5, 5, 5, 1];
    expect(validateBreakdown(quad, [
      { kind: 'combo', combo: 'quad', dice: [dieId(0), dieId(1), dieId(2), dieId(3)], score: registry.tables.combo_scores.quad[5] },
      { kind: 'single', face: 1, die: dieId(4), score: singleScore(1)! },
    ])).toBe(true);
    // Каре из 3 костей — неверный размер.
    expect(validateBreakdown(quad, [
      { kind: 'combo', combo: 'quad', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.quad[5] },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 1, die: dieId(4), score: singleScore(1)! },
    ])).toBe(false);
  });

  test('незачётные грани могут образовывать комбинацию (Сет двоек §1), но не одиночные', () => {
    const withTwos: Face[] = [2, 2, 2, 1, 5];
    expect(validateBreakdown(withTwos, [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[2] },
      { kind: 'single', face: 1, die: dieId(3), score: singleScore(1)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ])).toBe(true);
  });

  test('стрит только при всех dice_count и точном составе (Малый/Большой)', () => {
    const small: Face[] = [1, 2, 3, 4, 5];
    expect(validateBreakdown(small, [
      { kind: 'combo', combo: 'small_straight', dice: small.map((_, i) => dieId(i)), score: registry.tables.combo_scores.small_straight },
    ])).toBe(true);
    const big: Face[] = [2, 3, 4, 5, 6];
    expect(validateBreakdown(big, [
      { kind: 'combo', combo: 'big_straight', dice: big.map((_, i) => dieId(i)), score: registry.tables.combo_scores.big_straight },
    ])).toBe(true);
    // Не-последовательность при 5 костях — стрит нелегален.
    expect(validateBreakdown([1, 2, 3, 4, 6], [
      { kind: 'combo', combo: 'small_straight', dice: [dieId(0), dieId(1), dieId(2), dieId(3), dieId(4)], score: registry.tables.combo_scores.small_straight },
    ])).toBe(false);
  });

  test('пустой набор → пустая разбивка легальна; авто-разбивка scoreRoll всегда легальна', () => {
    expect(validateBreakdown([], [])).toBe(true);
    for (const f of [[1, 1, 1, 5, 5], [2, 3, 4, 6, 6], [1, 2, 3, 4, 5], [5, 5, 5, 5, 1], [1, 5, 3, 3, 4]] as Face[][]) {
      expect(validateBreakdown(f, scoreRoll(f).breakdown)).toBe(true);
    }
  });

  test('чистота: вход не мутируется; повторный вызов идентичен', () => {
    const b = allSingles(faces);
    const facesBefore = structuredClone(faces);
    const bBefore = structuredClone(b);
    const first = validateBreakdown(faces, b);
    expect(faces).toEqual(facesBefore);
    expect(b).toEqual(bBefore);
    expect(validateBreakdown(faces, b)).toBe(first);
  });

  test('reducer GM_OVERRIDE с нелегальной разбивкой → reject referentially equal, RNG/журнал не меняются', () => {
    const state = acceptedWithTable(faces);
    const illegal: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 1, die: dieId(2), score: singleScore(1)! },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: illegal });
    assertReject(t, state);
  });

  test('мутация «принять двойное использование» → предикат падает (чувствительность); откат чист', async () => {
    const { mod, cleanup } = await loadValidateMutant([
      { from: 'if (idx === null || used[idx]) return false;', to: 'if (idx === null) return false;' },
    ]);
    try {
      const doubleUse: Breakdown = [
        { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
        { kind: 'single', face: 1, die: dieId(0), score: singleScore(1)! },
        { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
        { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
      ];
      // Мутант принимает двойное использование — инвариант AC-1 нарушен.
      expect(mod.validateBreakdown(faces, doubleUse)).toBe(true);
    } finally {
      cleanup();
    }
    // Реальный предикат отклоняет двойное использование.
    const doubleUse: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 1, die: dieId(0), score: singleScore(1)! },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    expect(validateBreakdown(faces, doubleUse)).toBe(false);
  });
});

// ─── AC-2: табличный тест §1 (1 1 1 5 5) ───

describe('story-003 AC-2: табличный тест §1 — авто 110, оверрайд «все одиночные» 40, «Сет+одиночные» 110', () => {
  const faces: Face[] = [1, 1, 1, 5, 5];

  test('авто-разбивка 110 (Сет 100 + две пятёрки 10); оверрайд «все одиночные» → 40', () => {
    const state = acceptedWithTable(faces);
    expect(scoreRoll(faces).total).toBe(110);
    const override = allSingles(faces);
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: override });
    assertAccept(t, state);
    expect(t.state.overrideBreakdown).toEqual(override);
    expect(breakdownTotal(effectiveBreakdown(t.state))).toBe(40);
    // Зачётность костей не изменилась (1/5 зачётные — свойство грани).
    expect(t.state.table.map(({ face }) => face)).toEqual(faces);
    expect(t.state.table.every((d) => isScoringFace(d.face))).toBe(true);
  });

  test('оверрайд «Сет + одиночные» — та же авто-разбивка 110', () => {
    const state = acceptedWithTable(faces);
    const setPlusSingles: Breakdown = [
      { kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: registry.tables.combo_scores.set[1] },
      { kind: 'single', face: 5, die: dieId(3), score: singleScore(5)! },
      { kind: 'single', face: 5, die: dieId(4), score: singleScore(5)! },
    ];
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: setPlusSingles });
    assertAccept(t, state);
    // Совпадает с авто → отмена/авто (overrideBreakdown=null), сумма 110.
    expect(breakdownTotal(effectiveBreakdown(t.state))).toBe(110);
    expect(t.state.overrideBreakdown ?? null).toBeNull();
  });

  test('оверрайд не меняет банк/обязательства/сгорание (зачётность от грани); банк до оценки не начислен', () => {
    const state = acceptedWithTable(faces);
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) });
    assertAccept(t, state);
    expect(t.state.bank).toBe(state.bank);
    expect(t.state.bank.current).toBe(0);
    expect(t.state.table).toBe(state.table);
    expect(t.state.phase).toBe('accepted');
  });

  test('мутация «оверрайд меняет зачётность» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: GM_OVERRIDE помечает незачётной зачётную грань стола (нарушение §1:
    // зачётность — свойство грани, оверрайд её не меняет).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'return { state: { ...state, overrideBreakdown: action.breakdown, journal }, rejected: null };',
        to: 'return { state: { ...state, overrideBreakdown: action.breakdown, journal, table: state.table.map((d, i) => i === 0 ? { ...d, face: 2 } : d) }, rejected: null };',
      },
    ]);
    try {
      const state = acceptedWithTable(faces);
      const t = mod.reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) });
      // Мутант изменил грань (зачётность) — инвариант AC-2 нарушен.
      expect(t.state.table[0].face).not.toBe(1);
    } finally {
      cleanup();
    }
    // Реальный reducer грани не меняет.
    const state = acceptedWithTable(faces);
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) });
    expect(t.state.table).toBe(state.table);
  });
});

// ─── AC-3: окно 'accepted' ───

describe('story-003 AC-3: GM_OVERRIDE только в фазе accepted; вне окна → reject без изменения state/RNG/журнала', () => {
  const faces: Face[] = [1, 1, 1, 5, 5];
  const legal = allSingles(faces);

  test('GM_OVERRIDE в accepted принят (легальная разбивка)', () => {
    const state = acceptedWithTable(faces);
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
    assertAccept(t, state);
    expect(t.state.phase).toBe('accepted');
  });

  test('GM_OVERRIDE в choice/roll (и всех прочих фазах) → reject с русской причиной', () => {
    for (const phase of ['setup', 'altar', 'roll', 'choice', 'node', 'lost'] as Phase[]) {
      const state = { ...acceptedWithTable(faces), phase };
      const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
      assertReject(t, state);
      expect(t.rejected).toContain('недоступно');
    }
  });

  test('после EVALUATE_ROLL (фаза choice) оверрайд недоступен', () => {
    const state = acceptedWithTable(faces);
    const evaluated = reduce(state, { type: 'EVALUATE_ROLL' });
    assertAccept(evaluated, state);
    expect(evaluated.state.phase).toBe('choice');
    const t = reduce(evaluated.state, { type: 'GM_OVERRIDE', breakdown: legal });
    assertReject(t, evaluated.state);
  });

  test('мутация «оверрайд после оценки» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: окно GM_OVERRIDE расширено на choice (после оценки).
    const { mod, cleanup } = await loadReducerMutant([
      { from: "GM_OVERRIDE: ['accepted'],", to: "GM_OVERRIDE: ['accepted', 'choice']," },
    ]);
    try {
      const state = { ...acceptedWithTable(faces), phase: 'choice' as Phase };
      const t = mod.reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
      // Мутант принимает оверрайд после оценки — инвариант AC-3 нарушен.
      expect(t.rejected).toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer отклоняет оверрайд в choice.
    const state = { ...acceptedWithTable(faces), phase: 'choice' as Phase };
    expect(reduce(state, { type: 'GM_OVERRIDE', breakdown: legal }).rejected).not.toBeNull();
  });
});

// ─── AC-4: отмена и журнал/replay ───

describe('story-003 AC-4: отмена повторным выбором авто до оценки; журнал/replay фиксируют выбор и отмену', () => {
  const faces: Face[] = [1, 1, 1, 5, 5];

  test('выбор оверрайда «все одиночные» (40), затем повторный выбор авто → авто 110', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    expect(breakdownTotal(effectiveBreakdown(overridden))).toBe(40);
    // Отмена: повторный выбор авто-разбивки (scoreRoll по фактическим граням).
    const auto = scoreRoll(faces).breakdown;
    const cancelled = reduce(overridden, { type: 'GM_OVERRIDE', breakdown: auto });
    assertAccept(cancelled, overridden);
    expect(cancelled.state.overrideBreakdown ?? null).toBeNull();
    expect(breakdownTotal(effectiveBreakdown(cancelled.state))).toBe(110);
  });

  test('журнал содержит записи выбора и отмены; хеш-цепочка растёт', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    const auto = scoreRoll(faces).breakdown;
    const cancelled = reduce(overridden, { type: 'GM_OVERRIDE', breakdown: auto }).state;
    const events = journalEvents(cancelled.journal);
    const overrideEvents = events.filter((e) => e.type === 'GM_OVERRIDE');
    expect(overrideEvents.length).toBe(2);
    expect(overrideEvents.some((e) => /отмена|автоматическ/i.test(e.text))).toBe(true);
    expect(cancelled.journal.length).toBe(state.journal.length + 2);
    expect(cancelled.journal.hash).not.toBe(state.journal.hash);
  });

  test('replay воспроизводит выбор и отмену (хеш-цепочка журнала совпадает); запись сериализуема', () => {
    const initAction: Action = { type: 'INIT_RUN', players: 1, classes: ['knight'], seed: SEED, initiative: ['char-a'] };
    const afterInit = reduce(makeState('setup'), initAction).state;
    // Roll-фикстура: переход altar→roll DEFERRED Core turn-machine (конвенция
    // replay_roundtrip); стол пуст → покрытие ENTER_FACES — вся рука dice_count.
    const rollFixture: RunState = { ...afterInit, phase: 'roll' };
    const entered = reduce(rollFixture, { type: 'ENTER_FACES', faces: Object.fromEntries(faces.map((f, i) => [`hand-${i}`, f])) }).state;
    // Разбивки ссылаются на фактические идентификаторы стола (hand-N после ENTER_FACES).
    const tableSingles: Breakdown = entered.table.flatMap((d) => {
      const s = singleScore(d.face);
      return s === undefined ? [] : [{ kind: 'single' as const, face: d.face, die: d.id, score: s }];
    });
    const tableAuto: Breakdown = scoreRoll(entered.table.map(({ face }) => face)).breakdown.map((e) =>
      e.kind === 'single'
        ? { ...e, die: entered.table[Number(e.die.slice('die-'.length))].id }
        : { ...e, dice: e.dice.map((id) => entered.table[Number(id.slice('die-'.length))].id) },
    );
    const overrideActions: Action[] = [
      { type: 'GM_OVERRIDE', breakdown: tableSingles },
      { type: 'GM_OVERRIDE', breakdown: tableAuto },
    ];
    // Прямая цепочка от roll-фикстуры: ENTER_FACES → выбор оверрайда → отмена авто.
    let direct = entered;
    for (const a of overrideActions) direct = reduce(direct, a).state;
    expect(direct.overrideBreakdown ?? null).toBeNull();
    expect(breakdownTotal(effectiveBreakdown(direct))).toBe(110);
    const events = journalEvents(direct.journal).filter((e) => e.type === 'GM_OVERRIDE');
    expect(events.length).toBe(2);
    // Запись (INIT_RUN + ENTER_FACES + выбор/отмена) сериализуема, round-trip без потерь.
    const enterAction: Action = { type: 'ENTER_FACES', faces: Object.fromEntries(faces.map((f, i) => [`hand-${i}`, f])) };
    const record = serializeRun(afterInit, [initAction, enterAction, ...overrideActions]);
    const round = JSON.parse(JSON.stringify(record)) as typeof record;
    expect(round.actions).toEqual(record.actions);
    expect(round.actions[3]).toEqual(record.actions[3]); // GM_OVERRIDE breakdown
    // replay достижимой части (INIT_RUN) от blank → ok, эталон шага 0 совпадает.
    const initRecord = serializeRun(afterInit, [initAction]);
    const initResult = replay(initRecord);
    expect(initResult.ok).toBe(true);
    expect(initResult.final).toEqual(afterInit);
    // Два независимых прогона одной последовательности → идентичный журнал (replay-принцип).
    let direct2 = entered;
    for (const a of overrideActions) direct2 = reduce(direct2, a).state;
    expect(journalsEqual(direct.journal, direct2.journal)).toBe(true);
    expect(direct.journal.hash).toBe(direct2.journal.hash);
    expect(direct).toEqual(direct2);
  });

  test('пересчёта задним числом нет: банк до оценки не начислен; отмена после оценки невозможна', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    expect(overridden.bank.current).toBe(0);
    const evaluated = reduce(overridden, { type: 'EVALUATE_ROLL' }).state;
    const t = reduce(evaluated, { type: 'GM_OVERRIDE', breakdown: scoreRoll(faces).breakdown });
    assertReject(t, evaluated);
  });
});

// ─── AC-5: инвалидация при замене грани ───

describe('story-003 AC-5: замена грани (FISHING_ROD/CHEAT_FACE) инвалидирует оверрайд → авто новых граней + журнал', () => {
  const faces: Face[] = [1, 1, 1, 5, 5];

  test('CHEAT_FACE меняет грань → оверрайд инвалидирован, авто новых граней, журнал фиксирует', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    expect(overridden.overrideBreakdown).not.toBeNull();
    // Замена грани die-4 (пятёрка) на единицу → новые грани 1,1,1,5,1.
    const t = reduce(overridden, { type: 'CHEAT_FACE', die: dieId(4), face: 1 });
    assertAccept(t, overridden);
    expect(t.state.overrideBreakdown ?? null).toBeNull();
    const newFaces = t.state.table.map(({ face }) => face);
    expect(newFaces).toEqual([1, 1, 1, 5, 1]);
    expect(effectiveBreakdown(t.state)).toEqual(scoreRoll(newFaces).breakdown);
    const events = journalEvents(t.state.journal);
    expect(events.some((e) => e.type === 'CHEAT_FACE' && /инвалидирован/i.test(e.text))).toBe(true);
  });

  test('FISHING_ROD (история врага) меняет грань → оверрайд инвалидирован + журнал', () => {
    const state = acceptedWithTable(faces, {
      battle: {
        enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
        location: 'glade',
        charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
        enemyDiceHistory: [3, 6],
        knightFirstRoll: {},
      },
    });
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    // Замена грани die-0 (единица) на грань врага 3 → новые грани 3,1,1,5,5.
    const t = reduce(overridden, { type: 'FISHING_ROD', target: dieId(0), source: { index: 0 } });
    assertAccept(t, overridden);
    expect(t.state.overrideBreakdown ?? null).toBeNull();
    const newFaces = t.state.table.map(({ face }) => face);
    expect(newFaces).toEqual([3, 1, 1, 5, 5]);
    expect(effectiveBreakdown(t.state)).toEqual(scoreRoll(newFaces).breakdown);
    expect(journalEvents(t.state.journal).some((e) => e.type === 'FISHING_ROD' && /инвалидирован/i.test(e.text))).toBe(true);
  });

  test('замена на ту же грань — оверрайд остаётся валидным (грани не изменились)', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    const t = reduce(overridden, { type: 'CHEAT_FACE', die: dieId(4), face: 5 });
    assertAccept(t, overridden);
    expect(t.state.overrideBreakdown).toEqual(overridden.overrideBreakdown);
    expect(t.state.table.map(({ face }) => face)).toEqual(faces);
    expect(journalEvents(t.state.journal).some((e) => /инвалидирован/i.test(e.text))).toBe(false);
  });

  test('повторный GM_OVERRIDE после замены требует новой validateBreakdown по новым граням', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    const replaced = reduce(overridden, { type: 'CHEAT_FACE', die: dieId(4), face: 1 }).state;
    const newFaces = replaced.table.map(({ face }) => face);
    // Старая разбивка (все одиночные 1,1,1,5,5) нелегальна для новых граней 1,1,1,5,1:
    // пятёрка die-4 стала единицей — ссылка face:5 не совпадает с фактической гранью.
    const stale = allSingles(faces);
    expect(validateBreakdown(newFaces, stale)).toBe(false);
    const reject = reduce(replaced, { type: 'GM_OVERRIDE', breakdown: stale });
    assertReject(reject, replaced);
    // Новая легальная разбивка по новым граням принимается.
    const fresh = allSingles(newFaces);
    const ok = reduce(replaced, { type: 'GM_OVERRIDE', breakdown: fresh });
    assertAccept(ok, replaced);
    expect(ok.state.overrideBreakdown).toEqual(fresh);
  });

  test('EVALUATE_ROLL идёт по фактическим граням после всех замен', () => {
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    const replaced = reduce(overridden, { type: 'CHEAT_FACE', die: dieId(4), face: 1 }).state;
    const evaluated = reduce(replaced, { type: 'EVALUATE_ROLL' });
    assertAccept(evaluated, replaced);
    expect(evaluated.state.phase).toBe('choice');
    expect(evaluated.state.table.map(({ face }) => face)).toEqual([1, 1, 1, 5, 1]);
  });

  test('мутация «оверрайд переживает замену грани» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: CHEAT_FACE не инвалидирует оверрайд (оставляет overrideBreakdown).
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'next = { ...next, overrideBreakdown: null };', to: 'next = { ...next };' },
    ]);
    try {
      const state = acceptedWithTable(faces);
      const overridden = mod.reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
      const t = mod.reduce(overridden, { type: 'CHEAT_FACE', die: dieId(4), face: 1 });
      // Мутант сохранил оверрайд после замены — инвариант AC-5 нарушен.
      expect(t.state.overrideBreakdown).not.toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer инвалидирует оверрайд.
    const state = acceptedWithTable(faces);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) }).state;
    const t = reduce(overridden, { type: 'CHEAT_FACE', die: dieId(4), face: 1 });
    expect(t.state.overrideBreakdown ?? null).toBeNull();
  });
});

// ─── Чистота/детерминизм и изоляция модуля ───

describe('story-003: чистота переходов, детерминизм, изоляция и data-driven модуля', () => {
  const faces: Face[] = [1, 1, 1, 5, 5];

  test('повторный reduce(state, GM_OVERRIDE) идентичен; вход не мутируется', () => {
    const state = acceptedWithTable(faces);
    const snapshot = JSON.stringify(state);
    const action: Action = { type: 'GM_OVERRIDE', breakdown: allSingles(faces) };
    const t1 = reduce(state, action);
    const t2 = reduce(state, action);
    expect(t1).toEqual(t2);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  test('overrideBreakdown сериализуем (JSON round-trip без потерь)', () => {
    const state = acceptedWithTable(faces);
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: allSingles(faces) });
    const restored = JSON.parse(JSON.stringify(t.state)) as RunState;
    expect(restored.overrideBreakdown).toEqual(t.state.overrideBreakdown);
    expect(restored).toEqual(t.state);
  });

  test('validate-breakdown.ts — 0 нарушений изоляции engine и 0 хардкода игровых значений', () => {
    expect(scanIsolation(readFileSync(validatePath, 'utf8'), 'scoring/validate-breakdown.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(validatePath, 'utf8'), 'src/engine/src/scoring/validate-breakdown.ts', gameValues)).toEqual([]);
  });

  test('reducer.ts — 0 нарушений изоляции engine и 0 хардкода (GM_OVERRIDE handler)', () => {
    expect(scanIsolation(readFileSync(reducerPath, 'utf8'), 'core/reducer.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(reducerPath, 'utf8'), 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
  });
});