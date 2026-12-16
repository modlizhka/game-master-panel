# Story 007: app/adapters/devhook — window.__GAME__ dev-only

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete (2026-12-14; re-review ReviewREP007 PASS_WITH_NOTES)
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

> **Разблокировано 2026-12-14**: app store создан и верифицирован — `src/app/src/store/game-store.ts` (контракт: чтение состояния + `dispatch`, поле `rejected`; `getState()` через vanilla-store), тесты `tests/integration/app/game_store.test.ts` (32 pass). Devhook наблюдает за store (getState/getRejected/dispatch через тот же reducer) — все три сейма доступны. Persistence (journal carry/segment, REMAINING BLOCKER story-006) на devhook не влияет: persistence вне скоупа этой истории (Out of Scope). data-testid — ответственность Presentation; здесь только devhook-контракт. ADR-0011 UI — pending, касается e2e/UI историй.

## Context

**GDD**: `design/ux/master-panel.md` («Стабильная адресация и dev-хук»)
**Requirement**: `TR-ux-006` (аспект window.__GAME__ dev-only; data-testid — DEFERRED Presentation)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0004: Offline-панель
**ADR Decision Summary**: Dev-only наблюдение через `window.__GAME__` допускается для проверки, но не является внешним игровым сервисом и отсутствует в production build. Zustand — адаптер между React и reducer, не второй владелец игрового состояния. Любая будущая сетевая архитектура переиспользует чистый engine, не перенося browser API в ядро.

**Engine**: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8, Vitest 5.1.0 (app jsdom), Playwright 1.65.1 | **Risk**: MEDIUM (devhook, architecture.md: import.meta.env.DEV, Vite 8)
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0004): сценарий работает без backend; production build не содержит dev-хук. Vite 8: gate `import.meta.env.DEV`, tree-shaking dev-модуля; deprecated esbuild-опции не используются (engine-reference/web).

