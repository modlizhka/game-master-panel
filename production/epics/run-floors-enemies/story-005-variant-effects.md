# Story 005: Боевые эффекты разновидностей: иммунитет/уязвимость/фильтр/Шипы

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: тесты иммунитетов/уязвимостей §8.3 проверяют шаги порядка §4 по типам урона, включая контроль канона: этаж 3, порог 150, холод 80 по Пылающему → 160; огонь 200 по Пылающему → 0; тест Призрачного использует ghost_threshold для каждого события отдельно; Бронированный/Избитый — отсутствие доп. модификатора входящего)
**Requirement**: `TR-run-005`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007 (ревизия 2026-11-20) + ADR-0008
**ADR Decision Summary**: иммунитет обнуляет весь экземпляр совпадающего типа; уязвимость умножает итог экземпляра до фильтра Призрачного; шаги фиксированы между Крестиком и фильтром; `ghost_threshold` (50×этаж) — к каждому событию отдельно; типы — закрытый перечень `damage_types` (физический/огонь/холод/святой); facts burning/frozen/ghost_variant — в реестре.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Механика порядка уже в compute-damage (damage-order-008..011, Complete); story наполняет сторону врага: контекст разновидности из врага + элементальная атака Пылающего/Замороженного (+д6×этаж = сумма кубиков, §8.3) в шаге 2 и Шипастого (шаг 3).

**Control Manifest Rules (this layer)**:
- Required: этапы §4: база по экземплярам → пассивные → временные → ситуативные → Крестик → immunity → vulnerability → ghost filter; данные — flags врага из реестра.
- Forbidden: «универсальная таблица сопротивлений»; фильтр Призрачного к атакам врага по персонажу; округления.
- Guardrail: computeDamage ≤ 5 мс.

---

## Acceptance Criteria

*From GDD + RULES.md §4/§8.3, scoped to this story:*

- [ ] AC-1: Пылающий: входящий огонь → 0 (весь экземпляр), холод → ×2 до фильтра Призрачного; Замороженный — зеркально (огонь ×2, холод 0); контроль канона: холод 80 по Пылающему → 160; огонь 200 → 0.
- [ ] AC-2: Пылающий/Замороженный атакуют дополнительным элементарным бонусом «+д6 × этаж» = сумма `этаж` кубиков д6 огнём/холодом (step 2 §3.7, мировой RNG), тип по таблице §4.
- [ ] AC-3: Шипастый: ответный урон д6×этаж (сумма кубиков) на шаге 3 §3.7 при любом нанесённом персонажу уроне (включая Р6-пропуск атаки врага — Шипы наносятся); временный бросок (story 004).
- [ ] AC-4: Призрачный: каждый экземпляр урона с итогом < ghost_threshold(50×этаж) обнуляется отдельно; святой ×5 уязвимость (Гомункул/Драугр + Призрачный достижим); ghost_threshold к каждому событию отдельно, не к сумме.
- [ ] AC-5: Бронированный/Избитый: только HP-эффекты (story 001); тест подтверждает отсутствие дополнительных модификаторов входящего урона (одинаковые computeDamage при одном HP).
- [ ] AC-6: Фазы применения: immunity/vulnerability/ghost — только к урону ПО врагу; к атакам врага по персонажу — нет (control-manifest Core, регрессия).

---

## Implementation Notes

*Derived from ADR-0007/0008 + §8.3:*

- Подключить flags врага к контексту computeDamage: `EnemyContext.variant` (re-export facts registry: burning/frozen/ghost_variant — значения множителей уже `tables.damage_multipliers.vulnerability_multiplier/holy_multiplier/ghost_threshold_per_floor`).
- Элементальная атака и Шипы — в сборке шага 2/3 endTurnChain: контекст `attackModifiers` уже есть в endTurnChain options (reducer.ts 1310–1312); суммарный d6×этаж бросается мировым потоком (seeded), тип фиксируется.
- Проверить «святой ×5 достижим»: Крестик-святой экземпляр проходит vulnerability(holy,×5) до ghost filter (порядок damage-009 Complete) — сквозной тест.
- Тесты: `tests/integration/engine/variant-effects.test.ts`.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: генерация/HP-варианты.
- artifacts-006: Крестик-владение/ход (само удвоение — damage, Complete).
- turn-machine-009: структура шагов 2/3 (Complete) — здесь наполнение вариантов.
- Локации — stories 006–009.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: immunity/vulnerability по типу
  - Given: враг Пылающий, hp 1000 (этаж не важен); затем Замороженный
  - When: computeDamage: холод 80 / огонь 200 / физический 90 / святой 40
  - Then: Пылающий: холод→160, огонь→0, физ→90, святой→40; Замороженный — зеркально; контроль канона §8.3/GDD AC выдержан
  - Edge cases: уязвимость до фильтра: Призрачный+уязвимый случай невозможен (взаисклюшающие разновидности — зафиксировать в модели); мутация «после фильтра» → падает

- **AC-2**: элементальная атака Пылающего
  - Given: этаж 3, Пылающий, fixed enemy faces {2,4,6}
  - When: шаг 2
  - Then: физический урон = 12 + отдельный огненный экземпляр = сумма 3д6 бонуса {2,4,6}=12 (оба применяются к текущему HP персонажа без клампинга; разделение входящего урона — damage-012)
  - Edge cases: Замороженный — холод; Проклятый дом ×2 включает бонус (story 008)

- **AC-3**: Шипастый
  - Given: персонаж нанёс урон; HP врага >0; fixed faces шипов {3}
  - When: шаг 3
  - Then: ответный урон = сумма `этаж` кубиков д6 (этаж 2: 2д6); применяется и при пропущенной атаке (R6: HP≤0 — шаг 2 пропущен, Шипы наносятся, GDD edge)
  - Edge cases: урон персонажу может уйти в ≤0 (без клампинга); временный бросок не в истории (AC story 004)

- **AC-4**: Призрачный поэкземплярно
  - Given: этаж 3 (порог 150), события урона [140 физ, 160 холод, святой 30]
  - When: computeDamage по разбивке
  - Then: 140→0, 160→160, святой 30→150 (×5) → 150≥150 проходит как есть; суммирование до фильтра запрещено (события раздельны)
  - Edge cases: ровно порог (150) — не «меньше» → проходит; мутация «к сумме» → падает

- **AC-5**: отсутствие скрытых модификаторов
  - Given: обычный и Бронированный при равном HP; обычный и Избитый при равном HP
  - When: одинаковая разбивка
  - Then: урон идентичен (только maxHp различается у Избитого через генерацию)
  - Edge cases: —

- **AC-6**: фильтр не к атакам врага
  - Given: враг Призрачный атакует персонажа
  - When: applyIncomingDamage
  - Then: никакого ghost-фильтра; immunity variety-типов тоже не применяется к персонажу
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/variant-effects.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 002, 004; damage-order-008..011 (Complete)
- Unlocks: story 008 (Проклятый дом ×2 с бонусом), artifacts-006 (порядок Крестика против variety-шагов)
