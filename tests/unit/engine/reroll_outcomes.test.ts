import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action, ActionType } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { legalActions, rollPolicy } from '../../../src/engine/src/core/policy';
import { createInitialState, isScoringFace, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, CharacterState, DieInstance, LocationId, Phase, RunState } from '../../../src/engine/src/core/state';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-005 (turn-machine): REROLL — полный набор и три исхода §3.4 п.2 (R4).
// Канон: design/RULES.md §3.4 п.2 («перебрасывает все незачётные; если кости
// так и остаются незачётными — банк сгорает; одна зачётная — точка выбора; все
// зачётные — банк сохраняется (не закрепляется), возврат к проверке
// обязательств»), §3.3/R3 (цикл замыкается броском), §3.2 (переброс снимает
// зачарование), E2/§12 (Каменный той же гранью), ADR-0002 (ревизии
// 2026-11-16/2026-11-20), readings R3/R4 из docs/OPEN_QUESTIONS.md.
//
// Состав переброса продиктован rollPolicy(state).requiredDice — единый источник
// (story-001): в точке выбора — полный набор незачётных костей (без
// Каменных/затопленных), при reroll-all — вся рука без Каменного. У действия
// REROLL нет payload костей: сузить набор или включить зачётную грань каналом
// нет (проверено структурно и поведенчески); вне фазы 'choice' — reject с
// русской причиной, state referentially equal (ADR-0002).
//
// Обработчик сгорания §3.5 (урон закрепом/обнуление/конец хода) — story-008:
// здесь исход «ни одной зачётной» проверяется как состояние-предшественник
// (фаза 'accepted' — окно CLOCK_REROLL E8/оценки §3.2 п.4 + классификация в
// журнале). Начисление банка — EVALUATE_ROLL (story-004), не REROLL: банк во
// всех исходах сохраняется по ссылке (не обнуляется, не закрепляется).
//
// Все проверки детерминированы (seed-фикстуры, без Math.random/таймеров/DOM);
// мутации — во временных копиях в os.tmpdir с откатом (rmSync, try/finally).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

// Домен граней д6 — реестр (keys tables.combo_scores.set, ADR-0008): bound —
// число граней, base — минимальная грань (тот же источник, что D6_* в reducer).
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];

// ─── Детерминированные фикстуры (конвенция story-001/002) ───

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
 * Фикстура хода в точке проверки (§3.2 шаг 5 — фаза 'choice'): общий банк
 * 100/20 (§2), стол — аргумент; сид — поток playerRolls с нуля (REROLL
 * детерминирован Composition × seed).
 */
