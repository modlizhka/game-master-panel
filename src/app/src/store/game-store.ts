// app/store — Zustand-адаптер reducer'а (ADR-0004/0002/0010; story-001
// эпика presentation-app-store). Адаптер между React и чистым reducer'ом,
// НЕ второй владелец игрового состояния: единственный канал изменений —
// dispatch(action) → engine reduce(state, action) → атомарный set одним
// обновлением (принятое: run+actionLog+rejected вместе; отклонённое: только
// rejected). Прямой записи игрового состояния у store/UI нет: наружу —
// чтение состояния + dispatch (+ app-local сеттер режима костей).
//
// Владение Action-логом (ADR-0010): store аппендит Action только при
// rejected === null; RunState.journal (русские строки) не источник и не
// восстанавливает лог; serializeRun получает лог из store (persistence-адаптер
// REP-006). Принятый NEW_RUN сбрасывает лог: последующий INIT_RUN становится
// actions[0], иначе сверка state.seed === actions[0].seed в serializeRun
// отклонит запись.
//
// Инициализация (architecture.md Initialization order): createInitialState
// (RUN_STATE_VERSION из engine, не хардкод) → blank-state; случайный сид
// материализует app (crypto.getRandomValues → uint32) ДО логирования INIT_RUN;
// заданный сид проходит как есть. Конфигурация партии и generateRun — ВНУТРИ
// обработчика INIT_RUN (engine), отдельного шага генерации вне reduce нет.
//
// Режим костей — app-local срез (ADR-0002/0006): не поле RunState, не Action,
// не логируется; переключение не продвигает RNG. Источник граней фиксируется
// типом действия (ROLL/ENTER_FACES), выбор RNG-потока — по типу события.
//
// Storage/DOM/сети здесь нет (ADR-0004: персистентность — адаптер вне store);
// скрытой случайности/часов для игровых результатов нет (ADR-0002/0006).

import { create } from 'zustand';
import type { StateCreator } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import { reduce } from '@gm/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '@gm/engine/src/core/state';
import type { RunState } from '@gm/engine/src/core/state';
import type { Action } from '@gm/engine/src/core/action';

/**
 * Режим костей — app-local состояние (ADR-0002/0006): физический ввод граней
 * (ENTER_FACES) или виртуальные броски (ROLL). Не входит в RunState и не
 * логируется как игровое действие; переключение не продвигает RNG.
 */
export type DiceMode = 'physical' | 'virtual';

/**
 * Последнее отклонение (TR-ux-005): тип действия + непустая русская причина
 * из reducer (`Transition.rejected` — строка, не объект). Успешное действие
 * очищает хранимое отклонение до null.
 */
export interface RejectedAction {
  readonly action: Action;
  readonly reason: string;
}

/**
 * Контракт store-адаптера. Игровое состояние (`run`, `actionLog`, `rejected`)
 * читается; единственный канал его изменения — `dispatch`. `diceMode`/
 * `setDiceMode` и `lastNotice` — app-local срезы, игрового состояния не касаются.
 */
export interface GameStore {
  /** Снимок забега после последнего принятого действия (blank-state до INIT_RUN). */
  readonly run: RunState;
  /** Упорядоченный лог ПРИНЯТЫХ Action (владелец — store, ADR-0010); [0] — INIT_RUN. */
  readonly actionLog: Action[];
  /** Последнее отклонение (тип+русская причина); null после успешного действия. */
  readonly rejected: RejectedAction | null;
  /**
   * App-only UI-канал игрока для событий вне персистентного журнала
   * (segment-контракт 2026-12-14): уведомление о сбросе забега при принятом
   * NEW_RUN. NEVER часть RunState/RunRecord/serializeRun — в запись не попадает.
   * Прочее успешное действие очищает до null (тем же атомарным set);
   * отклонённое действие не меняет.
   */
  readonly lastNotice: string | null;
  /** Единственный канал изменений: reduce → атомарный set (один update на dispatch). */
  readonly dispatch: (action: Action) => void;
  /** App-local режим костей (не поле RunState, не Action). */
  readonly diceMode: DiceMode;
  /** Переключение режима костей: один set, run/actionLog/rejected не трогает. */
  readonly setDiceMode: (mode: DiceMode) => void;
}

/**
 * Фабрика состояния store (общая для React-hook и vanilla-контракта).
 * `initialRun` — состояние НА МОМЕНТ КОНСТРУИРОВАНИЯ (тестовые фикстуры/
 * dev-хук REP-007), не runtime-канал записи; без него — blank-state из
 * createInitialState(RUN_STATE_VERSION) (architecture.md Phase 3, шаг 2).
 * `initialActionLog` — лог принятых действий НА МОМЕНТ КОНСТРУИРОВАНИЯ
 * (гидрация persistence REP-006: loadRun → createGameStore(run, record.actions),
 * ADR-0010 — лог восстанавливается из принятых actions записи, не из журнала);
 * тоже не runtime-канал записи; без него — пустой лог. Используется как есть
 * (store аппендит иммутабельно, входной массив не мутируется).
 */
