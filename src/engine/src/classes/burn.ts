// Поджигание — тик после каждого броска R8 (RULES.md §6.3, TR-classes-006;
// story-004 эпика classes-enchantments). Канон §6.3: Поджигание срабатывает
// «в конце каждого броска, пока горящая кость не переброшена», урон врагу =
// сумма граней всех горящих костей (тип огонь, таблица §4); снимает Оледенение
// (превращает оледеневшую кость в обычную). R8 (docs/OPEN_QUESTIONS.md): тик
// после каждого броска приоритетнее устаревших §3.7 шаг 1 / §3.8 («в конце
// хода») — они не создают второго тика; тик в конце раунда не допускается.
// ADR-0007 (суб-порядок §3.2 шаг 5 после Рыцаря; Поджигание — отдельный
// мгновенный эффект computeDamage БЕЗ множителей банка), ADR-0002 (чистая
// детерминированная функция).
//
// Инварианты:
// - Участвуют кости стола с enchant === 'burning'. Величина = Σ граней (§6.3);
//   тип огонь назначает computeDamage по источнику 'burning' (таблица §4).
//   Кость без зачарования/с другим зачарованием не участвует.
// - Снятие Оледенения (§6.3 «поджигание оледеневшей кости превращает её в
//   обычную») реализовано ЗАМЕНОЙ при наложении (story-002 applyEnchantment):
//   зачарование скалярное, ровно одно на кости (§6.3 [ДОПУЩЕНИЕ]), поэтому
//   горящая кость не может одновременно быть оледеневшей — Оледенение снято в
//   момент поджигания. Тик не снимает зачарование с горящих костей: Поджигание
//   сохраняется до переброса (R8 «пока не переброшена»; clearEnchantment,
//   story-002). На сброшенном столе (RECORD, story-007) горящих костей нет →
//   тика нет.
// - Множитель Мага §6.2 — по enchantOwner каждой кости (E19: повторные Маги —
//   модификаторы своего Мага), передаётся отдельным эффектом на группу одного
//   владельца (mageMultiplier). При одном владельце эффект ровно один величиной
//   Σ граней; порядок эффектов — порядок первого появления владельца на столе
//   (детерминирован). Множители банка (прокачка/Пиво/ситуативные кубики) к
//   мгновенному Поджиганию не применяются (computeDamage, ADR-0007); защиты
//   врага (Крестик/иммунитет/уязвимость/фильтр) действуют.
// - Момент тика — суб-порядок §3.2 (turn-machine-004 EVALUATE_ROLL шаг 5 после
//   Рыцаря), НЕ endTurnChain (устаревший §3.7 шаг 1) и НЕ конец раунда (§3.8).
//   Оркестрация вызова — turn-machine-004; здесь чистые функции величины/урона.
//   Конец хода без броска → тика нет (тик привязан к броску, не к концу хода).
// - Чистые функции (ADR-0002): вход (table/party/ctx) не мутируется, RNG/часы/
//   DOM не читаются; одинаковый вход → идентичный сериализуемый результат.
//   Сбор костей O(кости); новых аллокаций на незатронутых ветках нет.
// - Игровых числовых литералов модуль не вводит (ADR-0008, hardcode guard):
//   величины — грани костей из состояния, множитель — mageMultiplier
//   (registry.tables.mage_multiplier); начальный ноль суммы — структурный
//   (faces.length - faces.length), не игровой литерал.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только
// damage/compute-damage (computeDamage/mageMultiplier); core/state и
// damage/compute-damage (типы) — type-импорты. DOM/Storage/сети нет.

import type { CharacterId, CharacterState, DieInstance } from '../core/state';
import type { DamageContext, DamageResult, InstantEffect } from '../damage/compute-damage';
import { computeDamage, mageMultiplier } from '../damage/compute-damage';

/**
 * Величина тика Поджигания (§6.3): собирает горящие кости стола
 * (enchant === 'burning') и возвращает Σ граней. Пустой набор → 0 (тика нет).
 * Кости без зачарования/с другим зачарованием не участвуют; переброс снимает
 * Поджигание (story-002 clearEnchantment), поэтому переброшенная кость сюда не
 * попадает; на сброшенном столе (RECORD, story-007) горящих костей нет. Чистая
 * функция O(кости): вход не мутируется. Начальный ноль суммы — структурный
 * (faces.length - faces.length), не игровой литерал (ADR-0008).
 */
export function burnMagnitude(table: readonly DieInstance[]): number {
  const faces = table.filter((d) => d.enchant === 'burning').map((d) => d.face);
  return faces.reduce((sum, face) => sum + face, faces.length - faces.length);
}

/**
 * Мгновенные эффекты Поджигания для computeDamage (ADR-0007): величина — Σ
 * граней горящих костей (§6.3), тип огонь назначает computeDamage по таблице §4.
 * Эффекты разбиты по Магу-владельцу зачарования (enchantOwner, E19): множитель —
 * mageMultiplier её владельца (§6.2: модификаторы того Мага, чьё зачарование
 * наложено). При одном владельце эффект ровно один величиной Σ граней; при
 * повторных Магах каждый Маг умножает свой вклад. Порядок эффектов — порядок
 * первого появления владельца на столе (детерминирован). Пустой набор → пустой
 * массив. Эффекты передаются в computeDamage на единой сборке
 * (buildDamageContext) с пустой разбивкой — множители банка не применяются,
 * защиты врага действуют.
 */
export function burnInstants(
  table: readonly DieInstance[],
  party: readonly CharacterState[],
): InstantEffect[] {
  const facesByOwner = new Map<CharacterId | null, number>();
  for (const die of table) {
    if (die.enchant !== 'burning') continue;
    const prev = facesByOwner.get(die.enchantOwner);
    facesByOwner.set(die.enchantOwner, prev === undefined ? die.face : prev + die.face);
  }
  const effects: InstantEffect[] = [];
  for (const [ownerId, sum] of facesByOwner) {
    const owner = party.find((p) => p.id === ownerId) ?? null;
    effects.push({ source: 'burning', amount: sum, mageMultiplier: mageMultiplier(owner) });
  }
  return effects;
}

/**
 * Тик Поджигания R8 (§6.3/ADR-0007): computeDamage на готовом контексте с пустой
 * разбивкой и эффектами burnInstants — отдельный мгновенный огонь-урон величиной
 * Σ граней горящих костей БЕЗ множителей банка (защиты врага действуют).
 * Контекст/таблица/партия не мутируются. Поджигание сохраняется на костях до
 * переброса (R8): тик не снимает зачарование, поэтому следующий бросок тикает
 * снова, пока кость не переброшена. Оледенение с горящих костей снято ещё при
 * наложении Поджигания (замена, story-002; скалярное одно зачарование §6.3).
 * Вызывается в суб-порядке §3.2 после Рыцаря (turn-machine-004 EVALUATE_ROLL
 * шаг 5), НЕ в endTurnChain и НЕ в конце раунда; конец хода без броска → тика нет.
 * Оркестрация момента/применения к HP врага — turn-machine-004; здесь величина.
 */
export function tickBurn(
  table: readonly DieInstance[],
  party: readonly CharacterState[],
  ctx: DamageContext,
): DamageResult {
  return computeDamage({ ...ctx, breakdown: [], instant: burnInstants(table, party) });
}
