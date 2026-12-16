# Story 001: Латы E16: бонус по этажу, пересчёт на разницу, утрата без смерти

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: Латы — бонус к текущему HP, пересчёт на разницу при смене этажа, повторная обработка того же этажа не меняет HP повторно, при утрате вычитается только бонус без смерти (5/120 → 5/100); потолок не применяется)
**Requirement**: `TR-artifacts-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0008
**ADR Decision Summary**: `armorBonus(floor) = 20 × этаж` — data-driven (запись реестра §10, prerequisite ниже); бонус добавляется напрямую к текущему HP; при смене этажа — разница бонусов; calculated_character_hp (100 + бонусы Лат) — база, не потолок (Q12).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. turn-machine-012 (Complete) уже считает calculated_hp; пересчёт «на разницу» при смене этажа — ownership этой story (точка смены этажа — run).

**Prerequisite (data-driven gap)**: величина «20×этаж» (§10) не имеет отдельного поля
в реестре (calculated_character_hp фиксирует выражение). Добавить
`tables.armor_bonus_per_floor = 20` (derived_from «design/RULES.md §10», вариант A,
прецедент knight_trigger) + тип Registry + расширение CI-сверки registry_tables_sync.
Канон НЕ редактируется.

**Control Manifest Rules (this layer)**:
- Required: прямой бонус к текущему HP; разница при этаже; утрата — только бонус.
- Forbidden: смерть от снятия; клампинг/обнуление HP; повторный полный бонус.
- Guardrail: O(1) пересчёт; идемпотентность смены этажа.

---

## Acceptance Criteria

*From GDD + RULES.md §10 [УТОЧНЕНО E16], scoped to this story:*

- [ ] AC-1: `armorBonus(state, charId)` = 20×`state.floor`, если у владельца Латы (inventory содержит 'armor'), иначе 0; величина — из реестра.
- [ ] AC-2: Смена этажа (2→3) с Латами: HP владельца +20 (разница 60−40), остальных — без изменений; повторная обработка того же этажа — no-op (идемпотентность по сохранённому «последнему применённому этажу/бонусу» персонажа или state-маркеру).
- [ ] AC-3: Утрата Лат: вычитается только бонус (hp 5 → остаётся 5; пример канона 5/120 → 5/100 — т.е. base-part: calculated пересчитывается; текущий hp не трогается смертью: смерть от снятия не наступает; HP не клампится — если hp был ниже бонуса, остаётся как есть с учётом вычета только бонуса из базы, текущий урон не переносится).
-   Формулировка теста: hp=5, floor=2 (бонус 40, calculated 140); утрата → calculated 100, hp остаётся 5 (вычет только бонуса применяется к текущему hp как hp−40? — НЕТ: E16 «вычитается только бонус, текущий урон не переносится»: hp=5→hp=5 в примере 5/120→5/100 — знаменатель изменился (расчётное), числитель тот же. Значит при утрате HP НЕ уменьшается — меняется только calculated-база; «вычитается только бонус» = из расчётной базы. Реализовать строго по примеру канона.)
- [ ] AC-4: Прирост/вычет бонуса не создаёт эффектов лечения/урона в журнале боя; журнал фиксирует смену этажа (run-событие), Латы — как причину; replay идентичен.
- [ ] AC-5: Несколько носителей Лат (разные персонажи) — бонусы считаются по каждому носителю в calculated_character_hp (100 + 20×этаж на носителя? — канон: «расчётное = 100 + бонусы Лат» (множественные Латы суммируются? items unique_per_run — один экземпляр в забеге → не более одного носителя; тест фиксирует: 1 носитель).

---

## Implementation Notes

*Derived from ADR-0002/0008 + §10 E16:*

- `src/engine/src/artifacts/armor.ts`: `armorBonus(registry, floor, hasArmor)`, `applyFloorChange(state, prevFloor, nextFloor)` — для каждого носителя: hp += 20×(next−prev) — ПРЯМОЙ сдвиг текущего HP (канон: «при смене этажа текущее HP изменяется на разницу бонусов»); маркер идемпотентности — floor уже применён.
- ВНИМАНИЕ AC-3 vs AC-2: при СМЕНЕ этажа hp двигается на разницу; при УТРАТЕ — hp НЕ двигается вниз примером 5/120→5/100 (меняется только база); при УДАЛЕНИИ носителя на новом этаже —hp не уменьшается (бонус больше не начисляется с этого этажа — следующий пересчёт разницы даёт −20×этаж? — трактовка: пересчёт разницы применяется к носимым Латам; утрата снимает носителя → будущие этажи не двигают hp; «вычитается только бонус» реализуется как hp := hp − bonus? КОНТРАРИТ примеру. Разрешение: E16 формулировка «при утрате Лат вычитается только бонус» означает вычитание из расчётной базы (120→100), пример канона — authoritative: 5/120 → 5/100. Реализовать по примеру; тест фиксирует обоих (hp неизменен, calculated 100).)
- Точка вызова смены этажа — run (переход узла после босса/этажа) — интеграционный шов: тест через run-переход.
- calculated пересчитывается через существующий calculated_character_hp (turn-012 pattern).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-machine-012: восстановление после босса (Complete).
- rewards: выдача Лат.
- Смена этажа маршрута — run (переходы).
- Пончик/Костёр лечение — consumables/rewards.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: величина
  - Given: Латы у c1; этажи 1..5
  - When: armorBonus
  - Then: 20/40/60/80/100; без Лат — 0; 20 — из реестра
  - Edge cases: мутация константы → hardcode-guard/sync падает

- **AC-2**: разница этажа
  - Given: c1 hp 70, floor 2 (бонус 40); c2 hp 30 (без Лат)
  - When: переход на floor 3
  - Then: c1 hp 90 (+20), c2 hp 30; повторный тот же переход — no-op; calculated c1: 160
  - Edge cases: 5→1 (откат? — маршрут вперёд; обратных нет; тест на monotonic); утрата на границе этажа

- **AC-3**: утрата
  - Given: hp 5, floor 1 (120 база?) — фикстура канона: calculated 120/этаж 1... этаж 1 → 20: 120=100+20 ⇒ hp 5/120. Снятие Лат
  - When: armor removed (source: reject-канала передачи нет; утрата — сюжетная; тест через прямое изменение состояния)
  - Then: calculated 100; hp остаётся 5 (не 5−20, не смерть, не кламп); смерть не наступает
  - Edge cases: hp 150 (> calculated 120) → после утраты 150 (не уменьшается — бонус из базы) — сверка с «текущий урон не переносится»

- **AC-4**: журнал/replay
  - Given: смена этажа с Латами
  - When: replay
  - Then: события без «лечения/урона» от Лат; хеши равны
  - Edge cases: —

- **AC-5**: uniqueness
  - Given: второй armor физически невозможен (unique_per_run — rewards-001); calculated с одним носителем
  - When: —
  - Then: 100 + 20×этаж
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/armor-hp.test.ts` + расширение `registry_tables_sync.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: run-002 (смена этажа), turn-machine-012 (calculated, Complete); registry (Complete)
- Unlocks: Story 008
