# ADR-0008: Data-driven конфигурация реестра

## Status

Accepted (ревизия 2026-11-20: tables в типе Registry; стратегия артефакта — коммит + CI-сверка; явная цепочка генерации перед typecheck/test; детерминированный вывод — закрытие C7 architecture-review 2026-11-19)

## Date

2026-11-16

## Engine Compatibility

| Field | Value |
|-------|-------|
| **Engine** | Web DOM / TypeScript 7.0.2 + Vite 8.3.8 |
| **Domain** | Foundation / Data |
| **Knowledge Risk** | LOW (статический импорт/генерация из YAML; Vite 8 — MEDIUM для сборки, сверено с modules/vite.md) |
| **References Consulted** | `docs/engine-reference/web/modules/vite.md`; `design/registry/entities.yaml`; `docs/framework/technical-preferences.md`; architecture.md Phase 2 |
| **Post-Cutoff APIs Used** | Vite 8 static import / build-time генерация (сверено: Rolldown/Oxc, `build.rolldownOptions`) |
| **Verification Required** | Registry типизирован и совпадает с entities.yaml; числа не хардкодятся в engine/app |

## ADR Dependencies

| Field | Value |
|-------|-------|
| **Depends On** | ADR-0003 (layout src/, npm workspaces) |
| **Enables** | Все Core/Feature модули (data-driven значения); epic foundation |
| **Blocks** | Epic foundation/registry — числа должны быть data-driven до реализации механик |
| **Ordering Note** | Registry-модуль создаётся до Core/Feature обработчиков |

## Context

### Problem Statement

Игровые значения (константы, предметы, шкалы прокачки, типы урона, пороги) живут в
каноне `design/RULES.md` и реестре `design/registry/entities.yaml`. Хардкод чисел в
коде нарушает инвариант «числа только в каноне/реестре» и создаёт риск расхождения
реализации с каноном. Нужен единый типизированный источник конфигурации для engine/app.

### Constraints

- Engine — чистый TS без зависимостей; реестр не должен тянуть runtime-библиотеки.
- Числа не дублируются вне канона/реестра (technical-preferences).
- Канон редактируется только автором; реестр — производный.

### Requirements

- Типизированный доступ к константам/предметам/шкалам/типам урона.
- Сборка/типизация ловят расхождение с реестром.
- Без runtime-зависимостей в engine.

## Decision

**`design/registry/entities.yaml` → типизированный `Registry`** на этапе сборки:

- Генерация TypeScript-модуля `src/engine/src/data/registry.ts` из entities.yaml **plain
  node-скриптом** (`.mjs`, не Vite-плагин: typecheck `tsc` и Vitest engine в node-env
  не проходят через Vite, плагин дал бы dev/build-расхождение наличия файла);
  YAML-парсер `yaml@2` — dev-зависимость вне engine (allowlist technical-preferences).
  Результат — статический типизированный объект без runtime YAML-парсера в engine.
  Сгенерированный файл — в `rootDir: ./src` engine-пакета (TS 7 дефолты, `types: []`);
  генератор не импортирует программный API `typescript` (нет до 7.1).
- **Стратегия артефакта (ревизия 2026-11-20): коммит + CI-сверка.** Сгенерированный
  `registry.ts` коммитится в репозиторий (не gitignore); CI-тест дрейфа сверяет артефакт
  с entities.yaml и валит прогон при расхождении. npm `prebuild` автозапускается ТОЛЬКО
  перед `build` и не покрывает `tsc -b`/`tsc --noEmit`/`vitest` — поэтому генерация
  вызывается ЯВНО во всех корневых командах: `typecheck` и `test:game`/`test:engine`
  предваряются шагом `node tools/gen-registry.mjs` (или `pretest`/`pretypecheck`-скрипты).
  Альтернатива (gitignore + генерация на лету) отклонена: артефакт должен быть проверяем
  CI-сверкой и доступен без запуска генератора.
- **Детерминированный вывод генератора**: ключи сортированы, без timestamp/случайных
  значений; повторный запуск на тех же entities.yaml даёт побайтово идентичный файл
  (стабильность `*.tsbuildinfo`/incremental и CI-сверки).
- Состав Registry: `constants` (dice_count, base_lock_limit, obsidian_split_multiplier,
  party_max, max_character_hp), `items` (артефакты/расходники/кубики с category,
  unique_per_run), `formulas` (именованные **метаданные/ссылки**: score_roll,
  compute_damage, ghost_threshold, calculated_character_hp), `damageTypes` (маппинг
  из секции `entities` yaml → top-level тип), `entities` (разновидности),
  `upgrades` (шкалы §7), **`tables`** (производные копии канонических таблиц §1/§7/§8.2
  с `derived_from`, вариант A).
