# Story 010: ENTER_ENEMY_FACES — ручной ввод врага и атака (E3, R6)

> **Epic**: Core — Turn Machine
> **Status**: Complete (2026-11-26)
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (AC: конец хода — враг атакует; ручной ввод врага), `design/gdd/run-floors-enemies.md` (TR-run-006: урон = сумма граней Nд6; «Автоматические броски» переключает ввод без изменения результата), `design/gdd/damage-order.md` (AC: одно событие атаки врага объединяет базовые кости и бонусы варианта/локации; Шипы — отдельный ответный урон)
**Requirement**: `TR-turn-machine-011`, `TR-run-006`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизия 2026-11-20) + ADR-0006: RNG-потоки
**ADR Decision Summary**: Ручной ввод граней врага — ENTER_ENEMY_FACES {faces} (TR-run-006, E3): при выключенных «Автоматических бросках» (SET_AUTO_ROLLS enabled:false) урон атаки/Шипов врага вводится ГМом — атомарный полный состав кубиков врага текущего события. При включённых автобросках грани врага генерирует мировой RNG внутри цепочки конца хода; ENTER_ENEMY_FACES в этом режиме отклоняется. Действие меняет только источник граней, не механику и не результат по сиду (равенство режимов ADR-0006). enemyDiceHistory заполняется из фактических граней независимо от источника. Урон = сумма граней Nд6 (E3); модификаторы нежити/разновидности/Проклятого дома поверх.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002/0006): ENTER_ENEMY_FACES при auto-rolls off; при on отклоняется; атомарный полный состав; enemyDiceHistory из фактических граней; равенство режимов; мутация → тест падает.

**Control Manifest Rules (this layer)**:
- Required: ENTER_ENEMY_FACES при auto-rolls off — атомарный полный состав кубиков врага; при on грани генерирует мировой RNG, ENTER_ENEMY_FACES отклоняется; источник граней не меняет механику/результат по сиду; enemyDiceHistory из фактических граней; урон = сумма граней Nд6.
- Forbidden: ENTER_ENEMY_FACES при auto-rolls on; частичный состав; изменение результата от источника граней; фильтр Призрачного к атакам врага.
- Guardrail: reduce ≤ 5 мс; атака O(кубики врага).

---

## Acceptance Criteria

*From GDD `design/gdd/turn-machine.md` + RULES.md §3.7/§8.3 (E3/R6) + ADR-0002, scoped to this story:*

- [x] AC-1: При выключенных «Автоматических бросках» (SET_AUTO_ROLLS enabled:false) ENTER_ENEMY_FACES {faces} принимается — атомарный полный состав кубиков врага текущего события (атака/Шипы); неполный/избыточный состав отклоняется с русской причиной без изменения состояния.
- [x] AC-2: При включённых автобросках грани врага генерирует мировой RNG внутри цепочки конца хода (nextInt(world,6)+1 × diceCount); ENTER_ENEMY_FACES в этом режиме отклоняется. Источник граней не меняет механику и результат по сиду (равенство режимов equalModuloMode).
- [x] AC-3: Урон атаки врага = сумма граней Nд6 (E3) + модификаторы нежити/разновидности (элементальный бонус Пылающего/Замороженного +д6×этаж) и удвоение Проклятого дома; одно событие атаки объединяет базовые кости и бонусы. Шипы — отдельный ответный урон (д6×этаж), не часть броска атаки.
- [x] AC-4: enemyDiceHistory (грани д6 последнего завершённого хода врага для Удочки) заполняется из фактических граней независимо от источника (RNG/ENTER_ENEMY_FACES); очищается при начале боя.
- [x] AC-5: Враг с HP≤0 не атакует (шаг 2 пропускается, R6); ENTER_ENEMY_FACES для мёртвого врага отклоняется/не требуется; фильтр Призрачного к атакам врага по персонажу не применяется.

---

## Implementation Notes

*Derived from ADR-0002 (ревизия 2026-11-20) + ADR-0006 + RULES.md §8.3 (E3):*

