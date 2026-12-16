# Story 001: scoreRoll — алгоритм максимальной суммы и эталоны §1

> **Epic**: Core — Dice Scoring
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/dice-scoring.md` (AC: табличный тест каждого примера §1; ни одна кость не входит в два экземпляра; сумма очков экземпляров = сумме броска; авто-разбивка не уступает любой допустимой по сумме, канонический приоритет при равенстве)
**Requirement**: `TR-dice-scoring-002`, `TR-dice-scoring-004`, `TR-dice-scoring-010`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer + ADR-0007: Порядок урона + ADR-0008: Registry-конфиг
**ADR Decision Summary**: `scoreRoll(faces)` — чистая функция от граней (architecture.md Phase 4); умножение выполняет только `computeDamage`, оценщик возвращает базу без множителей. Экземпляры комбинаций хранятся раздельно (поэкземплярная прокачка §4/§7). Числа — data-driven из реестра (`tables.combo_scores`, `tables.single_face_scores`, `dice_count`); локальных коэффициентов оценки нет.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): одинаковые (state, action) → одинаковый результат; scoreRoll детерминирован и сериализуем.

**Control Manifest Rules (this layer)**:
- Required: зачётность = свойство грани (1/5), не разбивки; числа data-driven из реестра; scoreRoll — чистая функция, state не мутируется, RNG не продвигается.
- Forbidden: хардкод игровых значений; вторая реализация оценки в UI; двойное использование кости; альтернативный приоритет разбора.
- Guardrail: reduce ≤ 5 мс; scoreRoll O(кости).

---

## Acceptance Criteria

*From GDD `design/gdd/dice-scoring.md` + RULES.md §1, scoped to this story:*

- [x] AC-1: Табличный тест воспроизводит каждый пример RULES.md §1: `1 1 1 5 5` → Сет единиц 100 + две пятёрки 10 = 110; `5 5 5 5 1` → Каре пятерок 100 + единица 10 = 110; `1 1 1 1 1` → Роял единиц 1000 (а не Сет + 2 одиночные); `1 5 3 3 4` → 15 (кости 3,3,4 незачётные); `2 3 4 6 6` → 0. Совпадают сумма, тип и состав каждого экземпляра, зачётные и незачётные кости.
- [x] AC-2: Алгоритм максимальной суммы §1: (1) все 5 костей образуют стрит → берётся стрит, ничего больше; (2) иначе самая большая группа одинаковых граней ≥3 (Сет/Каре/Роял по размеру), кости изымаются; (3) оставшиеся — одиночные зачётные (1→10, 5→5); (4) незачётный остаток очков не даёт. Второго Сета в броске из 5 костей быть не может.
- [x] AC-3: Ни одна кость не входит в два экземпляра; сумма очков экземпляров равна возвращённой сумме броска; результат — сериализуемая структура (сумма, типизированные экземпляры `Breakdown`, участвующие кости, незачётный остаток).
- [x] AC-4: Для броска с несколькими интерпретациями авто-результат не уступает любой другой допустимой разбивке по сумме и следует каноническому приоритету при равенстве; оба стрита (Малый 125 / Большой 250) и группа максимального размера — обязательные эталоны.
- [x] AC-5: Очки комбинаций и одиночных граней берутся из реестра (`tables.combo_scores`, `tables.single_face_scores`), размер полной руки — `dice_count`; локальных коэффициентов оценки в модуле нет.

---

## Implementation Notes

*Derived from ADR-0007/0008 + architecture.md Phase 4:*

- Новый модуль `src/engine/src/scoring/score-roll.ts` (kebab-case), публичный `scoreRoll(faces: Face[]): Breakdown` + сумма/остаток. Типы `Breakdown`/`ComboBreakdownEntry`/`SingleBreakdownEntry` уже в `core/state.ts` — переиспользовать, не дублировать.
- Алгоритм строго по §1 (порядок шагов выше). Стрит проверяется только при участии всех 5 костей (`dice_count`); группа ≥3 — по размеру (Роял 5 > Каре 4 > Сет 3). Очки — `registry.tables.combo_scores.{set,quad,royal}[грань]`, стриты — `small_straight`/`big_straight`, одиночные — `single_face_scores[грань]`.
- Зачётность — `isScoringFace` (core/state.ts, читает реестр); незачётный остаток возвращается как список костей без очков.
- Чистая функция: не мутирует вход, не читает RNG/часы/DOM; детерминированный приоритет при равенстве (канонический порядок §1). Сериализуемость: только JSON-значения.
- Начисление банка (экземпляры → `Bank.breakdown`) — НЕ здесь: оркеструет turn-machine `EVALUATE_ROLL` (story turn-machine-004). Здесь — чистая оценка одного броска.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: усечённая рука (<5), пустой бросок, равенство режимов.
- Story 003: GM_OVERRIDE / validateBreakdown / инвалидация.
- Story turn-machine-004: начисление экземпляров в банк, классификация обязательств.
- Умножение очков множителями — damage-order computeDamage.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: эталоны §1
  - Given: наборы граней `1,1,1,5,5` / `5,5,5,5,1` / `1,1,1,1,1` / `1,5,3,3,4` / `2,3,4,6,6`
  - When: scoreRoll(faces)
  - Then: суммы 110 / 110 / 1000 / 15 / 0; типы и состав экземпляров совпадают с каноном (Сет+2 пятёрки / Каре+единица / Роял / 2 одиночные / пусто); незачётные кости перечислены
  - Edge cases: `1,1,1,1,1` — именно Роял 1000, не Сет+2 одиночные (110); мутация «Роял разбирается как Сет» → тест падает

- **AC-2**: алгоритм максимальной суммы
  - Given: броски со стритом (`1,2,3,4,5` и `2,3,4,5,6`), с группой 4 (`2,2,2,2,5`), с группой 3 и одиночными
  - When: scoreRoll
  - Then: стрит → только стрит (125/250), ничего не добавляется; Каре 2→40 + пятёрка 5; Сет изымается, остаток — одиночные
  - Edge cases: стрит + возможная группа — стрит приоритетнее (шаг 1); второго Сета нет (3+3=6>5)

- **AC-3**: целостность разбивки
  - Given: произвольные допустимые раскладки (перебор малых наборов)
  - When: scoreRoll
  - Then: каждая кость ровно в одном экземпляре (или в остатке); Σ очков экземпляров = возвращённая сумма; структура сериализуема (JSON round-trip идентичен)
  - Edge cases: пустой остаток при всех зачётных; мутация «кость в двух экземплярах» → тест падает

- **AC-4**: максимальность и приоритет
  - Given: бросок, допускающий несколько интерпретаций (напр. `1,1,1,5,5`: Сет+2 пятёрки 110 vs все одиночные 40)
  - When: scoreRoll; сравнить с перебором допустимых разбивок
  - Then: авто-сумма ≥ любой допустимой; при равенстве — канонический приоритет §1
  - Edge cases: группа максимального размера (Роял > Каре > Сет); оба стрита различимы (125 vs 250)

- **AC-5**: data-driven
  - Given: реестр с tables.combo_scores/single_face_scores/dice_count
  - When: scoreRoll; статический скан модуля
  - Then: очки адресуются реестром; игровых литералов (100/200/1000/125/250/10/5) в модуле нет (hardcode guard)
  - Edge cases: мутация «зашить 100 за Сет единиц» → hardcode-тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/score_roll.test.ts` — must exist and pass

