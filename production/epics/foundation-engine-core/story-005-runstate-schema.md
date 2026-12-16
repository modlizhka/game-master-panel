# Story 005: Схема RunState, DieInstance и createInitialState(version)

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (§2 стол/банк, Formulas HP, AC расчётного здоровья), `design/gdd/custom-dice.md` (Detailed Rules §2 — экземпляр кубика)
**Requirement**: `TR-turn-machine-002`, `TR-turn-machine-012`, `TR-custom-dice-001`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (схема RunState — architecture.md Phase 4); data-driven значения — ADR-0008; blank-state/версии — ADR-0010
**ADR Decision Summary**: RunState — сериализуемая схема с версией, RNG-потоками, фазой, общим столом/банком, партией, журналом; `createInitialState(version)` конструирует blank-state указанной версии, конфигурация партии — только через INIT_RUN; несовместимая/неизвестная версия → отказ, не молчаливое создание текущей. Инварианты: hp отрицательный/выше calculatedHp допустим (Q12), максимума нет; DieInstance хранит грань/тип/владельца/зачарование+Маг/счётчик Ледяного/затопление/временность.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): сериализуемость схемы и детерминизм; (ADR-0010): createInitialState(version) blank-state, отказ неизвестной версии.

**Control Manifest Rules (this layer)**:
- Required: состояние RNG внутри RunState (раздельные потоки); журнал — часть RunState (структурно-разделяемый); игровые значения — data-driven из реестра, числа не хардкодятся; инициализация через createInitialState(version) → INIT_RUN.
- Forbidden: клампинг HP до 0/максимума (максимума нет, Q12); прямая мутация состояния; генерация/конфигурация забега вне reduce; хардкод игровых значений.
- Guardrail: RunState + журнал ≤ 10 МБ на забег; сериализация без функций/Date/undefined.

---

## Acceptance Criteria

*From GDD `design/gdd/turn-machine.md`, `design/gdd/custom-dice.md` + architecture.md Phase 4, scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: RunState — сериализуемая схема по architecture.md Phase 4 (version, seed, rng{world,playerRolls}, phase, active, initiative, coffeeQueue, table, bank, party, gold, upgrades, floor, node, map, seenArtifacts, battle, floorFlags, journal); JSON round-trip без потерь (включая 32-битные состояния RNG).
- [x] AC-2: Общий стол и банк — единые поля верхнего уровня состояния, не привязаны к владельцу текущего хода (TR-turn-machine-002, §2 канона); при смене active не дублируются per-owner.
- [x] AC-3: **Схемные** инварианты HP (Q12): hp принимает отрицательные/дробные/выше calculatedHp значения без клампинга; поля максимума/потолка нет; calculatedHp — база, не потолок; round-trip сохраняет значения точно. Вычисление базы через реестр (100 + бонусы Лат, ADR-0008) — DEFERRED foundation-registry/Core; здесь схему не хардкодить числовыми потолками.
- [x] AC-4: DieInstance хранит грань, тип, владельца, зачарование+Маг, счётчик Ледяного, затопление, временность (TR-custom-dice-001, §2); зачётность = свойство грани (face∈{1,5} → зачётна, канон §1; может быть выводимым предикатом, не обязана быть хранимым полем); мутация экземпляра сохраняет владельца/идентичность (не создаёт второй экземпляр).
- [x] AC-5: `createInitialState(version)` конструирует blank-state указанной версии (без сконфигурированной партии/маршрута); неизвестная/несовместимая версия → отказ с русской причиной; отдельного экспортированного канала конфигурации/мутации партии нет — только INIT_RUN.

---

## Implementation Notes

*Derived from ADR-0002/0010 + architecture.md Phase 4:*

