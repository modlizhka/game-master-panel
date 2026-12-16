import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { reduce } from '../../../src/engine/src/core/reducer';
import { legalActions, rollPolicy } from '../../../src/engine/src/core/policy';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  Bank,
  BattleState,
  Breakdown,
  CharacterState,
  DieInstance,
  Face,
  LocationId,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import type { ItemId } from '../../../src/engine/src/data/registry';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { buildDamageContext, previewDamage } from '../../../src/engine/src/damage/damage-context';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import { recordDamageEvents } from '../../../src/engine/src/damage/damage-journal';
import { applyRecordReset } from '../../../src/engine/src/classes/enchant-transition';
import { desertVisibility } from '../../../src/engine/src/scoring/visibility';
import type { UpgradeLevels } from '../../../src/engine/src/damage/compute-damage';

// Story-007 (turn-machine): RECORD — урон банка, обнуление, сброс стола, конец хода.
// Канон design/RULES.md §3.4 п.1 («ЗАПИСАТЬ — урон врагу = текущий банк (с множителями,
// §4). Банк обнуляется, закреплённое обнуляется, стол сбрасывается. → КОНЕЦ ХОДА»), §4
// (порядок множителей; поэкземплярная прокачка; пример Сет 100×2 + пятёрка 5 = 205),
// §12 E2 (Каменный остаётся до конца боя), §8.4 Q9 (раскрытие Пустыни при ЗАПИСИ),
// §3.7 (цепочка конца хода — предшественник здесь, endTurnChain — story-009);
// ADR-0002 (чистый детерминированный reducer; reject — тот же объект state),
// ADR-0007 (computeDamage/buildDamageContext — единственный расчёт; превью=факт;
// урон банком создаётся только при RECORD). Тест-кейсы — QA story-007 (AC-1..5).
//
// Границы скоупа: endTurnChain §3.7 (шаги Поджигание→атака→Шипы→…→инициатива) —
// story-009, здесь хвост — состояние-предшественник конца хода (фаза 'roll' по QA-
// фикстурам 001/002: «RECORD choice → roll»); величины мгновенных эффектов (Электризация
// classes-005, Ледяной/Магмовый — Feature dice-types) резолвятся РАСШИРЕНИЕМ единой
// сборки buildDamageContext владеющими stories, не отдельным прогоном в RECORD:
// второй расчёт запрещён control-manifest, превью=факт проверяется идентичностью
// единой сборки (AC-5). Сгорание закрепа — turn-machine-008.
//
// Все проверки детерминированы (seed-фикстуры, без Math.random/таймеров/DOM);
// мутации — во временных копиях os.tmpdir с откатом (rmSync, try/finally),
// конвенция lock/burn_tick.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const reducerReportPath = 'src/engine/src/core/reducer.ts';

// ─── Data-driven числа фикстур (ADR-0008: реестр, не литералы) ───

/** Сет единиц (очки §1). */
const SET_ONES_SCORE = registry.tables.combo_scores.set[1];

/** Одиночная пятёрка (очки §1). */
const FIVE_SCORE = registry.tables.single_face_scores[5];

/** Множитель прокачки уровня 1 (§7: ×2) и уровня 2 (§7: ×3). */
const UPGRADE_X2 = registry.tables.upgrade_multipliers[1];
const UPGRADE_X3 = registry.tables.upgrade_multipliers[2];

/** Базовый HP врага фикстуры (§5 max_character_hp как размерная база). */
const HP = registry.constants.max_character_hp;

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/**
 * Поэкземплярный итог канона §3.4 п.1/§4 для фикстуры AC-1: Сет 100 × прокачка Сета
 * (уровень 1 → реестровый ×2) + одиночная пятёрка 5 × ×1 (шкала fives на нуле) —
 * 100·X2 + 5. Значение выводится из реестра, «205» в код не зашито.
 */
const CANON_TOTAL_1 = SET_ONES_SCORE * UPGRADE_X2 + FIVE_SCORE;

/** Смешанная прокачка (AC-1 edge): Сет ×2 + пятёрка по своей шкале ×3 (не весь банк ×k). */
const CANON_TOTAL_MIXED = SET_ONES_SCORE * UPGRADE_X2 + FIVE_SCORE * UPGRADE_X3;

// ─── Детерминированные фикстуры (конвенция story-001/005/006) ───

/** Blank-state + seeded-потоки, фаза по выбору. */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 без эффектов, если не переопределён). */
function die(id: string, face: Face, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id, face, type: 'normal', owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false, ...overrides,
  };
}

/** Персонаж партии (класс/уровень/инвентарь — по фикстуре). */
function character(id: string, cls: 'knight' | 'mage', inventory: readonly ItemId[] = []): CharacterState {
  return { id, class: cls, level: 0, hp: HP, calculatedHp: HP, debuffs: [], inventory };
}