**Control Manifest Rules (this layer)**:
- Required: `window.__GAME__ = {getState, getRejected, dispatch}` только в development-сборке; в production не публикуется (ADR-0004 + golden-run). UI — тонкий клиент reducer'а; изменения только dispatch(Action) (ADR-0001/0002).
- Forbidden: публиковать `window.__GAME__` в production; прямая мутация состояния из UI/Zustand; вторая реализация механики в UI; browser API внутри engine.
- Guardrail: dev-хук не превращает приложение в клиент-серверную систему; offline.

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md` + ADR-0004 + docs/testing/golden-run.md, scoped to this story:*

- [x] AC-1: В development-сборке `window.__GAME__ = {getState(), getRejected(), dispatch(action)}` (ровно эти операции); dispatch идёт через тот же замкнутый Action и reducer, что и UI (шпион: тот же reduce-путь); прямой записи состояния у хука нет — getState возвращает снимок/readonly: глубокая мутация возвращённого объекта не меняет store (повторный getState и UI-состояние неизменны).
- [x] AC-2: `getRejected()` возвращает последнее отклонение store (тип + непустая русская причина); успешное действие очищает (null); `getState()` deep-equal фактическому состоянию store после каждого dispatch; rejected dispatch getState не меняет; getState не продвигает RNG (чистое чтение).
- [x] AC-3: Production-сборка не содержит `window.__GAME__`: grep dist-артефактов по строковому литералу `"__GAME__"` не находит (dev-модуль tree-shaken, gate `import.meta.env.DEV`, Vite 8); runtime `typeof window.__GAME__ === 'undefined'`; dev-сборка (контроль) — объект есть. Build-проверка — отдельный CI-скрипт (не node-Vitest); sourcemap исключён/проверяется отдельно.

---

## Implementation Notes

*Derived from ADR-0004 Decision + docs/testing/golden-run.md («Dev-only window.__GAME__»):*

- Модуль `app/adapters/devhook` (kebab-case); публикация только при `import.meta.env.DEV` (Vite 8); в production dev-модуль tree-shaken — имя свойства `"__GAME__"` отсутствует в dist.
- `dispatch(action)` — типизированный замкнутый Action; идёт через тот же reducer/store-путь, что UI (без второго канала мутации); `getState()` — снимок/readonly (frozen или копия — оба удовлетворяют); `getRejected()` — последнее отклонение store (тип+причина), успех очищает.
- Протокол golden-run: после каждого браузерного действия — snapshot страницы, `window.__GAME__.getState()`, при отказе `getRejected()`, сопоставление DOM и состояния, ошибки консоли error. Хук не угадывает банк/грани/здоровье по тексту.
- Тесты — jsdom app-проект на store-фикстуре; build-проверка production — отдельный CI-скрипт после разблокировки; browser smoke — по golden-run протоколу после store.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- App store (getState/dispatch/rejected) — Presentation-эпик (внешняя зависимость, причина Blocked).
- Story 006: persistence-адаптер.
- data-testid на элементах UI — Presentation-эпик (TR-ux-006 data-testid аспект, DEFERRED).
- e2e golden-battle сценарий — Presentation/Core (Story 005 AC-5 DEFERRED); здесь только контракт хука.
- Сетевой backend/синхронизация — вне offline-скоупа (ADR-0004).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: ADEQUATE; статус BLOCKED намеренно до app store — не GAPS). Кейсы — для разблокировки. The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: контракт window.__GAME__, без прямой записи состояния
  - Given: jsdom; store-фикстура; development-режим (import.meta.env.DEV=true)
  - When: осмотр window.__GAME__; getState(); глубокая мутация возвращённого объекта; dispatch через хук и через UI-путь
  - Then: __GAME__ = {getState, getRejected, dispatch} (ровно эти операции); dispatch идёт через тот же замкнутый Action+reducer, что UI (шпион: тот же reduce-путь); getState — снимок/readonly: мутация возвращённого объекта не меняет store (повторный getState и UI-состояние неизменны)
  - Edge cases: getState frozen (мутация throw в strict) или копия — оба удовлетворяют; dispatch rejected → состояние не изменилось, getRejected установлен

- **AC-2**: getRejected/getState после каждого dispatch
  - Given: jsdom store-фикстура
  - When: dispatch нелегального → getRejected; dispatch легального → getRejected; getState после каждого dispatch
  - Then: после reject: {type, reason: непустая русская}; после успеха: очищено (null); getState deep-equal фактическому состоянию store после каждого dispatch; rejected dispatch getState не меняет
  - Edge cases: два reject подряд — последнее; reject→успех→reject — актуальное; getState не продвигает RNG (чистое чтение)

- **AC-3**: production-сборка без __GAME__ (build-проверка)
  - Given: vite build (production); dist-артефакты; jsdom/preview runtime
  - When: grep dist по "__GAME__"; загрузка production-бандла, typeof window.__GAME__
  - Then: grep не находит "__GAME__" в dist (dev-модуль tree-shaken, gate import.meta.env.DEV, Vite 8); runtime typeof window.__GAME__ === 'undefined'; dev-сборка (контроль) — объект есть
  - Edge cases: minification — grep по строковому литералу "__GAME__" (имя свойства сохраняется); sourcemap исключён/проверяется отдельно; build-проверка — отдельный CI-скрипт (не node-Vitest)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/app/devhook_adapter.test.ts` (jsdom, app-проект; 15 тест-функций: AC-1 ×7 (включая 3 регрессии ревью), AC-2 ×5, AC-3 ×3) — создан, проходит. Путь уточнён при реализации (engine-проект — node; jsdom тесты app-проекта живут в tests/integration/app, конвенция vitest.config.mts): исходная строка `tests/integration/engine/devhook_adapter.test.ts` («jsdom app-проект») саморечива — include engine-проекта node-only.
