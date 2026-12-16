# Epic: Core — Damage Order

> **Layer**: Core
> **GDD**: design/gdd/damage-order.md
> **Architecture Module**: engine/damage
> **Status**: Ready
> **Stories**: 9 created (8 Logic, 1 Integration)

## Overview

Единый расчёт урона `computeDamage(ctx)` с каноническим порядком множителей и
фильтров (RULES.md §4). Модуль `engine/damage` владеет порядком групп
(пассивные→временные→ситуативные, E4), закрытым перечнем типов урона
(физический/огонь/холод/святой), Крестиком (×2 по нежити → святой),
иммунитетом/уязвимостью разновидностей, фильтром Призрачного (`ghost_threshold`
50×этаж), ситуативными множителями Стеклянного/Обсидианового (E4, раскол грань×6),
мгновенным уроном Рыцаря (E6), самоуроном нежити (E5) и входящей защитой
(`applyIncomingDamage`, internal). Превью и факт собирают контекст через ОДНУ
`buildDamageContext(state)`; превью не мутирует RunState/RNG. Числа data-driven
(`damage_types`, `ghost_threshold`, `obsidian_split_multiplier`, шкалы §7).

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0007: Порядок урона (ревизия 2026-11-20) | computeDamage — единственный расчёт; группы E4; applyIncomingDamage{state,dealt} (internal); buildDamageContext единый; splitDraw — сырая грань д6 раскола из reducer, undefined в превью; самоурон E5 из dealt; Рыцарь E6 после всех модификаторов; суб-порядок мгновенных | LOW |
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | расчёт внутри reduce; журнал — часть RunState, каждое событие раздельно с русской причиной; reject не меняет state/RNG | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | раскол Обсидианового — мировой RNG; previewDamage не потребляет RNG; ENTER_ENEMY_FACES при auto-rolls off | LOW |
| ADR-0008: Registry-конфиг | damage_types/ghost_threshold/obsidian_split_multiplier/шкалы §7 — data-driven; порядок операций — правило корректности, не балансный параметр | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-damage-order-001 | compute_damage — единственный расчёт; превью и факт с одинаковым контекстом | ADR-0007 ✅ |
| TR-damage-order-002 | Порядок групп E4: пассивные → временные → ситуативные | ADR-0007 ✅ |
| TR-damage-order-003 | База по экземплярам; прокачка только к своему экземпляру | ADR-0007/0008 ✅ |
| TR-damage-order-004 | Ровно один тип из damage_types; Стеклянный наследует тип комбинации | ADR-0007/0008 ✅ |
| TR-damage-order-005 | Оледенение/Поджигание/Электризация/Магия крови/Ледяной/Магмовый — без множителей банка; Рыцарь E6 — полная сумма со всеми множителями | ADR-0007 ✅ |
| TR-damage-order-006 | Урон комбинации → обновление банка → разрушение; стаки ×2×2 | ADR-0007 ✅ |
| TR-damage-order-007 | Раскол 1/6 seeded RNG; урон грань×6; кубик выводится | ADR-0007/0006/0008 ✅ |
| TR-damage-order-008 | ×2 по нежити в ход владельца → святой; до иммунитета/уязвимости/фильтра | ADR-0007 ✅ |
| TR-damage-order-009 | Иммунитет обнуляет экземпляр; уязвимость ×2/×5 до фильтра, включая мгновенные | ADR-0007/0008 ✅ |
| TR-damage-order-010 | ghost_threshold 50×этаж к каждому экземпляру отдельно | ADR-0007/0008 ✅ |
| TR-damage-order-011 | Самоурон = фактический урон по персонажу (модификаторы нежити да, персонажа/местности нет); физический, не святой, стакается с Шипами | ADR-0007 ✅ |
| TR-damage-order-012 | Каждое событие раздельно, включая обнулённые — с русской причиной | ADR-0002/0007 ✅ |
| TR-damage-order-013 | Превью не изменяет RunState/RNG; в Пустыне скрыто | ADR-0007 ✅ |
| TR-damage-order-014 | Входящий урон не клампится; фильтр Призрачного не к атакам врага; порядок Кетамина ÷2 — архитектура | ADR-0007 ✅ |

