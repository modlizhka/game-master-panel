// Шкалы прокачки комбинаций §7: хранение уровней, адресация реестра, applyUpgrade
// (TR-combo-001/002/005; story-001 эпика combo-upgrades).
//
// Источник — design/RULES.md §7 («Каждая комбинация имеет собственную шкалу
// уровней 0–5»; таблица 1→×2, 2→×3, 3→×4, 4→×5, 5→×10; отдельные шкалы Сет/
// Каре/Роял/Малый стрит/Большой стрит/Единицы/Пятёрки) и §4 («множитель прокачки
// комбинации применяется только к очкам этой комбинации» — поэкземплярное
// применение к урону закрыто damage-order-003 в damage/compute-damage.ts; здесь
// хранение и единая точка повышения). ADR-0008 вариант A: таблица §7 —
// registry.tables.upgrade_multipliers, производные шкалы уровней —
// registry.upgrades (нулевая позиция = базовый множитель); дрейф копии ловит
// CI-сверка tests/unit/engine/registry_tables_sync.test.ts. ADR-0002: переход
// чистый, отклонение — прежний state referentially equal + непустая русская
// причина. ADR-0010: уровни — поле RunState, сериализуемы, NEW_RUN обнуляет.
//
// Инварианты:
// - applyUpgrade — ЕДИНСТВЕННАЯ точка, изменяющая RunState.upgrades. Нового типа
//   в замкнутый union Action нет (Implementation Notes story-001/ADR-0002):
//   выдача уровня — обработчик NODE_ACTION event='rest' (rewards-005) вызывает
//   этот примитив внутри reduce-канала. Прямых сеттеров поля модуль не даёт.
// - Уровни общие для партии: поле живёт в RunState, а не в CharacterState,
//   поэтому повторный класс (два Рыцаря/два Мага) не создаёт отдельных шкал
//   (TR-combo-002, control-manifest Feature Layer Rules).
// - Уровень 0 и отсутствие записи = базовое состояние ×1, НЕ случайный и НЕ
//   максимальный уровень (TR-combo-005, GDD «Edge Cases»).
// - Границы и значения ТОЛЬКО из реестра: перечень шкал — ключи
//   registry.upgrades, предельный уровень — максимальный ключ
//   tables.upgrade_multipliers, множители — её значения и нулевая позиция
//   производной шкалы. Локальной таблицы §7/числовых коэффициентов модуль не
//   заводит (ADR-0008, hardcode guard); level 0 в tables.upgrade_multipliers
//   отсутствует намеренно — базовый множитель берётся из registry.upgrades[combo][0].
// - Уровень вне домена §7 (нелегальное/повреждённое состояние) даёт базовый ×1:
//   модуль не выдумывает множитель и не отдаёт NaN.
// - Иммутабельность и чистота: вход не мутируется, новые объекты создаются
//   только на ветке upgrades; журнал/RNG/фаза/прочие ветки разделяются
//   ссылочно. Журнал событий посещения пишет оркестратор rest (rewards-005) —
//   примитив journal не пополняет (прецедент refillHand в turn/turn-start.ts).
//   Отклонение не трогает ни журнал, ни потоки RNG. O(1) на вызов (guardrail
//   control-manifest: reduce ≤ 5 мс, upgradeLevel/multiplier O(1)).
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только
// соседний data/registry; core/state — type-импорт (стирается). DOM/Storage/сети/
// Math.random/времени нет. Internal (ADR-0002): из публичного index пакета не
// реэкспортируется — вызывают rest-обработчик (Feature rewards-events), соседние
// stories комбо-эпика и тесты.

import type { RunState } from '../core/state';
import type { ComboType } from '../data/registry';
import { registry } from '../data/registry';

/**
 * Результат перехода шкалы — структурно совместим с `Transition` reducer'а
 * (ADR-0002: `{ state, rejected }`), поэтому обработчик NODE_ACTION event='rest'
 * возвращает его напрямую без обёртки.
 */
export type UpgradeTransition = {
  readonly state: RunState;
  readonly rejected: string | null;
};

/**
 * Базовый уровень шкалы §7 — отсутствие прокачки. Структурный нуль (нижняя
 * граница домена уровней 0–5), не игровая величина реестра.
 */
const BASE_LEVEL = 0;

/**
 * Семь независимых шкал §7 — ключи перечня реестра (единственный источник
 * состава шкал; отдельного списка типов в модуле нет).
 */
export const UPGRADE_SCALES: readonly ComboType[] = Object.keys(registry.upgrades) as ComboType[];

/** Первая шкала перечня реестра — носитель общего для §7 базового множителя. */
const [FIRST_SCALE] = UPGRADE_SCALES;

