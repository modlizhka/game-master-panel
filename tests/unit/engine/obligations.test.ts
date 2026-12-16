import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { ACTION_TYPES } from '../../../src/engine/src/core/action';
import type { Action, ActionType } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { legalActions, rollPolicy, suggestions } from '../../../src/engine/src/core/policy';
import type { RollPolicy } from '../../../src/engine/src/core/policy';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  DieInstance,
  LocationId,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-001 (turn-machine): обязательства §3.3 — единый источник классификации
// rollPolicy(state) (obligation/isDouble/recordAllowed/choicePoint/requiredDice),
// gate RECORD/REROLL/LOCK в reducer через поля выхода (вторая классификация
// запрещена, control-manifest), Дубль E1 при любом числе костей, Нумератор (§3.3),
// отсутствие четвёртого действия точки выбора (R1), общий стол/банк (§2), русские
// причины reject и детерминизм (ADR-0002, TR-turn-machine-015).
//
// Канон: design/RULES.md §3.3 («выбора у игрока нет»: 3–4 незачётных → перебросить
// их; 0 незачётных / Дубль → «Перебросить все» всей доступной рукой без Каменного,
// банк сохраняется R3/§3.6; 1–2 без Дубля → точка выбора §3.4; запись только при
// 1–2 незачётных, Нумератор при Дубле; E2 — пример 1,1,1,2,2 с Каменным на 2),
// ADR-0002 (ревизии 2026-11-16/2026-11-20).
//
// Все проверки детерминированы (фикстуры, seed=42, без Math.random/таймеров/DOM);
// мутации — во временных копиях в os.tmpdir с откатом (rmSync, try/finally).
// Начисление банка/урона и оркестрация цикла (EVALUATE_ROLL/REROLL исходы §3.4) —
// story-004/005/007: здесь классификация, предикаты, gate и reject-контракт.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const policyPath = join(engineSrc, 'core', 'policy.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const actionPath = join(engineSrc, 'core', 'action.ts');
const thisTestPath = join(repoRoot, 'tests', 'unit', 'engine', 'obligations.test.ts');

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

/**
 * Запрещённое действие точки выбора (R1): удалено из игры. Токены собираются из
 * частей, чтобы сам тест не содержал запрещённый токен как quoted-литерал (скан
 * собственного исходника ниже дал бы ложное срабатывание — конвенция story-006/007).
 */
const FORBIDDEN_ACTION = ['PA', 'SS'].join('');
const FORBIDDEN_ACTION_CYR = ['П', 'А', 'С'].join('');

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (конвенция story-006/007). */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 без эффектов, если не переопределён). */
function die(id: string, face: number, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id,
    face,
    type: 'normal',
    owner: 'char-a',
    enchant: null,
    enchantOwner: null,
    iceCounter: 0,
    flooded: false,
    temporary: false,
    ...overrides,
  };
}

/** Персонаж партии с заданным инвентарём (Нумератор — артефакт реестра, §10). */
function character(id: string, cls: 'knight' | 'mage', inventory: readonly ItemId[]): CharacterState {
  return { id, class: cls, level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory };
}

/** Состояние боя в заданной локации (§8.4). */
function battle(location: LocationId): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Фикстура хода в точке проверки (§3.2 шаг 5 — фаза 'choice' после EVALUATE_ROLL):
 * партия без Нумератора по умолчанию (проверки «запись недоступна» не требуют
 * перезаписи инвентаря), общий банк партии 100/20 (§2 — верхний уровень RunState),
 * стол — аргумент (по умолчанию T3: faces 1..5 → 3 незачётные без Дубля).
 */
function fixture(table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState('choice');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b'],
    party: [character('char-a', 'knight', []), character('char-b', 'mage', [])],
    battle: battle('glade'),
    bank: { current: 100, locked: 20, lockedBreakdown: null, breakdown: [] },
    table,
    ...overrides,
  };
}

// Столы канонических строк §3.3 (зачётные одиночные грани — реестр 1/5, §1).
/** T3: 1,2,3,4,5 — ровно 3 незачётные (2,3,4), без Дубля → обязан перебросить их. */
const T3 = [die('d1', 1), die('d2', 2), die('d3', 3), die('d4', 4), die('d5', 5)];
/** T4: грани 1,2,3,4,6 — 4 незачётные (2,3,4,6) без Дубля → переброс незачётных. */
const T4 = [die('e1', 1), die('e2', 2), die('e3', 3), die('e4', 4), die('e5', 6)];
/** T0: 1,5,1 — все кости зачётные (0 незачётных) → «Перебросить все» (R3). */
const T0 = [die('s1', 1), die('s2', 5), die('s3', 1)];
/** CH1: 1,1,5,5,3 — одна незачётная, без Дубля → точка выбора (§3.4). */
const CH1 = [die('c1', 1), die('c2', 1), die('c3', 5), die('c4', 5), die('c5', 3)];
/** CH2: 1,1,5,2,4 — две незачётные РАЗНЫХ граней, без Дубля → точка выбора. */
const CH2 = [die('c1', 1), die('c2', 1), die('c3', 5), die('c4', 2), die('c5', 4)];
/** DBL2: 2,2 — Дубль при усечённой руке (2 кости, E1). */
const DBL2 = [die('p1', 2), die('p2', 2)];
/** DBL3: 1,2,2 — Дубль при 3 костях (E1). */
const DBL3 = [die('q1', 1), die('q2', 2), die('q3', 2)];
/** DBL4: 1,2,2,6 — Дубль при 4 костях (незачётные 2,2,6). */
const DBL4 = [die('r1', 1), die('r2', 2), die('r3', 2), die('r4', 6)];
/** DBL5: 1,2,2,5,6 — Дубль при полной руке (незачётные 2,2,6). */
const DBL5 = [die('t1', 1), die('t2', 2), die('t3', 2), die('t4', 5), die('t5', 6)];
/** DBLSTONE: канон E2 — 1,1,1,2,2 с Каменным на одной из двоек. */
const DBLSTONE = [
  die('n1', 1),
  die('n2', 1),
  die('n3', 1),
  die('n4', 2),
  die('n5', 2, { type: 'stone' }),
];
/** DBLFLOOD: 1,2,2 с затопленной двойкой (§8.4) — Дубль учитывает грань, состав — без неё. */
const DBLFLOOD = [die('f0', 1), die('f1', 2), die('f2', 2, { flooded: true })];

