# Epics Index

Last Updated: 2026-12-14
Engine: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8, Vitest 5.1.0, Playwright 1.65.1 (ADR-0005)
Architecture: docs/architecture/architecture.md v1.3 · Control Manifest: 2026-11-20 · TR registry: v1 (120 TR)

| Epic | Layer | System | GDD | Stories | Status |
|------|-------|--------|-----|---------|--------|
| [Foundation — Engine Core](foundation-engine-core/EPIC.md) | Foundation | engine/core (reducer/action/state/rng/journal/policy) | cross-cutting (turn-machine, dice-scoring, custom-dice, ux) | 9 implemented (7 Logic, 2 Integration) | Complete (2026-11-23) |
| [Foundation — Registry](foundation-registry/EPIC.md) | Foundation | engine/data/registry + генератор | cross-cutting (все GDD) | 4 implemented (2 Logic, 2 Integration) | Complete (2026-11-23) |
| [Foundation — Replay & Persistence](foundation-replay/EPIC.md) | Foundation | engine/core/replay + app/adapters | cross-cutting (ux, turn-machine, custom-dice) | 7 created (3 Logic, 4 Integration; 001–005 Complete, 006/007 Blocked до app store) | Engine-часть Complete |
| [Core — Turn Machine](turn-machine/EPIC.md) | Core | engine/turn | design/gdd/turn-machine.md | 12 implemented (8 Logic, 4 Integration) | Complete (2026-12-09) |
| [Core — Dice Scoring](dice-scoring/EPIC.md) | Core | engine/scoring | design/gdd/dice-scoring.md | 4 implemented (3 Logic, 1 Integration) | Complete (2026-11-24) |
| [Core — Damage Order](damage-order/EPIC.md) | Core | engine/damage | design/gdd/damage-order.md | 9 implemented (8 Logic, 1 Integration) | Complete (2026-11-26) |
| [Core — Classes & Enchantments](classes-enchantments/EPIC.md) | Core | engine/classes | design/gdd/classes-enchantments.md | 8 implemented (6 Logic, 2 Integration) | Complete (2026-11-24) |
| [Feature — Combo Upgrades](combo-upgrades/EPIC.md) | Feature | engine/upgrades | design/gdd/combo-upgrades.md | 5 created (2 Logic, 3 Integration) | Ready |
| [Feature — Run, Floors & Enemies](run-floors-enemies/EPIC.md) | Feature | engine/run | design/gdd/run-floors-enemies.md | 11 created (3 Logic, 8 Integration) | Ready |
| [Feature — Rewards & Events](rewards-events/EPIC.md) | Feature | engine/rewards | design/gdd/rewards-events.md | 10 created (6 Logic, 4 Integration) | Ready |
| [Feature — Artifacts](artifacts/EPIC.md) | Feature | engine/artifacts | design/gdd/artifacts.md | 8 created (4 Logic, 4 Integration) | Ready |
| [Feature — Consumables](consumables/EPIC.md) | Feature | engine/consumables | design/gdd/consumables.md | 8 created (5 Logic, 3 Integration) | Ready |
| [Feature — Custom Dice](custom-dice/EPIC.md) | Feature | engine/dice-types | design/gdd/custom-dice.md | 10 created (5 Logic, 5 Integration) | Ready |
| [Presentation — App Store & Adapters](presentation-app-store/EPIC.md) | Presentation | app/store + app/adapters/{persistence, devhook} | design/ux/master-panel.md | Not yet created | Ready |
| [Presentation — Master Panel](presentation-master-panel/EPIC.md) | Presentation | app/screens/{battle, init, defeat} + app/components/* + app/theme | design/ux/master-panel.md | Not yet created | Ready (UI/e2e-истории — до ADR-0011 Accepted) |

## Coverage

- Foundation TR-аспекты: 27 (9 + 10 + 8), все traced Accepted ADR, untraced: 0.
- Core TR: 48 (turn-machine 15 + dice-scoring 10 + damage-order 14 + classes 9), все traced Accepted ADR (0002/0006/0007/0008), untraced: 0.
- Feature TR: 50 (combo 7 + run 11 + rewards 9 + artifacts 7 + consumables 8 + custom-dice 8) — все traced Accepted ADR (0002/0006/0007/0008/0010 + ADR-0009 для run/rewards: Accepted 2026-12-09 (docs/architecture/adr-0009-run-content-generation.md)), untraced: 0. Кросс-покрытия зафиксированы в EPIC.md: Пустыня E22 — TR-run-008 + TR-ux-012; Алтарь — TR-rewards-001/004; Крестик — TR-damage-order-008/011 (Complete); новых TR не создаётся (реестр вне scope — изменения через владельца реестра).
- Presentation TR: 22 (TR-ux-001…022; store-эпик 7 аспектов: 001/005/006/018/019/020/021; panel-эпик 18: 002–017/021/022; 005/006/021 — общие, аспекты разделены) — все traced Accepted ADR (0001/0002/0004/0006/0010 + architecture.md Presentation, матрица architecture-traceability.md 22/22 ✅), untraced: 0. ADR-0011 (UI) — pending, НЕ gap трассировки: процессный блокер UI/e2e-историй panel-эпика до Accepted (architecture.md «Приоритет запуска»).
- Presentation-эпики владеют: app store — владелец Action-лога (append только при rejected===null, ADR-0010), app/adapters/persistence, app/adapters/devhook → снимают блокер REP-006/007 (истории остаются в foundation-replay; sprint-status обновляется при реализации store, не при создании эпиков).
- Governing ADRs: Foundation — 0001, 0002 (ревизии), 0004, 0006 (ревизия), 0008 (ревизия), 0010 (ревизия); Core — 0002/0006/0007/0008 (ревизии); Feature — 0002/0006/0007/0008/0010 + 0009 (run/rewards); Presentation — 0001/0002/0004/0006/0010 (+ ADR-0011 pending до UI/e2e).
- Поведенческие AC GDD закрываются Core/Feature-эпиками; Foundation владеет инфраструктурными контрактами (переход/схема/RNG/журнал/registry/replay).
- Data-driven prerequisite Feature (паттерн варианта A, прецедент knight_trigger/mage_multiplier): tables.monsters/variants/locations (run-001), tables.economy (rewards-001), tables.armor_bonus_per_floor (artifacts-001), tables.consumables (consumables-001), tables.dice_types (dice-001); все — derived_from канон + CI registry_tables_sync; канон НЕ редактируется.
- Feature-зависимости (cross-epic): run-002 → ADR-0009; rewards-002 → run-002 + turn-009; rewards-005 → combo-001/004; artifacts-004 → run-004/007 + dice-001; artifacts-001 → run (смена этажа); consumables-005 → dice-008; dice-005 → run-006 (Вулкан); rewards-003 → run-003 (Оракул — тонкий диспетчер).
- Эскалации автору (не блокеры историй, фиксируются при реализации): лечение мёртвого Пончиком/Костром (hp>0-статус); восполнение слота затопленного кубика vs возврат Удочкой (dice-009 AC-4); пустой пул артефактов в Сокровищнице/Бродяге — ЗАКРЫТО ADR-0009 §3 (2026-12-09: сокровищница без артефакта → только золото; Бродяга → денежная компенсация shop_prices.artifact).

## Layer plan (architecture.md «Приоритет запуска»)

1. **Foundation** (Complete): engine-core → registry → replay (adapter-истории — Presentation-шов).
2. **Core** (Complete, 2026-12-09): dice-scoring → damage-order → classes-enchantments → turn-machine; 33 stories реализованы, test:game зелёный, smoke-верификация пройдена.
3. **Feature** (создан 2026-12-09): 6 эпиков, 52 stories (25 Logic, 27 Integration). PR-EPIC skipped — Lean mode; QL-STORY-READY inline (combo/artifacts/consumables/custom-dice — ADEQUATE; run/rewards — REVISED → ADEQUATE с уточнениями в EPIC.md). ADR-0009 — Accepted (docs/architecture/adr-0009-run-content-generation.md, 2026-12-09), истории run/rewards ссылаются на него.
4. **Presentation** (создан 2026-12-14, `/create-epics layer: presentation`, lean): 2 эпика — presentation-app-store (store + adapters; разблокирует REP-006/007 после store-истории) → presentation-master-panel (screens/components/theme; UI/e2e-истории Blocked до ADR-0011). PR-EPIC skipped — Lean mode (not a PHASE-GATE); LP/QL spawns skipped — lean; запись эпиков — делегированное задание 2026-12-14 (прецедент blanket-авторизации 2026-11-23). ADR-0011 (UI) — до e2e/UI историй.

## Next Step

Feature-эпики: stories созданы 2026-12-09 (/create-epics layer:feature + /create-stories ×6; записи — blanket-авторизация от 2026-11-23).
Порядок реализации (зависимости в EPIC.md каждого): **combo-upgrades → custom-dice → run-floors-enemies → rewards-events → artifacts → consumables**
(dice-типы раньше run из-за экземпляров/Каменного для локаций/Удочки; rewards после run-узлов; artifacts после run-истории/болота; consumables кросс-все).
Начать: `/story-readiness production/epics/combo-upgrades/story-001-upgrade-scales.md` → `/dev-story`.
Presentation-эпики созданы 2026-12-14: `/create-stories presentation-app-store` первым (store-история → разблокировка REP-006/007, статусы sprint-status меняются при реализации); `/architecture-decision` → ADR-0011 → `/create-control-manifest update` → `/create-stories presentation-master-panel` (UI/e2e-истории после ADR-0011). Полная панель — после Feature-эпиков (отображение предметов/локаций/узлов); MVP-боевой экран реализуем на Core.
Core/Foundation строки выше обновлены до фактических статусов (Complete) по состоянию 2026-12-09.
Документарный сверочный проход feature-adr-sync 2026-12-09: ссылки/трассировка 52 Feature-историй приведены к финальному ADR-0009; остаток — отчёт production/qa/feature-adr-sync-2026-12-09.md (эскалации E-1..E-3).
