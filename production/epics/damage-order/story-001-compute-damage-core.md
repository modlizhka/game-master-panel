# Story 001: computeDamage — конвейер, база по экземплярам, типы

> **Epic**: Core — Damage Order
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/gdd/damage-order.md` (AC: табличные тесты compute_damage проверяют каждый шаг §4 на контексте, где перестановка множителей дала бы другой результат; разбивка с комбинациями разных типов изменяет только вклад прокачанного типа; сумма без прокачки = канонической базе банка)
**Requirement**: `TR-damage-order-001`, `TR-damage-order-003`, `TR-damage-order-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007: Порядок урона (ревизия 2026-11-20) + ADR-0008: Registry-конфиг
**ADR Decision Summary**: `computeDamage(ctx: DamageContext): DamageResult` — единственный расчёт; превью и факт используют ОДНУ `buildDamageContext(state)`. База = Σ (очки экземпляра × множитель прокачки этого экземпляра) по разбивке банка; множитель прокачки относится только к очкам своего экземпляра. Каждый экземпляр урона имеет ровно один тип из закрытого перечня `damage_types` (physical/fire/cold/holy); Стеклянный наследует тип комбинации. Типы и шкалы — data-driven из реестра.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0007): табличные тесты каждого шага §4 на различимом контексте; контроль канона (этаж 3, порог 150, холод 80 по Пылающему → 160; огонь 200 → 0).

**Control Manifest Rules (this layer)**:
- Required: computeDamage — единственный расчёт; база по экземплярам, прокачка только к своему; ровно один тип из damage_types; числа data-driven; порядок операций — правило корректности.
- Forbidden: хардкод игровых значений; новые множители/капы/округления вне канона; смешанные типы источников; второй расчёт урона в UI.
- Guardrail: computeDamage O(экземпляры); reduce ≤ 5 мс.

---

## Acceptance Criteria

*From GDD `design/gdd/damage-order.md` + RULES.md §4, scoped to this story:*

- [x] AC-1: `computeDamage(ctx)` — единственный расчёт урона; база строится по экземплярам комбинаций (`Breakdown`), а не по уже просуммированному банку: `база = Σ (очки экземпляра × множитель прокачки этого экземпляра)`. Сумма без прокачки (все уровни 0) равна канонической базе банка (Σ очков экземпляров).
- [x] AC-2: Множитель прокачки применяется только к очкам своего экземпляра: разбивка с комбинациями разных типов изменяет только вклад прокачанного типа; прокачка одной комбинации не меняет вклад соседней; одиночные грани используют собственные шкалы (Единицы/Пятёрки), не шкалу группы аналогичного номинала.
- [x] AC-3: Каждый экземпляр урона имеет ровно один тип из закрытого перечня `damage_types` (physical/fire/cold/holy); соответствие источников типам — таблица §4 (ЗАПИСЬ/закреплённое сгорание/Рыцарь/Электризация/Обсидиановый/Дротик — physical; Поджигание/Магмовый — fire; Оледенение/Ледяной — cold; святой — только от Крестика). Стеклянный — множитель, тип наследуется от комбинации. Смешанных источников нет.
- [x] AC-4: Конвейер §4 реализует фиксированный порядок шагов (база → пассивные → временные → ситуативные → Крестик → иммунитет → уязвимость → фильтр Призрачного); на контексте, где перестановка дала бы другой наблюдаемый результат, канонический порядок воспроизводится. Табличный тест каждого шага.
- [x] AC-5: Числа data-driven: `damage_types`, шкалы прокачки (`tables.upgrade_multipliers`/`upgrades`), `ghost_threshold`, `obsidian_split_multiplier` — из реестра; никаких новых округлений/капов/множителей модуль не вводит.

---

## Implementation Notes

*Derived from ADR-0007 (ревизия 2026-11-20) + architecture.md Phase 4:*

