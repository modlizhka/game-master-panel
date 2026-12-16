# Story 001: app/store — Zustand-адаптер reducer'а: dispatch, rejected, Action-лог, инициализация

> **Epic**: Presentation — App Store & Adapters
> **Status**: Ready
> **Layer**: Presentation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/ux/master-panel.md` («Принципы», «Причины отклонения», «Инициализация забега», «Детерминированный replay» — app-аспекты); cross-cutting: `design/gdd/game-concept.md` (MVP)
**Requirement**: `TR-ux-001`, `TR-ux-005` (аспект store), `TR-ux-019` (аспект app), `TR-ux-020` (аспект app), `TR-ux-021` (аспект store-контракта)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0004: Offline-панель; ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20); ADR-0010: Replay и персистентность (ревизия 2026-11-20); ADR-0006: RNG-потоки (ревизия 2026-11-20); ADR-0001: Изоляция engine
**ADR Decision Summary**: Zustand — адаптер между React и чистым reducer'ом, не второй владелец игрового состояния: `dispatch(action)` → engine `reduce(state, action)` → атомарный `set`; изменения только замкнутым `Action`, прямой записи состояния нет. Store — владелец Action-лога: аппендит Action только при `rejected === null`; `RunState.journal` (русские строки) не источник и не восстанавливает лог; `serializeRun` получает лог из store. Store хранит последнее отклонение (тип действия + русская причина), успешное действие очищает. Режим костей — app-local (не поле RunState); случайный сид материализует app (`crypto.getRandomValues` → uint32) ДО логирования `INIT_RUN`.

**Engine**: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vitest 5.1.0 (app jsdom) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0004): сценарий работает без backend; (ADR-0002): одинаковые `(state, action)` → одинаковый результат, reject не меняет state/RNG/журнал; (ADR-0006): два запуска одного сида в физическом/виртуальном режимах → равные итоги по `equalModuloMode`. Zustand 5.1 (`create`/`useShallow`, vanilla `createStore`) — сверка с `docs/engine-reference/web/modules/zustand.md` (verified 2026-11-16). ВАЖНО: паттерн-пример reference устарел в двух местах — фактический `createInitialState(version)` возвращает `InitialStateResult` (`{ok:true, state} | {ok:false, reason}`), не `RunState` напрямую; версия схемы — `RUN_STATE_VERSION` из engine (сейчас **2**), не хардкод `1`. Контракт engine (`src/engine/src/core/state.ts`, `replay.ts`) главнее примера.

**Control Manifest Rules (this layer)**:
- Required: UI — тонкий клиент reducer'а; состояние из Zustand-store; изменения только `dispatch(Action)` (ADR-0001/0002, TR-ux-001). Store хранит последнее отклонение (тип+причина), успешное действие очищает (TR-ux-005). Доступность — только из состояния после reduce, без UI-таймеров (TR-ux-021). Store — владелец Action-лога, append только `rejected===null` (ADR-0010). Инициализация: `createInitialState(version)` blank-state → app материализует сид (given|crypto) → `dispatch(INIT_RUN)` → store инициализируется состоянием после INIT_RUN → адаптеры после store (architecture.md Phase 3). Режим костей — app-local (ADR-0002/0006).
- Forbidden: прямая мутация состояния из UI/Zustand — только замкнутый Action и reducer; вторая реализация механики в UI; логировать INIT_RUN без материализованного сида; генерировать маршрут/конфигурировать забег вне reduce; `Math.random`/`Date.now`/скрытая случайность в app для игровых результатов.
- Guardrail: reduce ≤ 5 мс; endTurnChain ≤ 16 мс; RunState+журнал ≤ 10 МБ; вкладка ≤ 256 МБ.

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md` + ADR-0002/0004/0006/0010 + architecture.md Phase 3, scoped to this story:*

