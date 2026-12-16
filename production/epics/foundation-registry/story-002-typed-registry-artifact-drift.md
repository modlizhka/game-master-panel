# Story 002: Типизированный Registry — артефакт, коммит и CI-сверка дрейфа с entities.yaml

> **Epic**: Foundation — Registry
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: cross-cutting (все `design/gdd/*.md`); ведущие: `design/gdd/damage-order.md`, `design/gdd/run-floors-enemies.md`, `design/gdd/turn-machine.md`, `design/gdd/artifacts.md`, `design/gdd/rewards-events.md`
**Requirement**: `TR-damage-order-004`, `TR-run-005`, `TR-run-010`, `TR-turn-machine-008`, `TR-turn-machine-012`, `TR-artifacts-001`, `TR-rewards-003`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008: Data-driven конфигурация реестра (ревизия 2026-11-20)
**ADR Decision Summary**: Типизированный `Registry` (constants/items/formulas/damageTypes/entities/upgrades/tables) генерируется из entities.yaml и коммитится; CI-тест дрейфа сверяет артефакт с yaml и валит прогон при расхождении. Состав: constants (dice_count, base_lock_limit, obsidian_split_multiplier, party_max, max_character_hp), items (category, unique_per_run, notes), formulas (метаданные/ссылки), damageTypes (закрытый перечень), entities (разновидности), upgrades (шкалы §7), tables (вариант A, derived_from).

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (engine node-env) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None (статический импорт сгенерированного модуля). Verification Required (ADR-0008): Registry типизирован и совпадает с entities.yaml; числа не хардкодятся в engine/app.

**Control Manifest Rules (this layer)**:
- Required: игровые значения — data-driven из реестра (типизированный Registry: dice_count, base_lock_limit, obsidian_split_multiplier, damage_types, шкалы §7); числа не хардкодятся — source: technical-preferences + architecture.md Phase 2 (ADR-0008).
- Forbidden: хардкод игровых значений; сторонние библиотеки внутри `@gm/engine` (drift-тест использует yaml как dev-зависимость тестовой инфраструктуры, не engine-runtime) — source: technical-preferences, ADR-0001.
- Guardrail: тесты engine исполняются в node-окружении Vitest без браузера/DOM.

---

## Acceptance Criteria

*From ADR-0008 Decision/Key Interfaces + EPIC foundation-registry, scoped to this story:*

- [x] AC-1: Сгенерированный `src/engine/src/data/registry.ts` экспортирует тип `Registry` и `registry` по Key Interfaces ADR-0008: `constants` (dice_count/base_lock_limit/obsidian_split_multiplier/party_max/max_character_hp — числа), `items: Record<ItemId, ItemDef>` (category/unique_per_run/notes), `damageTypes: readonly ['physical','fire','cold','holy']`, `upgrades: Record<ComboType, readonly number[]>` (7 шкал, уровни 0–5), `formulas: Record<string, FormulaRef>` (метаданные/ссылки), `entities: Record<string, EntityRef>` (burning/frozen/ghost_variant: immune_to/vulnerable_to/damage_filter), `tables` (single_face_scores/combo_scores/upgrade_multipliers/enemy_slots). Файл в `rootDir: ./src` engine-пакета; `npm run typecheck` проходит; engine не получает runtime-зависимостей.
- [x] AC-2: CI-тест дрейфа: закоммиченный артефакт побайтово равен свежему выводу генератора на текущем entities.yaml; расхождение (правка yaml без регенерации ИЛИ ручная правка артефакта) валит тест. Мутационная чувствительность доказана на обоих направлениях с полным откатом.
- [x] AC-3: Значения артефакта соответствуют записям yaml (сверка данных): constants dice_count=5, party_max=4, max_character_hp=100 (начальное HP, не потолок), base_lock_limit=1, obsidian_split_multiplier=6; все 6 артефактов items category=artifact и unique_per_run=true, кубики/расходники unique_per_run=false; entities burning_variant (immune_to fire/vulnerable_to cold), frozen_variant (immune_to cold/vulnerable_to fire), ghost_variant (vulnerable_to holy, damage_filter=ghost_threshold); enemy_slots — целые HP/dice по этажам 1–5 без округлений (TR-run-010: деление ÷этаж применяется в Core без потери дробной части — данные целые).
- [x] AC-4: Артефакт закоммичен (не gitignore); существующий `tests/unit/engine/registry_tables_sync.test.ts` сохраняется без изменений и проходит (сверка tables yaml↔канон — отдельный слой, не дублируется drift-тестом).

---

## Implementation Notes

*Derived from ADR-0008 Decision/Key Interfaces:*

