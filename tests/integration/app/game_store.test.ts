/// <reference lib="dom" />
// Story-001 (presentation-app-store): app/store — Zustand-адаптер reducer'а.
// QA-кейсы истории (Given/When/Then, lean mode — QL-STORY-READY skipped):
// AC-1 dispatch→reduce→атомарный set; AC-2 rejected хранится/очищается;
// AC-3 Action-лог только принятых + NEW_RUN сброс; AC-4 инициализация +
// материализация сида ДО логирования; AC-5 режим костей app-local + равенство
// режимов по equalModuloMode (компаратор engine-core 009, не дублируется).
//
// Детерминировано: фикстуры seed=16 (конвенция engine replay_modes/mode_equality:
// цепочки ROLL→EVALUATE_ROLL→RECORD попадают в точку выбора §3.3 без Дубля),
// crypto.getRandomValues мокируется фиксированным uint32; без таймеров/wall-clock.
// Фаза 'roll'/'lost' задаётся фикстурой НА КОНСТРУИРОВАНИИ store (конвенция
// makeState/rollFixture engine-тестов: перехода altar→roll в каркасе нет);
// runtime-канал записи игрового состояния у store отсутствует — только dispatch.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { StoreApi } from 'zustand/vanilla';
import { reduce } from '@gm/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '@gm/engine/src/core/state';
import type { DieId, Face, RunState } from '@gm/engine/src/core/state';
import type { Action } from '@gm/engine/src/core/action';
import { importRun, replay, serializeRun } from '@gm/engine/src/core/replay';
import { firstDivergence } from '@gm/engine/src/core/journal';
import { generateRun } from '@gm/engine/src/run/generate';
import { equalModuloMode } from '@gm/engine/src/core/mode-equality';
import { legalActions, rollPolicy, suggestions } from '@gm/engine/src/core/policy';
import { registry } from '@gm/engine/src/data/registry';
import {
  createGameStore,
  selectDiceMode,
  useGameStore,
} from '../../../src/app/src/store/game-store';
import type { GameStore, RejectedAction } from '../../../src/app/src/store/game-store';
// Namespace-импорты для typeof-типизации importOriginal (модуль уже загружается
// именованными импортами выше; тип берётся из top-level импорта, не inline).
import * as EngineReducerModule from '@gm/engine/src/core/reducer';
import * as EngineStateModule from '@gm/engine/src/core/state';
import * as EngineGenerateModule from '@gm/engine/src/run/generate';
import * as EngineReplayModule from '@gm/engine/src/core/replay';

// Шпионы engine-контракта (Vitest 5: top-level mock, importOriginal сохраняет
// остальные экспорты). Относительные импорты engine ('./state', '../run/generate')
// резолвятся в те же модули — шпион видит вызовы внутри reduce.
vi.mock('@gm/engine/src/core/reducer', async (importOriginal) => {
  const actual = await importOriginal<typeof EngineReducerModule>();
  return { ...actual, reduce: vi.fn(actual.reduce) };
});
vi.mock('@gm/engine/src/core/state', async (importOriginal) => {
  const actual = await importOriginal<typeof EngineStateModule>();
  return { ...actual, createInitialState: vi.fn(actual.createInitialState) };
});
vi.mock('@gm/engine/src/run/generate', async (importOriginal) => {
  const actual = await importOriginal<typeof EngineGenerateModule>();
  return { ...actual, generateRun: vi.fn(actual.generateRun) };
});
vi.mock('@gm/engine/src/core/replay', async (importOriginal) => {
  const actual = await importOriginal<typeof EngineReplayModule>();
  return { ...actual, serializeRun: vi.fn(actual.serializeRun) };
});

/** Сид фикстур (конвенция engine replay_modes/mode_equality). */
const SEED = 16;
/** Сид второго забега для NEW_RUN-сброса лога (AC-3). */
const SEED_B = 27;
/** Фиксированный uint32 мок-сида crypto (AC-4): [0, 2^32). */
const FIXED_SEED = 0xdeadbeef;

// ─── Фикстуры на реальном engine ───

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

/** Сужение Action до INIT_RUN runtime-проверкой дискриминанта (без inline-cast). */
function asInitRun(action: Action): Extract<Action, { type: 'INIT_RUN' }> {
  if (action.type !== 'INIT_RUN') throw new Error(`Ожидался INIT_RUN, получен ${action.type}`);
  return action;
}

/** Store, инициализированный состоянием после INIT_RUN (dispatch, реальный engine). */
function initializedStore(seed: number = SEED): StoreApi<GameStore> {
  const store = createGameStore();
  store.getState().dispatch(initAction(seed));
  const { rejected } = store.getState();
  if (rejected !== null) throw new Error(rejected.reason);
  return store;
}

