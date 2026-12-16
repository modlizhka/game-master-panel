# Story 001: USE_CONSUMABLE: свой ход, списание у владельца, reject-семантика, tables.consumables

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: каждый расходник списывается только у владельца; эффект и граница длительности проверяются поведенчески §11; повторное использование того же экземпляра отклоняется; предметы остальных героев не затрагиваются)
**Requirement**: `TR-consumables-001`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0008
**ADR Decision Summary**: `USE_CONSUMABLE {item, target?}` — тип union с фазовым гейтом ['roll','accepted','choice'] (Foundation LEGAL_PHASES, Complete); поведение-заглушка в reducer (journal-only, ~1912) — наполнение `useConsumable` здесь; одноразовость — списание из `inventory` (мультисеты допустимы: items не unique; «повтор того же экземпляра» = отсутствие после списания).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. «Использование разрешено в любой момент собственного хода» — фазы хода активного = владелец (target — опциональный для эффектов-мишеней? Кофе/Пиво/Кетамин/Пончик — self; Жвачка/Дротик — свои каналы GUM_FACE/через use; target-параметр использовать только где канон указывает цель — Пончик «лечит владельца» → target не нужен).

**Prerequisite (data-driven gap)**: величины §11 (Пончик 10, Дротик д20) не в реестре.
Добавить `tables.consumables` (derived_from «design/RULES.md §11», вариант A,
прецедент knight_trigger): `{donut_heal: 10, dart_die_sides: 20}` + тип Registry +
генератор + расширение `registry_tables_sync.test.ts`; beer/ketamine множители уже
в `tables.damage_multipliers` (повторно не дублировать). Канон НЕ редактируется.

**Control Manifest Rules (this layer)**:
- Required: личный одноразовый; свой ход; списание у владельца.
- Forbidden: чужое использование; второй канал списания; «пустой пропуск хода» как действие (R1 — удалённого ПАС-действия нет).
- Guardrail: ≤ 5 мс.

---

## Acceptance Criteria

*From GDD + RULES.md §11/§5, scoped to this story:*

- [ ] AC-1: `USE_CONSUMABLE` в фазах хода активного персонажа ('roll','accepted','choice' — фазовый гейт Complete) принят, если item ∈ inventory активного: предмет списан (один экземпляр), эффект-деспатч (stories 002–007), русское событие журнала.
- [ ] AC-2: Чужой/несуществующий item → reject с причиной («предмет не принадлежит активному персонажу»); state referentially equal; эффекты других персонажей не затронуты.
- [ ] AC-3: Повторный вызов после списания (0 экземпляров) → reject; второй экземпляр того же типа у того же владельца — легален (расходник не unique_per_run; границы длительности эффектов — отдельные stories).
- [ ] AC-4: Вне фазы хода (node/battle-чужой/lost/setup) — reject фазовым гейтом (регрессия LEGAL_PHASES).
- [ ] AC-5: `tables.consumables` в реестре (10/20) с derived_from; CI-сверка; hardcode-guard чист.

---

## Implementation Notes

*Derived from ADR-0002/0008 + reducer-заглушка:*

- `src/engine/src/consumables/use-consumable.ts`: `useConsumable(state, item)` — валидация владельца, списание, маршрутизация к эффектам (coffee/dart/donut/gum→GUM_FACE отдельный Action, beer/ketamine); эффект-функции — соседние stories, здесь контракты+dispatch (можно через switch по ItemId из реестра).
- Заменить journal-only-ветку `USE_CONSUMABLE` в reducer на вызов (сохранить журнальное действие).
- ItemId-валидация: category==='consumable' из реестра.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Stories 002–007: эффекты.
- GUM_FACE — отдельный Action (story 005), не USE_CONSUMABLE.
- UI-сумка — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: списание владельца
  - Given: актив c1, inventory [donut, donut, gum]
  - When: USE_CONSUMABLE donut
  - Then: inventory [donut, gum]; журнал «Использование расходника»; hp-эффект (007-контракт)
  - Edge cases: effect-dispatch мокируется (unit)

- **AC-2**: чужой
  - Given: donut только у c2 (активен c1)
  - When: USE_CONSUMABLE donut
  - Then: rejected «не принадлежит…» (русский); state referentially equal; c2-инвентарь цел
  - Edge cases: item из другой категории (clock) → reject

- **AC-3**: экземплярность
  - Given: 0 gum у c1; 2 beer
  - When: USE gum; USE beer ×2
  - Then: первый reject; пиво дважды легально (повторы допустимы; последствия — 002/004)
  - Edge cases: мутация «уникальный расходник» → падает

- **AC-4**: фазы
  - Given: фазы node/lost/setup/чужой roll
  - When: USE_CONSUMABLE
  - Then: rejected фазовым гейтом (каркас Foundation, регрессия)
  - Edge cases: own-choice фаза — легален («любой момент собственного хода»)

- **AC-5**: реестр
  - Given: tables.consumables + derived_from
  - When: registry_tables_sync
  - Then: 10/20 сверены §11; мутация копии → падает; grep литералов в use-consumable пуст
  - Edge cases: beer/ketamine НЕ продублированы (один адрес)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/use-consumable-gate.test.ts` + расширение `registry_tables_sync.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Foundation reducer/policy (Complete); registry items (Complete)
- Unlocks: Stories 002–008
