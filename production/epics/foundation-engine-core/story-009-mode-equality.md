# Story 009: equalModuloMode и равенство итогов физического/виртуального режимов

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/ux/master-panel.md` («Детерминированный replay»: физика/виртуал одинаковый итог), `design/gdd/dice-scoring.md` (AC: одинаковые грани → идентичный сериализуемый результат в обоих режимах)
**Requirement**: `TR-ux-020`, `TR-dice-scoring-009`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006: RNG-потоки и детерминизм режимов (ревизия 2026-11-20)
**ADR Decision Summary**: Равенство итогов режимов проверяется компаратором `equalModuloMode(a,b)`: исключает `rng.playerRolls` и mode-специфичные записи журнала (источник граней ROLL vs ENTER_FACES); сравнивает всё остальное (rng.world, HP, стол, банк, инвентарь, маршрут, заряды, upgrades, мировые события). Сравнение «идентичные RunState» без исключений некорректно и падает by design. Компаратор — часть контракта RNG/replay-модуля.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0006): два запуска одного сида и Action-последовательности в физическом и виртуальном режимах дают равные итоги по equalModuloMode; мутация потока одного события ломает равенство → тест падает.

**Control Manifest Rules (this layer)**:
- Required: компаратор `equalModuloMode(a,b)` исключает rng.playerRolls и mode-записи журнала; сравнивает rng.world/HP/стол/банк/мировые события; golden-run и тест равенства режимов используют именно его.
- Forbidden: сравнение «идентичные RunState/журнал» без исключений (падает by design); потребление не того потока событием; зависимость мирового потока от режима костей.
- Guardrail: сравнение по хеш-цепочке журнала + ветвям RunState (без полной сериализации на каждом шаге).

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md`, `design/gdd/dice-scoring.md` + ADR-0006, scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: Компаратор `equalModuloMode(a,b)` исключает rng.playerRolls и mode-специфичные записи журнала (источник граней ROLL vs ENTER_FACES); сравнивает всё остальное: rng.world, HP, стол, банк, инвентарь, маршрут, заряды, upgrades, мировые события.
- [x] AC-2: Один сид + одинаковые фактические грани/действия в физическом и виртуальном режимах → equalModuloMode(a,b)=true; при этом «идентичные RunState» без исключений НЕ выполняются (тест фиксирует необходимость компаратора — прямое сравнение падает by design).
- [x] AC-3: (a) Одинаковый набор граней, введённый вручную (ENTER_FACES) и полученный виртуально (ROLL), даёт идентичный сериализуемый результат стола/граней/полей каркаса в обоих режимах — проверяемо сейчас; (b) равенство банка/оценочных полей — DEFERRED Core dice-scoring + foundation-replay golden-run (требует score_roll/оценки §3.2); TR-dice-scoring-009 закрывается end-to-end в golden-run.
- [x] AC-4: Мутационная проверка: потребление не того потока одним событием ломает равенство режимов → тест падает. В инфраструктурном scope выполняется на **контролируемом world-draw в fixture-действии (инъекция)**; реальные world-события (generateRun/атака/раскол) — DEFERRED foundation-replay/Core.

---

## Implementation Notes

*Derived from ADR-0006 Decision (компаратор равенства режимов):*

- `equalModuloMode(a: RunState, b: RunState): boolean` — часть контракта RNG/replay-модуля; исключает `rng.playerRolls` (полностью, включая seed потока) и mode-записи журнала, фиксирующие источник граней (тип действия ROLL vs ENTER_FACES и явные грани); сравнивает всё остальное, включая rng.world.
- Mode-записи журнала идентифицируются типом события-источника граней; не-mode записи сравниваются полностью (хеш-цепочка + длина, Story 004).
- Тест равенства: две последовательности из одного сида — виртуальная (ROLL, фактические грани F зафиксированы) и физическая (ENTER_FACES тех же граней F + те же прочие действия); equalModuloMode=true, прямое deep-equal RunState/журнала падает by design.
- Мутационная инъекция: fixture-действие с контролируемым world-draw (тестовая инъекция, не продуктовое игровое событие); мутация «событие потребляет playerRolls вместо world» рассинхронизирует мировой поток между режимами → equalModuloMode=false. Реальный world-потребитель проверяется в golden-run (foundation-replay).
- Инвариант «мировой поток не зависит от режима» проверяется независимо (Story 008 AC-2) и без полного world-события.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 008: инварианты потребления потоков в reducer (здесь — компаратор и равенство итогов).
- Равенство банка/оценочных полей после оценки — Core-эпик dice-scoring + golden-run foundation-replay.
- serializeRun/replay, экспорт/импорт партий — эпик foundation-replay.
- Реальные world-события (generateRun, атака врага, Шипы, раскол) — foundation-replay/Core/Feature.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: equalModuloMode исключает rng.playerRolls и mode-записи журнала; сравнивает всё остальное
  - Given: пары фикстур RunState: (a) различаются только rng.playerRolls; (b) только mode-записями журнала (ROLL vs ENTER_FACES источник граней); (c) различаются rng.world; (d) HP; (e) стол/банк/инвентарь/маршрут/заряды/upgrades/мировые события
  - When: equalModuloMode(a,b) для каждой пары
  - Then: (a),(b) → true (исключённые поля легитимно различаются); (c),(d),(e) → false (сравнивается всё остальное: rng.world, HP, стол, банк, инвентарь, маршрут, заряды, upgrades, мировые события)
  - Edge cases: различие только в seed потока playerRolls → true; различие в world.state → false; различие в не-mode записи журнала → false; мутация «компаратор сравнивает playerRolls» → (a) падает; мутация «игнорирует rng.world» → (c) падает

