// Журнал урона — формирование русских строк событий (RULES.md §4/§3.7, TR-damage-order-012;
// story-009 эпика damage-order). Источник причин обнуления — канон design/RULES.md §4
// (иммунитет обнуляет экземпляр совпадающего типа; фильтр Призрачного обнуляет итог ниже
// порога коэффициент×этаж) и GDD design/gdd/damage-order.md (нулевые события журналируются).
// ADR-0001 (строки русские, формирует engine), ADR-0002 (журнал — часть RunState, reject не
// логируется), ADR-0007 (computeDamage — единственный расчёт, поэкземплярные итоги/причины),
// ADR-0010 (структурно-разделяемый журнал, append O(чанк), инкрементальная хеш-цепочка).
//
// SCOPE story-009: здесь ТОЛЬКО формирование событий (GameEvent) из готовых величин/итогов.
// Оркестрация вызовов appendEvent (запись/сгорание/конец хода) — turn-machine-007/008/009;
// структурный журнал (appendEvent/хеш-цепочка) — Foundation engine-core 004 (core/journal.ts,
// потребление, не дублирование). Величины/причины обнуления поставляет computeDamage
// (DamageResult.instances[].zeroReason) и applyIncomingDamage (dealt) — stories 001–007.
//
// Инварианты:
// - Каждое событие урона — отдельная запись (не одна сумма): поэкземплярные итоги записи,
//   закреплённого сгорания, мгновенных (Рыцарь/Оледенение/Поджигание/Электризация/Ледяной/
//   Магмовый/Обсидиановый/Дротик), а также атака врага, Шипы, самоурон нежити — раздельно.
// - Обнулённые иммунитетом/фильтром Призрачного экземпляры НЕ исчезают: отдельная запись с
//   русской причиной (тип иммунитета в дательном падеже; порог Призрачного и величина).
// - Нулевые события НЕ пропускаются: сгорание с пустой закреплённой частью (locked=0) и
//   самоурон нежити величиной 0 журналируются явной записью «урон 0».
// - Строки русские человекочитаемые (ADR-0001); параметры — только string/number/boolean
//   (контракт GameEvent/core/journal.validateEvent).Reject-причины в журнал не формируются.
// - Чистые функции: не мутируют вход (DamageResult/EnemyContext), не читают RNG/часы/DOM;
//   одинаковый вход → идентичный сериализуемый GameEvent (ADR-0002). Игровые числа не
//   хардкодятся (ADR-0008): порог Призрачного —
//   registry.tables.damage_multipliers.ghost_threshold_per_floor × этаж.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только data/registry;
// compute-damage/core/journal/core/state — только типы (стираются). DOM/Storage/сети нет.

import type { CharacterId } from '../core/state';
import type { GameEvent } from '../core/journal';
import type { DamageType } from '../data/registry';
import { registry } from '../data/registry';
import type {
  DamageInstanceResult,
  DamageResult,
  EnemyContext,
} from './compute-damage';

/**
 * Коэффициент порога Призрачного на этаж (§4/§8.3): порог = коэффициент × этаж.
 * Поле реестра tables.damage_multipliers.ghost_threshold_per_floor — единый канал со
 * значением compute-damage (журнал обязан печатать тот же порог, что применён к факту);
 * formulas.ghost_threshold — метаданные формулы, значением не адресуется (ADR-0008).
 */
const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;

/** Русские названия типов урона (именительный падеж) для строки итога. */
const TYPE_RU: Readonly<Record<DamageType, string>> = {
  physical: 'физический',
  fire: 'огонь',
  cold: 'холод',
  holy: 'святой',
};

/**
 * Русские названия типов урона в дательном падеже для причины иммунитета
 * («иммунитет к огню»). Закрытый перечень damage_types (§4), не произвольные строки.
 */
const TYPE_DATIVE: Readonly<Record<DamageType, string>> = {
  physical: 'физическому',
  fire: 'огню',
  cold: 'холоду',
  holy: 'святому',
};

/**
 * Человекочитаемая метка источника экземпляра для строки итога. Запись (банк) —
 * «Запись»; ситуативный Стеклянный (origin instant, source record, situationalDie) —
 * «Стеклянный»; прочие мгновенные — по таблице §4. Магия крови (blood) computeDamage
 * не создаёт как урон по врагу (лечение), но union замкнут — метка присутствует для
 * исчерпываемости. Обсидиановый раскол (splitsDie) помечается отдельно.
 */
function sourceLabel(inst: DamageInstanceResult): string {
  if (inst.origin === 'record') return 'Запись';
  switch (inst.source) {
    case 'record': return 'Стеклянный';
    case 'knight': return 'Рыцарь';
    case 'burning': return 'Поджигание';
    case 'frozen': return 'Оледенение';
    case 'electrified': return 'Электризация';
    case 'ice': return 'Ледяной';
    case 'magma': return 'Магмовый';
    case 'obsidian': return inst.splitsDie === true ? 'Обсидиановый (раскол)' : 'Обсидиановый';
    case 'dart': return 'Дротик';
    case 'blood': return 'Магия крови';
    default: {
      const exhaustive: never = inst.source;
      return exhaustive;
    }
  }
}

/**
 * Строка причины обнуления экземпляра (RULES.md §4). Иммунитет — «Урон обнулён:
 * иммунитет к <тип>» (тип в дательном падеже). Фильтр Призрачного — «Урон обнулён:
 * порог Призрачного <порог>, величина <величина>»: порог = коэффициент×этаж,
 * величина — база экземпляра до конвейера (inst.base), т.е. удар, который исчез.
 * Причина уже зафиксирована computeDamage (первое обнуление); здесь только текст.
 */