- Стратегия артефакта (ревизия 2026-11-20): коммит + CI-сверка. Альтернатива gitignore + генерация на лету отклонена: артефакт должен быть проверяем CI-сверкой и доступен без запуска генератора.
- Drift-тест: запустить генератор во временный путь (или сравнить содержимое закоммиченного файла со свежей генерацией в памяти/временном файле) и сравнить побайтово с `src/engine/src/data/registry.ts`. Падение loudly при расхождении — цель. Тест не модифицирует закоммиченный артефакт; мутации yaml/артефакта во временных копиях с откатом.
- Типы ItemId/ComboType/FormulaRef/EntityRef — производные от данных генерации (union строковых литералов имён записей); `Registry` — точный тип из Key Interfaces ADR-0008. `tables.combo_scores`/`enemy_slots` допускают вложенные структуры (`Record<string, unknown>` в ADR — минимальный контракт; уточнение структуры допустимо, значения не меняются).
- Данные не выдумываются: каждое значение — из записи entities.yaml (constants.value, items.category/unique_per_run/notes, entities.attributes, tables.values). max_character_hp — НАЧАЛЬНОЕ здоровье (§5, Q12: максимума нет); calculated_character_hp — формула-метаданные, не потолок.
- Равномерный выбор из допустимого пула [ДОПУЩЕНИЕ] (TR-rewards-003) фиксируется в реестре/конфиге (канон §9.4 [УТОЧНЕНО], DECISIONS-E E12): данные unique_per_run/category уже несут политику пулов; числовое распределение каноном не задано и не выдумывается. Если для фиксации допущения требуется новая запись реестра — эскалация автору (gm-rules-auditor), не самостоятельное добавление чисел. Поведение пулов (фильтрация встреченных артефактов, seeded-выбор) — Feature-эпик rewards (DEFERRED).
- Экспорт registry из точки входа `@gm/engine` (`src/engine/src/index.ts`) — для typed-доступа engine/app.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: механика генератора и детерминированный вывод (здесь — тип, значения, drift-сверка, коммит).
- Story 003: явная цепочка генерации перед typecheck/test и прогон в CI; сборка Vite 8.
- Story 004: статический сканер запрета хардкода.
- Сверка tables с каноном — существующий registry_tables_sync.test.ts (сохраняется, не изменяется).
- Поведение: пересчёт Лат/HP, пулы выдач, иммунитет/уязвимость в расчёте урона — Core/Feature-эпики (DEFERRED).

---

## QA Test Cases

