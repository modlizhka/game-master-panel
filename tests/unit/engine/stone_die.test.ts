import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { reduce } from '../../../src/engine/src/core/reducer';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import type { RollPolicy } from '../../../src/engine/src/core/policy';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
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
import type { RngState } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import {
  applyBattleEnd,
  applyRecordReset,
  battleEndClearTable,
  recordResetTable,
} from '../../../src/engine/src/classes/enchant-transition';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-002 (turn-machine): Каменный E2 — исключение из переброса и сохранение
// при RECORD (TR-turn-machine-006, ADR-0002).
//
// Канон: design/RULES.md §3.3 [УТОЧНЕНО E2] — Каменный не исключается из броска,
// идёт в зачёт каждый раз; при обязательном перебросе всей руки (Дубль/
// подтверждение) перебрасываются все кубики КРОМЕ Каменного; пример `1,1,1,2,2`
// с Каменным на двойке — Дубль распознаётся (грань Каменного учитывается),
// Каменный остаётся той же гранью до ЗАПИСИ; §12 [УТОЧНЕНО E2] — занимает слот
// до конца боя, не переворачивается и не участвует в перебросах текущего хода,
// затопленный в Болоте Удочкой не вытягивается; §3.4 — ЗАПИСАТЬ сбрасывает стол
// (переход recordResetTable/battleEndClearTable, классы-007, здесь — контракт
// функций: оркестрация RECORD — turn-machine-007).
//
// Границы: rollPolicy.requiredDice — единый источник состава (policy.ts,
// story-001 turn-machine); gate ENTER_FACES сверяет ввод с requiredDice
// (reducer.ts story-008 foundation); грань Каменного участвует в оценке
// (scoreRoll — dice-scoring). «Переброс Каменного на следующий ход» (§12) —
// ветвь начала хода §3.1, оркестрация turn-machine-003 (параллельно, turn/);
// полная механика Удочки/затопления — Feature artifacts/dice-types. Здесь —
// контракты E2 доступного слоя: состав/зачёт/та же грань/переход RECORD/гейт.
//
// Все проверки детерминированы (фикстуры seed=42, без Math.random/таймеров/DOM);
// мутации — во временных копиях в os.tmpdir с откатом (rmSync, try/finally).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const policyPath = join(engineSrc, 'core', 'policy.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const transitionPath = join(engineSrc, 'classes', 'enchant-transition.ts');

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

/** Домен граней д6 — из реестра (конвенция score-roll/D6_FACES, ADR-0008). */
const D6_BOUND = Object.keys(registry.tables.combo_scores.set).length;

// ─── Детерминированные фикстуры (конвенция obligations.test.ts) ───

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

