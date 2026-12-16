/// <reference lib="dom" />
// Story-006 (foundation-replay, REP-006): app/adapters/persistence — save/load
// вне reducer (localStorage/JSON). QA-кейсы истории (Given/When/Then; lean mode:
// QL-STORY-READY / LP-CODE-REVIEW / QL-TEST-COVERAGE skipped):
// AC-1 saveRun — только принятые actions, лог store (не журнал), engine без
// Storage; AC-2 loadRun — валидация ДО replay, русская причина, прежнее
// состояние сохранено, первый запуск без ошибки; AC-3 round-trip save→load —
// состояние+журнал идентичны, порядок сохранён, идемпотентность, кросс-режим
// equalModuloMode; AC-4 Storage-ошибки (quota/недоступен/private-mode) —
// русская причина без падения панели, прежняя запись не повреждена.
//
// Детерминировано: фикстуры seed=16/27 (конвенция app game_store / engine
// replay_modes), без таймеров/wall-clock/случайности. Storage — реальный
// jsdom localStorage; отказы — vi.spyOn/vi.stubGlobal (AC-4). API адаптера
// синхронный и возвращает результат-объект: unhandled exception/rejection
// невозможен по контракту (любой отказ — {ok:false, reason}).
//
// Foundation-граница (документирована engine story-005 replay_roundtrip):
// из blank-state после INIT_RUN достижима только фаза 'altar' (переход
// altar→roll DEFERRED Core turn-machine). Поэтому полный round-trip через
// loadRun — на Foundation-достижимых записях (INIT_RUN + SET_AUTO_ROLLS×N,
// NEW_RUN-цикл segment); броски/GM_OVERRIDE/FISHING_ROD живут на roll-фикстурах
// (паттерн game_store AC-5): кросс-режимная пара equalModuloMode=true, строгий
// deep-equal=false, записи адаптера JSON-без потерь; loadRun поведенческой
// записи surfaced-отказ фазового gate (не молчаливая подмена).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { StoreApi } from 'zustand/vanilla';
import { createInitialState, RUN_STATE_VERSION } from '@gm/engine/src/core/state';
import type { DieId, Face, RunState } from '@gm/engine/src/core/state';
import type { Action } from '@gm/engine/src/core/action';
import { importRun, replay, serializeRun } from '@gm/engine/src/core/replay';
import { firstDivergence } from '@gm/engine/src/core/journal';
import { equalModuloMode } from '@gm/engine/src/core/mode-equality';
import { rollPolicy } from '@gm/engine/src/core/policy';
import { registry } from '@gm/engine/src/data/registry';
import { createGameStore } from '../../../src/app/src/store/game-store';
import type { GameStore } from '../../../src/app/src/store/game-store';
import { loadRun, RUN_STORAGE_KEY, saveRun } from '../../../src/app/src/adapters/persistence';
import type { LoadedRun, LoadResult, SaveResult } from '../../../src/app/src/adapters/persistence';
import { scanEngineIsolation } from '../../unit/engine/support/engine-isolation-scanner';
// Namespace-импорт для typeof-типизации importOriginal (модуль уже загружается
// именованными импортами выше; тип берётся из top-level импорта, не inline).
import * as EngineReplayModule from '@gm/engine/src/core/replay';

// Шпионы engine-контракта (Vitest 5: top-level mock, importOriginal сохраняет
// остальные экспорты): saveRun/loadRun вызывают те же модульные функции.
vi.mock('@gm/engine/src/core/replay', async (importOriginal) => {
  const actual = await importOriginal<typeof EngineReplayModule>();
  return {
    ...actual,
    serializeRun: vi.fn(actual.serializeRun),
    importRun: vi.fn(actual.importRun),
    replay: vi.fn(actual.replay),
  };
});

/** Сид фикстур (конвенция app game_store / engine replay_modes). */
const SEED = 16;
/** Сид второго забега для NEW_RUN-цикла (segment-контракт журнала). */
const SEED_B = 27;
/** Корень репозитория для статического скана изоляции engine. */
const REPO_ROOT = resolve(import.meta.dirname, '../../..');

