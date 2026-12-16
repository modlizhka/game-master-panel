# ADR-0003: Размещение пакетов приложения в OCGS

## Status

Accepted

## Date

2026-11-16

## Context

Проект переносится в существующий каркас OCGS, где `design/`, `docs/` и `production/`
уже имеют назначение. Нужно сохранить этот процесс и одновременно использовать npm
workspaces с независимым engine и браузерным приложением. Дополнительный внешний слой
`packages/` размывал бы принадлежность исходного кода и OCGS-артефактов.

## Decision

Workspace-пакеты размещаются непосредственно под `src/`:

```text
src/engine/   @gm/engine — чистый TypeScript
src/app/      @gm/app — Vite + React + Zustand
```

Корневой `package.json` объявляет `src/engine` и `src/app` workspaces и общие команды
проверки. Тесты приложения и e2e принадлежат соответствующему пакету; production build
Vite создаётся в `src/app/dist/`.

OCGS-каталоги сохраняют свои роли: `design/RULES.md` остаётся каноном,
`design/registry/entities.yaml` — реестром сущностей, ADR находятся в
`docs/architecture/`, а исторические материалы — в `production/legacy-plans/`.
Фреймворк OCGS и его агенты не переписываются под приложение.

`/setup-engine` не подменяет этот layout выбором внешнего игрового движка: проект
ведётся как явное исключение из штатной настройки движка
([ADR-0005](adr-0005-setup-engine-exception.md), решение Q11
[docs/proposals/DECISIONS.md](../proposals/DECISIONS.md)).

## Consequences

### Positive

- Исходный код и OCGS-документация имеют понятные непересекающиеся границы.
- Корневые npm-команды работают с двумя пакетами через стандартные workspaces.
- Сохраняется существующая структура OCGS без параллельной конвенции `packages/`.

### Negative

- Настройки TypeScript, линтера и тестов должны корректно ограничивать workspace-корни.
- Часть универсальных OCGS-инструкций, рассчитанных на игровые движки, требует явной
  интерпретации для web/TypeScript.

### Neutral

- Имена npm-пакетов не определяют имена каталогов OCGS и не меняют канон.

## ADR Dependencies

| Field | Value |
| --- | --- |
| **Depends On** | ADR-0001, ADR-0002 |
| **Enables** | ADR-0004 и корневые команды lint/typecheck/test/e2e |
| **Blocks** | Альтернативный layout `packages/` |
| **Ordering Note** | Workspace-конфигурация предшествует появлению app и engine |

## Engine Compatibility

| Field | Value |
| --- | --- |
| **Engine** | npm workspaces + Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8, Vitest 5.1.0, Playwright 1.65.1 |
| **Domain** | Core / Build |
| **Knowledge Risk** | LOW |
| **References Consulted** | Существующий OCGS layout; `src/AGENTS.md`; `design/AGENTS.md` |
| **Post-Cutoff APIs Used** | None |
| **Verification Required** | Корневые команды обнаруживают оба workspace; Vite пишет в `src/app/dist/` |

## GDD Requirements Addressed

Foundational — no direct GDD requirement. Enables: реализация всех систем из
`design/RULES.md` в изолированном engine и их представление в browser app без изменения
структуры канона OCGS.

## Related

- [ADR-0001: Изоляция движка](adr-0001-engine-isolation.md)
- [ADR-0002: Детерминированный reducer](adr-0002-deterministic-reducer.md)
- [Карта проекта и команды](../PROJECT.md)
- [ADR-0005: Исключение из `/setup-engine`](adr-0005-setup-engine-exception.md)
