# Epic: Presentation — App Store & Adapters

> **Layer**: Presentation
> **GDD**: design/ux/master-panel.md («Принципы», «Причины отклонения», «Детерминированный replay», «Стабильная адресация и dev-хук»; cross-cutting: design/gdd/game-concept.md — MVP)
> **Architecture Module**: app/store + app/adapters/{persistence, devhook}
> **Status**: Ready
> **Stories**: 1 created (1 Integration; Ready) — таблица ниже
> **Created**: 2026-12-14 (`/create-epics layer: presentation`, review mode lean — PR-EPIC skipped, Lean mode, not a PHASE-GATE)

## Overview

Zustand-адаптер между React и чистым reducer'ом (ADR-0004): `useGameStore`, узкие
селекторы, `dispatch(Action)` → `reduce(state, action)` → `set({state, rejected})`.
Store — **не второй владелец игрового состояния** и **владелец Action-лога**:
аппендит Action в локальный лог только при `rejected === null` (ADR-0010 Decision);
`RunState.journal` (русские строки) не является источником Action-лога и не
восстанавливает его; `serializeRun` получает лог из store. Store хранит последнее
отклонение (тип действия + русская причина), успешное действие очищает его
(TR-ux-005). Режим костей (физический/виртуальный) — app-local, не поле RunState
(ADR-0002/0006). Инициализация по architecture.md Phase 3: `createInitialState(version)`
(blank-state) → случайный сид app материализует один раз (`crypto.getRandomValues` →
uint32, ADR-0006) ДО логирования `INIT_RUN` → store инициализируется состоянием после
INIT_RUN → адаптеры подключаются после store. Эпик явно владеет `app/adapters/persistence`
(`saveRun`/`loadRun`: localStorage/JSON вне reducer, reducer не знает о Storage) и
`app/adapters/devhook` (`window.__GAME__ = {getState, getRejected, dispatch}` только при
`import.meta.env.DEV`, Vite 8; в production dev-модуль tree-shaken, литерал `"__GAME__"`
отсутствует в dist). Адаптерные истории уже существуют: REP-006/007
(production/epics/foundation-replay/story-006-persistence-adapter.md,
story-007-devhook-adapter.md, статус Blocked «до app store (Presentation-эпик)») —
store-история этого эпика снимает их блокер; сами истории остаются в эпике
foundation-replay, sprint-status обновляется владельцем при реализации.

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0001: Изоляция engine | UI не реализует механику; платформенные API (Storage/DOM) только в app; engine переиспользуется без browser API | LOW |
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | Единый `Transition {state, rejected}`; замкнутый union Action (19 типов); reject не меняет state/RNG/журнал; режим костей app-local | LOW |
| ADR-0004: Offline-панель | Локальное Vite/React-приложение без backend; Zustand — адаптер, не владелец состояния; `window.__GAME__` dev-only, отсутствует в production | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | Раздельные потоки world/playerRolls в RunState; ENTER_FACES не двигает потоки; случайный сид порождает app (crypto), engine принимает число; equalModuloMode | LOW |
| ADR-0010: Replay и персистентность (ревизия 2026-11-20) | RunRecord {version, seed, actions[]}; **store — владелец Action-лога, append только rejected===null**; материализованный сид INIT_RUN; несовместимая версия — отказ, не молча; персистентность — адаптер вне reducer | LOW |

Engine Risk эпика: LOW (все governing ADRs). Модуль `app/adapters/devhook` — MEDIUM
по architecture.md (`import.meta.env.DEV`, Vite 8 post-cutoff); сверка с
engine-reference/web/modules/vite.md обязательна при реализации.

ADR-0011 (UI-архитектура и доступность) — pending, до e2e/UI историй
(architecture.md «Приоритет запуска»). Store/адаптеры — не UI-истории: эпик Ready
без ADR-0011; браузерный smoke адаптеров идёт по golden-run протоколу
(docs/testing/golden-run.md), e2e-сценарии панели — в presentation-master-panel.

