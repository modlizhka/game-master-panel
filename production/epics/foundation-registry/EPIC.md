# Epic: Foundation — Registry

> **Layer**: Foundation
> **GDD**: cross-cutting (все design/gdd/*.md — игровые числа только из реестра)
> **Architecture Module**: engine/data/registry (+ tools/gen-registry.mjs, CI-сверка)
> **Status**: Complete (4/4 stories, 2026-11-23)
> **Stories**: 4 implemented — генератор/Registry+drift/цепочка+Vite8/запрет хардкода; test:game 152 зелёных, build Vite 8 passes

## Overview

Data-driven конфигурация: генератор (plain node `.mjs`, yaml@2 dev-зависимость вне
engine) создаёт типизированный `src/engine/src/data/registry.ts` из
`design/registry/entities.yaml` — constants/items/formulas (метаданные, без
исполняемого кода)/damageTypes/entities/upgrades/tables (вариант A автора).
Артефакт коммитится; CI-сверка дрейфа артефакт↔yaml; явная цепочка генерации перед
typecheck/test (npm prebuild не покрывает tsc/vitest); детерминированный вывод
(сортировка ключей, без timestamp). Существующий CI-тест сверки tables с каноном
(`tests/unit/engine/registry_tables_sync.test.ts`) сохраняется и проходит.
Хардкод игровых значений в engine/app запрещён.

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0008: Data-driven конфигурация реестра (ревизия 2026-11-20) | Prebuild node-скрипт (не Vite-плагин); tables вариант A (derived_from + CI-сверка с каноном); коммит артефакта + CI-сверка дрейфа; явная генерация перед typecheck/test; детерминированный вывод; запрет генерации исполняемого кода из expression-строк; генератор не импортирует программный API typescript (нет до 7.1) | MEDIUM (Vite 8 сборка — сверено с modules/vite.md; генератор вне Vite, LOW) |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-dice-scoring-010 | dice_count из реестра; локальных коэффициентов оценки нет | ADR-0008 ✅ |
| TR-combo-001 | 7 независимых шкал; upgrade_level→multiplier из §7 (таблица через registry) | ADR-0008 ✅ |
| TR-combo-005 | Отсутствие записи = базовое состояние шкалы (уровень 0 = ×1) | ADR-0008 ✅ |
| TR-damage-order-004 | Ровно один тип из damage_types (закрытый перечень physical/fire/cold/holy) | ADR-0008 ✅ |
| TR-rewards-003 | Пулы E12/E15: items unique_per_run (данные реестра); равномерный выбор [ДОПУЩЕНИЕ] фиксируется в реестре/конфиге | ADR-0008 ✅ |
| TR-artifacts-001 | Записи реестра unique_per_run; category artifact (данные) | ADR-0008 ✅ |
| TR-run-005 | burning/frozen/ghost_variant реестра; immunity/vulnerability — данные entities | ADR-0008 ✅ |
| TR-run-010 | Избитый: HP÷этаж дробные как есть (enemy_slots данные; округлений нет) | ADR-0008 ✅ |
| TR-turn-machine-008 | base_lock_limit=1/бой (+Карандаш=2) — константа реестра (данные) | ADR-0008 ✅ |
| TR-turn-machine-012 | max_character_hp (начальное 100) / calculated_character_hp — записи реестра (данные) | ADR-0008 ✅ |

Untraced requirements: None.

Примечание о разделении: поведение (применение множителей, пулы выдач, пересчёт Лат)
закрывается Core/Feature-эпиками; здесь — типизированный доступ к данным, генерация,
сверка и запрет хардкода.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Registry типизирован и совпадает с entities.yaml (тест/CI); tables-сверка с каноном
  проходит (существующий registry_tables_sync.test.ts, мутационная чувствительность подтверждена)
- Повторный запуск генератора на тех же entities.yaml даёт побайтово идентичный файл
- Явная цепочка: typecheck и test:game/test:engine выполняются после генерации
  (или на закоммиченном артефакте с CI-сверкой дрейфа)
- Grep игровых чисел в engine/app вне Registry → пусто (кроме тестовых фикстур по канону)
- Сборка Vite 8 проходит с сгенерированным модулем (build.rolldownOptions, без deprecated опций)
- Все Logic и Integration stories have passing test files in `tests/`
- Все Visual/Feel и UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (для этого эпика не ожидаются)

## Next Step

Эпик реализован (4/4 Complete). Следующий: Foundation-верификация → Core-эпики. Артефакт registry.ts untracked — коммит за автором/lead.

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [Генератор gen-registry.mjs — детерминированный вывод YAML→registry.ts](story-001-generator-deterministic.md) | Logic | Complete | ADR-0008 |
| 002 | [Типизированный Registry — артефакт, коммит и CI-сверка дрейфа с entities.yaml](story-002-typed-registry-artifact-drift.md) | Integration | Complete | ADR-0008 |
| 003 | [Явная цепочка генерации перед typecheck/test и сборка Vite 8](story-003-generation-pipeline-ci.md) | Integration | Complete | ADR-0008 |
| 004 | [Запрет хардкода игровых значений — статический сканер engine/app вне Registry](story-004-hardcode-guard.md) | Logic | Complete | ADR-0008 |

> **QA Review (QL-STORY-READY)**: full mode, inline QA-оценка 2026-11-23 — все 4 stories
> ADEQUATE (13 тест-кейсов встроены; AC из ADR-0008/EPIC DoD, без выдуманных правил).
> Порядок: 001 → 002 → {003, 004}. Сверка tables с каноном — существующий
> registry_tables_sync.test.ts (сохраняется, не дублируется).