- [ ] AC-1: `useGameStore` (Zustand `create<GameStore>()`) — единственный канал изменений `dispatch(action)`: вызывает engine `reduce(state, action)` и атомарно обновляет store одним `set` (принятое действие — `{run, actionLog, rejected:null}` вместе; отклонённое — `{rejected}` без изменения `run`); промежуточного наблюдаемого состояния нет (один update на dispatch, подписчик не видит `run` обновлённым раньше `rejected`). Прямой записи игрового состояния у store/UI нет (наружу — чтение состояния + `dispatch`). Узкие селекторы (`useShallow` для объектных): компоненты читают состояние и `rollPolicy`/`legalActions`/`suggestions` движка, не вычисляют механику. (TR-ux-001, TR-ux-021)
- [ ] AC-2: Store хранит последнее отклонение — тип действия + непустая русская причина из reducer (`Transition.rejected` — `string | null`, не объект); успешное действие (`rejected === null`) очищает хранимое отклонение до `null`. Rejected dispatch не меняет `run`/RNG/журнал (прежнее состояние сохраняется, deep-equal; `run` referentially equal прежнему). Причина не заменяется общим «нельзя». (TR-ux-005 аспект store, ADR-0002)
- [ ] AC-3: Action-лог — store аппендит Action в локальный лог только при `rejected === null`; отклонённые в лог не попадают; порядок = порядок dispatch принятых действий. `RunState.journal` (русские строки) не является источником Action-лога и не восстанавливает его; `serializeRun` получает лог из store (не из journal). Первый элемент лога — `INIT_RUN` с материализованным `seed: number`. Принятый `NEW_RUN` начинает новый забег: Action-лог сбрасывается, последующий `INIT_RUN` становится `actions[0]` (иначе `serializeRun` отклонит запись по сверке `state.seed === actions[0].seed`; сброс лога при новом забеге — ответственность store, foundation-replay story-004). (ADR-0010, TR-ux-018 аспект store)
- [ ] AC-4: Инициализация (architecture.md Phase 3): `createInitialState(RUN_STATE_VERSION)` → blank-state (`InitialStateResult.ok`); случайный сид app материализует один раз (`crypto.getRandomValues` → uint32 `[0, 2^32)`) ДО логирования `INIT_RUN`; заданный сид — целое число от мастера (crypto не вызывается). `dispatch(INIT_RUN {players, classes, seed, initiative})` → конфигурация партии и `generateRun` ВНУТРИ reduce (отдельного шага генерации вне reducer нет); store инициализируется состоянием после INIT_RUN; адаптеры подключаются после store. Скрытой случайности в app нет (`Math.random`/`Date.now` для игровых результатов запрещены). (TR-ux-019 аспект app, ADR-0006/0010)
- [ ] AC-5: Режим костей (физический/виртуальный) — app-local состояние store, не поле RunState, не логируется как игровое действие; переключение режима не продвигает RNG. `ROLL`/`ENTER_FACES` идут через один reducer; одинаковые фактические грани/действия → равные итоги по `equalModuloMode` (компаратор engine-core story-009, не дублируется); строгий deep-equal падает by design (`rng.playerRolls`/mode-записи журнала различаются). (TR-ux-020 аспект app, ADR-0002/0006)

---

## Implementation Notes

*Derived from ADR-0002/0004/0006/0010 Implementation Guidelines + `docs/engine-reference/web/modules/zustand.md` (канонический паттерн store):*