function fixture(table: readonly DieInstance[], seed = 42, overrides: Partial<RunState> = {}): RunState {
  const base = makeState('choice', seed);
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

// ─── Оракулы ───

/** Оракул nextInt: n граней д6 из потока + конечный поток (тот же паттерн draw). */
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

/** Действия точки выбора окна choice ∩ предикаты rollPolicy (конвенция 001). */
function choiceWindowActions(state: RunState): ActionType[] {
  const legal = legalActions(state);
  return (['RECORD', 'REROLL', 'LOCK'] as const).filter((t) => legal.includes(t));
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
/** CH2: 1,1,5,2,4 — две незачётные РАЗНЫХ граней без Дубля → точка выбора. */
const CH2 = [die('c1', 1), die('c2', 1), die('c3', 5), die('c4', 2), die('c5', 4)];
/** CH1: 1,1,5,5,3 — одна незачётная кость без Дубля → точка выбора (§3.4). */
const CH1 = [die('c1', 1), die('c2', 1), die('c3', 5), die('c4', 5), die('c5', 3)];
/** T0: 1,5,1 — все зачётные → обязательный переброс всей руки (R3). */
const T0 = [die('s1', 1), die('s2', 5), die('s3', 1)];
/** BURN: 1*,2,4 — точка выбора; на seed 4/3/12 даёт исходы 0/1/2 зачётных. */
const BURN = [die('b0', 1), die('u1', 2), die('u2', 4)];
/** STONE_DBL: канон E2 `1,1,1,2,2` с Каменным на второй двойке. */
const STONE_DBL = [die('k1', 1), die('k2', 1), die('k3', 1), die('k4', 2), die('k5', 2, { type: 'stone' })];

// ─── AC-1: полный набор незачётных; сузить/включить зачётную — канала нет ───

describe('story-005 AC-1: REROLL принимает только полный набор незачётных костей', () => {
  test('полный набор: обе незачётные перебросаны точными гранями оракула, зачётные — те же экземпляры', () => {
    const state = fixture(CH2);
    const composition = rollPolicy(state).requiredDice;
    expect(composition).toEqual(['c4', 'c5']); // полный набор незачётных (policy — единый источник)
    const { faces, stream } = oracleDraws(state.rng.playerRolls, composition.length);
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    // Таблица иммутабельна: новый массив, затронутые кости — новые объекты.
    expect(t.state.table).not.toBe(state.table);
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    expect(byId.get('c4')).toBeDefined();
    expect((byId.get('c4') as DieInstance).face).toBe(faces[0]);
    expect((byId.get('c5') as DieInstance).face).toBe(faces[1]);
    expect(byId.get('c4')).not.toBe(state.table[3]); // перебросанные — новые экземпляры
    expect(byId.get('c5')).not.toBe(state.table[4]);
    // Зачётные кости вне состава: тот же экземпляр, та же грань (не перебрасываются).
    expect(byId.get('c1')).toBe(state.table[0]);
    expect(byId.get('c2')).toBe(state.table[1]);
    expect(byId.get('c3')).toBe(state.table[2]);
    // Ровно |состав| бросков playerRolls; поток — предсказуем (детерминизм сида).
    expect(t.state.rng.playerRolls).toEqual(stream);
  });

  test('action не имеет payload костей: попытка сузить набор игнорируется — переброс полный', () => {
    const state = fixture(CH2);
    const clean = reduce(state, { type: 'REROLL' });
    // Узамкнутый union: REROLL — {type:'REROLL'} без dice/faces. Попытка
    // передать подмножество (внешний payload) каналом действия не существует:
    // супертип-совместимый объект даёт тот же переход, что чистое действие.
    const narrowed = reduce(state, { type: 'REROLL', dice: ['c4'] } as unknown as Action);
    expect(narrowed.state).toEqual(clean.state);
    expect(narrowed.state.journal.hash).toBe(clean.state.journal.hash);
    // Поведенчески перебросаны обе незачётные (не одна «запрошенная»).
    const oracle = oracleDraws(state.rng.playerRolls, 2);
    const byId = new Map(narrowed.state.table.map((d) => [d.id, d]));
    expect((byId.get('c4') as DieInstance).face).toBe(oracle.faces[0]);
    expect((byId.get('c5') as DieInstance).face).toBe(oracle.faces[1]);
    expect(narrowed.state.rng.playerRolls).toEqual(oracle.stream);
  });

  test('зачётная грань не входит в состав добровольного переброса (состав продиктован policy)', () => {
    for (const table of [CH2, CH1, BURN]) {
      const state = fixture(table);
      const composition = rollPolicy(state).requiredDice;
      for (const id of composition) {
        const target = state.table.find((d) => d.id === id) as DieInstance;
        expect(isScoringFace(target.face), `${id} в составе добровольного REROLL`).toBe(false);
      }
    }
  });

  test('вне фазы choice REROLL отклонён: русская причина, тот же объект state, RNG/журнал не тронуты', () => {
    for (const phase of ALL_PHASES.filter((p) => p !== 'choice')) {
      const state = fixture(CH2, 42, { phase });
      const t = reduce(state, { type: 'REROLL' });
      assertRussianReason(t.rejected);
      expect(t.rejected as string).toContain('REROLL');
      expect(t.state, phase).toBe(state);
      expect(t.state.rng).toBe(state.rng);
      expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
      expect(t.state.journal).toBe(state.journal);
      expect(t.state.table).toBe(state.table);
      expect(t.state.bank).toBe(state.bank);
    }
  });

  test('вырожденный состав пуст — броска нет: переход без RNG, стол/банк по ссылке', () => {
    // Пустой стол (каркасная точка выбора без костей) — состава нет.
    const empty = fixture([]);
    const t1 = reduce(empty, { type: 'REROLL' });
    expect(t1.rejected).toBeNull();
    expect(t1.state.rng).toBe(empty.rng); // playerRolls не тронут
    expect(t1.state.table).toBe(empty.table);
    expect(t1.state.phase).toBe('accepted'); // каркасное окно (оркестрация — 004)
    // Все незачётные — Каменные: в состав не входят (E2/§12) → броска нет.
    const stoneOnly = fixture([die('q1', 1), die('q2', 3, { type: 'stone' })]);
    expect(rollPolicy(stoneOnly).requiredDice).toEqual([]);
    const t2 = reduce(stoneOnly, { type: 'REROLL' });
    expect(t2.rejected).toBeNull();
    expect(t2.state.rng.playerRolls).toBe(stoneOnly.rng.playerRolls);
    expect(t2.state.table).toBe(stoneOnly.table);
    // Затопленная незачётная — тот же случай (§8.4).
    const floodedOnly = fixture([die('w1', 5), die('w2', 4, { flooded: true })]);
    const t3 = reduce(floodedOnly, { type: 'REROLL' });
    expect(t3.state.table).toBe(floodedOnly.table);
    expect(t3.state.rng.playerRolls).toBe(floodedOnly.rng.playerRolls);
  });
});

// ─── AC-2: три исхода §3.4 п.2 (R4) ───

describe('story-005 AC-2: три исхода R4 — сгорание/точка выбора/проверка обязательств', () => {
  test('исход 0 зачётных → предшественник сгорания §3.5: фаза accepted, журнал классифицирован, банк жив', () => {
    // BURN на seed 4: броски 2,4 — обе переброшенные остались незачётными,
    // хотя на столе есть зачётная k-кость (R4: счёт СРЕДИ ПЕРЕБРОШЕННЫХ).
    const state = fixture(BURN, 4);
    const { faces } = oracleDraws(state.rng.playerRolls, 2);
    expect(faces.filter((f) => isScoringFace(f)).length).toBe(0); // предпосылка исхода
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    // Состояние-предшественник §3.5 (обработчик сгорания — turn-machine-008):
    // фаза «принят, не оценён» — окно до оценки (EVALUATE_ROLL/§3.2 п.4 —
    // 004; CLOCK_REROLL E8 «предложение до сгорания» легален здесь).
    expect(t.state.phase).toBe('accepted');
    expect(t.state.rng.playerRolls).not.toBe(state.rng.playerRolls); // бросок состоялся
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    expect((byId.get('u1') as DieInstance).face).toBe(faces[0]);
    expect((byId.get('u2') as DieInstance).face).toBe(faces[1]);
    // Банк НЕ обнуляется здесь (§3.5 обнуление — 008): тот же объект.
    expect(t.state.bank).toBe(state.bank);
    expect(t.state.bank.current).toBe(100);
    expect(t.state.bank.locked).toBe(20);
    // Журнал: русская классификация сгорания с параметрами (потребитель — 004/008).
    const ev = lastEvent(t.state.journal);
    expect(ev.type).toBe('REROLL');
    expect(ev.text).toContain('ни одной зачётной');
    expect(ev.text).toContain('сгорает');
    expect(ev.text).toContain('§3.4');
    expect(ev.params).toMatchObject({ outcome: 'burnout', rerolled: 2, scoring: 0 });
  });

  test('исход часть зачётных → возврат в точку выбора: фаза choice, три действия, банк сохранён', () => {
    // BURN на seed 3: броски 2,5 — одна зачётная из двух переброшенных.
    const state = fixture(BURN, 3);
    const { faces } = oracleDraws(state.rng.playerRolls, 2);
    expect(faces.filter((f) => isScoringFace(f)).length).toBe(1); // предпосылка исхода
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('choice'); // точка выбора (§3.4 п.2)
    const policy = rollPolicy(t.state);
    expect(policy.obligation).toBe('choice'); // остаток 1–2 незачётных без Дубля
    expect(choiceWindowActions(t.state)).toEqual(['RECORD', 'REROLL', 'LOCK']);
    expect(t.state.bank).toBe(state.bank); // банк серии сохранён (§2)
    const ev = lastEvent(t.state.journal);
    expect(ev.text).toContain('часть переброшенных');
    expect(ev.text).toContain('точку выбора');
    expect(ev.params).toMatchObject({ outcome: 'partial', rerolled: 2, scoring: 1 });
  });

  test('исход все зачётные → возврат к проверке обязательств (R3): закрепления нет, RECORD/LOCK закрыты', () => {
    // BURN на seed 12: броски 5,1 — обе переброшенные зачётные → стол полностью
    // зачётный → проверка §3.3 даёт обязательство «Перебросить все».
    const state = fixture(BURN, 12);
    const { faces } = oracleDraws(state.rng.playerRolls, 2);
    expect(faces.filter((f) => isScoringFace(f)).length).toBe(2); // предпосылка исхода
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('choice'); // возврат к проверке обязательств
    const policy = rollPolicy(t.state);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.choicePoint).toBe(false);
    expect(policy.recordAllowed).toBe(false);
    expect(choiceWindowActions(t.state)).toEqual(['REROLL']); // RECORD/LOCK закрыты gate'ом
    expect(reduce(t.state, { type: 'RECORD' }).state).toBe(t.state);
    expect(reduce(t.state, { type: 'LOCK' }).state).toBe(t.state);
    // Банк сохранён, но НЕ закреплён (§3.4 п.2: закрепление — только LOCK).
    expect(t.state.bank).toBe(state.bank);
    expect(t.state.bank.locked).toBe(20);
    expect(t.state.bank.lockedBreakdown).toBeNull();
    const ev = lastEvent(t.state.journal);
    expect(ev.text).toContain('все переброшенные');
    expect(ev.text).toContain('проверке обязательств');
    expect(ev.params).toMatchObject({ outcome: 'obligation', rerolled: 2, scoring: 2, obligation: 'reroll-all' });
  });

  test('цикл R3 замыкается броском: повторный обязательный REROLL двигает потоки и меняет грани', () => {
    // T0 (все зачётные) на seed 20: переброс 5,1,5 — снова все зачётные →
    // обязательство висит; цикл продолжает НОВЫЙ бросок, не возврат без броска.
    const state = fixture(T0, 20);
    expect(rollPolicy(state).obligation).toBe('reroll-all');
    const lap1 = reduce(state, { type: 'REROLL' });
    expect(lap1.state.phase).toBe('choice');
    expect(rollPolicy(lap1.state).obligation).toBe('reroll-all'); // возврат к проверке
    expect(lap1.state.rng.playerRolls).not.toBe(state.rng.playerRolls); // бросок 1
    expect(lap1.state.table.map((d) => d.face)).toEqual([5, 1, 5]);
    const lap2 = reduce(lap1.state, { type: 'REROLL' });
    // Второй круг — следующие броски того же потока: позиции разошлись.
    expect(lap2.state.rng.playerRolls.state).not.toBe(lap1.state.rng.playerRolls.state);
    expect(lap2.state.table).not.toBe(lap1.state.table);
    // Исход второго круга классифицирован (seed 20 грань #4=... : не все зачётные).
    const ev2 = lastEvent(lap2.state.journal);
    expect(['partial', 'burnout', 'obligation']).toContain(ev2.params?.outcome);
    // Банк жив на всём цикле (§3.3/R3: «сумма предыдущих бросков остаётся»).
    expect(lap2.state.bank).toBe(state.bank);
  });
});

// ─── AC-3: случай одной незачётной кости ───

describe('story-005 AC-3: одна незачётная кость покрыта правилом R4', () => {
  test('зачётная после переброса → «все переброшенные зачётные» → проверка обязательств', () => {
    // CH1 (одна незачётная c5=3) на seed 1: бросок 1 — зачётная.
    const state = fixture(CH1, 1);
    expect(rollPolicy(state).requiredDice).toEqual(['c5']); // состав из одной кости
    const { faces } = oracleDraws(state.rng.playerRolls, 1);
    expect(isScoringFace(faces[0])).toBe(true);
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('choice');
    expect(rollPolicy(t.state).obligation).toBe('reroll-all'); // стол полностью зачётный
    expect(choiceWindowActions(t.state)).toEqual(['REROLL']);
    expect(t.state.bank).toBe(state.bank);
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'obligation', rerolled: 1, scoring: 1 });
  });

  test('незачётная после переброса → «ни одной зачётной» → предшественник сгорания', () => {
    // CH1 на seed 2: бросок 3 — незачётная.
    const state = fixture(CH1, 2);
    const { faces } = oracleDraws(state.rng.playerRolls, 1);
    expect(isScoringFace(faces[0])).toBe(false);
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('accepted'); // §3.5 — обработчик 008
    expect(t.state.bank).toBe(state.bank);
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'burnout', rerolled: 1, scoring: 0 });
  });
});

