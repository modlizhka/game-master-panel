# Story 007: Каркас policy — rollPolicy(state)/legalActions/suggestions

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/turn-machine.md` (Detailed Rules: политика состава броска, три действия точки выбора; AC доступности действий), `design/ux/master-panel.md` (пул легальных костей и предложения из движка)
**Requirement**: `TR-turn-machine-001`, `TR-turn-machine-002` (инфраструктурный контракт policy)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизия 2026-11-16: rollPolicy принимает весь RunState)
**ADR Decision Summary**: `rollPolicy(state)` принимает **весь RunState** (фаза, артефакты, локация, активный персонаж), а не только стол; `legalActions(state)` и `suggestions(state)` вычисляются движком. Функции чистые: не мутируют state и не продвигают RNG. Поведенческое наполнение фазовой логики (обязательства §3.3, предложения Удочки E23/Часов E8) — Core-эпик turn-machine; здесь контракт и инварианты.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): rollPolicy(state) — расширенный контекст (вопрос 25 закрыт ревизией 2026-11-16).

**Control Manifest Rules (this layer)**:
- Required: `rollPolicy(state)` принимает весь RunState (фаза, артефакты, локация, активный персонаж); `legalActions`/`suggestions` вычисляются движком; RNG продвигается только принятыми действиями (policy — не действие).
- Forbidden: `PASS`/ПАС в возвращаемых наборах (R1); вторая реализация классификации набора в reducer; мутация state/продвижение RNG в policy.
- Guardrail: policy — чистые функции в рамках бюджета reduce ≤ 5 мс.

---

## Acceptance Criteria

*From ADR-0002 (ревизия 2026-11-16) + architecture.md Phase 4, scoped to this story:*

- [x] AC-1: `rollPolicy(state: RunState): RollPolicy` принимает весь RunState (фаза, артефакты, локация, активный персонаж), а не только стол; функция чистая, не мутирует state и не продвигает RNG.
- [x] AC-2: `legalActions(state): ActionType[]` и `suggestions(state): Suggestion[]` вычисляются движком; возвращаемые типы — подмножество union Action; PASS не возвращается никогда.
- [x] AC-3: Каркас фазово-зависим: состав броска/легальность читают phase/table/battle(артефакты, локация)/active; поведенческое наполнение (обязательства §3.3, предложения Удочки E23/Часов E8) — DEFERRED Core-эпик turn-machine; здесь контракт и инварианты чистоты.
- [x] AC-4: Покрытие ввода ENTER_FACES (Story 008) выводится из rollPolicy — единый источник допустимого состава; второй реализации классификации в reducer нет.

---

## Implementation Notes

*Derived from ADR-0002 (ревизия 2026-11-16) + architecture.md Phase 4:*

- Сигнатуры из architecture.md: `rollPolicy(state: RunState): RollPolicy` (состав броска по фазе/столу/артефактам/локации); `legalActions(state: RunState): ActionType[]`; `suggestions(state: RunState): Suggestion[]` (предложение Удочки E23, Часы E8 — наполнение Core).
- Каркас читает весь RunState: изменение phase/table/battle/active меняет выход на каркасном уровне (напр. EVALUATE_ROLL легален только в фазе «принят, не оценён»); функции чистые, повторный вызов с тем же state → тот же результат.
- Требуемый набор покрытия ENTER_FACES — выход rollPolicy; reducer (Story 008) использует его как единственный источник, не дублирует классификацию.
- Полная таблица обязательств §3.3 (0 незачётных/Дубль → вся рука без Каменного; 3–4 незачётных → только незачётные), исходы REROLL, предложения — Core-эпик turn-machine; в этом story — контракт, фазовая зависимость и чистота.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 006: union Action и диспетчеризация reduce.
- Story 008: gate атомарности ENTER_FACES поверх rollPolicy.
- Полная классификация обязательств §3.3, исходы REROLL §3.4, предложения Удочки/Часов — Core-эпик turn-machine.
- UI-отображение легальности/причин — Presentation-эпик.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: rollPolicy(state:RunState) принимает весь RunState; чистая, не мутирует state, не продвигает RNG
  - Given: фикстуры RunState, варьирующие phase/table/battle(артефакты,локация)/active; seed=42
  - When: вызвать rollPolicy(state) для каждой фикстуры; проверить state и rng до/после
  - Then: сигнатура принимает весь RunState (не только стол); state deep-equal до/после (не мутирован); rng.world/playerRolls не продвинуты (state потоков идентичны); результат — RollPolicy
  - Edge cases: пустой стол; battle=null; разные active; артефакты (Нумератор/Часы/Карандаш) в фикстуре; мутация «продвижение RNG в policy» → тест падает; повторный вызов с тем же state → тот же RollPolicy

- **AC-2**: legalActions/suggestions вычисляются движком; подмножество union Action; PASS никогда
  - Given: фикстуры RunState в разных фазах
  - When: legalActions(state); suggestions(state); сверить возвращаемые типы с union Action
  - Then: legalActions возвращает ActionType[] ⊆ union (19 типов); suggestions — Suggestion[]; PASS/ПАС не возвращается никогда ни в одном состоянии; функции вычисляются engine (не UI)
  - Edge cases: фаза без легальных действий → пустой массив (не PASS); все 19 типов допустимы как значения; мутация «вернуть PASS» → тест падает; suggestions пусты когда нечего предлагать (наполнение Удочки E23/Часов E8 — DEFERRED Core)

- **AC-3**: каркас фазово-зависим: читает phase/table/battle/active; чистота (наполнение — Core)
  - Given: пары фикстур RunState, отличающиеся одним полем: phase; table; battle(артефакты/локация); active
  - When: rollPolicy/legalActions для каждой пары; сравнить выходы
  - Then: выход зависит от phase/table/battle/active (изменение поля меняет состав/легальность на каркасном уровне, напр. EVALUATE_ROLL легален только в фазе «принят, не оценён»); функции чистые; поведенческое наполнение обязательств §3.3/предложений E23/E8 — DEFERRED Core turn-machine
  - Edge cases: изменение каждого поля по отдельности; Пустыня (локация) в battle; мутация «игнорировать phase» → тест падает; инварианты чистоты проверяемы сейчас, полное поведение — Core

- **AC-4**: покрытие ENTER_FACES выводится из rollPolicy; единый источник, второй реализации в reducer нет
  - Given: фикстура RunState; rollPolicy возвращает требуемый набор; reducer gate (008) использует rollPolicy
  - When: проверить, что reducer импортирует/вызывает rollPolicy для покрытия ENTER_FACES; сканировать reducer на вторую реализацию классификации набора
  - Then: требуемый набор покрытия ENTER_FACES = выход rollPolicy (единый источник); в reducer нет второй реализации классификации; ввод, совпадающий с rollPolicy, принят, расходящийся — отклонён (через 008 gate)
  - Edge cases: мутация «вторая реализация в reducer, расходящаяся с rollPolicy» → тест консистентности падает; пустой набор; набор с Каменным (исключён); полная классификация §3.3 — DEFERRED Core (см. 008 AC-1)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/policy_scaffold.test.ts` — must exist and pass