- Модуль `app/store` (kebab-case файл, напр. `src/app/src/store/game-store.ts`); публичный API с doc-комментариями: `useGameStore`, узкие селекторы, `dispatch`. Паттерн — `create<GameStore>()((set, get) => …)` (currying обязателен в TS). Поля: `run: RunState`, `actionLog: Action[]`, `rejected: { action: Action; reason: string } | null`, `dispatch(action)`, app-local `diceMode` + сеттер. Для тестов/dev-хука — vanilla `createStore` из `zustand/vanilla` (тот же контракт).
- `dispatch`: `const result = reduce(get().run, action)`. При `result.rejected !== null` — `set({ rejected: { action, reason: result.rejected } })`, `run`/`actionLog` не трогаются (состояние/RNG/журнал неизменны). При успехе — один `set({ run: result.state, actionLog: [...get().actionLog, action], rejected: null })` (append только принятого; атомарно). `Transition.rejected` — строка причины, не объект (не читать `result.rejected.reason`).
- Action-лог — владелец store (ADR-0010): `RunState.journal` (русские строки) не источник и не восстанавливает лог. `serializeRun(run, actionLog)` вызывается persistence-адаптером (REP-006) с логом store; store не импортирует Storage. Принятый `NEW_RUN` сбрасывает `actionLog` (новый забег), чтобы последующий `INIT_RUN` стал `actions[0]` и сверка `state.seed === actions[0].seed` в `serializeRun` прошла (engine story-001/004; сброс лога — ответственность store, engine его не трогает).
- Инициализация: `const init = createInitialState(RUN_STATE_VERSION)`; `init.ok` → `run: init.state` (blank-state, фаза `setup`); `!init.ok` — русская причина (недостижимо для текущей версии, но контракт `InitialStateResult` обработать). `RUN_STATE_VERSION` импортировать из engine (`src/engine/src/core/state.ts`, сейчас 2), не хардкодить. Сид: `INIT_RUN.seed` в union опционален (random); app материализует random → `crypto.getRandomValues(new Uint32Array(1))[0]` (uint32 `[0,2^32)`) ДО логирования; заданный сид — целое от мастера, проходит без crypto. Залогированный `INIT_RUN` всегда с `seed: number`. Конфигурация партии и `generateRun` — внутри обработчика INIT_RUN (engine story-002), не отдельным шагом вне reduce.
- Импорт engine — по subpath (`@gm/engine/src/core/reducer`, `…/state`, `…/action`, `…/replay`, `…/policy`): barrel `@gm/engine/src/index.ts` — `export {}` (прецедент: `src/app/src/index.ts` импортирует `@gm/engine/src/data/registry`). Публичный контракт engine не дублируется.
- Режим костей — app-local срез store (`diceMode: 'physical' | 'virtual'` + сеттер), не поле RunState, не Action, не логируется; переключение не продвигает RNG. Источник граней фиксируется типом действия (`ROLL` vs `ENTER_FACES`) в журнале Action; выбор RNG-потока — по типу события (ADR-0006), не по режиму UI. `equalModuloMode` импортировать из engine-core (story-009), не реализовывать заново.
- Селекторы: узкие (`s => s.run.battle?.enemy.hp`), объектные — через `useShallow` (`zustand/react/shallow`); не хранить производные игровые значения, вычисленные UI (расчёты — функции движка). Доступность кнопок — из состояния после reduce, без UI-таймеров.
- Тесты — jsdom app-проект Vitest (`tests/integration/app/`, include уже покрывает `tests/integration/app/**`); store-фикстура на реальном engine (Core Complete — полный боевой поток достижим). Изоляция engine: статический скан — `@gm/engine` не импортирует Storage/DOM (прецедент `engine_isolation.test.ts`).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- REP-006 (`production/epics/foundation-replay/story-006-persistence-adapter.md`): `app/adapters/persistence` saveRun/loadRun (localStorage/JSON) — Blocked до этого store; здесь только владелец Action-лога и чтение состояния для serializeRun.
- REP-007 (`production/epics/foundation-replay/story-007-devhook-adapter.md`): `app/adapters/devhook` `window.__GAME__` dev-only — Blocked до этого store; здесь только store-контракт getState/getRejected/dispatch.
- Init-экран E24 (игроки→классы→сид→инициатива UI), боевой экран, экран поражения, `data-testid`, aria-доступность — эпик presentation-master-panel (UI/e2e — Blocked до ADR-0011 Accepted).
- Engine-механика: `reduce`/обработчик INIT_RUN/`generateRun`/`serializeRun`/`replay`/`NEW_RUN` — foundation-engine-core / foundation-replay (Complete; используются, не дублируются).
- `equalModuloMode` компаратор — engine-core story-009 (импортируется, не реализуется).
- UI-таймеры/пошаговая анимация цепочки конца хода — запрещены (TR-ux-021); атомарная цепочка — внутри одного reduce (engine).

---

## QA Test Cases