// ─── Фикстуры на реальном engine (паттерн game_store.test.ts, локально) ───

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
 * напрямую (переход altar→roll DEFERRED; конвенция makeState/rollFixture).
 */
function rollFixture(seed: number = SEED): RunState {
  const store = createGameStore();
  store.getState().dispatch(initAction(seed));
  const { rejected, run } = store.getState();
  if (rejected !== null) throw new Error(rejected.reason);
  return { ...run, phase: 'roll' };
}

/** Lost-фикстура для NEW_RUN (gate фазы 'lost'; конвенция makeState). */
function lostFixture(seed: number = SEED): RunState {
  return { ...initializedStore(seed).getState().run, phase: 'lost' };
}

/** Dispatch принятого действия; неожиданный reject — ошибка фикстуры. */
function acceptedDispatch(store: StoreApi<GameStore>, action: Action): void {
  store.getState().dispatch(action);
  const { rejected } = store.getState();
  if (rejected !== null) throw new Error(`Неожиданный reject: ${rejected.reason}`);
}

/** Фактические грани покрытия rollPolicy из стола после принятого броска. */
function extractedFaces(state: RunState, required: readonly DieId[]): Record<DieId, Face> {
  const byId = new Map(state.table.map((d) => [d.id, d.face]));
  const faces: Record<DieId, Face> = {};
  for (const id of required) {
    const face = byId.get(id);
    if (face === undefined) throw new Error(`Кость ${id} отсутствует на столе после броска`);
    faces[id] = face;
  }
  return faces;
}

/**
 * Каноническая разбивка GM_OVERRIDE всех зачётных граней (паттерн engine
 * replay_roundtrip: валидна для любых фактических граней фикстуры).
 */
function canonicalOverride(required: readonly DieId[], faces: Record<DieId, Face>): Action {
  return {
    type: 'GM_OVERRIDE',
    breakdown: required
      .filter((id) => registry.tables.single_face_scores[faces[id]] !== undefined)
      .map((id) => ({
        kind: 'single' as const,
        face: faces[id],
        die: id,
        score: registry.tables.single_face_scores[faces[id]],
      })),
  };
}

/** Хвост цепочки по состоянию (симметричен обоим режимам, конвенция replay_modes). */
function tailAction(store: StoreApi<GameStore>): Action {
  return rollPolicy(store.getState().run).choicePoint
    ? { type: 'LOCK' }
    : { type: 'USE_CONSUMABLE', item: 'beer' };
}

/**
 * Поведенческая партия на roll-фикстуре: бросок → GM_OVERRIDE → FISHING_ROD
 * (цель) → EVALUATE_ROLL → RECORD → второй бросок → EVALUATE_ROLL → хвост.
 * Виртуальный режим (ROLL); фактические грани извлекаются из стола.
 */
function virtualParty(store: StoreApi<GameStore>): Array<Record<DieId, Face>> {
  const rolls: Array<Record<DieId, Face>> = [];
  const required = rollPolicy(store.getState().run).requiredDice;
  acceptedDispatch(store, { type: 'ROLL' });
  const faces = extractedFaces(store.getState().run, required);
  rolls.push(faces);
  acceptedDispatch(store, canonicalOverride(required, faces));
  acceptedDispatch(store, { type: 'FISHING_ROD', target: required[0], source: 'swamp' });
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, { type: 'RECORD' });
  const required2 = rollPolicy(store.getState().run).requiredDice;
  acceptedDispatch(store, { type: 'ROLL' });
  rolls.push(extractedFaces(store.getState().run, required2));
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, tailAction(store));
  return rolls;
}

/** Физическая партия: те же действия, ROLL заменён ENTER_FACES тех же граней. */
function physicalParty(store: StoreApi<GameStore>, rolls: ReadonlyArray<Record<DieId, Face>>): void {
  const required = rollPolicy(store.getState().run).requiredDice;
  acceptedDispatch(store, { type: 'ENTER_FACES', faces: rolls[0] });
  acceptedDispatch(store, canonicalOverride(required, rolls[0]));
  acceptedDispatch(store, { type: 'FISHING_ROD', target: required[0], source: 'swamp' });
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, { type: 'RECORD' });
  acceptedDispatch(store, { type: 'ENTER_FACES', faces: rolls[1] });
  acceptedDispatch(store, { type: 'EVALUATE_ROLL' });
  acceptedDispatch(store, tailAction(store));
}

