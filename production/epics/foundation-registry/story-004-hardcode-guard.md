# Story 004: Запрет хардкода игровых значений — статический сканер engine/app вне Registry

> **Epic**: Foundation — Registry
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: cross-cutting (все `design/gdd/*.md` — игровые числа только из реестра)
**Requirement**: `TR-dice-scoring-010`, `TR-combo-001`, `TR-combo-005`, `TR-damage-order-004`, `TR-rewards-003`, `TR-artifacts-001`, `TR-run-005`, `TR-run-010`, `TR-turn-machine-008`, `TR-turn-machine-012` (data-аспект: значения из реестра, локальных копий нет)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008: Data-driven конфигурация реестра (ревизия 2026-11-20)
**ADR Decision Summary**: Хардкод игровых значений запрещён; единственный источник — типизированный Registry из entities.yaml. Validation Criteria ADR-0008: «Grep игровых чисел в engine/app вне Registry → пусто». App импортирует Registry для описаний предметов; engine — для вычислений.

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (node-env) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0008): числа не хардкодятся в engine/app.

**Control Manifest Rules (this layer)**:
- Required: игровые значения — data-driven из реестра (типизированный Registry); числа не хардкодятся — source: technical-preferences + architecture.md Phase 2 (ADR-0008).
- Forbidden: Never хардкод игровых значений — data-driven из реестра — source: technical-preferences.
- Guardrail: тесты engine исполняются в node-окружении Vitest без браузера/DOM.

---

## Acceptance Criteria

*From ADR-0008 Validation Criteria + EPIC foundation-registry Definition of Done, scoped to this story:*

- [x] AC-1: Статический сканер собирает множество игровых числовых значений из `design/registry/entities.yaml` (constants.value; tables.values, включая вложенные hp/dice/очки/множители) и сканирует **продуктовые исходники** `src/engine/src` и `src/app/src` (исключая сгенерированный `data/registry.ts`, `*.test.ts`/`*.spec.ts` и тестовые фикстуры). Числовой литерал, равный игровому значению, вне Registry — нарушение.
- [x] AC-2: Grep игровых чисел в engine/app вне Registry → пусто: сканер на текущих продуктовых исходниках возвращает 0 нарушений. Неигровые использования (алгоритмические константы PRNG по ADR-0006, структурные индексы/сдвиги) допускаются только через явный allowlist с обоснованием на каждую запись; молчаливых исключений нет.
- [x] AC-3: Мутационная чувствительность: внедрение игрового числа-константы (напр. `const diceCount = 5`, `base_lock_limit = 1`, множитель `×6`) в продуктовый файл-фикстуру engine и app роняет скан; после отката мутации скан снова чист. Тестовые фикстуры по канону (tests/, colocated-тесты) в скан не попадают.

---

## Implementation Notes

*Derived from ADR-0008 Decision/Validation Criteria + manifest Forbidden Approaches:*

- Область скана: только продуктовые исходники engine/app; сгенерированный `registry.ts` — легитимный носитель значений (исключается); тесты и фикстуры по канону допускаются конвенцией репозитория (tests/README.md) и исключаются.
- Множество игровых значений строится из yaml (dev-зависимость yaml в тестовой инфраструктуре, не engine-runtime): constants.value + все числовые значения tables.values (рекурсивно). Значения из notes/строк не извлекаются как числа кода.
- Allowlist — явный список (файл + паттерн/строка + обоснование): алгоритмические константы mulberry32/splitmix32 (ADR-0006: 0x6D2B79F5, 0x9E3779B9, 0x85EBCA6B, 0x21F0AAAD, 0x735A2D97, сдвиги 16/15) и структурные использования (индексы, длины, 0/1 в арифметике состояний), не являющиеся игровыми величинами. Каждая запись allowlist обоснована ссылкой на ADR/структурную роль; расширение allowlist для сокрытия игрового значения — нарушение духа правила (review).
- Сканер — текстовый/AST-скан код-обращений (числовые литералы), упоминания в комментариях/строках не считаются; переиспользовать подход сканера изоляции (tests/unit/engine/support/engine-isolation-scanner.ts) где уместно, не создавая вторую конвенцию сканирования.
- Сканер должен проходить на коде foundation-engine-core (RNG/reducer/state), реализуемом параллельно: структурные/алгоритмические числа покрываются allowlist; игровые величины в engine-core не хардкодятся (они берутся из Registry в Core-эпиках).
- Мутации выполняются во временные фикстуры с полным откатом; остаточных изменений в репозитории нет.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001–002: генератор, тип Registry, drift-сверка (значения уже в Registry).
- Story 003: цепочка генерации/CI-wiring (сканер входит в test:game автоматически как engine-тест).
- Изоляция engine (запрещённые импорты/Math.random) — foundation-engine-core Story 001 (не дублировать; этот сканер — только игровые числа).
- Поведение и расчёты — Core/Feature-эпики (DEFERRED).

---

## QA Test Cases

