# Story 001: serializeRun — формат RunRecord и валидация записи

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/ux/master-panel.md` («Детерминированный replay»), `design/gdd/turn-machine.md` (E24 — фиксация сида)
**Requirement**: `TR-ux-018`, `TR-turn-machine-014` (аспект материализованного сида в записи)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010: Replay и персистентность (ревизия 2026-11-20); сид — ADR-0006 (ревизия 2026-11-20)
**ADR Decision Summary**: Владелец сериализации — `engine/core/replay`: `serializeRun(state, actions)` → `RunRecord {version, seed, actions[]}` — упорядоченный журнал ПРИНЯТЫХ Action. Первый action обязан быть `INIT_RUN` с материализованным `seed:number`; `record.seed` сверочный (E24) и обязан совпадать с `actions[0].seed`; запись без INIT_RUN/сида отклоняется.

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (чистый TS engine) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None (JSON; Storage — только app). Verification Required (ADR-0010): экспорт/импорт JSON воспроизводит состояние и журнал без потери порядка; serializeRun отклоняет запись без INIT_RUN первым или без материализованного seed.

**Control Manifest Rules (this layer)**:
- Required: `RunRecord = { version, seed, actions[] }`; первый action — INIT_RUN с материализованным `seed:number`; `record.seed` сверочный, совпадает с `actions[0].seed`; serializeRun отклоняет запись без INIT_RUN/сида (ADR-0010).
- Forbidden: логировать INIT_RUN без материализованного сида; `Math.random()`/`Date.now()`/недетерминированные источники и DOM/Storage внутри engine (ADR-0001/0002/0010).
- Guardrail: RunState + журнал ≤ 10 МБ на забег; RunRecord компактен (сид+действия).

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md` + ADR-0010 (ревизия 2026-11-20), scoped to this story (уточнения QL-STORY-READY):*

- [ ] AC-1: `serializeRun(state, actions)` → `RunRecord {version, seed, actions[]}`: `version = state.version`, `seed = state.seed` (сверочный, E24); actions копируются в новый массив без изменения порядка (включая ENTER_FACES с гранями, цели, GM_OVERRIDE); JSON round-trip (stringify→parse) без потерь полей и порядка; запись из одного INIT_RUN допустима.
- [ ] AC-2: Валидация записи: `actions[0]` обязан быть INIT_RUN с `seed:number` (целое); пустой массив, первый action не INIT_RUN, INIT_RUN без seed / seed не число / нецелое — отказ. **Канал отказа зафиксирован: `throw Error` с непустой русской причиной** (сигнатура ADR `serializeRun(state, actions): RunRecord` без error-поля). `record.seed` сверяется с `actions[0].seed` **как залогировано (строгое равенство)**: расхождение — отказ; целый сид вне [0, 2^32) нормализуется `>>>0` в `state.seed`, но остаётся сырым в логе → строгая сверка отклоняет такую запись (диапазон [0, 2^32) — ответственность app, ADR-0006).
- [ ] AC-3: serializeRun — чистая функция engine: не мутирует state/actions, не использует Math.random/Date/DOM/Storage; два вызова с идентичными входами → идентичная запись (deep-equal и JSON).
- [ ] AC-4: Мутационная чувствительность: (a) отключение валидации INIT_RUN/сида → тест AC-2 падает; (b) перестановка двух НЕкоммутирующих actions в записи → тест порядка/round-trip AC-1 падает; после отката мутации тесты зелёные, остаточных изменений нет.

---

## Implementation Notes

*Derived from ADR-0010 Decision / Key Interfaces:*

- Модуль `engine/core/replay` (kebab-case файлы); публичный API с doc-комментариями: `serializeRun(state: RunState, actions: Action[]): RunRecord`. Тип `RunRecord` — дословно по ADR-0010: `{ version: number; seed: number; actions: Action[] }`.
- Валидация до построения записи: `actions.length > 0`, `actions[0].type === 'INIT_RUN'`, `typeof actions[0].seed === 'number' && Number.isInteger(actions[0].seed)`; сверка `state.seed === actions[0].seed` строгая (как залогировано). Отказ — `throw new Error(русская причина)`; причины непустые, на русском (ADR-0001).
- `record.version = state.version`, `record.seed = state.seed`; `actions` копируются в новый массив (порядок сохраняется); мутация записи не затрагивает входной лог. Payload действий (грани/цели/разбивки) сериализуемы JSON без undefined/NaN.
- Отклонённые Action в журнал записи не попадают — лог приходит из store (владелец Action-лога, ADR-0010); serializeRun не фильтрует и не восстанавливает лог из `RunState.journal` (русские строки — не источник Action-лога).
- Чистота: без часов/DOM/Storage/сторонних библиотек; проверяется сканером изоляции engine-core story-001 и тестом AC-3.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: обработчик INIT_RUN и generateRun (здесь — только валидация записи).
- Story 003: replay(record), проверка версии, инкрементальное сравнение.
- Story 005: экспорт/импорт партий end-to-end и golden-run.
- Story 006: персистентность localStorage (app-адаптер, Blocked до app store).
- Владелец Action-лога между сейвами — app store (Presentation-эпик); журнал RunState — engine-core story-004.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: GAPS → REVISED). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: формат RunRecord, порядок, JSON round-trip
  - Given: node-Vitest; сконфигурированный RunState (`reduce(createInitialState(v), INIT_RUN{seed:42, players:1, classes:[Рыцарь], initiative:[p1]})`) и лог принятых Action [INIT_RUN, ROLL, ENTER_FACES{полные грани, цели}, GM_OVERRIDE{разбивка}, EVALUATE_ROLL]; входы deep-frozen
  - When: serializeRun(state, actions) → record; JSON.stringify → parse → record2; replay(record2) (после Story 003; до него — прямая reduce-цепочка)
  - Then: record.version === state.version; record.seed === state.seed === actions[0].seed; record.actions поэлементно deep-equal actions в том же порядке; record2 deep-equal record; проигрывание record2 даёт final, совпадающий с прямой reduce-цепочкой (journal.hash+length, rng, HP/стол/банк)
  - Edge cases: вложенные payload (грани/цели/GM_OVERRIDE) без потерь полей; запись из одного INIT_RUN; record.actions — новый массив (не ссылка на вход); в payload нет undefined/NaN (JSON-unsafe); мутация record не затрагивает входные actions

