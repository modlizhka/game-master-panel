// Единая сборка контекста урона и превью записи — buildDamageContext / previewDamage
// (RULES.md §4; story-008 эпика damage-order). Источник — ADR-0007 (ревизия 2026-11-20):
// превью и факт собирают DamageContext через ОДНУ buildDamageContext(state), иначе они
// разъедутся на сборке контекста, а не на расчёте. Различие только в splitDraw: reducer
// передаёт извлечённую сырую грань д6 раскола Обсидианового (мировой RNG, ADR-0006),
// превью — undefined (детерминированная часть). previewDamage = computeDamage(buildDamageContext(state)).
//
// Инварианты:
// - Чистая функция: не мутирует state (включая оба потока RNG, HP, инвентарь, банк),
//   не читает RNG/часы/DOM; одинаковый state → идентичный сериализуемый DamageContext
//   (ADR-0002/0006). previewDamage не потребляет RNG и не включает случайный раскол.
// - Единственный расчёт — computeDamage (damage/compute-damage); здесь только сборка
//   контекста из RunState, второй формулы/второго расчёта нет (ADR-0007, TR-damage-order-001).
// - Видимость Пустыни (RULES.md §8.4, Q9/E22): previewDamage вычисляет расчёт ВСЕГДА
//   (в Пустыне те же грани → тот же урон); скрытие показа — Presentation через движковый
//   предикат desertVisibility (scoring/visibility.ts, dice-scoring-004). Расчёт видимость
//   не меняет; здесь предикат не вызывается и результат не скрывается.
// - Границы с соседними stories (EPIC damage-order): величины мгновенных эффектов
//   (Рыцарь E6 — условие classes-001; Электризация — classes-005 + множитель Мага classes-003;
//   Ледяной/Магмовый — Feature dice-types; Поджигание/Оледенение — classes-004/002, не момент
//   ЗАПИСИ) и флаг активного Пива (Feature consumables) НЕ выводимы из RunState без правил
//   этих stories. Сборщик инициализирует instant пустым, beerCharacters — undefined; владеющие
//   stories расширяют ЭТУ единую сборку, и превью/факт остаются идентичными (один buildDamageContext).
//   Начисление банка по выбранной разбивке — turn-machine EVALUATE_ROLL; факт RECORD и splitDraw
//   из мирового RNG — turn-machine-007; здесь только сборка контекста и превью.
// - Игровые числа не хардкодятся (ADR-0008, hardcode guard): этаж/шкалы/разновидности читаются
//   из состояния и реестра entities; модуль не вводит числовых литералов, округлений, капов.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних модулей
// engine (core/state — типы, data/registry, damage/compute-damage). DOM/Storage/сети нет.

import type { Breakdown, RunState } from '../core/state';
import type { EntityName } from '../data/registry';
import { registry } from '../data/registry';
import type { DamageContext, DamageResult, EnemyContext, ModifierGroups } from './compute-damage';
import { computeDamage, crossApplies, isUndeadMonster } from './compute-damage';

/**
 * Единая сборка контекста урона для превью и факта (ADR-0007, story-008). Чистая функция
 * от RunState: не мутирует state/RNG, не потребляет случайность. Поля:
 * - breakdown — выбранная разбивка: оверрайд ГМа (overrideBreakdown), если задан, иначе
 *   разбивка банка по экземплярам (Bank.breakdown). Превью записи и итоговый расчёт
 *   используют одну и ту же выбранную разбивку, пересчёта задним числом нет (dice-scoring GDD).
 * - upgrades — шкалы прокачки §7 из состояния (применяются computeDamage поэкземплярно).
 * - instant — мгновенные эффекты; владеющие stories (classes-enchantments / dice-types /
 *   turn-machine) расширяют сборку (см. шапку). На текущем Core-срезе из RunState не выводимы.
 * - enemy — этаж/нежить/иммунитет/уязвимость/фильтр Призрачного из battle.enemy + реестра
 *   entities; crossActive — Крестик у активного в его ход (crossApplies). Без боя — нейтральный.
 * - modifiers — generic-группы E4 (пассивные/временные/ситуативные). Эффекты активного
 *   персонажа адресуются полями activeCharacter/beerCharacters/multiplierDice/enemy.crossActive,
 *   а не generic-списками (compute-damage Modifier); generic-модификаторов из состояния нет.
 * - activeCharacter / beerCharacters / multiplierDice / tableDice — таргетинг E4/E18.
 * splitDraw здесь НЕ задаётся (undefined): раскол — случайное событие reducer (turn-machine-007).
 */