/**
 * Roll-фикстура: реальный INIT_RUN из blank-state, затем фаза 'roll' задаётся
 * напрямую (переход altar→roll DEFERRED; конвенция makeState/rollFixture
 * engine-тестов reducer_rng_gate/mode_equality/replay_modes). Стол пуст →
 * покрытие первого броска — вся рука (rollPolicy, dice_count из реестра).
 */
function rollFixture(seed: number = SEED): RunState {
  const t = reduce(blankState(), initAction(seed));
  if (t.rejected !== null) throw new Error(t.rejected);
  return { ...t.state, phase: 'roll' };
}

/** Lost-фикстура для NEW_RUN (gate фазы 'lost'; конвенция makeState engine-тестов). */
function lostFixture(seed: number = SEED): RunState {
  return { ...initializedStore(seed).getState().run, phase: 'lost' };
}

/** Домен граней д6 из реестра (детерминированный выбор, без хардкода). */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

/** Зачётные грани домена (реестр single_face_scores; предикат engine — isScoringFace). */
const SCORING_FACES: readonly Face[] = D6_FACES.filter(
  (f) => registry.tables.single_face_scores[f] !== undefined,
);

/**
 * Другая зачётная грань: состав незачётных не меняется → классификация §3.3
 * остаётся точкой выбора (RECORD легален), но банк/урон иные — чувствительность
 * компаратора без нелегальной фикстуры (замена всех граней давала Дубль).
 */
function flipScoringFace(face: Face): Face {
  const other = SCORING_FACES.find((f) => f !== face);
  if (other === undefined) throw new Error('В домене реестра одна зачётная грань');
  return other;
}

/** Dispatch принятого действия; неожиданный reject — ошибка фикстуры. */
function acceptedDispatch(store: StoreApi<GameStore>, action: Action): void {
  store.getState().dispatch(action);
  const { rejected } = store.getState();
  if (rejected !== null) throw new Error(`Неожиданный reject: ${rejected.reason}`);
}

/**
 * Хвост цепочки по состоянию (симметричен обоим режимам, конвенция
 * replay_modes): в точке выбора — LOCK, иначе каркасное USE_CONSUMABLE
 * (не двигает RNG/фазу; журнал тот же в обоих режимах).
 */
function tailAction(store: StoreApi<GameStore>): Action {
  return rollPolicy(store.getState().run).choicePoint
    ? { type: 'LOCK' }
    : { type: 'USE_CONSUMABLE', item: 'beer' };
}

/**
 * Виртуальная последовательность: ROLL → EVALUATE_ROLL → RECORD → ROLL →
 * EVALUATE_ROLL → хвост. Фактические грани ИЗВЛЕКАЮТСЯ из стола после ROLL
 * (покрытие rollPolicy — набор ENTER_FACES).
 */
function virtualSequence(store: StoreApi<GameStore>): Array<Record<DieId, Face>> {
  const rolls: Array<Record<DieId, Face>> = [];
  const roll = (): void => {
    const required = rollPolicy(store.getState().run).requiredDice;
    acceptedDispatch(store, { type: 'ROLL' });
    const byId = new Map(store.getState().run.table.map((d) => [d.id, d.face]));
    const faces: Record<DieId, Face> = {};
    for (const id of required) {
      const face = byId.get(id);
      if (face === undefined) throw new Error(`Кость ${id} отсутствует на столе после ROLL`);
      faces[id] = face;
    }
    rolls.push(faces);
  };
  roll();
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, { type: 'RECORD' });
  roll();
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, tailAction(store));
  return rolls;
}

/** Физическая последовательность: те же действия, ROLL заменён ENTER_FACES тех же граней. */
function physicalSequence(store: StoreApi<GameStore>, rolls: ReadonlyArray<Record<DieId, Face>>): void {
  let i = 0;
  const enter = (): void => {
    acceptedDispatch(store, { type: 'ENTER_FACES', faces: rolls[i] });
    i += 1;
  };
  enter();
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, { type: 'RECORD' });
  enter();
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, tailAction(store));
}

// ─── React-харнес для селекторов (jsdom; без Testing Library — react-dom/client + act) ───