/** Состояние боя: локация + HP врага (заряды — по умолчанию «не израсходованы»). */
function battle(location: LocationId, enemyHp = HP * 3): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: enemyHp, maxHp: enemyHp, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/** Снимок-разбивка Сет(100) + одиночная пятёрка(5) — банк 105 (QA AC-1). */
const BREAKDOWN_SET_FIVE: Breakdown = [
  { kind: 'combo', combo: 'set', dice: ['c1', 'c2', 'c3'], score: SET_ONES_SCORE },
  { kind: 'single', face: 5 as Face, die: 'c4', score: FIVE_SCORE },
];

/** Каре единиц (очки §1) — второй экземпляр для поэкземплярного разнесения шкал. */
const BREAKDOWN_QUAD: Breakdown = [
  { kind: 'combo', combo: 'quad', dice: ['c1', 'c2', 'c3', 'c4'], score: registry.tables.combo_scores.quad[1] },
];

/**
 * Точка выбора: `1,1,1,2,4` (Сет зачётных + 2 незачётных РАЗНЫХ граней, без Дубля —
 * §3.3 выбор; QA AC-1/AC-2/AC-3). Конструктор: банк/прокачка/бой/локация задаются явно.
 */
function choiceState(
  table: readonly DieInstance[],
  bank: Partial<Bank> = {},
  overrides: Partial<RunState> = {},
): RunState {
  return {
    ...makeState('choice'),
    active: 'char-a',
    initiative: ['char-a'],
    party: [character('char-a', 'mage')],
    battle: battle('glade'),
    floor: 1,
    bank: {
      current: SET_ONES_SCORE + FIVE_SCORE,
      locked: 0,
      lockedBreakdown: null,
      breakdown: BREAKDOWN_SET_FIVE,
      ...bank,
    },
    table,
    ...overrides,
  };
}

/** Стандартный стол точки выбора (2 незачётных разных граней, без Дубля). */
const CH_TABLE: readonly DieInstance[] = [
  die('c1', 1 as Face), die('c2', 1 as Face), die('c3', 1 as Face), die('c4', 5 as Face), die('c5', 2 as Face),
];

/** T3: три незачётных без Дубля → запись запрещена (§3.3). */
const T3_TABLE: readonly DieInstance[] = [
  die('t1', 1 as Face), die('t2', 2 as Face), die('t3', 3 as Face), die('t4', 4 as Face), die('t5', 5 as Face),
];

/** DBL: Дубль незачётных (2,2) → «Перебросить все», запись без Нумератора закрыта (§3.3/E1). */
const DBL_TABLE: readonly DieInstance[] = [
  die('d1', 1 as Face), die('d2', 2 as Face), die('d3', 2 as Face), die('d4', 5 as Face),
];

// ─── Утилиты журнала/проверок ───

/** События журнала (segments + tail, плоский порядок). */
function journalEvents(j: Journal): GameEvent[] {
  return [...j.segments.flat(), ...j.tail];
}

/** Русская причина отказа (непустая, с кириллицей вне UPPER_SNAKE). */
function assertRussianReason(reason: string | null): string {
  expect(reason, 'ожидалась непустая русская причина отказа').not.toBeNull();
  const text = reason as string;
  expect(text.trim().length).toBeGreaterThan(0);
  expect(/[а-яё]/.test(text)).toBe(true);
  expect(text.replace(/[A-Z_]/g, '').trim().length).toBeGreaterThan(0);
  return text;
}

/** Reject-контракт: тот же объект state (referentially equal), журнал/RNG не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  assertRussianReason(t.rejected);
  expect(t.state).toBe(before);
}

function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

/** Глубокая заморозка (контракт чистоты: обработчик не мутирует вход). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** Записи урона ЗАПИСИ (origin record → type damage-record). */
function recordEvents(j: Journal): GameEvent[] {
  return journalEvents(j).filter((e) => e.type === 'damage-record');
}

// ─── Мутационная загрузка reducer (os.tmpdir, откат rmSync; конвенция lock.test) ───

interface ReducerModule {
  reduce: (state: RunState, action: Parameters<typeof reduce>[1]) => Transition;
}