/** Непустая русская причина (контракт отказа ADR-0010). */
function expectRussian(text: string): void {
  expect(typeof text).toBe('string');
  expect(text.length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(text)).toBe(true);
}

/** Сужение LoadResult до успеха (отказ — ошибка теста с русской причиной). */
function loadedRun(result: LoadResult): LoadedRun {
  if (!result.ok) throw new Error(`Ожидался успех loadRun, отказ: ${result.reason}`);
  return result;
}

/** Русская причина отказа (успех — ошибка теста). */
function failureReason(result: SaveResult | LoadResult): string {
  if (result.ok) throw new Error('Ожидался отказ адаптера, получен успех');
  expectRussian(result.reason);
  return result.reason;
}

/** Гидрация через init-канал store (REP-006): createGameStore(run, actionLog). */
function hydrate(loaded: LoadedRun): StoreApi<GameStore> {
  return createGameStore(loaded.run, loaded.actionLog);
}

/** Поведенческая roll-фикстура store: лог начинается с INIT_RUN (сверка E24). */
function behavioralStore(seed: number = SEED): StoreApi<GameStore> {
  return createGameStore(rollFixture(seed), [initAction(seed)]);
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(serializeRun).mockClear();
  vi.mocked(importRun).mockClear();
  vi.mocked(replay).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// ─── AC-1: saveRun — только принятые actions, лог store, engine без Storage ───

describe('AC-1: saveRun — только принятые actions; serializeRun получает лог store; engine без Storage', () => {
  test('AC-1: saveRun(state, лог store) → localStorage JSON = RunRecord; rejected исключён, порядок dispatch сохранён', () => {
    const store = initializedStore();
    acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: false });
    store.getState().dispatch({ type: 'ROLL' }); // rejected в фазе «Алтарь»
    expect(store.getState().rejected).not.toBeNull();
    const { run, actionLog } = store.getState();
    vi.mocked(serializeRun).mockClear();
    expect(saveRun(run, actionLog)).toEqual({ ok: true });
    // serializeRun получает state + лог store (не RunState.journal).
    expect(serializeRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(serializeRun).mock.calls[0][0]).toBe(run);
    expect(vi.mocked(serializeRun).mock.calls[0][1]).toBe(actionLog);
    const json = localStorage.getItem(RUN_STORAGE_KEY);
    expect(json).not.toBeNull();
    const record = JSON.parse(json as string);
    expect(record.version).toBe(RUN_STATE_VERSION);
    expect(record.seed).toBe(SEED);
    expect(record.actions).toEqual(actionLog); // только принятые, порядок dispatch
    expect(record.actions.map((a: Action) => a.type)).toEqual(['INIT_RUN', 'SET_AUTO_ROLLS']);
    expect(record.actions.some((a: Action) => a.type === 'ROLL')).toBe(false);
  });

  test('AC-1 (edge): лог из одного INIT_RUN сохраняется; rejected сразу после INIT_RUN исключён', () => {
    const store = initializedStore();
    store.getState().dispatch({ type: 'ROLL' }); // rejected сразу после INIT_RUN
    expect(store.getState().rejected).not.toBeNull();
    const { run, actionLog } = store.getState();
    expect(saveRun(run, actionLog)).toEqual({ ok: true });
    const record = JSON.parse(localStorage.getItem(RUN_STORAGE_KEY) as string);
    expect(record.actions).toHaveLength(1);
    expect(record.actions[0].type).toBe('INIT_RUN');
    expect(record.actions[0].seed).toBe(SEED);
  });

  test('AC-1 (edge): журнал RunState (русские строки) не источник Action-лога — шпион: передан лог store', () => {
    const store = initializedStore();
    acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: false });
    const { run, actionLog } = store.getState();
    // SET_AUTO_ROLLS — настройка app: в Action-логе есть, в журнале engine нет.
    expect(actionLog).toHaveLength(2);
    expect(run.journal.length).toBe(1);
    expect(run.journal.tail[0].text).toBe('Забег инициализирован');
    expect(saveRun(run, actionLog)).toEqual({ ok: true });
    expect(vi.mocked(serializeRun).mock.calls[0][1]).toBe(actionLog); // лог store по ссылке
    expect(vi.mocked(serializeRun).mock.calls[0][1]).not.toBe(run.journal);
  });

  test('AC-1 (скан): reducer/engine не импортируют Storage; изоляция engine чиста', () => {
    // Статический скан изоляции engine (запрещённые импорты/недетерминизм).
    expect(scanEngineIsolation(REPO_ROOT)).toEqual([]);
    // Storage-идентификаторы отсутствуют в коде модулей save/load-пути
    // (комментарии маскируются: упоминания запретов в doc — не код).
    for (const file of ['reducer.ts', 'replay.ts', 'state.ts']) {
      const source = readFileSync(resolve(REPO_ROOT, 'src/engine/src/core', file), 'utf8');
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      expect(code).not.toMatch(/localStorage|sessionStorage|indexedDB|\bStorage\b/);
    }
  });
});

