# Story 002: Обработчик INIT_RUN — конфигурация партии (E24) и generateRun внутри reduce

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (инициализация E24, тест инициализации), `design/gdd/custom-dice.md` (воспроизводимость), `design/ux/master-panel.md` («Детерминированный replay»)
**Requirement**: `TR-turn-machine-014`, `TR-custom-dice-008` (механизм детерминизма генерации)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010: Replay и персистентность (ревизия 2026-11-20); ADR-0006: RNG-потоки (ревизия 2026-11-20)
**ADR Decision Summary**: Начальная конфигурация — один источник: replay начинает с blank-state текущей версии; INIT_RUN (players/classes/initiative/seed) — обязательный первый action; генерация маршрута `generateRun` выполняется ВНУТРИ обработчика INIT_RUN (мировой RNG), не отдельным шагом вне reduce (закрытие C1). Сид фиксируется в состоянии; derive(seed, SPLIT_WORLD/SPLIT_PLAYER) — splitmix32-финализатор, нормализация `>>>0` (ADR-0006).

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (чистый TS engine) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0006): два запуска одного сида дают равные итоги; (ADR-0010): конфигурация и генерация — через Action, не отдельным шагом вне reducer. ADR-0009 (генерация контента) — pending (Feature); содержательное наполнение врагов/разновидностей/наград — DEFERRED, каркас маршрута по RULES §8.1 и числам реестра (ADR-0008).

**Control Manifest Rules (this layer)**:
- Required: инициализация registry → `createInitialState(version)` (blank-state) → app материализует сид (given|crypto random) → `dispatch(INIT_RUN)`; обработчик конфигурирует партию и выполняет `generateRun(seed)` ВНУТРИ reduce (мировой RNG), фаза «Алтарь»; сид фиксируется в состоянии (architecture.md Phase 3 + ADR-0010/0006).
- Forbidden: генерировать маршрут/конфигурировать забег вне reduce (отдельный generateRun-шаг, второй канал мутации); логировать INIT_RUN без материализованного сида; `Math.random()` внутри engine — случайный сид порождает app (crypto).
- Guardrail: один переход reduce ≤ 5 мс; RunState + журнал ≤ 10 МБ.

---

## Acceptance Criteria

*From GDD `design/gdd/turn-machine.md` (E24) + ADR-0010/0006, scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: Принятый INIT_RUN из blank-state конфигурирует партию по E24: players (1..party_max=4 из реестра), classes (повторы разрешены), initiative; сид фиксируется в `RunState.seed` и RNG (`rng.world.seed = derive(seed, SPLIT_WORLD)`, `rng.playerRolls.seed = derive(seed, SPLIT_PLAYER)`, нормализация `>>>0`); фаза после INIT_RUN — «Алтарь» (§9.2); журнал получает русские записи инициализации. **Initiative — точная перестановка CharacterId партии**: length === players, без дублей/неизвестных/пропущенных ID (схема ID — контракт engine-core 005/006); порядок инициативы сохраняется точно, отличный от порядка classes допустим.
- [x] AC-2: `generateRun(seed)` выполняется ВНУТРИ обработчика INIT_RUN (мировой RNG): до INIT_RUN blank-state маршрута не содержит; после — `RunState.map` с каркасом 5 этажей по **RULES §8.1**: этаж 1 [Алтарь, Бой, Ивент, Бой, Костёр, Босс], этажи 2–5 [Ивент, Бой, Ивент, Бой, Костёр, Босс]; единственный вызов generateRun — в обработчике INIT_RUN (скан call-sites), отдельного экспортированного канала генерации вне reduce нет. Содержательная генерация врагов/разновидностей/локаций/наград — DEFERRED (Feature/run, ADR-0009 pending); числа каркаса — из реестра (ADR-0008), не хардкодятся.
- [x] AC-3: Невалидный INIT_RUN отклоняется с русской причиной без изменения state/RNG/журнала (state referentially equal): seed не число/нецелый; players вне 1..4 (реестр party_max) или нецелый; classes.length ≠ players; неизвестный class ID; initiative не является точной перестановкой партии (пустая/дубль/неизвестный ID/пропущенный персонаж/лишний); повторный INIT_RUN в уже сконфигурированном забеге. Reject не продвигает RNG (счётчик draws = 0); после reject blank-state сохраняется — последующий валидный INIT_RUN принимается.
- [x] AC-4: Детерминизм: два независимых `reduce(createInitialState(v), INIT_RUN{seed})` → идентичные RunState (deep-equal, включая map, rng.world.state, rng.playerRolls.state, journal.hash); заданный сид воспроизводит ту же партию (GDD turn-machine, тест E24). Мутация: generateRun вне обработчика / подмена мирового потока на playerRolls → тест детерминизма/скан падает; после отката — зелёный.
- [x] AC-5: Бюджет перехода: один `reduce(blank, INIT_RUN)` (включая generateRun) — структурно работа ограничена объёмом генерации (5×6 узлов; draws ≤ K×узлы, K из реестра; нет O(N²)-паттернов); перф-замер (вторичный сигнал): медиана ≥20 прогонов ≤ 5 мс на целевой машине — репортится, не flaky-ассерт.

