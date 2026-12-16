# Epic: Foundation — Replay & Persistence

> **Layer**: Foundation
> **GDD**: cross-cutting (design/ux/master-panel.md — replay/dev-хук; design/gdd/turn-machine.md — инициализация E24; design/gdd/custom-dice.md — воспроизводимость)
> **Architecture Module**: engine/core/replay + app/adapters/{persistence, devhook}
> **Status**: Engine-часть Complete (5/5 stories 001-005, 2026-11-24); adapter 006/007 Blocked до app store (Presentation)
> **Stories**: 7 created (3 Logic, 4 Integration; 001-005 Complete, 006/007 Blocked) — таблица ниже

## Overview

Воспроизводимость забега: формат `RunRecord {version, seed, actions[]}`,
`serializeRun`/`replay` (владелец — engine/core/replay), инкрементальное сравнение
по хеш-цепочке журнала + ветвям RunState (без массива снимков, O(N) вместо O(N²)),
отказ несовместимой версии с причиной. Первый action — INIT_RUN с материализованным
сидом (app разрешает random→crypto.getRandomValues до логирования); generateRun —
внутри обработчика INIT_RUN. Персистентность — app-адаптер (localStorage/JSON) вне
reducer; dev-only `window.__GAME__` {getState, getRejected, dispatch} отсутствует в
production-сборке. App store — владелец Action-лога (append только при rejected===null).

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0010: Replay и персистентность (ревизия 2026-11-20) | RunRecord; структурно-разделяемый журнал; инкрементальное сравнение; материализованный сид INIT_RUN (serializeRun отклоняет запись без него); createInitialState(version) blank-state; версия — отказ не молча; store — владелец Action-лога | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | Раздельные потоки в RunState; replay детерминирован в обоих режимах; equalModuloMode | LOW |
| ADR-0004: Offline-панель | State в памяти страницы; персистентность вне reducer; window.__GAME__ dev-only, отсутствует в production | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-ux-018 | Версия RunState + сид + журнал Action; экспорт/импорт JSON; несовместимая версия не играется молча | ADR-0010 ✅ |
| TR-turn-machine-014 | Инициализация E24: игроки→классы→сид (given/random)→инициатива→Алтарь; сид фиксируется (INIT_RUN, материализованный сид) | ADR-0010/0006 ✅ |
| TR-combo-007 | Полный сброс очищает уровни (§5.4) — replay от начального состояния / NEW_RUN | ADR-0010 ✅ |
| TR-run-011 | Гибель одного — пропуск инициативы; полная — сброс забега (§5.4) — NEW_RUN → новое начальное состояние (engine-часть) | ADR-0010 ✅ |
| TR-rewards-009 | undo/redo в union нет; replay по журналу действий | ADR-0002/0010 ✅ |
| TR-custom-dice-008 | Сид+действия воспроизводят грани/расколы/разрушения/журнал при повторном проигрывании | ADR-0006/0010 ✅ |
| TR-ux-006 | data-testid; window.__GAME__ dev-only (devhook-адаптер) | ADR-0004 ✅ |
| TR-ux-017 | Экран поражения → новый забег (§5.4) — NEW_RUN engine-часть (UI экрана — Presentation) | ADR-0010 ✅ |

Untraced requirements: None.

Примечание о разделении и порядке: engine-часть replay (serializeRun/replay/версии)
независима от UI и реализуется первой; app-адаптеры (persistence/devhook) и Action-лог
store подключаются после появления app store (Presentation-эпик) — story-порядок
внутри эпика учитывает эту зависимость (адаптерные stories могут быть Blocked до
store, engine-часть — нет). data-testid — ответственность Presentation; здесь только
devhook-контракт.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Экспорт физической и виртуальной партии → импорт → равные итоги по equalModuloMode
- serializeRun отклоняет запись без INIT_RUN первым или без материализованного seed
- Несовместимая версия RunRecord → отказ с русской причиной, не молчаливое проигрывание
- Replay длинной партии: инкрементальное сравнение, без массива снимков; бюджеты
  reduce ≤5 мс / цепочка ≤16 мс не деградируют на лимите журнала 10 МБ
  (мутация: плоский append → тест производительности падает)
- golden-run: два независимых прогона одного сида → один результат (docs/testing/golden-run.md)
- Production-сборка не содержит window.__GAME__ (проверка build)
- Все Logic и Integration stories have passing test files in `tests/`
- Все Visual/Feel и UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (devhook smoke — визуальная проверка браузера по golden-run протоколу)

## Next Step

Stories созданы (7). Engine-часть Ready: начать `/story-readiness production/epics/foundation-replay/story-001-serialize-run.md` → `/dev-story` по порядку зависимостей (сначала engine-core 005/006). Adapter-stories 006/007 Blocked до app store (Presentation-эпик).

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [serializeRun — формат RunRecord и валидация записи](story-001-serialize-run.md) | Logic | Complete | ADR-0010/0006 |
| 002 | [Обработчик INIT_RUN — конфигурация партии (E24) и generateRun внутри reduce](story-002-init-run-handler.md) | Integration | Complete | ADR-0010/0006 |
| 003 | [replay(record) — детерминированное проигрывание, инкрементальное сравнение и отказ версии](story-003-replay.md) | Logic | Complete | ADR-0010/0006 |
| 004 | [NEW_RUN — полный сброс забега и replay от начального состояния](story-004-new-run-reset.md) | Logic | Complete | ADR-0010/0002 |
| 005 | [Экспорт/импорт партии, golden-run воспроизводимость и бюджеты длинного replay](story-005-roundtrip-golden-run.md) | Integration | Complete (AC-5 DEFERRED) | ADR-0010/0006/0004 |
| 006 | [app/adapters/persistence — save/load вне reducer](story-006-persistence-adapter.md) | Integration | **Blocked** (до app store, Presentation) | ADR-0004/0010 |
| 007 | [app/adapters/devhook — window.__GAME__ dev-only](story-007-devhook-adapter.md) | Integration | **Blocked** (до app store, Presentation) | ADR-0004 |

> **QA Review (QL-STORY-READY)**: GAPS → REVISED 2026-11-23 (уточнены AC 001/002/003/005:
> канал отказа serializeRun — throw Error с русской причиной; строгая сверка сида «как залогировано»;
> initiative — точная перестановка партии; каркас маршрута — RULES §8.1; replay(record, reference?)
> и 0-based divergedAt; reject при replay → {ok:false, divergedAt:k}; цель мутации golden-run —
> потребляемое реестровое значение; 30 тест-кейсов встроены в stories). 004/006/007 — ADEQUATE;
> 006/007 Blocked намеренно до app store (Presentation), не GAPS. DEFERRED-аспекты: контент
> генерации/расколов (Feature, ADR-0009 Accepted 2026-12-09), оценка §3.2/банк и браузерный golden-battle
> (Core dice-scoring + Presentation), data-testid/UI поражения (Presentation).
> Порядок: engine-core {005,006} → 001 → 002 → 003 → 004 → 005; 006/007 — после app store.
> Внешние зависимости: engine-core stories 002/003/004/005/006/009, foundation-registry.
