import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { reduce } from '../../../src/engine/src/core/reducer';
import { legalActions, rollPolicy, suggestions } from '../../../src/engine/src/core/policy';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, Breakdown, CharacterState, DieInstance, LocationId, Phase, RunState } from '../../../src/engine/src/core/state';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType, ItemId } from '../../../src/engine/src/data/registry';

// Story-008 (turn-machine): сгорание §3.5 — закреплённый урон, сохранение стола
// R2, Часы E8. Канон: design/RULES.md §3.5 («любой бросок без единой зачётной
// грани: урон в размере закреплённой части → обе части банка обнуляются → КОНЕЦ
// ХОДА»; [УТОЧНЕНО] Часы — владелец при 0 зачётных вместо сгорания перебрасывает
// ещё раз, 1 раз за бой, семантически = REROLL §3.4 п.2, зачарования
// переброшенных сбрасываются), §3.4 п.2/R4 (исход «ни одной зачётной среди
// переброшенных — банк сгорает»), §3.4 п.3/R5 (закреп наносится при любом
// сгорании), docs/OPEN_QUESTIONS.md R2 (стол сохраняется: следующий персонаж
// бросает только незачётные кости стола, §3.1), §8.4/Q9 (раскрытие Пустыни и
// при сгорании), ADR-0002 (детерминированный reducer) + ADR-0007 (один
// computeDamage на единой сборке — здесь locked-канал buildDamageContext).
//
// Триггер исполнения (решение по QA/AC story): предшественники story-004
// (0 зачётных → фаза 'accepted', outcome 'burnout' в журнале, банк жив) и
// story-005 (REROLL при 0 зачётных среди переброшенных) исполняются
// ПОВТОРНЫМ EVALUATE_ROLL по маркеру burnoutPending (last event outcome
// 'burnout'); CLOCK_REROLL перехватывает ДО исполнения в том же окне.
// Исполнение: закреплённый урон (один computeDamage, множители §4/прокачка
// TR-combo-006) → обе части банка в 0 → стол НЕ сбрасывается (R2) → хвост
// конца хода (фаза 'roll' как NEXT_PHASE.RECORD; endTurnChain §3.7 — 009);
// без закрепа — урон 0 без вызова computeDamage, единственная нулевая запись
// emptyBurnEvent (damage-order-009). Второго тика Поджигания/начисления
// банка/раскола при исполнении нет (control-manifest), RNG не потребляется.
//
// Все проверки детерминированы (seed-фикстуры, без Math.random/таймеров/DOM);
// мутации — во временных копиях в os.tmpdir с откатом (rmSync, try/finally).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');

// Домен граней д6 — реестр (тот же источник, что D6_* в reducer, ADR-0008).
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];
const SCORING_FACES = new Set(Object.keys(registry.tables.single_face_scores).map(Number));
const SET_SCORE = registry.tables.combo_scores.set[1]; // сет единиц — очки реестра
const SINGLE_FIVE = registry.tables.single_face_scores[5];
// Прокачка Сета уровень 1 — множитель из реестра (§7 шкалы; TR-combo-006:
// закреплённый снимок при сгорании получает поэкземплярные множители).
const SET_UPGRADE_L1 = registry.upgrades.set[1];
const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;
const ENEMY_HP = 300;

const ZERO_UPGRADES: Record<ComboType, number> = {
  ones: 0, fives: 0, set: 0, quad: 0, royal: 0, small_straight: 0, big_straight: 0,
};

// ─── Детерминированные фикстуры (конвенция story-004/005/006/007) ───

/** Начальное состояние с заданным сидом и фазой. */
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

/** Персонаж партии с заданным инвентарём. */
function character(id: string, cls: 'knight' | 'mage', inventory: readonly ItemId[]): CharacterState {
  return { id, class: cls, level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory };
}