---

## Implementation Notes

*Derived from ADR-0010 Decision + ADR-0006 Decision + architecture.md Phase 3 (Initialization order):*

- Обработчик INIT_RUN добавляется в reducer engine-core story-006 (каркас диспетчеризации уже там; поведенческое наполнение INIT_RUN — здесь). Union Action не расширяется: INIT_RUN уже в 19 типах (`{type:'INIT_RUN'; players; classes; seed?; initiative}`); seed опционален только для удобства UI — в обработчике нечисловой/отсутствующий seed отклоняется (материализация — ответственность app до логирования, ADR-0010).
- Конфигурация: party из players/classes (CharacterId — схема engine-core 005); HP-база через реестр (calculated_character_hp/max_character_hp=100 начальное, ADR-0008); инициатива — валидированная перестановка; фаза «Алтарь»; первый узел 1 этажа — Алтарь (§9.2). Выдача 50 золота и выбор усиления Алтаря (§9.2) — NODE_ACTION/Feature rewards, не INIT_RUN (DEFERRED).
- `generateRun(seed): GeneratedMap` — модуль engine/run (architecture.md), вызывается ТОЛЬКО внутри обработчика INIT_RUN; мировой RNG: `derive(seed, SPLIT_WORLD)` → состояние потока; каркас узлов по RULES §8.1 детерминирован; содержимое узлов (враги/разновидности/награды) генерируется заранее seeded, но наполнение — Feature (ADR-0009 pending): на Foundation — каркас + детерминированные заглушки содержимого, не противоречащие канону (скрытый контент до Оракула).
- Нормализация сида `>>>0`; нечисловой/нецелый сид — reject с русской причиной (ADR-0006). Диапазон [0, 2^32) гарантирует app (crypto.getRandomValues); engine нормализует целые.
- Reject-путь: до любого потребления RNG и appendEvent; возвращается тот же объект state (referentially equal), rng/journal не трогаются (контракт engine-core 006).
- Интеграционные фикстуры: blank-state через createInitialState (engine-core 005); node-env Vitest, без DOM/таймеров/Math.random.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: serializeRun/валидация записи (здесь — обработчик действия).
- Story 003: replay(record) и проверка версии.
- Story 004: NEW_RUN (сброс забега).
- Содержательная генерация врагов/разновидностей/локаций/наград, Оракул — Feature/run+rewards (ADR-0009 pending); Алтарь-усиления/50 золота — Feature rewards (NODE_ACTION).
- UI init-экрана (игроки→классы→сид→инициатива) и материализация random-сида через crypto — Presentation-эпик (app).
- Схема CharacterId/ClassId и blank-state — engine-core story-005; PRNG/derive/nextInt — engine-core 002/003.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: GAPS → REVISED). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: конфигурация партии по E24
  - Given: blank-state createInitialState(v); валидный INIT_RUN{players:2, classes:[Рыцарь,Маг], seed:123, initiative:[p2,p1]}; реестр party_max=4
  - When: reduce(blank, INIT_RUN)
  - Then: rejected===null; characters length=2, классы назначены; state.seed===123; rng.world.seed===derive(123,SPLIT_WORLD), rng.playerRolls.seed===derive(123,SPLIT_PLAYER) (splitmix32, ADR-0006), нормализация >>>0; фаза === «Алтарь» (§9.2); инициатива [p2,p1]; журнал: русские записи инициализации (length>0, кириллица)
  - Edge cases: players=1 и 4 — границы приняты; повторы классов разрешены (реестр v1); seed=0; инициатива — перестановка, отличная от порядка classes (сохраняется точно); мёртвые пропускаются в инициативе — схема (на старте все живы)