// ─── AC-4: переброс снимает зачарование; разбивка банка не переписывается ───

describe('story-005 AC-4: зачарование переброшенных костей снято (§3.2, classes-002)', () => {
  test('Поджигание на незачётной кости снято перебросом; зачарование вне состава сохранено по ссылке', () => {
    const table = [
      die('c1', 1, { enchant: 'burning', enchantOwner: 'char-b' }), // зачётная, вне состава
      die('c2', 1),
      die('c3', 5),
      die('c4', 2, { enchant: 'burning', enchantOwner: 'char-b' }), // перебрасывается
      die('c5', 4, { enchant: 'electrified', enchantOwner: 'char-b' }),
    ];
    const state = fixture(table);
    const t = reduce(state, { type: 'REROLL' });
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    const rerolled1 = byId.get('c4') as DieInstance;
    const rerolled2 = byId.get('c5') as DieInstance;
    expect(rerolled1.enchant).toBeNull(); // переброшенная — зачарование сброшено
    expect(rerolled1.enchantOwner).toBeNull();
    expect(rerolled2.enchant).toBeNull(); // любой тип зачарования снимается
    expect(rerolled2.enchantOwner).toBeNull();
    // Кость вне состава: тот же экземпляр, зачарование не тронуто.
    expect(byId.get('c1')).toBe(state.table[0]);
    expect((byId.get('c1') as DieInstance).enchant).toBe('burning');
  });

  test('зачарование зачётной кости в составе обязательного переброса тоже снято', () => {
    // T0 (reroll-all): s2 зачётная, но входит в состав обязательства (E2 — без
    // Каменного) → перебросан → зачарование сброшено.
    const table = [die('s1', 1), die('s2', 5, { enchant: 'frozen', enchantOwner: 'char-b' }), die('s3', 1)];
    const state = fixture(table, 20);
    expect(rollPolicy(state).requiredDice).toEqual(['s1', 's2', 's3']);
    const t = reduce(state, { type: 'REROLL' });
    const s2 = (t.state.table.find((d) => d.id === 's2') as DieInstance);
    expect(s2.enchant).toBeNull();
    expect(s2.enchantOwner).toBeNull();
  });

  test('история сохранённого банка не переписывается: breakdown/locked — те же ссылки', () => {
    const bankState = fixture(CH2, 42, {
      bank: {
        current: 120,
        locked: 40,
        lockedBreakdown: [{ kind: 'single', face: 1, die: 'c1', score: 10 }],
        breakdown: [
          { kind: 'single', face: 1, die: 'c1', score: 10 },
          { kind: 'single', face: 5, die: 'c3', score: 5 },
        ],
      },
    });
    const t = reduce(bankState, { type: 'REROLL' });
    expect(t.state.bank).toBe(bankState.bank);
    expect(t.state.bank.breakdown).toBe(bankState.bank.breakdown);
    expect(t.state.bank.lockedBreakdown).toBe(bankState.bank.lockedBreakdown);
    expect(t.state.bank.locked).toBe(40); // закрепление REROLL не создаёт и не снимает
  });

  test('замена граней инвалидирует оверрайд ГМа (контракт story-003): авто-разбивка новых граней', () => {
    const state = fixture(CH2, 42, {
      overrideBreakdown: [{ kind: 'single', face: 2, die: 'c4', score: 10 }],
    });
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.overrideBreakdown).toBeNull();
    const events = journalEvents(t.state.journal);
    const invalidation = events.filter((e) => e.text.includes('Оверрайд ГМа инвалидирован'));
    expect(invalidation.length).toBe(1);
    expect(invalidation[0]?.type).toBe('REROLL');
    // Запись исхода — после инвалидации (порядок детерминирован).
    expect(events[events.length - 1]?.text).toContain('Переброс');
    expect(t.state.bank.breakdown).toEqual(state.bank.breakdown); // банк не тронут
  });
});

