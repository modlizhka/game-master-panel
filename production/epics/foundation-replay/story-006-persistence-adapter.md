# Story 006: app/adapters/persistence — save/load вне reducer (localStorage/JSON)

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete (2026-12-14; code review qwen4-max PASS)
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

> **РАЗБЛОКИРОВАНО 2026-12-14**: app store готов и верифицирован (presentation-app-store story-001, `src/app/src/store/game-store.ts`, 30 тестов). Контрактный вопрос journal carry vs segment решён: **segment** (утверждено пользователем 2026-12-14) — принятый NEW_RUN обнуляет журнал (`reducer.ts` ветка NEW_RUN возвращает blank без appendEvent), граница персистентного журнала = INIT_RUN, уведомление о сбросе — app/UI-канал вне журнала. `serializeRun→JSON→importRun→replay` после NEW_RUN-цикла воспроизводит живой state, включая журнал (обычный зелёный тест `tests/integration/app/game_store.test.ts:523`). Persistence round-trip разблокирован к реализации.


## Context

**GDD**: `design/ux/master-panel.md` («Детерминированный replay»: экспорт/импорт JSON; «Стабильная адресация и dev-хук»)
**Requirement**: `TR-ux-018` (аспект персистентности: экспорт/импорт JSON, несовместимая версия не играется молча)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0004: Offline-панель; ADR-0010: Replay и персистентность (ревизия 2026-11-20)
**ADR Decision Summary**: Персистентность — `app/adapters/persistence` (localStorage/JSON-файл), вне reducer; reducer не импортирует Storage. Save вызывает serializeRun; load — replay/восстановление. Владелец Action-лога между сейвами — app store: аппендит Action только при `rejected === null`; `RunState.journal` (русские строки) не является источником Action-лога и не восстанавливает его; serializeRun получает лог из store.

**Engine**: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vitest 5.1.0 (app jsdom) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None (JSON, localStorage — только в app-адаптере). Verification Required (ADR-0004): сценарий работает без backend; (ADR-0010): экспорт/импорт воспроизводит состояние и журнал; несовместимая версия не проигрывается молча.

**Control Manifest Rules (this layer)**:
- Required: save/load — адаптер вне reducer (`app/adapters/persistence`); reducer не знает о Storage (ADR-0004 + architecture.md Phase 3). Store — владелец Action-лога, append только rejected===null (ADR-0010).
- Forbidden: импортировать localStorage/Storage внутри `@gm/engine`; прямая мутация состояния из UI/Zustand — только замкнутый Action и reducer; молчаливое проигрывание несовместимой версии.
- Guardrail: RunState + журнал ≤ 10 МБ; вкладка ≤ 256 МБ; offline, без сети.

---

## Acceptance Criteria

*From ADR-0010 Decision + ADR-0004 + architecture.md Phase 3 (save/load path), scoped to this story:*

- [x] AC-1: `saveRun`: store передаёт state + Action-лог (append только `rejected === null`) в serializeRun → RunRecord → JSON в localStorage; reducer/engine не импортируют Storage (статический скан); отклонённые actions в лог не попадают; serializeRun получает лог store (не RunState.journal). — `persistence.ts:saveRun`; тесты AC-1 ×4 (вкл. скан).
- [x] AC-2: `loadRun`: JSON из localStorage → валидация структуры RunRecord → replay(record) → store инициализируется final; несовместимая версия / битый JSON / расхождение record.seed → русская причина пользователю, состояние не подменяется молча (прежнее сохранено); необработанного исключения нет. Ключ отсутствует (первый запуск) → чистое начальное состояние без ошибки. — `persistence.ts:loadRun`; тесты AC-2 ×7.
- [x] AC-3: Round-trip save→load в jsdom-тесте на store-фикстуре: итоговые состояние и журнал идентичны исходным (same-mode deep-equal; кросс-режим equalModuloMode); порядок действий сохранён; повторный save→load идемпотентен. — тесты AC-3 ×5; кросс-режимная пара — на roll-фикстурах (Foundation-граница altar→roll DEFERRED, паттерн engine story-005 replay_roundtrip).
- [x] AC-4: Storage-ошибки (QuotaExceededError / недоступен / private-mode) обрабатываются адаптером с русской причиной, без падения панели (нет unhandled exception/rejection); engine не знает о Storage; quota при save не повреждает прежнюю запись. — тесты AC-4 ×4 (шпионы Storage.prototype + vi.stubGlobal).

---

## Implementation Notes

*Derived from ADR-0010 Decision + ADR-0004 + architecture.md Phase 3:*

