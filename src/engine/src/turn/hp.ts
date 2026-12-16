// Расчётное здоровье персонажей — инварианты HP машины хода (story-012 эпика
// turn-machine; TR-turn-machine-012). Канон: design/RULES.md §5 (расчётное
// здоровье = 100 + сумма действующих бонусов; максимума у персонажей нет —
// R9/Q12; после победы над боссом HP доводится до расчётного, более высокое не
// уменьшается), §10 [УТОЧНЕНО] Латы (E16: бонус прямо к текущему HP, при смене
// этажа — на разницу бонусов, при утрате вычитается только бонус, смерть от
// снятия не наступает) и §11 [УТОЧНЕНО] Пончик (+10 к текущему HP без
// ограничения). ADR-0002 (чистый переход без побочных эффектов), ADR-0008
// (числа из реестра: calculated_character_hp «100 + armor_bonus»; запись
// character_max_hp устарела и как потолок не используется).
//
// Инварианты:
// - Потолка нет (Q12/§5): hp хранится как есть — отрицательный, дробный и выше
//   calculatedHp допустимы. Модуль НЕ вводит клампинга (Math.min к расчётному/
//   нулю/базе) и не создаёт поля максимума: maxHp существует только у врагов
//   (§5/§8.2). calculatedHp — база вычисления величин, не потолок.
// - Величины переходов принадлежат вызывающим системам и в модуле не
//   задаются: +10 Пончика (§11, Feature consumables), 50% расчётного на
//   Костре/Лагере (§9.3, Feature run/rewards) и бонус Лат 20×этаж (§10,
//   Feature artifacts) приходят аргументом. Модуль фиксирует АРИФМЕТИКУ HP,
//   поэтому новых игровых чисел не заводит (ADR-0008, hardcode guard); из
//   реестра читается только база расчётного здоровья.
// - Пересчёт Лат — на РАЗНИЦУ (E16): hp меняется ровно на newBonus − oldBonus,
//   поэтому повторный пересчёт того же этажа (разница 0) HP не меняет —
//   операция идемпотентна. Начисление полного нового бонуса вместо разницы
//   каноном запрещено.
// - Утрата Лат (E16): вычитается только бонус — из РАСЧЁТНОГО здоровья
//   (calculatedHp), а не из текущего hp: накопленный урон не переносится на
//   новую базу (канонический пример автора 5/120 → 5/100), смерть от снятия
//   Лат не наступает, hp не клампится и не обнуляется.
// - Иммутабельность: входной CharacterState не мутируется; новый объект
//   создаётся только с изменёнными полями hp/calculatedHp, остальные ветки
//   (inventory/debuffs) разделяются ссылочно. O(1) на переход (guardrail
//   control-manifest: reduce ≤ 5 мс, пересчёт HP O(1)).
// - Состояние боя/партии, проверка смерти (hp ≤ 0 → §3.7 шаг 5), фаза и журнал
//   вне модуля: здесь чистые арифметические переходы одного персонажа, оркестрацию
//   выполняют reducer-цепочки (story-009) и Feature run/rewards.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только
// соседний data/registry; core/state — type-импорт. DOM/Storage/сети/
// Math.random/времени нет. Internal (ADR-0002): из публичного index пакета не
// реэкспортируется — вызываются Feature-обработчиками и reducer-цепочкой.

import type { CharacterState } from '../core/state';
import { registry } from '../data/registry';

/**
 * База расчётного здоровья из реестра (ADR-0008): `constants.max_character_hp`
 * — начальное здоровье 100 по §5, та же константа в формуле
 * `calculated_character_hp` («100 + armor_bonus»). Число не хардкодится;
 * устаревшая запись `character_max_hp` (потолок) в движке не читается.
 */
const CALCULATED_HP_BASE = registry.constants.max_character_hp;

/**
 * Расчётное здоровье по действующему бонусу Лат: база реестра + бонус (§5,
 * реестр calculated_character_hp). Это БАЗА вычисления величин, не потолок:
 * текущий hp может быть выше результата, отрицательным и дробным.
 * armorBonus = 0 — без Лат; 20×этаж — с Латами (§10, величину даёт вызывающий).
 */
export function calculatedHpFor(armorBonus: number): number {
  return CALCULATED_HP_BASE + armorBonus;
}

/**
 * Восстановление после победы над боссом (§5): hp доводится до расчётного —
 * `hp = max(hp, calculatedHp)`. Если текущее HP выше расчётного, оно НЕ
 * уменьшается (§5, R9/Q12). Проверка смерти и переход узла — вне функции.
 */
export function restoreHpAfterBoss(character: CharacterState): CharacterState {
  return { ...character, hp: Math.max(character.hp, character.calculatedHp) };
}

/**
 * Лечение на величину БЕЗ потолка (§11 [УТОЧНЕНО] Пончик, §9.3 Костёр/Лагерь):
 * `hp = hp + amount`. Ограничения расчётным здоровьем нет — результат может
 * превысить calculatedHp (канон: расчётное 140, Пончик → 150). Величину лечит
 * вызывающий (Feature consumables/rewards), отрицательная/дробная допустима.
 */
export function healHp(character: CharacterState, amount: number): CharacterState {
  return { ...character, hp: character.hp + amount };
}

/**
 * Пересчёт Лат при смене этажа (§10, E16): текущий HP изменяется на РАЗНИЦУ
 * бонусов, `hp = hp + (newBonus − oldBonus)`; calculatedHp становится
 * `база + newBonus`. Идемпотентно: пересчёт того же этажа (oldBonus = newBonus)
 * не меняет hp. Полный новый бонус вместо разницы — нарушение канона.
 */
export function recalcPlates(
  character: CharacterState,
  oldBonus: number,
  newBonus: number,
): CharacterState {
  return {
    ...character,
    hp: character.hp + (newBonus - oldBonus),
    // Латы — единственный канонический бонус к здоровью (§10), поэтому база
    // восстанавливается из реестра, а не диффом: calculatedHp = 100 + бонус.
    calculatedHp: calculatedHpFor(newBonus),
  };
}

/**
 * Утрата Лат (§10, E16): вычитается только бонус — из расчётного здоровья
 * (`calculatedHp = calculatedHp − bonus`). Текущий hp НЕ уменьшается: накопленный
 * урон не переносится на новую базу, поэтому смерть от снятия Лат не наступает
 * (канонический пример автора 5/120 → 5/100); hp не клампится и не обнуляется.
 */
export function removePlates(character: CharacterState, bonus: number): CharacterState {
  return { ...character, calculatedHp: character.calculatedHp - bonus };
}