async function loadRecordMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-record-mutant-'));
  try {
    const deps = [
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
      ['enchant-transition', 'classes/enchant-transition.ts'],
      ['electrify-blood', 'classes/electrify-blood.ts'],
      ['knight', 'classes/knight.ts'],
      ['burn', 'classes/burn.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
      ['damage-context', 'damage/damage-context.ts'],
      ['damage-journal', 'damage/damage-journal.ts'],
      ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8');
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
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
      .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
      .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
      .replaceAll("from '../classes/knight'", "from './knight.mjs'")
      .replaceAll("from '../classes/burn'", "from './burn.mjs'")
      .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
      .replaceAll("from '../damage/damage-context'", "from './damage-context.mjs'")
      .replaceAll("from '../damage/damage-journal'", "from './damage-journal.mjs'")
      .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
      .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
      .replaceAll("from '../scoring/validate-breakdown'", "from './validate-breakdown.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
      const depFile = join(dir, `${name}.mjs`);
      const depSrc = readFileSync(depFile, 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './action'", "from './action.mjs'")
        .replaceAll("from './state'", "from './state.mjs'")
        .replaceAll("from './policy'", "from './policy.mjs'")
        .replaceAll("from '../core/state'", "from './state.mjs'")
        .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
        .replaceAll("from '../core/run'", "from './run.mjs'")
        .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
        .replaceAll("from '../core/rng'", "from './rng.mjs'")
        .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from '../core/policy'", "from './policy.mjs'")
        .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(depFile, depSrc, 'utf8');
    }
    const file = join(dir, 'record-reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт
    // невозможен; намеренная загрузка модуля-мутанта (конвенция story-003).
    // Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// Тело обработчика applyRecord — для статических сканов единственности расчёта.
function applyRecordSource(): string {
  const src = readFileSync(reducerPath, 'utf8');
  const start = src.indexOf('function applyRecord(');
  const end = src.indexOf('function applyEvaluateRoll(');
  if (start < 0 || end < 0) throw new Error('applyRecord не найден в reducer.ts');
  return src.slice(start, end);
}

// ─── AC-1: урон врагу = банк с множителями §4 (один computeDamage) ───

describe('story-007 AC-1: RECORD наносит врагу урон = банк с множителями §4', () => {
  test('канонический пример §4/§3.4: Сет 100 × прокачка Сета + пятёрка 5 → урон 205, HP 300→95', () => {
    const state = choiceState(CH_TABLE, {}, {
      upgrades: { ...ZERO_UPGRADES, set: 1 }, // уровень 1 → реестровый ×2 шкалы Сета
    });
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - CANON_TOTAL_1);
    // Прокачка Сета не трогает одиночную пятёрку: урон ≠ весь банк ×2 (105·2) и ≠ 105.
    expect(CANON_TOTAL_1).not.toBe(state.bank.current * UPGRADE_X2);
    expect(CANON_TOTAL_1).not.toBe(state.bank.current);
  });

  test('поэкземплярная прокачка (AC-1 edge): Сет ×2 + пятёрка ×3 → 205·… ≠ весь банк ×k', () => {
    const state = choiceState(CH_TABLE, {}, {
      upgrades: { ...ZERO_UPGRADES, set: 1, fives: 2 }, // ×2 и ×3 из реестра
    });
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - CANON_TOTAL_MIXED);
    // «множитель на весь банк» дал бы 105·2=210 или 105·3=315; смешанный итог иной.
    expect(CANON_TOTAL_MIXED).not.toBe(state.bank.current * UPGRADE_X2);
    expect(CANON_TOTAL_MIXED).not.toBe(state.bank.current * UPGRADE_X3);
  });

  test('журнал: отдельное событие на каждый экземпляр урона + русская строка «Запись результата»', () => {
    const state = choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } });
    const t = reduce(state, { type: 'RECORD' });
    const actionLine = journalEvents(t.state.journal).find((e) => e.type === 'RECORD');
    expect(actionLine?.text).toBe('Запись результата');
    const events = recordEvents(t.state.journal);
    expect(events.length).toBe(2); // Сет и пятёрка — раздельно, не одна сумма
    expect(events.reduce((sum, e) => sum + (e.params?.amount as number), 0)).toBe(CANON_TOTAL_1);
    // Итоги совпадают с computeDamage единой сборки (DamageResult — один источник).
    const fact = buildDamageContext(state);
    const expected = recordDamageEvents(previewDamage(state), fact.enemy);
    expect(events.map((e) => e.text)).toEqual(expected.map((e) => e.text));
  });

  test('полный поток: ROLL → EVALUATE_ROLL → RECORD бьёт накопленный банк без второй формулы', () => {
    // Стол `1,1,1,5,2` (Сет единиц + пятёрка, две незачётных разных граней):
    // EVALUATE_ROLL начисляет банк 105 фактической разбивкой, RECORD его сжигает.
    const table = [
      die('h1', 1 as Face), die('h2', 1 as Face), die('h3', 1 as Face),
      die('h4', 5 as Face), die('h5', 2 as Face),
    ];
    let state = choiceState(table, { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] }, {
      phase: 'accepted',
      upgrades: { ...ZERO_UPGRADES, set: 1 },
    });
    const evaluated = reduce(state, { type: 'EVALUATE_ROLL' });
    assertAccept(evaluated, state);
    expect(evaluated.rejected).toBeNull();
    expect(evaluated.state.phase).toBe('choice');
    expect(evaluated.state.bank.current).toBe(SET_ONES_SCORE + FIVE_SCORE);
    expect(recordEvents(evaluated.state.journal)).toEqual([]); // урон банком — не при оценке
    const hpBefore = evaluated.state.battle!.enemy.hp;
    const recorded = reduce(evaluated.state, { type: 'RECORD' });
    assertAccept(recorded, evaluated.state);
    expect(recorded.state.battle!.enemy.hp).toBe(hpBefore - CANON_TOTAL_1);
    expect(recorded.state.bank.current).toBe(0);
    expect(recorded.state.bank.breakdown).toEqual([]);
    state = recorded.state;
    expect(state.phase).toBe('roll');
  });

  test('без боя (battle null): урона нет, механика обнуления/сброса/фазы сохранена (конвенция EVALUATE_ROLL)', () => {
    const state = choiceState(CH_TABLE, {}, { battle: null });
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.battle).toBeNull();
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    expect(recordEvents(t.state.journal)).toEqual([]);
    expect(t.state.phase).toBe('roll');
  });
});

