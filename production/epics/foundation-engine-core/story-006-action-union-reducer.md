# Story 006: Замкнутый union Action (19 типов) и контракт reduce/Transition

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (Detailed Rules/AC: три действия точки выбора, PASS удалён R1, русская причина отказа, детерминизм)
**Requirement**: `TR-turn-machine-001`, `TR-turn-machine-015`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20)
**ADR Decision Summary**: Единственный переход — чистый `reduce(state, action): Transition`; `Transition = { state, rejected: string|null }` — единственная форма (журнал в RunState, отдельного events нет); публичный вход — замкнутый discriminated union Action (19 типов по architecture.md Phase 4, без PASS); reject возвращает прежнее состояние (referentially equal) и русскую причину, не меняя state/RNG/журнал; одинаковые (state, action) → одинаковый результат; режим костей — app-local, не поле RunState.

**Engine**: Web DOM — TypeScript 7.0.2 (чистые функции и discriminated unions) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): два запуска одного сида и Action-последовательности дают идентичные состояния; EVALUATE_ROLL вне фазы «принят, не оценён» отклоняется.

**Control Manifest Rules (this layer)**:
- Required: единственный переход — чистый `reduce(state, action): Transition`; замкнутый union Action, exhaustive switch; нелегальное действие → прежнее состояние + русская причина; одинаковые (state, action) → одинаковый результат; RNG продвигается только принятыми действиями.
- Forbidden: `PASS`/ПАС в коде, UI, тестах, отчётах (R1); прямая мутация состояния; event-шина/прямые вызовы Core/Feature модулей с мутацией; второй канал мутации вне Action.
- Guardrail: один переход reduce ≤ 5 мс на целевой машине.

---

## Acceptance Criteria

*From GDD `design/gdd/turn-machine.md` + ADR-0002/architecture.md Phase 4, scoped to this story:*

- [x] AC-1: Union Action содержит ровно 19 типов по architecture.md Phase 4 (INIT_RUN, ROLL, ENTER_FACES, EVALUATE_ROLL, ENTER_ENEMY_FACES, RECORD, REROLL, LOCK, GM_OVERRIDE, ENCHANT, FISHING_ROD, CHEAT_FACE, GUM_FACE, USE_CONSUMABLE, CLOCK_REROLL, BLOOD_MAGIC_TARGET, NODE_ACTION, SET_AUTO_ROLLS, NEW_RUN); PASS отсутствует в коде и тестах (R1); exhaustive switch — добавление типа без обработчика даёт ошибку компиляции.
- [x] AC-2: `Transition = { state, rejected: string|null }` — единственная форма; reject возвращает прежнее состояние referentially equal, RNG и журнал не меняются, rejected — непустая русская причина; при успехе rejected=null.
- [x] AC-3: Одинаковые (state, action) → одинаковый результат: два прогона одной последовательности действий из одного начального состояния дают идентичные состояние и журнал (без часов/UI/незаданной случайности).
- [x] AC-4: Инвариант фазовой легальности: действие легально только в своей фазе, вне фазы — reject с русской причиной (каркас диспетчеризации; пример: EVALUATE_ROLL вне фазы «принят, не оценён» отклоняется). Поведенческое наполнение обработчиков — Core-эпики.
- [x] AC-5: Режим костей — app-local: поля режима в RunState нет; источник граней фиксируется типом действия (ROLL vs ENTER_FACES) в журнале Action; SET_AUTO_ROLLS — отдельное действие, не режим костей.

---

## Implementation Notes

*Derived from ADR-0002 Decision (ревизии 2026-11-16/2026-11-20) + architecture.md Phase 4:*

