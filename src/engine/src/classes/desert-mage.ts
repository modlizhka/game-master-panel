// Пустыня и Маг — видимость величины мгновенного урона в журнале (RULES.md §8.4,
// Q9 «Пустыня и Маг»; TR-classes-009; story-008 эпика classes-enchantments).
// Источник — канон design/RULES.md §8.4 («Мгновенный урон применяется к
// фактическому HP сразу (§6.3), но его величина скрыта до раскрытия») и
// design/ux/master-panel.md (блок «Пустыня (E22)»). ADR-0002 (детерминизм/чистота).
//
// Контракт:
// - Наложение зачарования на скрытую грань РАЗРЕШЕНО (§8.4): gate допустимости
//   enchantRejection (classes/enchantment, story-002/006) по локации desert не
//   отказывает; ENCHANT проходит по фактической грани в состоянии (DieInstance.face
//   есть всегда, скрытие — только показ). Грань Магу не показывается ни при
//   выборе, ни после — desertVisibility.facesVisible (dice-scoring-004).
// - Мгновенный урон Оледенения применяется к фактическому HP врага сразу при
//   наложении (computeDamage instant → reducer HP, story-002); его ВЕЛИЧИНА в
//   журнале скрыта до раскрытия. Раскрытие — при ЗАПИСИ (RECORD, §3.4) и при
//   сгорании (§3.5): флаг desertRevealed устанавливает оркестрация
//   turn-machine-007/008; здесь — контракт предиката на состоянии/флаге.
// - Предикат — ЕДИНЫЙ источник границы скрытия величины: композиция
//   desertVisibility (scoring/visibility, dice-scoring-004), второй реализации
//   скрытия в UI нет (control-manifest). Величина остаётся в журнале
//   (GameEvent.params.amount, replay/hash-цепочка не меняются); UI скрывает
//   показ по предикату (Presentation, TR-ux-012).
// - HP врага фактический ВСЕГДА, не замораживается (отклонено Q9): предикат
//   видимости HP — desertVisibility.enemyHpVisible (true всегда); этот модуль
//   HP не скрывает и не меняет. Расчёт урона видимость не меняет: в Пустыне те
//   же грани → тот же итог/разбивка (computeDamage/buildDamageContext без
//   зависимости от локации).
// - Чистая функция от RunState: не мутирует state/RNG, не читает часы/DOM;
//   одинаковый state → одинаковый результат (ADR-0002). Сложность O(1) —
//   desertVisibility читает только battle.location и desertRevealed.
// - Игровых числовых литералов модуль не вводит (ADR-0008, hardcode guard):
//   величина — из состояния/журнала, граница — из предиката видимости.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): runtime-импорт только
// scoring/visibility; core/state — type-импорт (стирается). DOM/Storage/сети/
// сторонних библиотек нет.

import type { RunState } from '../core/state';
import { desertVisibility } from '../scoring/visibility';

/**
 * Видна ли величина мгновенного урона зачарования (Оледенение) в журнале
 * (RULES.md §8.4, Q9 «Пустыня и Маг»). true — величина показывается; false —
 * скрывается до раскрытия. Вне Пустыни видна всегда; в Пустыне скрыта, пока
 * desertRevealed не установлен (ЗАПИСЬ §3.4 / сгорание §3.5, оркестрация
 * turn-machine-007/008), после раскрытия — видна. Граница скрытия — единая:
 * композиция desertVisibility (группа «до раскрытия»), не вторая реализация.
 * HP врага предикат не скрывает (enemyHpVisible=true всегда, Q9 отклонено):
 * скрывается только величина мгновенного урона, не HP. Чистая O(1)-функция:
 * вход не мутируется, RNG/часы/DOM не читаются.
 */
export function instantDamageVisible(state: RunState): boolean {
  return desertVisibility(state).breakdownVisible;
}
