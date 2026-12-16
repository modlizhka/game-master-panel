// Электризация и Магия крови — величины резолва при ЗАПИСИ (RULES.md §6.3,
// TR-classes-005; story-005 эпика classes-enchantments). Канон §6.3: Электризация
// срабатывает при ЗАПИСИ («после банка», [ДОПУЩЕНИЕ]), урон = (сумма граней
// наэлектризованных костей) × (их количество), тип физический (таблица §4);
// Магия крови — цель выбирает Маг в конце хода, лечит выбранного персонажа на
// сумму граней окровавленных костей, мёртвого воскресить нельзя (§5/Q12, E19).
// ADR-0002 (детерминированный reducer), ADR-0007 (Электризация — отдельный
// мгновенный эффект computeDamage БЕЗ множителей банка; Магия крови — лечение,
// тип не назначается и урон по врагу не создаёт).
//
// Инварианты:
// - Участвуют кости стола с enchant === 'electrified' / 'blood'. Кость без
//   зачарования (в т.ч. переброшенная — clearEnchantment, story-002) не
//   участвует, пока не получит новое зачарование; скалярное зачарование —
//   ровно одно на кости (§6.3 [ДОПУЩЕНИЕ]).
// - Электризация: одна величина на весь стол — Σ граней × count (§6.3),
//   отдельный InstantEffect source 'electrified' (physical по таблице §4);
//   множители банка (прокачка/Пиво/ситуативные кубики) не применяются
//   (computeDamage, ADR-0007). Множитель Мага §6.2 — по enchantOwner каждой
//   кости (E19: повторные Маги — модификаторы своего Мага), передаётся
//   отдельным эффектом на группу одного владельца; при одном владельце —
//   один эффект величиной Σ×count. Резолв при RECORD оркеструет
//   turn-machine-007; здесь чистые функции величины/эффектов.
// - Магия крови: величина лечения = Σ (грань × множитель Мага по enchantOwner
//   кости, §6.2/E19); тип урона не назначается, через computeDamage урона не
//   проходит (InstantSource 'blood' → null). Лечение применяет reducer
//   (BLOOD_MAGIC_TARGET): HP цели += величина БЕЗ потолка (Q12: calculatedHp —
//   база, не максимум); мёртвый (hp ≤ 0) отклоняется — воскрешения нет (§5).
//   Цель выбирает Маг-владелец зачарования (action.target); окно конца хода —
//   turn-machine-009, фазовый gate 'choice' — LEGAL_PHASES reducer.
// - Чистые функции (ADR-0002): вход (table/party/ctx) не мутируется, RNG/часы/
//   DOM не читаются; одинаковый вход → идентичный сериализуемый результат.
//   Сбор костей O(кости); новых аллокаций на незатронутых ветках нет.
// - Игровых числовых литералов модуль не вводит (ADR-0008, hardcode guard):
//   величины — грани костей из состояния, множитель — mageMultiplier
//   (registry.tables.mage_multiplier), count — длина собранного набора.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только
// damage/compute-damage (computeDamage/mageMultiplier); core/state и
// damage/compute-damage (типы) — type-импорты. DOM/Storage/сети нет.

import type { CharacterId, CharacterState, DieInstance } from '../core/state';
import type { DamageContext, DamageResult, InstantEffect } from '../damage/compute-damage';
import { computeDamage, mageMultiplier } from '../damage/compute-damage';

/**
 * Величина Электризации (§6.3): собирает наэлектризованные кости стола
 * (enchant === 'electrified') и возвращает (Σ граней) × count. Пустой набор → 0
 * (эффекта нет). Кости без зачарования/с другим зачарованием не участвуют;
 * переброс снимает зачарование (story-002), поэтому переброшенная кость сюда
 * не попадает. Чистая функция O(кости): вход не мутируется.
 */
export function electrifyMagnitude(table: readonly DieInstance[]): number {
  let sum = 0;
  let count = 0;
  for (const die of table) {
    if (die.enchant !== 'electrified') continue;
    sum += die.face;
    count += 1;
  }
  return sum * count;
}

/**
 * Мгновенные эффекты Электризации для computeDamage (ADR-0007): величина
 * резолва — канонические (Σ граней всех наэлектризованных) × (их количество)
 * (§6.3), тип физический назначает computeDamage по таблице §4. Эффекты
 * разбиты по Магу-владельцу зачарования (enchantOwner, E19): вклад кости в
 * общую величину = грань × count, множитель — mageMultiplier её владельца
 * (§6.2: модификаторы того Мага, чьё зачарование наложено). При одном
 * владельце эффект ровно один величиной Σ×count; при повторных Магах сумма
 * эффектов остаётся Σ×count до множителей, каждый Маг умножает свой вклад.
 * Порядок эффектов — порядок первого появления владельца на столе
 * (детерминирован). Пустой набор → пустой массив. Эффекты передаются в
 * computeDamage на единой сборке (buildDamageContext) с пустой разбивкой —
 * множители банка не применяются, защиты врага действуют.
 */
export function electrifyInstants(
  table: readonly DieInstance[],
  party: readonly CharacterState[],
): InstantEffect[] {
  const facesByOwner = new Map<CharacterId | null, number>();
  let count = 0;
  for (const die of table) {
    if (die.enchant !== 'electrified') continue;
    count += 1;
    facesByOwner.set(die.enchantOwner, (facesByOwner.get(die.enchantOwner) ?? 0) + die.face);
  }
  const effects: InstantEffect[] = [];
  for (const [ownerId, sum] of facesByOwner) {
    const owner = party.find((p) => p.id === ownerId) ?? null;
    effects.push({
      source: 'electrified',
      amount: sum * count,
      mageMultiplier: mageMultiplier(owner),
    });
  }
  return effects;
}

/**
 * Расчёт урона Электризации при ЗАПИСИ (§6.3/ADR-0007): computeDamage на
 * готовом контексте с пустой разбивкой и эффектами electrifyInstants —
 * отдельный мгновенный physical-урон БЕЗ множителей банка (защиты врага —
 * иммунитет/уязвимость/фильтр — действуют). Контекст не мутируется; входная
 * таблица/партия не мутируются. Оркестрация момента RECORD — turn-machine-007.
 */
export function electrifyDamage(
  table: readonly DieInstance[],
  party: readonly CharacterState[],
  ctx: DamageContext,
): DamageResult {
  return computeDamage({ ...ctx, breakdown: [], instant: electrifyInstants(table, party) });
}

/**
 * Величина лечения Магии крови (§6.3/§6.2): собирает окровавленные кости стола
 * (enchant === 'blood') и возвращает Σ (грань × множитель Мага по enchantOwner
 * кости, E19). Множитель читается по владельцу зачарования (mageMultiplier),
 * не по активному персонажу хода; владелец вне партии/не-Маг → базовый ×1
 * (контракт mageMultiplier). Пустой набор → 0. Тип урона не назначается:
 * величина — лечение, через computeDamage урона не проходит (применяет
 * reducer BLOOD_MAGIC_TARGET, HP цели += величина без потолка Q12). Чистая
 * функция O(кости): вход не мутируется.
 */
export function bloodHealAmount(
  table: readonly DieInstance[],
  party: readonly CharacterState[],
): number {
  let total = 0;
  for (const die of table) {
    if (die.enchant !== 'blood') continue;
    const owner = party.find((p) => p.id === die.enchantOwner) ?? null;
    total += die.face * mageMultiplier(owner);
  }
  return total;
}