// ─── AC-2: обнуление обеих частей банка и сброс стола (кроме Каменного) ───

describe('story-007 AC-2: RECORD обнуляет банк/закреп и сбрасывает стол (Каменный — тот же экземпляр)', () => {
  test('банк current 200 / locked 100: обе части обнулены, снимок закрепа сброшен в null', () => {
    const lockedSnap: Breakdown = BREAKDOWN_QUAD.map((e) => ({ ...e }));
    const state = choiceState(CH_TABLE, {
      current: SET_ONES_SCORE * 2,
      locked: SET_ONES_SCORE,
      lockedBreakdown: lockedSnap,
    });
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    // Вход не мутирован: исходный снимок закрепа — тот же массив с теми же очками.
    expect(state.bank.locked).toBe(SET_ONES_SCORE);
    expect(state.bank.lockedBreakdown).toEqual(lockedSnap);
  });

  test('стол сброшен кроме Каменного: тот же экземпляр (id/слот/грань/enchant сохранены, E2)', () => {
    const stone = die('k-stone', 3 as Face, { type: 'stone', enchant: 'frozen', enchantOwner: 'char-a' });
    const table = [die('c1', 1 as Face), die('c2', 1 as Face), die('c3', 1 as Face, { enchant: 'burning' }), stone];
    const state = choiceState(table);
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.table).toHaveLength(1);
    expect(t.state.table[0]).toBe(stone); // та же ссылка (не копия)
    expect(t.state.table[0].face).toBe(3 as Face);
    expect(t.state.table[0].type).toBe('stone');
    expect(t.state.table[0].enchant).toBe('frozen');
    // Сброшенные кости ушли ВМЕСТЕ с зачарованиями (classes-007): на столе горящих нет.
    expect(t.state.table.every((d) => d.id !== 'c3')).toBe(true);
  });

  test('сброс стола совпадает с явным переходом applyRecordReset (единая функция, не побочная мутация)', () => {
    const stone = die('k-stone', 2 as Face, { type: 'stone' });
    const state = choiceState([die('c1', 1 as Face), stone]);
    const t = reduce(state, { type: 'RECORD' });
    expect(t.state.table).toEqual(applyRecordReset(state).table);
    // Стол только из Каменных — та же ссылка (applyRecordReset без аллокации).
    const onlyStone = choiceState([stone]);
    const t2 = reduce(onlyStone, { type: 'RECORD' });
    expect(t2.state.table).toBe(onlyStone.table);
  });

  test('пустой банк/стол (каркасное состояние): переход принят, аллокаций незажатых веток нет, HP врага цел', () => {
    const empty = { ...choiceState([], { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] }) };
    const hpBefore = empty.battle!.enemy.hp;
    const t = reduce(empty, { type: 'RECORD' });
    assertAccept(t, empty);
    // story-009 адаптация + story-010 (AC-4): цепочка заполняет enemyDiceHistory
    // фактическими гранями атаки (2д6 мирового RNG) — battle НОВАЯ ветка только
    // по этому полю; враг/заряды/локация — те же ссылки (цепочка их не тронула).
    expect(t.state.battle).not.toBe(empty.battle);
    expect(t.state.battle!.enemy).toBe(empty.battle!.enemy);
    expect(t.state.battle!.charges).toBe(empty.battle!.charges);
    expect(t.state.battle!.location).toBe(empty.battle!.location);
    expect(t.state.battle!.enemyDiceHistory).toHaveLength(empty.battle!.enemy.diceCount); // шаг 2 авто-канала
    expect(t.state.battle!.enemy.hp).toBe(hpBefore);
    expect(t.state.table).toBe(empty.table); // сброс нечего — та же ссылка (R2 цепочка не меняет)
    // story-009 (хвост endTurnChain §3.7): расчёт RECORD RNG не потребляет,
    // мировой поток двигает ШАГ 2 цепочки (атака врага, ADR-0006); поток
    // игрока — та же ссылка. Инварианты обнуления/стола/ссылок сохранены.
    expect(t.state.rng.playerRolls).toBe(empty.rng.playerRolls);
    expect(t.state.rng.world).not.toBe(empty.rng.world);
    // Активный жив (враг 300 HP, урон 2д6 ≤ HP-базы), партия — новая ветка hp.
    expect(t.state.party).not.toBe(empty.party);
    expect(t.state.party[0]!.hp).toBeLessThan(HP);
    expect(t.state.phase).toBe('roll');
  });
});