// ─── AC-2: loadRun — валидация + replay, русская причина, прежнее сохранено ───

describe('AC-2: loadRun — валидация ДО replay; русская причина; состояние не подменяется молча', () => {
  test('AC-2: валидная запись → store инициализирован final replay (состояние+журнал совпадают); importRun ДО replay', () => {
    const store = initializedStore();
    acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: false });
    const live = store.getState();
    expect(saveRun(live.run, live.actionLog)).toEqual({ ok: true });
    vi.mocked(importRun).mockClear();
    vi.mocked(replay).mockClear();
    const loaded = loadedRun(loadRun());
    // Валидация структуры ДО проигрывания (порядок вызовов engine-контракта).
    expect(importRun).toHaveBeenCalledTimes(1);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(vi.mocked(importRun).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(replay).mock.invocationCallOrder[0],
    );
    const restored = hydrate(loaded);
    expect(restored.getState().run).toEqual(live.run);
    expect(restored.getState().run.journal.hash).toBe(live.run.journal.hash);
    expect(restored.getState().run.journal.length).toBe(live.run.journal.length);
    expect(firstDivergence(restored.getState().run.journal, live.run.journal)).toBeNull();
    // Лог восстановлен из record.actions (принятые), не из журнала.
    expect(restored.getState().actionLog).toEqual(live.actionLog);
    expect(restored.getState().rejected).toBeNull();
    // Гидрированный store — полноценный: dispatch продолжает аппендить лог.
    acceptedDispatch(restored, { type: 'SET_AUTO_ROLLS', enabled: true });
    expect(restored.getState().actionLog).toHaveLength(live.actionLog.length + 1);
  });

  test('AC-2: несовместимая версия → русская причина; прежнее состояние не подменяется', () => {
    const record = serializeRun(initializedStore().getState().run, [initAction()]);
    const incompatible = { ...record, version: RUN_STATE_VERSION + 1 };
    localStorage.setItem(RUN_STORAGE_KEY, JSON.stringify(incompatible));
    const previous = initializedStore(SEED_B);
    const before = previous.getState().run;
    const reason = failureReason(loadRun());
    expect(reason).toMatch(/версия/i);
    expect(previous.getState().run).toBe(before); // прежнее сохранено (referentially)
    expect(localStorage.getItem(RUN_STORAGE_KEY)).toBe(JSON.stringify(incompatible));
  });

  test('AC-2: битый JSON ("{oops") → русская причина, без необработанного исключения', () => {
    localStorage.setItem(RUN_STORAGE_KEY, '{oops');
    const previous = initializedStore();
    const before = previous.getState().run;
    const reason = failureReason(loadRun());
    expect(reason).toMatch(/Битый JSON/);
    expect(previous.getState().run).toBe(before);
  });

  test('AC-2: расхождение record.seed (сверка E24) → русская причина', () => {
    const store = initializedStore();
    const record = serializeRun(store.getState().run, store.getState().actionLog);
    localStorage.setItem(RUN_STORAGE_KEY, JSON.stringify({ ...record, seed: record.seed + 1 }));
    const reason = failureReason(loadRun());
    expect(reason).toMatch(/Сид записи не совпадает/);
    expect(store.getState().run.seed).toBe(SEED); // состояние не тронуто
  });

  test('AC-2 (edge): ключ отсутствует (первый запуск) → чистое начальное состояние без ошибки', () => {
    expect(localStorage.getItem(RUN_STORAGE_KEY)).toBeNull();
    const loaded = loadedRun(loadRun());
    expect(loaded.run).toEqual(blankState());
    expect(loaded.actionLog).toEqual([]);
    const restored = hydrate(loaded);
    const fresh = createGameStore();
    expect(restored.getState().run).toEqual(fresh.getState().run);
    expect(restored.getState().actionLog).toEqual([]);
    expect(restored.getState().rejected).toBeNull();
  });

  test('AC-2 (edge): версия текущая, но actions повреждены → ошибка replay surfaced', () => {
    const store = initializedStore();
    const record = serializeRun(store.getState().run, store.getState().actionLog);
    // Структура валидна (тип из замкнутого union), но ROLL нелегален в «Алтарь».
    const corrupted = { ...record, actions: [initAction(), { type: 'ROLL' }] };
    localStorage.setItem(RUN_STORAGE_KEY, JSON.stringify(corrupted));
    const reason = failureReason(loadRun());
    expect(reason).toMatch(/недоступно в фазе/);
    expect(store.getState().run.phase).toBe('altar'); // прежнее сохранено
  });

  test('AC-2 (edge): load не мутирует JSON в storage (валидная и битая записи)', () => {
    const store = initializedStore();
    expect(saveRun(store.getState().run, store.getState().actionLog)).toEqual({ ok: true });
    const validJson = localStorage.getItem(RUN_STORAGE_KEY);
    loadedRun(loadRun());
    expect(localStorage.getItem(RUN_STORAGE_KEY)).toBe(validJson);
    localStorage.setItem(RUN_STORAGE_KEY, '{oops');
    failureReason(loadRun());
    expect(localStorage.getItem(RUN_STORAGE_KEY)).toBe('{oops');
  });
});

