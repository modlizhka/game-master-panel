/// <reference lib="dom" />
// Story-007 (foundation-replay, REP-007): app/adapters/devhook — window.__GAME__
// dev-only. QA-кейсы истории (Given/When/Then; lean mode — QL/LP гейты skipped):
// AC-1 контракт хука (ровно три операции), dispatch через тот же reduce, что
// UI (шпион), getState — клон среза данных {run, actionLog, rejected, diceMode}
// + freeze КЛОНА (live store не замораживается, методы в снимок не входят);
// AC-2 getRejected (тип + русская причина), успех очищает, getState deep-equal
// store после каждого dispatch, rejected не меняет состояние, чтение не
// двигает RNG; AC-3 production dist без "__GAME__" (build-проверка отдельным
// CI-скриптом, общая реализация src/app/scripts/verify-devhook.mjs), dev-сборка
// (контроль) — литерал есть, runtime DEV=false — typeof undefined.
//
// Детерминировано: фикстуры seed=16 (конвенция engine replay_modes/
// mode_equality и game_store.test.ts), реальный createGameStore (vanilla),
// без моков store; vi.mock reducer'а — только шпион parity путей dispatch.
// Фаза 'roll' задаётся фикстурой НА КОНСТРУИРОВАНИИ store (конвенция
// makeState/rollFixture engine-тестов: перехода altar→roll в каркасе нет).

import { afterEach, describe, expect, test, vi } from 'vitest';
import type { StoreApi } from 'zustand/vanilla';
import { reduce } from '@gm/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '@gm/engine/src/core/state';
import type { RunState } from '@gm/engine/src/core/state';
import type { Action } from '@gm/engine/src/core/action';
import { createGameStore } from '../../../src/app/src/store/game-store';
import type { GameStore } from '../../../src/app/src/store/game-store';
import { installDevhook } from '../../../src/app/src/adapters/devhook';
import type { GameDevhook, GameStoreData } from '../../../src/app/src/adapters/devhook';
// Namespace-импорт для typeof-типизации importOriginal (модуль уже загружается
// именованным импортом выше; тип берётся из top-level импорта, не inline).
import * as EngineReducerModule from '@gm/engine/src/core/reducer';
import { runDevhookBuildCheck } from '../../../src/app/scripts/verify-devhook.mjs';

// Шпион engine-контракта (Vitest 5: top-level mock, importOriginal сохраняет
// остальные экспорты). Единственное назначение — AC-1 parity: dispatch хука
// и UI-канал проходят через ОДИН reduce. Поведение — реальное (actual.reduce).
vi.mock('@gm/engine/src/core/reducer', async (importOriginal) => {
  const actual = await importOriginal<typeof EngineReducerModule>();
  return { ...actual, reduce: vi.fn(actual.reduce) };
});

/** Сид фикстур (конвенция engine replay_modes/mode_equality, game_store). */
const SEED = 16;

// ─── Фикстуры на реальном engine (конвенция game_store.test.ts) ───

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
 * напрямую (конвенция makeState/rollFixture engine-тестов). Стол пуст →
 * покрытие первого броска — вся рука (rollPolicy, dice_count из реестра).
 */
function rollFixture(seed: number = SEED): RunState {
  const t = reduce(blankState(), initAction(seed));
  if (t.rejected !== null) throw new Error(t.rejected);
  return { ...t.state, phase: 'roll' };
}

/** Устанавливает хук на store и возвращает опубликованный объект. */
function installedHook(store: StoreApi<GameStore>): GameDevhook {
  installDevhook(store);
  const hook = window.__GAME__;
  if (hook === undefined) throw new Error('DEV-gate: хук не опубликован');
  return hook;
}

/** Срез данных live-состояния (без dispatch/setDiceMode) — эталон снимка. */
function liveData(store: StoreApi<GameStore>): GameStoreData {
  const { run, actionLog, rejected, diceMode } = store.getState();
  return { run, actionLog, rejected, diceMode };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(window, '__GAME__');
});