function gameStoreCreator(
  initialRun?: RunState,
  initialActionLog?: Action[],
): StateCreator<GameStore, [], []> {
  return (set, get) => {
    let run: RunState;
    if (initialRun !== undefined) {
      run = initialRun;
    } else {
      const init = createInitialState(RUN_STATE_VERSION);
      if (!init.ok) {
        // Недостижимо для текущей версии; контракт InitialStateResult обработан:
        // отказ — непустая русская причина, молчаливого создания нет.
        throw new Error(init.reason);
      }
      run = init.state;
    }
    return {
      run,
      actionLog: initialActionLog ?? [],
      rejected: null,
      lastNotice: null,
      // Панель ГМа за физическим столом (ADR-0004): физический ввод — основной
      // сценарий, виртуальные кубики — при необходимости.
      diceMode: 'physical',
      dispatch: (action) => {
        // INIT_RUN с random-сидом: app материализует uint32 [0, 2^32) ДО
        // логирования (ADR-0006/0010); залогированный INIT_RUN всегда с
        // seed: number. Заданный сид (целое от мастера) проходит без crypto;
        // диапазон [0, 2^32) для заданного сида — ответственность init-экрана
        // (E24), store передаёт его как есть.
        let resolved = action;
        if (action.type === 'INIT_RUN' && action.seed === undefined) {
          // Крипто-байты → uint32 через DataView (big-endian); размер буфера —
          // Uint32Array.BYTES_PER_ELEMENT, смещение чтения — bytes.byteOffset
          // (начало свекого буфера). Числовых литералов нет: hardcode guard
          // (ADR-0008) сканирует продуктовые исходники app, 0/1 — игровые
          // значения реестра.
          const bytes = crypto.getRandomValues(new Uint8Array(Uint32Array.BYTES_PER_ELEMENT));
          resolved = { ...action, seed: new DataView(bytes.buffer).getUint32(bytes.byteOffset) };
        }
        const result = reduce(get().run, resolved);
        if (result.rejected !== null) {
          // rejected — строка причины (Transition, ADR-0002): run/RNG/журнал
          // не меняются, в лог отклонённое не попадает.
          set({ rejected: { action: resolved, reason: result.rejected } });
          return;
        }
        // Один атомарный set: принятое run+actionLog+rejected:null вместе.
        // NEW_RUN — новый забег: лог сброшен, следующий INIT_RUN — actions[0]
        // (сброс — ответственность store; engine лог не трогает, ADR-0010).
        // lastNotice — app/UI-канал уведомления о сбросе (segment-контракт
        // 2026-12-14): событие вне персистентного журнала, в RunRecord не
        // попадает; прочий успех очищает тем же set, reject не меняет.
        set({
          run: result.state,
          actionLog: resolved.type === 'NEW_RUN' ? [] : [...get().actionLog, resolved],
          rejected: null,
          lastNotice:
            resolved.type === 'NEW_RUN'
              ? 'Предыдущий забег сброшен — журнал нового забега начнётся с INIT_RUN'
              : null,
        });
      },
      setDiceMode: (mode) => set({ diceMode: mode }),
    };
  };
}

/**
 * Vanilla-store того же контракта — для тестов и dev-хука (REP-007).
 * `initialRun`/`initialActionLog` — фикстура на момент конструирования
 * (см. gameStoreCreator); initialActionLog — init-канал гидрации REP-006
 * (loadRun возвращает {run, actionLog} для этого вызова), не runtime-запись.
 */
export function createGameStore(
  initialRun?: RunState,
  initialActionLog?: Action[],
): StoreApi<GameStore> {
  return createStore<GameStore>()(gameStoreCreator(initialRun, initialActionLog));
}

/**
 * React-store панели (ADR-0004): единственный экземпляр адаптера.
 * Селекторы — узкие (например `s => s.run.battle?.enemy.hp`); объектные —
 * через `useShallow` из `zustand/react/shallow`. Производные игровые значения
 * (rollPolicy/legalActions/suggestions) компоненты вычисляют функциями движка
 * из прочитанного run, store их не хранит (ADR-0001).
 */
export const useGameStore = create<GameStore>()(gameStoreCreator());

/** Узкий селектор снимка забега. */
export const selectRun = (s: GameStore): RunState => s.run;
/** Узкий селектор Action-лога (принятые действия, порядок dispatch). */
export const selectActionLog = (s: GameStore): Action[] => s.actionLog;
/** Узкий селектор последнего отклонения (тип+причина; null после успеха). */
export const selectRejected = (s: GameStore): RejectedAction | null => s.rejected;
/** Узкий селектор app-local режима костей. */
export const selectDiceMode = (s: GameStore): DiceMode => s.diceMode;
/** Узкий селектор канала изменений (стабильная ссылка). */
export const selectDispatch = (s: GameStore): GameStore['dispatch'] => s.dispatch;
