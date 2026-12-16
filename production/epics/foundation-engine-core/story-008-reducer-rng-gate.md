# Story 008: Атомарный gate ввода и инварианты RNG-потоков в reducer

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/dice-scoring.md` (AC: физический ввод покрывает ровно набор обязательства; неполный/избыточный ввод отклоняется), `design/ux/master-panel.md` («Виртуальные кости», «Фаза бросок принят, но не оценён»)
**Requirement**: `TR-dice-scoring-001`, `TR-ux-019`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизия 2026-11-20) + ADR-0006: RNG-потоки (ревизия 2026-11-20)
**ADR Decision Summary**: Один физический бросок — одно атомарное действие ENTER_FACES, покрывающее все кости текущего обязательства; частичный ввод не принимается. ROLL потребляет только rng.playerRolls; ENTER_FACES не потребляет ни один поток; мировой поток не зависит от режима костей. RNG продвигается только принятыми действиями; reject не меняет state/RNG/журнал. Принятие броска (ROLL/ENTER_FACES) переводит в фазу «принят, не оценён»; оценку запускает явный EVALUATE_ROLL.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): EVALUATE_ROLL вне фазы отклоняется; (ADR-0006): ENTER_FACES не двигает потоки, мировой поток независим.

**Control Manifest Rules (this layer)**:
- Required: нелегальное действие → прежнее состояние + русская причина, state/RNG/журнал не меняются; RNG продвигается только принятыми действиями, которым нужна случайность; физический ENTER_FACES не потребляет потоки; rollPolicy(state) — источник состава броска.
- Forbidden: частичный/избыточный ввод как самостоятельный бросок; продвижение RNG reject-ом; второй канал мутации; авто-оценка при принятии броска (оценку запускает явный EVALUATE_ROLL).
- Guardrail: reduce ≤ 5 мс; PRNG O(1) на draw.

---

## Acceptance Criteria

*From GDD `design/gdd/dice-scoring.md` + ADR-0002/0006, scoped to this story (уточнение QL-STORY-READY):*

- [x] AC-1: ENTER_FACES атомарно покрывает ровно набор, заданный **выходом rollPolicy** (gate тестируется на фикстурном rollPolicy: пустой стол → вся рука dice_count=5; 3–4 незачётных → только незачётные; 0 незачётных/Дубль → вся рука; Каменный исключён). Неполный или избыточный ввод отклоняется с русской причиной и не изменяет стол, банк, журнал и состояние генератора; частичный ввод не создаёт частичный банк/преждевременное сгорание. Полная таблица классификации обязательств §3.3 — DEFERRED Core turn-machine (наполнение rollPolicy).
- [x] AC-2: ROLL потребляет только rng.playerRolls; ENTER_FACES не потребляет ни один поток; мировой поток не зависит от бросков игрока.
- [x] AC-3: Отклонённое действие не продвигает RNG и не добавляет запись журнала (RNG только принятыми действиями, которым нужна случайность).
- [x] AC-4: Принятие броска (ROLL/ENTER_FACES) переводит состояние в фазу «принят, не оценён»; оценку запускает явный EVALUATE_ROLL (фазовый переход и gate; тело оценки §3.2 — DEFERRED Core dice-scoring).

---

## Implementation Notes

*Derived from ADR-0002 (ревизия 2026-11-20) + ADR-0006 Decision:*

- Gate покрытия: reducer вызывает rollPolicy(state) (Story 007) и сверяет ключи `faces` ENTER_FACES с требуемым набором — точное совпадение (ни неполный, ни избыточный, ни Каменный в наборе). Расхождение → reject с русской причиной (напр. «Ввод не покрывает обязательный набор костей»), state referentially equal. Классификацию обязательства reducer не реализует — единый источник rollPolicy.
- Потребление потоков: ROLL → nextInt(playerRolls, 6) на каждую кость состава (грани=value+1); ENTER_FACES → грани явные, потоки не двигаются. Выбор потока — по типу события, не по режиму UI. Обновлённый stream записывается в RunState.rng.
- Reject-путь: до любого потребления RNG и до appendEvent; журнал не растёт (length/hash неизменны).
- Фазовый переход: ROLL/ENTER_FACES (принятые) → phase «принят, не оценён»; EVALUATE_ROLL легален только в этой фазе (закрывает окно, запускает оценку — тело §3.2 наполняет Core dice-scoring); вне фазы — reject.
- Интеграционные фикстуры RunState строятся напрямую (без INIT_RUN handler — он в foundation-replay); контролируемое окружение — node-env Vitest, без DOM/таймеров/Math.random.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 007: реализация rollPolicy-каркаса (здесь — потребление его выхода).
- Полная классификация обязательств §3.3, исходы REROLL, сгорание — Core-эпик turn-machine.
- Тело оценки §3.2 / score_roll / начисление банка — Core-эпик dice-scoring.
- Story 009: компаратор равенства режимов.
- ENTER_ENEMY_FACES (ручной ввод врага, auto-rolls off) — поведение Core/Feature; здесь только инварианты потоков игрока.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: ENTER_FACES атомарно покрывает набор rollPolicy; неполный/избыточный ввод → reject без изменений
  - Given: фикстуры RunState с заданным требуемым набором (источник — фикстурный rollPolicy, полная классификация §3.3 — DEFERRED Core): пустой стол → вся рука (dice_count=5); 3–4 незачётных → только незачётные; 0 незачётных/Дубль → вся рука; Каменный исключён (канон 1,1,1,2,2 с Каменным на 2)
  - When: ENTER_FACES с полным набором; с неполным (минус 1 кость); с избыточным (+1 кость); с Каменным в наборе
  - Then: полный набор → принят (rejected=null), стол обновлён атомарно; неполный/избыточный/Каменный → reject с русской причиной (напр. «Ввод не покрывает обязательный набор костей»), стол/банк/журнал/rng не изменены (referentially equal); частичный ввод не создаёт частичный банк/преждевременное сгорание
  - Edge cases: пустой набор при непустом обязательстве; усечённая рука (<5) — фактический набор; Дубль при любом числе костей; Каменный не входит в покрытие (E2); мутация «принять частичный ввод» → тест падает

- **AC-2**: ROLL потребляет только rng.playerRolls; ENTER_FACES не потребляет потоки; world независим
  - Given: фикстура RunState seed=42 (world.state=0x78A1ECE2, playerRolls.state=0xB1A00E41); легальная фаза броска
  - When: reduce ROLL; отдельно reduce ENTER_FACES (полный набор); сравнить состояния потоков до/после
  - Then: ROLL → playerRolls.state продвинут, world.state побитово равен исходному (0x78A1ECE2); ENTER_FACES → оба потока не продвинуты (world и playerRolls идентичны исходным); мировой поток не зависит от бросков игрока
  - Edge cases: серия ROLL — world неизменен; ENTER_FACES после ROLL — не двигает потоки; мутация «ROLL трогает world» → тест падает; мутация «ENTER_FACES двигает playerRolls» → тест падает; seed потоков неизменен

- **AC-3**: отклонённое действие не продвигает RNG и не добавляет запись журнала
  - Given: фикстура RunState; нелегальное действие (вне фазы / неполный ENTER_FACES); journal.length=L, hash=H
  - When: reduce(state, illegalAction); проверить rng и journal
  - Then: rejected — русская причина; rng.world/playerRolls state идентичны исходным; journal.length=L и hash=H (запись не добавлена); state referentially equal; RNG продвигается только принятыми действиями, которым нужна случайность
  - Edge cases: несколько reject-ов подряд — RNG/journal не растут; reject действия, которому случайность не нужна (напр. LOCK вне фазы) — тоже не двигает RNG; мутация «логировать reject» → length-тест падает

- **AC-4**: принятие броска (ROLL/ENTER_FACES) → фаза «принят, не оценён»; оценку запускает явный EVALUATE_ROLL
  - Given: фикстура RunState в фазе броска; легальный ROLL/ENTER_FACES
  - When: reduce ROLL (или ENTER_FACES); затем reduce EVALUATE_ROLL; затем EVALUATE_ROLL повторно (вне фазы)
  - Then: после ROLL/ENTER_FACES phase=«принят, не оценён» (rejected=null); EVALUATE_ROLL в этой фазе запускает оценку (фазовый переход, окно закрыто); повторный EVALUATE_ROLL вне фазы → reject с русской причиной; тело оценки §3.2 — DEFERRED Core dice-scoring (здесь фазовый переход и gate)
  - Edge cases: EVALUATE_ROLL до принятия броска → reject; ENCHANT/GM_OVERRIDE/FISHING_ROD/CHEAT_FACE сосуществуют в окне (поведение — Core); мутация «авто-оценка при ROLL» → фазовый тест падает; панель не оценивает сама

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/reducer_rng_gate.test.ts` — must exist and pass