- Модуль `app/adapters/persistence` (kebab-case); публичный API с doc-комментариями: `saveRun`, `loadRun`. Адаптер — тонкий: сериализация/проигрывание принадлежат engine (serializeRun/replay), адаптер только Storage/JSON и surfaced-ошибки.
- Action-лог — владелец store (Presentation): append только при `rejected === null`; журнал RunState (русские строки) не источник и не восстанавливает лог. При load лог восстанавливается из record.actions (принятые), не из журнала.
- Валидация импорта до replay: структура RunRecord {version:number, seed:number, actions:array}, actions[0]=INIT_RUN с seed:number (контракт Story 001); ошибки — русские причины через адаптер/store, не throw наружу без обработки.
- Storage-ключ и формат JSON фиксируются реализацией; версия схемы — record.version; несовместимая версия → отказ replay (Story 003) surfaced пользователю.
- Тесты — jsdom app-проект Vitest на store-фикстуре (минимальный Zustand-адаптер dispatch/rejected); после появления полноценного store (Presentation) — интеграция с ним и e2e.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001/003/005: serializeRun/replay/экспорт-импорт (engine-часть, Ready независимо).
- App store (владелец Action-лога, dispatch, rejected) — Presentation-эпик (внешняя зависимость; удовлетворена 2026-12-14, story-001).
- Story 007: devhook window.__GAME__.
- UI экранов сохранения/загрузки, data-testid — Presentation-эпик.
- Snapshot-кэш поверх replay, миграции версий — будущее (ADR-0010).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: ADEQUATE; статус BLOCKED намеренно до app store — не GAPS). Кейсы — для разблокировки; jsdom app-проект. The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: saveRun — только принятые actions, engine без Storage
  - Given: jsdom; store-фикстура с dispatch; localStorage доступен; скан импортов engine
  - When: dispatch принятых actions + один rejected (нелегальный ROLL вне фазы); saveRun(state, лог)
  - Then: localStorage JSON = RunRecord; record.actions — только rejected===null в порядке dispatch; rejected отсутствует; reducer/engine не импортируют Storage (статический скан); serializeRun получает лог store (не RunState.journal)
  - Edge cases: лог из одного INIT_RUN сохраняется; rejected сразу после INIT_RUN исключён; журнал RunState (русские строки) не источник Action-лога (шпион: передан лог store)

- **AC-2**: loadRun — валидация + replay, русская причина
  - Given: jsdom; варианты localStorage: валидная запись; несовместимая версия; битый JSON ("{oops"); расхождение record.seed
  - When: loadRun() на каждый вариант
  - Then: валидная → store инициализирован final replay (состояние+журнал совпадают); невалидная → русская причина пользователю (ошибка адаптера/rejection store), состояние не подменяется молча (прежнее сохранено); необработанного исключения нет
  - Edge cases: ключ отсутствует (первый запуск) → чистое начальное состояние без ошибки; версия текущая, но actions повреждены → ошибка replay surfaced; load не мутирует JSON

- **AC-3**: round-trip save→load (jsdom)
  - Given: store-фикстура с партией (физический+виртуальный сегменты, GM_OVERRIDE, цели)
  - When: saveRun → очистка store → loadRun
  - Then: итоговые состояние и журнал идентичны исходным (same-mode deep-equal; кросс-режим equalModuloMode); порядок действий сохранён; повторный save→load идемпотентен
  - Edge cases: кросс-режимная запись — equalModuloMode true, строгий equal false; длинная партия — load в бюджете replay

