// Предел прокачки E21 (TR-combo-004; story-004 эпика combo-upgrades): предикаты
// некликабельной ветки §7/§6 и источник русской причины отказа.
//
// Источник — design/RULES.md §9.3 «[УТОЧНЕНО] Предел шкал (E21)»: «Максимизированная
// ветка прокачки некликабельна. Если улучшать нечего (все шкалы и классы на пределе),
// игроки могут выбрать лишь восполнение здоровья; посещение не расходуется впустую»;
// §7 (шкалы уровней 0–5), §6.1 (Рыцарь, уровни 0–5 условия мгновенного урона), §6.2
// (Маг, уровни 1–5 множителя); design/gdd/combo-upgrades.md (предел не превышает
// канонический, переполнения/конвертации в золото/автовыбора другой комбинации нет).
// Control-manifest Feature Layer Rules: «Never превысить предел шкалы / кликать
// максимизированную ветку — отклонение; нечего улучшать → только лечение (E21)».
// ADR-0002: недоступность действия определяет движок, а не UI; текстом причины владеет
// reject `applyUpgrade` (upgrades/scales.ts, story-001) — второй копии строки в движке
// нет, поэтому `upgradeRejection` читает её из того же перехода.
//
// Инварианты:
// - Числовые пределы — только из реестра (ADR-0008, hardcode guard). Предельный
//   уровень шкалы §7 — ПОСЛЕДНИЙ индекс производной шкалы `registry.upgrades[combo]`
//   (индексы = уровни 0..предел, т.е. длина минус один); предельный уровень класса §6
//   — максимальный ключ её таблицы `tables.knight_trigger` / `tables.mage_multiplier`.
//   В модуле нет ни одного игрового числового литерала (в т.ч. «5»).
// - Реестровый инвариант согласования: последний индекс производной шкалы = максимальный
//   ключ `tables.upgrade_multipliers` = `MAX_UPGRADE_LEVEL` scales.ts, откуда `canUpgrade`
//   и reject applyUpgrade имеют ОДИН предел на два канала; расхождение ловит якорный
//   тест story-004 и CI-сверка registry_tables_sync. То же для классов: ключи §6-таблиц
//   непрерывны от 0 (нулевой уровень каноничен: §6.1 «только первый бросок», §6.2 ×1).
// - Класс вне закрытого union ClassId невозможен: значение поля создаёт `configureParty`
//   из валидированного `validateInitRun` перечня классов (reducer), поэтому отдельного
//   рантайм-ветвления на «неизвестный класс» нет (правилу «не защищаться от состояний,
//   которые не могут возникнуть»). Неизвестная ШКАЛА возможна (payload ГМа/UI) и
//   обрабатывается: она не входит в перечень реестра, `canUpgrade` → false.
// - restOnlyHealing — конъюнкция «все шкалы §7 на пределе» И «уровень каждого
//   персонажа партии ≥ предела его класса §6». Пустая партия даёт вторую конъюнкцию
//   истинной вакуумно (∀ по пустому множеству): правила про пустую партию канон не
//   задаёт, отдельного условия модуль не выдумывает — легального Костра с пустой
//   партией не бывает (INIT_RUN заводит ≥ 1 персонажа), а blank-state со шкалами на
//   нуле отсекает первая конъюнкция.
// - canUpgrade ⇔ «движок примет повышение»: ложь для неизвестной шкалы и для шкалы на
//   пределе и выше (level ≥ предел), т.е. ровно дополнение к reject applyUpgrade —
//   связка предикат ↔ reject закреплена тестом на сетке шкала × уровень.
// - Чистота/детерминизм (ADR-0002): вход не мутируется, новые объекты на ветках state
//   не создаются, RNG/часы/DOM/сеть не читаются; одинаковый state → одинаковый
//   результат. Стоимость O(шкалы + партия) (guardrail control-manifest: reduce ≤ 5 мс,
//   O(7) предикат).
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорты только
// соседний data/registry и upgrades/scales; core/state — type-импорт (стирается).
// Internal (ADR-0002, как scales.ts): из публичного index пакета не реэкспортируется
// — вызывают rest-обработчик (Feature rewards-005), соседние stories комбо-эпика,
// Presentation (disabled-кнопка с причиной, ADR-0011 deferred) и тесты.

import type { CharacterState, ClassId, RunState } from '../core/state';
import type { ComboType } from '../data/registry';
import { registry } from '../data/registry';
import {
  UPGRADE_SCALES,
  applyUpgrade,
  isUpgradeScale,
  upgradeLevel,
} from './scales';
import type { UpgradeTransition } from './scales';

/**
 * §6-таблица прокачки класса: класс → реестровая шкала уровней (knight_trigger §6.1,
 * mage_multiplier §6.2). Запись адресует таблицы реестра и не хранит копий чисел
 * (ADR-0008); исчерпывающий Record<ClassId, …> проверяет покрытие классов компилятором.
 */
const CLASS_LEVEL_TABLES: Readonly<Record<ClassId, Readonly<Record<number, unknown>>>> = {
  knight: registry.tables.knight_trigger,
  mage: registry.tables.mage_multiplier,
};

/**
 * Максимальный адресованный уровень записи реестра: для массива — последний индекс
 * (= длина минус один), для таблицы с числовыми ключами — максимальный ключ.
 * Ключ нечислового вида не участвует; пустая запись даёт NaN (предела нет, а не 0).
 */