- Обработчик `ENTER_ENEMY_FACES` в reducer (заменяет каркасную ветку): gate — auto-rolls off (настройка app; SET_AUTO_ROLLS не поле RunState, но флаг автобросков хранится для gate — уточнить: app-local настройка передаётся в state или gate по контексту; ADR-0002 «при выключенных автобросках»). При auto-rolls on → reject «Ручной ввод врага недоступен при автоматических бросках». Атомарный полный состав кубиков врага (diceCount + временные Шипы) → gate покрытия.
- Атака в endTurnChain (turn-machine-009 шаг 2): auto-rolls on → мировой RNG nextInt(world,6)+1 на каждый кубик; off → ожидание ENTER_ENEMY_FACES (цепочка приостанавливается до ввода? или ENTER_ENEMY_FACES инициирует шаг). Контракт: ENTER_ENEMY_FACES поставляет грани, цепочка применяет урон. Урон = Σ граней + модификаторы → applyIncomingDamage (damage-order-007).
- Модификаторы: нежить в Проклятом доме ×2 весь удар (включая элементальный бонус); Пылающий +д6×этаж огнём, Замороженный +д6×этаж холодом (мировой RNG для бонусных кубиков). Шипы отдельно д6×этаж.
- enemyDiceHistory: фактические грани д6 атаки (не бонусные? — «грани его кубиков д6»); заполняется из RNG/ENTER_ENEMY_FACES; очищается при начале боя (Feature run).
- Равенство режимов: одинаковые фактические грани → одинаковый итог (equalModuloMode); ENTER_ENEMY_FACES не двигает потоки (грани явные).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 009: endTurnChain (здесь — источник граней врага и урон атаки).
- Story damage-order-007: applyIncomingDamage (здесь — величина атаки).
- Feature run: enemyDiceHistory/модификаторы разновидности/Проклятый дом/Шипы (здесь — оркестрация).
- Feature artifacts: Удочка (потребление enemyDiceHistory).
- SET_AUTO_ROLLS настройка app (Foundation 006 — не игровое действие).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: ручной ввод при off
  - Given: auto-rolls off; враг diceCount 2
  - When: ENTER_ENEMY_FACES полный состав (2 грани); неполный (1); избыточный (3)
  - Then: полный → принят, урон применён; неполный/избыточный → reject с причиной, state не изменён
  - Edge cases: мутация «принять частичный состав» → тест падает

- **AC-2**: автоброски и равенство
  - Given: auto-rolls on; ENTER_ENEMY_FACES
  - When: reduce ENTER_ENEMY_FACES; атака мировым RNG
  - Then: ENTER_ENEMY_FACES при on → reject; грани мировой RNG; одинаковые фактические грани → equalModuloMode=true
  - Edge cases: ENTER_ENEMY_FACES не двигает потоки; мутация «источник меняет результат» → тест падает

- **AC-3**: урон атаки
  - Given: враг 2д6 грани 3+4=7; Пылающий этаж 2 (+2д6 огнём); Проклятый дом нежить
  - When: атака
  - Then: урон = 7 + бонусные грани, удвоение Проклятого дома всего удара; Шипы отдельно д6×этаж
  - Edge cases: Шипы не часть броска атаки; мутация «удвоение только базовых» → тест падает

- **AC-4**: enemyDiceHistory
  - Given: атака RNG / ENTER_ENEMY_FACES; новый бой
  - When: атака; начало боя
  - Then: enemyDiceHistory из фактических граней (оба источника); очищен при начале боя
  - Edge cases: мутация «history только из RNG» → тест падает

- **AC-5**: мёртвый враг R6
  - Given: враг HP≤0
  - When: endTurnChain шаг 2; ENTER_ENEMY_FACES
  - Then: атака пропущена; ENTER_ENEMY_FACES не требуется/отклоняется; фильтр Призрачного не к атаке
  - Edge cases: мутация «атака мёртвого» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/enemy_faces.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-11-26)

