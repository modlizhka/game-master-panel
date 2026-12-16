// Маг — окно зачарования после броска (RULES.md §6.2/§6.3, TR-classes-002;
// story-002 эпика classes-enchantments). Источник поведения — канон §6.2
// («одно зачарование на одну кость стола; переброс сбрасывает») и §6.3
// (Оледенение — мгновенно при наложении, урон = грань кости; Ледяной нельзя
// заморозить/поджечь; [ДОПУЩЕНИЕ] ровно одно зачарование, повторное наложение
// заменяет прежнее). ADR-0002 (ревизия 2026-11-20: окно 'accepted', null/отсутствие
// ENCHANT = пропуск), ADR-0007 (мгновенные зачарований — отдельные экземпляры
// computeDamage БЕЗ множителей банка).
//
// Инварианты:
// - Зачарование — скалярное поле DieInstance.enchant (EnchantId|null) +
//   enchantOwner (Маг-владелец, E19); не массив. Повторное наложение
//   перезаписывает оба поля: на кости ровно одно зачарование, эффект старого
//   типа при замене повторно не вызывается (мгновенный эффект создаёт только
//   новое Оледенение).
// - Оледенение: величина = грань кости на момент наложения, тип холод
//   (назначает computeDamage по источнику 'frozen', таблица §4). Величина
//   передаётся отдельным мгновенным эффектом (InstantEffect) в computeDamage
//   на единой сборке контекста (buildDamageContext, ADR-0007): разбивка пуста,
//   множители банка (прокачка/Пиво/ситуативные кубики) к мгновенному не
//   применяются; защиты врага (Крестик/иммунитет/уязвимость/фильтр) действуют.
//   Поджигание/Электризация/Магия крови при наложении мгновенного урона не
//   создают (тик R8 — classes-004, резолв при ЗАПИСИ — classes-005).
// - Допустимость (§6.3/§8.4): затопленная кость не зачаровывается; Ледяной
//   нельзя заморозить (Оледенение) и поджечь (Поджигание, E20); Поджигание
//   в Айсберге не срабатывает (E7). Отказ — русская причина; состояние
//   кости/счётчик Ледяного не меняются (classes-006).
// - Переброс снимает зачарование (§6.2): clearEnchantment — контракт сброса
//   (enchant/enchantOwner → null). Оркестрация ROLL/REROLL/CLOCK_REROLL —
//   turn-machine-005/008; здесь чистая функция сброса для переброшенных костей.
// - Чистые функции (ADR-0002): вход не мутируется, RNG/часы/DOM не читаются;
//   новые значения только на затронутых ветках. applyEnchantment O(1) на кости
//   (контекст урона готов, сборка — снаружи). Множитель Мага §6.2 (classes-003):
//   Оледенение несёт множитель своего Мага mageMultiplier(owner) по enchantOwner
//   (E19: при замене другим Магом — новый Маг), отдельный от множителей банка.
// - Игровых числовых литералов модуль не вводит (ADR-0008, hardcode guard):
//   величина Оледенения — грань кости из состояния, тип — таблица §4 computeDamage.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только
// damage/compute-damage; core/state и damage/compute-damage (типы) — type-импорты.
// DOM/Storage/сети/сторонних библиотек нет.

import type { CharacterId, CharacterState, DieInstance, EnchantId, LocationId } from '../core/state';
import type { DamageContext, DamageResult, InstantEffect } from '../damage/compute-damage';
import { computeDamage, mageMultiplier } from '../damage/compute-damage';

/**
 * Результат наложения зачарования: новый экземпляр кости (enchant/enchantOwner
 * перезаписаны скалярно) и мгновенный урон Оледенения (computeDamage, отдельный
 * экземпляр без множителей банка) либо null — прочие зачарования при наложении
 * мгновенного урона не создают. Замена прежнего зачарования эффект старого типа
 * не вызывает: damage относится только к новому зачарованию.
 */
export interface EnchantmentApplication {
  readonly die: DieInstance;
  readonly damage: DamageResult | null;
}

/**
 * Проверка допустимости зачарования кости (§6.3/§8.4), O(1): возвращает русскую
 * причину отказа либо null. Затопленная кость не зачаровывается (§8.4); Ледяной
 * нельзя заморозить (Оледенение) и поджечь (Поджигание, E20) — счётчик бросков
 * Ледяного при отказе не меняется. Поджигание в Айсберге не срабатывает (E7,
 * §8.4): location — локация текущего боя либо null (боя нет). Прочие
 * типы/зачарования допустимы (classes-006).
 */
export function enchantRejection(die: DieInstance, enchant: EnchantId, location: LocationId | null): string | null {
  if (die.flooded) {
    return 'Затопленная кость не зачаровывается (§8.4)';
  }
  if (die.type === 'ice' && enchant === 'frozen') {
    return 'Ледяной кубик нельзя заморозить (§6.3)';
  }
  if (die.type === 'ice' && enchant === 'burning') {
    return 'Ледяной кубик нельзя поджечь (§6.3, E20)';
  }
  if (enchant === 'burning' && location === 'iceberg') {
    return 'Поджигание в Айсберге не срабатывает (§8.4, E7)';
  }
  return null;
}

/**
 * Накладывает зачарование на кость стола (§6.2/§6.3), O(1): скалярная перезапись
 * enchant + enchantOwner (Маг-владелец, E19) — ровно одно зачарование, повторное
 * наложение заменяет прежнее без эффекта старого типа. owner — id активного Мага
 * (enchantOwner); ownerState — его CharacterState, множитель §6.2 читается по
 * ownerState.level (mageMultiplier), не по активному персонажу хода. Оледенение
 * создаёт мгновенный эффект величиной в грань кости (холод) с множителем своего Мага
 * и считает его computeDamage на готовом контексте (единая сборка buildDamageContext,
 * ADR-0007): разбивка пуста — множители банка не применяются, защиты врага действуют.
 * Контекст не мутируется; входная кость не мутируется (новый экземпляр только на
 * затронутой ветке). Вызывается после enchantRejection === null (допустимость проверена).
 */
export function applyEnchantment(
  die: DieInstance,
  enchant: EnchantId,
  owner: CharacterId,
  ownerState: CharacterState | null,
  ctx: DamageContext,
): EnchantmentApplication {
  const enchanted: DieInstance = { ...die, enchant, enchantOwner: owner };
  if (enchant !== 'frozen') {
    return { die: enchanted, damage: null };
  }
  const instant: InstantEffect = { source: 'frozen', amount: die.face, mageMultiplier: mageMultiplier(ownerState) };
  const damage = computeDamage({ ...ctx, breakdown: [], instant: [instant] });
  return { die: enchanted, damage };
}

/**
 * Контракт сброса зачарования при перебросе (§6.2: «если кость перебросили —
 * зачарование сбрасывается», включая Поджигание): enchant/enchantOwner → null.
 * Чистая функция: кость без зачарования возвращается той же ссылкой (лишних
 * аллокаций нет), иначе новый экземпляр только с обнулёнными полями. Оркестрация
 * ROLL/REROLL/CLOCK_REROLL (сброс переброшенных костей) — turn-machine-005/008.
 */
export function clearEnchantment(die: DieInstance): DieInstance {
  if (die.enchant === null && die.enchantOwner === null) {
    return die;
  }
  return { ...die, enchant: null, enchantOwner: null };
}