// ─── AC-5: только playerRolls; состав по rollPolicy; детерминизм сида ───

describe('story-005 AC-5: REROLL потребляет только rng.playerRolls, состав — rollPolicy', () => {
  test('виртуальный переброс: world не тронут по ссылке, playerRolls — ровно |состав| бросков', () => {
    const state = fixture(STONE_DBL); // Дубль с Каменным: состав — рука без Каменного
    const composition = rollPolicy(state).requiredDice;
    expect(composition).toEqual(['k1', 'k2', 'k3', 'k4']);
    const { faces, stream } = oracleDraws(state.rng.playerRolls, composition.length);
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.rng.world).toBe(state.rng.world); // мировой поток не тронут (ADR-0006)
    expect(t.state.rng.world.state).toBe(state.rng.world.state);
    expect(t.state.rng.playerRolls).toEqual(stream);
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    expect(faces.map((f, i) => (byId.get(composition[i] as string) as DieInstance).face)).toEqual(faces);
    // Каменный вне состава: та же грань, тот же экземпляр (E2/§12).
    expect((byId.get('k5') as DieInstance).face).toBe(2);
    expect(byId.get('k5')).toBe(state.table[4]);
  });

  test('затопленная кость остаётся гранью и не перебрасывается (§8.4)', () => {
    const table = [die('h1', 1), die('h2', 2), die('h3', 4), die('hf', 3, { flooded: true })];
    const state = fixture(table, 42);
    const composition = rollPolicy(state).requiredDice;
    expect(composition).not.toContain('hf');
    const t = reduce(state, { type: 'REROLL' });
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    expect(byId.get('hf')).toBe(state.table[3]); // тот же экземпляр, та же грань
  });

  test('детерминизм: одинаковый (state, REROLL) → одинаковый результат; вход не мутирован', () => {
    const state = fixture(CH2, 42);
    const snapshot = JSON.stringify(state);
    const tableRefs = state.table.map((d) => d);
    const t1 = reduce(state, { type: 'REROLL' });
    const t2 = reduce(state, { type: 'REROLL' });
    expect(t1.state).toEqual(t2.state);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    expect(t1.rejected).toBe(t2.rejected);
    expect(JSON.stringify(state)).toBe(snapshot); // вход не мутирован
    expect(state.table.map((d) => d)).toEqual(tableRefs); // и по ссылкам
  });

  test('разные сиды → разные исходы состава (поток различен, структура стабильна)', () => {
    const a = reduce(fixture(CH2, 42), { type: 'REROLL' });
    const b = reduce(fixture(CH2, 3), { type: 'REROLL' });
    expect(a.state.rng.playerRolls.state).not.toBe(b.state.rng.playerRolls.state);
    expect(a.state.table.map((d) => d.face)).not.toEqual(b.state.table.map((d) => d.face));
  });
});