## GDD Requirements

Аспекты TR-ux, принадлежащие store/адаптерам (полная матрица —
docs/architecture/architecture-traceability.md, все 22 TR-ux ✅; UI-аспекты
005/006/021 и остальные TR — эпик presentation-master-panel).

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-ux-001 | Тонкий клиент reducer; состояние из Zustand; изменения только Action (store-контракт) | ADR-0001/0002/0004 ✅ |
| TR-ux-005 | Store хранит последнее отклонение (тип+русская причина); успешное действие очищает (аспект store; отображение причины — panel) | ADR-0002/0004 ✅ |
| TR-ux-006 | window.__GAME__ dev-only (аспект devhook; data-testid — panel) | ADR-0004 ✅ |
| TR-ux-018 | Версия+сид+журнал Action; экспорт/импорт JSON; несовместимая версия не играется (аспект persistence: saveRun/loadRun поверх engine serializeRun/replay — Complete в foundation-replay) | ADR-0010/0004 ✅ |
| TR-ux-019 | RNG только принятыми действиями; app-аспект: crypto-сид материализуется до INIT_RUN, скрытой случайности в app нет | ADR-0002/0006 ✅ |
| TR-ux-020 | Физика/виртуал одинаковый итог; app-аспект: режим app-local, ROLL/ENTER_FACES через один reducer, equalModuloMode | ADR-0006/0002 ✅ |
| TR-ux-021 | Доступность из состояния после reduce; атомарный set({state, rejected}), без UI-таймеров (аспект store-контракта) | ADR-0002/0006 ✅ |

**GDD Requirements Covered by ADRs**: 7 / 7. **Untraced requirements**: None.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- All acceptance criteria from `design/ux/master-panel.md` (аспекты store/replay/dev-хук) are verified
- Store: dispatch через замкнутый Action; Action-лог append только при rejected===null;
  rejected не меняет state/RNG/журнал; последнее отклонение хранится и очищается успехом
- REP-006 (persistence): round-trip save→load идентичен (same-mode deep-equal,
  кросс-режим equalModuloMode); битый JSON/несовместимая версия/quota → русская причина
  без падения панели; engine не импортирует Storage (статический скан)
- REP-007 (devhook): dev-сборка публикует ровно {getState, getRejected, dispatch};
  getState readonly (мутация возвращённого объекта не меняет store); production dist
  не содержит литерал "__GAME__" (build-проверка отдельным CI-скриптом)
- Бюджеты: reduce ≤5 мс, endTurnChain ≤16 мс, RunState+журнал ≤10 МБ не деградируют
- All Logic and Integration stories have passing test files in `tests/` (app jsdom-проект Vitest)
- All Visual/Feel and UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (браузерный smoke по golden-run протоколу: DOM ↔ getState/getRejected)

## Next Step

Stories созданы (1). Начать `/story-readiness production/epics/presentation-app-store/story-001-app-store.md`
→ `/dev-story`. Порядок: store-история первой → разблокировка REP-006/007 (stories эпика
foundation-replay; их AC уже зафиксированы, Manifest Version 2026-11-20). UI-экраны — эпик
presentation-master-panel (после store; UI/e2e-истории — после ADR-0011).

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [app/store — Zustand-адаптер reducer'а: dispatch, rejected, Action-лог, инициализация](story-001-app-store.md) | Integration | Ready | ADR-0004/0002/0010/0006/0001 |

> **QL-STORY-READY**: skipped — Lean mode (not a PHASE-GATE), 2026-12-14. QA-кейсы составлены
> из GDD/ADR/engine-reference при создании истории; валидация — `/story-readiness`.
> Адаптерные истории REP-006/007 остаются в эпике foundation-replay (Blocked «до app store»);
> story 001 снимает их блокер при готовности store. sprint-status обновляется владельцем при реализации.