- Union Action — дословно по architecture.md Phase 4 (19 типов, код в ADR-ссылке); новое взаимодействие добавляется в union явно; обработчик исчерпывающе разбирает варианты (exhaustive switch с never-проверкой в default).
- `Transition = { state: RunState; rejected: string | null }` — единственная форма результата; прежние варианты ReduceResult с отдельным events согласованы в неё; журнал — часть RunState.
- Reject: возвращается тот же объект state (referentially equal), rng/journal не трогаются; причина — непустая русская строка, доступная приложению для показа. Фазовая проверка — до обработчика.
- На этапе этого story обработчики реализуют каркас диспетчеризации и фазовые gate; поведенческое наполнение (обязательства §3.3, исходы REROLL §3.4, оценка §3.2, конец хода §3.7) — Core-эпики turn-machine/dice-scoring. INIT_RUN handler + generateRun — foundation-replay.
- Детерминизм проверяется двумя прогонами одной последовательности (на этапе 006 — reject-пути и каркасные переходы; полный прогон с принятыми бросками — после Story 008).
- Режим костей не входит в RunState и не логируется как игровое действие; источник граней — тип действия в журнале Action.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 007: rollPolicy/legalActions/suggestions.
- Story 008: gate покрытия ENTER_FACES, потребление RNG-потоков, фазовый переход «принят, не оценён».
- Story 009: equalModuloMode.
- Поведение RECORD/REROLL/LOCK, оценка, обязательства, конец хода — Core-эпики.
- INIT_RUN handler, serializeRun/replay — эпик foundation-replay.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: union Action ровно 19 типов по Phase 4; PASS отсутствует; exhaustive switch
  - Given: эталонный список 19 типов (INIT_RUN, ROLL, ENTER_FACES, EVALUATE_ROLL, ENTER_ENEMY_FACES, RECORD, REROLL, LOCK, GM_OVERRIDE, ENCHANT, FISHING_ROD, CHEAT_FACE, GUM_FACE, USE_CONSUMABLE, CLOCK_REROLL, BLOOD_MAGIC_TARGET, NODE_ACTION, SET_AUTO_ROLLS, NEW_RUN)
  - When: получить runtime-список типов union; просканировать код и тесты на PASS/ПАС; добавить тип без обработчика в compile-фикстуру (exhaustive switch)
  - Then: множество типов === эталону (ровно 19, без лишних/пропущенных); PASS/ПАС отсутствует в коде И тестах (R1); добавление 20-го типа без обработчика → ошибка компиляции (ts-expect-error фикстура)
  - Edge cases: порядок типов не важен (сравнение множеств); UPPER_SNAKE_CASE; мутация «удалить тип» → count≠19 падает; мутация «добавить PASS» → скан падает; compile-фикстура откатывается

- **AC-2**: Transition={state,rejected:string|null} единственная форма; reject referentially equal + русская причина
  - Given: фикстура RunState; нелегальное действие (напр. EVALUATE_ROLL вне фазы «принят, не оценён»)
  - When: reduce(state, illegalAction); проверить форму результата и referential identity
  - Then: результат имеет ровно {state, rejected} (нет отдельного events/ReduceResult); rejected — непустая русская строка (/[а-яё]/i, напр. «Действие недоступно в текущей фазе»); state === прежнему (referentially equal); rng и journal не изменены (тот же объект)
  - Edge cases: несколько разных нелегальных действий → каждый reject referentially equal; rejected=null при успехе; пустая/латинская причина → тест падает; мутация «новый объект при reject» → identity-тест падает

- **AC-3**: одинаковые (state,action) → одинаковый результат; два прогона последовательности идентичны
  - Given: фикстура начального RunState (seed=42); последовательность действий (reject-пути на этапе 006; принятые ROLL/ENTER_FACES — после 008)
  - When: дважды прогнать одну последовательность из одного начального состояния
  - Then: финальные state и journal deep-equal идентичны; нет часов/UI/незаданной случайности; каждый промежуточный (state,action) детерминирован
  - Edge cases: последовательность с reject-ами (детерминизм причин); пустая последовательность; мутация «Date.now в журнале» → детерминизм падает; полный прогон с принятыми бросками сверяется после 008; два независимых запуска одного сида → один результат (golden-run принцип)

