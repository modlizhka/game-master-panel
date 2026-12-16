# Epic: Core — Dice Scoring

> **Layer**: Core
> **GDD**: design/gdd/dice-scoring.md
> **Architecture Module**: engine/scoring
> **Status**: Complete (4/4 stories, 2026-11-24)
> **Stories**: 4 created (3 Logic, 1 Integration)

## Overview

Оценка одного завершённого броска в максимально выгодную каноническую разбивку
(RULES.md §1): сумма, типизированные экземпляры комбинаций, участвующие кости и
незачётный остаток. Модуль `engine/scoring` владеет `scoreRoll(faces)`,
`validateBreakdown(faces, b)` (предикат легальности GM_OVERRIDE) и `applyOverride`.
Оценщик ничего не знает о решении записать/перебросить и не наносит урон сам;
зачётность — свойство грани (1/5), не разбивки. Числа data-driven из реестра
(`dice_count`, `tables.combo_scores`, `tables.single_face_scores`). Покрытие ввода
(обязательства §3.3) и начисление банка в `EVALUATE_ROLL` — оркестрация
turn-machine; здесь — чистая оценка и контракт оверрайда.

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | scoreRoll — чистая функция от граней; GM_OVERRIDE — действие в окне «принят, не оценён»; замена грани (FISHING_ROD/CHEAT_FACE) инвалидирует оверрайд → авто-разбивка новых граней; журнал/replay фиксируют выбор | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | одинаковые грани → идентичный сериализуемый результат в обоих режимах; ENTER_FACES не двигает потоки; равенство modulo rng.playerRolls/mode-записей | LOW |
| ADR-0007: Порядок урона (ревизия 2026-11-20) | умножение выполняет только computeDamage; score_roll возвращает базу без множителей; экземпляры хранятся раздельно для поэкземплярной прокачки | LOW |
| ADR-0008: Registry-конфиг | dice_count/tables.combo_scores/single_face_scores — data-driven; локальных коэффициентов оценки нет | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-dice-scoring-001 | Единица оценки — один завершённый бросок целиком; частичный ввод отклоняется движком | ADR-0002 ✅ (gate реализован Foundation engine-core 008) |
| TR-dice-scoring-002 | score_roll — сериализуемая структура: сумма, типизированные экземпляры, участвующие кости, незачётный остаток | ADR-0002/0007 ✅ |
| TR-dice-scoring-003 | Экземпляры комбинаций хранятся в банке раздельно (поэкземплярная прокачка §4, §7) | ADR-0007 ✅ (структура — scoring; начисление банка — turn-machine EVALUATE_ROLL) |
| TR-dice-scoring-004 | Разбивка — алгоритм максимальной суммы §1; двойное использование кости запрещено; детерминированный приоритет при равенстве | ADR-0002/0007 ✅ |
| TR-dice-scoring-005 | Обязательства по фактическому числу костей (E1); стрит невозможен при <5; Дубль = 2 одинаковые незачётные при любом числе костей | ADR-0002/0008 ✅ (стрит/фактический набор — scoring; классификация Дубля/обязательств — turn-machine rollPolicy) |
| TR-dice-scoring-006 | Зачётность = свойство грани (1/5); GM_OVERRIDE не меняет обязательства/сгорание | ADR-0002 ✅ |
| TR-dice-scoring-007 | Окно «после принятия, до оценки»; предикат легальности разбивки; нелегальная отклоняется без изменения состояния; журнал/replay фиксируют | ADR-0002 (ревизия 2026-11-20) ✅ |
| TR-dice-scoring-008 | Разбивка/сумма скрыты до раскрытия при ЗАПИСИ/сгорании (Q9); GM_OVERRIDE недоступен | ADR-0002 ✅ (движковый предикат видимости; UI-скрытие — Presentation) |
| TR-dice-scoring-009 | Одинаковые грани → идентичный сериализуемый результат в обоих режимах | ADR-0006 ✅ |
| TR-dice-scoring-010 | dice_count из реестра; локальных коэффициентов оценки нет | ADR-0008 ✅ |

Untraced requirements: None.

Примечание о разделении: TR-001 (атомарный gate ввода) реализован Foundation
engine-core 008; TR-003 (начисление экземпляров в банк) и TR-005 (классификация
Дубля/обязательств) оркеструются turn-machine (`EVALUATE_ROLL`, `rollPolicy`).
Здесь — чистая оценка, предикат оверрайда и движковый контракт видимости Пустыни.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Табличный тест воспроизводит каждый пример RULES.md §1 (сумма/тип/состав
  экземпляров, зачётные/незачётные кости); ни одна кость не входит в два экземпляра;
  сумма очков экземпляров = возвращённой сумме; авто-разбивка не уступает любой
  допустимой по сумме и следует каноническому приоритету при равенстве
- Стрит невозможен при <5 костей (E1); бросок без зачётных → пустая разбивка/0
- validateBreakdown отклоняет нелегальные разбивки без изменения состояния;
  GM_OVERRIDE вне окна/в Пустыне отклоняется; замена грани инвалидирует оверрайд;
  отмена до оценки возвращает авто-разбивку; журнал/replay фиксируют выбор
- Одинаковые грани дают идентичный сериализуемый результат в физическом/виртуальном режимах
- Все Logic и Integration stories have passing test files in `tests/`
- Все Visual/Feel и UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (для этого эпика не ожидаются — чистый engine; UI-скрытие Пустыни — Presentation)

## Next Step

Run `/create-stories dice-scoring` to break this epic into implementable stories.

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [scoreRoll — алгоритм максимальной суммы и эталоны §1](story-001-score-roll.md) | Logic | Complete | ADR-0002/0007/0008 |
| 002 | [Усечённая рука, пустой бросок и равенство режимов](story-002-truncated-and-modes.md) | Logic | Complete | ADR-0006/0008 |
| 003 | [GM_OVERRIDE — предикат легальности, окно, инвалидация, отмена](story-003-gm-override.md) | Logic | Complete | ADR-0002 |
| 004 | [Пустыня — видимость разбивки и запрет оверрайда](story-004-desert-visibility.md) | Integration | Complete | ADR-0002 |

> **QA Review (QL-STORY-READY)**: ADEQUATE 2026-11-24 (inline-оценка тестируемости;
> все AC наблюдаемы через чистые функции/reduce; тест-кейсы встроены в stories).
> Порядок: 001 → 002; 001 → 003 → 004. Кросс-эпик: начисление банка и классификация
> обязательств — turn-machine; UI-скрытие — Presentation.