# Story 001: Генератор gen-registry.mjs — детерминированный вывод YAML→registry.ts

> **Epic**: Foundation — Registry
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: cross-cutting (все `design/gdd/*.md`); ведущие: `design/gdd/dice-scoring.md`, `design/gdd/combo-upgrades.md`
**Requirement**: `TR-dice-scoring-010`, `TR-combo-001`, `TR-combo-005`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008: Data-driven конфигурация реестра (ревизия 2026-11-20)
**ADR Decision Summary**: `design/registry/entities.yaml` → типизированный `src/engine/src/data/registry.ts` plain node-скриптом (`.mjs`, не Vite-плагин); `yaml@2` — dev-зависимость вне engine. Вывод детерминированный (сортировка ключей, без timestamp); генератор не импортирует программный API `typescript` (нет до 7.1); formulas — только метаданные/ссылки, генерация исполняемого кода из expression-строк запрещена; парсинг канона в генераторе запрещён (вариант B отклонён).

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0; генератор — plain node `.mjs` (Node ≥22.12) | **Risk**: LOW (генерация вне Vite)
**Engine Notes**: Post-Cutoff APIs Used: не используются генератором (plain node + yaml@2). Verification Required (ADR-0008): Registry типизирован и совпадает с entities.yaml; числа не хардкодятся в engine/app. Программный API `typescript` недоступен до 7.1 — генератор его не импортирует.

**Control Manifest Rules (this layer)**:
- Required: игровые значения — data-driven из реестра (типизированный Registry из entities.yaml) — source: technical-preferences + architecture.md Phase 2 (ADR-0008).
- Forbidden: хардкод игровых значений; сторонние библиотеки внутри `@gm/engine` (yaml — только dev-зависимость корневого пакета/генератора, не engine-runtime) — source: technical-preferences, ADR-0001.
- Guardrail: тесты engine исполняются в node-окружении Vitest без браузера/DOM.

---

## Acceptance Criteria

*From ADR-0008 Decision + EPIC foundation-registry, scoped to this story:*

- [x] AC-1: `tools/gen-registry.mjs` — plain node `.mjs`, парсит `design/registry/entities.yaml` через `yaml@2` (dev-зависимость корневого пакета, вне engine; уже присутствует в root devDependencies — не добавлять в `@gm/engine`) и создаёт `src/engine/src/data/registry.ts` с секциями `constants`/`items`/`formulas`/`damageTypes`/`entities`/`upgrades`/`tables`; в артефакт попадают только записи `status: active`.
- [x] AC-2: Детерминированный вывод: ключи сортированы, без timestamp/случайных значений; два последовательных запуска на одних и тех же entities.yaml дают побайтово идентичный файл.
- [x] AC-3: Генератор не импортирует программный API `typescript` и не парсит канон `design/RULES.md`; formulas эмитируются только как метаданные/ссылки — исполняемый код из `expression`-строк (напр. `"50 * floor"`) не генерируется.
- [x] AC-4: `upgrades` и `damageTypes` выводятся из данных yaml без парсинга канона: `damageTypes` — маппинг записи `entities.damage_types.attributes.types` в top-level закрытый перечень (порядок yaml); `upgrades` — 7 шкал §7 из `tables.upgrade_multipliers` (уровни 1–5) + базовый уровень 0 = ×1 (notes записи tables, TR-combo-005); 5 шкал комбинаций — ключи `tables.combo_scores`, шкалы одиночных граней (Единицы/Пятёрки) — зачётные грани `tables.single_face_scores`.

---

## Implementation Notes

*Derived from ADR-0008 Decision/Implementation Guidelines:*

- Plain node `.mjs`, не Vite-плагин: `tsc` и Vitest engine (node-env) не проходят через Vite, плагин дал бы dev/build-расхождение наличия файла. Результат — статический типизированный объект без runtime YAML-парсера в engine.
- Сгенерированный файл — в `rootDir: ./src` engine-пакета (TS 7 дефолты, `types: []`); артефакт коммитится (стратегия ревизии 2026-11-20), не gitignore.
- Детерминизм: сортировка ключей на всех уровнях, фиксированный порядок секций, без `Date.now()`/timestamp/случайности в выводе — стабильность `*.tsbuildinfo`/incremental и CI-сверки.
- `formulas` — именованные метаданные/ссылки (name, source-ссылка на канон, variables, output_range, notes); `expression`, если присутствует, — только строковый литерал-метаданные, никогда исполняемый код. Единственный расчёт — `computeDamage`/`scoreRoll` в engine (Core-эпики); вторая реализация арифметики запрещена. Deprecated-записи (напр. `character_max_hp`) в артефакт не эмитируются.
- `entities` в Registry — разновидности (burning/frozen/ghost_variant); запись `damage_types` промотируется в top-level `damageTypes` и не дублируется в `entities`.
- Для тестируемости генератор может поддерживать флаг вывода во временный путь/временный yaml; путь по умолчанию — `src/engine/src/data/registry.ts`. Тестовые мутации yaml/артефакта полностью откатываются.
- Тип `Registry` и точные значения данных — Story 002; здесь — механика генерации и детерминизм.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: тип `Registry` по Key Interfaces ADR-0008, сверка значений артефакта с yaml (drift-тест), коммит артефакта.
- Story 003: явная цепочка генерации перед typecheck/test, CI-сверка, сборка Vite 8.
- Story 004: запрет хардкода игровых значений (статический сканер).
- Сверка tables с каноном — существующий `tests/unit/engine/registry_tables_sync.test.ts` (не дублировать, не изменять).
- Поведение (применение множителей, расчёты) — Core/Feature-эпики (DEFERRED).