declare global {
  // Флаг act-окружения React 19 (контракт react-dom при тестовом рендере).
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

interface ProbeHandle {
  renders: { count: number };
  unmount: () => void;
}

/**
 * Монтирует probe-компонент с селектором store; счётчик рендеров.
 * `shallow` — объектный селектор через useShallow (zustand/react/shallow).
 */
function mountProbe<T>(
  store: StoreApi<GameStore>,
  selector: (s: GameStore) => T,
  shallow = false,
): ProbeHandle {
  const renders = { count: 0 };
  function Probe(): ReactElement {
    const memoized = useShallow(selector);
    const value = useStore(store, shallow ? memoized : selector);
    renders.count += 1;
    return createElement('div', null, JSON.stringify(value));
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(createElement(Probe));
  });
  return {
    renders,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── AC-1: dispatch → reduce → атомарный set, без прямой мутации ───

describe('AC-1: dispatch → reduce → атомарный set; наружу чтение + dispatch', () => {
  test('AC-1: легальный dispatch — reduce 1 раз (prevState, action), один атомарный update', () => {
    const store = initializedStore();
    const prevRun = store.getState().run;
    vi.mocked(reduce).mockClear();
    const updates: Array<{ run: RunState; rejected: RejectedAction | null }> = [];
    store.subscribe((state) => {
      updates.push({ run: state.run, rejected: state.rejected });
    });
    const action: Action = { type: 'SET_AUTO_ROLLS', enabled: false };
    store.getState().dispatch(action);
    expect(reduce).toHaveBeenCalledTimes(1);
    expect(reduce).toHaveBeenCalledWith(prevRun, action);
    // Один update на dispatch; промежуточного наблюдаемого состояния нет:
    // подписчик видит run обновлённым ВМЕСТЕ с rejected:null в том же update.
    expect(updates).toHaveLength(1);
    const transition = vi.mocked(reduce).mock.results[0].value;
    expect(updates[0].run).toBe(transition.state);
    expect(updates[0].rejected).toBeNull();
    expect(store.getState().run).toBe(transition.state);
    expect(store.getState().rejected).toBeNull();
  });

  test('AC-1 (edge): rejected dispatch — run referentially equal прежнему, один update (rejected)', () => {
    const store = initializedStore();
    const prev = store.getState();
    let updates = 0;
    store.subscribe(() => {
      updates += 1;
    });
    store.getState().dispatch({ type: 'ROLL' }); // нелегален в фазе «Алтарь»
    expect(updates).toBe(1);
    expect(store.getState().run).toBe(prev.run);
    expect(store.getState().actionLog).toBe(prev.actionLog);
    expect(store.getState().rejected).not.toBeNull();
  });

  test('AC-1: наружу нет канала прямой записи игрового состояния (чтение + dispatch)', () => {
    const store = initializedStore();
    const state = store.getState();
    // Поверхность состояния — ровно контракт GameStore: сеттеров run нет.
    expect(Object.keys(state).sort()).toEqual([
      'actionLog', 'diceMode', 'dispatch', 'lastNotice', 'rejected', 'run', 'setDiceMode',
    ]);
    expect('setRun' in state).toBe(false);
    expect('setState' in state).toBe(false);
    // Единственный не-dispatch сеттер — app-local режим: игровое состояние не трогает.
    const prevRun = state.run;
    const prevLog = state.actionLog;
    const prevRejected = state.rejected;
    state.setDiceMode('virtual');
    expect(store.getState().run).toBe(prevRun);
    expect(store.getState().actionLog).toBe(prevLog);
    expect(store.getState().rejected).toBe(prevRejected);
    // Попытка прямой записи run мимо dispatch не проходит через канал обновлений
    // store: подписчики не уведомляются (update store порождает только dispatch).
    let updates = 0;
    store.subscribe(() => {
      updates += 1;
    });
    const snapshot = store.getState();
    Object.assign(snapshot, { run: blankState() });
    expect(updates).toBe(0);
  });

  test('AC-1: узкий скалярный селектор перерисовывается только при изменении среза', () => {
    const store = createGameStore(); // blank-state, фаза setup
    const probe = mountProbe(store, (s) => s.run.phase);
    expect(probe.renders.count).toBe(1);
    act(() => {
      store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    });
    expect(probe.renders.count).toBe(1); // фаза не изменилась — нет перерисовки
    act(() => {
      store.getState().dispatch(initAction());
    });
    expect(probe.renders.count).toBe(2); // setup → altar — срез изменился
    probe.unmount();
  });

  test('AC-1: объектный селектор через useShallow — нет перерисовки при равном срезе', () => {
    const store = createGameStore();
    const probe = mountProbe(store, (s) => ({ gold: s.run.gold, floor: s.run.floor }), true);
    expect(probe.renders.count).toBe(1);
    act(() => {
      store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    });
    expect(probe.renders.count).toBe(1); // новый run-объект, gold/floor равны — useShallow меморизует
    act(() => {
      store.getState().dispatch(initAction());
    });
    expect(probe.renders.count).toBe(2); // floor 0 → 1 — срез изменился
    probe.unmount();
  });

  test('AC-1 (edge, контроль): объектный селектор без useShallow — нестабильный snapshot (лишние перерисовки)', () => {
    const store = createGameStore();
    const selector = (s: GameStore): { gold: number; floor: number } => ({
      gold: s.run.gold,
      floor: s.run.floor,
    });
    const before = store.getState();
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    const after = store.getState();
    // Срезы равны по значению, но ссылка новая на каждом вызове: useSyncExternalStore
    // (zustand 5 / React 19) сравнивает Object.is → лишние перерисовки; без
    // меморизации getSnapshot нестабилен даже без update store (в React 19 это
    // вырождается в бесконечный цикл — потому useShallow обязателен для объектных).
    expect(selector(before)).toEqual(selector(after));
    expect(Object.is(selector(before), selector(after))).toBe(false);
    expect(Object.is(selector(before), selector(before))).toBe(false);
  });

  test('AC-1: useGameStore (create-_bound hook) — тот же контракт, рендер по выбранному срезу', () => {
    // Контракт bound-hook: getState/dispatch/subscribe того же vanilla-контракта.
    expect(Object.keys(useGameStore.getState()).sort()).toEqual([
      'actionLog', 'diceMode', 'dispatch', 'lastNotice', 'rejected', 'run', 'setDiceMode',
    ]);
    const probe = mountProbe(useGameStore, selectDiceMode);
    expect(probe.renders.count).toBe(1);
    act(() => {
      useGameStore.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    });
    expect(probe.renders.count).toBe(1); // diceMode не изменился
    act(() => {
      useGameStore.getState().setDiceMode('virtual');
    });
    expect(probe.renders.count).toBe(2);
    act(() => {
      useGameStore.getState().setDiceMode('physical');
    });
    expect(probe.renders.count).toBe(3);
    probe.unmount();
  });

  test('AC-1: доступность/предложения — функции движка из состояния после reduce, не UI-механика', () => {
    const store = initializedStore();
    const run = store.getState().run;
    expect(legalActions(run)).toContain('SET_AUTO_ROLLS');
    expect(legalActions(run)).not.toContain('ROLL'); // фаза «Алтарь» — бросок недоступен
    expect(rollPolicy(run).phase).toBe('altar');
    expect(Array.isArray(suggestions(run))).toBe(true);
    // Доступность из состояния после reduce: диспетчеризация недоступного — reject.
    store.getState().dispatch({ type: 'ROLL' });
    expect(store.getState().rejected?.reason).toMatch(/недоступно в фазе/);
    const rollRun = rollFixture();
    expect(legalActions(rollRun)).toContain('ROLL');
    expect(legalActions(rollRun)).toContain('ENTER_FACES');
  });
});

// ─── AC-2: rejected хранится и очищается успехом ───

describe('AC-2: последнее отклонение (тип+русская причина); успех очищает', () => {
  test('AC-2: легальный → нелегальный → легальный: отклонение хранится, run неизменен, успех очищает', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    expect(store.getState().rejected).toBeNull();
    const beforeReject = store.getState();
    store.getState().dispatch({ type: 'ROLL' }); // нелегален в фазе «Алтарь»
    const rejected = store.getState().rejected;
    expect(rejected).not.toBeNull();
    expect(rejected?.action.type).toBe('ROLL');
    // Непустая русская причина ИЗ reducer (не общее «нельзя»).
    expect(rejected?.reason).toBe('Действие ROLL недоступно в фазе «Алтарь»');
    expect(rejected?.reason).not.toBe('нельзя');
    expect(rejected?.reason.length).toBeGreaterThan(0);
    // run/RNG/журнал не изменились: referentially equal + deep-equal.
    expect(store.getState().run).toBe(beforeReject.run);
    expect(store.getState().run).toEqual(beforeReject.run);
    expect(store.getState().run.rng).toBe(beforeReject.run.rng);
    expect(store.getState().run.journal).toBe(beforeReject.run.journal);
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: true });
    expect(store.getState().rejected).toBeNull(); // успех очистил
  });

  test('AC-2 (edge): два reject подряд — хранится последнее', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'ROLL' });
    expect(store.getState().rejected?.action.type).toBe('ROLL');
    store.getState().dispatch({ type: 'RECORD' });
    expect(store.getState().rejected?.action.type).toBe('RECORD');
    expect(store.getState().rejected?.reason).toMatch(/Действие RECORD недоступно/);
  });

  test('AC-2 (edge): reject → успех → reject — актуальное отклонение', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'ROLL' });
    expect(store.getState().rejected?.action.type).toBe('ROLL');
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    expect(store.getState().rejected).toBeNull();
    store.getState().dispatch({ type: 'RECORD' });
    expect(store.getState().rejected?.action.type).toBe('RECORD');
  });

  test('AC-2 (edge): Transition.rejected — строка причины, не объект (не читать .reason у строки)', () => {
    const store = initializedStore();
    vi.mocked(reduce).mockClear();
    store.getState().dispatch({ type: 'ROLL' });
    const transition = vi.mocked(reduce).mock.results[0].value;
    expect(typeof transition.rejected).toBe('string');
    expect(store.getState().rejected?.reason).toBe(transition.rejected);
  });
});

