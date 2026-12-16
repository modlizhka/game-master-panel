// Рыцарь — условие срабатывания мгновенного урона (RULES.md §6.1,
// TR-classes-001; story-001 эпика classes-enchantments). Шкала условия —
// производная копия канона tables.knight_trigger (ADR-0008 вариант A,
// derived_from §6.1; CI-сверка registry_tables_sync.test.ts).
//
// Инварианты:
// - «Первый бросок» — первый ЛИЧНЫЙ бросок персонажа в этом бою (§6.1
//   [УТОЧНЕНО]): per-Рыцарь флаг BattleState.knightFirstRoll; несколько
//   Рыцарьев (§5, повторные классы) независимы; общий номер броска партии
//   способность не поглощает; Рыцарь после Мага тоже срабатывает.
// - Уровень 0 — только первый личный бросок (любое число костей); уровни 1–5 —
//   число костей броска ≥ порога шкалы (5/4/3/2/0), на КАЖДОМ подходящем
//   броске ([ДОПУЩЕНИЕ] §6.1). Порог адресуется реестром, локальных
//   коэффициентов нет (ADR-0008, hardcode guard). Усечённая рука <5 (E1):
//   уровень 1 «все 5» требует dice_count костей; уровень 5 «всегда» (порог 0)
//   срабатывает при любом числе костей.
// - Чистые функции (ADR-0002): предикат не мутирует вход и не читает
//   RNG/часы/DOM; отметка броска создаёт новый Record только на затронутой
//   ветке (иммутабельность). Сброс при начале боя — новый Record всех
//   Рыцарьев партии (initKnightFirstRoll), вызывается оркестрацией начала
//   боя (turn-machine); повторный вызов идемпотентен.
// - Величина мгновенного урона — НЕ здесь: computeDamage (damage-order-006,
//   InstantEffect source 'knight', amount = полная сумма разбивки × множители).
//   Очки выпавшей комбинации остаются в банке (начисление — turn-machine-004);
//   модуль банк/очки не читает и не изменяет.
// - Игровых числовых литералов модуль не вводит: пороги — из
//   registry.tables.knight_trigger, сентинел уровня 0 — строка 'first' из
//   данных реестра; сравнения/ветвления без числовых констант.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только
// соседних модулей engine (core/state — типы, data/registry). DOM/Storage/сети нет.

import type { BattleState, CharacterId, CharacterState } from '../core/state';
import { registry } from '../data/registry';

/**
 * Сентинел уровня 0 шкалы §6.1 («только первый бросок в бою») из реестра:
 * tables.knight_trigger[0] === 'first'. Уровень 0 — наименьший ключ шкалы
 * (адресуется данными, не литералом); при расхождении реестра с каноном
 * CI-сверка падает loudly.
 */
const FIRST_SENTINEL = registry.tables.knight_trigger[
  Math.min(...Object.keys(registry.tables.knight_trigger).map(Number))
];

/**
 * Предикат срабатывания мгновенного урона Рыцаря (§6.1), O(1).
 * character — бросивший персонаж (уровень прокачки класса — CharacterState.level);
 * diceCount — фактическое число костей броска (усечённая рука E1 учитывается);
 * firstPersonalRoll — первый ЛИЧНЫЙ бросок этого персонажа в текущем бою
 * (isFirstPersonalRoll(battle, character.id)). Уровень 0 — только первый
 * личный бросок; уровни 1–5 — diceCount ≥ порога шкалы на каждом подходящем
 * броске. Не-Рыцарь (class !== 'knight') не срабатывает; неизвестный уровень
 * шкалы — отказ (false), значение не выдумывается. Банк/очки модуль не
 * трогает (AC-3): величина урона — computeDamage (damage-order-006).
 */
export function knightInstant(
  character: CharacterState,
  diceCount: number,
  firstPersonalRoll: boolean,
): boolean {
  if (character.class !== 'knight') return false;
  const threshold = registry.tables.knight_trigger[character.level];
  if (threshold === undefined) return false;
  if (threshold === FIRST_SENTINEL) return firstPersonalRoll;
  if (typeof threshold !== 'number') return false;
  return diceCount >= threshold;
}

/**
 * Читает per-Рыцарь флаг «первый личный бросок в бою ещё не сделан» (§6.1):
 * BattleState.knightFirstRoll[id]; отсутствие ключа (legacy-состояние без
 * записи) трактуется как «первый бросок доступен». Несколько Рыцарьев —
 * независимые записи Record (повторные классы §5).
 */
export function isFirstPersonalRoll(battle: BattleState, id: CharacterId): boolean {
  return battle.knightFirstRoll[id] ?? true;
}

/**
 * Инициализация/сброс per-Рыцарь флагов при начале нового боя (§6.1, AC-5):
 * новый Record «первый бросок доступен» для КАЖДОГО Рыцаря партии (повторные
 * классы §5 — независимые флаги). Вызывается оркестрацией начала боя
 * (turn-machine) при создании BattleState; чистая функция, вход не мутирует.
 * Не-Рыцари записей не получают (способность только у класса knight).
 */
export function initKnightFirstRoll(
  party: readonly CharacterState[],
): Readonly<Record<CharacterId, boolean>> {
  const out: Record<CharacterId, boolean> = {};
  for (const character of party) {
    if (character.class === 'knight') out[character.id] = true;
  }
  return out;
}

/**
 * Отмечает личный бросок Рыцаря в бою (после броска, независимо от
 * срабатывания): первый личный бросок израсходован → false. Иммутабельно:
 * новый Record только при изменении (первый бросок); повторная отметка
 * возвращает тот же Record (без аллокации). Не-Рыцарь/уже израсходованный
 * первый бросок — Record не меняется. Оркестрация броска — turn-machine;
 * здесь управление флагом.
 */
export function markKnightFirstRoll(
  battle: BattleState,
  character: CharacterState,
): Readonly<Record<CharacterId, boolean>> {
  if (character.class !== 'knight') return battle.knightFirstRoll;
  if (!isFirstPersonalRoll(battle, character.id)) return battle.knightFirstRoll;
  return { ...battle.knightFirstRoll, [character.id]: false };
}