import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { journalsEqual } from '../../../src/engine/src/core/journal';
import { equalModuloMode } from '../../../src/engine/src/core/mode-equality';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { reduce } from '../../../src/engine/src/core/reducer';
import { replay, serializeRun } from '../../../src/engine/src/core/replay';
import type { RunRecord } from '../../../src/engine/src/core/replay';
import * as rngDrawsMod from '../../../src/engine/src/core/rng-draws';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { DieId, Face, RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';

// Story-003 (foundation-replay) AC-4: физический и виртуальный прогоны одной
// партии дают равные итоги по equalModuloMode (ADR-0006, компаратор engine-core
// story-009 — импортируется, не дублируется). Источник — QA-кейсы story
// (QL-STORY-READY 2026-11-23, REP-003 AC-4), control-manifest Foundation.
//
// SCOPE (согласовано с Main 2026-11-24): равенство режимов проверено на
// reduce-цепочках от roll-фикстуры (паттерн story-009 mode_equality.test.ts).
// Полный replay behavioral-партии (altar→roll→броски) DEFERRED Core turn-machine:
// в Foundation-каркасе перехода altar→roll нет, из blank-state достижимы только
// INIT_RUN/SET_AUTO_ROLLS — replay(record) от createInitialState не может принять
// ROLL/ENTER_FACES. Буква «replay обеих» для полного behavioral flow закрывается
// в Core/golden-run (story-005). Здесь: (1) кросс-режимное равенство на цепочках
// от roll-фикстуры; (2) детерминизм replay на достижимых записях отдельно.
//
// Все проверки детерминированы (фикстуры seed=16, без Math.random/таймеров/DOM).

/** Сид фикстур story (адаптация story-001 turn-machine 2026-11-24: цепочки
 * ROLL→EVALUATE_ROLL→RECORD/LOCK обязаны попадать в точку выбора §3.3 без Дубля;
 * seed=42 давал Дубль → gate обязательств отклоняет запись). */
const SEED = 16;

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Канонический INIT_RUN с материализованным сидом (позиционные CharacterId). */
function initAction(seed: number = SEED): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['char-a'] };
}

/**
 * Roll-фикстура: реальный INIT_RUN из blank-state (партия/маршрут/RNG из сида),
 * затем фаза 'roll' задаётся напрямую — переход altar→roll DEFERRED Core
 * turn-machine (конвенция makeState reducer_rng_gate/mode_equality). Стол пуст →
 * покрытие первого броска — вся рука (rollPolicy, dice_count из реестра).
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

/** Грань д6, отличная от заданной (детерминированный выбор из домена реестра). */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

function otherFace(face: Face): Face {
  const other = D6_FACES.find((f) => f !== face);
  if (other === undefined) throw new Error('Домен граней реестра пуст');
  return other;
}

/**
 * Виртуальная последовательность от roll-фикстуры: ROLL → EVALUATE_ROLL → RECORD →
 * ROLL → EVALUATE_ROLL → LOCK. Фактические грани каждого броска ИЗВЛЕКАЮТСЯ из
 * состояния после ROLL (только кости покрытия rollPolicy — набор ENTER_FACES).
 */
function virtualSequence(start: RunState): {
  final: RunState;
  actions: Action[];
  rolls: Array<Record<DieId, Face>>;
} {
  const actions: Action[] = [];
  const rolls: Array<Record<DieId, Face>> = [];
  let s = start;
  const roll = (): void => {
    const required = rollPolicy(s).requiredDice;
    const action: Action = { type: 'ROLL' };
    s = accepted(s, action);
    actions.push(action);
    // Фактические грани прогона: читаются из стола после принятого ROLL.
    const byId = new Map(s.table.map((d) => [d.id, d.face]));
    const faces: Record<DieId, Face> = {};
    for (const id of required) {
      const face = byId.get(id);
      if (face === undefined) throw new Error(`Кость ${id} отсутствует на столе после ROLL`);
      faces[id] = face;
    }
    rolls.push(faces);
  };
  const step = (action: Action): void => {
    s = accepted(s, action);
    actions.push(action);
  };
  roll();
  step({ type: 'EVALUATE_ROLL' });
  step({ type: 'RECORD' });
  roll();
  step({ type: 'EVALUATE_ROLL' });
  // turn-machine-007: после RECORD стол сброшен ЯВНО (applyRecordReset) — второй
  // бросок идёт всей рукой (§3.1 «вся доступная рука, когда стол пуст или сброшен»),
  // итог оценки может НЕ попасть в точку выбора (обязательство §3.3 / предшественник
  // сгорания). Финальное действие выбирается по состоянию (детерминировано и
  // симметрично обоим режимам): в точке выбора — LOCK, иначе каркасное
  // USE_CONSUMABLE (не двигает RNG/фазу, журнал — тот же в обоих режимах).
  const tail: Action = rollPolicy(s).choicePoint ? { type: 'LOCK' } : { type: 'USE_CONSUMABLE', item: 'beer' };
  step(tail);
  return { final: s, actions, rolls };
}