// ─── Проверочные помощники ───

/** Скан на запрещённое действие (R1): целое слово, оба написания (конвенция 006/007). */
function scanForbidden(source: string): boolean {
  return new RegExp(`\\b${FORBIDDEN_ACTION}\\b|${FORBIDDEN_ACTION_CYR}`).test(source);
}

/** Чистота policy (ADR-0002): state не мутирован, RNG не продвинут, повтор идентичен. */
function assertRollPolicyPure(state: RunState): RollPolicy {
  const before = structuredClone(state);
  const bankRef = state.bank;
  const tableRef = state.table;
  const policy = rollPolicy(state);
  expect(state).toEqual(before);
  expect(state.bank).toBe(bankRef); // обязательство не трогает банк (§2)
  expect(state.table).toBe(tableRef); // и стол
  expect(state.rng.world.state).toBe(before.rng.world.state);
  expect(state.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
  expect(rollPolicy(state)).toEqual(policy);
  return policy;
}

/** Три действия точки выбора §3.4/§3.5: окно choice ∩ предикаты rollPolicy. */
function choiceWindowActions(state: RunState): ActionType[] {
  const legal = legalActions(state);
  return (['RECORD', 'REROLL', 'LOCK'] as const).filter((t) => legal.includes(t));
}

/** Непустая русская причина отказа (TR-turn-machine-015). */
function assertRussianReason(reason: string | null): string {
  expect(reason).not.toBeNull();
  expect((reason as string).trim().length).toBeGreaterThan(0);
  expect(/[а-яё]/.test(reason as string)).toBe(true);
  // Кириллица есть не только в латинском идентификаторе действия.
  expect((reason as string).replace(/[A-Za-z0-9_§.,:;«\"'()\[\]-]/g, '').trim().length).toBeGreaterThan(0);
  return reason as string;
}

// ─── AC-1: таблица обязательств §3.3 — строка за строкой ───

describe('story-001 AC-1: таблица §3.3 — классификация, состав броска, доступность RECORD/REROLL/LOCK', () => {
  test('3 незачётные (T3): перебросить их; состав — только незачётные; RECORD/LOCK закрыты', () => {
    const state = fixture(T3);
    const policy = assertRollPolicyPure(state);
    expect(policy.obligation).toBe('reroll-unscoring');
    expect(policy.isDouble).toBe(false);
    expect(policy.choicePoint).toBe(false);
    expect(policy.recordAllowed).toBe(false);
    expect(policy.requiredDice).toEqual(['d2', 'd3', 'd4']);
    const legal = legalActions(state);
    expect(legal).not.toContain('RECORD');
    expect(legal).not.toContain('LOCK');
    expect(legal).toContain('REROLL'); // REROLL легален при любом обязательстве (§3.4 п.2)
    expect(choiceWindowActions(state)).toEqual(['REROLL']);
    assertRussianReason(reduce(state, { type: 'RECORD' }).rejected);
    assertRussianReason(reduce(state, { type: 'LOCK' }).rejected);
    expect(reduce(state, { type: 'REROLL' }).rejected).toBeNull();
  });

  test('4 незачётные (T4): перебросить их; состав — ровно незачётные; запись недоступна', () => {
    const state = fixture(T4);
    const policy = assertRollPolicyPure(state);
    expect(policy.obligation).toBe('reroll-unscoring');
    expect(policy.requiredDice).toEqual(['e2', 'e3', 'e4', 'e5']);
    expect(policy.recordAllowed).toBe(false);
    expect(legalActions(state)).not.toContain('RECORD');
    assertRussianReason(reduce(state, { type: 'RECORD' }).rejected);
  });

  test('0 незачётных (T0, все зачётные): «Перебросить все» — вся рука; банк не тронут', () => {
    const state = fixture(T0);
    const policy = assertRollPolicyPure(state);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.isDouble).toBe(false);
    expect(policy.choicePoint).toBe(false);
    expect(policy.recordAllowed).toBe(false);
    expect(policy.requiredDice).toEqual(['s1', 's2', 's3']); // вся доступная рука
    expect(state.bank).toEqual({ current: 100, locked: 20, lockedBreakdown: null, breakdown: [] }); // банк сохраняется (§3.3)
    expect(choiceWindowActions(state)).toEqual(['REROLL']);
    assertRussianReason(reduce(state, { type: 'RECORD' }).rejected);
    assertRussianReason(reduce(state, { type: 'LOCK' }).rejected);
  });

  test('Дубль при 2/3/4/5 костях (E1): «Перебросить все» всей доступной рукой', () => {
    for (const [table, expected] of [
      [DBL2, ['p1', 'p2']],
      [DBL3, ['q1', 'q2', 'q3']],
      [DBL4, ['r1', 'r2', 'r3', 'r4']],
      [DBL5, ['t1', 't2', 't3', 't4', 't5']],
    ] as const) {
      const state = fixture(table);
      const policy = assertRollPolicyPure(state);
      expect(policy.isDouble, `Дубль при ${table.length} костях`).toBe(true);
      expect(policy.obligation).toBe('reroll-all');
      expect(policy.choicePoint).toBe(false);
      expect(policy.requiredDice).toEqual(expected); // вся рука, банк сохраняется
      expect(state.bank.current).toBe(100);
      expect(legalActions(state)).not.toContain('RECORD'); // без Нумератора запись закрыта (§3.3)
      expect(legalActions(state)).not.toContain('LOCK');
      expect(legalActions(state)).toContain('REROLL');
    }
  });

  test('1 незачётная без Дубля (CH1): ТОЧКА ВЫБОРА — три действия', () => {
    const state = fixture(CH1);
    const policy = assertRollPolicyPure(state);
    expect(policy.obligation).toBe('choice');
    expect(policy.choicePoint).toBe(true);
    expect(policy.recordAllowed).toBe(true);
    expect(policy.requiredDice).toEqual(['c5']); // добровольный REROLL — незачётные
    expect(choiceWindowActions(state)).toEqual(['RECORD', 'REROLL', 'LOCK']);
  });

  test('2 незачётные разных граней (CH2): ТОЧКА ВЫБОРА — три действия', () => {
    const state = fixture(CH2);
    const policy = assertRollPolicyPure(state);
    expect(policy.isDouble).toBe(false);
    expect(policy.obligation).toBe('choice');
    expect(policy.requiredDice).toEqual(['c4', 'c5']);
    expect(choiceWindowActions(state)).toEqual(['RECORD', 'REROLL', 'LOCK']);
    // Поведенческие переходы (семантика фаз §3.4/§3.6 — оркестровка 004/007).
    // Story-005: REROLL CH2@seed42 даёт c4=1, c5=4 (часть зачётных) → возврат
    // в точку выбора §3.4 п.2 (исходы R4 — tests/unit/engine/reroll_outcomes).
    expect(reduce(state, { type: 'REROLL' }).state.phase).toBe('choice');
    expect(reduce(state, { type: 'LOCK' }).state.phase).toBe('choice');
    expect(reduce(state, { type: 'RECORD' }).state.phase).toBe('roll');
  });

  test('reducer и legalActions используют один предикат: отказ ⇔ отсутствие в наборе', () => {
    for (const table of [T3, T4, T0, DBL2, DBL5, DBLSTONE, CH1, CH2]) {
      const state = fixture(table);
      const policy = rollPolicy(state);
      for (const type of ['RECORD', 'REROLL', 'LOCK'] as const) {
        const inLegal = legalActions(state).includes(type);
        const accepted = reduce(state, { type }).rejected === null;
        expect(inLegal, `${type} @ ${table.length} костей, ob=${policy.obligation}`).toBe(accepted);
      }
    }
  });

  test('вне фазы choice обязательства не расширяют окно: окна LEGAL_PHASES сохранены', () => {
    for (const phase of ALL_PHASES.filter((p) => p !== 'choice')) {
      const state = fixture(T3, { phase });
      const legal = legalActions(state);
      expect(legal).not.toContain('RECORD');
      expect(legal).not.toContain('LOCK');
      expect(legal).not.toContain('REROLL');
    }
  });
});

// ─── AC-2: цикл R3 замыкается броском; возврата к проверке без броска нет ───

describe('story-001 AC-2: цикл при 0 незачётных (R3) — обязательный бросок замыкает проверку', () => {
  test('obligation не меняет фазу: policy — чистый предикат, возврат без действия невозможен', () => {
    const state = fixture(T0);
    const policy = rollPolicy(state);
    expect(policy.obligation).toBe('reroll-all');
    expect(state.phase).toBe('choice'); // предикат не двигает машину хода
    // Классификация детерминирована столом: повторный вызов — тот же выход;
    // «вернуться к проверке» означает повторить бросок, а не переиграть предикат.
    expect(rollPolicy(state)).toEqual(policy);
  });

  test('из обязательства единственный выход окна — REROLL→бросок; RECORD/LOCK держат phase', () => {
    const state = fixture(T0);
    expect(choiceWindowActions(state)).toEqual(['REROLL']);
    // Отклонённые действия не меняют фазу (referentially equal reject).
    expect(reduce(state, { type: 'RECORD' }).state.phase).toBe('choice');
    expect(reduce(state, { type: 'LOCK' }).state.phase).toBe('choice');
    // Story-005 (исходы R4 §3.4 п.2): принятый REROLL — это БРОСОК: поток
    // playerRolls продвинут, заменены (T0@seed42 → 1,4,2 — часть зачётных →
    // возврат в точку выбора). Проверка обязательств наступает только после
    // броска — возврата без него нет (R3): движение потока и есть замыкание
    // цикла; детерминизм исходов — tests/unit/engine/reroll_outcomes.test.ts.
    const rerolled = reduce(state, { type: 'REROLL' });
    expect(rerolled.rejected).toBeNull();
    expect(rerolled.state.rng.playerRolls).not.toBe(state.rng.playerRolls);
    expect(rerolled.state.table).not.toBe(state.table);
    expect(rerolled.state.phase).toBe('choice');
  });

  test('цикл R3: переброс замыкается броском; банк серии сохранён; выход в выбор/обязательство', () => {
    // Story-005 наполнил исход REROLL §3.4 п.2: каркасный цикл «стол неизменен»
    // заменён поведенческим — каждый переброс двигает playerRolls и меняет
    // грани; инварианты цикла (банк серии, закрытость записи при обязательстве,
    // выход в точку выбора после броска) сохранены ниже.
    const state = fixture(T0); // 1,5,1 — 0 незачётных: «Перебросить все»
    const bankAtStart = state.bank;
    expect(rollPolicy(state).obligation).toBe('reroll-all');
    expect(legalActions(state)).not.toContain('RECORD'); // запись при обязательстве закрыта
    const rerolled = reduce(state, { type: 'REROLL' }); // обязательный переброс всей руки
    // Цикл замыкается именно броском (R3): потоки продвинуты, грани заменены.
    expect(rerolled.state.rng.playerRolls).not.toBe(state.rng.playerRolls);
    expect(rerolled.state.table).not.toBe(state.table);
    expect(rerolled.state.bank).toBe(bankAtStart); // банк — общее поле, серия сохранена (§2/§3.3)
    expect(rerolled.state.bank.current).toBe(100);
    // Исход T0@seed42 (грани 1,4,2): часть зачётных → возврат в точку выбора;
    // классификация нового стола — выбор, запись доступна (ход продолжается).
    expect(rerolled.state.phase).toBe('choice');
    expect(rollPolicy(rerolled.state).obligation).toBe('choice');
    expect(reduce(rerolled.state, { type: 'RECORD' }).rejected).toBeNull();
    // Продолжение цикла без выхода в выбор (seed 20: переброс 5,1,5 — все
    // зачётные): возврат к проверке, обязательство висит, запись закрыта;
    // новый круг — снова бросок (поток продвинут дальше), банк жив.
    const s20 = createRngStreams(20);
    if (!s20.ok) throw new Error(s20.reason);
    const state20 = fixture(T0, { seed: 20, rng: s20.streams });
    const lap1 = reduce(state20, { type: 'REROLL' });
    expect(lap1.state.phase).toBe('choice');
    expect(rollPolicy(lap1.state).obligation).toBe('reroll-all');
    expect(legalActions(lap1.state)).not.toContain('RECORD');
    const lap2 = reduce(lap1.state, { type: 'REROLL' });
    expect(lap2.state.rng.playerRolls.state).not.toBe(lap1.state.rng.playerRolls.state);
    expect(lap2.state.bank).toBe(state20.bank);
  });

  test('состав обязательного переброса не сужается: reroll-all покрывает зачётные тоже', () => {
    const state = fixture(T0);
    const policy = rollPolicy(state);
    // «Перебросить все» — вся доступная рука: зачётные кости входят в состав
    // (s2 грань 5 — зачётная — в requiredDice), сужение до незачётных запрещено.
    expect(policy.requiredDice).toContain('s2');
    expect(policy.requiredDice).toEqual(['s1', 's2', 's3']);
  });
});

// ─── AC-3: Дубль при любом числе костей (E1), Каменный/затопление, усечённая рука ───

describe('story-001 AC-3: Дубль E1 при любом числе костей; Каменный в составе, но не в наборе; частичный ввод отклонён', () => {
  test('канон E2: 1,1,1,2,2 с Каменным на 2 — Дубль, переброс всей руки БЕЗ Каменного', () => {
    const state = fixture(DBLSTONE);
    const policy = assertRollPolicyPure(state);
    expect(policy.isDouble).toBe(true); // пара 2,2 учитывается даже с Каменным в паре
    expect(policy.obligation).toBe('reroll-all');
    // Каменный остаётся той же гранью (§12/E2) и не входит в покрытие.
    expect(policy.requiredDice).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect(policy.requiredDice).not.toContain('n5');
    expect(state.bank.current).toBe(100); // сумма предыдущих бросков остаётся в банке (§3.6)
  });

  test('затопленная кость: грань участвует в распознавании Дубля, в состав не входит', () => {
    const state = fixture(DBLFLOOD);
    const policy = rollPolicy(state);
    expect(policy.isDouble).toBe(true);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.requiredDice).toEqual(['f0', 'f1']);
    expect(policy.requiredDice).not.toContain('f2');
  });

  test('усечённая рука (Дубль при 2 костях): «Перебросить все» = обе кости', () => {
    const state = fixture(DBL2);
    const policy = rollPolicy(state);
    expect(policy.isDouble).toBe(true);
    expect(policy.requiredDice).toEqual(['p1', 'p2']);
    expect(legalActions(state)).toContain('REROLL');
    expect(legalActions(state)).not.toContain('RECORD');
  });

  test('подтверждение §3.6 (все зачётные) формирует обязательный бросок всей руки с банком', () => {
    // Достижение «все кости зачётные» после добора — та же строка таблицы:
    // reroll-all, банк сохраняется, запись закрыта до новой классификации.
    const state = fixture(T0, {
      table: [die('v1', 1), die('v2', 5), die('v3', 1), die('v4', 5), die('v5', 1)],
    });
    const policy = rollPolicy(state);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.requiredDice.length).toBe(5);
    expect(state.bank).toEqual({ current: 100, locked: 20, lockedBreakdown: null, breakdown: [] });
    expect(reduce(state, { type: 'RECORD' }).rejected).not.toBeNull();
  });

  test('частичный физический ввод отклоняется (gate Foundation 008, §1): фаза roll', () => {
    const state = fixture(T3, { phase: 'roll' });
    const required = rollPolicy(state).requiredDice;
    expect(required).toEqual(['d2', 'd3', 'd4']);
    const partial = { d2: 1, d3: 5 } as const; // без d4
    const t = reduce(state, { type: 'ENTER_FACES', faces: partial });
    assertRussianReason(t.rejected);
    expect(t.state).toBe(state);
    const tooMany = { d2: 1, d3: 5, d4: 6, d1: 1 } as const; // избыточный d1
    expect(reduce(state, { type: 'ENTER_FACES', faces: tooMany }).state).toBe(state);
    const full = Object.fromEntries(required.map((id) => [id, 1]));
    expect(reduce(state, { type: 'ENTER_FACES', faces: full }).rejected).toBeNull();
  });
});

// ─── AC-4: Нумератор (§3.3) ───

describe('story-001 AC-4: Нумератор снимает обязательство Дубля; остальные проверки не отменяет', () => {
  const withNumerator = (table: readonly DieInstance[]): RunState =>
    fixture(table, { party: [character('char-a', 'knight', ['numerator']), character('char-b', 'mage', [])] });

  test('Дубль + Нумератор у активного: RECORD доступен и принят; обязательный переброс снят', () => {
    const state = withNumerator(DBL5);
    const policy = assertRollPolicyPure(state);
    expect(policy.isDouble).toBe(true);
    expect(policy.artifacts).toContain('numerator');
    expect(policy.recordAllowed).toBe(true);
    expect(legalActions(state)).toContain('RECORD');
    const t = reduce(state, { type: 'RECORD' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('roll'); // переход-предшественник конца хода (цепочка §3.7 — 009)
    // turn-machine-007 (реализован): RECORD обнуляет обе части банка §3.4 п.1
    // (фикстура current 100 / locked 20 → нули; breakdown/lockedBreakdown — null/[]).
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    // Но LOCK остаётся закрытым: точка выбора не наступала (§3.3 — снято только
    // обязательство записи, не вся проверка).
    expect(legalActions(state)).not.toContain('LOCK');
    expect(reduce(state, { type: 'LOCK' }).rejected).not.toBeNull();
  });

  test('Дубль без Нумератора: RECORD запрещён и отклонён', () => {
    const state = fixture(DBL5); // party без Нумератора
    expect(rollPolicy(state).recordAllowed).toBe(false);
    expect(legalActions(state)).not.toContain('RECORD');
    assertRussianReason(reduce(state, { type: 'RECORD' }).rejected);
  });

  test('Нумератор не у активного (char-b): предикат смотрит inventory активного персонажа', () => {
    const state = fixture(DBL5, {
      active: 'char-a',
      party: [character('char-a', 'knight', []), character('char-b', 'mage', ['numerator'])],
    });
    expect(rollPolicy(state).artifacts).toEqual([]);
    expect(rollPolicy(state).recordAllowed).toBe(false);
    expect(reduce(state, { type: 'RECORD' }).rejected).not.toBeNull();
  });

  test('3 незачётные + Нумератор: запись недоступна даже с ним (не отменяет остальные проверки)', () => {
    const state = withNumerator(T3);
    const policy = rollPolicy(state);
    expect(policy.isDouble).toBe(false);
    expect(policy.recordAllowed).toBe(false);
    expect(legalActions(state)).not.toContain('RECORD');
    const t = reduce(state, { type: 'RECORD' });
    assertRussianReason(t.rejected);
    expect(t.state).toBe(state);
  });

  test('точка выбора не требует Нумератора: RECORD и без него (§3.4)', () => {
    const state = fixture(CH2); // party без Нумератора
    expect(rollPolicy(state).recordAllowed).toBe(true);
    expect(reduce(state, { type: 'RECORD' }).rejected).toBeNull();
  });
});

// ─── AC-5: четвёртое действие точки выбора отсутствует (R1) ───

describe('story-001 AC-5: четвёртое действие отсутствует — legalActions никогда не возвращает его', () => {
  test('исходники движка свободны от запрещённого токена (оба написания)', () => {
    expect(scanForbidden(readFileSync(policyPath, 'utf8'))).toBe(false);
    expect(scanForbidden(readFileSync(reducerPath, 'utf8'))).toBe(false);
    expect(scanForbidden(readFileSync(actionPath, 'utf8'))).toBe(false);
    expect(scanForbidden(readFileSync(thisTestPath, 'utf8'))).toBe(false);
  });

  test('union и legalActions/suggestions: ни одного возврата четвёртого действия', () => {
    expect(ACTION_TYPES).not.toContain(FORBIDDEN_ACTION);
    const states: RunState[] = [];
    for (const phase of ALL_PHASES) {
      states.push(makeState(phase), fixture(T3, { phase }), fixture(CH2, { phase }), fixture(T0, { phase }), fixture(DBL5, { phase }));
    }
    for (const state of states) {
      const legal = legalActions(state);
      expect(legal).not.toContain(FORBIDDEN_ACTION);
      for (const type of legal) expect(ACTION_TYPES).toContain(type);
      expect(new Set(legal).size).toBe(legal.length);
      for (const s of suggestions(state)) expect(ACTION_TYPES).toContain(s.action);
    }
  });

  test('точка выбора — ровно три действия; обязательство оставляет только REROLL', () => {
    expect(choiceWindowActions(fixture(CH2))).toEqual(['RECORD', 'REROLL', 'LOCK']);
    expect(choiceWindowActions(fixture(T3))).toEqual(['REROLL']);
    expect(choiceWindowActions(fixture(T0))).toEqual(['REROLL']);
    expect(choiceWindowActions(fixture(DBL5))).toEqual(['REROLL']);
  });

  test('недоступное действие отклоняется русской причиной без изменения состояния', () => {
    const state = fixture(T3);
    const t = reduce(state, { type: 'RECORD' });
    assertRussianReason(t.rejected);
    expect(t.state).toBe(state);
  });
});

// ─── AC-6: общий стол и банк (§2) ───

describe('story-001 AC-6: стол и банк — общие поля партии; смена активного ничего не обнуляет', () => {
  test('стол/банк — поля верхнего уровня RunState (не персонажа)', () => {
    const state = fixture(T3);
    expect('bank' in state).toBe(true);
    expect('table' in state).toBe(true);
    for (const c of state.party) {
      expect('bank' in c).toBe(false);
      expect('table' in c).toBe(false);
    }
  });

  test('смена активного не меняет requiredDice/obligation/bank (владельцы костей разные)', () => {
    const mixed = [
      die('m1', 1, { owner: 'char-a' }),
      die('m2', 2, { owner: 'char-b' }),
      die('m3', 4, { owner: 'char-b' }),
      die('m4', 5, { owner: 'char-a' }),
      die('m5', 3, { owner: 'char-a' }),
    ]; // незачётные 2,4,3 — без Дубля → точка выбора; владение смешанное
    const stateA = fixture(mixed, { active: 'char-a' });
    const stateB = fixture(mixed, { active: 'char-b' });
    const policyA = rollPolicy(stateA);
    const policyB = rollPolicy(stateB);
    expect(policyA.requiredDice).toEqual(['m2', 'm3', 'm5']); // весь стол, не «рука char-a»
    expect(policyB.requiredDice).toEqual(policyA.requiredDice);
    expect(policyB.obligation).toBe(policyA.obligation);
    expect(policyB.isDouble).toBe(policyA.isDouble);
    expect(stateB.bank).toEqual(stateA.bank); // банк не обнулён сменой активного
    // Обязательство reroll-all тоже не зависит от владельца (вся доступная рука).
    const allScoring = [die('g1', 1, { owner: 'char-a' }), die('g2', 5, { owner: 'char-b' })];
    expect(rollPolicy(fixture(allScoring, { active: 'char-b' })).requiredDice).toEqual(['g1', 'g2']);
  });

  test('продолжение хода другим персонажем: предикаты и банк идентичны', () => {
    const state = fixture(T3);
    const continued = { ...state, active: 'char-b', initiative: ['char-b', 'char-a'] };
    expect(rollPolicy(continued).obligation).toBe('reroll-unscoring');
    expect(rollPolicy(continued).requiredDice).toEqual(rollPolicy(state).requiredDice);
    expect(continued.bank.current).toBe(100);
    expect(continued.table).toBe(state.table); // тот же общий стол (§2)
  });

  test('RECORD обнуляет банк (канон 007 реализован); смена активного — нет (§2)', () => {
    const state = fixture(CH2);
    const switched = { ...state, active: 'char-b' };
    expect(switched.bank.current).toBe(100); // общий банк партии: смена активного не трогает (§2)
    const recorded = reduce(state, { type: 'RECORD' });
    expect(recorded.rejected).toBeNull();
    // turn-machine-007: ЗАПИСЬ §3.4 п.1 обнуляет текущую И закреплённую части.
    expect(recorded.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
  });
});

// ─── AC-7: русские причины reject, referential equality, детерминизм ───

describe('story-001 AC-7: reject — русская причина, тот же объект state, детерминизм (state, action)', () => {
  const rejectCases: Array<{ title: string; state: RunState; action: Action }> = [
    { title: 'RECORD при 3 незачётных', state: fixture(T3), action: { type: 'RECORD' } },
    { title: 'RECORD при 4 незачётных', state: fixture(T4), action: { type: 'RECORD' } },
    { title: 'RECORD при 0 незачётных (все зачётные)', state: fixture(T0), action: { type: 'RECORD' } },
    { title: 'RECORD при Дубле без Нумератора', state: fixture(DBL5), action: { type: 'RECORD' } },
    { title: 'RECORD при Дубле 3 костей', state: fixture(DBL3), action: { type: 'RECORD' } },
    { title: 'LOCK при 3 незачётных', state: fixture(T3), action: { type: 'LOCK' } },
    { title: 'LOCK при 0 незачётных', state: fixture(T0), action: { type: 'LOCK' } },
    { title: 'LOCK при Дубле', state: fixture(DBL2), action: { type: 'LOCK' } },
  ];

  test('каждое отклонённое действие — непустая русская причина, без латинского монолога', () => {
    for (const { title, state, action } of rejectCases) {
      const t = reduce(state, action);
      const reason = assertRussianReason(t.rejected);
      expect(reason, title).not.toMatch(/^[A-Za-z]/); // начинается не с латиницы
      expect(reason, title).toMatch(/[а-яё]/);
    }
  });

  test('reject возвращает ТОТ ЖЕ объект state; RNG/журнал не тронуты', () => {
    for (const { title, state, action } of rejectCases) {
      const t = reduce(state, action);
      expect(t.state, title).toBe(state);
      expect(t.state.rng).toBe(state.rng);
      expect(t.state.journal).toBe(state.journal);
      expect(t.state.journal.length).toBe(state.journal.length);
      expect(t.state.journal.hash).toBe(state.journal.hash);
      expect(t.state.phase).toBe('choice');
    }
  });

  test('два прогона одной последовательности → идентичные state/журнал/причины', () => {
    const sequence: Action[] = [
      { type: 'RECORD' }, // reject: обязательство (3 незачётные)
      { type: 'LOCK' }, // reject: не точка выбора
      { type: 'REROLL' }, // choice → choice (story-005: часть зачётных → точка выбора)
      { type: 'EVALUATE_ROLL' }, // reject: вне окна 'accepted'
      { type: 'RECORD' }, // принят: новый стол 1–2 незачётные (классификация после броска)
    ];
    const run = (): { state: RunState; rejected: Array<string | null> } => {
      let state = fixture(T3);
      const rejected: Array<string | null> = [];
      for (const action of sequence) {
        const t = reduce(state, action);
        rejected.push(t.rejected);
        state = t.state;
      }
      return { state, rejected };
    };
    const a = run();
    const b = run();
    expect(a.rejected).toEqual(b.rejected);
    expect(a.state).toEqual(b.state);
    expect(a.state.journal.hash).toBe(b.state.journal.hash);
    expect(a.state.rng).toEqual(b.state.rng);
    // Повторный reduce одного входа — идентичный результат; вход не мутирован.
    const snap = JSON.stringify(fixture(T3));
    const t1 = reduce(fixture(T3), { type: 'RECORD' });
    const t2 = reduce(fixture(T3), { type: 'RECORD' });
    expect(t1.rejected).toBe(t2.rejected);
    expect(JSON.stringify(fixture(T3))).toBe(snap);
  });

  test('нет скрытых источников: policy/reducer не обращаются к часам/Глобальному RNG', () => {
    const sources = [readFileSync(policyPath, 'utf8'), readFileSync(reducerPath, 'utf8')];
    for (const src of sources) {
      const code = stripTypeScriptTypes(src, { mode: 'strip' })
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      expect(code).not.toMatch(/Math\.random|Date\.now|performance\.now|new Date|globalThis/);
    }
  });

  test('классификация не зависит от сида: одинаковые столы при разных rng → равные выходы', () => {
    const a = fixture(T3, { seed: 7, rng: (() => { const s = createRngStreams(7); if (!s.ok) throw new Error(s.reason); return s.streams; })() });
    const b = fixture(T3, { seed: 999, rng: (() => { const s = createRngStreams(999); if (!s.ok) throw new Error(s.reason); return s.streams; })() });
    expect(rollPolicy(a)).toEqual(rollPolicy(b));
    expect(legalActions(a)).toEqual(legalActions(b));
  });
});

// ─── Мутационная инфраструктура (откат через os.tmpdir) ───

type PolicyModule = {
  rollPolicy: typeof rollPolicy;
  legalActions: typeof legalActions;
  suggestions: typeof suggestions;
};

/** Загружает мутант policy.ts (конвенция story-007): замены обязаны найтись. */
async function loadPolicyMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: PolicyModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-obligations-policy-'));
  try {
    const deps = [
      ['action', 'core/action.ts'],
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
    let mutated = readFileSync(policyPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в policy.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from './action'", "from './action.mjs'")
      .replaceAll("from './state'", "from './state.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'policy-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    // Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as PolicyModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

type ReducerModule = { reduce: typeof reduce };

/** Загружает мутант reducer.ts (конвенция story-006): зависимости — .mjs-копии. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-obligations-reducer-'));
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
      ['electrify-blood', 'classes/electrify-blood.ts'],
      ['knight', 'classes/knight.ts'],
      ['burn', 'classes/burn.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
      ['damage-context', 'damage/damage-context.ts'],
      ['damage-journal', 'damage/damage-journal.ts'],
      ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
      ['enchant-transition', 'classes/enchant-transition.ts'],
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
      .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
      .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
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
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в
    // reducer_contract/policy_scaffold). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── Мутационные проверки чувствительности (QA Test Evidence, 7 кейсов) ───

describe('story-001 QA: мутации обязаны делать соответствующую проверку красной (основной код зелёный)', () => {
  test('мутация «запись при 3 незачётных» (gate RECORD снят) → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '    if (policy.recordAllowed) return null;', to: '    return null;' },
    ]);
    try {
      const state = fixture(T3);
      // Мутант принимает запись при обязательстве — инвариант §3.3 нарушен.
      expect(mod.reduce(state, { type: 'RECORD' }).rejected).toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer после отката: запись при обязательстве отклонена.
    expect(reduce(fixture(T3), { type: 'RECORD' }).rejected).not.toBeNull();
  });

  test('мутация «возврат к проверке без броска» (REROLL не двигает поток) → AC-2 падает; откат чист', async () => {
    // Story-005: каркасная фаза-метка заменена поведенческим applyReroll;
    // чувствительность «цикл R3 замыкается броском» проверяется мутацией
    // потребления playerRolls (без неё «переброс» не был бы броском).
    const { mod, cleanup } = await loadReducerMutant([
      { from: '    rolls = draw.stream;', to: '    // rolls = draw.stream;' },
    ]);
    try {
      const state = fixture(T0);
      const t = mod.reduce(state, { type: 'REROLL' });
      // Мутант возвращает к классификации, не продвинув поток: цикл R3
      // размыкается (бесконечная «проверка» без нового броска — запрещено ADR-0002/R3).
      expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    } finally {
      cleanup();
    }
    // Реальный reducer: переброс — бросок (поток продвинут), фаза — по исходу
    // R4 (T0@seed42: часть зачётных → точка выбора).
    const state = fixture(T0);
    const real = reduce(state, { type: 'REROLL' });
    expect(real.state.rng.playerRolls).not.toBe(state.rng.playerRolls);
    expect(real.state.phase).toBe('choice');
  });

  test('мутация «Дубль только при 5 костях» (E1 сужен) → AC-3 падает; откат чист', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      {
        from: '    if (unscoringFaces.has(die.face)) isDouble = true;',
        to: '    if (unscoringFaces.has(die.face) && state.table.length === 5) isDouble = true;',
      },
    ]);
    try {
      const state = fixture(DBL3); // 3 кости: 1,2,2 — Дубль по E1
      expect(rollPolicy(state).isDouble).toBe(true);
      // Мутант теряет Дубль на укороченном столе → obliged-переброс не «все».
      const mutant = mod.rollPolicy(state);
      expect(mutant.isDouble).toBe(false);
      expect(mutant.obligation).not.toBe('reroll-all');
    } finally {
      cleanup();
    }
    // Реальный policy после отката по-прежнему видит Дубль при 3 костях (E1).
    expect(rollPolicy(fixture(DBL3)).isDouble).toBe(true);
  });

  test('мутация «Нумератор отменяет все проверки» → AC-4 падает; откат чист', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      { from: 'isDouble && artifacts.includes(NUMERATOR_ITEM)', to: 'true' },
    ]);
    try {
      const state = fixture(T3, {
        party: [character('char-a', 'knight', ['numerator']), character('char-b', 'mage', [])],
      });
      // Мутант открывает запись при 3 незачётных — канон нарушен (§3.3).
      expect(mod.rollPolicy(state).recordAllowed).toBe(true);
      expect(mod.legalActions(state)).toContain('RECORD');
    } finally {
      cleanup();
    }
    const state = fixture(T3, {
      party: [character('char-a', 'knight', ['numerator']), character('char-b', 'mage', [])],
    });
    expect(rollPolicy(state).recordAllowed).toBe(false);
    expect(legalActions(state)).not.toContain('RECORD');
  });

  test('мутация «добавить четвёртое действие точки выбора» → AC-5 падает; откат чист', async () => {
    // Строка мутанта собирается из частей: собственный исходник теста остаётся
    // свободен от запрещённого литерала (самопроверка AC-5).
    const injection = '  return [...legal, ' + JSON.stringify(FORBIDDEN_ACTION) + ' as ActionType];';
    const { mod, cleanup } = await loadPolicyMutant([
      { from: '  return legal;', to: injection },
    ]);
    try {
      const legal = mod.legalActions(fixture(CH2));
      // Мутант вернул четвёртое действие — инвариант R1 нарушен.
      expect(legal).toContain(FORBIDDEN_ACTION);
    } finally {
      cleanup();
    }
    for (const phase of ALL_PHASES) {
      expect(legalActions(fixture(T3, { phase }))).not.toContain(FORBIDDEN_ACTION);
      expect(legalActions(makeState(phase))).not.toContain(FORBIDDEN_ACTION);
    }
  });

  test('мутация «каркасное действие обнуляет банк» → AC-6 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '        state: { ...state, phase: nextPhase, journal },',
        to: '        state: { ...state, phase: nextPhase, journal, bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] } },',
      },
    ]);
    try {
      // Story-007 (turn-machine) вывел RECORD из каркасной ветки (applyRecord),
      // story-010 вывел ENTER_ENEMY_FACES (applyEnemyFaces с gate состава),
      // поэтому каркасное действие с инвариантом §2 — USE_CONSUMABLE (choice):
      // мутант обнуляет общий банк принятым каркасным действием вне ЗАПИСИ.
      const state = fixture(CH2);
      const t = mod.reduce(state, { type: 'USE_CONSUMABLE', item: 'donut', target: 'char-a' });
      // Мутант обнуляет общий банк принятым каркасным действием — §2 нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state.bank.current).toBe(0);
    } finally {
      cleanup();
    }
    const state = fixture(CH2);
    // turn-machine-007 (реализован): RECORD — единственное действие точки выбора,
    // обнуляющее обе части банка (§3.4 п.1); каркасные действия — нет (§2).
    const record = reduce(state, { type: 'RECORD' });
    expect(record.rejected).toBeNull();
    expect(record.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    const scaffold = reduce(state, { type: 'USE_CONSUMABLE', item: 'donut', target: 'char-a' });
    expect(scaffold.rejected).toBeNull();
    expect(scaffold.state.bank).toBe(state.bank); // общий банк §2: каркасное действие не трогает
    // LOCK (поведенческий с story-006) тоже не обнуляет текущий банк: он только
    // закрепляет его снимком (§3.4 п.3) — инвариант §2 сохранён.
    const lock = reduce(state, { type: 'LOCK' });
    expect(lock.rejected).toBeNull();
    expect(lock.state.bank.current).toBe(100);
    expect(lock.state.bank.locked).toBe(100);
  });

  test('мутация «английская причина отказа» → AC-7 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: "      return 'Дубль на столе: обязателен переброс всей руки без Каменного; запись доступна только с Нумератором (§3.3)';",
        to: "      return 'Double on table: reroll the whole hand';",
      },
    ]);
    try {
      const state = fixture(DBL5);
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант вернул английскую причину — TR-turn-machine-015 нарушен.
      expect(t.rejected).not.toBeNull();
      expect(/[а-яё]/.test(t.rejected as string)).toBe(false);
    } finally {
      cleanup();
    }
    const t = reduce(fixture(DBL5), { type: 'RECORD' });
    assertRussianReason(t.rejected);
  });
});