- Схема RunState — дословно по architecture.md Phase 4 (тип выше); `bank`: current + locked snapshot + breakdown (закреплённый банк — снимок разбивки, E14); `party`: hp, calculatedHp, class, level, debuffs, inventory; `upgrades` — 7 шкал, общие для партии; `battle: BattleState | null` (enemy, location, charges, enemyDiceHistory); `floorFlags: { beerUsed }` (E18).
- Инварианты HP: дробные HP хранятся как есть (Избитый); `character_max_hp` — deprecated, поля максимума в схеме нет. Поведенческие сценарии (Латы/босс/Пончик/Костёр, канон §5) — Core; здесь схемная проверка на фикстурах hp=-5, 150.5, 220 при calculatedHp=140.
- DieInstance: зачётность выводима из грани (1/5); счётчик Ледяного (3 броска), затопление (не занимает слот/не бросается), временность (Дротик) — поля схемы; поведение типов — Feature-эпик custom-dice.
- `createInitialState(version)`: blank-state текущей версии; неизвестная версия → отказ с непустой русской причиной (напр. «Неизвестная версия состояния»); генерация маршрута — внутри обработчика INIT_RUN (foundation-replay), blank-state маршрута не содержит.
- Числовые базы (dice_count, party_max, max_character_hp, calculated_character_hp) адресуются через реестр (ADR-0008, эпик foundation-registry); в схеме константы-потолки не хардкодятся.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: RngState/derive (схема использует тип).
- Story 004: Journal (схема использует тип).
- Story 006: union Action, reduce, фазовые переходы.
- Обработчик INIT_RUN + generateRun(seed) — эпик foundation-replay.
- Генерация Registry и вычисление calculatedHp — foundation-registry + Core.
- Поведение типов кубиков (таяние/раскол/затопление) — Feature-эпик custom-dice.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: RunState сериализуемая схема по architecture.md Phase 4; JSON round-trip без потерь
  - Given: фикстура RunState со всеми полями Phase 4 (version, seed, rng{world,playerRolls}, phase, active, initiative, coffeeQueue, table, bank, party, gold, upgrades, floor, node, map, seenArtifacts, battle, floorFlags, journal); rng-состояния 32-битные (0xB1A00E41, 0x78A1ECE2)
  - When: JSON.parse(JSON.stringify(state)); сверить с исходным
  - Then: round-trip deep-equal без потерь; все поля Phase 4 присутствуют; 32-битные состояния RNG точны (JSON number ≤2^53); нет функций/Date/undefined/Symbol в сериализуемой схеме
  - Edge cases: rng.state=0xFFFFFFFF (точность); hp дробный/отрицательный; journal с hash-цепочкой; battle=null; пустые initiative/coffeeQueue/seenArtifacts; upgrades — 7 шкал; мутация «потеря поля» → падает

- **AC-2**: общий стол и банк единые поля, не привязаны к владельцу текущего хода (TR-turn-machine-002)
  - Given: фикстуры RunState с active=A и active=B (партия 2 персонажа), одинаковые table/bank
  - When: сравнить структуру схемы; сменить active в фикстуре
  - Then: table и bank — поля верхнего уровня RunState (не вложены в party/active/персонажа); при смене active ссылки на table/bank не меняются и не дублируются per-owner; один общий стол/банк на партию
  - Edge cases: партия 1..4 (party_max=4); active вне инициативы (фикстура) — стол/банк те же; поведенческая независимость при реальном переходе хода — DEFERRED Core turn-machine (здесь схемный инвариант)

- **AC-3**: схемные инварианты HP (Q12): отрицательный/выше базы/дробный hp; нет клампинга/максимума
  - Given: фикстуры CharacterState: hp=-5; hp=150.5; hp=220 при calculatedHp=140; calculatedHp=100 (база); пример канона §5: 100→Латы эт.1→120→урон30→90→босс→120→эт.2→140→Пончик→150→Костёр+70→220
  - When: построить схему с этими hp/calculatedHp; JSON round-trip; проверить отсутствие поля максимума
  - Then: hp хранится как есть (отрицательный/дробный/выше calculatedHp не клампится); поля maxHp/потолка нет; calculatedHp — база, не потолок; round-trip сохраняет значения точно
  - Edge cases: hp=0; hp=-0.5; hp>>calculatedHp; calculatedHp=100 без Лат; вычисление базы через реестр (ADR-0008) — DEFERRED foundation-registry/Core (здесь схемный инвариант, числовые потолки в схеме не хардкодятся); мутация «кламп до 0/максимума» → тест падает