// ─── AC-3: Action-лог — только принятые, порядок, NEW_RUN сброс ───

describe('AC-3: Action-лог store — append только rejected===null; NEW_RUN сбрасывает', () => {
  test('AC-3: лог содержит только принятые в порядке dispatch; rejected отсутствует', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    store.getState().dispatch({ type: 'ROLL' }); // rejected вне фазы
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: true });
    const log = store.getState().actionLog;
    expect(log.map((a) => a.type)).toEqual(['INIT_RUN', 'SET_AUTO_ROLLS', 'SET_AUTO_ROLLS']);
    expect(log.some((a) => a.type === 'ROLL')).toBe(false);
  });

  test('AC-3: первый элемент лога — INIT_RUN с материализованным seed:number', () => {
    const store = initializedStore();
    const first = store.getState().actionLog[0];
    expect(first.type).toBe('INIT_RUN');
    const seed = asInitRun(first).seed;
    expect(typeof seed).toBe('number');
    expect(seed).toBe(SEED);
  });

  test('AC-3: serializeRun получает лог store (не RunState.journal)', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    vi.mocked(serializeRun).mockClear();
    const { run, actionLog } = store.getState();
    const record = serializeRun(run, actionLog);
    expect(serializeRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(serializeRun).mock.calls[0][0]).toBe(run);
    expect(vi.mocked(serializeRun).mock.calls[0][1]).toBe(actionLog); // лог store по ссылке
    expect(vi.mocked(serializeRun).mock.calls[0][1]).not.toBe(run.journal);
    expect(record.actions).toEqual(actionLog);
    expect(record.seed).toBe(SEED);
    expect(record.version).toBe(RUN_STATE_VERSION);
  });

  test('AC-3: принятый NEW_RUN сбрасывает лог; новый INIT_RUN — actions[0], сверка сида проходит', () => {
    const store = createGameStore(lostFixture());
    store.getState().dispatch({ type: 'NEW_RUN' });
    expect(store.getState().rejected).toBeNull();
    expect(store.getState().actionLog).toEqual([]); // лог сброшен (NEW_RUN в новый лог не входит)
    expect(store.getState().run.phase).toBe('setup');
    store.getState().dispatch(initAction(SEED_B));
    const { run, actionLog } = store.getState();
    expect(actionLog).toHaveLength(1);
    expect(actionLog[0].type).toBe('INIT_RUN');
    expect(asInitRun(actionLog[0]).seed).toBe(SEED_B);
    // serializeRun проходит сверку state.seed === actions[0].seed (B).
    const record = serializeRun(run, actionLog);
    expect(record.seed).toBe(SEED_B);
    expect(run.seed).toBe(SEED_B);
  });

  // Контракт журнала — segment (решение 2026-12-14, утверждено пользователем;
  // owner: foundation replay): принятый NEW_RUN начинает НОВУЮ пустую хеш-цепочку
  // (reducer.ts, обработчик NEW_RUN: journal := blank.state.journal), граница
  // нового забега — INIT_RUN. serializeRun несёт только actionLog нового забега,
  // replay от blank-state воспроизводит live-журнал точно. Прежний unresolved-
  // вопрос carry/segment (test.fails, блокировка REP-006) решён: тест обычный.
  test('AC-3 (контракт, segment): NEW_RUN-цикл — serializeRun→JSON→importRun→replay воспроизводит журнал нового забега', () => {
    const store = createGameStore(lostFixture(SEED));
    store.getState().dispatch({ type: 'NEW_RUN' });
    store.getState().dispatch(initAction(SEED_B));
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: true });
    const live = store.getState().run;
    const record = serializeRun(live, store.getState().actionLog);
    const imported = importRun(JSON.stringify(record));
    const result = replay(imported);
    expect(result.ok).toBe(true);
    // Журнал нового забега: live-цепочка содержит только INIT_RUN'{B}
    // (SET_AUTO_ROLLS — настройка app, не журналируется); replay-from-blank
    // строит ту же цепочку с нуля.
    expect(result.final.journal.length).toBe(live.journal.length);
    expect(result.final.journal.hash).toBe(live.journal.hash);
    expect(firstDivergence(result.final.journal, live.journal)).toBeNull();
    expect(result.final).toEqual(live);
  });

  // ─── Segment follow-up (2026-12-14): app-канал lastNotice — уведомление о
  // сбросе забега вне персистентного журнала; NEVER часть RunState/RunRecord. ───

  test('AC-3 (segment follow-up): принятый NEW_RUN — lastNotice непустой русский текст, атомарно с остальным set', () => {
    const store = createGameStore(lostFixture());
    expect(store.getState().lastNotice).toBeNull(); // начальное значение null
    const updates: Array<{ lastNotice: string | null; actionLog: Action[] }> = [];
    store.subscribe((state) => {
      updates.push({ lastNotice: state.lastNotice, actionLog: state.actionLog });
    });
    store.getState().dispatch({ type: 'NEW_RUN' });
    // Один атомарный update: уведомление в том же set, что и сброшенный лог.
    expect(updates).toHaveLength(1);
    const notice = store.getState().lastNotice;
    expect(notice).not.toBeNull();
    expect(notice?.length).toBeGreaterThan(0);
    expect(notice).toMatch(/[а-яё]/i);
    expect(notice).toMatch(/сброшен/);
    expect(updates[0].lastNotice).toBe(notice);
    expect(updates[0].actionLog).toEqual([]);
  });

  test('AC-3 (segment follow-up): следующий принятый INIT_RUN очищает lastNotice до null', () => {
    const store = createGameStore(lostFixture());
    store.getState().dispatch({ type: 'NEW_RUN' });
    expect(store.getState().lastNotice).not.toBeNull();
    store.getState().dispatch(initAction(SEED_B));
    expect(store.getState().lastNotice).toBeNull();
  });

  test('AC-3 (segment follow-up): rejected после NEW_RUN сохраняет lastNotice; прочий успех очищает', () => {
    const store = createGameStore(lostFixture());
    store.getState().dispatch({ type: 'NEW_RUN' });
    const notice = store.getState().lastNotice;
    expect(notice).not.toBeNull();
    store.getState().dispatch({ type: 'ROLL' }); // rejected в фазе setup
    expect(store.getState().rejected).not.toBeNull();
    expect(store.getState().lastNotice).toBe(notice); // отклонённое не меняет
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false }); // принято в setup
    expect(store.getState().lastNotice).toBeNull(); // прочий успех очищает
  });

  test('AC-3 (segment follow-up): serializeRun после NEW_RUN-цикла — запись без lastNotice (app-канал вне RunRecord)', () => {
    const store = createGameStore(lostFixture());
    store.getState().dispatch({ type: 'NEW_RUN' });
    store.getState().dispatch(initAction(SEED_B));
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    const { run, actionLog } = store.getState();
    const record = serializeRun(run, actionLog);
    expect('lastNotice' in record).toBe(false);
    expect(Object.keys(record).sort()).toEqual(['actions', 'seed', 'version']);
    expect(JSON.stringify(record)).not.toContain('lastNotice');
    // RunState тоже не несёт app-канал (граница персистентности).
    expect('lastNotice' in run).toBe(false);
  });

  test('AC-3 (edge, мутация «не сбрасывать»): без сброса лога serializeRun отклоняет запись (seed mismatch)', () => {
    // Чувствительность: лог, который получился бы БЕЗ сброса на NEW_RUN
    // (лог забега A + NEW_RUN + INIT_RUN'{B}), отвергается сверкой E24 —
    // позитивный тест сброса выше красный при мутации «не сбрасывать».
    const storeA = initializedStore(SEED);
    storeA.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    const logA = storeA.getState().actionLog;
    const storeB = createGameStore(lostFixture(SEED));
    storeB.getState().dispatch({ type: 'NEW_RUN' });
    storeB.getState().dispatch(initAction(SEED_B));
    const noResetLog: Action[] = [...logA, { type: 'NEW_RUN' }, ...storeB.getState().actionLog];
    expect(() => serializeRun(storeB.getState().run, noResetLog)).toThrow(
      /Сид состояния не совпадает с сидом INIT_RUN/,
    );
  });

  test('AC-3 (edge): RunState.journal (русские строки) не источник и не восстанавливает лог', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    const { run, actionLog } = store.getState();
    // Принятое SET_AUTO_ROLLS в журнале engine отсутствует (настройка app),
    // а в Action-логе store есть — лог не выводим из журнала.
    expect(actionLog).toHaveLength(2);
    expect(run.journal.length).toBe(1);
    expect(actionLog[1].type).toBe('SET_AUTO_ROLLS');
    // Журнал — русские строки событий, не Action-payload.
    expect(run.journal.tail[0].text).toBe('Забег инициализирован');
    const first = asInitRun(actionLog[0]);
    expect(first.players).toBe(1);
    expect(first.classes).toEqual(['knight']);
    expect(first.initiative).toEqual(['char-a']);
  });

  test('AC-3 (edge): лог из одного INIT_RUN сериализуется', () => {
    const store = initializedStore();
    const { run, actionLog } = store.getState();
    expect(actionLog).toHaveLength(1);
    const record = serializeRun(run, actionLog);
    expect(record.actions).toHaveLength(1);
    expect(record.seed).toBe(SEED);
  });

  test('AC-3 (edge): rejected сразу после INIT_RUN исключён из лога', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'ROLL' }); // rejected в фазе «Алтарь»
    expect(store.getState().rejected).not.toBeNull();
    expect(store.getState().actionLog).toHaveLength(1);
    expect(store.getState().actionLog[0].type).toBe('INIT_RUN');
  });
});