/** Состояние боя: локация, HP врага, заряды свежие (clockRerollUsed=false). */
function battle(location: LocationId, enemyHp = ENEMY_HP, variant: string | null = null): BattleState {
  return {
    enemy: { monster: 'goblin', variant, hp: enemyHp, maxHp: enemyHp, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Фикстура окна «принят, не оценён» с броском без единой зачётной грани
 * (канон §1 `2 3 4 6 6 → 0`): банк current 300 / закреплённая часть 105
 * (Сет единиц 100 + одиночная пятёрка 5 — снимок story-006 формы), прокачка
 * Сета 1 → закреплённый урон через computeDamage = 100·×2 + 5 = 205 ≠ current
 * (урон ЗАКРЕПОМ, не банком). Активный — Маг char-a (мгновенного урона класса
 * нет), партия char-a/char-b; локации/враг варьируются overrides.
 */
function burnState(overrides: Partial<RunState> = {}, seed = 42): RunState {
  const base = makeState('accepted', seed);
  const burnoutTable = [die('d0', 2), die('d1', 3), die('d2', 4), die('d3', 6), die('d4', 6)];
  const lockedSnap: Breakdown = [
    { kind: 'combo', combo: 'set', dice: ['x0', 'x1', 'x2'], score: SET_SCORE },
    { kind: 'single', face: 5, die: 'x3', score: SINGLE_FIVE },
  ];
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b'],
    party: [character('char-a', 'mage', []), character('char-b', 'mage', [])],
    battle: battle('glade'),
    bank: { current: 300, locked: 105, lockedBreakdown: lockedSnap, breakdown: [] },
    upgrades: { ...ZERO_UPGRADES, set: 1 },
    floor: 1,
    table: burnoutTable,
    ...overrides,
  };
}

// ─── Оракулы ───

/** Оракул nextInt: n граней д6 из потока + конечный поток (паттерн story-005). */
function oracleDraws(stream: RngState, n: number): { faces: number[]; stream: RngState } {
  let s = stream;
  const faces: number[] = [];
  for (let i = 0; i < n; i++) {
    const draw = nextInt(s, D6_BOUND);
    s = draw.stream;
    faces.push(draw.value + D6_BASE);
  }
  return { faces, stream: s };
}

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (const seg of j.segments) out.push(...seg);
  out.push(...j.tail);
  return out;
}

/** Последнее событие журнала. */
function lastEvent(j: Journal): GameEvent {
  const events = journalEvents(j);
  const last = events[events.length - 1];
  if (last === undefined) throw new Error('Журнал пуст');
  return last;
}

/** Русские события поэкземплярного закрепа сгорания (damage-order-009). */
function burnEventsOf(j: Journal): GameEvent[] {
  return journalEvents(j).filter((e) => e.type === 'damage-burn');
}

/** Непустая русская причина отказа. */
function assertRussianReason(reason: string | null): string {
  expect(reason, 'причина отказа должна быть непустой строкой').not.toBeNull();
  const text = reason as string;
  expect(text.trim().length).toBeGreaterThan(0);
  expect(/[а-яё]/.test(text), `русская причина: ${text}`).toBe(true);
  return text;
}

// Столы-фикстуры (зачётные грани — реестр 1/5, §1).
/** CH1: 1,1,5,5,3 — одна незачётная кость (точка выбора, §3.4). */
const CH1 = [die('c1', 1), die('c2', 1), die('c3', 5), die('c4', 5), die('c5', 3)];
/** BURN_MIX: 1*,2,4 — точка выбора; на seed 4 переброс даёт 2,4 → исход R4 «сгорание». */
const BURN_MIX = [die('b0', 1), die('u1', 2), die('u2', 4)];
/** Закрытый расчёт закрепа: Сет 100×прокачка(ур1) + пятёрка 5××1 = 205. */
const LOCKED_DAMAGE_EXPECTED = SET_SCORE * SET_UPGRADE_L1 + SINGLE_FIVE;
// ─── AC-1: сгорание §3.5 — урон закрепом, обе части в 0, конец хода ───

describe('story-008 AC-1: сгорание исполняется повторным EVALUATE_ROLL в предшественнике', () => {
  test('закреп 105 (Сет+пятёрка): урон 205 через computeDamage, обе части банка в 0, фаза roll (конец хода)', () => {
    const state0 = burnState();
    const snapshot = JSON.stringify(state0);
    // Шаг 1 (story-004): классификация — предшественник §3.5, банк жив.
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    expect(pre.rejected).toBeNull();
    expect(pre.state.phase).toBe('accepted');
    expect(pre.state.bank.current).toBe(300);
    expect(pre.state.bank.locked).toBe(105);
    expect(lastEvent(pre.state.journal).params).toMatchObject({ outcome: 'burnout', scoring: 0 });
    // Шаг 2 (story-008): повторная оценка исполняет §3.5.
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    // Урон = закреплённая часть с множителями §4 (прокачка Сета ×2), НЕ текущий
    // банк (300) и не сумма 105 без множителей: 100·2 + 5 = 205.
    expect(LOCKED_DAMAGE_EXPECTED).toBe(205);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - LOCKED_DAMAGE_EXPECTED);
    // Обе части банка обнулены (current И locked/snapshot, §3.5/R5-схема).
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    // Конец хода — хвост-предшественник (фаза NEXT_PHASE.RECORD='roll'; 009 — цепочка).
    expect(t.state.phase).toBe('roll');
    // Журнал: событие действия §3.5 + поэкземплярные события закрепа (200 и 5).
    const burn = burnEventsOf(t.state.journal);
    expect(burn.map((e) => e.params?.amount)).toEqual([SET_SCORE * SET_UPGRADE_L1, SINGLE_FIVE]);
    expect(burn[0]?.text).toContain('Сгорание: закреплённый урон');
    expect(journalEvents(t.state.journal).some((e) => e.text.includes('Сгорание §3.5'))).toBe(true);
    // Стол сохранён (R2) той же ссылкой. story-009: исполнение сгорания само
    // RNG не двигает, хвост endTurnChain §3.7 потребляет МИРОВОЙ поток шагом 2
    // (атака живого врага, ADR-0006); поток игрока — та же ссылка.
    expect(t.state.table).toBe(pre.state.table);
    expect(t.state.rng.playerRolls).toBe(pre.state.rng.playerRolls);
    expect(t.state.rng.world).not.toBe(pre.state.rng.world);
    // Вход не мутирован (ADR-0002).
    expect(JSON.stringify(state0)).toBe(snapshot);
  });

  test('сгорание без закрепа (locked=0): урон 0 без computeDamage, emptyBurnEvent, ход завершается', () => {
    const state0 = burnState({
      bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] },
    });
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    expect(lastEvent(pre.state.journal).params?.outcome).toBe('burnout');
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    // Положительного урона из пустого банка нет; бой не разрушен (story-010 AC-4:
    // цепочка заполняет enemyDiceHistory — battle новая ветка только по этому
    // полю; враг/заряды — те же ссылки, аллокации урона нет).
    expect(t.state.battle).not.toBe(pre.state.battle);
    expect(t.state.battle?.enemy).toBe(pre.state.battle?.enemy);
    expect(t.state.battle?.charges).toBe(pre.state.battle?.charges);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP);
    // Обнуление обеих частей — тривиально (банк уже пуст), конец хода — обязателен.
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    expect(t.state.phase).toBe('roll');
    // Единственная нулевая запись не пропущена (канон damage-order-009).
    const burn = burnEventsOf(t.state.journal);
    expect(burn.length).toBe(1);
    expect(burn[0]?.text).toBe('Сгорание: закреплённая часть пуста, урон 0');
    expect(burn[0]?.params).toMatchObject({ amount: 0 });
  });

  test('без боя (battle=null): урон не создаётся, обнуление обеих частей и конец хода сохранены', () => {
    const state0 = burnState({ battle: null });
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.battle).toBeNull();
    expect(burnEventsOf(t.state.journal)).toEqual([]); // события урона без боя не пишутся (конвенция RECORD)
    expect(t.state.bank.current).toBe(0);
    expect(t.state.bank.locked).toBe(0);
    expect(t.state.phase).toBe('roll');
  });

  test('Пустыня §8.4/Q9: сгорание раскрывает разбивку (завершает ход без записи)', () => {
    const state0 = burnState({ battle: battle('desert') });
    expect(state0.desertRevealed).toBeUndefined();
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(t.state.desertRevealed).toBe(true);
  });

  test('второго тика Поджигания нет (control-manifest): горящая кость тикает ровно один раз за окно', () => {
    const state0 = burnState({
      table: [die('d0', 2), die('d1', 3), die('d2', 4), die('d3', 6, { enchant: 'burning', enchantOwner: 'char-b', owner: 'char-b' }), die('d4', 6)],
    });
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' }); // §3.2: тик R8 здесь
    expect(journalEvents(pre.state.journal).filter((e) => e.params?.source === 'burning').length).toBe(1);
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' }); // исполнение §3.5
    expect(journalEvents(t.state.journal).filter((e) => e.params?.source === 'burning').length).toBe(1);
    // Урон закрепа накладывается поверх тика: 300 − 6 (тик, грань×Маг×1) − 205 (закреп).
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - 6 - LOCKED_DAMAGE_EXPECTED);
  });
});