/** Физическая последовательность: те же действия, ROLL заменён ENTER_FACES тех же граней F. */
function physicalSequence(start: RunState, rolls: ReadonlyArray<Record<DieId, Face>>): {
  final: RunState;
  actions: Action[];
} {
  const actions: Action[] = [];
  let s = start;
  let rollIndex = 0;
  const enter = (): void => {
    const action: Action = { type: 'ENTER_FACES', faces: rolls[rollIndex] };
    rollIndex++;
    s = accepted(s, action);
    actions.push(action);
  };
  const step = (action: Action): void => {
    s = accepted(s, action);
    actions.push(action);
  };
  enter();
  step({ type: 'EVALUATE_ROLL' });
  step({ type: 'RECORD' });
  enter();
  step({ type: 'EVALUATE_ROLL' });
  // turn-machine-007: хвост как в virtualSequence — по состоянию (тот же выбор
  // в обоих режимах: точки выбора/граней совпадают).
  const tail: Action = rollPolicy(s).choicePoint ? { type: 'LOCK' } : { type: 'USE_CONSUMABLE', item: 'beer' };
  step(tail);
  return { final: s, actions };
}

/** Достижимая из blank-state запись: INIT_RUN + N×SET_AUTO_ROLLS (для replay-детерминизма). */
function reachableRecord(n: number): RunRecord {
  const actions: Action[] = [initAction()];
  for (let i = 0; i < n; i++) actions.push({ type: 'SET_AUTO_ROLLS', enabled: i % 2 === 0 });
  const afterInit = accepted(blankState(), initAction());
  return serializeRun(afterInit, actions);
}

// ─── AC-4: физика/виртуал равны modulo mode; строгое сравнение падает by design ───

