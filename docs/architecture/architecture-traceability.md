# Architecture Traceability Index

**Last Updated**: 2026-11-20
**Source**: [tr-baseline-2026-11-16.md](tr-baseline-2026-11-16.md) (120 TR);
ID зарегистрированы в [tr-registry.yaml](tr-registry.yaml) (version 1)
**Architecture**: [architecture.md](architecture.md) v1.3
**ADRs**: 0001–0008, 0010 (Accepted; ревизии 2026-11-20 закрыли C1–C11);
0009 (генерация, Accepted 2026-12-09); 0011 (UI) — pending
**Review**: [architecture-review-2026-11-19.md](architecture-review-2026-11-19.md)
(вердикт CONCERNS → blocking-конфликты закрыты 2026-11-20)

Матрица покрытия технических требований архитектурными решениями. Независимый
/architecture-review 2026-11-19 выявил 7 partial (контрактные пробелы/doc-drift,
C1–C11); ревизии ADR-0002/0006/0007/0008/0010 от 2026-11-20 закрыли все 7.
**Foundation layer gaps: 0. Coverage: 120/120 ✅.**

## Legend

- ADR-0001 изоляция engine; ADR-0002 reducer/Action/Transition (ревизии 2026-11-16
  Transition, 2026-11-20 union/окно оценки); ADR-0003 layout; ADR-0004 offline;
  ADR-0005 исключение /setup-engine; ADR-0006 RNG-потоки (ревизия 2026-11-20
  PRNG-контракт/компаратор); ADR-0007 порядок урона (ревизия 2026-11-20 интерфейсы);
  ADR-0008 реестр-конфиг (ревизия 2026-11-20 tables/prebuild); ADR-0010 replay
  (ревизия 2026-11-20 журнал/replay/сид).
- Phase 1 Layer Map; Phase 2 Ownership; Phase 3 Data Flow; Phase 4 API Boundaries.
- ✅ Covered — ADR явно адресует требование.
- «pending ADR-0011» (0009 Accepted 2026-12-09) — правила закреплены в architecture.md, отдельные
  ADR ещё не написаны (не Foundation gap).

## Coverage Summary

- Total requirements: 120
- Covered: 120 (100%)
- Partial: 0
- Gaps: 0

## Coverage Matrix (120 TR)