// ─── AC-2: стол после сгорания НЕ сбрасывается (R2) ───

describe('story-008 AC-2: R2 — стол сохраняется, следующий бросает только незачётные', () => {
  test('стол той же ссылкой; rollPolicy следующего хода (' + "'roll'" + ') — незачётные кости стола, не рука', () => {
    const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    // Стол — тот же объект (сброс запрещён; сравнивается и с исходным столом).
    expect(t.state.table).toBe(pre.state.table);
    expect(t.state.table.map((d) => d.face)).toEqual([2, 3, 4, 6, 6]);
    // Следующий персонаж (фаза roll, непустой стол) бросает ТОЛЬКО незачётные
    // кости стола (§3.1): весь стол из пяти незачётных, идентификаторы стола,
    // не слоты руки hand-N.
    const policy = rollPolicy(t.state);
    expect(policy.requiredDice).toEqual(['d0', 'd1', 'd2', 'd3', 'd4']);
    expect(policy.requiredDice.some((id) => id.startsWith('hand-'))).toBe(false);
  });

  test('вся доступная рука — лишь при пустом столе (контраст R2/§3.1)', () => {
    const empty = makeState('roll');
    const policy = rollPolicy(empty);
    expect(policy.requiredDice.length).toBe(registry.constants.dice_count);
    expect(policy.requiredDice[0]).toBe('hand-0');
  });
});
// ─── AC-3: Часы (E8) — переброс вместо сгорания, 1 раз за бой ───

