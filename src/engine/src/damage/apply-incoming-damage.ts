// Входящий урон персонажу — applyIncomingDamage и самоурон нежити E5
// (RULES.md §3.7 шаг 3/§5 Q12/§11 E18; story-007 эпика damage-order).
// Источник порядка — канон design/RULES.md и ADR-0007 (ревизия 2026-11-20):
// базовый урон атаки/Шипов/локации (уже с модификаторами нежити/разновидности)
// → Кетамин ÷2 только у владельца, если активен → вычитание из HP без клампинга
// (HP≤0 и отрицательные допустимы, Q12) → возврат {state, dealt}.
//
// Инварианты:
// - Internal (ADR-0007): не экспортируется из публичного index пакета для app;
//   вызывается только reducer-цепочкой конца хода одного reduce (turn-machine-009).
//   Публичного канала мутации HP для app нет.
// - dealt — фактическая величина, нанесённая персонажу после Кетамина, без
//   клампинга. Самоурон нежити (E5) вычисляется из dealt напрямую, без диффа HP
//   и без парсинга журнала; модификаторы атаки нежити уже учтены в raw (входящая
//   величина), модификаторы/множители персонажа и местности повторно не
//   применяются; двойного прогона множителей банка нет.
// - Кетамин — флаг защиты per-персонаж (Feature consumables): здесь чтение из
//   состояния — предмет 'ketamine' в inventory владельца (схема CharacterState
//   Phase 4 не несёт отдельного поля флага). Активен только у владельца; Пиво на
//   этаже отключает защиту (E18, floorFlags.beerUsed). Расходование Кетамина без
//   эффекта — Feature consumables, не здесь.
// - Проверка смерти: HP≤0 фиксируется, но переход в 'lost'/сброс забега —
//   шаг 5 §3.7 (turn-machine-009), не внутри applyIncomingDamage. Фаза, журнал,
//   RNG, банк, стол и враг не изменяются.
// - Фильтр Призрачного к атакам врага по персонажу НЕ применяется (RAW проходит
//   как есть, без порога); computeDamage и его защиты входящему урону не свойственны.
// - Иммутабельность: входное состояние не мутируется; новые значения только на
//   затронутых ветках (party → персонаж → hp), остальные ссылки структурно
//   разделяются.
// - Игровые числа не хардкодятся (ADR-0008, hardcode guard): делитель Кетамина —
//   registry.tables.damage_multipliers.ketamine_divisor (§11); тип самоурона — закрытый
//   перечень registry.damageTypes. Новых округлений/капов/множителей модуль не вводит.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine (core/state — типы, data/registry, damage/compute-damage —
// предикат нежити). DOM/Storage/сети/сторонних библиотек нет; RNG/часы не читаются.

import type { CharacterId, CharacterState, RunState } from '../core/state';
import type { DamageType } from '../data/registry';
import { registry } from '../data/registry';
import { isUndeadMonster } from './compute-damage';

/**
 * Делитель входящего урона Кетамина ×2 (§11 «снижает получаемый урон вдвое», E18).
 * Значение адресуется собственной записью реестра
 * tables.damage_multipliers.ketamine_divisor — это ДЕЛИТЕЛЬ урона персонажу, а не
 * множитель конвейера §4 и не шкала прокачки §7. Деление raw на это значение —
 * каноническое raw ÷ 2.
 */
const KETAMINE_DIVISOR = registry.tables.damage_multipliers.ketamine_divisor;

/**
 * Тип самоурона нежити E5 — физический (§3.7 шаг 3: «святым не становится»;
 * таблица §4: атака врага/Шипастый — физический). Адресуется закрытым перечнем
 * registry.damageTypes (индекс physical), не строковым литералом; holy исключён.
 */
const SELF_DAMAGE_TYPE: DamageType = registry.damageTypes[registry.damageTypes.indexOf('physical')];

