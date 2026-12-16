// Сериализация забега в формат RunRecord (ADR-0010, ревизия 2026-11-20;
// story-001 эпика foundation-replay). Владелец сериализации — engine/core/replay.
//
// Контракт:
// - RunRecord = { version, seed, actions[] } — упорядоченный журнал ПРИНЯТЫХ
//   Action (ENTER_FACES с гранями, цели, GM_OVERRIDE). Лог приходит из app store
//   (владелец Action-лога, ADR-0010); serializeRun не фильтрует и не восстанавливает
//   лог из RunState.journal (русские строки — не источник Action-лога).
// - Первый action ОБЯЗАН быть INIT_RUN с материализованным seed:number (целое).
//   INIT_RUN.seed в union опционален для удобства UI (random), но app разрешает
//   random→конкретное число (crypto, ADR-0006) ДО логирования. Запись без
//   INIT_RUN/сида невоспроизводима → отказ.
// - record.seed сверочный (E24) и сверяется с actions[0].seed КАК ЗАЛОГИРОВАНО
//   (строгое равенство). Целый сид вне [0, 2^32) нормализуется >>>0 в state.seed
//   (ADR-0006), но остаётся сырым в логе → строгая сверка отклоняет такую запись;
//   диапазон [0, 2^32) — ответственность app.
// - Канал отказа зафиксирован story: throw Error с непустой русской причиной
//   (сигнатура ADR serializeRun(state, actions): RunRecord без error-поля).
// - version = state.version; actions копируются в новый массив без изменения
//   порядка; мутация записи (массива) не затрагивает входной лог.
//
// SCOPE story-001: формат RunRecord и валидация записи (serializeRun).
// SCOPE story-003: replay(record, reference?) — детерминированное проигрывание,
// отказ несовместимой версии ДО reduce, инкрементальное сравнение с эталоном
// (хеш-цепочка журнала O(1) + изменённые ветви RunState), без массива снимков.
// Обработчик INIT_RUN/generateRun — story-002 (в reducer); NEW_RUN — story-004;
// экспорт/импорт end-to-end + golden-run эталон — story-005.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine (reducer/state/journal/mode-equality); DOM/Storage/сети/часов/
// случайности нет. Вся случайность — seeded RNG внутри reduce (ADR-0006).

import { ACTION_TYPES } from './action';
import type { Action } from './action';
import { firstDivergence, journalsEqual } from './journal';
import { reduce } from './reducer';
import { createInitialState, RUN_STATE_VERSION } from './state';
import type { RunState } from './state';

/**
 * Формат записи забега (ADR-0010, дословно): версия схемы RunState + сверочный
 * сид (E24) + упорядоченный журнал принятых Action. Компактен (сид+действия);
 * сериализуется JSON без потери порядка (экспорт/импорт — story-005).
 */
export type RunRecord = {
  /** Версия схемы RunState (state.version); проверка совместимости — при replay. */
  version: number;
  /** Исходный сид (E24: given | random, фиксируется); сверочный, === actions[0].seed. */
  seed: number;
  /** Упорядоченный журнал ПРИНЯТЫХ Action; первый — INIT_RUN с материализованным сидом. */
  actions: Action[];
};

/**
 * Сериализует забег в RunRecord (ADR-0010). Чистая функция: одинаковые
 * (state, actions) → идентичная запись; входные state/actions не мутируются.
 *
 * Валидация ДО построения записи (отказ — throw Error с русской причиной):
 * - actions непуст;
 * - actions[0] — INIT_RUN;
 * - actions[0].seed — материализованное целое число (не undefined/нечисло/нецелое);
 * - state.seed === actions[0].seed строго (как залогировано, сверка E24).
 *
 * record.version = state.version; record.seed = state.seed; actions копируются
 * в новый массив (порядок сохраняется). Отклонённые Action в журнал не попадают —
 * лог приходит из store; serializeRun не фильтрует его.
 */
