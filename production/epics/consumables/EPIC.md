# Epic: Feature — Consumables

> **Layer**: Feature
> **GDD**: design/gdd/consumables.md
> **Architecture Module**: engine/consumables
> **Status**: Ready
> **Stories**: 8 created (5 Logic, 3 Integration)

## Overview

Шесть расходников RULES.md §11 и их эффекты/границы: Кофе (дополнительный ход
сразу, стакуется — E17), Дротик (д20 физический, временный кубик — E3), Пончик
(+10 без потолка), Жвачка (выбор грани до броска, как переброс, снимает
зачарование — E9), Пиво (×2 у использовавшего на 1 ход, не стакается; 2 подряд
→ «В говно» пропуск хода; на этаже блокирует Кетамин — E18), Кетамин (÷2
входящего весь бой). Модуль `engine/consumables` владеет `useConsumable`,
`beerActive`, `ketamineGuard`, `coffeeQueue`. **Что оркестрирует Core**:
`USE_CONSUMABLE`/`GUM_FACE` — типы union с фазовыми гейтами (Foundation-каркас;
сейчас journal-заглушка в reducer — наполнение здесь); окно собственного хода,
исполнение доп. хода — turn-machine (очередь `coffeeQueue` в схеме, инициатива
turn-011 Complete); ×2 Пива — этап временных множителей `computeDamage`
(beer_characters контекста; сборщик инициализирует undefined — наполнение
здесь); ÷2 Кетамина — порядок `applyIncomingDamage` (damage-014, Core-контракт);
граница этажа флага Пива — `floorFlags.beerUsed` (схема Complete, сброс — run);
запрет Жвачки на Каменном — dice-types (E2).

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0002: Детерминированный reducer (ревизии) | USE_CONSUMABLE/GUM_FACE фазы ('roll','accepted','choice'); списание предмета — переход reducer; reject без последствий | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | Дротик (д20) — мировой поток; Жвачка/Выбор — не RNG; режимные равенства сохранаются | LOW |
| ADR-0007: Порядок урона (ревизия 2026-11-20) | Пиво — временная группа computeDamage (beer_multiplier реестра); Дротик — отдельный physical-экземпляр через immunity/vulnerability/ghost; Кетамин ÷2 — входящий урон владельца (ketamine_divisor), до вычитания HP, без клампинга | LOW |
| ADR-0008: Registry-конфиг (вариант A) | beer_multiplier/ketamine_divisor — в tables.damage_multipliers; Пончик 10 / Дротик д20 — prerequisite `tables.consumables` (derived_from §11) + CI-сверка | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-consumables-001 | Личные одноразовые; свой ход; списание у владельца; повтор отклоняется | ADR-0002/0007 ✅ |
| TR-consumables-002 | Флаг per-персонаж, 1 ход, не стакается; ×2 у использовавшего; временная группа compute_damage | ADR-0002/0007 ✅ |
| TR-consumables-003 | Факт употребления в границах этажа отдельно от длительности — предикат Кетамина | ADR-0008/0002 ✅ |
| TR-consumables-004 | 2 Пива подряд за бой → дебафф-пропуск хода | ADR-0002 (+Presentation-проекция) ✅ |
| TR-consumables-005 | ÷2 входящий урон владельца весь бой; Пиво на этаже отключает/расходует без эффекта | ADR-0002/0007 ✅ |
| TR-consumables-006 | Выбор до броска; как переброс; зачарование сбрасывается; 1 бросок; Каменный нельзя | ADR-0002/0007 ✅ |
| TR-consumables-007 | Физический урон seeded RNG через §4; временный кубик исчезает | ADR-0002/0006/0007 ✅ |
| TR-consumables-008 | Пончик +HP без потолка; Кофе доп. ход очередью, мёртвого не воскрешает | ADR-0002/0007 ✅ |

Untraced requirements: None.