/**
 * Множитель базового (нулевого) уровня — нулевая позиция производной шкалы
 * реестра (gen-registry берёт её из notes записи upgrade_multipliers,
 * «уровень 0 = базовое состояние (×1)»), не литерал (TR-combo-005, ADR-0008).
 */
const BASE_MULTIPLIER: number = registry.upgrades[FIRST_SCALE][BASE_LEVEL];

/**
 * Таблица §7 реестра: уровень 1..предел → множитель. Нулевого уровня в таблице
 * нет намеренно — базовый ×1 адресуется производной шкалой registry.upgrades.
 */
const MULTIPLIER_TABLE: Readonly<Record<number, number>> = registry.tables.upgrade_multipliers;

/**
 * Предельный канонический уровень шкалы — максимальный ключ таблицы §7 реестра
 * (не литерал): превышение отклоняется по этому значению (TR-combo-004).
 */
export const MAX_UPGRADE_LEVEL: number = Math.max(...Object.keys(MULTIPLIER_TABLE).map(Number));

/**
 * Известна ли реестру шкала прокачки (защита от неизвестного типа комбинации в
 * payload ГМа: rest-выбор приходит из UI и обязан валидироваться рантаймом).
 */
export function isUpgradeScale(combo: ComboType | string): combo is ComboType {
  return Object.prototype.hasOwnProperty.call(registry.upgrades, combo);
}

/**
 * Текущий уровень шкалы в состоянии забега (0..MAX_UPGRADE_LEVEL). Отсутствие
 * записи трактуется как базовый уровень 0 — не как случайный и не как
 * максимальный (TR-combo-005, GDD «отсутствие прокачки = базовое состояние»).
 * O(1); вход не мутируется.
 */
export function upgradeLevel(state: RunState, combo: ComboType): number {
  const stored: number | undefined = state.upgrades?.[combo];
  return stored === undefined ? BASE_LEVEL : stored;
}

/**
 * Множитель уровня шкалы §7 из реестра: уровни 1..предел — значения
 * tables.upgrade_multipliers; уровень 0, отсутствие записи и уровень вне домена
 * §7 — базовый множитель производной шкалы (×1). Второй копии таблицы нет.
 * O(1); чистая функция от аргументов (ADR-0002).
 */
export function multiplierAtLevel(combo: ComboType, level: number): number {
  const fromTable: number | undefined = MULTIPLIER_TABLE[level];
  if (fromTable !== undefined) return fromTable;
  const scale: readonly number[] | undefined = registry.upgrades[combo];
  return scale === undefined ? BASE_MULTIPLIER : scale[BASE_LEVEL];
}

/**
 * Множитель прокачки шкалы на текущем уровне состояния забега (§7; §4 —
 * применяется поэкземплярно к очкам СВОЕЙ комбинации в computeDamage). Уровень 0
 * / отсутствие записи = ×1 (TR-combo-005). O(1); вход не мутируется, RNG не
 * читается.
 */
export function multiplier(state: RunState, combo: ComboType): number {
  return multiplierAtLevel(combo, upgradeLevel(state, combo));
}

/**
 * applyUpgrade — единый канал повышения шкалы §7 (story-001; вызывается
 * обработчиком NODE_ACTION event='rest', rewards-005 — нового Action-типа нет).
 *
 * - Повышает ровно одну указанную шкалу на один уровень; остальные шесть шкал
 *   неизменны, значения становятся явными (отсутствие записи → 0 → 1).
 * - Неизвестный тип комбинации и шкала на пределе (level ≥ MAX_UPGRADE_LEVEL)
 *   ОТКЛОНЯЮТСЯ: возвращается тот же объект state (referentially equal) и
 *   непустая русская причина; журнал, оба потока RNG и прочее состояние не
 *   меняются (ADR-0002).
 * - Иммутабельность: создаются только новый RunState и новый объект upgrades;
 *   остальные ветки (table/bank/party/battle/journal/rng/…) разделяются
 *   ссылочно. Уровни общие для партии — per-персонажных копий модуль не заводил
 *   и не создаёт (TR-combo-002).
 * - Детерминированность: одинаковые (state, combo) → идентичный результат без
 *   чтения времени/RNG/DOM.
 */
export function applyUpgrade(state: RunState, combo: ComboType): UpgradeTransition {
  if (!isUpgradeScale(combo)) {
    return { state, rejected: `Неизвестный тип комбинации для прокачки: ${String(combo)}` };
  }
  const level = upgradeLevel(state, combo);
  if (level >= MAX_UPGRADE_LEVEL) {
    return {
      state,
      rejected: `Шкала прокачки «${combo}» уже на максимальном уровне ${MAX_UPGRADE_LEVEL} (RULES §7)`,
    };
  }
  const upgrades: RunState['upgrades'] = { ...state.upgrades, [combo]: level + 1 };
  return { state: { ...state, upgrades }, rejected: null };
}