describe('story-008 AC-3: CLOCK_REROLL — владелец при 0 зачётных перебрасывает вместо сгорания', () => {
  /** Фикстура владельца Часов: тот же burnState, char-a держит items.clock. */
  function clockState(seed = 42): RunState {
    return burnState({
      party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])],
      table: [
        die('d0', 2), die('d1', 3), die('d2', 4),
        die('d3', 6, { enchant: 'burning', enchantOwner: 'char-b', owner: 'char-b' }),
        die('d4', 6),
      ],
    }, seed);
  }

  test('семя 7: переброс Часов = REROLL состава незачётных (playerRolls, зачарования сняты, R4 частичный → choice)', () => {
    const state0 = clockState(7);
    const oracle = oracleDraws(state0.rng.playerRolls, 5);
    const scoring = oracle.faces.filter((f) => SCORING_FACES.has(f)).length;
    expect(scoring).toBeGreaterThan(0); // предпосылка частичного исхода (seed 7 → одна зачётная)
    const t = reduce(state0, { type: 'CLOCK_REROLL' });
    expect(t.rejected).toBeNull();
    // Граня состава заменены точными значениями оракула (5 костей, все незачётные стола).
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    oracle.faces.forEach((face, i) => {
      expect((byId.get(`d${i}`) as DieInstance).face).toBe(face);
    });
    // Зачарование переброшенных костей снято (§3.2, classes-002); world не тронут.
    expect((byId.get('d3') as DieInstance).enchant).toBeNull();
    expect((byId.get('d3') as DieInstance).enchantOwner).toBeNull();
    expect(t.state.rng.world).toBe(state0.rng.world);
    expect(t.state.rng.playerRolls).toEqual(oracle.stream);
    // Заряд израсходован принятым действием (1 раз за бой, E8).
    expect(t.state.battle?.charges.clockRerollUsed).toBe(true);
    // Банк не тронут, фаза — R4 частичный: точка выбора.
    expect(t.state.bank).toBe(state0.bank);
    expect(t.state.phase).toBe('choice');
    const events = journalEvents(t.state.journal);
    const actionEvent = events.filter((e) => e.type === 'CLOCK_REROLL')[0];
    expect(actionEvent?.text).toBe('Часы: переброс вместо сгорания');
    expect(actionEvent?.params).toMatchObject({ clockRerollUsed: true, rerolled: 5 });
    const outcome = lastEvent(t.state.journal);
    expect(outcome.text).toContain('Переброс Часов');
    expect(outcome.params).toMatchObject({ outcome: 'partial', rerolled: 5, scoring });
  });

  test('семя 5: после Часов снова 0 зачётных → предшественник сгорания; повторные Часы отклонены; EVALUATE_ROLL завершает ход (R5)', () => {
    const state0 = clockState(5);
    const oracle = oracleDraws(state0.rng.playerRolls, 5);
    expect(oracle.faces.filter((f) => SCORING_FACES.has(f)).length).toBe(0); // предпосылка
    const t = reduce(state0, { type: 'CLOCK_REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('accepted'); // снова предшественник §3.5
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'burnout', rerolled: 5, scoring: 0 });
    // Повторные Часы сверх 1/бой → reject «Часы уже использованы», state referentially equal.
    const again = reduce(t.state, { type: 'CLOCK_REROLL' });
    const reason = assertRussianReason(again.rejected);
    expect(reason).toContain('Часы уже использованы');
    expect(again.state).toBe(t.state);
    // Сгорание после использованных Часов завершает ход по §3.5 с закрепом (R5).
    const burn = reduce(t.state, { type: 'EVALUATE_ROLL' });
    expect(burn.rejected).toBeNull();
    expect(burn.state.battle?.enemy.hp).toBe(ENEMY_HP - LOCKED_DAMAGE_EXPECTED);
    expect(burn.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    expect(burn.state.phase).toBe('roll');
    expect(burn.state.table).toBe(t.state.table); // R2 при сгорании после Часов
  });

  test('нет Часов → CLOCK_REROLL отклонён (тот же объект state); сгорание завершает ход по §3.5', () => {
    const state0 = burnState(); // char-a inventory []
    const t = reduce(state0, { type: 'CLOCK_REROLL' });
    const reason = assertRussianReason(t.rejected);
    expect(reason).toContain('нет Часов');
    expect(t.state).toBe(state0); // reject: state/RNG/журнал не тронуты
    // Без часов позиция остаётся сгоранием: классификация + исполнение (два EVALUATE_ROLL).
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    expect(lastEvent(pre.state.journal).params?.outcome).toBe('burnout');
    const burn = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(burn.state.phase).toBe('roll');
    expect(burn.state.battle?.enemy.hp).toBe(ENEMY_HP - LOCKED_DAMAGE_EXPECTED);
  });

  test('на столе есть зачётные грани → CLOCK_REROLL вне позиции сгорания отклонён', () => {
    const state0 = burnState({
      party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])],
      table: CH1,
    });
    const t = reduce(state0, { type: 'CLOCK_REROLL' });
    const reason = assertRussianReason(t.rejected);
    expect(reason).toContain('На столе есть зачётные грани');
    expect(t.state).toBe(state0);
  });

  test('вне фазы accepted — фазовый reject (окно E8: «предложение до сгорания»)', () => {
    for (const phase of ['setup', 'altar', 'roll', 'choice', 'node', 'lost'] as const) {
      const state0 = burnState({ phase, party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])] });
      const t = reduce(state0, { type: 'CLOCK_REROLL' });
      assertRussianReason(t.rejected);
      expect(t.state).toBe(state0);
    }
  });

  test('заряд не тратится на отказе; новый бой (charges свежие) — Часы снова легальны 1 раз', () => {
    const state0 = clockState(5);
    const used = reduce(state0, { type: 'CLOCK_REROLL' });
    expect(used.state.battle?.charges.clockRerollUsed).toBe(true);
    // Начало нового боя — Feature run создаёт BattleState со свежими зарядами
    // (контракт BattleCharges «раз за бой»); Часы доступны заново.
    const freshBattle = battle('glade');
    const nextBattle = reduce(
      { ...used.state, table: [die('n0', 2), die('n1', 3), die('n2', 4), die('n3', 6), die('n4', 6)], battle: freshBattle },
      { type: 'CLOCK_REROLL' },
    );
    expect(nextBattle.rejected).toBeNull();
    expect(nextBattle.state.battle?.charges.clockRerollUsed).toBe(true);
    // В бою с использованным зарядом — повторный reject (ссылка сохранена).
    const refused = reduce(used.state, { type: 'CLOCK_REROLL' });
    expect(refused.state).toBe(used.state);
  });

  test('вырожденный no-op: пустой стол каркасного окна — переход без граней/RNG/заряда (синхронно legalActions)', () => {
    const state0 = makeState('accepted');
    expect(legalActions(state0)).toContain('CLOCK_REROLL');
    const t = reduce(state0, { type: 'CLOCK_REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state).not.toBe(state0);
    expect(t.state.phase).toBe('accepted');
    expect(t.state.rng).toBe(state0.rng);
    expect(t.state.battle).toBeNull();
    expect(journalEvents(t.state.journal).filter((e) => e.type === 'CLOCK_REROLL').length).toBe(1);
  });
});
// ─── AC-4: закреплённый урон при ЛЮБОМ сгорании (R5) + фильтры как отдельный экземпляр ───