// ─── AC-4: инициализация + материализация сида до логирования ───

describe('AC-4: createInitialState(RUN_STATE_VERSION) → crypto-сид ДО логирования INIT_RUN', () => {
  test('AC-4: createInitialState вызван 1 раз с RUN_STATE_VERSION из engine (2) → blank-state', () => {
    vi.mocked(createInitialState).mockClear();
    const store = createGameStore();
    expect(createInitialState).toHaveBeenCalledTimes(1);
    expect(createInitialState).toHaveBeenCalledWith(RUN_STATE_VERSION);
    expect(RUN_STATE_VERSION).toBe(2); // версия из engine, не хардкод 1
    const { run, actionLog, rejected } = store.getState();
    expect(run.phase).toBe('setup');
    expect(run.party).toEqual([]);
    expect(run.map.floors).toEqual([]);
    expect(actionLog).toEqual([]);
    expect(rejected).toBeNull();
  });

  test('AC-4: random-сид материализуется crypto 1 раз ДО логирования; generateRun внутри reduce', () => {
    const cryptoSpy = vi
      .spyOn(globalThis.crypto, 'getRandomValues')
      .mockImplementation((arr) => {
        // store читает uint32 big-endian DataView из крипто-байтов.
        if (arr instanceof Uint8Array) new DataView(arr.buffer).setUint32(0, FIXED_SEED);
        return arr;
      });
    vi.mocked(createInitialState).mockClear();
    vi.mocked(reduce).mockClear();
    vi.mocked(generateRun).mockClear();
    const store = createGameStore();
    expect(createInitialState).toHaveBeenCalledTimes(1);
    expect(generateRun).not.toHaveBeenCalled(); // генерации вне reduce нет
    store.getState().dispatch({
      type: 'INIT_RUN',
      players: 1,
      classes: ['knight'],
      initiative: ['char-a'],
    }); // seed не задан — random
    expect(cryptoSpy).toHaveBeenCalledTimes(1);
    expect(Number.isInteger(FIXED_SEED)).toBe(true);
    expect(FIXED_SEED).toBeGreaterThanOrEqual(0);
    expect(FIXED_SEED).toBeLessThan(2 ** 32);
    // reduce получил материализованный сид; залогированный INIT_RUN — с ним же.
    expect(reduce).toHaveBeenCalledTimes(1);
    const dispatched = asInitRun(vi.mocked(reduce).mock.calls[0][1]);
    expect(dispatched.seed).toBe(FIXED_SEED);
    const logged = asInitRun(store.getState().actionLog[0]);
    expect(logged.type).toBe('INIT_RUN');
    expect(logged.seed).toBe(FIXED_SEED); // === crypto-результат
    // generateRun — ВНУТРИ обработчика INIT_RUN (один вызов, с тем же сидом).
    expect(generateRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(generateRun).mock.calls[0][0]).toBe(FIXED_SEED);
    // Порядок шпионов: материализация (crypto) → reduce → generateRun (внутри) → лог.
    expect(cryptoSpy.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(reduce).mock.invocationCallOrder[0],
    );
    expect(vi.mocked(reduce).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(generateRun).mock.invocationCallOrder[0],
    );
    // store инициализирован состоянием после INIT_RUN.
    expect(store.getState().run).toBe(vi.mocked(reduce).mock.results[0].value.state);
    expect(store.getState().run.phase).toBe('altar');
    expect(store.getState().run.map.floors.length).toBeGreaterThan(0);
    // Отдельного шага генерации вне reduce нет: прочий dispatch не генерирует.
    store.getState().dispatch({ type: 'SET_AUTO_ROLLS', enabled: true });
    expect(generateRun).toHaveBeenCalledTimes(1);
    cryptoSpy.mockRestore();
  });

  test('AC-4 (edge): заданный сид (целое от мастера) — crypto не вызывается, сид проходит как есть', () => {
    const cryptoSpy = vi
      .spyOn(globalThis.crypto, 'getRandomValues')
      .mockImplementation((arr) => {
        // store читает uint32 big-endian DataView из крипто-байтов.
        if (arr instanceof Uint8Array) new DataView(arr.buffer).setUint32(0, FIXED_SEED);
        return arr;
      });
    const store = createGameStore();
    store.getState().dispatch(initAction(777));
    expect(cryptoSpy).not.toHaveBeenCalled();
    const logged = asInitRun(store.getState().actionLog[0]);
    expect(logged.seed).toBe(777);
    expect(store.getState().run.seed).toBe(777);
    cryptoSpy.mockRestore();
  });

  test('AC-4 (скан): store без скрытой случайности/часов/Storage/DOM; адаптеры не импортируются (подключаются после store)', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../../../src/app/src/store/game-store.ts'),
      'utf8',
    );
    // Комментарии маскируются (упоминания запретов в doc-комментариях — не код).
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/Math\s*\.\s*random/);
    expect(code).not.toMatch(/Date\s*\.\s*now/);
    expect(code).not.toMatch(/new\s+Date\b/);
    expect(code).not.toMatch(/performance\s*\.\s*(now|timeOrigin)/);
    expect(code).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    expect(code).not.toMatch(/\bdocument\s*\./);
    expect(code).not.toMatch(/\bwindow\s*\./);
    // Импорты — только zustand и subpath @gm/engine (баррель engine — export {});
    // Storage/DOM/сетевых импортов и импортов адаптеров нет (REP-006/007 — после store).
    const specs = [...code.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      expect(spec).toMatch(/^(zustand|@gm\/engine\/)/);
    }
    expect(code).not.toMatch(/adapters\//);
  });
});