describe('story-003 AC-4: одинаковые фактические грани → equalModuloMode=true; строгий deep-equal=false by design', () => {
  test('виртуал(ROLL, сид S) vs физика(ENTER_FACES тех же извлечённых граней) → equalModuloMode=true', () => {
    const start = rollFixture();
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    expect(virtual.rolls.length).toBe(2); // несколько бросков
    // Компаратор engine-core 009 импортируется, не дублируется.
    expect(equalModuloMode(virtual.final, physical.final)).toBe(true);
  });

  test('строгий deep-equal finalV/finalP падает by design (rng.playerRolls и mode-записи журнала различаются)', () => {
    const start = rollFixture();
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    expect(equalModuloMode(virtual.final, physical.final)).toBe(true);
    // «Идентичные RunState» без исключений — нет: различаются playerRolls и mode-записи.
    expect(virtual.final).not.toEqual(physical.final);
    expect(JSON.stringify(virtual.final)).not.toBe(JSON.stringify(physical.final));
    expect(journalsEqual(virtual.final.journal, physical.final.journal)).toBe(false);
    // playerRolls: виртуал продвинул поток, физика — нет.
    expect(virtual.final.rng.playerRolls.state).not.toBe(physical.final.rng.playerRolls.state);
    expect(physical.final.rng.playerRolls).toEqual(start.rng.playerRolls);
    // Mode-записи журнала: типы событий ROLL vs ENTER_FACES.
    const vTypes = [...virtual.final.journal.segments.flat(), ...virtual.final.journal.tail].map((e) => e.type);
    const pTypes = [...physical.final.journal.segments.flat(), ...physical.final.journal.tail].map((e) => e.type);
    expect(vTypes.filter((t) => t === 'ROLL').length).toBe(2);
    expect(pTypes.filter((t) => t === 'ENTER_FACES').length).toBe(2);
  });

  test('rng.world идентичен в обоих режимах (мировой поток не зависит от режима костей)', () => {
    const start = rollFixture();
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    expect(virtual.final.rng.world).toEqual(physical.final.rng.world);
    // Броски игрока не двигают мировой поток: world как после INIT_RUN.
    expect(virtual.final.rng.world.state).toBe(start.rng.world.state);
    expect(physical.final.rng.world.state).toBe(start.rng.world.state);
  });

  test('ENTER_FACES не продвигает ни один поток (счётчик draws nextInt = 0)', () => {
    const start = rollFixture();
    const required = rollPolicy(start).requiredDice;
    expect(required.length).toBe(registry.constants.dice_count);
    const faces = Object.fromEntries(required.map((id) => [id, D6_FACES[0]]));
    const drawSpy = vi.spyOn(rngDrawsMod, 'nextInt');
    try {
      const physical = accepted(start, { type: 'ENTER_FACES', faces });
      // Ни одного draw: оба потока те же по состоянию.
      expect(drawSpy).not.toHaveBeenCalled();
      expect(physical.rng.world.state).toBe(start.rng.world.state);
      expect(physical.rng.playerRolls.state).toBe(start.rng.playerRolls.state);
      // Положительный контроль: ROLL потребляет playerRolls (≥1 draw на кость набора).
      drawSpy.mockClear();
      const virtual = accepted(start, { type: 'ROLL' });
      expect(drawSpy.mock.calls.length).toBeGreaterThanOrEqual(required.length);
      expect(virtual.rng.playerRolls.state).not.toBe(start.rng.playerRolls.state);
      expect(virtual.rng.world.state).toBe(start.rng.world.state);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('намеренно иные грани → equalModuloMode=false (чувствительность компаратора)', () => {
    const start = rollFixture();
    const virtual = accepted(start, { type: 'ROLL' });
    const required = rollPolicy(start).requiredDice;
    const byId = new Map(virtual.table.map((d) => [d.id, d.face]));
    // Каждая грань заменена на отличную (домен реестра) — покрытие то же, грани иные.
    const wrong: Record<DieId, Face> = {};
    for (const id of required) {
      const face = byId.get(id);
      if (face === undefined) throw new Error(`Кость ${id} отсутствует на столе после ROLL`);
      wrong[id] = otherFace(face);
    }
    const physical = accepted(start, { type: 'ENTER_FACES', faces: wrong });
    expect(equalModuloMode(virtual, physical)).toBe(false);
    // Стол различается фактически (не только mode-записи журнала).
    expect(virtual.table).not.toEqual(physical.table);
  });
});

// ─── AC-4 (replay-детерминизм): replay достижимых записей воспроизводит итог ───

describe('story-003 AC-4: детерминизм replay на достижимых записях (Foundation-набор)', () => {
  test('два replay одной записи → идентичный final; equalModuloMode(final1, final2)=true', () => {
    const record = reachableRecord(8);
    const a = replay(record);
    const b = replay(record);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.final).toEqual(b.final);
    expect(a.final.journal.hash).toBe(b.final.journal.hash);
    expect(a.final.journal.length).toBe(b.final.journal.length);
    expect(a.final.rng).toEqual(b.final.rng);
    expect(equalModuloMode(a.final, b.final)).toBe(true);
  });

  test('replay записи воспроизводит прямую reduce-цепочку (сид+действия → тот же итог)', () => {
    const record = reachableRecord(5);
    const result = replay(record);
    expect(result.ok).toBe(true);
    let direct = blankState();
    for (const action of record.actions) direct = accepted(direct, action);
    expect(result.final).toEqual(direct);
    expect(equalModuloMode(result.final, direct)).toBe(true);
  });

  test('разные сиды → разные итоги (чувствительность детерминизма к сиду записи)', () => {
    const recordA = reachableRecord(3);
    const afterInitB = accepted(blankState(), initAction(43));
    const actionsB: Action[] = [initAction(43), { type: 'SET_AUTO_ROLLS', enabled: true }, { type: 'SET_AUTO_ROLLS', enabled: false }, { type: 'SET_AUTO_ROLLS', enabled: true }];
    const recordB = serializeRun(afterInitB, actionsB);
    const a = replay(recordA);
    const b = replay(recordB);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.final.journal.hash).not.toBe(b.final.journal.hash);
    expect(a.final.rng.world.seed).not.toBe(b.final.rng.world.seed);
    expect(equalModuloMode(a.final, b.final)).toBe(false);
  });
});