- **AC-2**: валидация записи, русская причина (throw Error)
  - Given: параметризованные невалидные входы: []; первый action ROLL; INIT_RUN без seed; seed:"42"; seed:4.5; seed:NaN; state.seed=42 при actions[0].seed=43 (расхождение сверки)
  - When: serializeRun на каждый случай
  - Then: throw Error с непустой русской причиной (/[а-яА-ЯёЁ]/, length>0); RunRecord не возвращается
  - Edge cases: seed=0 и 2^32−1 — валидны (положительный контроль); целый сид вне [0,2^32) (2^32, отрицательный) — строгая сверка «как залогировано» → отказ; валидная запись проходит

- **AC-3**: чистота и детерминизм
  - Given: шпионы Math.random/Date.now/performance.now/new Date; структурный скан импортов engine/replay (нет DOM/Storage/React); deep-frozen state/actions
  - When: два вызова serializeRun с идентичными входами
  - Then: результаты deep-equal и JSON-идентичны; входы не изменены (ссылки+структура); шпионы не вызваны; глобальное состояние не тронуто
  - Edge cases: вызовы между другими reduce — результат зависит только от входов; frozen-входы не вызывают throw (функция не пишет)

- **AC-4**: мутационная чувствительность (с откатом)
  - Given: in-memory мутации vi.mock: (a) no-op валидации INIT_RUN/сида; (b) перестановка двух НЕкоммутирующих actions (ROLL↔EVALUATE_ROLL либо INIT_RUN со вторым)
  - When: прогон AC-2 под мутацией (a); прогон AC-1 (порядок/round-trip) под мутацией (b)
  - Then: (a) тест отказа AC-2 красный; (b) тест порядка AC-1 красный; после restoreAllMocks — зелёный; рабочее дерево без изменений
  - Edge cases: не использовать перестановку идентичных/коммутирующих actions (мутация не детектируется); откат подтверждён повторным зелёным прогоном

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/replay_serialize.test.ts` — must exist and pass

**Status**: [x] Created and passing — `tests/unit/engine/replay_serialize.test.ts` (17 тестов: AC-1 ×5, AC-2 ×7, AC-3 ×3, AC-4 ×2)

**Implementation**: `src/engine/src/core/replay.ts` — `RunRecord {version, seed, actions}` + `serializeRun(state, actions)` по ADR-0010 (валидация: непустой лог, actions[0]=INIT_RUN, материализованный целый seed, строгая сверка state.seed===actions[0].seed; отказ — throw Error с русской причиной; version=state.version; actions копируются в новый массив). replay(record)/INIT_RUN handler/generateRun не реализованы (story-002/003, Out of Scope).

**Verification (2026-11-23)**:
- `npm run typecheck` — зелёный (tsc -b src/engine src/app + tests/tsconfig.json)
- `npm run test:engine` — 13 файлов / 191 тест passed (включая engine_isolation: скан replay.ts — 0 нарушений; registry_pipeline — зелёный)
- `npm run test:game` — 14 файлов / 194 теста passed
- AC-4 мутации с откатом: (a) tmpdir-мутант replay.ts с отключённой валидацией принимает невалидные записи → AC-2 красный; (b) перестановка ROLL↔EVALUATE_ROLL ломает порядок/журнал → AC-1 красный; после отката (rmSync/restore) тесты зелёные, рабочее дерево без изменений

---

## Dependencies

- Depends on: внешние (эпик foundation-engine-core): story-005 (RunState/createInitialState), story-006 (union Action/reduce) must be DONE
- Unlocks: Story 003, Story 005, Story 006