export function serializeRun(state: RunState, actions: Action[]): RunRecord {
  if (actions.length === 0) {
    throw new Error('Запись должна начинаться с INIT_RUN с материализованным сидом: журнал действий пуст');
  }
  const first = actions[0];
  if (first.type !== 'INIT_RUN') {
    throw new Error('Запись должна начинаться с INIT_RUN с материализованным сидом');
  }
  const seed = first.seed;
  if (typeof seed !== 'number' || !Number.isInteger(seed)) {
    throw new Error('INIT_RUN в записи должен содержать материализованный сид — целое число');
  }
  if (state.seed !== seed) {
    throw new Error('Сид состояния не совпадает с сидом INIT_RUN в журнале (сверка E24)');
  }
  return {
    version: state.version,
    seed: state.seed,
    actions: [...actions],
  };
}

/**
 * Результат проигрывания записи (ADR-0010): финальное состояние + признак успеха.
 * `divergedAt` — 0-based индекс action первого расхождения (reject или расхождение
 * с эталоном); отсутствует при успехе без reference и при отказе версии (действия
 * не проигрывались). `error` — непустая русская причина при отказе.
 */
export type ReplayResult = {
  readonly final: RunState;
  readonly ok: boolean;
  readonly divergedAt?: number;
  readonly error?: string;
};

/**
 * Эталон для инкрементального сравнения при replay (golden-харнес story-005).
 * `states[i]` — эталонное состояние ПОСЛЕ проигрывания actions[0..i] включительно
 * (0-based; длина = число actions эталонного прогона). Эталон материализует
 * тестовый харнес; production replay вызывается без reference. Сравнение
 * инкрементальное (хеш-цепочка журнала O(1) + ветви RunState), без полной
 * сериализации состояния на шаге. replay НЕ материализует массив своих снимков.
 */
export type ReplayReference = {
  readonly states: readonly RunState[];
};