| Req ID | GDD | Domain | Coverage | Status |
|---|---|---|---|---|
| TR-dice-scoring-001 | dice-scoring | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-dice-scoring-002 | dice-scoring | Data | ADR-0008; Phase 2 | ✅ |
| TR-dice-scoring-003 | dice-scoring | Data | ADR-0008; Phase 2 | ✅ |
| TR-dice-scoring-004 | dice-scoring | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-dice-scoring-005 | dice-scoring | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-dice-scoring-006 | dice-scoring | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-dice-scoring-007 | dice-scoring | Core/Determinism | ADR-0002 (ревизия 2026-11-20: инвалидация GM_OVERRIDE); ADR-0007; Phase 4 | ✅ |
| TR-dice-scoring-008 | dice-scoring | State/UI | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-dice-scoring-009 | dice-scoring | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-dice-scoring-010 | dice-scoring | Data | ADR-0008; Phase 2 | ✅ |
| TR-turn-machine-001 | turn-machine | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-002 | turn-machine | State | ADR-0002; Phase 4 (RunState) | ✅ |
| TR-turn-machine-003 | turn-machine | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-004 | turn-machine | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-turn-machine-005 | turn-machine | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-006 | turn-machine | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-007 | turn-machine | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-008 | turn-machine | Core/Data | ADR-0008; ADR-0002; ADR-0007; Phase 2; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-009 | turn-machine | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-010 | turn-machine | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-011 | turn-machine | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-turn-machine-012 | turn-machine | Data | ADR-0008; Phase 2 | ✅ |
| TR-turn-machine-013 | turn-machine | Core/State | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-turn-machine-014 | turn-machine | Save-Load/Determinism | ADR-0010 (ревизия 2026-11-20: материализованный сид INIT_RUN); ADR-0006; Phase 3/4 | ✅ |
| TR-turn-machine-015 | turn-machine | Determinism/UI | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ |
| TR-damage-order-001 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-002 | damage-order | Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4 | ✅ |
| TR-damage-order-003 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-004 | damage-order | Data | ADR-0008; ADR-0007; Phase 2 | ✅ |
| TR-damage-order-005 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-006 | damage-order | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-damage-order-007 | damage-order | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-damage-order-008 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-009 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-010 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-011 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-damage-order-012 | damage-order | State/UI | ADR-0002; ADR-0001; ADR-0004; ADR-0007; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-damage-order-013 | damage-order | Determinism/UI | ADR-0002; ADR-0006; ADR-0001; ADR-0004; ADR-0007; Phase 3/4; Phase 1/2 (Presentation) | ✅ |
| TR-damage-order-014 | damage-order | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-classes-001 | classes | State | ADR-0002; Phase 4 (RunState) | ✅ |
| TR-classes-002 | classes | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-classes-003 | classes | Data | ADR-0002 (ревизия 2026-11-20: переход зачарований при сбросе/конце боя); Phase 4 | ✅ |
| TR-classes-004 | classes | State | ADR-0002; Phase 4 (RunState) | ✅ |
| TR-classes-005 | classes | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-classes-006 | classes | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-classes-007 | classes | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-classes-008 | classes | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-classes-009 | classes | UI/State | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-combo-001 | combo-upgrades | Data | ADR-0008; Phase 2 | ✅ |
| TR-combo-002 | combo-upgrades | State/Save-Load | ADR-0002; ADR-0010; Phase 4 (RunState); Phase 3/4 | ✅ |
| TR-combo-003 | combo-upgrades | State | ADR-0002; Phase 4 (RunState) | ✅ |
| TR-combo-004 | combo-upgrades | Core/UI | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ |
| TR-combo-005 | combo-upgrades | Data | ADR-0008; Phase 2 | ✅ |
| TR-combo-006 | combo-upgrades | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-combo-007 | combo-upgrades | Save-Load | ADR-0010; Phase 3/4 | ✅ |
| TR-run-001 | run-floors | Save-Load/Determinism | ADR-0002; ADR-0006; ADR-0010; ADR-0009; Phase 3/4 | ✅ |
| TR-run-002 | run-floors | Determinism | ADR-0002; ADR-0006; ADR-0009; Phase 3/4 | ✅ |
| TR-run-003 | run-floors | State/UI | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-run-004 | run-floors | Data/Determinism | ADR-0002; ADR-0006; ADR-0008; ADR-0009; Phase 3/4; Phase 2 | ✅ |
| TR-run-005 | run-floors | Data/Core | ADR-0008; ADR-0002; ADR-0007; Phase 2; Phase 1/4 (Core) | ✅ |
| TR-run-006 | run-floors | Core/UI | ADR-0002 (ревизия 2026-11-20: ENTER_ENEMY_FACES); ADR-0007; Phase 4 | ✅ |
| TR-run-007 | run-floors | State | ADR-0002; Phase 4 (RunState) | ✅ |
| TR-run-008 | run-floors | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-run-009 | run-floors | State/Core | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-run-010 | run-floors | Data | ADR-0008; Phase 2 | ✅ |
| TR-run-011 | run-floors | Core/Save-Load | ADR-0010; ADR-0002; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-rewards-001 | rewards | Determinism/State | ADR-0002; ADR-0006; Phase 3/4; Phase 4 (RunState) | ✅ |
| TR-rewards-002 | rewards | Data | ADR-0008; Phase 2 | ✅ |
| TR-rewards-003 | rewards | Data/Determinism | ADR-0002; ADR-0006; ADR-0008; Phase 3/4; Phase 2 | ✅ |
| TR-rewards-004 | rewards | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-rewards-005 | rewards | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-rewards-006 | rewards | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-rewards-007 | rewards | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-rewards-008 | rewards | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-rewards-009 | rewards | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-artifacts-001 | artifacts | Data | ADR-0008; Phase 2 | ✅ |
| TR-artifacts-002 | artifacts | State/Core | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-artifacts-003 | artifacts | State | ADR-0002; Phase 4 (RunState) | ✅ |
| TR-artifacts-004 | artifacts | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-artifacts-005 | artifacts | Core/State | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-artifacts-006 | artifacts | UI/Core | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ |
| TR-artifacts-007 | artifacts | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-consumables-001 | consumables | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-consumables-002 | consumables | State/Core | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-consumables-003 | consumables | State/Data | ADR-0008; ADR-0002; Phase 2; Phase 4 (RunState) | ✅ |
| TR-consumables-004 | consumables | State/UI | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-consumables-005 | consumables | Core/State | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-consumables-006 | consumables | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-consumables-007 | consumables | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-consumables-008 | consumables | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-custom-dice-001 | custom-dice | Data | ADR-0008; Phase 2 | ✅ |
| TR-custom-dice-002 | custom-dice | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-custom-dice-003 | custom-dice | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-custom-dice-004 | custom-dice | Core/State | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-custom-dice-005 | custom-dice | State/Core | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ |
| TR-custom-dice-006 | custom-dice | Core | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ |
| TR-custom-dice-007 | custom-dice | Core/Determinism | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ |
| TR-custom-dice-008 | custom-dice | Determinism | ADR-0002; ADR-0006; Phase 3/4 | ✅ |
| TR-ux-001 | ux | UI/Core | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ |
| TR-ux-002 | ux | UI/Core | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ |
| TR-ux-003 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |
| TR-ux-004 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |
| TR-ux-005 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |
| TR-ux-006 | ux | UI/Performance | ADR-0001; ADR-0004; Phase 1/2 (Presentation); technical-preferences budgets | ✅ |
| TR-ux-007 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |
| TR-ux-008 | ux | UI/Performance | ADR-0001; ADR-0004; Phase 1/2 (Presentation); technical-preferences budgets | ✅ |
| TR-ux-009 | ux | UI/Determinism | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ |
| TR-ux-010 | ux | UI/Determinism | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ |
| TR-ux-011 | ux | UI/Core | ADR-0002 (ревизия 2026-11-20: EVALUATE_ROLL); Phase 4 | ✅ |
| TR-ux-012 | ux | UI/State | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-ux-013 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |
| TR-ux-014 | ux | UI/State | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-ux-015 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |
| TR-ux-016 | ux | UI/State | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ |
| TR-ux-017 | ux | UI/Save-Load | ADR-0010; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ |
| TR-ux-018 | ux | Save-Load/Determinism | ADR-0010 (ревизия 2026-11-20: структурный журнал + инкрементальный replay); Phase 3/4 | ✅ |
| TR-ux-019 | ux | Determinism/Performance | ADR-0002; ADR-0006; Phase 3/4; technical-preferences budgets | ✅ |
| TR-ux-020 | ux | Determinism | ADR-0006 (ревизия 2026-11-20: equalModuloMode); Phase 3/4 | ✅ |
| TR-ux-021 | ux | UI/Determinism | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ |
| TR-ux-022 | ux | UI | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ |

