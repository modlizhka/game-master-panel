# ADR-0005: Исключение проекта из `/setup-engine`

## Status

Accepted

## Date

2026-11-16

## Context

Штатный навык OCGS `/setup-engine` предлагает игровые движки (Godot, Unity, Unreal,
SFML, Raylib, Bevy) и не описывает стек web/TypeScript (Vite + React + Zustand),
заданный для этого проекта в `AGENTS.md`. Расширение OCGS web-целью потребовало бы
переписывания фреймворка под одно приложение. Решение принято автором
([docs/proposals/DECISIONS.md](../proposals/DECISIONS.md), Q11): проект ведётся как
явное исключение, а не как цель штатной настройки движка.

## Decision

Проект исключён из `/setup-engine`:

- стек задаётся в `AGENTS.md` (TypeScript, React 19 + Zustand, Vite, npm workspaces
  под `src/`, Vitest, Playwright) и не подменяется выбором внешнего игрового движка;
- `docs/framework/technical-preferences.md` заполняется вручную с явной пометкой,
  что проект — исключение из штатной настройки;
- engine-модули OCGS (`engine-godot`, `engine-unity`, `engine-unreal`, `engine-sfml3`,
  `engine-raylib`, `engine-bevy`) не устанавливаются;
- работа идёт через специалистов проекта: `gm-rules-auditor`, `gm-engine-specialist`,
  `gm-ui-specialist`, `gm-e2e-specialist`; API Godot и других игровых движков им
  не делегируются.

Layout приложения определяется [ADR-0003](adr-0003-ocgs-layout.md) и этим решением
не меняется.

## Consequences

### Positive

- Стек остаётся целевым для панели ГМа без адаптации под игровой фреймворк.
- OCGS-процесс (design/, docs/, production/, ADR, quality gates) сохраняется без
  переписывания фреймворка.
- Исключение зафиксировано явно: будущие агенты не пытаются «доустановить» движок.

### Negative

- Часть универсальных OCGS-инструкций, рассчитанных на игровые движки, требует явной
  интерпретации для web/TypeScript.
- Ручное заполнение технических предпочтений нужно поддерживать в актуальном состоянии
  при изменении стека.

### Neutral

- Исключение касается только настройки движка; канон механик и реестр сущностей
  не затрагиваются.

## ADR Dependencies

| Field | Value |
| --- | --- |
| **Depends On** | ADR-0003 |
| **Enables** | Реализацию через `gm-*` специалистов без engine-модулей OCGS |
| **Blocks** | Установку engine-модулей OCGS и подмену стека через `/setup-engine` |
| **Ordering Note** | Решение принято до появления workspace-пакетов; действует на всём протяжении проекта |

## Engine Compatibility

| Field | Value |
| --- | --- |
| **Engine** | npm workspaces + Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8, Vitest 5.1.0, Playwright 1.65.1 (вне каталога `/setup-engine`) |
| **Domain** | Core / Process |
| **Knowledge Risk** | LOW |
| **References Consulted** | `AGENTS.md`; `docs/proposals/DECISIONS.md` (Q11); ADR-0003 |
| **Post-Cutoff APIs Used** | None |
| **Verification Required** | Engine-модули OCGS не установлены; technical-preferences содержит пометку об исключении |

## GDD Requirements Addressed

Foundational — no direct GDD requirement. Решение процессное (Q11 реестра решений):
фиксирует, каким стеком реализуются системы из `design/RULES.md`, не изменяя механику.

## Related

- [ADR-0003: Размещение пакетов приложения в OCGS](adr-0003-ocgs-layout.md)
- [Принятые решения (Q11)](../proposals/DECISIONS.md)
- [Реестр решений канона](../OPEN_QUESTIONS.md)
- [Карта проекта и команды](../PROJECT.md)