// ─── AC-1: контракт window.__GAME__, без прямой записи состояния ───

describe('AC-1: контракт window.__GAME__; dispatch через тот же reduce; клон-снимок', () => {
  test('AC-1: под DEV window.__GAME__ = {getState, getRejected, dispatch} — ровно эти операции', () => {
    expect(import.meta.env.DEV).toBe(true); // jsdom app-проект Vitest — development
    const hook = installedHook(initializedStore());
    expect(window.__GAME__).toBe(hook);
    expect(Object.keys(hook).sort()).toEqual(['dispatch', 'getRejected', 'getState']);
    expect(typeof hook.getState).toBe('function');
    expect(typeof hook.getRejected).toBe('function');
    expect(typeof hook.dispatch).toBe('function');
  });

  test('AC-1: dispatch хука идёт через тот же замкнутый Action+reducer, что UI (шпион parity)', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    vi.mocked(reduce).mockClear();

    // Канал хука: тот же store.dispatch → reduce(prevState, action).
    const beforeHook = store.getState().run;
    const hookAction: Action = { type: 'SET_AUTO_ROLLS', enabled: false };
    hook.dispatch(hookAction);
    expect(vi.mocked(reduce)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reduce)).toHaveBeenNthCalledWith(1, beforeHook, hookAction);
    expect(store.getState().rejected).toBeNull();
    expect(store.getState().actionLog.at(-1)).toEqual(hookAction);

    // UI-канал (store.dispatch — тот же путь, что использует компонент).
    const beforeUi = store.getState().run;
    const uiAction: Action = { type: 'SET_AUTO_ROLLS', enabled: true };
    store.getState().dispatch(uiAction);
    expect(vi.mocked(reduce)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(reduce)).toHaveBeenNthCalledWith(2, beforeUi, uiAction);
    expect(store.getState().actionLog.at(-1)).toEqual(uiAction);

    // Оба вызова — один и тот же шпион reduce: второго канала мутации нет.
    const calls = vi.mocked(reduce).mock.calls;
    expect(calls[0][1]).toEqual(hookAction);
    expect(calls[1][1]).toEqual(uiAction);
  });

  test('AC-1: getState — клон среза данных + freeze клона: глубокая мутация throw, store и UI-состояние неизменны', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    const before = store.getState();
    const snapshot = hook.getState();

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.run)).toBe(true);
    expect(Object.isFrozen(snapshot.run.rng)).toBe(true);
    expect(Object.isFrozen(snapshot.actionLog)).toBe(true);

    // Глубокая мутация возвращённого объекта: strict-режим ESM → TypeError.
    const mutableRun = snapshot.run as { gold: number };
    expect(() => {
      mutableRun.gold = 999;
    }).toThrow(TypeError);
    const mutableInitiative = snapshot.run.initiative as unknown as string[];
    expect(() => {
      mutableInitiative.push('intruder');
    }).toThrow(TypeError);
    // Reflect.set на frozen — отказ без throw (false), запись не проходит.
    expect(Reflect.set(snapshot.run, 'gold', 999)).toBe(false);
    expect(Reflect.set(snapshot.run.rng.world, 'state', 0)).toBe(false);

    // Снимок — клон среза данных: методы store в него не входят, live не алиасится.
    expect(Object.keys(snapshot).sort()).toEqual(['actionLog', 'diceMode', 'rejected', 'run']);
    expect(snapshot).not.toBe(before);
    expect(snapshot).toEqual(liveData(store));
    // Повторный getState и фактическое состояние store/UI не изменились.
    expect(hook.getState()).toEqual(snapshot);
    expect(store.getState()).toEqual(before);
    expect(store.getState().run).toBe(before.run);
    expect(store.getState().run.gold).toBe(before.run.gold);
  });

  test('AC-1 (edge): rejected dispatch через хук — игровое состояние не изменилось, getRejected установлен', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    const liveBefore = store.getState();
    const before = hook.getState();
    hook.dispatch({ type: 'ROLL' }); // нелегален в фазе «Алтарь»
    // Игровое состояние не изменилось: live run referentially equal, снимки
    // deep-equal; обновляется только rejected — контракт store (один set).
    const after = hook.getState();
    expect(store.getState().run).toBe(liveBefore.run);
    expect(after.run).toEqual(before.run);
    expect(after.actionLog).toEqual(before.actionLog);
    expect(hook.getRejected()).not.toBeNull();
    expect(hook.getRejected()?.type).toBe('ROLL');
  });

  test('AC-1 (regression): getState не замораживает live store (чтение без побочного эффекта)', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    hook.getState();
    const live = store.getState();
    expect(Object.isFrozen(live)).toBe(false);
    expect(Object.isFrozen(live.run)).toBe(false);
    expect(Object.isFrozen(live.actionLog)).toBe(false);
  });

  test('AC-1 (regression): dispatched Action остаётся незамороженным (та же ссылка после getState)', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    const action: Action = { type: 'SET_AUTO_ROLLS', enabled: false };
    hook.dispatch(action);
    // Store аппендит тот же объект Action (resolved === action для не-INIT_RUN).
    expect(store.getState().actionLog.at(-1)).toBe(action);
    hook.getState(); // снимок клонирует лог, не замораживает исходный Action
    expect(Object.isFrozen(action)).toBe(false);
  });

  test('AC-1 (regression): два getState — независимые снимки; store не меняется', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    const first = hook.getState();
    const second = hook.getState();
    // Независимые клоны: ни верхний уровень, ни вложенные объекты не алиасятся.
    expect(first).not.toBe(second);
    expect(first.run).not.toBe(second.run);
    expect(first.actionLog).not.toBe(second.actionLog);
    expect(first).toEqual(second);
    // Оба заморожены: запись throw в strict-режиме ESM. Касты намеренные —
    // пробуем нарушить readonly-инвариант клона (компилятор его гарантирует).
    const mutableFirstRun = first.run as { gold: number };
    const mutableSecondRun = second.run as { gold: number };
    expect(() => {
      mutableFirstRun.gold = 999;
    }).toThrow(TypeError);
    expect(() => {
      mutableSecondRun.gold = 999;
    }).toThrow(TypeError);
    // Live store не заморожен и не изменён чтениями.
    expect(Object.isFrozen(store.getState())).toBe(false);
    expect(store.getState().run).toEqual(first.run);
    // Снимки стабильны после последующего dispatch; новый снимок отражает его.
    hook.dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    expect(first).toEqual(second);
    expect(hook.getState()).not.toEqual(first);
  });
});