/**
 * Структурное равенство JSON-значений (схема RunState сериализуема, state.ts):
 * примитивы — строгое равенство, массивы — поэлементно, объекты — по набору ключей
 * и значениям; ранний выход на первом расхождении. Эквивалентно сравнению
 * сериализованных значений без JSON-прохода (guardrail control-manifest: полная
 * сериализация состояния на каждом шаге запрещена). Неизменённые ветви разделяются
 * по ссылке между снимками → сравнение O(1) для них.
 */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  const aArray = Array.isArray(a);
  if (aArray !== Array.isArray(b)) return false;
  if (aArray) {
    const aa = a as readonly unknown[];
    const bb = b as readonly unknown[];
    if (aa.length !== bb.length) return false;
    for (let i = 0; i < aa.length; i++) {
      if (!jsonEqual(aa[i], bb[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  if (keys.length !== Object.keys(bo).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(bo, key)) return false;
    if (!jsonEqual(ao[key], bo[key])) return false;
  }
  return true;
}

/**
 * Инкрементальное сравнение состояний на шаге (ADR-0010): корневой hash+length
 * журнала O(1) (journalsEqual) + структурное равенство ветвей RunState
 * (RNG/HP/стол/банк и прочие поля). Журнал исключён из ветвевого обхода (сверен
 * O(1)-гейтом). Полная JSON-сериализация состояния не выполняется.
 */
function statesEqualIncremental(a: RunState, b: RunState): boolean {
  if (a === b) return true;
  if (!journalsEqual(a.journal, b.journal)) return false;
  const ar = a as unknown as Record<string, unknown>;
  const br = b as unknown as Record<string, unknown>;
  const keys = Object.keys(ar);
  if (keys.length !== Object.keys(br).length) return false;
  for (const key of keys) {
    if (key === 'journal') continue; // сверен O(1) journalsEqual выше
    if (!Object.prototype.hasOwnProperty.call(br, key)) return false;
    if (!jsonEqual(ar[key], br[key])) return false;
  }
  return true;
}

/**
 * Русская причина расхождения с эталоном. При расхождении журнала firstDivergence
 * (journal.ts, engine-core 004) локализует первое расходящееся событие (0-based);
 * иначе расхождение в ветвях RunState (RNG/HP/стол/банк).
 */
function referenceDivergenceError(current: RunState, ref: RunState): string {
  const eventIndex = firstDivergence(current.journal, ref.journal);
  if (eventIndex !== null) {
    return `Расхождение с эталоном: журнал расходится на событии ${eventIndex}`;
  }
  return 'Расхождение с эталоном: ветвь состояния (RNG/HP/стол/банк) не совпадает с эталонным прогоном';
}

/**
 * Проигрывает запись забега детерминированно (ADR-0010): последовательный reduce
 * от createInitialState(record.version). Чистая функция: одинаковый record даёт
 * одинаковый результат; входная запись не мутируется; RNG только внутри reduce.
 *
 * Контракт:
 * - Проверка версии ДО проигрывания: createInitialState(record.version) отказывает
 *   на неизвестной/несовместимой версии → {ok:false, error: русская причина},
 *   0 вызовов reduce; молчаливое проигрывание как текущая версия запрещено.
 *   final при отказе версии — blank-state ТЕКУЩЕЙ версии (заполнитель обязательного
 *   поля ReplayResult.final; запись не проигрывается, ok:false).
 * - Ровно 1 вызов createInitialState(record.version) и ровно N вызовов reduce по
 *   порядку. Удерживаются только prev/current (≤2 состояний); массив всех RunState
 *   НЕ материализуется (O(N²) памяти запрещён).
 * - reject на шаге k (повреждённая/расходящаяся запись) → {ok:false, divergedAt:k,
 *   error: русская причина}, проигрывание останавливается (не молчаливое
 *   продолжение); reject не попадает в журнал, RNG на шаге k не продвинут
 *   (контракт reduce: reject возвращает тот же объект state).
 * - reference (эталонный прогон, golden-харнес story-005): инкрементальное
 *   сравнение после каждого шага; первое расхождение → {ok:false, divergedAt:
 *   0-based индекс, error}. Идентичный эталон → ok:true без divergedAt. Без
 *   reference divergedAt при успехе отсутствует.
 */
export function replay(record: RunRecord, reference?: ReplayReference): ReplayResult {
  // Проверка версии ДО любого reduce (ADR-0010: несовместимая версия не играется молча).
  const initial = createInitialState(record.version);
  if (!initial.ok) {
    return { final: blankCurrentVersion(), ok: false, error: initial.reason };
  }
  // Удерживаются только prev/current (≤2 состояний, ADR-0010): prev — снимок до
  // действия (для сравнения изменённых ветвей), current — после. Массив всех
  // RunState НЕ материализуется (O(N²) памяти запрещён).
  let prev: RunState = initial.state;
  let current: RunState = initial.state;
  const actions = record.actions;
  for (let i = 0; i < actions.length; i++) {
    prev = current;
    const transition = reduce(prev, actions[i]);
    if (transition.rejected !== null) {
      // reject: состояние не изменилось (referentially equal), RNG/журнал не тронуты.
      return { final: prev, ok: false, divergedAt: i, error: transition.rejected };
    }
    current = transition.state;
    if (reference !== undefined) {
      const refState = reference.states[i];
      if (refState === undefined || !statesEqualIncremental(current, refState)) {
        return {
          final: current,
          ok: false,
          divergedAt: i,
          error:
            refState === undefined
              ? 'Расхождение с эталоном: эталон не содержит состояния для этого шага'
              : referenceDivergenceError(current, refState),
        };
      }
    }
  }
  return { final: current, ok: true };
}

/**
 * Blank-state текущей версии — заполнитель обязательного поля ReplayResult.final
 * при отказе версии (запись не проигрывается). createInitialState(RUN_STATE_VERSION)
 * всегда успешен (текущая версия поддержана); reduce не вызывается.
 */
function blankCurrentVersion(): RunState {
  const blank = createInitialState(RUN_STATE_VERSION);
  if (!blank.ok) {
    throw new Error(blank.reason); // недостижимо: текущая версия всегда поддержана
  }
  return blank.state;
}

/**
 * Безопасное отображение типа действия в русской причине отказа. String()
 * произвольного значения может бросить TypeError (объект с toString:null),
 * поэтому не-строки рендерятся через typeof + JSON.stringify с защитой;
 * строка (в т.ч. неизвестный тип union) сохраняется дословно.
 */
function describeActionType(type: unknown): string {
  if (typeof type === 'string') return type;
  try {
    const json = JSON.stringify(type);
    return json === undefined ? typeof type : `${typeof type} ${json}`;
  } catch {
    return typeof type;
  }
}

/**
 * Структурная валидация записи забега, импортированной из JSON (story-005
 * эпика foundation-replay, ADR-0010; канал отказа — throw Error с непустой
 * русской причиной, как у serializeRun story-001). Проверяет ФОРМАТ RunRecord:
 * - value — объект (не null/массив);
 * - version — целое число (совместимость версии проверяет replay ДО reduce);
 * - seed — целое число (материализованный сид, E24);
 * - actions — непустой массив; каждый элемент — объект с типом из замкнутого
 *   union Action (ACTION_TYPES): произвольная команда не попадает в reduce;
 * - actions[0] — INIT_RUN с материализованным целым сидом и структурно валидным
 *   payload: players — конечное число, classes/initiative — массивы строк (проверка
 *   ФОРМАТА; диапазон players, известные ClassId и перестановка инициативы — reduce);
 * - record.seed === actions[0].seed строго (сверка E24 «как залогировано»).
 * Игровая валидация payload действий — ответственность reduce (validateInitRun/
 * gate покрытия): импорт не дублирует игровые предикаты. Возвращает RunRecord
 * с копией массива actions (порядок сохраняется; вход не мутируется).
 */
export function validateRecord(value: unknown): RunRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Запись забега должна быть объектом RunRecord {version, seed, actions}');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.version !== 'number' || !Number.isInteger(record.version)) {
    throw new Error('Недопустимая версия записи: ожидается целое число');
  }
  if (typeof record.seed !== 'number' || !Number.isInteger(record.seed)) {
    throw new Error('Недопустимый сид записи: ожидается целое число (материализованный сид)');
  }
  if (!Array.isArray(record.actions) || record.actions.length === 0) {
    throw new Error('Запись должна начинаться с INIT_RUN с материализованным сидом: журнал действий пуст');
  }
  const actions = record.actions as readonly unknown[];
  for (const action of actions) {
    if (action === null || typeof action !== 'object') {
      throw new Error('Недопустимое действие в записи: ожидается объект Action');
    }
    const type = (action as Record<string, unknown>).type;
    if (typeof type !== 'string' || !(ACTION_TYPES as readonly string[]).includes(type)) {
      throw new Error(`Недопустимое действие в записи: неизвестный тип ${describeActionType(type)} (замкнутый union Action)`);
    }
  }
  const first = actions[0] as Record<string, unknown>;
  if (first.type !== 'INIT_RUN') {
    throw new Error('Запись должна начинаться с INIT_RUN с материализованным сидом');
  }
  const firstSeed = first.seed;
  if (typeof firstSeed !== 'number' || !Number.isInteger(firstSeed)) {
    throw new Error('INIT_RUN в записи должен содержать материализованный сид — целое число');
  }
  // Структурная проверка payload INIT_RUN (формат, не игровые предикаты):
  // без неё запись без classes/initiative или с не-строковыми элементами
  // проходит импорт и падает голым TypeError в reduce (String(cls)/String(id)
  // на объекте с toString:null) вместо отказа с русской причиной.
  if (typeof first.players !== 'number' || !Number.isFinite(first.players)) {
    throw new Error('INIT_RUN в записи должен содержать число игроков players — конечное число');
  }
  const classes = first.classes;
  if (!Array.isArray(classes)) {
    throw new Error('INIT_RUN в записи должен содержать массив классов classes');
  }
  if (!classes.every((el) => typeof el === 'string')) {
    throw new Error('INIT_RUN в записи: каждый класс classes должен быть строкой (ClassId)');
  }
  const initiative = first.initiative;
  if (!Array.isArray(initiative)) {
    throw new Error('INIT_RUN в записи должен содержать массив инициативы initiative');
  }
  if (!initiative.every((el) => typeof el === 'string')) {
    throw new Error('INIT_RUN в записи: каждый ID инициативы initiative должен быть строкой (CharacterId)');
  }
  if (record.seed !== firstSeed) {
    throw new Error('Сид записи не совпадает с сидом INIT_RUN в журнале (сверка E24)');
  }
  return {
    version: record.version,
    seed: record.seed,
    actions: [...(actions as Action[])],
  };
}

/**
 * Импорт записи забега из JSON-строки (story-005, ADR-0010: экспорт/импорт
 * без потери порядка). Битый JSON → throw Error с русской причиной; структура
 * RunRecord валидируется validateRecord (сверка сида E24, замкнутый union).
 * Совместимость версии проверяет replay(record) ДО проигрывания (story-003).
 * Чистая функция: одинаковая строка даёт идентичную запись.
 */
export function importRun(json: string): RunRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Битый JSON записи забега: строка импорта не разбирается');
  }
  return validateRecord(parsed);
}