// ─── AC-3: round-trip save→load — состояние+журнал идентичны, идемпотентность ───

describe('AC-3: round-trip save→load (jsdom, store-фикстура): итог идентичен, порядок сохранён, идемпотентен', () => {
  test('AC-3: same-mode round-trip достижимой партии (INIT_RUN + SET_AUTO_ROLLS×N): состояние и журнал deep-equal', () => {
    const store = initializedStore();
    for (let i = 0; i < 6; i++) {
      acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: i % 2 === 0 });
    }
    const live = store.getState();
    expect(saveRun(live.run, live.actionLog)).toEqual({ ok: true });
    // «Очистка store»: восстановление только из loadRun (новый store).
    const restored = hydrate(loadedRun(loadRun()));
    expect(restored.getState().run).toEqual(live.run); // same-mode deep-equal, включая журнал
    expect(restored.getState().run.journal.hash).toBe(live.run.journal.hash);
    expect(firstDivergence(restored.getState().run.journal, live.run.journal)).toBeNull();
    // Порядок действий сохранён.
    expect(restored.getState().actionLog).toEqual(live.actionLog);
    expect(restored.getState().actionLog.map((a) => a.type)).toEqual([
      'INIT_RUN',
      'SET_AUTO_ROLLS',
      'SET_AUTO_ROLLS',
      'SET_AUTO_ROLLS',
      'SET_AUTO_ROLLS',
      'SET_AUTO_ROLLS',
      'SET_AUTO_ROLLS',
    ]);
  });

  test('AC-3: NEW_RUN-цикл (segment-контракт): round-trip воспроизводит журнал нового забега', () => {
    const store = createGameStore(lostFixture(SEED));
    acceptedDispatch(store, { type: 'NEW_RUN' }); // лог сброшен (segment)
    acceptedDispatch(store, initAction(SEED_B));
    acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: false });
    acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: true });
    const live = store.getState();
    expect(saveRun(live.run, live.actionLog)).toEqual({ ok: true });
    const restored = hydrate(loadedRun(loadRun()));
    expect(restored.getState().run).toEqual(live.run);
    expect(restored.getState().run.journal.hash).toBe(live.run.journal.hash);
    expect(restored.getState().run.journal.length).toBe(live.run.journal.length);
    expect(firstDivergence(restored.getState().run.journal, live.run.journal)).toBeNull();
    // actions[0] — INIT_RUN нового забега (граница персистентного журнала).
    expect(restored.getState().actionLog).toHaveLength(3);
    expect(restored.getState().actionLog[0].type).toBe('INIT_RUN');
    expect(restored.getState().run.seed).toBe(SEED_B);
  });

  test('AC-3: повторный save→load идемпотентен (JSON и состояние не дрейфуют)', () => {
    const store = initializedStore();
    acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: false });
    expect(saveRun(store.getState().run, store.getState().actionLog)).toEqual({ ok: true });
    const json0 = localStorage.getItem(RUN_STORAGE_KEY);
    let current = store;
    for (let i = 0; i < 3; i++) {
      const next = hydrate(loadedRun(loadRun()));
      expect(next.getState().run).toEqual(current.getState().run);
      expect(next.getState().actionLog).toEqual(current.getState().actionLog);
      expect(saveRun(next.getState().run, next.getState().actionLog)).toEqual({ ok: true });
      expect(localStorage.getItem(RUN_STORAGE_KEY)).toBe(json0); // запись не дрейфует
      current = next;
    }
  });

  test('AC-3: кросс-режимная пара (ROLL vs ENTER_FACES тех же граней + GM_OVERRIDE + FISHING_ROD): equalModuloMode=true, строгий equal=false; записи JSON без потерь', () => {
    const virtual = behavioralStore();
    const physical = behavioralStore();
    virtual.getState().setDiceMode('virtual');
    physical.getState().setDiceMode('physical');
    const rolls = virtualParty(virtual);
    physicalParty(physical, rolls);
    const v = virtual.getState();
    const p = physical.getState();
    // Компаратор engine-core 009 (импортируется, не дублируется).
    expect(equalModuloMode(v.run, p.run)).toBe(true);
    expect(v.run).not.toEqual(p.run); // playerRolls/mode-записи журнала различаются by design
    expect(v.run.rng.playerRolls).not.toEqual(p.run.rng.playerRolls);
    expect(v.run.table).toEqual(p.run.table);
    expect(v.run.bank).toEqual(p.run.bank);
    // saveRun обеих партий: записи адаптера проходят JSON без потерь
    // (GM_OVERRIDE.breakdown и FISHING_ROD.target сохранены).
    expect(saveRun(v.run, v.actionLog)).toEqual({ ok: true });
    const virtualJson = localStorage.getItem(RUN_STORAGE_KEY) as string;
    expect(saveRun(p.run, p.actionLog)).toEqual({ ok: true });
    const physicalJson = localStorage.getItem(RUN_STORAGE_KEY) as string;
    const virtualImported = importRun(virtualJson);
    const physicalImported = importRun(physicalJson);
    expect(virtualImported.actions).toEqual(v.actionLog);
    expect(physicalImported.actions).toEqual(p.actionLog);
    expect(virtualImported.actions[2]).toEqual(v.actionLog[2]); // GM_OVERRIDE.breakdown
    expect(physicalImported.actions[3]).toEqual(p.actionLog[3]); // FISHING_ROD.target
    // Foundation-граница (altar→roll DEFERRED): loadRun поведенческой записи
    // surfaced-отказ фазового gate с русской причиной — не молчаливая подмена.
    const before = physical.getState().run;
    const reason = failureReason(loadRun());
    expect(reason).toMatch(/недоступно в фазе/);
    expect(physical.getState().run).toBe(before); // прежнее состояние сохранено
  });

  test('AC-3 (edge): длинная партия (500 принятых действий) — load успешен, итог идентичен', () => {
    const store = initializedStore();
    for (let i = 0; i < 500; i++) {
      acceptedDispatch(store, { type: 'SET_AUTO_ROLLS', enabled: i % 2 === 0 });
    }
    const live = store.getState();
    expect(saveRun(live.run, live.actionLog)).toEqual({ ok: true });
    const restored = hydrate(loadedRun(loadRun()));
    expect(restored.getState().run).toEqual(live.run);
    expect(restored.getState().actionLog).toHaveLength(501);
    // Бюджет replay O(N) верифицирован engine-тестами (replay/replay_roundtrip);
    // здесь — детерминированная корректность длинной цепочки, без таймингов.
  });
});