*Written at story creation (QL-STORY-READY, inline QA-оценка, full mode, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: сканер собирает игровые значения из yaml и сканирует продуктовые исходники
  - Given: entities.yaml (constants 5/4/100/1/6; tables: очки 10/5/100/20/…/1000, множители 2/3/4/5/10, enemy hp 100…1000, dice 1…6); продуктовые исходники engine/app
  - When: построить множество игровых значений; просканировать `src/engine/src` и `src/app/src` (без registry.ts и тестов)
  - Then: множество содержит все числовые значения constants/tables (рекурсивно по вложенным структурам); скан возвращает список нарушений «файл:строка:литерал»; сгенерированный registry.ts и тестовые файлы не сканируются
  - Edge cases: число в комментарии/строке не считается нарушением; вложенные значения enemy_slots (hp/dice) попадают в множество; deprecated-записи не добавляют значений; отсутствующий yaml → тест падает loudly

- **AC-2**: текущие продукты чисты; allowlist явный и обоснованный
  - Given: продуктовые исходники engine (включая RNG ADR-0006)/app; allowlist сканера
  - When: запустить скан на текущем репозитории
  - Then: 0 нарушений вне allowlist; каждая запись allowlist имеет обоснование (алгоритмическая константа ADR-0006 / структурная роль); игровых величин в allowlist нет
  - Edge cases: hex-константы PRNG (0x6D2B79F5 и др.) не являются игровыми значениями из yaml и не требуют сокрытия; структурный `1` (индекс/приращение состояния) отличается от игрового base_lock_limit=1 по роли и обоснован в allowlist; новое игровое число в yaml автоматически расширяет множество (скан перечитывает yaml)

- **AC-3**: мутационная чувствительность в engine и app, тестовые фикстуры вне скана
  - Given: чистые продукты; временные файловые фикстуры
  - When: (a) внедрить `const diceCount = 5` в продуктовый файл-фикстуру engine; (b) внедрить `const lockLimit = 1` (игровая роль) в продуктовый файл-фикстуру app; (c) внедрить то же в тестовый файл/фикстуру; просканировать; откатить мутации
  - Then: (a) и (b) скан возвращает ≥1 нарушение и тест падает; (c) тестовый файл не попадает в скан (0 нарушений); после отката скан снова чист; остаточных фикстур нет
  - Edge cases: `5.0`/`0x5` формы литерала ловятся (числовое равенство); число внутри строки журнала не ловится; colocated-тест engine с игровым числом не попадает в скан (конвенция tests/README.md)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/registry_hardcode_guard.test.ts` — must exist and pass

**Status**: [x] Complete — 2026-11-23

**Реализация**:
- Сканер: `tests/unit/engine/support/registry-hardcode-guard.ts` (тестовая инфраструктура, вне engine-runtime). Конвенция сканера изоляции story-001 переиспользована без редактирования его модуля: `node:module.stripTypeScriptTypes` (Node ≥22.13, fail-closed) + лексер маскировки комментариев/строк/regex/шаблонов (код `${}`-интерполяций остаётся кодом). Числовые литералы сравниваются числовым равенством (`5`/`5.0`/`0x5`/`5e0`/`1_000`/`0b101`); часть идентификатора и BigInt-суффикс не считаются.
- Множество игровых значений: `collectGameValues(yaml)` — constants.value (active) + tables.values (active) рекурсивно, включая числовые ключи (грани/уровни/этажи) и вложенные hp/dice; deprecated не учитываются; notes/строки/formulas не извлекаются; отсутствующий yaml/секции → loud-ошибка. Текущее множество: 1,2,3,4,5,6,10,20,30,40,50,60,80,100,120,125,150,200,250,300,400,450,500,600,750,800,1000.
- Allowlist `HARDCODE_ALLOWLIST`: явные записи «файл + значения + паттерн строки + обоснование» — константы mulberry32/splitmix32 (ADR-0006: 0x6D2B79F5/0x9E3779B9/0x85EBCA6B/0x21F0AAAD/0x735A2D97/61, сдвиги 7/14/15/16, 2^32), FNV-1a (ADR-0010: 0x811C9DC5/0x01000193), SEGMENT_SIZE=256 (ADR-0010), структурные `1` (rng `1 | a`, nextInt `bound < 1`, journal `j.length + 1`, state `RUN_STATE_VERSION = 1`) — только file+pattern. Игровое значение глобально (pattern=null) освободить нельзя — проверяется тестом-аудитом allowlist.
- Область скана: `src/engine/src` (кроме `data/registry.ts`) + `src/app/src`; `*.test.ts`/`*.spec.ts`/`__tests__`/`__fixtures__` исключаются (конвенция tests/README.md).

**Проверки (2026-11-23, Node v22.23.2)**:
- `npm run typecheck` → зелёный (tsc -b src/engine src/app + tests/tsconfig.json).
- `npm run test:engine` → 10 файлов, 138 тестов passed (включая существующие engine_isolation/rng_prng_contract/rng_nextint/journal_structural/registry_generator/registry_artifact_sync/registry_tables_sync/infrastructure_smoke — не сломаны).
- `tests/unit/engine/registry_hardcode_guard.test.ts` → 13 тестов passed: AC-1 (множество из yaml, комментарии/строки, deprecated/loud-fail, исключение registry.ts/тестов), AC-2 (0 нарушений на engine/app; аудит allowlist; структурный 1 vs игровая роль в rng.ts; авторасширение множества из yaml), AC-3 (мутации 5/1/6/100 в engine и app фикстуры → ≥1 нарушение с откатом; формы литерала; строки журнала; тестовые фикстуры вне скана; fail-closed на нестираемом синтаксисе). Мутации — только os.tmpdir, остаточных изменений нет.

---

## Dependencies

- Depends on: Story 002 (Registry существует и закоммичен — сканер исключает его как легитимный носитель значений) must be DONE
- Unlocks: Epic DoD (запрет хардкода подтверждён); Core/Feature-эпики (сканер охраняет data-driven инвариант при реализации механик)