Untraced requirements: None.

Примечание о разделении: Бронированный/Избитый формируются как изменение HP при
генерации врага (Feature run-floors-enemies, TR-run-004/010); damage-order владеет
инвариантом «нет скрытого множителя входящего урона» и тестирует его на фикстурах
HP. Оркестрация событий RECORD/сгорание/конец хода — turn-machine; величины
зачарований/Рыцаря поставляет classes-enchantments; шкалы прокачки — Feature
combo-upgrades (здесь применяются поэкземплярно из состояния).

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Табличные тесты computeDamage проверяют каждый шаг §4 на контексте, где
  перестановка множителей даёт другой наблюдаемый результат; контроль канона
  (этаж 3, порог 150, холод 80 по Пылающему → 160; огонь 200 → 0)
- Группы E4 различимы; прокачка только к своему экземпляру; мгновенные (кроме
  Рыцаря E6) не умножаются множителями банка; Рыцарь = полная сумма × множители
- Крестик ×2 → святой до иммунитета/уязвимости/фильтра; иммунитет обнуляет;
  уязвимость ×2/×5 до фильтра (включая мгновенные); фильтр Призрачного к каждому
  экземпляру отдельно (запись/Рыцарь/закреплённое сгорание)
- Стеклянный/Обсидиановый: урон→банк→разрушение; стаки ×2×2; раскол грань×6
  (мировой RNG), кубик выводится; превью без RNG (splitDraw undefined)
- applyIncomingDamage{state,dealt}: Кетамин ÷2 у владельца, без клампинга,
  самоурон E5 из dealt (физический, не святой, стакается с Шипами)
- Журнал: каждое событие раздельно, включая обнулённые — с русской причиной;
  превью не мутирует RunState/RNG
- Все Logic и Integration stories have passing test files in `tests/`
- Все Visual/Feel и UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (для этого эпика не ожидаются — чистый engine; UI-скрытие Пустыни — Presentation)

## Next Step

Run `/create-stories damage-order` to break this epic into implementable stories.

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [computeDamage — конвейер, база по экземплярам, типы](story-001-compute-damage-core.md) | Logic | Complete | ADR-0007/0008 |
| 002 | [Порядок групп множителей E4 и Пиво у использовавшего](story-002-multiplier-groups.md) | Logic | Complete | ADR-0007 |
| 003 | [Крестик, святой урон, иммунитет и уязвимость](story-003-cross-immunity-vulnerability.md) | Logic | Complete | ADR-0007/0008 |
| 004 | [Фильтр Призрачного — порог к каждому экземпляру](story-004-ghost-filter.md) | Logic | Complete | ADR-0007/0008 |
| 005 | [Стеклянный и Обсидиановый — ситуативные множители, стаки, раскол](story-005-situational-dice.md) | Logic | Complete | ADR-0007/0006/0008 |
| 006 | [Мгновенный урон Рыцаря E6 и эффекты без множителей банка](story-006-knight-instant.md) | Logic | Complete | ADR-0007 |
| 007 | [Входящий урон — applyIncomingDamage, Кетамин, самоурон нежити E5](story-007-incoming-damage.md) | Logic | Complete | ADR-0007 |
| 008 | [Превью записи — buildDamageContext, без мутации, Пустыня](story-008-preview-damage.md) | Logic | Complete | ADR-0007 |
| 009 | [Журнал урона — раздельные события и обнулённые с причиной](story-009-damage-journal.md) | Integration | Complete | ADR-0002/0007 |

> **QA Review (QL-STORY-READY)**: ADEQUATE 2026-11-24 (inline-оценка тестируемости;
> табличные тесты на различимом контексте + мутационная проверка чувствительности;
> тест-кейсы встроены в stories). Порядок: 001 → {002, 003, 004, 005, 006};
> 001 → 007; {001, 005} → 008; 001 → 009. Кросс-эпик: величины зачарований/Рыцаря —
> classes-enchantments; события RECORD/сгорание/конец хода — turn-machine; шкалы —
> Feature combo-upgrades; генерация HP врага — Feature run.