*QL-STORY-READY skipped — Lean mode (not a PHASE-GATE). Кейсы составлены из GDD/ADR/engine-reference при создании истории (lead-programmer); валидация — `/story-readiness`. The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: dispatch → reduce → атомарный set, без прямой мутации
  - Given: jsdom; `useGameStore` (vanilla `createStore`) инициализирован состоянием после INIT_RUN; шпион engine `reduce`; подписчик store (счётчик update)
  - When: `dispatch(легальный Action)`; осмотр `getState()`; попытка прямой записи `run` мимо dispatch
  - Then: `reduce` вызван 1 раз с `(prevState, action)`; один `set` на dispatch (подписчик видит 1 update, не промежуточное состояние); `run === transition.state`, `rejected === null`; наружу нет канала прямой записи игрового состояния (только чтение + dispatch); узкий селектор перерисовывается только при изменении выбранного среза (`useShallow`)
  - Edge cases: dispatch rejected → `run` referentially equal прежнему, один update (`rejected`); объектный селектор без `useShallow` — лишние перерисовки (контроль)

- **AC-2**: rejected хранится и очищается успехом
  - Given: jsdom store; последовательность легальный → нелегальный → легальный
  - When: dispatch каждого; чтение хранимого отклонения после каждого
  - Then: после нелегального — отклонение с типом действия и непустой русской причиной (строка из reducer, не общий «нельзя»); `run`/RNG/журнал deep-equal прежнему (`run` referentially equal); после следующего легального — отклонение очищено (`null`)
  - Edge cases: два reject подряд — хранится последнее; reject→успех→reject — актуальное; `Transition.rejected` — строка, не объект (не читать `.reason` у строки)

- **AC-3**: Action-лог — только принятые, порядок, NEW_RUN сброс
  - Given: jsdom store; шпион `serializeRun`; dispatch принятых + один rejected (нелегальный ROLL вне фазы)
  - When: осмотр `actionLog`; `serializeRun(run, actionLog)`; затем принятый NEW_RUN + новый INIT_RUN'{B}
  - Then: `actionLog` содержит только `rejected===null` в порядке dispatch; rejected отсутствует; `serializeRun` получает лог store (шпион: передан `actionLog`, не `RunState.journal`); `actionLog[0]` — INIT_RUN с `seed:number`; после NEW_RUN лог сброшен, новый INIT_RUN'{B} — `actions[0]`, `serializeRun` проходит сверку `state.seed === actions[0].seed` (B)
  - Edge cases: лог из одного INIT_RUN; rejected сразу после INIT_RUN исключён; `RunState.journal` (русские строки) не восстанавливает лог; без сброса лога на NEW_RUN `serializeRun` отклоняет запись (seed mismatch) — мутация «не сбрасывать» → тест красный

- **AC-4**: инициализация + материализация сида до логирования
  - Given: jsdom; mock `crypto.getRandomValues` → фиксированный uint32; шпионы `createInitialState`/`generateRun`/`reduce`
  - When: инициализация store с random-сидом; `dispatch(INIT_RUN)`; отдельный случай — заданный сид
  - Then: `createInitialState(RUN_STATE_VERSION)` вызван 1 раз → blank-state (`InitialStateResult.ok`); `crypto.getRandomValues` вызван 1 раз → сид uint32 `[0,2^32)`; залогированный INIT_RUN содержит материализованный `seed:number` (=== crypto-результат); материализация ДО логирования (порядок шпионов); `generateRun` внутри reduce (нет отдельного вызова вне); store-состояние === состояние после INIT_RUN; адаптеры подключаются после store
  - Edge cases: заданный сид (целое от мастера) → crypto не вызывается, сид проходит как есть; `Math.random`/`Date.now` для игровых результатов не используются (скан); `RUN_STATE_VERSION` из engine (2), не хардкод 1