## Foundation Layer Gap Analysis

Foundation-домены (Determinism, Data, State, Save-Load): **0 gaps**.
- Determinism → ADR-0002/0006 + Phase 3/4.
- Data → ADR-0008 + Phase 2 (Registry).
- State → ADR-0002 + Phase 4 (RunState).
- Save-Load → ADR-0010 + Phase 3/4 (replay).

7 partial ревью 2026-11-19 закрыты ревизиями 2026-11-20:
TR-ux-011 (EVALUATE_ROLL), TR-dice-scoring-007 (инвалидация GM_OVERRIDE),
TR-turn-machine-014 (материализованный сид INIT_RUN), TR-classes-003 (переход
зачарований), TR-run-006 (ENTER_ENEMY_FACES), TR-ux-018 (структурный журнал +
инкрементальный replay), TR-ux-020 (equalModuloMode).

## Known Gaps

❌ Gaps: нет. ⚠️ Partial: нет (все закрыты 2026-11-20).

Остаточные процессные пункты (не gaps покрытия TR):
- ADR-0009 (генерация) — Accepted 2026-12-09; ADR-0011 (UI) — до e2e.
- CI test.yml Node 20 → ≥22.12 (инфраструктура, вне ADR).
- Линтер выбрать и внести в technical-preferences (npm run lint — заглушка).

