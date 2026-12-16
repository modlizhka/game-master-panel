# Story 001: Изоляция @gm/engine и статическая проверка чистоты

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/ux/master-panel.md` (раздел «Детерминированный replay»)
**Requirement**: `TR-ux-019`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0001: Изоляция игрового движка
**ADR Decision Summary**: `@gm/engine` — чистый TypeScript без runtime-зависимостей; владеет состоянием, правилами, вычислениями, seeded RNG и журналом; не импортирует React/DOM/Web Storage/сеть/сторонние библиотеки. Граница проверяется статически: запрещённые платформенные обращения — ошибка, а не рекомендация; тесты правил запускаются без браузера.

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (чистый TS engine) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0001): проверка отсутствия у engine runtime-зависимостей и browser API.

**Control Manifest Rules (this layer)**:
- Required: `@gm/engine` — чистый TypeScript без runtime-зависимостей; владеет состоянием, правилами, вычислениями, seeded RNG и журналом (ADR-0001).
- Forbidden: импорты React, DOM, `localStorage`, сетевых API, сторонних библиотек внутри `@gm/engine`; `Math.random()`, `Date.now()`, `performance.now()`, `new Date()` и любые недетерминированные источники внутри engine.
- Guardrail: тесты engine исполняются в node-окружении Vitest без браузера/DOM.

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md` + ADR-0001, scoped to this story:*

- [ ] AC-1: `@gm/engine` не имеет runtime-зависимостей (`dependencies` в package.json пусты); в продуктовых исходниках engine нет импортов React, DOM, localStorage/Web Storage, сетевых API и сторонних библиотек.
- [ ] AC-2: Статический тест сканирует **только продуктовые исходники** `src/engine/src` (исключая `*.test.ts`/`*.spec.ts` — colocated-тесты допускаются конвенцией репозитория) и падает при любом запрещённом **код-обращении**: `Math.random`, `Date.now`, `performance.now`, `new Date`/`Date()`, запрещённые импорты. Упоминания в комментариях/строках не считаются. Мутационная чувствительность: внедрение каждого из запрещённых паттернов в продуктовый файл-фикстуру роняет тест; после отката скан снова чист.
- [ ] AC-3: Тесты engine выполняются в Node без браузера/DOM-окружения (vitest project `engine`, `environment: 'node'`).

---

## Implementation Notes

*Derived from ADR-0001 Decision/Consequences:*

- Пакет `@gm/engine` создаётся без runtime-зависимостей; `devDependencies` допустимы только вне engine-runtime. Русские строки журнала формируются движком (визуальные подписи могут принадлежать UI).
- Статическая проверка границы — тест, сканирующий продуктовые исходники (AST или текстовый скан код-обращений); запрещённое обращение = ошибка теста. Область скана: `src/engine/src` без тестовых файлов; `import type` допустим (стирается), динамический `import()` запрещённого модуля ловится.
- Vitest project `engine` уже конфигурирован с `environment: 'node'` (include `tests/unit/engine/**` + `src/engine/**`); тест проверяет `typeof window === 'undefined'`, `typeof document === 'undefined'`.
- Мутационные вставки выполняются во временную фикстуру и откатываются; остаточных изменений в репозитории нет.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002–003: реализация PRNG/nextInt (сканер лишь запрещает недетерминированные источники).
- Story 004: журнал и русские строки событий.
- Story 006: union Action и reducer.
- UI/app-изоляция (`@gm/app`) — Presentation-эпик.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: @gm/engine без runtime-зависимостей и запрещённых импортов (ADR-0001)
  - Given: `src/engine/package.json`; продуктовые исходники `src/engine/src` (без `*.test.ts`)
  - When: прочитать package.json; статически просканировать импорты продуктовых файлов
  - Then: dependencies отсутствуют/пусты; нет импортов react/react-dom, DOM-типов, localStorage/sessionStorage, fetch/XMLHttpRequest/WebSocket, сторонних библиотек; только относительные/внутренние импорты engine
  - Edge cases: пустой `dependencies={}`; `import type` допустим (стирается); динамический `import()` запрещённого модуля ловится; re-export из app запрещён; peerDependencies запрещены