---

## QA Test Cases

*Written at story creation (QL-STORY-READY, inline QA-оценка, full mode, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: генератор создаёт registry.ts со всеми секциями из entities.yaml (active-записи)
  - Given: `design/registry/entities.yaml` (version 1); `tools/gen-registry.mjs`; yaml@2 в root devDependencies
  - When: запустить `node tools/gen-registry.mjs`
  - Then: создан `src/engine/src/data/registry.ts`; присутствуют секции constants/items/formulas/damageTypes/entities/upgrades/tables; deprecated-запись `character_max_hp` отсутствует; `@gm/engine` package.json не содержит yaml в dependencies
  - Edge cases: запись `status: deprecated` не эмитируется; отсутствующая обязательная секция yaml → генератор падает loudly (не молча создаёт пустой модуль); повторный запуск не меняет файл

- **AC-2**: побайтово идентичный вывод при повторном запуске
  - Given: неизменённый entities.yaml; генератор
  - When: запустить генератор дважды, прочитать оба результата (или сравнить с закоммиченным артефактом)
  - Then: файлы побайтово идентичны (строгое сравнение содержимого); ключи объектов в выводе отсортированы; в файле нет timestamp/дат генерации/случайных значений
  - Edge cases: порядок ключей во входном yaml не влияет на вывод (сортировка); числовые ключи tables (1..5) сортируются стабильно; CRLF/LF не плавает между запусками

- **AC-3**: нет импорта typescript API, нет парсинга канона, formulas — только метаданные
  - Given: исходник `tools/gen-registry.mjs`; сгенерированный registry.ts
  - When: статически проверить импорты генератора; проверить обращения к `design/RULES.md`; просканировать секцию formulas артефакта
  - Then: нет импорта `typescript` (программный API отсутствует до 7.1); генератор не читает/не парсит канон; formulas содержат только метаданные (name/variables/output_range/notes/ссылки); `expression` встречается только как строковый литерал, исполняемого кода из expression нет
  - Edge cases: expression `"50 * floor"` (ghost_threshold) и `"100 + armor_bonus"` (calculated_character_hp) — строки-метаданные, не функции; попытка eval/Function-конструктора в генераторе отсутствует

- **AC-4**: upgrades/damageTypes выводятся из tables/entities yaml
  - Given: tables.upgrade_multipliers (1→2, 2→3, 3→4, 4→5, 5→10; notes: уровень 0 = ×1), tables.combo_scores (set/quad/royal/small_straight/big_straight), tables.single_face_scores (грани 1, 5), entities.damage_types.types
  - When: сгенерировать registry.ts; прочитать upgrades и damageTypes
  - Then: damageTypes = закрытый перечень [physical, fire, cold, holy] в порядке yaml; upgrades содержит ровно 7 шкал §7 (set/quad/royal/small_straight/big_straight + Единицы/Пятёрки по зачётным одиночным граням); множители уровней 1–5 = 2/3/4/5/10, уровень 0 = ×1 (базовое состояние, TR-combo-005)
  - Edge cases: уровень 0 отсутствует в tables.upgrade_multipliers.values — базовый ×1 берётся из notes записи (не выдумывается); порядок damageTypes не пересортировывается алфавитно (порядок канона §4 через yaml); лишняя шкала не появляется

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/registry_generator.test.ts` — must exist and pass

**Status**: [x] Complete (2026-11-23)

**Evidence**:
- `tests/unit/engine/registry_generator.test.ts` — создан, 13 тестов, все проходят (QA AC-1…AC-4 + типизированный доступ).
- `npm run typecheck` — чист (tsc -b src/engine src/app + tsc --noEmit -p tests/tsconfig.json).
- `npm run test:engine` — зелёный: 7 файлов / 83 теста, включая существующие engine_isolation, rng_prng_contract, infrastructure_smoke, registry_tables_sync (5 тестов канон-сверки не сломаны).
- Детерминизм подтверждён: два запуска генератора побайтово идентичны друг другу и закоммиченному артефакту `src/engine/src/data/registry.ts` (cmp); перестановка ключей/записей yaml и CRLF-вход дают тот же вывод; в артефакте нет дат/timestamp-значений; скан изоляции engine на артефакте чист.
- Артефакт `src/engine/src/data/registry.ts` сгенерирован и записан (коммитится; не gitignore). Генератор `tools/gen-registry.mjs` — plain node .mjs, yaml@2 devDep корня; программный API typescript не импортируется; канон не парсится; formulas — только метаданные (expression — строковые литералы).
- Мутации yaml/артефакта в тестах — только во временных копиях (os.tmpdir) с полным откатом; закоммиченные файлы не изменены тестами.

---

## Dependencies

- Depends on: None (entities.yaml и yaml@2 devDep уже в репозитории)
- Unlocks: Story 002 (типизированный Registry и drift-сверка), далее Story 003/004