## Pending ADRs (не Foundation gaps)

- **ADR-0009** (генерация забега/контента, Feature) — **Accepted 2026-12-09**:
  [adr-0009-run-content-generation.md](adr-0009-run-content-generation.md);
  правила TR-run-001/002/004 закреплены протоколом розыгрышей и схемой
  GeneratedMap/RunSkeleton. Init-flow синхронизирован: generateRun → fillRunContent
  внутри INIT_RUN (ADR-0010, закрытие C1; ADR-0009 стадия A/B).
- **ADR-0011** (UI-архитектура/доступность, Presentation): TR-ux покрыты
  ADR-0001/0004 + architecture.md Presentation; отдельный ADR — defer до UI/e2e.

## Эскалация (ADR-0008) — ЗАКРЫТА

Решение автора 2026-11-16 (вариант A): реестр расширен секцией `tables`
(производные копии §1/§7/§8.2, derived_from); CI-тест
tests/unit/engine/registry_tables_sync.test.ts сверяет копии с каноном
(мутационная проверка пройдена; 8/8 passed при ревью 2026-11-19).
Инфраструктурные уточнения C7 закрыты ревизией ADR-0008 2026-11-20: tables в типе
Registry, стратегия артефакта (коммит + CI-сверка), явная цепочка генерации перед
typecheck/test, детерминированный вывод.

## Superseded Requirements

Нет (канон полон, Q1–Q12 + E1–E24 закрыты; изменений GDD после baseline не было;
wording-дрейфа нет, ID не перенумеровывались).

## Verification

- 120/120 TR покрыты (120 ✅ / 0 ⚠️ / 0 ❌); 0 Foundation gaps.
- ADR dependency graph ацикличен; все Depends On → Accepted.
- Engine version consistent: TS 7.0.2 / Vite 8.3.8 / React 19.3.1 / Zustand 5.1.0
  / Vitest 5.1.0 / Playwright 1.65.1 (9/9 ADR).
- Фактические проверки 2026-11-20: npm run typecheck чисто (tsc -b engine+app+tests);
  npm run test:game 8/8; engine tsc --noEmit при composite чисто; PRNG-контракт
  ADR-0006 проверен throwaway-скриптом (детерминизм, декорреляция derive,
  равномерность d6 max dev 0.07%, JSON round-trip exact).
- Cross-file contract consistency: 19 action types идентичны в architecture.md и
  engine-core.md (без PASS); createInitialState(version)/equalModuloMode/структурный
  журнал/{state,dealt}/buildDamageContext единообразны во всех владельцах контракта;
  устаревшие формы (rejected.reason, createInitialState(seed/{seed})) отсутствуют
  в положительных примерах.

## History

| Date | Covered | Partial | Gaps | Notes |
|---|---|---|---|---|
| 2026-11-16 | 120 | 0 | 0 | Первая traceability (до ADR-0006/0007/0008/0010; покрытие по architecture.md) |
| 2026-11-19 | 113 | 7 | 0 | Независимый review: 7 partial (C1–C11), реестр TR зарегистрирован |
| 2026-11-20 | 120 | 0 | 0 | Ревизии ADR-0002/0006/0007/0008/0010 закрыли C1–C11; 7 partial → ✅ |