describe('story-008 AC-4: R5 — закреп наносится при сгорании после добровольного REROLL; фильтры §4', () => {
  /** Точка выбора BURN_MIX (1,2,4) с закрепом 105 (Сет+пятёрка) и current ≠ итогом закрепа. */
  function choiceFixture(seed: number): RunState {
    const base = makeState('choice', seed);
    const lockedSnap: Breakdown = [
      { kind: 'combo', combo: 'set', dice: ['x0', 'x1', 'x2'], score: SET_SCORE },
      { kind: 'single', face: 5, die: 'x3', score: SINGLE_FIVE },
    ];
    return {
      ...base,
      active: 'char-a',
      initiative: ['char-a', 'char-b'],
      party: [character('char-a', 'mage', []), character('char-b', 'mage', [])],
      battle: battle('glade'),
      bank: { current: 250, locked: 105, lockedBreakdown: lockedSnap, breakdown: [] },
      upgrades: { ...ZERO_UPGRADES, set: 1 },
      floor: 1,
      table: BURN_MIX,
    };
  }

  test('сгорание после добровольного REROLL (seed 4 → переброс 2,4): закреп 205 нанесён (R5), стол сохранён', () => {
    const state0 = choiceFixture(4);
    const reroll = reduce(state0, { type: 'REROLL' });
    // Story-005: предшественник сгорания §3.4 п.2/R4 (банк жив, фаза accepted).
    expect(reroll.state.phase).toBe('accepted');
    expect(lastEvent(reroll.state.journal).params).toMatchObject({ outcome: 'burnout', rerolled: 2, scoring: 0 });
    expect(reroll.state.bank).toBe(state0.bank);
    // Story-008: EVALUATE_ROLL исполняет §3.5 (без повторного начисления банка).
    const t = reduce(reroll.state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - LOCKED_DAMAGE_EXPECTED);
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    expect(t.state.phase).toBe('roll');
    // Журнал окна не содержит повторной «Оценки броска»: исполнение — только §3.5.
    expect(journalEvents(t.state.journal).filter((e) => e.text === 'Оценка броска').length).toBe(0);
    // R2: стол сохранён — старая зачётная b0 той же гранью и экземпляром,
    // следующий персонаж бросает только незачётные u1/u2 (не b0).
    expect(t.state.table).toBe(reroll.state.table);
    expect(t.state.table[0]).toBe(state0.table[0]);
    expect(t.state.table[0].face).toBe(1);
    expect(rollPolicy(t.state).requiredDice).toEqual(['u1', 'u2']);
  });

  test('Призрачный враг: закреплённый экземпляр ниже порога обнулён фильтром (отдельная запись с причиной), выше — нанесён', () => {
    const ghostLocked: Breakdown = [
      { kind: 'combo', combo: 'set', dice: ['x0', 'x1', 'x2'], score: 10 }, // ниже порога 50×этаж
      { kind: 'single', face: 1, die: 'x3', score: SET_SCORE }, // 100 ≥ 50 — проходит
    ];
    const state0 = burnState({
      battle: battle('glade', ENEMY_HP, 'ghost_variant'),
      bank: { current: 300, locked: 110, lockedBreakdown: ghostLocked, breakdown: [] },
    });
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - SET_SCORE); // обнулённый экземпляр не «суммируется»
    const burn = burnEventsOf(t.state.journal);
    expect(burn.length).toBe(2); // отдельный экземпляр на каждую запись закрепа
    expect(burn[0]?.params).toMatchObject({ zeroReason: 'ghost', amount: 0, threshold: GHOST_BASE });
    expect(burn[0]?.text).toContain('Урон обнулён');
    expect(burn[0]?.text).toContain(String(GHOST_BASE));
    expect(burn[1]?.text).toContain('Сгорание: закреплённый урон 100');
    // Обнуление обеих частей и конец хода не зависят от фильтра.
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    expect(t.state.phase).toBe('roll');
  });

  test('урон берётся из locked, не из current: locked ≠ current (регрессия «положительный урон из пустого банка»)', () => {
    const base = burnState();
    const state0: RunState = { ...base, bank: { ...base.bank, current: 500 } };
    const pre = reduce(state0, { type: 'EVALUATE_ROLL' });
    const t = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - LOCKED_DAMAGE_EXPECTED); // ≠ −500, ≠ −105
    expect(burnEventsOf(t.state.journal).map((e) => e.params?.amount)).toEqual([SET_SCORE * SET_UPGRADE_L1, SINGLE_FIVE]);
  });
});
// ─── AC-5: детерминизм, заряд, suggestions (E8) ───