// ─── AC-2: getRejected/getState после каждого dispatch ───

describe('AC-2: getRejected — последнее отклонение; getState deep-equal store; чистое чтение', () => {
  test('AC-2: нелегальный → getRejected {type, русская причина}; легальный → null; getState deep-equal store', () => {
    const store = initializedStore();
    const hook = installedHook(store);

    hook.dispatch({ type: 'ROLL' }); // нелегален в фазе «Алтарь»
    const rejected = hook.getRejected();
    expect(rejected).not.toBeNull();
    expect(rejected?.type).toBe('ROLL');
    // Непустая русская причина ИЗ reducer (не общее «нельзя»).
    expect(rejected?.reason).toBe('Действие ROLL недоступно в фазе «Алтарь»');
    expect(rejected?.reason.length).toBeGreaterThan(0);
    expect(rejected?.reason).toMatch(/[А-Яа-яЁё]/);
    expect(hook.getState()).toEqual(liveData(store));

    hook.dispatch({ type: 'SET_AUTO_ROLLS', enabled: false }); // успех
    expect(hook.getRejected()).toBeNull();
    expect(hook.getState()).toEqual(liveData(store));
  });

  test('AC-2 (edge): два reject подряд — хранится последнее', () => {
    const hook = installedHook(initializedStore());
    hook.dispatch({ type: 'ROLL' });
    expect(hook.getRejected()?.type).toBe('ROLL');
    hook.dispatch({ type: 'RECORD' });
    expect(hook.getRejected()?.type).toBe('RECORD');
    expect(hook.getRejected()?.reason).toMatch(/Действие RECORD недоступно/);
  });

  test('AC-2 (edge): reject → успех → reject — актуальное отклонение', () => {
    const hook = installedHook(initializedStore());
    hook.dispatch({ type: 'ROLL' });
    expect(hook.getRejected()?.type).toBe('ROLL');
    hook.dispatch({ type: 'SET_AUTO_ROLLS', enabled: false });
    expect(hook.getRejected()).toBeNull();
    hook.dispatch({ type: 'RECORD' });
    expect(hook.getRejected()?.type).toBe('RECORD');
  });

  test('AC-2: rejected dispatch — игровое состояние getState не меняет (run/actionLog те же)', () => {
    const store = initializedStore();
    const hook = installedHook(store);
    const liveBefore = store.getState();
    const before = hook.getState();
    hook.dispatch({ type: 'RECORD' }); // нелегален в фазе «Алтарь»
    // getState после rejected: run/actionLog те же (live run referentially
    // equal), изменилось только rejected — его канал записи — store.dispatch.
    const after = hook.getState();
    expect(store.getState().run).toBe(liveBefore.run);
    expect(after.run).toEqual(before.run);
    expect(after.actionLog).toEqual(before.actionLog);
    expect(after).toEqual(liveData(store));
  });

  test('AC-2: getState не продвигает RNG (world/playerRolls те же после бросков и повторных чтений)', () => {
    const store = createGameStore(rollFixture());
    const hook = installedHook(store);
    hook.dispatch({ type: 'ROLL' }); // принят: фаза 'roll', покрытие — вся рука
    expect(hook.getRejected()).toBeNull();

    const first = hook.getState();
    const worldAfterRoll = first.run.rng.world.state;
    const playerAfterRoll = first.run.rng.playerRolls.state;
    // Повторные чтения — чистые: потоки не продвигаются.
    const second = hook.getState();
    const third = hook.getState();
    expect(second.run.rng.world.state).toBe(worldAfterRoll);
    expect(second.run.rng.playerRolls.state).toBe(playerAfterRoll);
    expect(third.run.rng.world.state).toBe(worldAfterRoll);
    expect(third.run.rng.playerRolls.state).toBe(playerAfterRoll);
    expect(third.run.rng).toEqual(store.getState().run.rng);
    expect(third).toEqual(liveData(store));
  });
});