- Build-проверка: отдельный CI-скрипт `npm run verify:devhook` (`src/app/scripts/verify-devhook.mjs`, не node-Vitest), две части:
  - Статическая (`runDevhookBuildCheck`): production-сборка @gm/app во временный каталог os.tmpdir, grep артефактов по строковому литералу `"__GAME__"` — 0 вхождений; dev-сборка (контроль, NODE_ENV=development) — 1 вхождение; sourcemap отключён (build.sourcemap по умолчанию false); временные каталоги полностью удаляются (dist вне git). AC-3 static-тест Vitest переиспользует только эту grep-часть (одна реализация, не вторая).
  - Runtime на артефактах (`runDevhookRuntimeCheck`, rework-2): chromium headless (Playwright 1.65.1) грузит КАЖДУЮ сборку с минимального http-сервера node:http (file:// не грузит ES-модули — CORS; новых зависимостей нет), после load оценивает `typeof window.__GAME__`: production — `"undefined"`, development — `"object"` + состав хука `[dispatch, getRejected, getState]` и среза `getState()` `[actionLog, diceMode, rejected, run]`. Рассогласование — ненулевой exit. Вне Vitest (CI-скрипт по формулировке AC-3); модульный stubEnv-тест AC-3 в devhook_adapter.test.ts остаётся unit-дополнением, не заменой artifact-проверки.
- Manual/browser smoke: по golden-run протоколу — остаётся за Presentation e2e (вне скоупа этой истории, см. Dependencies).

**Status**: [x] Created and passing (2026-12-14)

**Проверки (2026-12-14)**:
- `npm run verify:devhook` (после rework-2, exit 0):
  - `verify:devhook production dist "__GAME__" hits: 0 (expected 0)`
  - `verify:devhook development dist "__GAME__" hits: 1 (expected > 0)`
  - `verify:devhook production runtime typeof window.__GAME__: "undefined" (expected "undefined")`
  - `verify:devhook development runtime typeof window.__GAME__: "object" (expected "object")`
  - `verify:devhook development runtime shape: hook keys [dispatch,getRejected,getState] (expected [dispatch,getRejected,getState]); getState keys [actionLog,diceMode,rejected,run] (expected [actionLog,diceMode,rejected,run])`
  - `verify:devhook OK`
- `npm run typecheck` — exit 0.
- `npm run test:app` — `Test Files  3 passed (3)`; `Tests  48 passed (48)` (после rework P1; прежний expected fail test.fails REP-006 снят владельцем game_store — carry/segment решён, тест обычный).
- `npm run test:engine` — `Test Files  62 passed (62)`; `Tests  1708 passed (1708)` (включая registry_hardcode_guard: devhook.ts без числовых литералов).

**Отклонения/уточнения реализации**:
- Путь теста: `tests/integration/app/devhook_adapter.test.ts` (см. выше); vitest include app-проекта уже покрывает tests/integration/app — изменений конфига не потребовалось.
- Vite 8: DEV/PROD определяются NODE_ENV (resolveConfig), не `--mode`; `vite build --mode development` сам по себе оставляет DEV=false. Dev-контроль собирается с NODE_ENV=development (документированный способ development-сборки Vite).
- `getRejected()`: store.rejected — `{action, reason}` (RejectedAction); хук публикует проекцию `{type: action.type, reason}` по контракту golden-run (тип + причина), полный Action наружу не выдаётся.
- `getState()` — клон среза данных + freeze клона (семантика после rework P1 ReviewREP007, 2026-12-14): `structuredClone({run, actionLog, rejected, diceMode})` (тип `GameStoreData = Pick<GameStore, 'run'|'actionLog'|'rejected'|'diceMode'>`), затем глубокий Object.freeze КЛОНА. Live store никогда не замораживается (чтение без побочного эффекта); методы dispatch/setDiceMode в снимок не входят и наружу не публикуются; мутация снимка throw TypeError в strict-режиме. Прежняя реализация (freeze live-состояния) отклонена ревью как P1: замораживала live store и алиасила снимок с ним.
- Tree-shaking подтверждён build-проверкой: статический импорт `installDevhook` + gate `import.meta.env.DEV` на месте вызова (src/app/src/index.ts) и внутри модуля — production dist не содержит литерал `"__GAME__"` (0 вхождений).
- Lean mode (production/review-mode.txt): QL-STORY-READY, LP-CODE-REVIEW, QL-TEST-COVERAGE — skipped (Lean mode); director-агенты не вызывались. QA-кейсы истории использованы как есть; 3 регрессии добавлены по предписанию ревьюера (ReviewREP007 P1).

**Rework P1 ReviewREP007 (2026-12-14)**:
- Исправление: `src/app/src/adapters/devhook.ts` — getState клонирует срез данных `{run, actionLog, rejected, diceMode}` (structuredClone, plain JSON-safe данные) и замораживает клон; live store не замораживается; тип возврата `GameStoreData` (без dispatch/setDiceMode). getRejected без изменений (свежая проекция {type, reason} — ревью подтверждено).
- Новые регрессии (падают на прежней реализации — freeze live/алиасинг):
  - «AC-1 (regression): getState не замораживает live store (чтение без побочного эффекта)» — Object.isFrozen(store.getState()) === false и Object.isFrozen(live.run) === false после getState;
  - «AC-1 (regression): dispatched Action остаётся незамороженным (та же ссылка после getState)» — Action, сконструированный тестом и отправленный через хук, не заморожен после getState (прямая проверка той же ссылки; store аппендит её же в actionLog);
  - «AC-1 (regression): два getState — независимые снимки; store не меняется» — первый/второй снимки не алиасятся (not.toBe на верхнем уровне и вложенных), оба throw при записи в strict, live store не заморожен и не изменён, снимки стабильны после последующего dispatch.
- Обновлены существующие тесты: deep-equal снимка с live — по срезу данных (функции намеренно отсутствуют, хелпер liveData); rejected-кейсы — referential equality проверяется на live run, снимки сравниваются deep-equal. AC-1 spy-parity работает с новым типом возврата без изменений.

**Rework-2 (2026-12-14, runtime-evidence AC-3 на артефактах)**:
- Пробел: AC-3 runtime покрывался только модульно (vi.stubEnv в jsdom) + статический grep dist; реальный бандл не загружался. Закрыто: `runDevhookRuntimeCheck` в `src/app/scripts/verify-devhook.mjs` — chromium (Playwright, headless) + минимальный http-сервер node:http на каждый dist, `typeof window.__GAME__` после load: production `"undefined"`, development `"object"` + shape-проверка (ровно три операции хука; getState — срез данных из четырёх полей). Ненулевой exit при рассогласовании; очистка временных каталогов и закрытие браузера/серверов в finally.
- Вне Vitest (CI-скрипт, формулировка AC-3 «Build-проверка — отдельный CI-скрипт (не node-Vitest)»); модульный stubEnv-тест остаётся unit-дополнением. Vitest AC-3 static-тест не изменился (переиспользует grep-часть `runDevhookBuildCheck`).
- Hardcode guard: сканер собирает только `.ts`/`.tsx` (`/\.tsx?$/`, support/registry-hardcode-guard.ts collectProductFiles) — `.mjs`/`.d.mts` скрипта не сканируются; числовых литералов в продуктовых `.ts` не добавлено.
- Проверки после rework-2: `node src/app/scripts/verify-devhook.mjs` — exit 0 (вывод выше); `npx vitest run --project app` — `Test Files  3 passed (3)`, `Tests  48 passed (48)`; `npm run typecheck` — exit 0.

---

## Dependencies

- Depends on: внешние: engine-core story-006 (reduce/Action); **app store (Presentation-эпик) — внешняя зависимость, причина Blocked** (удовлетворена 2026-12-14: store верифицирован, 32 pass)
- Unlocks: golden-run браузерное наблюдение и e2e (Presentation/Core); Story 005 AC-5 (DEFERRED браузерный golden-battle)
- Browser golden-run smoke (протокол docs/testing/golden-run.md) остаётся за Presentation e2e — вне скоупа этой истории; здесь реализован и проверен только контракт хука. Хук готов к наблюдению: монтируется в src/app/src/index.ts на useGameStore при import.meta.env.DEV.

## Completion Notes
**Completed**: 2026-12-14
**Criteria**: 3/3 passing
**Deviations**: None blocking; advisory: (1) путь теста уточнён на tests/integration/app (engine-проект node-only); (2) Vite 8 DEV определяется NODE_ENV, build-скрипт задаёт его сам; (3) срез getState включает rejected.action как read-only данные, getRejected проецирует {type, reason}; (4) P3 опционально: кэш снимка по ссылке live-состояния (WeakMap) для очень длинных сессий — не требуется
**Test Evidence**: Integration: `tests/integration/app/devhook_adapter.test.ts` (15 тест-функций: AC-1 ×7 вкл. 3 регрессии ревью, AC-2 ×5, AC-3 ×3); `src/app/scripts/verify-devhook.mjs` + `npm run verify:devhook` — статика (prod dist "__GAME__" hits: 0, dev: 1) **и runtime на реальных сборках в headless Chromium** (prod `typeof window.__GAME__ === "undefined"`, dev === "object" с ключами хука и среза getState; проверено родителем лично, exit 0); `npm run test:app` 48/48, `npm run test:engine` 1708/1708, `npm run typecheck` exit 0
**Code Review**: Complete (2026-12-14, qwen4-max; P1 «deepFreeze живого store» закрыт ревьюером повторно: structuredClone среза данных + freeze клона; регрессии проверены ревьюером эмпирически — на прежней реализации падают, на текущей зелёные)