- Новый модуль `src/engine/src/damage/compute-damage.ts`: типы `DamageContext`/`DamageResult`/`InstantEffect`/`ModifierGroups`/`EnemyContext` (поля по ADR-0007 Key Interfaces: breakdown, upgrades, instant, enemy, modifiers, splitDraw?). `computeDamage` — чистая функция, не мутирует state/RNG.
- База по экземплярам: для каждого `BreakdownEntry` — очки × множитель прокачки своего типа (`registry.upgrades[combo][level]`, уровень 0 = ×1). Одиночные 1/5 — шкалы `ones`/`fives`; Сет/Каре/Роял единицы/пятёрки — общие шкалы Сета/Каре/Рояла (§7 допущение).
- Типы: закрытый union `DamageType` из реестра (`damageTypes`). Назначение типа источника — таблица §4; Стеклянный наследует тип комбинации (не отдельный тип). Магия крови — лечение, тип не назначается (вне computeDamage урона).
- Конвейер: явные группы (пассивные/временные/ситуативные) → Крестик → иммунитет → уязвимость → фильтр. Каждый шаг — отдельная функция/этап, тестируемый таблично. Детали групп/Крестика/фильтра — stories 002–004; здесь — каркас конвейера, база, типы и порядок.
- `buildDamageContext(state)` — единая сборка контекста (story 008 превью); здесь computeDamage принимает готовый ctx. splitDraw — сырая грань д6 раскола из reducer (story 005), undefined в превью.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: порядок групп E4, Пиво у использовавшего (детализация временной группы).
- Story 003: Крестик/святой/иммунитет/уязвимость (детализация шагов).
- Story 004: фильтр Призрачного (детализация).
- Story 005: Стеклянный/Обсидиановый, раскол (ситуативная группа, splitDraw).
- Story 006: Рыцарь E6 и мгновенные без множителей банка.
- Story 008: buildDamageContext/previewDamage.
- Шкалы прокачки (выдача уровней) — Feature combo-upgrades; здесь применение из состояния.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: база по экземплярам
  - Given: Breakdown [Сет единиц 100, пятёрка 5], все уровни прокачки 0
  - When: computeDamage(ctx)
  - Then: база = 105 (Σ очков экземпляров); без прокачки = канонической базе банка
  - Edge cases: пустой Breakdown → 0; мутация «база по просуммированному банку с множителем на всё» → тест падает

- **AC-2**: поэкземплярная прокачка
  - Given: Breakdown [Сет единиц 100, Каре пятерок 100], прокачка Сета уровень 1 (×2), Каре 0
  - When: computeDamage
  - Then: вклад Сета 200, Каре 100 (не изменился); сумма 300; прокачка Каре не меняет Сет
  - Edge cases: одиночная единица — шкала ones, не set; Сет единиц — шкала set (§7); мутация «множитель на весь банк» → тест падает

- **AC-3**: типы урона
  - Given: источники ЗАПИСЬ/Поджигание/Оледенение/Рыцарь/Обсидиановый/Ледяной/Магмовый/Электризация/Дротик
  - When: computeDamage (назначение типа)
  - Then: physical/fire/cold согласно таблице §4; ровно один тип на экземпляр; Стеклянный наследует тип комбинации; смешанных нет
  - Edge cases: Магия крови — не урон (тип не назначается); мутация «Поджигание physical» → тест падает

- **AC-4**: порядок шагов
  - Given: контекст, где перестановка шагов даёт другой результат (напр. Крестик ×2 до/после иммунитета; уязвимость до/после фильтра)
  - When: computeDamage
  - Then: канонический порядок §4 воспроизводится; табличный тест каждого шага
  - Edge cases: контроль канона этаж 3 порог 150: холод 80 по Пылающему → 80×2=160≥150 → 160; огонь 200 → иммунитет → 0; мутация порядка → тест падает