describe('story-008 AC-5: детерминизм/RNG (Часы двигают playerRolls как REROLL, world цел), предложения', () => {
  function clockState(seed: number): RunState {
    return burnState({
      party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])],
    }, seed);
  }

  test('полная цепочка (CLOCK_REROLL → EVALUATE_ROLL-исполнение) детерминирована; вход не мутирован; world цел', () => {
    const chain = (): { final: RunState; hash: string } => {
      const state0 = clockState(5);
      const clock = reduce(state0, { type: 'CLOCK_REROLL' });
      const burn = reduce(clock.state, { type: 'EVALUATE_ROLL' });
      expect(burn.rejected).toBeNull();
      // Часы потребили РОВНО playerRolls (5 бросков, как REROLL §3.4 п.2);
      // мировой поток — тот же объект на этапе Часов (ADR-0006).
      expect(clock.state.rng.world).toBe(state0.rng.world);
      const oracle = oracleDraws(state0.rng.playerRolls, 5);
      expect(clock.state.rng.playerRolls).toEqual(oracle.stream);
      // story-009: исполнение сгорания само playerRolls не двигает; хвост
      // endTurnChain §3.7 извлекает РОВНО атаку врага из мирового потока
      // (живой враг, шаг 2 — ADR-0006), поток игрока остаётся ссылкой Часов.
      expect(burn.state.rng.playerRolls).toBe(clock.state.rng.playerRolls);
      expect(burn.state.rng.world).not.toBe(state0.rng.world);
      return { final: burn.state, hash: burn.state.journal.hash };
    };
    const state0 = clockState(5);
    const snapshot = JSON.stringify(state0);
    const tableRefs = state0.table.map((d) => d);
    const a = chain();
    const b = chain();
    expect(a.final).toEqual(b.final);
    expect(a.hash).toBe(b.hash);
    // Повторный прогон из той же (state, action) → тот же результат.
    const t1 = reduce(state0, { type: 'CLOCK_REROLL' });
    const t2 = reduce(state0, { type: 'CLOCK_REROLL' });
    expect(t1.state).toEqual(t2.state);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    // Вход не мутирован (значения и ссылки на экземпляры).
    expect(JSON.stringify(state0)).toBe(snapshot);
    expect(state0.table.map((d) => d)).toEqual(tableRefs);
  });

  test('suggestions предлагает Часы при 0 зачётных + заряде; после использования/без Часов — нет', () => {
    const fresh = clockState(5);
    const sugg = suggestions(fresh);
    expect(sugg.length).toBe(1);
    expect(sugg[0]?.action).toBe('CLOCK_REROLL');
    expect(sugg[0]?.reason).toContain('E8');
    // legalActions ≡ reduce (единый гейт clockRerollGate).
    expect(legalActions(fresh)).toContain('CLOCK_REROLL');
    expect(reduce(fresh, { type: 'CLOCK_REROLL' }).rejected).toBeNull();
    // После использованного заряда — предложения нет, действие отклонено.
    const used = reduce(fresh, { type: 'CLOCK_REROLL' }).state;
    expect(used.phase).toBe('accepted'); // seed 5: снова 0 зачётных — маркер жив
    expect(suggestions(used)).toEqual([]);
    expect(legalActions(used)).not.toContain('CLOCK_REROLL');
    expect(reduce(used, { type: 'CLOCK_REROLL' }).rejected).not.toBeNull();
    // Без Часов в burnout-позиции — предложения нет и действие отклонено.
    const noClock = burnState();
    expect(suggestions(noClock)).toEqual([]);
    expect(legalActions(noClock)).not.toContain('CLOCK_REROLL');
    expect(reduce(noClock, { type: 'CLOCK_REROLL' }).rejected).not.toBeNull();
    // Чистота: suggestions не мутирует state и повторна.
    const snapshot = JSON.stringify(fresh);
    expect(suggestions(fresh)).toEqual(sugg);
    expect(JSON.stringify(fresh)).toBe(snapshot);
  });

  test('исход REROLL «0 зачётных» (story-005) — тот же маркер: CLOCK_REROLL перехватывает до исполнения', () => {
    // Точка выбора 1,1,5,5,3 (CH1), владелец Часов: REROLL c5 на seed 2 →
    // бросок 3 (незачётная) → предшественник сгорания §3.4 п.2 (005).
    const state0 = makeState('choice', 2);
    const lockedSnap: Breakdown = [{ kind: 'single', face: 5, die: 'x3', score: SINGLE_FIVE }];
    const rich: RunState = {
      ...state0,
      active: 'char-a',
      initiative: ['char-a', 'char-b'],
      party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])],
      battle: battle('glade'),
      bank: { current: 50, locked: SINGLE_FIVE, lockedBreakdown: lockedSnap, breakdown: [] },
      upgrades: { ...ZERO_UPGRADES },
      floor: 1,
      table: CH1,
    };
    const reroll = reduce(rich, { type: 'REROLL' });
    expect(reroll.state.phase).toBe('accepted');
    expect(lastEvent(reroll.state.journal).params?.outcome).toBe('burnout');
    // Часы легальны в этой позиции (стол с зачётными костями не мешает — R4).
    expect(suggestions(reroll.state).length).toBe(1);
    const clock = reduce(reroll.state, { type: 'CLOCK_REROLL' });
    expect(clock.rejected).toBeNull();
    expect(clock.state.battle?.charges.clockRerollUsed).toBe(true);
    // Состав — только незачётные (c5), зачётные кости стола не переброшены.
    expect(clock.state.table.slice(0, 4)).toEqual(reroll.state.table.slice(0, 4));
  });
});