**Status**: [x] Created — `tests/unit/engine/score_roll.test.ts` (26 тестов, все зелёные, 2026-11-24)

**Verification (2026-11-24)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests).
- `npm run test:engine` — 23 файла / 420 тестов passed (394 существующих не сломаны; engine_isolation и hardcode guard score-roll.ts чистые; registry_pipeline зелёный).
- `npm run test:game` — 24 файла / 423 теста passed.
- Покрытие: AC-1 эталоны §1 (5 табличных); AC-2 алгоритм (стриты/Каре/Сет/остаток, перебор 252 мультимножеств — ≤1 групповой экземпляр); AC-3 целостность+JSON round-trip на всех 252 наборах, чистота/повторный вызов; AC-4 максимальность = максимум перебора допустимых разбивок на всех 252 наборах, приоритет §1, Роял>Каре>Сет, оба стрита, детерминизм перестановки; AC-5 hardcode guard модуля чист, изоляция чиста, очки всех комбинаций/граней = реестр.
- Мутационная чувствительность (os.tmpdir, откат rmSync): «Роял как Сет» → эталон/целостность падают; «кость в двух экземплярах» → целостность падает; «зашить 100 за Сет» → hardcode guard ловит литерал 100 и data-driven ожидание нарушено; после отката модуль чист.

**Implementation**: `src/engine/src/scoring/score-roll.ts` — `scoreRoll(faces): ScoreRollResult {total, breakdown: Breakdown, leftover}`; типы Breakdown/ComboBreakdownEntry/SingleBreakdownEntry переиспользованы из core/state.ts; зачётность — isScoringFace; числа — registry (dice_count/combo_scores/single_face_scores), составы стритов и размеры групп выводятся из домена граней и dice_count (игровых литералов в модуле нет). Начисление банка — turn-machine-004 (не здесь).

---

## Dependencies

- Depends on: Foundation engine-core 005 (схема Breakdown), registry (tables) must be DONE
- Unlocks: Story 002, Story 003; turn-machine-004 (начисление банка)