- **AC-2**: generateRun ВНУТРИ reduce, детерминированный каркас
  - Given: blank-state; скан исходников engine на вызовы generateRun
  - When: reduce(blank, INIT_RUN{seed}); осмотр state.map; скан call-sites
  - Then: до INIT_RUN маршрута нет; после — 5 этажей: этаж 1 [Алтарь,Бой,Ивент,Бой,Костёр,Босс], этажи 2–5 [Ивент,Бой,Ивент,Бой,Костёр,Босс] (RULES §8.1); единственный вызов generateRun — в обработчике INIT_RUN; отдельного экспортированного вызова вне reduce нет
  - Edge cases: другой сид — тот же каркас типов узлов, иное содержимое; враги/разновидности/награды — DEFERRED (Feature/ADR-0009 pending; числа из реестра ADR-0008)

- **AC-3**: невалидный INIT_RUN без побочных эффектов
  - Given: параметризованные: seed "x"/1.5/NaN; players 0/5/1.5 (реестр 1..4); classes.length≠players; неизвестный class ID; initiative []/дубль/неизвестный ID/пропущенный персонаж/лишний ID (точная перестановка); повторный INIT_RUN в сконфигурированном забеге
  - When: reduce(state, невалидный INIT_RUN) на каждый случай
  - Then: rejected!==null, русская причина; возвращённый state referentially equal входу (toBe); rng.world.state/playerRolls.state и journal.length/hash не изменились
  - Edge cases: reject не продвигает RNG (счётчик draws=0); после reject blank-state сохраняется — последующий валидный INIT_RUN принимается; повторный INIT_RUN вне blank-state — отказ

- **AC-4**: детерминизм двух независимых прогонов + мутация
  - Given: два свежих createInitialState(v); одинаковый INIT_RUN{seed:777}
  - When: два независимых reduce; сравнение
  - Then: RunState deep-equal, включая map, rng.world.state, rng.playerRolls.state, journal.hash; заданный сид воспроизводит ту же партию (тест E24)
  - Edge cases: разные сиды → rng.world.state различается; мутация vi.mock: generateRun вне обработчика / мировой поток подменён playerRolls → тест детерминизма/скан красный; restore → зелёный