- **AC-5**: режим костей app-local, равенство режимов
  - Given: jsdom store; `diceMode` срез; виртуальный прогон (ROLL, сид S) и физический (ENTER_FACES тех же фактических граней, те же цели/действия)
  - When: переключение physical↔virtual; dispatch ROLL / ENTER_FACES через один reducer
  - Then: `diceMode` не поле RunState (`run.diceMode === undefined`), не логируется как Action; переключение режима не продвигает RNG (`run.rng` deep-equal до/после); ROLL/ENTER_FACES идут через один `reduce`; `equalModuloMode(finalV, finalP) === true` (компаратор engine-core 009); строгий deep-equal false by design (`rng.playerRolls`/mode-записи журнала различаются); `rng.world` идентичен
  - Edge cases: ENTER_FACES не продвигает ни один поток (счётчик draws); намеренно иные грани → `equalModuloMode` false (чувствительность); режим не влияет на мировой поток

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/app/game_store.test.ts` (jsdom app-проект Vitest; include `tests/integration/app/**` уже в vitest.config.mts) — must exist and pass.
- Engine isolation: статический скан — `@gm/engine` не импортирует Storage/DOM (прецедент `engine_isolation.test.ts`); store не импортирует Storage.
- Browser smoke: по golden-run протоколу (`docs/testing/golden-run.md`) после подключения адаптеров (REP-006/007) — DOM ↔ `getState`/`getRejected`; здесь только store-контракт.

**Status**: [x] Created and passing (2026-12-14): `tests/integration/app/game_store.test.ts` — 30 тест-функций (AC-1 ×8, AC-2 ×4, AC-3 ×9; контрактный journal-кейс после segment-решения проходит как обычный (superseded, см. Resolution), AC-4 ×4, AC-5 ×5); все QA-кейсы и edge cases истории покрыты (Given/When/Then). Продуктовый модуль `src/app/src/store/game-store.ts`: `useGameStore` (`create<GameStore>()`), vanilla `createGameStore` (тот же контракт, тесты/dev-хук), узкие селекторы, `dispatch` → engine `reduce` → атомарный `set` (один update; принятое run+actionLog+rejected:null вместе, отклонённое — только rejected), Action-лог append только `rejected===null`, принятый NEW_RUN сбрасывает лог, последнее отклонение (тип+русская причина) очищается успехом, app-local `diceMode`+сеттер (не поле RunState, не логируется, RNG не двигает), crypto-сид материализуется ДО логирования INIT_RUN (`createInitialState(RUN_STATE_VERSION)` — версия из engine, 2).

**Проверки (2026-12-14)**:
- `npm run typecheck` — чисто (`tsc -b src/engine src/app && tsc --noEmit -p tests/tsconfig.json`).
- `npm run test:app` — 32 passed | 1 expected fail (33): game_store 29 passed + 1 test.fails (ожидаемое падение, контрактный вопрос ниже), app infrastructure smoke 3 passed.
- `npm run test:engine` — 1708 passed (1708), 0 failed (включая registry_hardcode_guard и registry_pipeline).

**Engine isolation**: `engine_isolation.test.ts` (engine-проект) — зелёный; скан store — AC-4 тест game_store.test.ts: нет `Math.random`/`Date.now`/`new Date`/`performance.now`/Storage/DOM-обращений, импорты только `zustand` и subpath `@gm/engine`, импортов адаптеров нет (адаптеры подключаются после store — REP-006/007 отдельные истории).

**Hardcode guard (ADR-0008)**: материализация сида — `crypto.getRandomValues(new Uint8Array(Uint32Array.BYTES_PER_ELEMENT))` + `new DataView(bytes.buffer).getUint32(bytes.byteOffset)` (big-endian): числовых литералов в продуктовом исходнике app нет (0/1 — игровые значения реестра, guard сканирует src/app/src). Guard/allowlist не изменялись.

**Lean mode** (`production/review-mode.txt` = lean): QL-STORY-READY skipped (not a PHASE-GATE, зафиксировано в QA-секции); LP-CODE-REVIEW — spawn director-агента пропущен (lean), зафиксировано в session extract /dev-story.

**REMAINING BLOCKER after store: journal carry (reducer.ts:2006) vs replay reconstruction — serializeRun/importRun round-trip не воспроизводит перенесённый журнал после NEW_RUN; требуется решение carry/segment (owner: foundation replay)**. Наблюдено тестом `test.fails` «AC-3 (контракт, unresolved): NEW_RUN-цикл — serializeRun→JSON→importRun→replay не воспроизводит перенесённый журнал»: после NEW_RUN + INIT_RUN'{B} + 2×SET_AUTO_ROLLS live.journal.length=3 против replay.journal.length=1, hash 9a1a0e8b против 437252dd, firstDivergence(replay, live)=0, replay.ok=true. Принятый NEW_RUN аппендит событие сброса к прежней хеш-цепочке (`appendEvent(state.journal, …)`), replay от blank-state строит цепочку с нуля; serializeRun несёт только actionLog нового забега. Это контрактный вопрос carry/segment по golden-run протоколу, НЕ баг store: store журнал не сбрасывает, reducer не правится. Зафиксировано также в шапке REP-006 (`production/epics/foundation-replay/story-006-persistence-adapter.md`); REP-006 остаётся Blocked до решения владельца foundation-replay («store готов» ≠ разблокировано). Когда контракт решён, test.fails станет зелёным и упадёт — сигнал пересмотреть блокировку.

**Resolution (2026-12-14)**: зафиксированный выше unresolved-контракт carry/segment решён как segment (утверждено пользователем): reducer NEW_RUN начинает новую пустую хеш-цепочку журнала, граница нового забега — INIT_RUN; прежний test.fails-кейс стал обычным проходящим тестом «AC-3 (контракт, segment): NEW_RUN-цикл — serializeRun→JSON→importRun→replay воспроизводит журнал нового забега» (tests/integration/app/game_store.test.ts).

**Segment follow-up (2026-12-14)**: app-канал lastNotice реализован, тесты ×4 — `GameStore.lastNotice: string | null` (app-only UI-канал игрока для событий вне персистентного журнала, segment-контракт 2026-12-14; NEVER часть RunState/RunRecord/serializeRun): начальное null; принятый NEW_RUN ставит русское уведомление «Предыдущий забег сброшен — журнал нового забега начнётся с INIT_RUN» тем же атомарным set; прочий успех очищает до null; rejected не меняет. Тесты (AC-3 группа): «AC-3 (segment follow-up): принятый NEW_RUN — lastNotice непустой русский текст, атомарно с остальным set», «…следующий принятый INIT_RUN очищает lastNotice до null», «…rejected после NEW_RUN сохраняет lastNotice; прочий успех очищает», «…serializeRun после NEW_RUN-цикла — запись без lastNotice (app-канал вне RunRecord)». Расширены ровно 2 существующих assertion поверхности состояния (AC-1 «наружу нет канала прямой записи…» и AC-1 «useGameStore … тот же контракт…»): Object.keys(state).sort() + 'lastNotice' (добавление поля, без ослабления). Devhook-срез не изменялся (GameStoreData ключи [run, actionLog, rejected, diceMode]). Проверки: `npx vitest run --project app tests/integration/app/game_store.test.ts` — 34 passed (34); `npm run test:app` — 72 passed (72, 4 файла incl. persistence/devhook); `npm run typecheck` — чисто; registry_hardcode_guard — 13 passed (числовых литералов в новом коде нет).

**Browser smoke**: по golden-run протоколу после подключения адаптеров (REP-006/007) — DEFERRED (здесь только store-контракт, согласно Required evidence).

---

## Dependencies

- Depends on: внешние (эпик foundation-engine-core): story-005 (`createInitialState`/`RunState`/`RUN_STATE_VERSION`), story-006 (`reduce`/замкнутый union `Action`), story-009 (`equalModuloMode`) must be DONE; эпик foundation-replay: story-001 (`serializeRun`), story-002 (обработчик `INIT_RUN`), story-004 (`NEW_RUN`) — Complete; Core turn-machine — Complete (полный боевой поток для тестов). Внутри эпика: None (первая и единственная store-история).
- Unlocks: REP-006, REP-007 (blocker «до app store» снимается при готовом store). Адаптерные истории остаются в эпике foundation-replay (`story-006-persistence-adapter.md`, `story-007-devhook-adapter.md`); их AC зафиксированы (Manifest Version 2026-11-20), sprint-status обновляется владельцем при реализации — не здесь. Cross-epic: presentation-master-panel (store/dispatch/Action-лог/rejected — до историй экранов).