// ─── AC-3: конец хода (предшественник) и легальность записи ───

describe('story-007 AC-3: RECORD переходит к концу хода (предшественник §3.7/009) и gate легальности', () => {
  test('точка выбора: принят; фаза → конец хода (цепочка §3.7 завершена), активный/очередь сохранены', () => {
    const state = choiceState(CH_TABLE);
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.phase).toBe('roll'); // хвост endTurnChain §3.7 (009): ожидание броска следующего хода
    // story-009 адаптация хвоста: цепочка ЗАМЫКАЕТСЯ в этом же reduce — один
    // живой персонаж (коловращение) не двигает активного; мёртвых нет —
    // инициатива та же ссылка; очередь Кофе не тронута. Инварианты ссылок
    // сохранены; RNG: расчёт RECORD не потребляет потоки, мировой двигает
    // шаг 2 цепочки (атака врага — ADR-0006), поток игрока — та же ссылка.
    expect(t.state.active).toBe(state.active);
    expect(t.state.initiative).toBe(state.initiative);
    expect(t.state.coffeeQueue).toBe(state.coffeeQueue);
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    expect(t.state.rng.world).not.toBe(state.rng.world);
  });

  test('reject вне recordAllowed: 3–4 незачётных → русская причина, state/журнал/RNG referentially equal', () => {
    const state = choiceState(T3_TABLE);
    expect(rollPolicy(state).recordAllowed).toBe(false);
    expect(legalActions(state)).not.toContain('RECORD');
    const journalBefore = state.journal;
    const t = reduce(state, { type: 'RECORD' });
    assertReject(t, state);
    expect((t.rejected as string)).toContain('3–4');
    expect(t.state.journal).toBe(journalBefore);
    expect(t.state.bank).toBe(state.bank);
    expect(t.state.table).toBe(state.table);
  });

  test('Дубль без Нумератора: reject; с Нумератором у активного: принят (§3.3/E1)', () => {
    const plain = choiceState(DBL_TABLE);
    expect(rollPolicy(plain).isDouble).toBe(true);
    expect(rollPolicy(plain).recordAllowed).toBe(false);
    assertReject(reduce(plain, { type: 'RECORD' }), plain);
    const numerator = choiceState(DBL_TABLE, {}, {
      party: [character('char-a', 'mage', ['numerator'])],
    });
    expect(rollPolicy(numerator).recordAllowed).toBe(true);
    const t = reduce(numerator, { type: 'RECORD' });
    assertAccept(t, numerator);
    expect(t.state.phase).toBe('roll');
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
  });

  test('вне фазы choice отклонение ДО обработчика (LEGAL_PHASES): фаза roll — reject, state тот же', () => {
    const state = { ...choiceState(CH_TABLE), phase: 'roll' as Phase };
    const t = reduce(state, { type: 'RECORD' });
    assertReject(t, state);
  });
});

// ─── AC-4: Пустыня раскрывается при ЗАПИСИ; Электризация — граница единой сборки ───