- **AC-4**: DieInstance хранит грань/зачётность/тип/владельца/зачарование+Маг/счётчик Ледяного/затопление/временность
  - Given: фикстуры DieInstance: обычная (face=3); Ледяной (iceCounter=3); Каменный (face=2, owner); Стеклянный с зачарованием+Маг; затопленный (flooded=true); временный (temporary=true, Дротик)
  - When: построить экземпляры со всеми полями TR-custom-dice-001 §2; JSON round-trip; проверить зачётность
  - Then: присутствуют грань, тип, владелец, зачарование+Маг, счётчик Ледяного, затопление, временность; зачётность = свойство грани: face∈{1,5}→зачётна, иначе нет (канон §1); round-trip без потерь; мутация существующего экземпляра сохраняет владельца/идентичность (не создаёт второй экземпляр)
  - Edge cases: face=1/5 зачётные, 2/3/4/6 незачётные; iceCounter=0 (Ледяной растаял); flooded — не занимает слот/не бросается; temporary исчезает после броска; зачарование=null; зачётность выводима из грани (не обязана быть хранимым полем); мутация «зачётность от разбивки» → тест падает

- **AC-5**: createInitialState(version) строит blank-state; неизвестная версия → отказ; конфигурация только через INIT_RUN
  - Given: текущая версия схемы N; неизвестная версия 999; blank-state без партии
  - When: createInitialState(N); createInitialState(999); проверить публичный API на наличие канала конфигурации
  - Then: createInitialState(N) → blank-state версии N (партия не сконфигурирована, конфигурация через INIT_RUN); createInitialState(999) → отказ с непустой русской причиной (напр. «Неизвестная версия состояния»), не молчаливое создание текущей; отдельного экспортированного канала мутации партии нет (только INIT_RUN)
  - Edge cases: версия 0/отрицательная/нецелая → отказ; blank-state не содержит сгенерированного маршрута (generateRun внутри INIT_RUN handler — DEFERRED foundation-replay); конфигурация через INIT_RUN проверяется на уровне API-поверхности (обработчик — foundation-replay); мутация «молчаливая текущая версия» → падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/runstate_schema.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-11-23): `tests/unit/engine/runstate_schema.test.ts` — 23 тест-функции (AC-1 ×4, AC-2 ×3, AC-3 ×5, AC-4 ×5, AC-5 ×6), все QA-кейсы и edge cases покрыты; 4 мутационные проверки чувствительности с откатом в os.tmpdir («потеря поля», «кламп HP до 0/максимума», «зачётность не от грани», «молчаливая текущая версия»). Продуктовый модуль `src/engine/src/core/state.ts` (схема Phase 4, `createInitialState(version)`, `isScoringFace`, `RUN_STATE_VERSION=1`); типы RngState/RngStreams/Journal импортированы из story-002/004 без правок; числовые базы — из сгенерированного `src/engine/src/data/registry.ts` (ADR-0008), игровые числа в state.ts не хардкодятся. `npm run typecheck` — чисто; `npm run test:engine` — 125/125 passed (9 файлов, включая engine_isolation/rng_prng_contract/rng_nextint/journal_structural/infrastructure_smoke/registry_tables_sync/registry_generator — чужие тесты не сломаны).

---

## Dependencies

- Depends on: Story 002 (RngState), Story 004 (Journal) must be DONE
- Unlocks: Story 006, Story 007

## Completion Notes
**Completed**: 2026-11-23
**Criteria**: 5/5 passing (AC-1 ×4, AC-2 ×3, AC-3 ×5, AC-4 ×5, AC-5 ×6; все COVERED, UNTESTED нет)
**Deviations**: Форма отказа createInitialState — размеченный union `{ok:true,state}|{ok:false,reason}` по конвенции createRngStreams/normalizeSeed (story-002); ADR-0010 объявляет `createInitialState(version): RunState` без канала отказа — union расширяет контракт явным отказом с русской причиной (требование AC-5/QA). Blank-state: seed=0 placeholder (материализация сида — INIT_RUN, ADR-0010), rng=createRngStreams(0), phase='setup' (до INIT_RUN), active/node='' (пустые id), floor=0, map={floors:[]} — маршрута нет. Зачётность — выводимый предикат isScoringFace по registry.tables.single_face_scores (1/5), хранимого поля нет. Поле maxHp присутствует только у EnemyState (канон §5: у врагов максимум сохраняется); у CharacterState максимума нет. Обработчик INIT_RUN/generateRun/вычисление calculatedHp — DEFERRED foundation-replay/registry/Core, не реализованы (scope соблюдён).
**Test Evidence**: Logic — `tests/unit/engine/runstate_schema.test.ts` (23 тест-функции, 4 мутационные проверки с откатом); `npm run typecheck` чисто, `npm run test:engine` 125/125 passed
**Verdict**: COMPLETE