function highestLevel(levels: readonly unknown[] | Readonly<Record<number, unknown>>): number {
  const keys = Object.keys(levels).map(Number).filter(Number.isFinite);
  return keys.length ? Math.max(...keys) : Number.NaN;
}

/**
 * Предельный уровень шкалы §7 — последний индекс производной шкалы реестра
 * `registry.upgrades[combo]` (индексы = уровни 0..предел). Не литерал и не удвоенная
 * таблица: значение совпадает с `MAX_UPGRADE_LEVEL` scales.ts (максимальный ключ
 * `tables.upgrade_multipliers`), из которого исходит reject applyUpgrade. Неизвестная
 * реестру шкала предела не имеет → NaN.
 */
export function scaleCap(combo: ComboType): number {
  return isUpgradeScale(combo) ? highestLevel(registry.upgrades[combo]) : Number.NaN;
}

/**
 * Кликабельна ли ветка прокачки: повышение примет движок (шкала известна реестру и её
 * уровень ниже предела §7). Ложь ровно тогда, когда `applyUpgrade` отклоняет запрос
 * (AC-3/grid-тест); шкала на пределе и выше — некликабельна (E21). O(1); вход не
 * мутируется, RNG не читается.
 */
export function canUpgrade(state: RunState, combo: ComboType): boolean {
  if (!isUpgradeScale(combo)) return false;
  return upgradeLevel(state, combo) < scaleCap(combo);
}

/**
 * Недопустимые цели повышения за посещение — шкалы §7 на пределе, в порядке перечня
 * реестра (пусто, если прокачка доступна везде). Источник некликабельного состояния
 * Presentation и причин отказа (upgradeRejection). O(шкалы); чисто.
 */
export function maxedUpgradeTargets(state: RunState): readonly ComboType[] {
  const maxed: ComboType[] = [];
  for (const combo of UPGRADE_SCALES) {
    if (!canUpgrade(state, combo)) maxed.push(combo);
  }
  return maxed;
}

/**
 * Допустимые цели повышения за посещение Костра/Лагеря §9.3 — все шкалы реестра ниже
 * предела, в порядке перечня реестра; пусто ⇔ все шкалы на пределе (тогда rest
 * предлагает лишь восполнение здоровья, E21). Фильтр целей rest-обработчика
 * (rewards-005). O(шкалы); чисто.
 */
export function upgradeTargets(state: RunState): readonly ComboType[] {
  const targets: ComboType[] = [];
  for (const combo of UPGRADE_SCALES) {
    if (canUpgrade(state, combo)) targets.push(combo);
  }
  return targets;
}

/**
 * Предельный уровень прокачки класса §6 — максимальный ключ её реестровой таблицы
 * (Рыцарь — `tables.knight_trigger`, Маг — `tables.mage_multiplier`); вывод: ключи
 * непрерывны от уровня 0 (базовое состояние §6.1/§6.2), поэтому предел = длина
 * таблицы минус один. Литерала «5» в модуле нет (TR-combo-004, ADR-0008).
 */
export function classLevelCap(classId: ClassId): number {
  return highestLevel(CLASS_LEVEL_TABLES[classId]);
}

/**
 * На пределе ли прокачка класса персонажа: `CharacterState.level` ≥ предела его класса
 * (§6.1/§6.2). Уровень выше предела (повреждённая запись) тоже «на пределе» — движок
 * не обещает повышения, которого в реестре нет. O(1); вход не мутируется.
 */
export function isClassMaxed(character: CharacterState): boolean {
  return character.level >= classLevelCap(character.class);
}

/**
 * Прокачаны ли до предела все персонажи партии (§6.1/§6.2): уровень каждого ≥ предела
 * своего класса; повторный класс проверяется по каждой записи партии. Пустая партия —
 * истинно вакуумно. O(партия); вход не мутируется.
 */
export function partyClassesMaxed(state: RunState): boolean {
  for (const character of state.party) {
    if (!isClassMaxed(character)) return false;
  }
  return true;
}

/**
 * restOnlyHealing — E21 «если улучшать нечего (все шкалы и классы на пределе), игроки
 * могут выбрать лишь восполнение здоровья»: true ровно когда все шкалы §7 перечня
 * реестра на пределе И все персонажи партии на пределе класса §6. Решение о списании
 * посещения (флаг узла) и о самом лечении принимает rest-обработчик (rewards-005) на
 * этом предикате — семантика флага узла вне этой истории (DEFERRED). O(шкалы +
 * партия); вход не мутируется, RNG/часы не читаются, одинаковый state → одинаковый
 * результат.
 */
export function restOnlyHealing(state: RunState): boolean {
  if (!partyClassesMaxed(state)) return false;
  return maxedUpgradeTargets(state).length === UPGRADE_SCALES.length;
}

/**
 * Русская причина отказа повышения шкалы (ссылка на §7/предел из реестра) либо null,
 * если повышение легально. Текст принадлежит reject `applyUpgrade` (upgrades/scales.ts,
 * story-001): причина некликабельной ветки и причина фактического отказа заведомо
 * совпадают, копии строки в движке нет. Легальная цель коротко замкнута предикатом —
 * переход не вызывается и состояние не аллоцируется; на отказной цели applyUpgrade
 * возвращает тот же объект state (ADR-0002), побочных изменений нет. O(1); чисто.
 */
export function upgradeRejection(state: RunState, combo: ComboType): string | null {
  if (canUpgrade(state, combo)) return null;
  const step: UpgradeTransition = applyUpgrade(state, combo);
  return step.rejected;
}