describe('story-007 AC-4: раскрытие Пустыни при записи (Q9); мгновенные величины не получают второго расчёта', () => {
  test('Пустыня: до записи группа скрыта; после RECORD desertRevealed=true, разбивка/сумма раскрыты', () => {
    const state = choiceState(CH_TABLE, {}, { battle: battle('desert') });
    expect(state.desertRevealed).toBeUndefined();
    expect(desertVisibility(state).breakdownVisible).toBe(false);
    expect(desertVisibility(state).totalVisible).toBe(false);
    const preview = previewDamage(state);
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.desertRevealed).toBe(true);
    expect(desertVisibility(t.state).breakdownVisible).toBe(true);
    expect(desertVisibility(t.state).totalVisible).toBe(true);
    // §8.4/Q9: раскрытие — показ; расчёт видимости не меняет (тот же итог).
    expect(state.battle!.enemy.hp - t.state.battle!.enemy.hp).toBe(preview.total);
  });

  test('вне Пустыни поле раскрытия не заводится (ветка не тронута)', () => {
    const state = choiceState(CH_TABLE); // glade
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect('desertRevealed' in t.state).toBe(false);
    expect(desertVisibility(t.state).breakdownVisible).toBe(true);
  });

  test('Электризация при записи: RECORD НЕ вводит второй прогон — урон ровно единой сборки (граница classes-005)', () => {
    // Наэлектризованные кости на столе (величины — functions classes-005; резолв при
    // записи оркестрируется РАСШИРЕНИЕМ единой сборки buildDamageContext её владельцами,
    // не отдельным computeDamage в RECORD — control-manifest «второй расчёт» запрещён).
    const table: readonly DieInstance[] = [
      die('c1', 1 as Face, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('c2', 1 as Face, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('c3', 1 as Face),
      die('c4', 5 as Face),
      die('c5', 2 as Face),
    ];
    const state = choiceState(table, {}, { phase: 'accepted' });
    const evaluated = reduce(state, { type: 'EVALUATE_ROLL' });
    assertAccept(evaluated, state);
    const hpBefore = evaluated.state.battle!.enemy.hp;
    // При оценке/броске урона Электризацией «после банка» нет: RECORD — точка резолва.
    expect(recordEvents(evaluated.state.journal)).toEqual([]);
    const preview = previewDamage(evaluated.state);
    const t = reduce(evaluated.state, { type: 'RECORD' });
    assertAccept(t, evaluated.state);
    // Факт = ровно один расчёт единой сборки (instant пуст на Core-срезе 008;
    // любое второе слагаемое — расхождение с превью — ловится этим же равенством).
    expect(hpBefore - t.state.battle!.enemy.hp).toBe(preview.total);
    expect(recordEvents(t.state.journal).length).toBe(preview.instances.length);
  });
});

// ─── AC-5: превью = факт (один computeDamage/buildDamageContext) ───

describe('story-007 AC-5: previewDamage совпадает с фактом RECORD при неизменном состоянии', () => {
  test('фактический урон/события RECORD = computeDamage(buildDamageContext(state)) без splitDraw', () => {
    const state = choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } });
    const preview = previewDamage(state);
    const ctx = buildDamageContext(state);
    // Превью 008-канала и «факт» считаются одним computeDamage на одной сборке.
    expect(preview).toEqual(computeDamage(ctx));
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(hpBefore - t.state.battle!.enemy.hp).toBe(preview.total);
    const expectedEvents = recordDamageEvents(preview, ctx.enemy);
    // appendEvent штамдует события hash-ем — сравнивается содержательный эквивалент.
    expect(recordEvents(t.state.journal).map(({ type, text, params }) => ({ type, text, params })))
      .toEqual(expectedEvents.map(({ type, text, params }) => ({ type, text, params })));
  });

  test('урон банком создаётся ТОЛЬКО при RECORD: бросок/оценка/закрепление не конвертируют банк в урон', () => {
    const state = choiceState(CH_TABLE, { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] }, { phase: 'roll' });
    const rolled = reduce(state, { type: 'ROLL' });
    assertAccept(rolled, state);
    expect(rolled.state.battle!.enemy.hp).toBe(HP * 3); // бросок урона не наносит
    expect(recordEvents(rolled.state.journal)).toEqual([]);
    const evaluated = reduce(rolled.state, { type: 'EVALUATE_ROLL' });
    assertAccept(evaluated, rolled.state);
    expect(evaluated.state.battle!.enemy.hp).toBe(HP * 3);
    expect(recordEvents(evaluated.state.journal)).toEqual([]); // урон записи — не при оценке
    expect(evaluated.state.bank.current).toBeGreaterThan(0); // банк начислен и жив
    const locked = reduce(evaluated.state, { type: 'LOCK' });
    if (locked.rejected === null) {
      expect(locked.state.battle!.enemy.hp).toBe(HP * 3); // LOCK закрепляет — урона нет (§3.4 п.3)
    } else {
      expect(locked.state).toBe(evaluated.state); // обязательство §3.3 — reject без изменений
    }
    // RECORD на точке выбора — единственное действие, создающее урон банком.
    const point = choiceState(CH_TABLE); // банк QA-фикстуры (105/разбивка)
    expect(legalActions(point)).toContain('RECORD');
    const preview = previewDamage(point);
    expect(preview.total).toBeGreaterThan(0);
    const recorded = reduce(point, { type: 'RECORD' });
    assertAccept(recorded, point);
    expect(point.battle!.enemy.hp - recorded.state.battle!.enemy.hp).toBe(preview.total);
    expect(recordEvents(recorded.state.journal).length).toBeGreaterThan(0);
  });

  // Единый расчёт в обработчике (статический скан тела applyRecord): ровно один
  // computeDamage, ровно одна сборка buildDamageContext, bank.current в арифметику
  // урона не входит («вторая формула»), запрещённых источников недетерминизма нет.
  test('скан applyRecord: один computeDamage/одна сборка, bank.current как урон — запрещён', () => {
    const body = applyRecordSource();
    const computeCalls = body.split('computeDamage(').length - 1;
    const ctxCalls = body.split('buildDamageContext(state)').length - 1;
    expect(computeCalls).toBe(1);
    expect(ctxCalls).toBe(1);
    expect(body).toContain('applyRecordReset(');
    expect(body).toContain('recordDamageEvents(');
    expect(body).toContain('ACTION_JOURNAL_TEXT[action.type]');
    expect(body).toContain('endTurnChain('); // story-009: хвост замкнут цепочкой §3.7 в этом же reduce
    expect(body).not.toContain('bank.current');
    expect(body).not.toContain('bank.breakdown'); // база — ctx (Bank.breakdown через сборку)
    expect(body).not.toMatch(/Math\.random|Date\.now|performance\.now|new Date/);
  });
});

