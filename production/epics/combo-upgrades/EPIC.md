# Epic: Feature — Combo Upgrades

> **Layer**: Feature
> **GDD**: design/gdd/combo-upgrades.md
> **Architecture Module**: engine/upgrades
> **Status**: Ready
> **Stories**: 5 created (2 Logic, 3 Integration)

## Overview

Семь независимых шкал прокачки комбинаций (Сет/Каре/Роял/Малый стрит/Большой
стрит/Единицы/Пятёрки) по RULES.md §7 и §9.3 и их поэкземплярное применение к
урону. Модуль `engine/upgrades` владеет: хранением уровней в `RunState.upgrades`
(общие для партии, сериализуемы), отображением `upgrade_level → multiplier` из
реестра (`tables.upgrade_multipliers`, derived_from §7: 1→×2, 2→×3, 3→×4,
4→×5, 5→×10; уровень 0 = ×1, отсутствие записи = базовое состояние), примитивом
повышения `applyUpgrade` (отклонение превышения предела/неизвестного типа с
русской причиной, остальные шкалы неизменны) и предикатами предела E21
(максимизированная ветка некликабельна; при всех шкалах на пределе доступно
только восполнение здоровья). **Что оркестрирует Core**: выдача уровня происходит
только через посещение Костра/Лагеря (`NODE_ACTION` event='rest' — Feature
rewards-events вызывает `applyUpgrade`); применение множителя к экземплярам —
`computeDamage` (damage-order, TR-damage-order-003 реализован: прокачка только к
своему экземпляру); снимок закрепления при сгорании (E14) — turn-machine
(LOCK/RECORD/sгорание §3.4–§3.5); сброс уровней при `NEW_RUN` — foundation-replay
(004, TR-combo-007 регрессия здесь). Кликабельность в UI — Presentation (ADR-0011).

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | уровни — часть RunState; изменения только через Action/reduce; отклонение — прежнее состояние + русская `rejected`; (state, action) детерминирован | LOW |
| ADR-0007: Порядок урона (ревизия 2026-11-20) | множители §7 — пассивная группа порядка E4 (пассивные → временные → ситуативные), поэкземплярно; превью/факт через одну `buildDamageContext`; мгновенные эффекты не умножаются шкалами | LOW |
| ADR-0008: Registry-конфиг (вариант A) | таблица §7 data-driven: `tables.upgrade_multipliers` уже в реестре и сверяется CI (`registry_tables_sync`); хардкод шкал запрещён | LOW |
| ADR-0010: Replay/персистентность (ревизия 2026-11-20) | уровни сериализуемы в RunState; `NEW_RUN` очищает их вместе с прогрессом (§5.4); replay воспроизводит прокачку по журналу | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-combo-001 | 7 независимых шкал; upgrade_level→multiplier из §7 | ADR-0008 ✅ |
| TR-combo-002 | Уровни в состоянии забега, общие; повтор класса не создаёт шкал | ADR-0002/0010 ✅ |
| TR-combo-003 | Повышение не меняет базовые очки банка; превью отражает новый уровень | ADR-0002 ✅ |
| TR-combo-004 | Превышение отклоняется; максимизированная ветка некликабельна (E21) | ADR-0002/0007 ✅ |
| TR-combo-005 | Отсутствие записи = базовое состояние | ADR-0008 ✅ |
| TR-combo-006 | Закреп снимок при сгорании получает поэкземплярные множители (E14) | ADR-0002/0007 ✅ |
| TR-combo-007 | Полный сброс очищает уровни (§5.4) | ADR-0010 ✅ |

Untraced requirements: None.

Примечание о разделении: выдача уровня на Костре/Лагере — ownership rewards-events
(TR-rewards-007), здесь — примитив `applyUpgrade` и предикаты предела;
поэкземплярное умножение в `computeDamage` уже реализовано damage-order
(TR-damage-order-003) — stories 002/003 доводят табличные проверки со стороны
модуля upgrades и сценарии «уровень изменился после оценки броска»; UI-состояние
«некликабельна» — предикат движка (story 004), отображение — Presentation.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- All acceptance criteria from `design/gdd/combo-upgrades.md` are verified
- Табличный тест каждого типа комбинации и каждого уровня §7 проверяет множитель
  только своего экземпляра и неизменность остальных вкладов; групповые шкалы для
  сетов/каре из 1/5 отделены от одиночных граней
- Превышение предела/неизвестный тип отклоняются с русской причиной, state/RNG/
  журнал не меняются; E21-предикаты (некликабельная ветка, «только лечение»)
  вычисляются движком
- Закрепление/повторное закрепление (Карандаш) и сгорание используют обновлённый
  снимок с поэкземплярными множителями; повышение уровня после оценки не меняет
  банк/разбивку, но меняет превью `compute_damage` без повторного броска
- `NEW_RUN`/полная гибель: новый забег не наследует уровни
- Все Logic и Integration stories have passing test files in `tests/`
- All Visual/Feel and UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (для этого эпика не ожидаются — чистый engine; кликабельность UI — Presentation)

## Next Step

Stories созданы (см. таблицу). Начать: `/story-readiness production/epics/combo-upgrades/story-001-upgrade-scales.md` → `/dev-story`.
Зависимости от Core выполнены (damage-order/turn-machine Complete).

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [Шкалы §7: состояние, реестр, applyUpgrade-семантика](story-001-upgrade-scales.md) | Logic | Complete | ADR-0008/0002 |
| 002 | [Поэкземплярные множители §7 в compute_damage (группа/одиночные)](story-002-instance-multipliers.md) | Integration | Complete | ADR-0007/0008 |
| 003 | [Повышение без переброса: банк, превью, снимок E14 при сгорании](story-003-preview-and-lock-snapshot.md) | Integration | Ready | ADR-0002/0007 |
| 004 | [E21 предел: отклонения и предикаты некликабельной ветки](story-004-cap-predicates.md) | Logic | Complete | ADR-0002 |
| 005 | [Общие шкалы забега и сброс при NEW_RUN](story-005-shared-and-reset.md) | Integration | Ready | ADR-0002/0010 |

> **QA Review (QL-STORY-READY)**: ADEQUATE 2026-12-09 (inline-оценка — Lean mode;
> табличные/сценарные Given/When/Then встроены в stories; мутационные проверки
> границ шкал и отклонений). Порядок: 001 → {002, 003, 004}; {001, 004} → 005.
> Кросс-Feature: выдача уровней — rewards-005 (rest через applyUpgrade);
> снимок закрепления — turn-machine-006/008 (Complete), consumption —
> damage-order-003 (Complete).