- **AC-5**: бюджет перехода (структурный приоритет)
  - Given: целевая конфигурация (players=4, 5 этажей); счётчики работы (draws RNG, созданные узлы, append журнала)
  - When: один reduce(blank, INIT_RUN)
  - Then: структурно: работа ограничена объёмом генерации (5×6 узлов; draws ≤ K×узлы, K из реестра; нет O(N²)-паттернов); перф-замер (вторичный сигнал): медиана ≥20 прогонов ≤5 мс на целевой машине — репортится, не flaky-ассерт
  - Edge cases: холодный/прогретый прогон — оба в отчёте; структурная проверка первична, wall-clock — справочный

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/init_run.test.ts` — must exist and pass
- Инфраструктурная заметка: vitest-проект `engine` (node) должен включать `tests/integration/engine/**/*.test.ts` (добавить include при реализации; конвенция tests/README.md и engine-core stories 008/009).

**Status**: [x] Created and passing — `tests/integration/engine/init_run.test.ts` (23 теста, все QA-кейсы AC-1..5 + изоляция/hardcode guard reducer.ts/run.ts).

**Verification (фактические результаты, 2026-11-23)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests/tsconfig.json).
- `npm run test:engine` — **15 файлов / 233 теста passed** (включая init_run 23, reducer_contract 25, policy_scaffold 19, registry_pipeline с песочницей).
- `npm run test:game` — **16 файлов / 236 тестов passed**.
- `tests/integration/engine/init_run.test.ts` — 23/23 passed; `tests/unit/engine/reducer_contract.test.ts` — 25/25 passed (контракт не сломан).
- Перф-замер AC-5 (вторичный сигнал): медиана 30 прогонов `reduce(blank, INIT_RUN{players:4})` ≈ 0.028 мс (min 0.021, max 0.110) — бюджет ≤5 мс выполнен с запасом; структурная проверка первична (5×6=30 узлов, мировой поток потреблён, playerRolls не тронут).
- vitest-проект `engine` уже включает `tests/integration/engine/**/*.test.ts` (vitest.config.mts) — include не требовался.

**Отклонения (согласованы с Main 2026-11-23)**:
1. **CharacterId — позиционная схема `char-a`..`char-d`** (контракт engine-core 005/006; каноническая фикстура reducer_contract `['char-a','char-b']` обязана приниматься). QA-обозначения `p1`/`p2` в story — позиционные имена игроков, отображаются на `char-a`/`char-b`. Схема задокументирована в reducer.ts (`partyCharacterIds`).
2. **Минимальная адаптация тест-инфраструктуры reducer_contract.test.ts**: INIT_RUN handler добавил runtime-импорты `./rng`/`./run`/`../data/registry` в reducer.ts; загрузчик мутантов `loadReducerMutant` (dep/specifier list) и compile-фикстура (dep list) расширены под новые зависимости (run.ts/rng-draws.ts). Ассерты/логика тестов НЕ изменены; все 25 тестов зелёные. Адаптация необходима для реализации handler и не ослабляет тест.

**Кросс-story конфликт (ЗАКРЫТ 2026-11-23)**: `policy_scaffold.test.ts` (engine-core 007) первоначально падал на матрице «legalActions синхронен фазовому gate reducer» — фикстура policy с непустой партией в фазе setup ожидала INIT_RUN легальным, но корректный handler отклоняет повторный INIT_RUN в сконфигурированном забеге (AC-3); downstream `registry_pipeline.test.ts` падал через песочницу. Агент ImplEngineCore007Policy согласовал вариант (a): `legalActions` учитывает state-gate (INIT_RUN легален только при `phase==='setup' && party.length===0`, синхронно `validateInitRun`, ADR-0010 «обязательный первый INIT_RUN»); матрица теста расширена на {blank-state, сконфигурированный забег}. Поведение reducer не менялось (канонически корректно). После фикса полный прогон зелёный (test:engine 233, test:game 236).

**Файлы**:
- `src/engine/src/core/reducer.ts` — INIT_RUN handler (валидация `validateInitRun`, конфигурация `configureParty`, позиционные CharacterId, generateRun внутри reduce, фаза altar).
- `src/engine/src/core/run.ts` (новый) — `generateRun(seed): GeneratedRun` каркас маршрута §8.1, мировой RNG (derive SPLIT_WORLD + nextInt pre-roll боевых узлов), число этажей из реестра enemy_slots.
- `tests/integration/engine/init_run.test.ts` (новый) — 23 теста.
- `tests/unit/engine/reducer_contract.test.ts` — адаптация загрузчика мутантов/compile-фикстуры (см. отклонение 2).

---

## Dependencies

- Depends on: Story 001 (контракт записи/сида); внешние (эпик foundation-engine-core): story-002 (PRNG/derive), story-003 (nextInt), story-005 (RunState/createInitialState), story-006 (union Action/reduce) must be DONE; эпик foundation-registry (типизированный Registry: party_max, dice_count, HP-базы) — для data-driven чисел
- Unlocks: Story 003, Story 004, Story 005