- **AC-5**: data-driven
  - Given: реестр damage_types/upgrade_multipliers/ghost_threshold/obsidian_split_multiplier
  - When: computeDamage; статический скан модуля
  - Then: числа адресуются реестром; игровых литералов нет (hardcode guard); новых округлений/капов нет
  - Edge cases: мутация «зашить порог 150» → hardcode-тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/compute_damage_core.test.ts` — must exist and pass

**Status**: [x] Created — `tests/unit/engine/compute_damage_core.test.ts` (34 теста, все зелёные, 2026-11-24)

**Data-driven (2026-11-26)**: миграция адресации выполнена 2026-11-26 — ×2/×5/порог §4 адресуются `registry.tables.damage_multipliers` (отчёт `production/qa/rules-audit-core-2026-11-26.md`), якоря теста переведены, числовые эталоны не изменились.

**Verification (2026-11-24)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests).
- `npm run test:engine` — 27 файлов / 554 теста passed (520 существующих не сломаны; engine_isolation и hardcode guard compute-damage.ts чистые; registry_pipeline зелёный).
- `npm run test:game` — 28 файлов / 557 тестов passed.
- Покрытие: AC-1 база по экземплярам (105; пустой→0; чистота/повторный вызов/JSON round-trip); AC-2 поэкземплярная прокачка (Сет×2 не меняет Каре; ones/fives собственные шкалы; все уровни 0..5 = registry.upgrades); AC-3 типы по таблице §4 (ровно один тип, blood не урон, glass не источник, holy только от Крестика); AC-4 табличный тест каждого шага + контроль канона этаж3 порог150 холод80→160/огонь200→0 + различимость порядка (уязвимость до фильтра); AC-5 hardcode guard модуля чист, изоляция чиста, порог data-driven (коэффициент×этаж).
- Мутационная чувствительность (os.tmpdir, откат rmSync): база по просуммированному банку→падает; константный множитель на весь банк→падает; Поджигание physical→падает; фильтр до уязвимости→контроль 160 падает; зашить порог 150→hardcode guard падает.

**Примечание для аудитора (data-driven sourcing, ADR-0008)**: в реестре нет отдельных полей множителей уязвимости/Крестика (×2) и святого (×5), а также числового коэффициента порога Призрачного вне expression-строки. Модуль адресует их реестром без игровых литералов: ×2 = первый множитель шкалы §7 (`tables.upgrade_multipliers`, уровень 1); ×5 = `constants.dice_count`; коэффициент порога = минимальный выход `formulas.ghost_threshold.output_range` (этаж 1). expression-строки не исполняются (ADR-0008). Если автор решит ввести явные поля множителей в реестре (как `tables.mage_multiplier` в classes-003), адресацию следует перевести на них — поведение и контроль канона не меняются.

**Ответ аудитора (gm-rules-auditor, rules-audit-core, 2026-11-26)**: введены явные
производные копии `design/registry/entities.yaml` → `tables.damage_multipliers`
(поля `cross_multiplier`, `vulnerability_multiplier`, `holy_multiplier`,
`situational_die_multiplier`, `ghost_threshold_per_floor`; вариант A, ADR-0008, по
прецеденту `knight_trigger`/`mage_multiplier`), с CI-сверкой каждого поля с конкретной
строкой канона §4/§8.3/§11 и мутационной чувствительностью
(`tests/unit/engine/registry_tables_sync.test.ts`) и закрытой схемой в генераторе
(`tools/gen-registry.mjs`). Продуктовый код в этом прогоне не менялся: перевод адресации
`DOUBLE`/`HOLY_MULTIPLIER`/`GHOST_BASE` с совпадения значений §7/§1/§8.2 на эти поля —
отдельная задача миграции со списком затронутых замороженных тестов,
`production/qa/rules-audit-core-2026-11-26.md` (раздел «Задача миграции адресации»).

---

## Dependencies

- Depends on: dice-scoring-001 (Breakdown/экземпляры), Foundation registry (tables/damage_types) must be DONE
- Unlocks: Stories 002, 003, 004, 005, 006, 007, 009; turn-machine-007/008/009 (события урона)