// ─── Детерминизм, чистота входа, стабильность anchors ───

describe('story-007: детерминизм/чистота reducer.RECORD', () => {
  test('глубоко замороженный вход: повторный reduce идентичен, вход не мутирован, journal-хеш совпадает', () => {
    const state = deepFreeze(choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } }));
    const snapshot = JSON.stringify(state);
    const t1 = reduce(state, { type: 'RECORD' });
    const t2 = reduce(state, { type: 'RECORD' });
    expect(t1.rejected).toBeNull();
    expect(JSON.stringify(t1.state)).toBe(JSON.stringify(t2.state));
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    expect(t1.state.journal.length).toBe(t2.state.journal.length);
    expect(JSON.stringify(state)).toBe(snapshot); // вход не мутирован (deep-frozen гарантирован и проверен)
  });

  test('RECORD не зависит от RNG-потоков: twin-состояние с другим сидом даёт тот же выход и хеш', () => {
    // story-009 адаптация: расчёт записи (computeDamage) по-прежнему не
    // зависит от RNG — хвост endTurnChain двигает мировой поток только при
    // ЖИВОМ враге в бою (шаг 2 §3.7), поэтому twin-сверка «тот же выход при
    // другом сиде» выполняется вне боя: цепочка там не извлекает случайность
    // и не эмитирует событий (инварианты обнуления/стола/фазы сохранены).
    const state = choiceState(CH_TABLE, {}, { battle: null });
    const altStreams = createRngStreams(7);
    if (!altStreams.ok) throw new Error(altStreams.reason);
    const twin: RunState = { ...state, seed: 7, rng: altStreams.streams };
    const a = reduce(state, { type: 'RECORD' }).state;
    const b = reduce(twin, { type: 'RECORD' }).state;
    // Совпадение во всех ветках, кроме seed/rng (сами потоки не продвинуты):
    expect({ ...a, seed: 0, rng: null }).toEqual({ ...b, seed: 0, rng: null });
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.rng).toBe(state.rng);
    expect(b.rng).toBe(twin.rng);
  });

  test('anchors мутационной чувствительности соседних story сохранены в reducer.ts', () => {
    const src = readFileSync(reducerPath, 'utf8');
    expect(src).toContain("case 'RECORD':");
    expect(src).toContain("    case 'RECORD':\n    case 'REROLL':"); // якорь mutation burn_tick
    expect(src).toContain('const rejection = obligationRejection(state, action.type);'); // gate до диспетчера
    expect(src).toContain('function applyRecord(');
    expect(src).toContain('function applyReroll(');
    expect(src).toContain('function applyLock(');
    expect(src).toContain('function applyEvaluateRoll(');
    expect(src).toContain("RECORD: 'Запись результата'");
    expect(src).toContain("RECORD: 'roll',"); // NEXT_PHASE — каркасный хвост 009
  });
});

// ─── Мутационные проверки чувствительности (QA edge cases AC-1/AC-2/AC-3/AC-5) ───

