// Предикат видимости Пустыни — desertVisibility (RULES.md §8.4, Q9/E22;
// TR-dice-scoring-008 / TR-ux-012; story-004 эпика dice-scoring). Источник —
// канон design/RULES.md §8.4 («Пустыня (E22)») и design/ux/master-panel.md
// (блок «Стол и банк», границы скрытия E22). ADR-0002 (детерминизм/чистота).
//
// Контракт:
// - Чистая функция от RunState: не мутирует state/RNG, не читает часы/DOM;
//   одинаковый state → одинаковый результат (ADR-0002). Сложность O(1) —
//   читает только battle.location и флаг раскрытия desertRevealed.
// - Возвращает СОСТОЯНИЕ ВИДИМОСТИ для UI (булевы флаги), а не сами значения
//   граней/очков. UI читает предикат и рендерит скрытие сам (Presentation,
//   TR-ux-012); второй реализации механики скрытия в UI быть не должно
//   (control-manifest). Расчёт (scoreRoll/computeDamage) видимость не меняет:
//   в Пустыне те же грани → та же сумма/разбивка (AC-4), скрытие — только показ.
// - Скрытие до раскрытия: грани/сумма/разбивка/превью/закреплённая часть скрыты,
//   пока Пустыня не раскрыта. Раскрытие — при ЗАПИСИ (RECORD, §3.4) и при
//   сгорании (§3.5): флаг desertRevealed устанавливает оркестрация
//   turn-machine-007/008; здесь — контракт поля и предикат. После раскрытия
//   группа «до раскрытия» становится видимой.
// - Границы E22: зачётность костей (какие можно перебросить), остаток закреплений
//   и фактический HP врага видны всегда; грани атаки врага скрыты в Пустыне
//   (E22 — отдельная граница, не открывается раскрытием броска игрока);
//   GM_OVERRIDE в Пустыне недоступен (грани скрыты) — gate reducer applyGmOverride.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): только type-импорт
// соседнего модуля engine (core/state); DOM/Storage/сети/сторонних библиотек нет.

import type { RunState } from '../core/state';

/**
 * Состояние видимости полей панели в Пустыне (RULES.md §8.4, E22) — выход
 * desertVisibility(state). Булевы флаги для UI: true — поле показывается,
 * false — скрывается. Значения граней/очков предикат не возвращает и не меняет.
 */
export interface DesertVisibility {
  /** Грани костей стола игрока видны (в Пустыне скрыты до раскрытия). */
  readonly facesVisible: boolean;
  /** Разбивка броска/банка (авто или оверрайд) видна (до раскрытия скрыта). */
  readonly breakdownVisible: boolean;
  /** Сумма очков броска/банка видна (до раскрытия скрыта). */
  readonly totalVisible: boolean;
  /** Закреплённая часть банка видна (E22: до раскрытия скрыта). */
  readonly lockedVisible: boolean;
  /** Превью записи RECORD и живое превью ввода видимы (до раскрытия скрыты). */
  readonly previewVisible: boolean;
  /** Грани атаки врага видны (E22: в Пустыне скрыты, раскрытием броска не открываются). */
  readonly enemyAttackFacesVisible: boolean;
  /** Зачётность костей — какие можно перебросить — видна всегда (E22). */
  readonly scoringVisible: boolean;
  /** Остаток закреплений (заряды) виден всегда (E22). */
  readonly locksRemainingVisible: boolean;
  /** Фактический HP врага виден всегда, не замораживается (§8.4, Маг). */
  readonly enemyHpVisible: boolean;
  /** GM_OVERRIDE доступен (в Пустыне отключён с причиной: грани скрыты, §8.4). */
  readonly gmOverrideEnabled: boolean;
}

/**
 * Вычисляет состояние видимости полей панели из локации и флага раскрытия
 * (RULES.md §8.4, Q9/E22). Чистая O(1)-функция: читает battle.location и
 * desertRevealed, не мутирует state/RNG. Вне Пустыни (и при отсутствии боя)
 * всё видимо; в Пустыне группа «грани/сумма/разбивка/превью/закреплённая часть»
 * скрыта до раскрытия (desertRevealed=true при ЗАПИСИ/сгорании), зачётность/
 * остаток закреплений/фактический HP врага видны всегда, грани атаки врага
 * скрыты, GM_OVERRIDE отключён. Расчёт оценки видимость не меняет (AC-4).
 */
export function desertVisibility(state: RunState): DesertVisibility {
  const desert = state.battle?.location === 'desert';
  const revealed = state.desertRevealed === true;
  // Группа «до раскрытия»: скрыта в Пустыне, пока флаг раскрытия не установлен.
  const hiddenUntilReveal = desert && !revealed;
  return {
    facesVisible: !hiddenUntilReveal,
    breakdownVisible: !hiddenUntilReveal,
    totalVisible: !hiddenUntilReveal,
    lockedVisible: !hiddenUntilReveal,
    previewVisible: !hiddenUntilReveal,
    // E22: грани атаки врага скрыты в Пустыне (отдельная граница скрытия).
    enemyAttackFacesVisible: !desert,
    // E22: зачётность/остаток закреплений/фактический HP врага видны всегда.
    scoringVisible: true,
    locksRemainingVisible: true,
    enemyHpVisible: true,
    // §8.4: GM_OVERRIDE в Пустыне недоступен (грани скрыты) — gate reducer.
    gmOverrideEnabled: !desert,
  };
}