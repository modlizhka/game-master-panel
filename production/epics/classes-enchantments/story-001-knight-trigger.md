# Story 001: Рыцарь — условие срабатывания и шкала §6.1 (реестр)

> **Epic**: Core — Classes & Enchantments
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/classes-enchantments.md` (AC: сценарий с несколькими Рыцарями показывает срабатывание первого личного броска каждого; очки этих бросков остаются в банке, мгновенный урон журналируется отдельно; для каждого уровня Рыцаря табличный тест принимает/отклоняет броски по границам условия §6.1, включая повторные подходящие броски по допущению)
**Requirement**: `TR-classes-001`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007: Порядок урона + ADR-0008: Registry-конфиг
**ADR Decision Summary**: «Первый бросок» Рыцаря — первый ЛИЧНЫЙ бросок персонажа в этом бою; при нескольких Рыцарях состояние отслеживается для каждого отдельно. Прокачка расширяет условие (§6.1): уровень 0 — только первый бросок в бою; 1 — бросает все 5 костей; 2 — хотя бы 4; 3 — хотя бы 3; 4 — хотя бы 2; 5 — всегда. На уровнях 1–5 мгновенный урон срабатывает на каждом подходящем броске (допущение), очки остаются в банке. Величина мгновенного урона = полная сумма разбивки × множители (E6) — computeDamage (damage-order-006); здесь — условие срабатывания. Шкалы data-driven (ADR-0008).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: табличный тест границ условия §6.1 по уровням 0–5; per-Рыцарь состояние; шкалы сверяются CI-тестом с каноном.

**Control Manifest Rules (this layer)**:
- Required: Рыцарь — первый личный бросок, per-Рыцарь состояние, повторные классы; шкала §6.1 data-driven из реестра; очки остаются в банке.
- Forbidden: хардкод шкалы §6.1; общий номер броска партии вместо личного; замена условия собственной классификацией «первого»/«полного».
- Guardrail: reduce ≤ 5 мс; knightInstant O(1).

**Prerequisite (data-driven gap)**: шкала условия Рыцаря §6.1 отсутствует в `registry.tables`. Эта story добавляет производную копию `tables.knight_trigger` (derived_from «design/RULES.md §6.1», значения: уровень→минимальное число костей {0: 'first', 1: 5, 2: 4, 3: 3, 4: 2, 5: 0}) в `design/registry/entities.yaml` + тип Registry + CI-сверку `registry_tables_sync.test.ts`. Канон НЕ редактируется (ADR-0008 вариант A).

---

## Acceptance Criteria

*From GDD `design/gdd/classes-enchantments.md` + RULES.md §6.1, scoped to this story:*

- [x] AC-1: «Первый бросок» — первый ЛИЧНЫЙ бросок персонажа в текущем бою; при нескольких Рыцарях состояние способности отслеживается для каждого отдельно. Рыцарь, бросивший после другого персонажа или после Мага, всё равно использует собственный первый бросок; общий номер броска партии не поглощает способность.
- [x] AC-2: Табличный тест для каждого уровня Рыцаря 0–5 принимает/отклоняет броски по границам условия §6.1: 0 — только первый бросок в бою; 1 — бросает все 5 костей; 2 — хотя бы 4; 3 — хотя бы 3; 4 — хотя бы 2; 5 — всегда. На уровнях 1–5 срабатывает на каждом подходящем броске (допущение), не только на первом.
- [x] AC-3: Срабатывание Рыцаря не удаляет очки выпавшей комбинации из банка; мгновенный урон журналируется отдельно (величина — damage-order-006 computeDamage E6).
- [x] AC-4: Шкала §6.1 добавлена в реестр (`tables.knight_trigger`, derived_from §6.1) и сверяется CI-тестом с каноном; число костей в броске data-driven (`dice_count`); локальных коэффициентов нет.
- [x] AC-5: Состояние «первый личный бросок в бою» per-Рыцарь сбрасывается при начале нового боя; повторные классы разрешены (§5), каждый Рыцарь независим.

---

## Implementation Notes

*Derived from ADR-0007/0008 + RULES.md §6.1:*

- `knightInstant` в `src/engine/src/classes/`: предикат срабатывания по уровню Рыцаря (`CharacterState.level`) и числу костей в броске + флаг «первый личный бросок в бою». Уровень 0 — только первый личный бросок; уровни 1–5 — число костей ≥ порога шкалы (5/4/3/2/0), на каждом подходящем броске.
- Per-Рыцарь состояние: флаг первого личного броска в бою (поле CharacterState или BattleState per-персонаж; сериализуемо). Сброс при начале боя. Несколько Рыцарьев — независимые флаги.
- Шкала §6.1: добавить `tables.knight_trigger` в entities.yaml (derived_from §6.1) + тип Registry + генератор + CI-сверка registry_tables_sync (мутационная проверка чувствительности). Число костей — `dice_count` для уровня 1 («все 5»).
- Величина мгновенного урона — НЕ здесь: computeDamage (damage-order-006) по instant-эффекту Рыцаря; здесь предикат и флаг. Очки остаются в банке (начисление — turn-machine-004).
- Число костей в броске — фактический состав (усечённая рука E1): уровень 1 «все 5» требует dice_count костей; при усечённой руке <5 уровень 1 не срабатывает (кроме уровня 5 «всегда»).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story damage-order-006: величина мгновенного урона Рыцаря E6 (computeDamage).
- Story turn-machine-004: оркестрация суб-порядка §3.2 (Рыцарь после оценки/банка), начисление очков.
- Story 003: множитель Мага §6.2 (отдельная шкала).
- Прокачка уровней класса (выдача на Костре) — Feature rewards-events.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: первый личный бросок per-Рыцарь
  - Given: партия 2 Рыцаря (char-a, char-b), бой начат; char-a бросил первым
  - When: char-b бросает (его первый личный бросок)
  - Then: char-b срабатывает (собственный первый бросок); общий номер броска партии не поглощает; после Мага тоже срабатывает
  - Edge cases: второй бросок char-a (уровень 0) → не срабатывает; мутация «общий счётчик партии» → тест падает

- **AC-2**: границы шкалы §6.1
  - Given: Рыцарь уровня 0/1/2/3/4/5; броски 5/4/3/2/1 костью
  - When: knightInstant (предикат)
  - Then: 0 — только первый бросок (любое число); 1 — 5 костей (4 не срабатывает); 2 — ≥4; 3 — ≥3; 4 — ≥2; 5 — всегда (1 кость); уровни 1–5 на каждом подходящем броске
  - Edge cases: граница уровня 2 (4 кости — да, 3 — нет); усечённая рука <5 для уровня 1; мутация границы → тест падает

- **AC-3**: очки в банке
  - Given: Рыцарь сработал, разбивка 105
  - When: оркестрация (turn-machine-004)
  - Then: очки 105 в банке; мгновенный урон отдельной записью журнала
  - Edge cases: мутация «Рыцарь удаляет очки из банка» → тест падает

- **AC-4**: data-driven шкала
  - Given: реестр tables.knight_trigger (derived_from §6.1)
  - When: knightInstant; CI-сверка registry_tables_sync
  - Then: шкала адресуется реестром; сверка с каноном проходит; мутация канона без синхронизации tables → тест падает
  - Edge cases: мутация «зашить порог 4» → hardcode-тест падает

- **AC-5**: сброс per-бой
  - Given: Рыцарь использовал первый бросок в бою 1; начался бой 2
  - When: knightInstant в бою 2 (уровень 0)
  - Then: первый личный бросок боя 2 срабатывает (флаг сброшен); повторные Рыцари независимы
  - Edge cases: мутация «флаг не сбрасывается» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/knight_trigger.test.ts` — 26 тестов, все проходят (AC-1..5 + 5 мутационных проверок чувствительности с откатом os.tmpdir)