// ─── AC-5: режим костей app-local; равенство режимов по equalModuloMode ───

describe('AC-5: diceMode app-local; ROLL/ENTER_FACES через один reducer; equalModuloMode', () => {
  test('AC-5: diceMode — не поле RunState, не Action, не логируется', () => {
    const store = initializedStore();
    const before = store.getState();
    expect('diceMode' in before.run).toBe(false);
    expect(before.diceMode).toBe('physical');
    store.getState().setDiceMode('virtual');
    const after = store.getState();
    expect(after.diceMode).toBe('virtual');
    expect(after.run).toBe(before.run); // игровое состояние не тронуто
    expect(after.actionLog).toBe(before.actionLog); // режим не логируется
    expect(after.rejected).toBe(before.rejected);
    expect('diceMode' in after.run).toBe(false);
  });

  test('AC-5: переключение physical↔virtual не продвигает RNG', () => {
    const store = initializedStore();
    const rngBefore = store.getState().run.rng;
    store.getState().setDiceMode('virtual');
    store.getState().setDiceMode('physical');
    store.getState().setDiceMode('virtual');
    const rngAfter = store.getState().run.rng;
    expect(rngAfter).toEqual(rngBefore);
    expect(rngAfter).toBe(rngBefore); // run referentially equal — потоки не тронуты
  });

  test('AC-5: виртуальный ROLL и физический ENTER_FACES тех же граней → equalModuloMode=true; строгий deep-equal=false by design', () => {
    const fixture = rollFixture();
    const virtual = createGameStore(fixture);
    const physical = createGameStore(fixture);
    virtual.getState().setDiceMode('virtual');
    physical.getState().setDiceMode('physical');
    vi.mocked(reduce).mockClear();
    const rolls = virtualSequence(virtual);
    physicalSequence(physical, rolls);
    const v = virtual.getState().run;
    const p = physical.getState().run;
    // Компаратор engine-core story-009 (импортируется, не дублируется).
    expect(equalModuloMode(v, p)).toBe(true);
    // Мировой поток идентичен — режим не влияет на world (ADR-0006).
    expect(v.rng.world).toEqual(p.rng.world);
    // Строгий deep-equal падает by design: rng.playerRolls/mode-записи журнала различаются.
    expect(v).not.toEqual(p);
    expect(v.rng.playerRolls).not.toEqual(p.rng.playerRolls);
    // ROLL/ENTER_FACES идут через ОДИН reduce (тот же шпион engine).
    const types = vi.mocked(reduce).mock.calls.map((call) => call[1].type);
    expect(types).toContain('ROLL');
    expect(types).toContain('ENTER_FACES');
  });

  test('AC-5 (edge): ENTER_FACES не продвигает ни один поток (world и playerRolls те же)', () => {
    const store = createGameStore(rollFixture());
    const before = store.getState().run;
    const required = rollPolicy(before).requiredDice;
    expect(required.length).toBe(registry.constants.dice_count); // пустой стол → вся рука
    const faces: Record<DieId, Face> = {};
    for (const id of required) faces[id] = D6_FACES[0];
    store.getState().dispatch({ type: 'ENTER_FACES', faces });
    expect(store.getState().rejected).toBeNull();
    const after = store.getState().run;
    expect(after.phase).toBe('accepted');
    // Счётчик draws: потоки не продвинуты — те же объекты (сильнее deep-equal).
    expect(after.rng).toBe(before.rng);
    expect(after.rng.world).toEqual(before.rng.world);
    expect(after.rng.playerRolls).toEqual(before.rng.playerRolls);
  });

  test('AC-5 (edge, чувствительность): намеренно иные грани → equalModuloMode=false', () => {
    const fixture = rollFixture();
    const virtual = createGameStore(fixture);
    const physical = createGameStore(fixture);
    const rolls = virtualSequence(virtual);
    const altered = rolls.map((roll, i) => {
      if (i !== 0) return roll;
      const target = Object.entries(roll).find(([, face]) => SCORING_FACES.includes(face));
      if (target === undefined) throw new Error('Фикстура: в первом броске нет зачётной грани');
      return { ...roll, [target[0]]: flipScoringFace(target[1]) };
    });
    physicalSequence(physical, altered);
    expect(equalModuloMode(virtual.getState().run, physical.getState().run)).toBe(false);
  });
});