- **Запрет генерации исполняемого кода из `expression`-строк formulas** (напр.
  `"50 * floor"`): формулы — только метаданные/ссылки; единственный расчёт —
  `computeDamage`/`scoreRoll` в engine, вторая реализация арифметики запрещена.
- App импортирует Registry для описаний предметов (ховер-модалки); engine — для
  вычислений. Хардкод игровых значений запрещён.

**[РЕШЕНО 2026-11-16, вариант A — автор]** Пробел источника данных закрыт: реестр
расширяется секцией **`tables`** — производные копии числовых таблиц канона
(одиночные грани и комбинации §1, шкалы прокачки §7, параметры врагов §8.2).
Политика реестра меняется решением автора: запрет копирования таблиц снимается
**только для секции `tables`**; каждая запись помечается `derived_from: RULES.md §N`,
канон остаётся единственным владельцем истины. **CI-тест сверки** парсит
соответствующие markdown-таблицы канона и сравнивает с `tables` при каждом
прогоне — расхождение (правка канона без синхронизации реестра) валит тест.
Build-time парсинг канона как источник генерации (вариант B) отклонён — хрупкий;
парсер используется только в тесте сверки, где падение loudly является целью.
Epic foundation/registry разблокирован.

### Key Interfaces

```ts
type Registry = {
  constants: { dice_count: number; base_lock_limit: number; obsidian_split_multiplier: number; party_max: number; max_character_hp: number };
  items: Record<ItemId, ItemDef>;                  // category, unique_per_run, notes
  damageTypes: readonly ['physical', 'fire', 'cold', 'holy'];
  upgrades: Record<ComboType, readonly number[]>;  // множители по уровням §7
  formulas: Record<string, FormulaRef>;            // именованные метаданные/ссылки (без исполняемого кода)
  entities: Record<string, EntityRef>;             // разновидности (immune_to/vulnerable_to/damage_filter)
  tables: {                                        // вариант A: производные копии канона
    single_face_scores: Record<number, number>;
    combo_scores: Record<string, unknown>;
    upgrade_multipliers: Record<number, number>;
    enemy_slots: Record<number, unknown>;
  };
};
declare const registry: Registry;  // сгенерирован из entities.yaml (коммитится, CI-сверка дрейфа)
```

## Alternatives Considered

### Alternative 1: Inline-константы в модулях
- **Description**: Числа константами в каждом модуле.
- **Pros**: Нет генерации.
- **Cons**: Дублирование, расхождение с каноном, нарушение data-driven.
- **Rejection Reason**: Запрещено technical-preferences; единственный источник — реестр.

### Alternative 2: Runtime YAML-парсер
- **Description**: Парсить entities.yaml в runtime библиотекой.
- **Pros**: Нет build-time генерации.
- **Cons**: Runtime-зависимость в engine (нарушает ADR-0001); overhead.
- **Rejection Reason**: Engine без зависимостей; генерация на сборке чище.

## Consequences

### Positive
- Единый типизированный источник чисел; расхождение ловится типизацией/сборкой.
- Engine без runtime-зависимостей.
- Ховер-модалки app берут описания из Registry.

### Negative
- Build-time генерация требует поддержки скрипта/плагина.
- Изменение реестра требует регенерации.

### Risks
- Рассинхрон registry.ts и entities.yaml. **Mitigation**: генерация в CI/pre-commit; тест совпадения.
- Vite 8 post-cutoff конфигурация. **Mitigation**: сверка с modules/vite.md (Rolldown/Oxc).

## GDD Requirements Addressed

| GDD System | Requirement | How This ADR Addresses It |
|------------|-------------|--------------------------|
| все GDD | TR-*-Data: числа из реестра, не хардкодятся | Типизированный Registry из entities.yaml |
| combo-upgrades.md | TR-combo-001: шкалы §7 через registry | upgrades в Registry |
| rewards-events.md | TR-rewards-003: пулы/уникальность артефактов | items с unique_per_run |
| damage-order.md | TR-damage-order-004: damage_types | damageTypes в Registry |

## Performance Implications
- **CPU**: статический объект, O(1) доступ.
- **Memory**: Registry компактен; в бюджете.
- **Load Time**: build-time генерация; runtime без парсинга.
- **Network**: none.

## Migration Plan
Кода нет — генератор Registry создаётся первым в foundation.

## Validation Criteria
- Registry типизирован, совпадает с entities.yaml (тест/CI).
- Grep игровых чисел в engine/app вне Registry → пусто.
- Сборка Vite 8 проходит с сгенерированным модулем.

## Related Decisions
- [ADR-0003: Layout src/](adr-0003-ocgs-layout.md)
- [ADR-0001: Изоляция engine](adr-0001-engine-isolation.md)
- [architecture.md Phase 2](architecture.md)
- [design/registry/entities.yaml](../../design/registry/entities.yaml)