- `tests/unit/engine/enemy_faces.test.ts` — 27 проверок (5 describe-блоков по AC +
  мутационный блок + блок границ/чистоты), Vitest node-env, детерминированные сиды,
  без Math.random/таймеров/DOM:
  - AC-1 (8): полный состав принят — pending в battle, фаза 'choice' и оба RNG-потока
    теми же ссылками (действие не двигает потоки, ADR-0006), журнал `ENTER_ENEMY_FACES`
    «Ввод граней врага»; RECORD потребляет pending — урон = Σ граней (E3), история =
    фактические грани [3,4], pending снят (однократное потребление); неполный (1 из 2) /
    избыточный (3 из 2) → reject «…не покрывает полный состав…» + state referentially
    equal; грань вне домена д6 → reject; повторный полный ввод замещает pending (атомарность,
    не накопление; одна атака на ход); вне боя ввод принимается vacuous (матрица контракта
    006); чистота — double-invoke равен по state/хешу журнала, вход deepFreeze.
  - AC-2 (4): без pending — RECORD катает атаку МИРОВЫМ RNG (оракул nextInt×diceCount
    сверяет сумму, history и продвижение world; playerRolls — та же ссылка); после конца
    хода ENTER_ENEMY_FACES вне окна — фазовый reject (в авто-режиме атака уже разыграна);
    reject в roll/accepted; равенство режимов — авто (грани F из мира w0→w1) против ручного
    (те же F при мире w1): `equalModuloMode(auto, manual)=true`, hp/history совпадают;
    negative control — разные грани при том же источнике → `equalModuloMode=false`.
  - AC-3 (2): величина = Σ граней + attackModifiers (Проклятый дом ×2 весь удар =
    модификатор, равный сумме: 2×Σ, journal amount 14 — мутация «только базовые» дала бы
    7+7 только на базовых; бонусные кубики разновидности — контракт-параметр Feature run);
    Шипы отдельным `thornsRaw`-каналом: события `enemy-attack` (amount=Σ) и `thorns`
    разделены, hp = −(Σ+Thorns), в историю Шипы не входят, gate покрытия требует только
    diceCount (без граней Шипов).
  - AC-4 (3): история из фактических граней ОБОИХ источников: ручной состав ≠ ближайший
    RNG-выкат (оракул отрицает подмену); второй ход ЗАМЕЩАЕТ историю (глубина 1);
    завершение боя (E5-самоурон умерщвляет врага, шаг 6) уносит battle → null — serialized
    state не содержит `pendingEnemyFaces`, новый бой (fresh BattleState) стартует с чистой
    историей и без pending.
  - AC-5 (4): HP≤0 (0 и −3, Q12) — ENTER_ENEMY_FACES reject «Враг повергнут (§3.7/R6)…»,
    state referentially equal; мёртвый враг в цепочке: attacked=false, нет enemy-attack,
    Шипы есть (R6), battle→null (история уходит с боем); Призрачный враг бьёт полной
    суммой 7 (< 50×этаж) — фильтр Призрачного к атакам врага НЕ применяется.
  - Мутации (os.tmpdir, откат rmSync, 4): «принять частичный состав» (гейт diceCount
    отключён) → AC-1 неполный/избыточный красные; «история только из RNG» (history-запись
    под `autoRolls`) → AC-4 ручного источника красная (history=[]); «итог не зависит от
    фактических граней» (сумма вместо граней) → величина AC-1/AC-3 красная; «pending не
    подаётся в цепочку» (авто-RNG вместо ввода) → AC-1 урон/ссылка world красные.
    Каждый мутант сопровождается clean-проверкой того же инварианта (откат чист).
  - Границы: скан тел `applyEnemyFaces`/`enemyFacesRejection` — без времени/глобального
    RNG/`nextInt`; в принятом состоянии нет ключей `/mode/i`/`autoRoll`/`autoRolls`
    (режим app-local не просочился в схему, ADR-0002/story-006).

### Разрешение «уточнить» Implementation Notes (gate auto-rolls)

Флаг «Автоматические броски» в RunState НЕ пишется: ADR-0002 («Режим не входит в
RunState… как и „Автоматические броски“ через SET_AUTO_ROLLS») + замороженный
контракт story-006 (reducer_contract: после SET_AUTO_ROLLS journal/rng — те же
ссылки, ключей `mode`/`autoRolls` нет) делают редьюсеру режим недоступным. Выбрана
вторая ветвь «уточнить» — **gate по контексту**: окно ручного ввода = фаза 'choice'
(атака текущего конца хода ещё не разыграна) + живой враг (`enemyFacesWindow` —
единый предикат reducer/legalActions, policy.ts) + payload-гейт полного состава.
В авто-режиме конец хода замыкается RECORD/сгоранием с мировым RNG (шаг 2 уже
исполнен), последующий ENTER_ENEMY_FACES попадает вне окна → фазовый reject с
русской причиной; панель в on-режиме ручной ввод не показывает (ux/master-panel,
interaction-patterns). Dispatch ручного ввода в 'choice' при включённых автобросках
редьюсер не различает — единственное канал-обоснованное поведение без нарушения
замороженного контракта; зафиксировано здесь и в reducer-комментарии.