Примечание о разделении: «В говно» — `DebuffId 'drunk'` (схема Complete) +
пропуск хода через инициативу (turn-machine-011); исполнение доп. хода Кофе —
turn (очередь уже в RunState), здесь — enqueue при использовании; флаги Пива —
per-персонаж 1 ход (состояние персонажа/боя) + этаж-факт `floorFlags.beerUsed`
(сброс на границе этажа — run-переход); Жвачка×Каменный — d-008 (dice-types
владеет запретом, здесь — интеграция reject).

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Все acceptance criteria from `design/gdd/consumables.md` are verified
- Списание только у владельца в своём ходу; повтор экземпляра — reject; предметы
  других не затронуты
- Кофе: доп. ход сразу после текущего, враг в промежутке не ходит (шаг 2 не
  исполняется), стакается; мёртвого не воскрешает; инициатива остальных не
  переписана
- Пиво: ×2 только у использовавшего, только 1 ход, не стакается; мгновенные
  эффекты/банк не умножаются; 2 подряд за бой → drunk + пропуск хода
- Кетамин: ÷2 весь бой входящему владельцу (не чужому/исходящему); Пиво на этаже
  → не действует и расходуется; Пиво после активного Кетамина отключает защиту;
  смена этажа снимает блок; факт Пива отделён от длительности
- Жвачка: до броска, как переброс (зачарование сброшено), ровно 1 бросок;
  Каменный reject; Дротик: d20 physical seeded (world), через §4 полностью,
  временный (исчез, Удочкой недоступен); Пончик: +10 без потолка (Латы-сверка)
- Determined/replay: одинаковые сид+использования → одинаковые HP/журнал/RNG/
  финальное состояние; equalModuloMode-режимы равны
- `tables.consumables` (пончик 10, дротик d20) в реестре с CI-сверкой
- Все Logic и Integration stories have passing test files in `tests/`
- UI — Presentation (ADR-0011, DEFERRED)

## Next Step

Stories созданы (см. таблицу). Начать: `/story-readiness production/epics/consumables/story-001-use-gate.md` → `/dev-story`.
Порядок: 001 → {002, 005}; 002 → {003, 004}; 005 → 006; {002,003} → 007; все → 008.

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [USE_CONSUMABLE: свой ход, списание у владельца, reject-семантика, tables.consumables](story-001-use-gate.md) | Logic | Ready | ADR-0002/0008 |
| 002 | [Пиво E18: per-персонаж 1 ход, ×2 временной группой, не стакается](story-002-beer-turn.md) | Logic | Ready | ADR-0007/0002 |
| 003 | [Кетамин E18: ÷2 входящий весь бой, этаж-флаг Пива, отключения](story-003-ketamine-floor.md) | Logic | Ready | ADR-0007/0008 |
| 004 | [Дебафф «В говно»: 2 Пива подряд за бой → пропуск хода](story-004-drunk-debuff.md) | Logic | Ready | ADR-0002 |
| 005 | [Жвачка E9: выбор до броска, как переброс, Каменный reject](story-005-gum-face.md) | Logic | Ready | ADR-0002 |
| 006 | [Дротик: d20 physical seeded через §4, временный кубик](story-006-dart-temp.md) | Integration | Ready | ADR-0006/0007 |
| 007 | [Пончик без потолка; Кофе: доп. ход очередью, враг не ходит, стакается](story-007-donut-coffee.md) | Integration | Ready | ADR-0002/0007 |
| 008 | [Сквозная детерминированность расходников (replay/режимы)](story-008-consumables-replay.md) | Integration | Ready | ADR-0006/0010 |

> **QA Review (QL-STORY-READY)**: ADEQUATE 2026-12-09 (inline — Lean mode;
> Given/When/Then встроены; контроль границ: «факт Пива этажа ≠ длительность ×2»
> (story 003), «Кофе не ходит враг между ходами» (007), «Каменный reject» (005×
> d-008), «Пиво только у записавшего общий банк» (002); реестровый prerequisite
> tables.consumables — вариант A, прецедент classes; мутационные проверки
> стакинга/расходования включены.)