- **AC-4**: инвариант фазовой легальности: действие легально только в своей фазе; вне фазы reject (каркас)
  - Given: фикстуры RunState в разных фазах (в т.ч. «принят, не оценён» и НЕ она); действие EVALUATE_ROLL
  - When: reduce(state, EVALUATE_ROLL) в фазе «принят, не оценён» и вне её
  - Then: в своей фазе — действие принято (rejected=null, фазовый переход); вне фазы — reject с русской причиной, state referentially equal; диспетчеризация проверяет фазу до обработчика (поведенческое наполнение — Core)
  - Edge cases: EVALUATE_ROLL в каждой нелегальной фазе → reject; ROLL/ENTER_FACES вне фазы броска → reject; граничная фаза «Алтарь» (после INIT_RUN — DEFERRED replay); мутация «пропуск проверки фазы» → тест падает

- **AC-5**: режим костей app-local: поля режима в RunState нет; источник граней фиксируется типом действия
  - Given: схема RunState; действия ROLL (виртуал) и ENTER_FACES (физика) с одинаковыми гранями
  - When: проверить схему на поле режима; выполнить ROLL и ENTER_FACES; прочитать журнал Action
  - Then: в RunState нет поля режима костей (mode/diceMode); источник граней фиксируется типом действия (ROLL vs ENTER_FACES) в журнале; выбор RNG-потока по типу события, не по режиму UI
  - Edge cases: переключение режима не логируется как игровое действие; SET_AUTO_ROLLS — отдельное действие (не режим костей); мутация «поле mode в RunState» → схемный тест падает; журнал различает ROLL/ENTER_FACES

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/reducer_contract.test.ts` — must exist and pass

**Status**: [x] Exists and passes — `tests/unit/engine/reducer_contract.test.ts` (25 тестов, все зелёные)

**Verification (2026-11-23)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app && tsc --noEmit -p tests/tsconfig.json).
- `npm run test:engine` — 12 файлов, 174 теста passed.
- `npm run test:game` — 13 файлов, 177 тестов passed (включая integration/engine/registry_pipeline — песочница копирует репозиторий и гоняет test:engine).
- `reducer_contract.test.ts` — 25/25 passed (AC-1..AC-5, включая мутационные проверки чувствительности и compile-фикстуру exhaustive switch).

## Completion Notes

Реализован каркас диспетчеризации `reduce(state, action): Transition` (ADR-0002, ревизии 2026-11-16/2026-11-20): замкнутый union Action ровно 19 типов, exhaustive switch с never-проверкой в default, фазовый gate ДО обработчика (`LEGAL_PHASES`), каркасные фазовые переходы (`NEXT_PHASE`) и русские строки журнала (`ACTION_JOURNAL_TEXT`) — все три таблицы полны по 19 типам.

Исправлены 3 падения предыдущей сессии:
1. **AC-1 PASS self-scan**: запрещённые токены R1 собираются из частей (`['PA','SS'].join('')`, `['П','А','С'].join('')`), поэтому исходник теста не содержит запрещённый токен как quoted-литерал/слово — самопроверка больше не срабатывает на собственной строке. Скан продуктовых action.ts/reducer.ts и runtime-проверка `ACTION_TYPES` сохранены.
2. **AC-1 compile-фикстура ENOENT**: перед `writeFileSync` в подкаталоги `core/`/`data/` добавлен `mkdirSync(dirname(target), { recursive: true })`. Фикстура компилирует reducer с 20-м типом без обработчика → ошибка компиляции (never), откат восстанавливает чистую компиляцию; временный каталог удаляется.
3. **AC-4 accept new state**: принятое действие (rejected=null) возвращает НОВЫЙ иммутабельный снимок state. Спец-кейс `SET_AUTO_ROLLS` теперь возвращает `{ ...state }` (новый объект, та же фаза, RNG/журнал те же по ссылке, журнал не пополняется — канон ADR-0002 «не логируется как игровое действие»); остальные 18 типов создают новый снимок через switch (фазовый переход + appendEvent). Reject по-прежнему возвращает тот же объект referentially equal. AC-5 тест приведён к единому контракту accept (новый снимок, журнал нетронут).

Отклонения от scope: нет. Поведенческое наполнение обработчиков (обязательства/оценка/конец хода/INIT_RUN generateRun), потребление RNG и gate ENTER_FACES — Core/replay и story-007/008, вне scope 006. Канон design/RULES.md не редактировался.

---

## Dependencies

- Depends on: Story 005 must be DONE
- Unlocks: Story 007, Story 008