*Written at story creation (QL-STORY-READY, inline QA-оценка, full mode, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: типизированный Registry по Key Interfaces ADR-0008, typecheck проходит
  - Given: сгенерированный `src/engine/src/data/registry.ts`; tsconfig engine (rootDir ./src, types: [], strict)
  - When: импортировать `registry` и тип `Registry` в engine-тесте; запустить `npm run typecheck`
  - Then: все 7 секций присутствуют с типами ADR-0008; constants — числа; damageTypes — readonly tuple из 4 типов в порядке physical/fire/cold/holy; upgrades — 7 шкал readonly number[]; entities — 3 разновидности; typecheck чист; dependencies `@gm/engine` пусты
  - Edge cases: обращение к несуществующему ItemId/ComboType — ошибка типизации (закрытые union); `import type` из app допустим; случайный импорт yaml в engine-исходнике запрещён (ловится сканером Story 004/изоляции)

- **AC-2**: drift-тест артефакт↔yaml, мутационная чувствительность в обе стороны
  - Given: закоммиченный registry.ts; entities.yaml; генератор Story 001
  - When: (a) drift-тест на чистом репозитории; (b) временно изменить значение в копии yaml (напр. dice_count 5→6) и перегенерировать во временный путь, сравнить с артефактом; (c) временно изменить число в копии артефакта, сравнить со свежей генерацией
  - Then: (a) побайтово идентично, тест проходит; (b) и (c) тест падает на расхождении; после отката мутаций тест снова проходит; закоммиченные файлы не изменены
  - Edge cases: изменение только пробелов/порядка ключей в yaml без изменения данных → вывод идентичен (детерминизм Story 001), тест проходит; добавление записи в yaml без регенерации → падение; удаление артефакта → падение loudly

- **AC-3**: значения артефакта = записи yaml (constants/items/entities/enemy_slots)
  - Given: registry.ts; entities.yaml
  - When: прочитать значения из импортированного registry и сравнить с записями yaml (парсинг yaml в тесте — dev-инфраструктура)
  - Then: constants = {dice_count:5, party_max:4, max_character_hp:100, base_lock_limit:1, obsidian_split_multiplier:6}; items: armor/clock/pencil/fishing_rod/cross/numerator — category artifact, unique_per_run true; glass/ice/magma/obsidian/cheat/stone_die и coffee/dart/donut/gum/beer/ketamine — unique_per_run false; burning_variant immune_to=fire/vulnerable_to=cold, frozen_variant immune_to=cold/vulnerable_to=fire, ghost_variant vulnerable_to=holy/damage_filter=ghost_threshold; enemy_slots: этаж 1 fight1 {hp:100,dice:1} … этаж 5 boss {hp:1000,dice:6} — целые, без округлений
  - Edge cases: deprecated character_max_hp отсутствует; max_character_hp — начальное HP (не максимум, Q12); enemy_slots не содержит дробных значений и не округляет (TR-run-010: ÷этаж — поведение Core, данные целые); notes предметов сохранены для ховер-модалок app

- **AC-4**: артефакт закоммичен; registry_tables_sync.test.ts сохранён и проходит
  - Given: git-репозиторий; tests/unit/engine/registry_tables_sync.test.ts
  - When: проверить отслеживание файла артефакта git (не ignored); запустить engine-тесты
  - Then: registry.ts отслеживается git и не попадает под gitignore; registry_tables_sync.test.ts существует без изменений и проходит (4 таблицы + derived_from); drift-тест не дублирует канон-сверку (сверяет артефакт↔yaml, не yaml↔канон)
  - Edge cases: правка канона без синхронизации tables валит именно registry_tables_sync (не drift-тест); правка yaml без регенерации валит drift-тест; оба теста независимы

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/registry_artifact_sync.test.ts` — создан, 19 тестов, все проходят (QA AC-1…AC-4; кросс-граничная: генератор node .mjs ↔ engine-артефакт ↔ тестовая инфраструктура).

**Status**: [x] Complete (2026-11-23)

**Evidence**:
- CI-сверка дрейфа: `tests/integration/engine/support/registry-drift.ts` (`assertArtifactInSync`) — генерация `tools/gen-registry.mjs --yaml <копия> --out <os.tmpdir>` и побайтовое сравнение с артефактом; расхождение падает loudly с причиной (окно строк вокруг первого отличия). Входные файлы не модифицируются; временный каталог убирается полностью. Генератор story-001 не изменялся.
- AC-2 мутационная чувствительность в обе стороны с откатом: (a) чистый репозиторий — побайтово идентично; (b) копия yaml dice_count 5→6 без регенерации → падение с причиной `/dice_count/`; (c) ручная правка числа в копии артефакта → падение; добавление записи yaml (drift_probe) без регенерации → падение; удаление артефакта → loud-падение «артефакт не читается»; после отката мутаций сверка снова проходит, закоммиченные yaml/артефакт побайтово не изменены. Только пробелы/порядок ключей yaml без изменения данных → вывод идентичен артефакту, дрейфа нет (детерминизм story-001).
- AC-1 типизированный доступ: все 7 секций; constants — числа; damageTypes — readonly tuple ['physical','fire','cold','holy'] в порядке yaml; upgrades — 7 шкал readonly number[] уровней 0–5; entities — 3 разновидности; items/formulas/tables типизированы. Закрытые unions: @ts-expect-error на невалидные ключи items/upgrades/entities/formulas/constants, deprecated character_max_hp и индекс damageTypes[4] — ошибки компиляции ловятся typecheck. dependencies/peerDependencies `@gm/engine` пусты.
- AC-3 значения = записи yaml (парсинг yaml в тесте — dev-инфраструктура): constants {dice_count:5, party_max:4, max_character_hp:100, base_lock_limit:1, obsidian_split_multiplier:6}; все active items сверены с yaml (category/unique_per_run/notes; 6 артефактов artifact+unique=true, кубики/расходники unique=false); entities burning/fire→cold, frozen/cold→fire, ghost/holy+ghost_threshold (сверка с attributes yaml); formulas — метаданные active-записей, deprecated character_max_hp отсутствует; upgrades = базовый ×1 из notes upgrade_multipliers + уровни 1–5 yaml → [1,2,3,4,5,10] ×7 шкал; enemy_slots — целые HP/dice этажей 1–5 (этаж 1 fight1 {hp:100,dice:1} … этаж 5 boss {hp:1000,dice:6}), без округлений; tables = values yaml.
- AC-4: `git check-ignore` артефакта = 1 (не ignored); артефакт виден git (`ls-files --cached --others --exclude-standard`); `registry_tables_sync.test.ts` сохранён без изменений, 5 тестов проходят; drift-слой канон RULES.md не читает — слои независимы (проверено тестом).
- Верификация (2026-11-23): `npm run typecheck` — чисто; `npm run test:engine` — 8 файлов, 102 теста, все зелёные (registry_tables_sync 5, registry_generator 13, engine_isolation 12 — не сломаны).
- Отклонения: (1) артефакт на момент проверки untracked в git-индексе (не ignored, виден git) — коммит файлов спринта выполняет автор/lead, implementer-агент git-коммитов не делает; AC-4 проверен по не-gitignore + git-видимости. (2) Экспорт registry из `src/engine/src/index.ts` (Implementation Notes) не выполнялся: контракт спринта запрещает трогать index.ts (параллельная работа engine-core); типизированный доступ подтверждён прямым импортом артефакта.

---

## Dependencies

- Depends on: Story 001 (генератор с детерминированным выводом) must be DONE
- Unlocks: Story 003 (явная цепочка генерации), Story 004 (запрет хардкода); все Core/Feature-эпики (typed-доступ к данным)
