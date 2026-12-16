/// <reference types="vite/client" />
// app/adapters/devhook — dev-only наблюдение window.__GAME__ (ADR-0004,
// TR-ux-006, протокол golden-run; REP-007). Хук НЕ второй владелец игрового
// состояния и не второй канал мутации: dispatch(action) — тот же замкнутый
// Action и тот же store.dispatch → engine reduce, что и UI; getState —
// read-only снимок: клон среза данных {run, actionLog, rejected, diceMode}
// (structuredClone) + глубокая заморозка КЛОНА — live store никогда не
// замораживается, каналы dispatch/setDiceMode в снимок не входят; мутация
// снимка throw в strict-режиме, store не меняется. getRejected — последнее
// отклонение store (тип + непустая русская причина), успех очищает до null.
//
// Публикация только при import.meta.env.DEV (Vite 8): в production-сборке
// gate статически false — вызов и модуль tree-shaken, строковый литерал
// "__GAME__" в dist отсутствует. Build-проверка — отдельный CI-скрипт
// `npm run verify:devhook` (src/app/scripts/verify-devhook.mjs), не Vitest.
// Подключение — после store (architecture.md Initialization order, шаг 7);
// единственная точка монтирования — src/app/src/index.ts.

import type { StoreApi } from 'zustand/vanilla';
import type { Action } from '@gm/engine/src/core/action';
import type { GameStore } from '../store/game-store';

/**
 * Отклонение в контракте хука: тип действия + непустая русская причина
 * reducer'а. Проекция store.rejected ({action, reason}) — полный Action
 * наружу не публикуется, golden-run читает тип и причину.
 */
export interface DevhookRejected {
  readonly type: Action['type'];
  readonly reason: string;
}

/**
 * Срез данных store без каналов изменений (dispatch/setDiceMode) — состав
 * снимка getState. Plain JSON-safe данные (RunState сериализуем, ADR-0010).
 */
export type GameStoreData = Pick<GameStore, 'run' | 'actionLog' | 'rejected' | 'diceMode'>;

/**
 * Контракт window.__GAME__ (golden-run): ровно три операции — чтение
 * снимка, чтение последнего отклонения, dispatch замкнутого Action.
 * Канала прямой записи состояния у хука нет.
 */
export interface GameDevhook {
  /** Read-only снимок: клон среза данных + глубокая заморозка клона. */
  readonly getState: () => GameStoreData;
  /** Последнее отклонение store (тип + русская причина); null после успеха. */
  readonly getRejected: () => DevhookRejected | null;
  /** Тот же канал изменений, что UI: store.dispatch → engine reduce. */
  readonly dispatch: (action: Action) => void;
}

declare global {
  interface Window {
    /** Dev-only хук наблюдения (ADR-0004); в production не публикуется. */
    __GAME__?: GameDevhook;
  }
}

/**
 * Рекурсивная заморозка графа КЛОНА снимка (live store не замораживается:
 * побочного эффекта чтения на store нет). Попытка записи в strict-режиме
 * бросает TypeError. Повторный обход замороженных узлов пропускается
 * (Object.isFrozen) — циклы безопасны.
 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Публикует window.__GAME__ для переданного store только в development
 * (import.meta.env.DEV, Vite 8). Вне DEV — no-op: объект не создаётся и
 * свойство window не появляется (runtime typeof === 'undefined').
 */
export function installDevhook(store: StoreApi<GameStore>): void {
  if (!import.meta.env.DEV) {
    return;
  }
  const hook: GameDevhook = {
    getState: () => {
      // Клон среза данных: методы dispatch/setDiceMode в снимок не входят
      // (structuredClone функции не копирует), live-объекты store не
      // замораживаются и не алиасятся снимком.
      const { run, actionLog, rejected, diceMode } = store.getState();
      return deepFreeze(structuredClone({ run, actionLog, rejected, diceMode }));
    },
    getRejected: () => {
      const { rejected } = store.getState();
      return rejected === null ? null : { type: rejected.action.type, reason: rejected.reason };
    },
    dispatch: (action) => store.getState().dispatch(action),
  };
  window.__GAME__ = hook;
}