/**
 * Кетамин активен у персонажа (§11, E18): флаг защиты per-персонаж — предмет
 * 'ketamine' в inventory владельца (Feature consumables ведёт флаг; здесь чтение
 * из состояния). Защита действует весь бой у владельца и не влияет на урон других
 * персонажей. Пиво на этаже (floorFlags.beerUsed) отключает активную защиту
 * Кетамина; факт употребления Пива хранится в границах этажа отдельно от
 * длительности его множителя (TR-consumables-003/005).
 */
export function ketamineActive(state: RunState, character: CharacterState): boolean {
  return character.inventory.includes('ketamine') && !state.floorFlags.beerUsed;
}

/**
 * Входящий урон персонажу (ADR-0007, вопрос 27; internal). Порядок: raw — базовый
 * урон атаки/Шипов/локации, уже с модификаторами нежити/разновидности (вычисление
 * raw — цепочка конца хода turn-machine-009 и Feature run, не здесь) → если у
 * target активен Кетамин → raw ÷ 2 → HP -= dealt без клампинга (HP≤0 и
 * отрицательные допустимы, Q12) → возврат {state, dealt}. dealt — фактическая
 * величина после Кетамина, без клампинга до текущего HP.
 *
 * Фильтр Призрачного к атакам врага по персонажу не применяется. Проверка смерти
 * партии — шаг 5 §3.7 (turn-machine-009), не здесь: фаза/журнал/RNG/банк/стол/враг
 * не изменяются. Вход не мутируется; новые значения только на ветке
 * party → персонаж → hp (остальные ссылки структурно разделяются).
 *
 * Неизвестный target — ошибка контракта с русской причиной (цепочка конца хода
 * вызывает функцию только для персонажа партии; молчаливого no-op нет).
 */
export function applyIncomingDamage(
  state: RunState,
  target: CharacterId,
  raw: number,
): { state: RunState; dealt: number } {
  const index = state.party.findIndex((c) => c.id === target);
  const character = state.party[index];
  if (character === undefined) {
    throw new Error(`Входящий урон: персонаж ${target} не найден в партии`);
  }
  const dealt = ketamineActive(state, character) ? raw / KETAMINE_DIVISOR : raw;
  const updated: CharacterState = { ...character, hp: character.hp - dealt };
  const party = state.party.map((c, i) => (i === index ? updated : c));
  return { state: { ...state, party }, dealt };
}

/**
 * Самоурон нежити E5 (§3.7 шаг 3 [УТОЧНЕНО], ADR-0007): если атакующий враг —
 * нежить (Гомункул/Драугр, isUndeadMonster) и у персонажа есть Крестик (inventory
 * 'cross' — личная собственность, §5), нежить наносит себе урон, равный
 * фактическому урону по персонажу (dealt из applyIncomingDamage, после Кетамина).
 * Вычисляется из dealt напрямую: модификаторы атаки нежити (элементальный бонус
 * разновидности, удвоение Проклятого дома) уже учтены в dealt; модификаторы и
 * множители персонажа и модификаторы местности повторно не применяются; диффа HP
 * и парсинга журнала нет.
 *
 * Отдельный экземпляр физический (SELF_DAMAGE_TYPE), святым не становится;
 * стакается с Шипами — нанесение Шипов и вычитание самоурона из HP врага выполняет
 * цепочка конца хода (turn-machine-009 шаг 3), здесь только величина и тип
 * экземпляра. Против не-нежити и без Крестика у персонажа самоурона нет (null).
 * Вне боя (battle === null) атакующего врага нет — null. Вход не мутируется.
 */
export function undeadSelfDamage(
  state: RunState,
  target: CharacterId,
  dealt: number,
): { amount: number; type: DamageType } | null {
  const battle = state.battle;
  if (battle === null) return null;
  const character = state.party.find((c) => c.id === target);
  if (character === undefined || !character.inventory.includes('cross')) return null;
  if (!isUndeadMonster(battle.enemy.monster)) return null;
  return { amount: dealt, type: SELF_DAMAGE_TYPE };
}