// ─── Мутационная инфраструктура (откат через os.tmpdir; конвенция story-005/006) ───

type ReducerModule = { reduce: typeof reduce };

/** Загружает мутант reducer.ts: зависимости — .mjs-копии; мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-burnout-reducer-'));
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    // Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── Мутационные проверки чувствительности (QA Test Evidence, edge cases) ───

describe('story-008 QA: мутации обязаны делать соответствующую проверку красной (основной код зелёный)', () => {
  test('мутация «сгорание сбрасывает стол» → AC-2 (R2) падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  let next: RunState = { ...state, bank: burnedBank, battle: nextBattle };',
        to: '  let next: RunState = { ...state, bank: burnedBank, battle: nextBattle, table: [] };',
      },
    ]);
    try {
      const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
      const t = mod.reduce(pre.state, { type: 'EVALUATE_ROLL' });
      // Мутант обнулил стол при сгорании — следующий персонаж бросил бы всю
      // руку вместо незачётных костей стола (R2/§3.1 нарушены).
      expect(t.state.table).toEqual([]);
      expect(rollPolicy(t.state).requiredDice[0]).toBe('hand-0');
    } finally {
      cleanup();
    }
    // Реальный reducer: стол сохранён, состав следующего хода — кости стола.
    const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
    const real = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(real.state.table).toBe(pre.state.table);
    expect(rollPolicy(real.state).requiredDice).toEqual(['d0', 'd1', 'd2', 'd3', 'd4']);
  });

  test('мутация «Часы без лимита 1/бой (заряд не тратится)» → AC-3 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '    battle: { ...battle, charges: { ...battle.charges, clockRerollUsed: true } },',
        to: '    battle,',
      },
    ]);
    try {
      const state0 = burnState({
        party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])],
      }, 5);
      const first = mod.reduce(state0, { type: 'CLOCK_REROLL' });
      expect(first.rejected).toBeNull();
      // Мутант не пометил заряд использованным → второй переброс Часов принят
      // (запрещено §3.5/E8: «один раз за бой»).
      expect(first.state.battle?.charges.clockRerollUsed).toBe(false);
      const second = mod.reduce(first.state, { type: 'CLOCK_REROLL' });
      expect(second.rejected).toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer: ровно один переброс Часов за бой.
    const state0 = burnState({
      party: [character('char-a', 'mage', ['clock']), character('char-b', 'mage', [])],
    }, 5);
    const first = reduce(state0, { type: 'CLOCK_REROLL' });
    expect(first.state.battle?.charges.clockRerollUsed).toBe(true);
    const second = reduce(first.state, { type: 'CLOCK_REROLL' });
    expect(assertRussianReason(second.rejected)).toContain('Часы уже использованы');
  });

  test('мутация «закреп без computeDamage (урон не считается)» → AC-1/ADR-0007 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  const strike = hasStrike ? computeDamage(lockedCtx) : { instances: [], total: 0 };',
        to: '  const strike = { instances: [], total: 0 };',
      },
    ]);
    try {
      const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
      const t = mod.reduce(pre.state, { type: 'EVALUATE_ROLL' });
      // Мутант не прогнал lockedBreakdown через единый computeDamage: урон 0,
      // поэкземплярных событий закрепа нет (§3.5/R5 нарушены).
      expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP);
      // story-010 (AC-4): цепочка пишет enemyDiceHistory — battle новая ветка;
      // экземпляр врага той же ссылкой (мутант урона по врагу не нанёс).
      expect(t.state.battle?.enemy).toBe(pre.state.battle?.enemy);
      expect(burnEventsOf(t.state.journal)).toEqual([]);
    } finally {
      cleanup();
    }
    const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
    const real = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(real.state.battle?.enemy.hp).toBe(ENEMY_HP - LOCKED_DAMAGE_EXPECTED);
    expect(burnEventsOf(real.state.journal).length).toBe(2);
  });

  test('мутация «обнуление только текущей части банка» → AC-1/R5 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  const burnedBank: Bank = { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] };',
        to: '  const burnedBank: Bank = { current: 0, locked: state.bank.locked, lockedBreakdown: state.bank.lockedBreakdown, breakdown: [] };',
      },
    ]);
    try {
      const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
      const t = mod.reduce(pre.state, { type: 'EVALUATE_ROLL' });
      // Мутант сохранил закреплённую часть — сгорание не обнулило «несгораемое»
      // (§3.5: ОБЕ части обнуляются, R5-схема).
      expect(t.state.bank.locked).toBe(105);
      expect(t.state.bank.lockedBreakdown).not.toBeNull();
    } finally {
      cleanup();
    }
    const pre = reduce(burnState(), { type: 'EVALUATE_ROLL' });
    const real = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(real.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
  });
});
