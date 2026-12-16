// Замкнутый discriminated union Action — публичный вход reducer (ADR-0002,
// ревизии 2026-11-16/2026-11-20; story-006 эпика foundation-engine-core).
// Источник состава — architecture.md Phase 4 («Замкнутый union Action»):
// РОВНО 19 типов; новое взаимодействие добавляется в union явно, обработчик
// исчерпывающе разбирает варианты (exhaustive switch в reducer.ts).
//
// Инварианты:
// - Состав фиксирован Phase 4; действие точки выбора — три (RECORD/REROLL/LOCK,
//   RULES.md §3.4); четвёртого действия пропуска нет (R1).
// - Режим костей — app-local (ADR-0002): поля режима в RunState нет, источник
//   граней фиксируется типом действия (ROLL — виртуальный бросок, ENTER_FACES —
//   физический ввод) в журнале Action. SET_AUTO_ROLLS — отдельное действие
//   настройки «Автоматические броски» (E3), не режим костей.
// - seed в INIT_RUN материализуется app ДО логирования (ADR-0010); обработчик
//   INIT_RUN и generateRun — эпик foundation-replay.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): только type-импорты
// соседних модулей engine; значений времени/случайности/DOM нет.

import type { Breakdown, CharacterId, ClassId, DieId, EnchantId, Face } from './state';
import type { ItemId } from '../data/registry';

/**
 * Идентификатор кубика врага (E3, ADR-0002): ключ атомарного полного состава
 * `ENTER_ENEMY_FACES.faces`. Кубики врага не занимают слоты стола партии;
 * конкретная адресация экземпляров — Core/Feature (run-floors-enemies).
 */
export type EnemyDieId = string;

/**
 * Ссылка на кубик врага для Удочки (RULES.md §10, E3): индекс грани в
 * `battle.enemyDiceHistory` — наборе граней д6 последнего завершённого хода
 * врага (глубина истории — 1 ход, очищается при начале боя). Альтернативный
 * источник того же заряда — затопленный кубик Болота ('swamp', §8.4).
 */
export type EnemyDieRef = { readonly index: number };

/**
 * Виды ивентов узла маршрута для NODE_ACTION (architecture.md Phase 4:
 * shop/vagrant/market/rest/oracle/altar; RULES.md §9). Содержательные payload
 * каждого ивента наполняет Core-эпик rewards-events.
 */
export type NodeEventKind = 'shop' | 'vagrant' | 'market' | 'rest' | 'oracle' | 'altar';

/**
 * Payload действия узла (NODE_ACTION): вид ивента и необязательные
 * JSON-сериализуемые параметры выбора (string/number/boolean — как параметры
 * событий журнала, ADR-0010). Конкретные поля выборов (товар магазина, ставка
 * Бродяги, шкала Костра и т.п.) уточняет Core-эпик rewards-events; здесь —
 * инфраструктурный контракт диспетчеризации.
 */
export type NodePayload = {
  readonly event: NodeEventKind;
  readonly params?: Readonly<Record<string, string | number | boolean>>;
};

/**
 * Замкнутый union действий ГМа/игрока — дословно по architecture.md Phase 4
 * (19 типов, ревизия 2026-11-20: +EVALUATE_ROLL, +ENTER_ENEMY_FACES).
 * Единственный канал изменения состояния: `reduce(state, action)` (ADR-0002).
 */
export type Action =
  | { readonly type: 'INIT_RUN'; readonly players: number; readonly classes: readonly ClassId[]; readonly seed?: number; readonly initiative: readonly CharacterId[] } // seed материализуется app до логирования (ADR-0010)
  | { readonly type: 'ROLL' }                                  // виртуальный бросок (поток игрока)
  | { readonly type: 'ENTER_FACES'; readonly faces: Readonly<Record<DieId, Face>> } // физический ввод, атомарно, полный состав
  | { readonly type: 'EVALUATE_ROLL' }                         // триггер оценки: закрывает окно «принят, не оценён», выполняет §3.2 (ADR-0002/0007)
  | { readonly type: 'ENTER_ENEMY_FACES'; readonly faces: Readonly<Record<EnemyDieId, Face>> } // ручной ввод граней врага при auto-rolls off (E3, ADR-0002)
  | { readonly type: 'RECORD' }
  | { readonly type: 'REROLL' }
  | { readonly type: 'LOCK' }
  | { readonly type: 'GM_OVERRIDE'; readonly breakdown: Breakdown } // окно до оценки; предикат легальности
  | { readonly type: 'ENCHANT'; readonly die: DieId; readonly enchant: EnchantId | null } // окно Мага; null = пропуск
  | { readonly type: 'FISHING_ROD'; readonly target: DieId; readonly source: EnemyDieRef | 'swamp' }
  | { readonly type: 'CHEAT_FACE'; readonly die: DieId; readonly face: Face } // Мошенник, после броска
  | { readonly type: 'GUM_FACE'; readonly die: DieId; readonly face: Face }   // Жвачка, до броска
  | { readonly type: 'USE_CONSUMABLE'; readonly item: ItemId; readonly target?: CharacterId }
  | { readonly type: 'CLOCK_REROLL' }                          // Часы: вместо сгорания при 0 зачётных
  | { readonly type: 'BLOOD_MAGIC_TARGET'; readonly target: CharacterId } // Магия крови, конец хода
  | { readonly type: 'NODE_ACTION'; readonly payload: NodePayload } // ивенты: shop/vagrant/market/rest/oracle/altar
  | { readonly type: 'SET_AUTO_ROLLS'; readonly enabled: boolean }  // поле «Автоматические броски» (E3)
  | { readonly type: 'NEW_RUN' };                              // экран поражения → новый забег

/** Тип действия — строковый литерал UPPER_SNAKE_CASE (дискриминант union). */
export type ActionType = Action['type'];

/**
 * Runtime-список типов замкнутого union (порядок — Phase 4). Полнота и
 * корректность проверяются компилятором: `satisfies` ловит удалённый/
 * переименованный тип, guard ниже — добавленный в union без списка тип.
 */
export const ACTION_TYPES = [
  'INIT_RUN',
  'ROLL',
  'ENTER_FACES',
  'EVALUATE_ROLL',
  'ENTER_ENEMY_FACES',
  'RECORD',
  'REROLL',
  'LOCK',
  'GM_OVERRIDE',
  'ENCHANT',
  'FISHING_ROD',
  'CHEAT_FACE',
  'GUM_FACE',
  'USE_CONSUMABLE',
  'CLOCK_REROLL',
  'BLOOD_MAGIC_TARGET',
  'NODE_ACTION',
  'SET_AUTO_ROLLS',
  'NEW_RUN',
] as const satisfies readonly ActionType[];

/**
 * Compile-time guard полноты ACTION_TYPES: если union расширяется без
 * добавления типа в список, условие даёт never и присваивание ниже — ошибка
 * компиляции (тот же принцип, что never-проверка exhaustive switch в reducer).
 * Проверка недистрибутивна ([...] по обе стороны): union целиком обязан
 * покрываться списком, иначе ни один добавленный тип не скроется за другими.
 */
type AllActionTypesListed = [ActionType] extends [(typeof ACTION_TYPES)[number]] ? true : never;
const ACTION_TYPES_COMPLETE: AllActionTypesListed = true;
void ACTION_TYPES_COMPLETE;
