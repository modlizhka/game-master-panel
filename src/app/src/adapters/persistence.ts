// app/adapters/persistence — save/load вне reducer (ADR-0004/0010, TR-ux-018;
// REP-006). Тонкий адаптер: только JSON ⇄ localStorage и surfaced-ошибки;
// сериализация/валидация/проигрывание принадлежат engine (serializeRun/
// importRun/replay). Reducer/engine о Storage не знают (статический скан
// engine-isolation); store о Storage не знает (game-store, скан AC-4 story-001).
//
// Владение Action-логом (ADR-0010): лог приходит из store (append только
// rejected === null); RunState.journal (русские строки) не источник и не
// восстанавливает лог. saveRun передаёт лог store в serializeRun как есть;
// loadRun восстанавливает лог из record.actions (принятые действия записи).
//
// Гидрация — через инициализацию store, не runtime-мутацию: loadRun возвращает
// {run, actionLog} — initial-данные для createGameStore(run, actionLog)
// (init-канал REP-006). При отказе ({ok:false, reason}) вызывающая сторона
// сохраняет текущий store и показывает русскую причину: состояние не
// подменяется молча. Необработанных исключений нет: любой отказ (битый JSON,
// несовместимая версия, расхождение сида, reject replay, Storage-ошибка) —
// {ok:false, reason} с непустой русской причиной.
//
// Ключ и формат фиксируются реализацией: RUN_STORAGE_KEY, JSON RunRecord
// {version, seed, actions}; версия схемы — record.version; несовместимая
// версия → отказ replay ДО проигрывания (story-003), не молчаливое
// проигрывание как текущая. Первый запуск (ключ отсутствует) → чистое
// начальное состояние без ошибки.

import { importRun, replay, serializeRun } from '@gm/engine/src/core/replay';
import type { RunRecord } from '@gm/engine/src/core/replay';
import { createInitialState, RUN_STATE_VERSION } from '@gm/engine/src/core/state';
import type { RunState } from '@gm/engine/src/core/state';
import type { Action } from '@gm/engine/src/core/action';

/** Ключ localStorage единственной записи забега (значение — JSON RunRecord). */
export const RUN_STORAGE_KEY = 'gm-panel.run';

/** Отказ адаптера: непустая русская причина; состояние не подменяется молча. */
export interface PersistenceFailure {
  readonly ok: false;
  readonly reason: string;
}

/** Успех saveRun: RunRecord сериализован и записан в localStorage. */
export interface SaveSuccess {
  readonly ok: true;
}

/** Результат saveRun: успех либо русская причина отказа (без throw наружу). */
export type SaveResult = SaveSuccess | PersistenceFailure;

/**
 * Успех loadRun: initial-данные для createGameStore(run, actionLog) —
 * final replay + восстановленный лог принятых действий (record.actions).
 * Ключ отсутствует → blank-state текущей версии и пустой лог (первый запуск).
 */
export interface LoadedRun {
  readonly ok: true;
  readonly run: RunState;
  readonly actionLog: Action[];
}

/** Результат loadRun: initial-данные либо русская причина (прежнее сохранено). */
export type LoadResult = LoadedRun | PersistenceFailure;

/**
 * Русская причина Storage-отказа. QuotaExceededError (переполнение) отличаем
 * от недоступности (private-mode/SecurityError/отсутствие Storage): имя
 * ошибки, не числовой code (хардкод игровых/платформенных чисел запрещён).
 */
function storageFailureDetail(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'QuotaExceededError'
  ) {
    return 'хранилище браузера переполнено (QuotaExceededError)';
  }
  return 'хранилище браузера недоступно';
}

/**
 * Сохраняет забег: serializeRun(state, лог store) → RunRecord → JSON →
 * localStorage[RUN_STORAGE_KEY]. Лог — принятые действия store (порядок
 * dispatch); отклонённые в него не попадают (владелец — store, ADR-0010).
 * Отказ валидации serializeRun (пустой лог, не-INIT_RUN первым, нематери-
 * ализованный сид, расхождение сида E24) и Storage-ошибки (quota/недоступен)
 * → {ok:false, reason} с русской причиной; прежняя запись не повреждается
 * (setItem либо записывает целиком, либо отказывает — частичной записи нет).
 */
export function saveRun(state: RunState, actionLog: Action[]): SaveResult {
  let json: string;
  try {
    json = JSON.stringify(serializeRun(state, actionLog));
  } catch (error) {
    // serializeRun/importRun — throw Error с русской причиной (контракт engine).
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    localStorage.setItem(RUN_STORAGE_KEY, json);
  } catch (error) {
    return { ok: false, reason: `Не удалось сохранить забег: ${storageFailureDetail(error)}` };
  }
  return { ok: true };
}

/**
 * Загружает забег: JSON из localStorage → importRun (валидация структуры
 * RunRecord ДО replay: битый JSON/формат/сверка сида E24) → replay(record)
 * (проверка версии ДО проигрывания; reject → отказ) → {run: final,
 * actionLog: record.actions} для createGameStore(run, actionLog).
 * Ключ отсутствует (первый запуск) → чистое начальное состояние без ошибки.
 * Любой отказ — {ok:false, reason} (русская причина); JSON в storage не
 * мутируется; прежнее состояние вызывающей стороны не подменяется молча.
 */
export function loadRun(): LoadResult {
  let json: string | null;
  try {
    json = localStorage.getItem(RUN_STORAGE_KEY);
  } catch (error) {
    return { ok: false, reason: `Не удалось прочитать сохранение: ${storageFailureDetail(error)}` };
  }
  if (json === null) {
    // Первый запуск: blank-state текущей версии (createInitialState, не хардкод).
    const init = createInitialState(RUN_STATE_VERSION);
    if (!init.ok) {
      // Недостижимо для текущей версии; контракт InitialStateResult обработан
      // отказом с русской причиной (как в store), молчаливого создания нет.
      return { ok: false, reason: init.reason };
    }
    return { ok: true, run: init.state, actionLog: [] };
  }
  let record: RunRecord;
  try {
    record = importRun(json);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const result = replay(record);
  if (!result.ok) {
    // Контракт replay: при отказе error — непустая русская причина; версия
    // несовместима → отказ ДО reduce, расхождение/reject → divergedAt+причина.
    return { ok: false, reason: result.error ?? 'Запись забега не воспроизведена' };
  }
  return { ok: true, run: result.final, actionLog: record.actions };
}