// ─── Мутационная инфраструктура (os.tmpdir, откат; конвенция story-001/006) ───

type ReducerModule = { reduce: typeof reduce };

/** Загружает мутант reducer.ts: зависимости — .mjs-копии; мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-reroll-reducer-'));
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

describe('story-005 QA: мутации обязаны делать соответствующую проверку красной (основной код зелёный)', () => {
  test('мутация «принять подмножество набора» → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '  for (const id of composition) {', to: '  for (const id of composition.slice(0, 1)) {' },
    ]);
    try {
      const state = fixture(CH2);
      const t = mod.reduce(state, { type: 'REROLL' });
      // Мутант перебрасывает ОДНУ кость из двух: вторая остаётся прежним
      // экземпляром — частичный набор принят (запрещено §3.4 п.2).
      expect(t.state.table[4]).toBe(state.table[4]);
      expect(t.state.rng.playerRolls.state).not.toBe(state.rng.playerRolls.state);
    } finally {
      cleanup();
    }
    // Реальный reducer: полный набор — обе незачётные получили новые экземпляры.
    const state = fixture(CH2);
    const real = reduce(state, { type: 'REROLL' });
    expect(real.state.table[4]).not.toBe(state.table[4]);
    const oracle = oracleDraws(state.rng.playerRolls, 2);
    expect((real.state.table[4] as DieInstance).face).toBe(oracle.faces[1]);
  });

  test('мутация «банк обнуляется при REROLL» → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  let rolled: RunState = {\n    ...state,\n    table,\n    rng: { world: state.rng.world, playerRolls: rolls },\n  };',
        to: '  let rolled: RunState = {\n    ...state,\n    table,\n    bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] },\n    rng: { world: state.rng.world, playerRolls: rolls },\n  };',
      },
    ]);
    try {
      const state = fixture(BURN, 12); // все зачётные: банк сохраняется (§3.4 п.2)
      const t = mod.reduce(state, { type: 'REROLL' });
      // Мутант обнулил серию бросков — R3/§3.6 нарушен.
      expect(t.state.bank.current).toBe(0);
      expect(t.state.bank.locked).toBe(0);
    } finally {
      cleanup();
    }
    const state = fixture(BURN, 12);
    const real = reduce(state, { type: 'REROLL' });
    expect(real.state.bank).toBe(state.bank);
    expect(real.state.bank.current).toBe(100);
    expect(real.state.bank.locked).toBe(20); // не обнуляется и не закрепляется здесь
  });

  test('мутация «зачётная кость тоже перебрасывается в точке выбора» → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '  const composition = rollPolicy(state).requiredDice;', to: '  const composition = state.table.map((d) => d.id);' },
    ]);
    try {
      const state = fixture(CH2);
      const t = mod.reduce(state, { type: 'REROLL' });
      // Мутант игнорирует единый состав rollPolicy и переворачивает весь стол,
      // включая зачётные кости (сужение/подмена набора запрещено control-manifest).
      expect(t.state.table[0]).not.toBe(state.table[0]);
    } finally {
      cleanup();
    }
    const state = fixture(CH2);
    const real = reduce(state, { type: 'REROLL' });
    expect(real.state.table[0]).toBe(state.table[0]); // зачётные — те же экземпляры
    expect(real.state.table[2]).toBe(state.table[2]);
  });

  test('мутация «возврат к проверке без броска» (потоки не двигаются) → AC-2/R3 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '    rolls = draw.stream;', to: '    // rolls = draw.stream;' },
    ]);
    try {
      const state = fixture(T0, 20);
      const t = mod.reduce(state, { type: 'REROLL' });
      // Мутант возвращает к проверке/исходу, не продвинув поток: цикл R3
      // размыкается (повторяемый «переброс» даёт те же грани без броска).
      expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
      const again = mod.reduce(t.state, { type: 'REROLL' });
      expect(again.state.rng.playerRolls).toBe(state.rng.playerRolls);
    } finally {
      cleanup();
    }
    // Реальный reducer: каждый переброс — новый бросок (потоки продвинуты, R3).
    const state = fixture(T0, 20);
    const lap1 = reduce(state, { type: 'REROLL' });
    const lap2 = reduce(lap1.state, { type: 'REROLL' });
    expect(lap1.state.rng.playerRolls).not.toBe(state.rng.playerRolls);
    expect(lap2.state.rng.playerRolls).not.toBe(lap1.state.rng.playerRolls);
    expect(lap2.state.table.map((d) => d.face)).not.toEqual(lap1.state.table.map((d) => d.face));
  });

  test('мутация «зачарование сохраняется при перебросе» → AC-4 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '    return { ...clearEnchantment(d), face: newFace };', to: '    return { ...d, face: newFace };' },
    ]);
    try {
      const table = [
        die('c1', 1), die('c2', 1), die('c3', 5),
        die('c4', 2, { enchant: 'burning', enchantOwner: 'char-b' }),
        die('c5', 4),
      ];
      const t = mod.reduce(fixture(table), { type: 'REROLL' });
      const c4 = (t.state.table.find((d: DieInstance) => d.id === 'c4') as DieInstance);
      // Мутант сохранил Поджигание на переброшенной кости (§3.2 нарушен).
      expect(c4.enchant).toBe('burning');
    } finally {
      cleanup();
    }
    const table = [
      die('c1', 1), die('c2', 1), die('c3', 5),
      die('c4', 2, { enchant: 'burning', enchantOwner: 'char-b' }),
      die('c5', 4),
    ];
    const real = reduce(fixture(table), { type: 'REROLL' });
    const c4 = (real.state.table.find((d) => d.id === 'c4') as DieInstance);
    expect(c4.enchant).toBeNull();
    expect(c4.enchantOwner).toBeNull();
  });
});