function zeroReasonText(inst: DamageInstanceResult, enemy: EnemyContext): string {
  if (inst.zeroReason === 'immune') {
    return `Урон обнулён: иммунитет к ${TYPE_DATIVE[inst.type]}`;
  }
  const threshold = GHOST_BASE * enemy.floor;
  return `Урон обнулён: порог Призрачного ${threshold}, величина ${inst.base}`;
}

/**
 * Формирует одно событие поэкземплярного итога. Обнулённый экземпляр (zeroReason
 * immune/ghost) сохраняется отдельной записью с русской причиной; ненулевой — строка
 * «<метка>: урон <amount> (<тип>)». kind='burn' метит закреплённое сгорание. Параметры
 * несут source/тип/базу/итог/причину (и порог для ghost) для панели/replay; только
 * string/number/boolean (контракт GameEvent). Вход не мутируется.
 */
function instanceEvent(
  inst: DamageInstanceResult,
  enemy: EnemyContext,
  kind: 'record' | 'burn',
): GameEvent {
  const params: Record<string, string | number | boolean> = {
    source: inst.source,
    damageType: inst.type,
    base: inst.base,
    amount: inst.amount,
  };
  let text: string;
  if (inst.zeroReason !== null) {
    text = zeroReasonText(inst, enemy);
    params.zeroReason = inst.zeroReason;
    if (inst.zeroReason === 'ghost') params.threshold = GHOST_BASE * enemy.floor;
  } else if (kind === 'burn') {
    text = `Сгорание: закреплённый урон ${inst.amount} (${TYPE_RU[inst.type]})`;
  } else {
    text = `${sourceLabel(inst)}: урон ${inst.amount} (${TYPE_RU[inst.type]})`;
  }
  if (inst.situationalDie !== undefined) params.situationalDie = inst.situationalDie;
  if (inst.breaksDie === true) params.breaksDie = true;
  if (inst.splitsDie === true) params.splitsDie = true;
  const type = kind === 'burn'
    ? 'damage-burn'
    : (inst.origin === 'record' ? 'damage-record' : 'damage-instant');
  return { type, text, params };
}

/**
 * События урона ЗАПИСИ (банк): по экземпляру разбивки — отдельная запись, включая
 * обнулённые иммунитетом/фильтром (с русской причиной). Не одна сумма total. Величины
 * и причины — из computeDamage (DamageResult); оркестрация appendEvent — turn-machine-007.
 */
export function recordDamageEvents(result: DamageResult, enemy: EnemyContext): GameEvent[] {
  const out: GameEvent[] = [];
  for (const inst of result.instances) out.push(instanceEvent(inst, enemy, 'record'));
  return out;
}

/**
 * События закреплённого урона СГОРАНИЯ (lockedBreakdown прогнан computeDamage): по
 * экземпляру — отдельная запись «Сгорание: закреплённый урон …», обнулённые — с причиной.
 * Вызывается только при locked > 0; пустая закреплённая часть — emptyBurnEvent/burnEvents.
 */
export function burnDamageEvents(result: DamageResult, enemy: EnemyContext): GameEvent[] {
  const out: GameEvent[] = [];
  for (const inst of result.instances) out.push(instanceEvent(inst, enemy, 'burn'));
  return out;
}

/**
 * Нулевое событие сгорания с пустой закреплённой частью (locked=0): урон 0 не исчезает
 * бесследно (GDD edge case). Точная русская строка канона story-009. Не пропускается.
 */
export function emptyBurnEvent(): GameEvent {
  return {
    type: 'damage-burn',
    text: 'Сгорание: закреплённая часть пуста, урон 0',
    params: { amount: 0 },
  };
}

/**
 * События сгорания по закреплённой части: locked=0 → единственная нулевая запись
 * emptyBurnEvent (не пропускается); locked>0 → поэкземплярные итоги burnDamageEvents
 * (result — computeDamage по lockedBreakdown, поставленный оркестрацией turn-machine-008).
 */
export function burnEvents(locked: number, result: DamageResult, enemy: EnemyContext): GameEvent[] {
  if (locked === 0) return [emptyBurnEvent()];
  return burnDamageEvents(result, enemy);
}

/**
 * Событие атаки врага по персонажу (§3.7 шаг 2): отдельная запись, не часть урона записи.
 * dealt — фактическая величина после Кетамина (applyIncomingDamage, story-007); фильтр
 * Призрачного к атакам врага не применяется. Нулевой dealt также журналируется.
 */
export function enemyAttackEvent(target: CharacterId, dealt: number): GameEvent {
  return {
    type: 'enemy-attack',
    text: `Атака врага: урон ${dealt} по персонажу ${target}`,
    params: { target, amount: dealt },
  };
}

/**
 * Событие ответного урона Шипастого врага (§3.7 шаг 3): отдельная запись, не часть атаки.
 * dealt — фактическая величина (applyIncomingDamage). Нулевой dealt также журналируется.
 */
export function thornsEvent(target: CharacterId, dealt: number): GameEvent {
  return {
    type: 'thorns',
    text: `Шипы: ответный урон ${dealt} по персонажу ${target}`,
    params: { target, amount: dealt },
  };
}

/**
 * Событие самоурона нежити E5 (§3.7 шаг 3, Крестик): отдельный экземпляр, физический,
 * не святой, стакается с Шипами. amount — фактический урон по персонажу (dealt). Величина 0
 * не исчезает бесследно: точная строка «Самоурон нежити: 0» (канон story-009).
 */
export function undeadSelfDamageEvent(amount: number): GameEvent {
  return {
    type: 'undead-self-damage',
    text: `Самоурон нежити: ${amount}`,
    params: { amount },
  };
}