// ─── AC-4: Storage-ошибки — русская причина без падения панели ───

describe('AC-4: Storage-ошибки (quota/недоступен/private-mode): русская причина, прежняя запись цела', () => {
  test('AC-4: setItem → QuotaExceededError → русская причина; прежняя запись не повреждена', () => {
    const first = initializedStore();
    expect(saveRun(first.getState().run, first.getState().actionLog)).toEqual({ ok: true });
    const json0 = localStorage.getItem(RUN_STORAGE_KEY);
    // jsdom Storage: методы резолвятся через прототип IDL-обёртки — шпион
    // ставится на Storage.prototype (instance-own свойство обёртка игнорирует).
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    const second = initializedStore(SEED_B);
    const reason = failureReason(saveRun(second.getState().run, second.getState().actionLog));
    expect(reason).toMatch(/переполнено/);
    expect(localStorage.getItem(RUN_STORAGE_KEY)).toBe(json0); // quota не повреждает прежнюю запись
    vi.restoreAllMocks();
    // Прежняя запись по-прежнему загружается (состояние первого забега).
    const loaded = loadedRun(loadRun());
    expect(loaded.run).toEqual(first.getState().run);
  });

  test('AC-4: getItem throw (эмуляция private-mode) → русская причина без падения; состояние сохранено', () => {
    const previous = initializedStore();
    const before = previous.getState().run;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('storage disabled', 'SecurityError');
    });
    const reason = failureReason(loadRun());
    expect(reason).toMatch(/недоступно/);
    expect(previous.getState().run).toBe(before); // панель не падает, прежнее сохранено
  });

  test('AC-4: storage недоступен (отсутствует) → saveRun/loadRun русская причина; повторные отказы стабильны', () => {
    vi.stubGlobal('localStorage', undefined);
    const store = initializedStore();
    const saveReasons: string[] = [];
    const loadReasons: string[] = [];
    for (let i = 0; i < 3; i++) {
      saveReasons.push(failureReason(saveRun(store.getState().run, store.getState().actionLog)));
      loadReasons.push(failureReason(loadRun()));
    }
    // Стабильная ошибка без накопления/деградации.
    expect(new Set(saveReasons).size).toBe(1);
    expect(new Set(loadReasons).size).toBe(1);
    expect(saveReasons[0]).toMatch(/недоступно/);
    expect(loadReasons[0]).toMatch(/недоступно/);
    expect(store.getState().run.phase).toBe('altar'); // состояние сохранено
  });

  test('AC-4 (edge): setItem throw не-quota (недоступен) → русская причина; прежняя запись цела', () => {
    const first = initializedStore();
    expect(saveRun(first.getState().run, first.getState().actionLog)).toEqual({ ok: true });
    const json0 = localStorage.getItem(RUN_STORAGE_KEY);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const second = initializedStore(SEED_B);
    const reason = failureReason(saveRun(second.getState().run, second.getState().actionLog));
    expect(reason).toMatch(/недоступно/);
    expect(localStorage.getItem(RUN_STORAGE_KEY)).toBe(json0);
  });
});