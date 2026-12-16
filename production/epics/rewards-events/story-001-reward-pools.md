# Story 001: Пулы наград: сундук/золото/категории, экономика в реестре, уникальность E12/E15

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: каждый тип побеждённого врага выдаёт каноническое золото и один заранее сгенерированный сундук; пулы E12/E15 — артефакты без повторов в забеге, кубики/расходники с дубликатами; равномерный выбор [ДОПУЩЕНИЕ])
**Requirement**: `TR-rewards-001`, `TR-rewards-003`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008 (вариант A) + ADR-0009 (Accepted, adr-0009-run-content-generation.md, 2026-12-09) + ADR-0006
**ADR Decision Summary**: награды генерируются заранее seeded (мировой поток), содержимое скрыто до выдачи; пул артефактов сужается множеством `seenArtifacts` (уникальность в забеге), пулы кубиков/расходников не сужаются; равномерный выбор из допустимого пула — [ДОПУЩЕНИЕ], фиксируется в реестре/конфиге.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Реестр items уже содержит 6 артефактов/6 расходников/6 кубиков с `unique_per_run` (foundation-registry, Complete) — выборка идёт по категории+флагу.

**Prerequisite (data-driven gap)**: величины §9 отсутствуют в `registry.tables`
(есть только damage_multipliers/enemy_slots/§7). Эта story добавляет
`generation.tables` (derived_from «design/RULES.md §9.1–§9.4», вариант A, прецедент
knight_trigger): `{reward_gold:{monster:10,boss:50}, altar_gold:50,
treasury_gold:50, shop_prices:{artifact:100,consumable:20,die:50},
enemy_variant_modifiers:{armored:×2,bruised:÷floor}}` + дополнительные
рантайм-величины `shop_limit_each:1`, `rest_heal_fraction:0.5` (не входят в
перечень ADR-0009 §7, вариант A ADR-0008) + тип Registry + генератор +
CI-сверка `registry_tables_sync.test.ts` (мутация копии без канона → падает).
Канон НЕ редактируется.

**Control Manifest Rules (this layer)**:
- Required: равномерный выбор из допустимого пула [ДОПУЩЕНИЕ] — таблицы фиксируются в реестре/конфиге.
- Forbidden: повторный артефакт в забеге; хардкод золота/цен; веса «на глаз».
- Guardrail: O(пула) на выдачу.

---

## Acceptance Criteria

*From GDD + RULES.md §9.1/§9.4 (E11/E12/E15), scoped to this story:*

- [ ] AC-1: `rollChest(world, allowed)` → {kind:'artifact'|'consumable'|'die', item} — равномерный выбор категории из упорядоченного `[die, consumable, artifact]` и равномерный выбор предмета из допустимого пула категории; `allowed(reg, state) = pool_artifacts − seenArtifacts − referenced(map)`, где `referenced` — артефакты в `itemId`/`options`/`offer` ещё не выданных узлов (ADR-0009 §3); выпала `artifact`, а `allowed` артефактов пуст → переброс категории из `[die, consumable]` (+1 розыгрыш; ADR-0009 §2/B2).
- [ ] AC-2: Выдача артефакта добавляет его в `seenArtifacts` — только при получении (предъявление без получения не пишет; ADR-0009 §3); золотые величины — только из `generation.tables.reward_gold` (10/50; altar/treasury/shop — отдельные таблицы `generation.tables`).
- [ ] AC-3: Детерминизм: одинаковый (world, seen) → одинаковая выдача; потреблённый мир-поток зафиксирован (число nextInt-вызовов стабильно и документировано).
- [ ] AC-4: `generation.tables` в реестре с derived_from; CI-сверка проходит; в коде rewards нет литералов экономии.
- [ ] AC-5: Дубликаты: одна и та же кость/расходник могут выдаваться повторно неограниченно; артефакт — никогда во всех источниках (единый предикат `allowed` — §3 ADR-0009 — для сундука/Алтаря/Сокровищницы/магазина/Бродяги/Чёрного рынка).

---

## Implementation Notes

*Derived from ADR-0008/0009/0006 + §9:*

- `src/engine/src/rewards/pools.ts`: чистые функции от Registry (items + generation.tables) и `RngState`; возвращают `{reward, world}`; порядок розыгрышей — таблица ADR-0009 §2 (B2/B3), guard непустого пула перед каждым `nextInt`; при пустом `allowed` артефактов — переброс категории из `[die, consumable]`, а не «повторный выбор по канону» — зафиксировать в коде комментарием ссылки ADR-0009.
- Предикат `allowedArtifactPool(state)` — единый для всех источников (rewards-004/006/007 потребляют).
- Экономика — примитивы; выдача/однократность — story 002; диспетчер — story 003.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: триггер выдачи при смерти врага.
- Stories 004–007: конкретные ивенты.
- run-002: хранение pre-generated наград в узлах (общий pass генерации).
- UI-раскрытие — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: равномерность и допустимость
  - Given: seen=[]; сиды 1..200
  - When: rollChest
  - Then: категории встречаются все три; артефакты только из items-artifact; при seen=все 6 артефактов — только dice/consumables
  - Edge cases: мутация «повтор артефакта возможна» → стат-проверка падает

- **AC-2**: seen и золото
  - Given: выдача артефакта clock
  - When: обновление состояния; reward_gold для monster/boss
  - Then: seenArtifacts ⊇ {clock}; золото 10/50 из generation.tables.reward_gold
  - Edge cases: золото не берётся из damage_multipliers (адресация)

- **AC-3**: детерминизм
  - Given: один (world, seen)
  - When: двойной вызов
  - Then: идентичный результат и world-постсостояние; число consumed-вызовов одинаково при одинаковой допустимости пула
  - Edge cases: different order запросов между узлами не взаимовлияет (pass последователен — story 002 run)

- **AC-4**: реестр
  - Given: generation.tables + derived_from
  - When: registry_tables_sync
  - Then: сверка §9.1–§9.4; мутация копии → падает; grep литералов (100/50/20 как gold) в rewards — нет
  - Edge cases: —

- **AC-5**: единый предикат
  - Given: все 5 источников (chest/altar/shop/treasury/market)
  - When: вызовы при встреченном артефакте
  - Then: ни один не выдаёт его; dice/consumable повторяются свободно (2× stone_die)
  - Edge cases: магазин: артефакт sold-out по uniqueness — товар недоступен (связка с 006)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/reward-pools.test.ts` + расширение `tests/unit/engine/registry_tables_sync.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: ADR-0009 Accepted; foundation-registry (items, Complete); engine-core rng (Complete); run-001 (паттерн tables-расширения)
- Unlocks: Stories 002, 004, 006, 007, 008, 009; run-002 (награды в узлах)