- **AC-4**: Storage-ошибки без падения панели
  - Given: jsdom; mock localStorage.setItem → QuotaExceededError; getItem throw / storage недоступен (эмуляция private-mode)
  - When: saveRun / loadRun
  - Then: адаптер возвращает русскую причину; панель не падает (нет unhandled exception/rejection); engine не знает о Storage; состояние сохранено
  - Edge cases: quota при save не повреждает прежнюю запись; повторные отказы — стабильная ошибка без накопления

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/app/persistence_adapter.test.ts` (jsdom app-проект) — создан, проходит. Отклонение от исходной строки: путь `tests/integration/engine/…` саморечив (engine-проект node-only, jsdom — app-проект); фактический путь — app-проект, vitest include `tests/integration/app/**/*.test.{ts,tsx}` уже существует (правка конфига не потребовалась). Аналогичное отклонение зафиксировано REP-007.
- Manual/e2e: браузерный save/load smoke — за Presentation e2e (Out of Scope: UI экранов сохранения/загрузки нет); API адаптера покрыт jsdom-интеграцией на реальном store.

**Реализация (2026-12-14, /dev-story lean)**:
- `src/app/src/adapters/persistence.ts` (создан): `saveRun(state, actionLog)` / `loadRun()` / `RUN_STORAGE_KEY='gm-panel.run'`; результат-объекты `{ok:true,…}|{ok:false,reason}` (русская причина, throw наружу нет). Адаптер тонкий: serializeRun/importRun/replay — engine; адаптер только JSON ⇄ localStorage и surfaced-ошибки. Storage-отказ: QuotaExceededError → «переполнено», иначе «недоступно» (имя ошибки, не числовой code). Первый запуск (null) → blank-state текущей версии + пустой лог без ошибки.
- Seam гидрации (минимальное расширение init-канала store, ADR-0010): `createGameStore(initialRun?, initialActionLog?)` — второй опциональный параметр конструирования (`src/app/src/store/game-store.ts`, gameStoreCreator/createGameStore); `loadRun()` возвращает `{run, actionLog}` (final replay + record.actions) для этого вызова. Runtime-канал записи не добавлен: единственный канал изменений по-прежнему dispatch; React-синглтон useGameStore не тронут; все 30 тестов store зелёные без правок. Альтернатива (store.setState из адаптера) отклонена: второй канал мутации вне dispatch нарушил бы контракт store.
- `tests/integration/app/persistence_adapter.test.ts` (создан, 20 тест-функций): AC-1 ×4, AC-2 ×7, AC-3 ×5, AC-4 ×4. Фикстуры seed=16/27 (конвенция game_store/replay_modes), реальный jsdom localStorage; шпионы engine-контракта (serializeRun/importRun/replay через vi.mock importOriginal) и Storage.prototype (jsdom IDL-обёртка резолвит методы через прототип). Foundation-граница задокументирована в шапке: полный round-trip через loadRun — на достижимых записях (INIT_RUN + SET_AUTO_ROLLS×N, NEW_RUN-цикл segment); кросс-режимная пара (ROLL/ENTER_FACES + GM_OVERRIDE + FISHING_ROD) — equalModuloMode=true/строгий equal=false на roll-фикстурах, записи адаптера JSON-без потерь, loadRun поведенческой записи surfaced-отказ фазового gate (не молчаливая подмена).

**Проверки (2026-12-14)**:
- `npm run typecheck` — exit 0.
- `npm run test:app` — 4 файла, 68 passed (68), 0 failed (30 store + 15 devhook + 20 persistence + 3 index).
- `npm run test:engine` — 62 файла, 1708 passed (1708), 0 failed (сканы изоляции/хардкода зелёные: engine без Storage, app-продукт без числовых литералов).
- Targeted: `npx vitest run --project app tests/integration/app/persistence_adapter.test.ts` — 20 passed (20), exit 0.

**Lean skips**: QL-STORY-READY / LP-CODE-REVIEW / QL-TEST-COVERAGE — skipped (lean mode, production/review-mode.txt); директорские агенты не спавнились.

**Status**: [x] Created and passing (2026-12-14)

**Completion-ready note (2026-12-14)**: AC-1..4 закрыты, все гейты зелёные (typecheck/app/engine/targeted). Seam — init-канал createGameStore(run, actionLog), runtime-мутаций нет. Out of Scope соблюдён: src/engine не тронут, UI/devhook/sprint-status не тронуты. Готово к /code-review `src/app/src/adapters/persistence.ts` `src/app/src/store/game-store.ts` `tests/integration/app/persistence_adapter.test.ts` → /story-done.

---

## Dependencies

- Depends on: Story 001, Story 003, Story 005 must be DONE; внешние: engine-core story-006 (reduce); **app store (Presentation-эпик) — удовлетворён 2026-12-14***
- Unlocks: персистентность забега в панели (после Presentation); e2e save/load

## Completion Notes
**Completed**: 2026-12-14
**Criteria**: 4/4 passing
**Deviations**: None blocking; Foundation-граница задокументирована: полный поведенческий load невозможен в каркасе (altar→roll DEFERRED) — surfaced-отказ фазового gate с русской причиной, кросс-режимное равенство проверяется на roll-фикстурах; путь теста уточнён на tests/integration/app (engine-проект node-only). P3 наблюдения ревью (не блокируют): replay в loadRun вне try/catch — станет значимо при включении altar→roll в Core (ENTER_FACES без faces); seed вне [0, 2^32) нормализуется >>>0, а saveRun затем откажет по E24 — корень в engine validateRecord, не в адаптере
**Test Evidence**: Integration: `tests/integration/app/persistence_adapter.test.ts` (20 тестов: AC-1 ×4, AC-2 ×7, AC-3 ×5, AC-4 ×4); seam: `createGameStore(initialRun?, initialActionLog?)` — construction-time, без runtime-канала; `npm run test:app` 68/68, `npm run test:engine` 1708/1708, `npm run typecheck` exit 0 (перепроверено родителем после всех правок)
**Code Review**: Complete (2026-12-14, qwen4-max, PASS с confidence 0.9; ревьюер лично прогнал targeted 20/20 и app 68/68, проверил seam-направление импортов, порядок importRun→replay по invocationCallOrder, иммутабельность хранимой JSON, quota/missing-storage ветки, русский язык всех причин)