**Status**: [x] Exists and passes — `tests/integration/engine/reducer_rng_gate.test.ts` (31 тест, все зелёные)

**Verification (2026-11-23)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app && tsc --noEmit -p tests/tsconfig.json).
- `npm run test:engine` — 16 файлов, 264 теста passed (reducer_contract 25 / policy_scaffold 19 / init_run 23 / registry_pipeline не сломаны; engine_isolation и registry_hardcode_guard: reducer.ts без запрещённых паттернов и игровых литералов).
- `npm run test:game` — 17 файлов, 267 тестов passed.
- `reducer_rng_gate.test.ts` — 31/31 passed (AC-1..AC-4 + детерминизм/чистота; мутационные проверки чувствительности с откатом: принять частичный ввод, ROLL трогает world, ENTER_FACES двигает playerRolls, логировать reject, авто-оценка при ROLL).

## Completion Notes

Реализованы gate покрытия и инварианты RNG-потоков в `src/engine/src/core/reducer.ts` (ADR-0002/0006, ревизия 2026-11-20):
- **Gate ENTER_FACES** (`validateEnterFaces`): ключи `faces` сверяются с `rollPolicy(state).requiredDice` — ЕДИНЫМ источником состава (story-007). Точное совпадение наборов (ни неполный, ни избыточный, ни Каменный/затопленный в покрытии — их исключает сам rollPolicy); расхождение → reject «Ввод не покрывает обязательный набор костей», state referentially equal, RNG/журнал не меняются. Reject-путь ДО любого потребления RNG/appendEvent. Классификацию обязательства reducer не реализует (второй реализации набора нет).
- **Потребление потоков**: `applyVirtualRoll` (ROLL) потребляет ТОЛЬКО `rng.playerRolls` — `nextInt(bound)` на каждую кость requiredDice, грань = value + base; мировой поток не тронут (тот же объект). ENTER_FACES грани явные — оба потока не двигаются (rng тот же по ссылке). Домен граней д6 data-driven из реестра (`tables.combo_scores.set`: bound = число граней, base = минимальная грань) — игровые литералы 6/1 не хардкодятся (ADR-0008, hardcode guard зелёный).
- **Атомарное обновление стола** (`applyFacesToTable`): покрытые кости получают новую грань (id/владелец/тип сохраняются), слоты пустой руки hand-N материализуются обычными д6 владельца хода; иммутабельно, вход не мутируется; Каменный/затопленный остаются прежними.
- **Фазовый переход**: принятые ROLL/ENTER_FACES → phase 'accepted' («принят, не оценён»); EVALUATE_ROLL легален только в 'accepted' (закрывает окно → 'choice', каркасный переход; тело оценки §3.2 — DEFERRED Core dice-scoring). Авто-оценки при принятии броска нет.

Сопутствующие адаптации (минимальные, БЕЗ изменения ассертов): runtime-импорт `policy`/`rng-draws` в reducer потребовал расширения dep-list мутант-загрузчиков `reducer_contract.test.ts`/`init_run.test.ts` (+policy, транзитивные переписывания); фикстуры ENTER_FACES в этих тестах приведены к полному набору покрытия (gate story-008 отклоняет частичный ввод); скан `hasSecondClassification` в `policy_scaffold.test.ts` уточнён — потребление ключа `requiredDice` легитимно (gate), второй классификацией считаются только обращения к зачётности/граням (isScoringFace/single_face_scores/.face); sync-матрица ENTER_FACES строит полный набор из rollPolicy(state).

Отклонения от scope: нет. Тело оценки §3.2, обязательства §3.3, исходы REROLL, ENTER_ENEMY_FACES — DEFERRED Core, вне scope 008. Канон design/RULES.md не редактировался; готовые модули policy/rng/rng-draws/journal/state/action/run/replay/registry не изменялись (кроме reducer.ts). Числа data-driven из реестра.

---

## Dependencies

- Depends on: Story 003 (nextInt), Story 006 (reduce/union), Story 007 (rollPolicy) must be DONE
- Unlocks: Story 009