describe('story-007: мутации обязаны делать соответствующие проверки красными (откат чист)', () => {
  test('мутация «урон без computeDamage (вторая формула: bank.current)» → AC-1/AC-5 падают', async () => {
    const { mod, cleanup } = await loadRecordMutant([
      {
        from: '  const result = computeDamage(ctx);',
        to: '  const result = { instances: [], total: state.bank.current };',
      },
    ]);
    try {
      const state = choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } });
      const hpBefore = state.battle!.enemy.hp;
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант бьёт суммой банка без множителей §4 (105 ≠ 205) — AC-1/AC-5 нарушены.
      expect(hpBefore - t.state.battle!.enemy.hp).toBe(state.bank.current);
      expect(hpBefore - t.state.battle!.enemy.hp).not.toBe(CANON_TOTAL_1);
      expect(recordEvents(t.state.journal)).toEqual([]); // поэкземплярного журнала нет
    } finally {
      cleanup();
    }
    const state = choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } });
    const t = reduce(state, { type: 'RECORD' });
    expect(state.battle!.enemy.hp - t.state.battle!.enemy.hp).toBe(CANON_TOTAL_1);
  });

  test('мутация «locked не обнулён» → AC-2 падает', async () => {
    const { mod, cleanup } = await loadRecordMutant([
      {
        from: '  const bank: Bank = { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] };',
        to: '  const bank: Bank = { current: 0, locked: state.bank.locked, lockedBreakdown: state.bank.lockedBreakdown, breakdown: [] };',
      },
    ]);
    try {
      const state = choiceState(CH_TABLE, { locked: SET_ONES_SCORE, lockedBreakdown: BREAKDOWN_QUAD });
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант оставляет закреплённую часть — §3.4 п.1 («закреплённое обнуляется») нарушен.
      expect(t.state.bank.locked).toBe(SET_ONES_SCORE);
      expect(t.state.bank.lockedBreakdown).not.toBeNull();
    } finally {
      cleanup();
    }
    const state = choiceState(CH_TABLE, { locked: SET_ONES_SCORE, lockedBreakdown: BREAKDOWN_QUAD });
    const t = reduce(state, { type: 'RECORD' });
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
  });

  test('мутация «Каменный удалён (полный сброс стола)» → AC-2 (E2) падает', async () => {
    const { mod, cleanup } = await loadRecordMutant([
      {
        from: '  next = applyRecordReset(next);',
        to: '  next = { ...next, table: [] };',
      },
    ]);
    try {
      const stone = die('k-stone', 2 as Face, { type: 'stone' });
      const state = choiceState([die('c1', 1 as Face), stone]);
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант сбрасывает Каменный — §12 E2 («остаётся до конца боя») нарушен.
      expect(t.state.table).toEqual([]);
    } finally {
      cleanup();
    }
    const stone = die('k-stone', 2 as Face, { type: 'stone' });
    const state = choiceState([die('c1', 1 as Face), stone]);
    const t = reduce(state, { type: 'RECORD' });
    expect(t.state.table).toEqual([stone]);
    expect(t.state.table[0]).toBe(stone);
  });

  test('мутация «нет перехода к концу хода» → AC-3 падает', async () => {
    // story-009: хвост RECORD замкнут вызовом endTurnChain (§3.7 в одном
    // reduce); мутант снимает цепочку — фаза остаётся choice, событий конца
    // хода нет («переход к концу хода» нарушен).
    const { mod, cleanup } = await loadRecordMutant([
      {
        from: '  return { state: endTurnChain(chainState, pendingFaces === null ? {} : { attackFaces: pendingFaces }).state, rejected: null };',
        to: '  return { state: chainState, rejected: null };',
      },
    ]);
    try {
      const state = choiceState(CH_TABLE);
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант оставляет фазу choice — RECORD не переводит к концу хода (§3.4 п.1).
      expect(t.state.phase).toBe('choice');
    } finally {
      cleanup();
    }
    const state = choiceState(CH_TABLE);
    expect(reduce(state, { type: 'RECORD' }).state.phase).toBe('roll');
  });

  test('мутация «второй расчёт расходится с превью» (обнуление прокачки в факте) → AC-5 падает', async () => {
    const { mod, cleanup } = await loadRecordMutant([
      {
        from: '  const result = computeDamage(ctx);',
        to: '  const result = computeDamage({ ...ctx, upgrades: { ...ctx.upgrades, set: 0 } });',
      },
    ]);
    try {
      const state = choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } });
      const preview = previewDamage(state);
      const hpBefore = state.battle!.enemy.hp;
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант считает не тот контекст, что превью: превью≠факт (ADR-0007 нарушен).
      expect(hpBefore - t.state.battle!.enemy.hp).not.toBe(preview.total);
    } finally {
      cleanup();
    }
    const state = choiceState(CH_TABLE, {}, { upgrades: { ...ZERO_UPGRADES, set: 1 } });
    const preview = previewDamage(state);
    const t = reduce(state, { type: 'RECORD' });
    expect(state.battle!.enemy.hp - t.state.battle!.enemy.hp).toBe(preview.total);
  });

  test('мутация «запись доступна при 3 незачётных» (gate снят) → AC-3 reject падает', async () => {
    const { mod, cleanup } = await loadRecordMutant([
      { from: '    if (policy.recordAllowed) return null;', to: '    return null;' },
    ]);
    try {
      const state = choiceState(T3_TABLE);
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант принимает запись вне точки выбора — §3.3/R2 нарушен (gate снят).
      expect(t.rejected).toBeNull();
    } finally {
      cleanup();
    }
    const state = choiceState(T3_TABLE);
    assertReject(reduce(state, { type: 'RECORD' }), state);
  });
});