export function buildDamageContext(state: RunState): DamageContext {
  const breakdown: Breakdown = state.overrideBreakdown ?? state.bank.breakdown;
  // Активный персонаж (делающий запись общего банка): Пиво/личные кубики/Крестик — только его (E4/E18).
  const active = state.party.find((p) => p.id === state.active) ?? null;

  // Враг/цель: защиты из реестра entities по разновидности (variant — строковый id §8.3;
  // active-разновидности несут защиты, Шипастый/Бронированный/Избитый — нет полей защиты;
  // Бронированный/Избитый меняют HP при генерации, Feature run). null/неизвестный id → без защит.
  const enemyState = state.battle?.enemy;
  const variant = enemyState?.variant ?? null;
  const entity = variant !== null && variant in registry.entities
    ? registry.entities[variant as EntityName]
    : undefined;
  const crossOwner = active !== null && active.inventory.includes('cross') ? active.id : null;
  const enemy: EnemyContext = {
    floor: state.floor,
    isUndead: enemyState !== undefined ? isUndeadMonster(enemyState.monster) : false,
    immuneTo: entity?.immune_to ?? null,
    vulnerableTo: entity?.vulnerable_to ?? null,
    hasGhostFilter: entity?.damage_filter === 'ghost_threshold',
    crossActive: crossApplies(active, crossOwner),
  };

  // Кубики-множители (Стеклянный/Обсидиановый) АКТИВНОГО игрока на столе (E4: кубики
  // уникальны для каждого игрока; фильтрация по владельцу). Затопленные (§8.4) не бросаются
  // и не множат. tableDice — весь стол с типом/гранью для story-005 (ситуативный урон/раскол).
  const multiplierDice = state.table
    .filter((d) => d.owner === state.active && !d.flooded && (d.type === 'glass' || d.type === 'obsidian'))
    .map((d) => d.id);

  // Generic-группы E4 пусты: прокачка уже в базе, Пиво/кубики/Крестик адресуются полями
  // контекста (activeCharacter/beerCharacters/multiplierDice/enemy.crossActive), не списками.
  const modifiers: ModifierGroups = { passive: [], temporary: [], situational: [] };

  return {
    breakdown,
    upgrades: state.upgrades,
    instant: [],
    enemy,
    modifiers,
    activeCharacter: state.active,
    // Флаг активного Пива per-персонаж — Feature consumables (в RunState не хранится);
    // владеющая story расширит сборку. undefined — Пиво не применяется (E18).
    beerCharacters: undefined,
    multiplierDice,
    tableDice: state.table,
    // splitDraw намеренно отсутствует: превью — детерминированная часть, раскол — reducer.
  };
}

/**
 * Превью записи RECORD (ADR-0007, story-008) — публичная функция для app.
 * = computeDamage(buildDamageContext(state)) с splitDraw undefined: детерминированная
 * часть урона, идентичная факту при неизменном состоянии (один расчёт, одна сборка).
 * Чистая: не мутирует state (включая оба потока RNG), не потребляет RNG, не включает
 * случайный раскол Обсидианового. В Пустыне расчёт тот же — скрытие показа выполняет UI
 * через desertVisibility (Presentation), здесь результат не скрывается.
 */
export function previewDamage(state: RunState): DamageResult {
  return computeDamage(buildDamageContext(state));
}