/** Каменный (§12, E2). */
function stone(id: string, face: number, overrides: Partial<DieInstance> = {}): DieInstance {
  return die(id, face, { type: 'stone', ...overrides });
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
 * Фикстура хода: фаза — параметр (по умолчанию 'choice' — точка проверки §3.2
 * шаг 5), партия без Нумератора, общий банк 100/20 (§2), стол — аргумент.
 */
function fixture(table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState(overrides.phase ?? 'choice');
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

// ─── Столы Каменного (зачётные грани реестра — 1/5; незачётные 2,3,4,6) ───

/** STONE_DBL: канон E2 §3.3 — `1,1,1,2,2`, одна из двоек — Каменный (k5, грань 2). */
const STONE_DBL = [die('k1', 1), die('k2', 1), die('k3', 1), die('k4', 2), stone('k5', 2)];
/** STONE_ALL_SCORING: 0 незачётных (1,5,1) с Каменным на зачётной 1 → «Перебросить все». */
const STONE_ALL_SCORING = [die('g1', 1), die('g2', 5), stone('g3', 1)];
/** STONE_UNSC: 4 незачётных без Дубля (2,3,6 + Каменный 4) → переброс незачётных без Каменного. */
const STONE_UNSC = [die('u1', 2), die('u2', 3), die('u3', 6), stone('u4', 4)];
/** STONE_DBLMIN: Дубль из граней «обычная 2 + Каменный 2» (E2) — обязательство есть, Каменный вне состава. */
const STONE_DBLMIN = [die('v1', 2), stone('v2', 2)];
/** STONE_ROLL: фаза броска на непустом столе — 2(незачётная), 5(зачётная), Каменный 6, затопленная 3. */
const STONE_ROLL = [die('r1', 2), die('r2', 5), stone('r3', 6), die('f1', 3, { flooded: true })];
/** FSTONE: затопленный Каменный (2) + две незачётные обычные → 3 незачётных, Дубля нет. */
const FSTONE = [stone('fs', 2, { flooded: true }), die('n1', 3), die('n2', 6)];
/** STONE_SCORE: Каменный с зачётной гранью 1 в наборе оценки (позиции [1,2,2]). */
const STONE_SCORE_TABLE = [stone('q1', 1), die('q2', 2), die('q3', 2)];

// ─── Проверочные помощники ───

/** Чистота policy (ADR-0002): state не мутирован, RNG не продвинут, повтор идентичен. */
function assertRollPolicyPure(state: RunState): RollPolicy {
  const before = structuredClone(state);
  const tableRef = state.table;
  const policy = rollPolicy(state);
  expect(state).toEqual(before);
  expect(state.table).toBe(tableRef);
  expect(state.rng.world.state).toBe(before.rng.world.state);
  expect(state.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
  expect(rollPolicy(state)).toEqual(policy);
  return policy;
}

/** Непустая русская причина отказа (TR-turn-machine-015). */
function assertRussianReason(reason: string | null): string {
  expect(reason).not.toBeNull();
  expect((reason as string).trim().length).toBeGreaterThan(0);
  expect(/[а-яё]/.test(reason as string)).toBe(true);
  return reason as string;
}

/** Кость стола по идентификатору (отсутствует — ошибка теста). */
function dieById(table: readonly DieInstance[], id: string): DieInstance {
  const found = table.find((d) => d.id === id);
  if (found === undefined) throw new Error(`Кость ${id} не на столе`);
  return found;
}

/** Прогон nextInt по составу: поток после n детерминированных бросков д6. */
function advanceByDraws(stream: RngState, n: number): RngState {
  let s = stream;
  for (let i = 0; i < n; i++) s = nextInt(s, D6_BOUND).stream;
  return s;
}

// ─── AC-1: обязательный переброс всей руки — без Каменного ───

describe('story-002 AC-1: rollPolicy.requiredDice исключает Каменный при обязательном перебросе', () => {
  test('канон `1,1,1,2,2` с Каменным на 2: Дубль распознаётся, состав — рука без Каменного', () => {
    const state = fixture(STONE_DBL);
    const policy = assertRollPolicyPure(state);
    // Грань Каменного учитывается при распознавании Дубля (E2), сам Каменный — нет.
    expect(policy.isDouble).toBe(true);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.choicePoint).toBe(false);
    expect(policy.recordAllowed).toBe(false);
    expect(policy.requiredDice).toEqual(['k1', 'k2', 'k3', 'k4']); // без 'k5'
    expect(policy.requiredDice).not.toContain('k5');
    // Каменный остаётся той же гранью (policy не трогает стол; §12).
    expect(dieById(state.table, 'k5').face).toBe(2);
  });

  test('0 незачётных с Каменным: «Перебросить все» — все кости стола без Каменного', () => {
    const state = fixture(STONE_ALL_SCORING);
    const policy = assertRollPolicyPure(state);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.requiredDice).toEqual(['g1', 'g2']); // 'g3' — Каменный, исключён
  });

  test('переброс незачётных (3–4): состав — только незачётные, Каменный и затопленная вне набора', () => {
    const state = fixture(STONE_UNSC);
    const policy = assertRollPolicyPure(state);
    expect(policy.obligation).toBe('reroll-unscoring');
    // allUnscoring считает и грань Каменного (u4: 4 — счёт «3 или 4 незачётные»),
    // но unscoring (состав переброса) — без неё.
    expect(policy.requiredDice).toEqual(['u1', 'u2', 'u3']);
    expect(policy.requiredDice).not.toContain('u4');
  });

  test('Дубль только при участии грани Каменного (2+2): переброс всей руки без Каменного', () => {
    const state = fixture(STONE_DBLMIN);
    const policy = assertRollPolicyPure(state);
    // E2 §3.3: грань Каменного учитывается при распознавании Дубля…
    expect(policy.isDouble).toBe(true);
    expect(policy.obligation).toBe('reroll-all');
    expect(policy.recordAllowed).toBe(false);
    // …но сам Каменный в состав переброса не входит.
    expect(policy.requiredDice).toEqual(['v1']);
  });

  test('REROLL из точки проверки: рука без Каменного перебросана — Каменный тем же экземпляром и гранью, банк сохранён', () => {
    const state = fixture(STONE_DBL);
    const t = reduce(state, { type: 'REROLL' });
    expect(t.rejected).toBeNull();
    // Story-005 (исход R4): состав k1..k4 на seed42 даёт грани 1,4,2,5;
    // 2 из 4 зачётные — часть → возврат в точку выбора (§3.4 п.2).
    expect(t.state.phase).toBe('choice');
    expect(t.state.table).not.toBe(state.table); // бросок состоялся (E2: все, кроме Каменного)
    expect(t.state.rng.playerRolls).not.toBe(state.rng.playerRolls);
    expect(dieById(t.state.table, 'k1').face).toBe(1);
    expect(dieById(t.state.table, 'k2').face).toBe(4);
    expect(dieById(t.state.table, 'k3').face).toBe(2);
    expect(dieById(t.state.table, 'k4').face).toBe(5);
    expect(dieById(t.state.table, 'k5').face).toBe(2); // Каменный — той же гранью (§12/E2)
    expect(dieById(t.state.table, 'k5')).toBe(state.table[4]); // тот же экземпляр
    expect(t.state.bank.current).toBe(100); // банк сохраняется (R3/§3.6)
    // k3=2 с Каменным k5=2 — Дубль по граням (E2): проверка обязательств
    // закрыла запись до нового переброса (§3.3).
    expect(rollPolicy(t.state).obligation).toBe('reroll-all');
    expect(reduce(t.state, { type: 'RECORD' }).state).toBe(t.state);
  });
});

// ─── AC-2: зачёт каждого броска; в текущем ходу Каменный не перебрасывается ───

describe('story-002 AC-2: Каменный идёт в зачёт; не бросается и не переворачивается в текущем ходу', () => {
  test('грань Каменного участвует в оценке броска (scoreRoll, §3.3 «идёт в зачёт»)', () => {
    // Каменный q1 с зачётной 1 — первая позиция набора [1,2,2].
    const result = scoreRoll(STONE_SCORE_TABLE.map((d) => d.face));
    const single = result.breakdown.find((e) => e.kind === 'single');
    expect(single).toBeDefined();
    expect(single?.kind === 'single' && single.face).toBe(1);
    expect(single?.kind === 'single' && single.score).toBe(registry.tables.single_face_scores[1]);
    expect(result.total).toBe(registry.tables.single_face_scores[1]);
    // Незачётный остаток очков не даёт, но остаётся частью стола (§1/§2).
    expect(result.leftover.map((l) => l.face)).toEqual([2, 2]);
  });

  test('грань незачётного Каменного считается в обязательствах, но сам он никогда в покрытии (все фазы)', () => {
    for (const phase of ALL_PHASES) {
      const state = fixture(STONE_UNSC, { phase });
      const policy = assertRollPolicyPure(state);
      expect(policy.requiredDice, `фаза ${phase}`).not.toContain('u4');
    }
    // Классификация §3.3 по фактическим граням: u1(2),u2(3),u3(6),u4(4,stone) —
    // 4 незачётных (счёт включает грань Каменного), Дубля нет → «reroll-unscoring»;
    // при равной грани (2+2, STONE_DBLMIN) Дубль возникает именно из-за Каменного.
    expect(rollPolicy(fixture(STONE_UNSC)).obligation).toBe('reroll-unscoring');
    expect(rollPolicy(fixture(STONE_DBLMIN)).isDouble).toBe(true);
  });

  test('ROLL (виртуальный): бросается состав без Каменного; playerRolls продвинут ровно на |состав|', () => {
    const state = fixture(STONE_ROLL, { phase: 'roll' });
    const required = rollPolicy(state).requiredDice;
    expect(required).toEqual(['r1']); // незачётные без Каменного(r3)/затопленной(f1)
    const t = reduce(state, { type: 'ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('accepted');
    // Каменный/затопленная/зачётная — те же экземпляры; покрытая r1 — перевёрнута.
    expect(dieById(t.state.table, 'r3')).toBe(state.table[2]);
    expect(dieById(t.state.table, 'r3').face).toBe(6);
    expect(dieById(t.state.table, 'f1')).toBe(state.table[3]);
    expect(dieById(t.state.table, 'r2')).toBe(state.table[1]);
    expect(dieById(t.state.table, 'r1')).not.toBe(state.table[0]);
    // RNG: без скрытых бросков за Каменный — поток равен ровно |required| вызовам
    // nextInt (ADR-0006); мировой поток не тронут.
    expect(t.state.rng.playerRolls).toEqual(advanceByDraws(state.rng.playerRolls, required.length));
    expect(t.state.rng.world).toBe(state.rng.world);
  });

  test('ENTER_FACES (физический ввод): покрывается состав без Каменного; тот же грань до ЗАПИСИ', () => {
    const state = fixture(STONE_ROLL, { phase: 'roll' });
    const t = reduce(state, { type: 'ENTER_FACES', faces: { r1: 5 } });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('accepted');
    expect(dieById(t.state.table, 'r1').face).toBe(5);
    expect(dieById(t.state.table, 'r3')).toBe(state.table[2]); // Каменный — та же ссылка/грань
    expect(dieById(t.state.table, 'r3').face).toBe(6);
    // Потоки не двигаются от физического ввода (story-008 контракт).
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    expect(t.state.rng.world).toBe(state.rng.world);
  });
});

// ─── AC-3: RECORD сохраняет слот/грань; конец боя очищает ───

describe('story-002 AC-3: сброс стола при RECORD сохраняет Каменного; завершение боя снимает всё', () => {
  // Оркестрация RECORD — turn-machine-007; здесь контракт перехода зачарований
  // (classes-007): recordResetTable/applyRecordReset и battleEndClearTable/
  // applyBattleEnd — чистые функции, вход не мутируется.

  test('recordResetTable: Каменный остаётся тем же экземпляром (слот/грань/enchant), прочие сброшены', () => {
    const st = stone('k5', 2, { enchant: 'burning', enchantOwner: 'char-b' });
    const table = [die('d1', 1), st, die('d2', 3, { enchant: 'frozen', enchantOwner: 'char-b' })];
    const before = structuredClone(table);
    const reset = recordResetTable(table);
    expect(table).toEqual(before); // вход не мутирован
    expect(reset).toEqual([st]);
    expect(reset[0]).toBe(st); // та же ссылка: id/грань/слот/enchant/enchantOwner сохранены
    expect(reset[0].face).toBe(2);
    expect(reset[0].enchant).toBe('burning');
    expect(reset[0].enchantOwner).toBe('char-b');
  });

  test('recordResetTable: нечего сбрасывать (пусто/только Каменные) — та же ссылка; затопленный Каменный — по типу (камень остаётся)', () => {
    const empty: readonly DieInstance[] = [];
    expect(recordResetTable(empty)).toBe(empty);
    const onlyStones = [stone('s1', 2), stone('s2', 5)];
    expect(recordResetTable(onlyStones)).toBe(onlyStones);
    // §12: тип Каменного сохраняется при затоплении → сброс RECORD его не выводит;
    // полное удаление — только конец боя (applyBattleEnd ниже).
    const fs = stone('fs', 2, { flooded: true });
    expect(recordResetTable([fs, die('d', 3)])).toEqual([fs]);
    expect(recordResetTable([fs, die('d', 3)])[0]).toBe(fs);
  });

  test('applyRecordReset: новая ветка только table; банк/бой/журнал/RNG — те же ссылки; нечего — тот же state', () => {
    const st = stone('k5', 2);
    const state = fixture([die('d1', 1), st]);
    const next = applyRecordReset(state);
    expect(next).not.toBe(state);
    expect(next.table).toEqual([st]);
    expect(next.table[0]).toBe(st);
    expect(next.bank).toBe(state.bank); // банк/закреплённое/урон — turn-machine-007
    expect(next.party).toBe(state.party);
    expect(next.battle).toBe(state.battle);
    expect(next.journal).toBe(state.journal);
    expect(next.rng).toBe(state.rng);
    // Повторный вызов идентичен; детерминизм (ADR-0002).
    expect(applyRecordReset(state)).toEqual(next);
    // Стол без сбрасываемых костей — тот же объект state (без аллокации).
    const stoneOnly = fixture([st]);
    expect(applyRecordReset(stoneOnly)).toBe(stoneOnly);
  });

  test('battleEndClearTable/applyBattleEnd: конец боя снимает все кости включая Каменного; чисто — те же ссылки', () => {
    const st = stone('k5', 2, { enchant: 'electrified', enchantOwner: 'char-b' });
    const state = fixture([die('d1', 1), st]);
    expect(battleEndClearTable(state.table)).toEqual([]);
    const next = applyBattleEnd(state);
    expect(next.table).toEqual([]); // Каменный уходит с боем; зачарование снято вместе
    expect(next.battle).toBeNull(); // новый бой — чистый стол
    expect(next.bank).toBe(state.bank);
    expect(next.party).toBe(state.party);
    expect(state.table).toHaveLength(2); // вход не мутирован
    const clean = { ...state, table: [] as const, battle: null };
    expect(applyBattleEnd(clean)).toBe(clean); // идемпотентно без аллокации
    expect(applyBattleEnd(state)).toEqual(next); // детерминизм
  });
});

// ─── AC-4: затопленный Каменный — инварианты фикстуры ───

describe('story-002 AC-4: затопленный Каменный не бросается и не вступает во взаимодействия текущего хода', () => {
  // Полная механика Удочки/Болота (§10/§8.4: вытягивание из затопления, заряды,
  // превращение типа) — Feature artifacts/dice-types (Out of Scope story). Здесь
  // инварианты движка на фикстуре: покрытие/бросок/оверрайд-ввод не затрагивают
  // fs, зачарование затопленного отклоняется (§8.4), снятие — только конец боя.

  test('затопленный Каменный никогда в requiredDice и не переворачивается ROLL ни в одной фазе', () => {
    for (const phase of ALL_PHASES) {
      const state = fixture(FSTONE, { phase });
      expect(rollPolicy(state).requiredDice, `фаза ${phase}`).not.toContain('fs');
    }
    const state = fixture(FSTONE, { phase: 'roll' });
    const required = rollPolicy(state).requiredDice;
    expect(required).toEqual(['n1', 'n2']); // незачётные обычные; fs — камень и в воде
    const t = reduce(state, { type: 'ROLL' });
    expect(t.rejected).toBeNull();
    expect(dieById(t.state.table, 'fs')).toBe(state.table[0]); // тот же экземпляр/грань
    expect(dieById(t.state.table, 'fs').face).toBe(2);
    expect(t.state.rng.playerRolls).toEqual(advanceByDraws(state.rng.playerRolls, required.length));
  });

  test('ввод с затопленным Каменным в наборе отклоняется; стол не меняется', () => {
    const state = fixture(FSTONE, { phase: 'roll' });
    const t = reduce(state, { type: 'ENTER_FACES', faces: { n1: 1, n2: 5, fs: 1 } });
    assertRussianReason(t.rejected);
    expect(t.state).toBe(state);
    expect(dieById(state.table, 'fs').face).toBe(2);
  });

  test('ENCHANT затопленного Каменного отклонён (§8.4: затопленный не зачаровывается), state тот же', () => {
    const state = fixture(FSTONE, { phase: 'accepted' });
    const t = reduce(state, { type: 'ENCHANT', die: 'fs', enchant: 'burning' });
    const reason = assertRussianReason(t.rejected);
    expect(reason).toContain('§8.4');
    expect(t.state).toBe(state);
    expect(dieById(state.table, 'fs').enchant).toBeNull();
  });
});

// ─── AC-5: gate ENTER_FACES — ввод с Каменным отклоняется ───

describe('story-002 AC-5: частичный/избыточный ввод с Каменным отклоняется, state не меняется', () => {
  test('полный состав + ключ Каменного → reject с русской причиной; state/RNG/журнал не тронуты', () => {
    const state = fixture(STONE_ROLL, { phase: 'roll' });
    const t = reduce(state, { type: 'ENTER_FACES', faces: { r1: 5, r3: 1 } });
    const reason = assertRussianReason(t.rejected);
    expect(reason).toContain('набор костей');
    expect(t.state).toBe(state); // reject — referentially equal (gate ДО RNG/журнала)
    expect(t.state.journal).toBe(state.journal);
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    expect(dieById(state.table, 'r3').face).toBe(6); // Каменный не перевернут
  });

  test('неполный ввод (без обязательной r1) и ключ затопленной → reject; контраст: точный состав принят', () => {
    const state = fixture(STONE_ROLL, { phase: 'roll' });
    expect(assertRussianReason(reduce(state, { type: 'ENTER_FACES', faces: {} }).rejected)).toContain('набор костей');
    expect(reduce(state, { type: 'ENTER_FACES', faces: { r1: 5, f1: 6 } }).rejected).not.toBeNull();
    // Конвенция-детерминизм (ADR-0002): два reduce одного входа — равные журналы.
    const a = reduce(state, { type: 'ENTER_FACES', faces: { r1: 5 } });
    const b = reduce(state, { type: 'ENTER_FACES', faces: { r1: 5 } });
    expect(a.state).toEqual(b.state);
    expect(a.state.journal.hash).toBe(b.state.journal.hash);
    expect(a.state).not.toBe(b.state); // иммутабельность: новый снимок, не мутация входа
    expect(state.table.map((d) => d.face)).toEqual([2, 5, 6, 3]); // вход не мутирован
  });
});

// ─── Мутационная инфраструктура (откат через os.tmpdir, конвенция story-001) ───

type PolicyModule = {
  rollPolicy: typeof rollPolicy;
};

/** Загружает мутант policy.ts: замены обязаны найтись. */
async function loadPolicyMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: PolicyModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-stone-policy-'));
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта
    // (конвенция obligations/policy_scaffold). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as PolicyModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

type ReducerModule = { reduce: typeof reduce };

/** Загружает мутант reducer.ts (конвенция story-001): зависимости — .mjs-копии. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-stone-reducer-'));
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
    // намеренная загрузка модуля-мутанта. Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

type TransitionModule = {
  recordResetTable: typeof recordResetTable;
};

/** Загружает мутант enchant-transition.ts: type-only импорт — файл самодостаточен. */
async function loadTransitionMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: TransitionModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-stone-transition-'));
  try {
    let mutated = readFileSync(transitionPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в enchant-transition.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'enchant-transition-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime — намеренная загрузка модуля-мутанта.
    // Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as TransitionModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── Мутационные проверки чувствительности (QA: мутация → тест падает) ───

describe('story-002 QA: мутации обязаны делать соответствующую AC-проверку красной (основной код зелёный)', () => {
  test('мутация «Каменный в составе переброса всей руки» → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      {
        from: "        if (die.type === 'stone' || die.flooded) continue;\n        requiredDice.push(die.id);",
        to: '        requiredDice.push(die.id);',
      },
    ]);
    try {
      const state = fixture(STONE_DBL);
      // Мутант включает Каменного в обязательный переброс — E2 (§3.3) нарушен.
      expect(mod.rollPolicy(state).requiredDice).toContain('k5');
    } finally {
      cleanup();
    }
    // Реальный policy после отката: Каменный вне состава.
    expect(rollPolicy(fixture(STONE_DBL)).requiredDice).not.toContain('k5');
  });

  test('мутация «переброс Каменного в текущем ходу» (фаза roll) → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      {
        from: "        if (die.type === 'stone' || die.flooded) continue;\n        if (!isScoringFace(die.face)) requiredDice.push(die.id);",
        to: '        if (!isScoringFace(die.face)) requiredDice.push(die.id);',
      },
    ]);
    try {
      const state = fixture(STONE_ROLL, { phase: 'roll' });
      // Мутант бросает Каменный в текущем ходу (§12 «не участвует в перебросах
      // текущего хода» нарушен).
      expect(mod.rollPolicy(state).requiredDice).toContain('r3');
    } finally {
      cleanup();
    }
    expect(rollPolicy(fixture(STONE_ROLL, { phase: 'roll' })).requiredDice).not.toContain('r3');
  });

  test('мутация «Каменный переворачивается при покрытии» → AC-2/AC-5 падают; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '    const face = byId.get(d.id);\n    return face === undefined ? d : { ...d, face };',
        to: '    const face = byId.get(d.id) ?? (d.face === 1 ? 6 : d.face - 1);\n    return { ...d, face };',
      },
    ]);
    try {
      const state = fixture(STONE_ROLL, { phase: 'roll' });
      const t = mod.reduce(state, { type: 'ENTER_FACES', faces: { r1: 5 } });
      expect(t.rejected).toBeNull();
      // Мутант переворачивает непокрытые кости, включая Каменный (E2 нарушен).
      expect(t.state.table.find((d) => d.id === 'r3')?.face).not.toBe(6);
    } finally {
      cleanup();
    }
    // Реальный reducer после отката: непокрытые кости (Каменный) — те же ссылки.
    const state = fixture(STONE_ROLL, { phase: 'roll' });
    const t = reduce(state, { type: 'ENTER_FACES', faces: { r1: 5 } });
    expect(t.state.table.find((d) => d.id === 'r3')).toBe(state.table[2]);
  });

  test('мутация «ввод с Каменным принимается» (gate снят) → AC-5 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '  if (!coversExactly) {', to: '  if (false) {' },
    ]);
    try {
      const state = fixture(STONE_ROLL, { phase: 'roll' });
      const t = mod.reduce(state, { type: 'ENTER_FACES', faces: { r1: 5, r3: 1 } });
      // Мутант принимает ввод с Каменным в наборе и переворачивает его (§12/E2).
      expect(t.rejected).toBeNull();
      expect(t.state.table.find((d) => d.id === 'r3')?.face).toBe(1);
    } finally {
      cleanup();
    }
    const state = fixture(STONE_ROLL, { phase: 'roll' });
    const t = reduce(state, { type: 'ENTER_FACES', faces: { r1: 5, r3: 1 } });
    expect(t.rejected).not.toBeNull();
    expect(t.state).toBe(state);
  });

  test('мутация «RECORD убирает Каменный» → AC-3 падает; откат чист', async () => {
    const { mod, cleanup } = await loadTransitionMutant([
      { from: "return table.filter((d) => d.type === 'stone');", to: "return table.filter((d) => d.type !== 'stone');" },
    ]);
    try {
      const st = stone('k5', 2);
      // Мутант сбрасывает Каменный при RECORD и оставляет прочие (§12/§3.4 E2).
      expect(mod.recordResetTable([die('d1', 1), st])).toEqual([die('d1', 1)]);
    } finally {
      cleanup();
    }
    const st = stone('k5', 2);
    expect(recordResetTable([die('d1', 1), st])).toEqual([st]);
    expect(recordResetTable([die('d1', 1), st])[0]).toBe(st);
  });
});