- **AC-2**: один сид + одинаковые грани/действия в физике и виртуале → equalModuloMode=true; прямое сравнение падает by design
  - Given: начальный фикстура seed=42; виртуальная последовательность с ROLL (фактические грани F зафиксированы); физическая последовательность с ENTER_FACES тех же граней F и теми же прочими действиями
  - When: прогнать обе последовательности из одного сида; equalModuloMode(a,b); прямое deep-equal RunState/журнала
  - Then: equalModuloMode(a,b)=true (итоги равны modulo playerRolls/mode-записей); прямое сравнение «идентичные RunState/журнал» без исключений падает by design (различаются playerRolls и mode-записи) — тест фиксирует необходимость компаратора
  - Edge cases: несколько бросков; мировые события идентичны (world независим); мутация «прямое сравнение вместо компаратора» → тест падает; пустая последовательность; различие фактических граней → false

- **AC-3**: одинаковые грани вручную (ENTER_FACES) и виртуально (ROLL) → идентичный сериализуемый результат
  - Given: один сид; одинаковый набор граней F, введённый ENTER_FACES и полученный ROLL; фикстуры до оценки
  - When: сравнить сериализуемый игровой результат обоих режимов (стол/грани/поля каркаса); для банка/оценочных полей — сверка после оценки
  - Then: (a) стол/грани/поля каркаса идентичны в обоих режимах (проверяемо сейчас, инфраструктура); (b) равенство банка/оценочных полей — DEFERRED Core dice-scoring + foundation-replay golden-run (требует score_roll/оценки §3.2, вне инфраструктурного scope); TR-dice-scoring-009 закрывается end-to-end в golden-run
  - Edge cases: усечённая рука; Каменный; мутация «разные грани в режимах» → (a) падает; полное равенство банка сверяется в golden-run (DEFERRED), не подгоняется здесь; сериализация детерминирована

- **AC-4**: мутация: потребление не того потока одним событием ломает равенство режимов → тест падает
  - Given: mode-equality сценарий (AC-2); контролируемый world-draw в fixture-действии (инъекция; реальные world-события generateRun/атака/раскол — DEFERRED foundation-replay/Core)
  - When: (a) прогнать корректно (world-событие потребляет rng.world); (b) мутация: событие потребляет rng.playerRolls вместо world (или ROLL потребляет world); повторить mode-equality
  - Then: (a) equalModuloMode=true; (b) мутация рассинхронизирует мировой поток между режимами → equalModuloMode=false → тест падает (чувствительность доказана); мутация откатывается
  - Edge cases: мутация одного события; несколько world-draws; реальный world-потребитель проверяется в golden-run (DEFERRED); без world-события в scope мутация выполняется на контролируемой инъекции; инвариант «world не зависит от режима» (008 AC-2) проверяем независимо

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/mode_equality.test.ts` — must exist and pass

**Status**: [x] Exists and passes — `tests/integration/engine/mode_equality.test.ts` (35 тестов, все зелёные)

**Verification (2026-11-23)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app && tsc --noEmit -p tests/tsconfig.json).
- `npm run test:engine` — 17 файлов, 299 тестов passed (reducer_contract 25 / policy_scaffold 19 / init_run 23 / reducer_rng_gate 31 / registry_pipeline не сломаны; engine_isolation и registry_hardcode_guard: mode-equality.ts без запрещённых паттернов и игровых литералов — отдельные проверки в mode_equality.test.ts).
- `npm run test:game` — 18 файлов, 302 теста passed.
- `mode_equality.test.ts` — 35/35 passed (AC-1..AC-4 + изоляция/хардкод).

**Implementation**:
- `src/engine/src/core/mode-equality.ts` — `equalModuloMode(a: RunState, b: RunState): boolean` (ADR-0006): исключает rng.playerRolls полностью (включая seed) и mode-записи журнала (тип события ROLL/ENTER_FACES — источник граней); сравнивает всё остальное. Журнал: O(1)-гейт journalsEqual (корень хеш-цепочки + длина), при расхождении firstDivergence локализует идентичный префикс, далее поэлементное сравнение только не-mode записей (звено цепочки пока синхронно, иначе каноническая сериализация); количество не-mode записей должно совпадать. Ветви RunState — структурное сравнение JSON-значений по ключам с ранним выходом (без полной сериализации — guardrail control-manifest). Чистая функция, входы не мутируются (проверено deep-freeze).
- Мутационные проверки чувствительности (os.tmpdir-копии, откат rmSync): компаратор сравнивает playerRolls → (a) падает; компаратор игнорирует rng.world → (c) падает; fixture-действие потребляет playerRolls вместо world → равенство режимов падает; мутант reducer «ROLL потребляет world» → равенство падает, после отката зелёный.
- AC-4: контролируемый world-draw — fixture-инъекция nextInt(rng.world, bound=dice_count) (тот же потребитель, что generateRun); generateRun сверяется как эталонный мировой потребитель (детерминизм, playerRolls не затронут). Реальные world-события — DEFERRED foundation-replay/Core.

**Отклонения от QA-кейсов**: edge «различие фактических граней» (AC-2) выполняется на одном броске с пустым столом: при серии бросков неверные грани первого ENTER_FACES меняют набор незачётных костей и второй ввод отклоняется gate покрытия (story-008) — различие граней изолировано от gate. Остальные кейсы реализованы как записаны.

---

## Dependencies

- Depends on: Story 008 must be DONE
- Unlocks: эпик foundation-replay (golden-run/replay equality)