- CI: `tests/unit/engine/registry_tables_sync.test.ts` расширен knight_trigger (парсинг §6.1 канона + сверка + мутация канона/копии без синхронизации → падение; 7 тестов)

**Verification (2026-11-24)**:
- `npm run typecheck` — зелёный
- `npm run test:engine` — 829/829 (36 файлов), включая engine_isolation/hardcode guard/knight_instant/golden_run (golden-snapshot не менялся)
- `npm run test:game` — 832/832 (37 файлов); registry_artifact_sync/registry_generator/registry_pipeline зелёные после регенерации

**Implementation**:
- `src/engine/src/classes/knight.ts` — knightInstant (предикат §6.1, O(1)), isFirstPersonalRoll, initKnightFirstRoll (сброс per-бой), markKnightFirstRoll (иммутабельная отметка)
- `src/engine/src/core/state.ts` — BattleState.knightFirstRoll: Readonly<Record<CharacterId, boolean>> (сериализуемо; отсутствие ключа = первый бросок доступен)
- `design/registry/entities.yaml` — tables.knight_trigger (derived_from «design/RULES.md §6.1», {0:'first',1:5,2:4,3:3,4:2,5:0}); канон НЕ редактировался
- `tools/gen-registry.mjs` — тип tables.knight_trigger: Readonly<Record<number, number | string>> (union из данных записи); `src/engine/src/data/registry.ts` регенерирован

**Deviations / вынужденные сопутствующие правки**:
- Порог 0 («всегда») и ключ 0 шкалы §6.1 попадают в множество игровых значений hardcode guard → 74 структурных нуля в 13 существующих engine-модулях стали нарушениями. Решение: точечный allowlist структурных нулей в `tests/unit/engine/support/registry-hardcode-guard.ts` (file+pattern, тест-аудит AC-2 соблюдён; игровая роль нуля вне паттерна по-прежнему нарушение) + нейтрализация структурного нуля в «чистых» фикстурах `registry_hardcode_guard.test.ts` (назначения тестов сохранены). Игровые литералы в продуктовом коде не добавлены; classes/knight.ts сканером чист (включая 0).
- Новое обязательное поле BattleState.knightFirstRoll добавлено в 9 тестовых фикстур боя (runstate_schema/desert_visibility/mode_equality/reducer_rng_gate/gm_override/incoming_damage/new_run/policy_scaffold/preview_damage) — только поле, логика чужих тестов не менялась.
- Оркестрация вызова initKnightFirstRoll при начале боя и markKnightFirstRoll при броске — turn-machine (соседний эпик); здесь контракт и функции управления флагом.

**Status**: [x] Created and passing (2026-11-24)

---

## Dependencies

- Depends on: Foundation registry (tables/генератор), damage-order-006 (величина E6) must be DONE
- Unlocks: Story 003 (шкала Мага §6.2 по тому же паттерну), turn-machine-004 (суб-порядок)