// ─── AC-3: production-сборка без __GAME__ (build-проверка) ───

describe('AC-3: production dist без "__GAME__"; dev-контроль; runtime DEV-gate', () => {
  test('AC-3 (static): grep production dist — 0 вхождений "__GAME__"; dev dist (контроль) — есть', () => {
    // Та же реализация, что CI-скрипт `npm run verify:devhook` (не node-Vitest
    // проверка сама по себе): сборки во временных каталогах os.tmpdir, grep
    // артефактов, полная очистка. Sourcemap отключён (build.sourcemap false).
    const { prodHits, devHits, ok } = runDevhookBuildCheck();
    expect(prodHits).toBe(0);
    expect(devHits).toBeGreaterThan(0);
    expect(ok).toBe(true);
  }, 180_000);

  test('AC-3 (runtime): DEV=false — хук не публикуется, typeof window.__GAME__ === undefined', () => {
    Reflect.deleteProperty(window, '__GAME__');
    vi.stubEnv('DEV', false);
    expect(import.meta.env.DEV).toBe(false);
    installDevhook(initializedStore());
    expect(typeof window.__GAME__).toBe('undefined');
  });

  test('AC-3 (dev-контроль, runtime): DEV=true — объект опубликован', () => {
    vi.stubEnv('DEV', true);
    const hook = installedHook(initializedStore());
    expect(typeof window.__GAME__).toBe('object');
    expect(Object.keys(hook).sort()).toEqual(['dispatch', 'getRejected', 'getState']);
  });
});