**Status**: [x] Exists and passes — `tests/unit/engine/policy_scaffold.test.ts` (19 тестов, все зелёные)

**Verification (2026-11-23, после согласования с INIT_RUN handler story-002 foundation-replay)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app && tsc --noEmit -p tests/tsconfig.json).
- `npm run test:engine` — 15 файлов, 233 теста passed (включая engine_isolation и registry_hardcode_guard: policy.ts без запрещённых паттернов и игровых литералов; init_run-тесты story-002 replay зелёные).
- `npm run test:game` — 16 файлов, 236 тестов passed (включая integration/engine/registry_pipeline — песочница копирует репозиторий и гоняет test:engine).
- `policy_scaffold.test.ts` — 19/19 passed (AC-1..AC-4, включая мутационные проверки чувствительности: продвижение RNG в policy, игнорирование phase, возврат запрещённого действия, вторая реализация классификации в reducer).

## Completion Notes

Реализован каркас policy `src/engine/src/core/policy.ts` (ADR-0002, ревизия 2026-11-16; architecture.md Phase 4):
- `rollPolicy(state: RunState): RollPolicy` принимает ВЕСЬ RunState: состав (requiredDice) читает phase/table по каркасному правилу §3.1 (бросок только в фазе 'roll'; пустой стол → рука registry.constants.dice_count со слот-идентификаторами `hand-N`; непустой → незачётные кости через isScoringFace; Каменный/затопленные исключены), контекст phase/active/location(battle)/artifacts(inventory активного, категория реестра) входит в выход — изменение любого поля меняет RollPolicy на каркасном уровне. Чистая: state не мутируется, RNG не продвигается, повторный вызов идентичен.
- `legalActions(state): ActionType[]` — подмножество ACTION_TYPES (порядок Phase 4) по фазовой карте POLICY_LEGAL_PHASES (LEGAL_PHASES reducer не экспортирован и не редактировался) плюс state-gate INIT_RUN: легален только из blank-state (setup + пустая партия), синхронно validateInitRun обработчика INIT_RUN (story-002 foundation-replay, ADR-0010 «обязательный первый INIT_RUN»). Синхронность проверена тестом по матрице фаза × 19 типов × blank/сконфигурированный забег против поведения reduce. Запрещённое действие пропуска (R1) не возвращается никогда.
- `suggestions(state): Suggestion[]` — каркас пуст (наполнение Удочки E23/Часов E8 — DEFERRED Core turn-machine); типы RollPolicy/Suggestion экспортированы.
- requiredDice — единый источник покрытия ENTER_FACES для gate story-008; тест сверяет состав с независимым оракулом из registry.tables.single_face_scores и сканирует reducer на отсутствие второй реализации классификации.

Отклонения от scope: нет. Полная классификация обязательств §3.3, исходы REROLL §3.4, предложения Удочки/Часов, gate ENTER_FACES — Core turn-machine и story-008, вне scope 007. Канон design/RULES.md не редактировался; готовые модули (rng/action/reducer/state/registry) этой story не изменялись. Согласование 2026-11-23: после появления обработчика INIT_RUN в reducer (story-002 foundation-replay, повторяющийся запуск отклоняется при непустой партии) legalActions дополнен state-gate INIT_RUN и матрица синхронности расширена на blank-state — поведение reducer не менялось.

---

## Dependencies

- Depends on: Story 006 must be DONE
- Unlocks: Story 008