**Вердикт аудитора (gm-rules-auditor, rules-audit-core, 2026-11-26)**: вопрос закрыт как
**эскалация автору ESC-2** (`docs/proposals/escalations-2026-11-23.md`), а не как баг
реализации. `design/RULES.md` §3.7 шаг 2/§8.3 E3/§10 НЕ требуют от редьюсера различать флаг
«Автоматические броски»: канон описывает поле как переключаемую функцию ввода ГМа.
Требование «`ENTER_ENEMY_FACES` в этом режиме отклоняется» принадлежит ADR-0002
(ревизия 2026-11-20) и противоречит другому его положению («режим app-local, не поле
RunState»), поэтому чистому `reduce(state, action)` флаг недоступен. Фазовый гейт
(окно = незакрытый шаг 2 §3.7 + живой враг + полный состав) канону не противоречит;
буквальному предложению ADR — не соответствует. До решения автора (вариант A: уточнить
ADR-0002; вариант B: канал режима в сигнатуре вызова с ревизией ADR-0002/ADR-0010)
reducer, `policy.ts` и формулировки AC-2 не меняются. Побочный эффект, который автору
нужно принять осознанно: ручной ввод в фазе `choice` при включённых автобросках
законен для движка и подавляет мировой бросок шага 2 (`reducer.ts:1469-1487`,
world-поток не расходуется) — `equalModuloMode` от этого не страдает (сравнение по
фактическим граням, `ENTER_ENEMY_FACES` исключён из сопоставления как mode-запись),
`enemyDiceHistory` заполняется фактическими гранями обоих каналов (AC-4).

### Реализация (где и как)

- `applyEnemyFaces` + `enemyFacesRejection` — `src/engine/src/core/reducer.ts`
  (заменяют каркасную ветку группы; dispatch — собственный case; pending →
  `battle.pendingEnemyFaces`, сериализуемые ДАННЫЕ ВВОДА события, не режим —
  аналог staged-канала `overrideBreakdown`).
- `enemyFacesWindow` — `src/engine/src/core/policy.ts` (единый предикат окна R6 для
  reducer и `legalActions`, конвенция clockRerollGate; матрица 007 синхронна).
- Хвосты `applyRecord`/`applyBurnout`: pending изымается из BattleState (однократное
  потребление; R6-пропуск — аннулируется) и подаётся `endTurnChain` как
  `options.attackFaces` — контракт-канал story-009 исполнен через reduce.
- Шаг 2 `endTurnChain`: сбор фактических граней обоих каналов →
  `battle.enemyDiceHistory` (AC-4; enemy/charges — те же ссылки).
- `mode-equality.ts`: `nextNonModeEvent` исключает mode-запись `ENTER_ENEMY_FACES`
  наравне с ROLL/ENTER_FACES (источник граней фиксируется типом действия, ADR-0002 —
  сравнение итогов режимов не сравнивает источник).

### Адаптации замороженных хвост-ассертов (минимально, по прецеденту 009)

- `tests/integration/engine/record.test.ts`: «пустой банк/стол» — battle был той же
  ссылкой, теперь новая ветка ТОЛЬКО по enemyDiceHistory (AC-4); инварианты сохранены
  усложнением: enemy/charges/location — те же ссылки, HP врага цел, история = diceCount.
  Мутация «нет перехода к концу хода» — патч-строка перенесена на новую строку хвоста
  (семантика та же: мутант оставляет phase 'choice').
- `tests/unit/engine/burnout.test.ts`: «сгорание без закрепа» и мутация «закреп без
  computeDamage» — вместо `battle toBe` ссылке: enemy/charges те же ссылки (урона по
  врагу нет), история заполняется цепочкой; assertions на HP/события не тронуты.
- `tests/unit/engine/obligations.test.ts`: мутация «каркасное действие обнуляет банк» —
  представитель каркасной ветки заменён ENTER_ENEMY_FACES → USE_CONSUMABLE (у действия
  появился поведенческий обработчик, оно больше не каркасное).
- `tests/unit/engine/policy_scaffold.test.ts`: канон ENTER_ENEMY_FACES в матрице
  легальности строится из `state.battle` (полный состав diceCount) — гейт payload
  законен только полным составом; синхронность legalActions ≡ reduce сохранена
  (оконный предикат единый).
- `tests/unit/engine/support/registry-hardcode-guard.ts`: запись policy.ts расширена
  `hp > 0` (структурная граница живучести R6, не порог реестра).

### Верификация (фактические прогоны, 2026-11-26)

- `npm run typecheck` — чист (tsc -b engine+app + tests noEmit, повторен после всех правок).
- `npm run test:game` — 54 файла, 1334 зелёные (baseline 1307 + 27 новых enemy_faces;
  test:engine — подмножество того же зелёного прогона).
- Golden battle не затронут: `golden_run.snapshot.json` — git diff пуст (фикстура
  INIT_RUN+ROLL без RECORD/сгорания — цепочка и ручной канал в снапшот не входят);
  anchors end_turn_chain/record/burnout/reducer_contract/golden_run живы (скан `endTurnChain(`
  в applyRecord — на месте, мутационные графы проходят).

---

## Dependencies

- Depends on: Story 009 (endTurnChain), damage-order-007 (applyIncomingDamage), Foundation rng must be DONE
- Unlocks: Feature artifacts (Удочка enemyDiceHistory), golden-run