- **AC-2**: статический сканер падает на запрещённых обращениях; мутационная чувствительность
  - Given: сканер продуктовых исходников `src/engine/src` (исключить `*.test.ts`/`*.spec.ts`); эталонный чистый файл-фикстура
  - When: (a) сканировать чистый engine; (b) временно внедрить `Math.random()`/`Date.now()`/`performance.now()`/`new Date()`/запрещённый импорт в продуктовый файл-фикстуру и просканировать
  - Then: (a) 0 нарушений; (b) сканер возвращает ≥1 нарушение и тест падает на каждом из 5 паттернов; после отката мутации скан снова чист
  - Edge cases: `Math.random` без скобок (ссылка) ловится; `globalThis.Math.random` ловится; `Date.now` в комментарии/строке НЕ считается (только код); `new Date()` vs `Date()` — оба запрещены; colocated-тест с таймером не попадает в скан

- **AC-3**: engine-тесты исполняются в Node без браузера/DOM
  - Given: vitest project `engine` (`environment: 'node'`); engine-тест
  - When: запустить engine-проект; внутри теста проверить окружение
  - Then: `environment === 'node'`; `typeof window === 'undefined'`, `typeof document === 'undefined'`; тесты проходят без jsdom/browser; include покрывает `tests/unit/engine/**` и `src/engine/**`
  - Edge cases: случайное обращение к document в engine-коде → ReferenceError в node (ловится AC-2 сканером); app-проект (jsdom) не влияет на engine-проект; `vitest run --project engine` изолирован

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/engine_isolation.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-11-23): `tests/unit/engine/engine_isolation.test.ts` — 12 test-функций (AC-1 ×5, AC-2 ×5, AC-3 ×2); переиспользуемый сканер `tests/unit/engine/support/engine-isolation-scanner.ts`. `npm run typecheck` — чисто; `npm run test:engine` — 20/20 passed (включая infrastructure_smoke и registry_tables_sync). Мутационная чувствительность доказана на всех 8 паттернах с откатом; остаточных фикстур нет, `src/engine/src` не изменён. Замечания code-review закрыты (2026-11-23): [P2] `import {} from 'react'` (литерально пустой список оригинала — runtime side-effect) ловится, type-only импорты не сломаны (решение по оригинальному списку до strip); [P3] добавлены `performance.timeOrigin` (включая computed `performance['timeOrigin']`) и динамический `import(\`…\`)` с template-спецификатором (статический шаблон проверяется, `${}`-интерполяция запрещена fail-closed, относительный template-import допустим); известные ограничения текстового лексера задокументированы в шапке сканера (деление-«сэндвич» после `}`, computed через шаблон, алиас через деструктурирование, `globalThis['Math']['random']`); регрессионные тесты добавлены.

---

## Dependencies

- Depends on: None
- Unlocks: Story 002, Story 004 (и все последующие через них)

## Completion Notes
**Completed**: 2026-11-23
**Criteria**: 3/3 passing (AC-1 ×5 тестов, AC-2 ×5, AC-3 ×2; все COVERED, UNTESTED нет)
**Deviations**: None (ADR-0001 compliant; игровой код не создан — scope соблюдён)
**Test Evidence**: Logic — `tests/unit/engine/engine_isolation.test.ts` (12 тест-функций, 8 мутационных паттернов) + сканер `tests/unit/engine/support/engine-isolation-scanner.ts`; `npm run typecheck` чисто, `npm run test:engine` 20/20 passed
**Code Review**: Complete — APPROVE WITH COMMENTS (reviewer, 2026-11-23); замечания P2 (`import {} from 'react'`) и дешёвые P3 (`performance.timeOrigin`, template-`import()`) исправлены, известные ограничения лексера задокументированы; QL-TEST-COVERAGE/LP-CODE-REVIEW skipped — Lean mode
**Verdict**: COMPLETE
