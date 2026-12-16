# Story 007: RECORD — урон банка, обнуление, сброс стола, конец хода

> **Epic**: Core — Turn Machine
> **Status**: Complete (2026-11-25)
> **Layer**: Core
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (AC: RECORD наносит врагу урон, равный текущему банку (с множителями §4), обнуляет банк и закреплённую часть, сбрасывает стол и переходит к концу хода; Каменный остаётся на столе до конца боя E2), `design/gdd/damage-order.md` (AC: урон банком создаётся при RECORD; превью и факт вызывают один computeDamage)
**Requirement**: `TR-turn-machine-009`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer + ADR-0007: Порядок урона
**ADR Decision Summary**: RECORD (ЗАПИСАТЬ): урон врагу = текущий банк с множителями §4 (computeDamage по экземплярам Bank.breakdown); банк обнуляется, закреплённое обнуляется, стол сбрасывается (кроме Каменного, E2) → КОНЕЦ ХОДА (endTurnChain). Урон банком создаётся только при RECORD (и закреплённой частью при сгорании); другие действия сами по себе не конвертируют банк в урон. Превью и факт — один computeDamage/buildDamageContext. Электризация резолвится при записи («после банка»). В Пустыне раскрытие при ЗАПИСИ.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: урон = банк × множители; обнуление банка/закрепа; сброс стола (Каменный остаётся); конец хода; мутация → тест падает.

**Control Manifest Rules (this layer)**:
- Required: RECORD урон = банк с множителями §4; обнуляет банк/закреп, сбрасывает стол (кроме Каменного), конец хода; computeDamage — единственный расчёт; раскрытие в Пустыне при ЗАПИСИ.
- Forbidden: конвертация банка в урон другими действиями; сброс Каменного при RECORD; второй расчёт урона; перестановка конца хода.
- Guardrail: reduce ≤ 5 мс; endTurnChain ≤ 16 мс.

---

## Acceptance Criteria

*From GDD `design/gdd/turn-machine.md` + RULES.md §3.4 п.1/§4, scoped to this story:*

- [x] AC-1: RECORD наносит врагу урон, равный текущему банку с множителями §4 (computeDamage по экземплярам Bank.breakdown, поэкземплярная прокачка); урон журналируется отдельным событием (damage-order-009).
- [x] AC-2: RECORD обнуляет банк (Bank.current=0, breakdown пуст) и закреплённую часть (Bank.locked=0, lockedBreakdown=null); сбрасывает стол (кроме Каменного — слот/грань сохраняются до конца боя, E2).
- [x] AC-3: RECORD переходит к концу хода (endTurnChain, §3.7 атомарно, turn-machine-009); доступен только в точке выбора (1–2 незачётных или Дубль с Нумератором); вне легальной позиции отклоняется. *Хвост здесь — состояние-предшественник конца хода (фаза `NEXT_PHASE.RECORD='roll'` по QA-фикстурам 001/002); атомарная цепочка §3.7 и переход активного — story-009.*
- [x] AC-4: Электризация резолвится при записи («после банка», classes-005); Ледяной/Магмовый — урон гранью при ЗАПИСИ (Feature dice-types); раскрытие разбивки/суммы в Пустыне при ЗАПИСИ (dice-scoring-004). *Записью закрыто: раскрытие Пустыни (`desertRevealed=true` при RECORD в Пустыне) и отсутствие второго расчёта. Величины мгновенных эффектов (Электризация classes-005, Ледяной/Магмовый — Feature dice-types) резолвятся расширением единой сборки `buildDamageContext` её владельцами (шапка damage-context.ts), не отдельным прогоном в RECORD: второй расчёт запрещён control-manifest, превью=факт сохранён.*
- [x] AC-5: Превью записи (previewDamage) совпадает с фактическим событием RECORD при неизменном состоянии (один computeDamage/buildDamageContext); урон банком создаётся только при RECORD.

---

## Implementation Notes

*Derived from ADR-0002/0007 + RULES.md §3.4 п.1/§4:*

- Обработчик `RECORD` в reducer (заменяет каркасную ветку): gate фазы 'choice' + легальность записи (rollPolicy: 1–2 незачётных или Дубль с Нумератором); вне позиции → reject. computeDamage(buildDamageContext(state)) по Bank.breakdown → урон врагу (HP -= итог); журнал события.
- Обнуление: Bank.current=0, breakdown=[], locked=0, lockedBreakdown=null. Сброс стола: table = только Каменный (E2, turn-machine-002); зачарования сброшенных костей удаляются (classes-007).
- Электризация при записи (classes-005): instant physical после банка; Ледяной/Магмовый грань при ЗАПИСИ (Feature dice-types instant cold/fire). Раскрытие Пустыни: флаг раскрытия (dice-scoring-004).
- endTurnChain (turn-machine-009): атомарная цепочка §3.7 после RECORD; фаза → конец хода.
- Превью: previewDamage(state) = computeDamage(buildDamageContext(state)) (damage-order-008); факт RECORD использует тот же контекст (+ splitDraw если Обсидиановый — но при RECORD раскол уже произошёл при оценке; здесь урон банка).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story damage-order-001/008/009: computeDamage/превью/журнал (здесь — событие RECORD).
- Story 009: endTurnChain §3.7 (здесь — переход к концу хода).
- Story 002: Каменный при сбросе; Story classes-007: переход зачарований.
- Story classes-005: Электризация при записи; dice-scoring-004: раскрытие Пустыни.
- Feature dice-types: Ледяной/Магмовый урон гранью при ЗАПИСИ.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: урон банка
  - Given: банк 105 (Сет 100 + пятёрка 5), прокачка Сета ×2; враг HP 300
  - When: RECORD
  - Then: урон 205 (100×2+5) врагу; HP 95; журнал отдельного события
  - Edge cases: поэкземплярная прокачка; мутация «множитель на весь банк» → тест падает

- **AC-2**: обнуление и сброс
  - Given: банк current 200 locked 100; стол с Каменным
  - When: RECORD
  - Then: current=0, locked=0, breakdown/lockedBreakdown пусты; стол сброшен кроме Каменного (слот/грань сохранены)
  - Edge cases: мутация «Каменный сброшен» → тест падает

- **AC-3**: конец хода и легальность
  - Given: точка выбора (1–2 незачётных); 3 незачётных
  - When: RECORD
  - Then: легально → endTurnChain; 3 незачётных → reject с причиной
  - Edge cases: Дубль с Нумератором → RECORD доступен; мутация «запись при 3 незачётных» → тест падает

- **AC-4**: Электризация и раскрытие
  - Given: наэлектризованные кости; Пустыня
  - When: RECORD
  - Then: Электризация резолвится после банка; раскрытие разбивки/суммы в Пустыне
  - Edge cases: мутация «Электризация при броске» → тест падает

- **AC-5**: превью=факт
  - Given: банк/контекст; previewDamage vs RECORD
  - When: превью; RECORD
  - Then: детерминированный урон идентичен; урон только при RECORD
  - Edge cases: мутация «второй расчёт в RECORD» → тест падает

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/record.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-11-25)

- `tests/integration/engine/record.test.ts` — 28 тестов, все зелёные (seed-фикстуры 42/7,
  числа фикстур выводятся из реестра: Сет единиц `combo_scores.set[1]`, пятёрка
  `single_face_scores[5]`, множители `upgrade_multipliers[1..2]`; мутации — os.tmpdir
  с откатом `rmSync`, конвенция lock/burn_tick):
  - **AC-1** (5): канонический пример §4 — банк 105 (Сет 100 + пятёрка 5), прокачка
    Сета уровень 1 → урон 100·×2 + 5 (из реестра, литерал «205» в код не зашит),
    HP 300→итог без клампинга; поэкземплярная прокачка (Сет ×2 + пятёрка ×3 ≠ весь
    банк ×k — guard «множитель на весь банк»); журнал — русская строка «Запись
    результата» + отдельное `damage-record`-событие на экземпляр, тексты совпадают с
    `recordDamageEvents(previewDamage, ctx.enemy)`; полный поток ROLL→EVALUATE_ROLL→
    RECORD (банк начислен оценкой, сожжён записью 205→0); без боя (battle null) —
    урона/событий нет, обнуление/сброс/фаза сохранены (конвенция EVALUATE_ROLL/ENCHANT).
  - **AC-2** (4): bank {current 200, locked 100, lockedBreakdown-снимок} → после
    RECORD `{current:0, locked:0, lockedBreakdown:null, breakdown:[]}`; вход не
    мутирован (снимок закрепа цел); стол с Каменным (frozen-зачарование) → остался
    ТОЙ ЖЕ ссылкой (id/слот/грань/type/enchant/enchantOwner, E2), сброшенные кости
    ушли с зачарованиями; сброс совпадает с явным `applyRecordReset` (Каменные-only
    и пустой стол — та же ссылка, без аллокаций); пустой банк/стол: battle/rng/party/
    table сохранены по ссылкам, HP цел.
  - **AC-3** (4): принятая запись — фаза `NEXT_PHASE.RECORD='roll'` (предшественник
    конца хода по QA-фикстурам 001/002; endTurnChain §3.7 — story-009, новых фаз нет),
    active/initiative/coffeeQueue/rng(оба потока) сохранены; reject при 3–4 незачётных
    (русская причина с «3–4», state/journal/bank/table referentially equal, сверка с
    legalActions); Дубль без Нумератора reject / с Нумератором у активного принят и
    обнуляет банк; вне фазы choice — reject до обработчика (LEGAL_PHASES).
  - **AC-4** (3): Пустыня — `desertRevealed` до записи отсутствует,
    `desertVisibility().breakdownVisible/totalVisible=false`; после RECORD флаг=true,
    группа раскрыта, урон = превью (видимость расчёт не меняет, Q9/E22); вне Пустыни
    поле не заводится (ветка не тронута); электризованный стол — урон RECORD ровно
    единой сборки (instant пуст на Core-срезе; резолв величин — расширение
    buildDamageContext владельцами classes-005/Feature dice-types, второго прогона
    в обработчике нет; «при броске» электризация не срабатывает — no-record событий).
  - **AC-5** (3): `previewDamage(state)` ≡ `computeDamage(buildDamageContext(state))`
    и фактический урон = превью-итог, события = `recordDamageEvents(preview, ctx.enemy)`;
    урон банком создаётся ТОЛЬКО при RECORD (ROLL/EVALUATE_ROLL/LOCK того же стола —
    HP цел, `damage-record` событий нет, банк жив); статический скан тела
    `applyRecord`: ровно один `computeDamage`/одна `buildDamageContext(state)`,
    `bank.current`/`bank.breakdown` в арифметике урона отсутствуют (вторая формула
    запрещена), Math.random/Date.now/performance.now/new Date нет.
  - **Детерминизм/чистота/anchors** (3): deep-frozen вход — повторный reduce идентичен
    (state, journal hash/length), вход не мутирован; twin-состояние с другим сидом/
    потоками даёт тот же выход и хеш (RECORD не потребляет RNG, ADR-0006); anchors
    соседних story сохранены: `case 'RECORD':` (метка в группе, adjacency
    `case 'RECORD':\n case 'REROLL':` — мутационный якорь burn_tick),
    `obligationRejection(...)` до диспетчера, `NEXT_PHASE`, `ACTION_JOURNAL_TEXT`.
  - **QA-мутации** (6, все красят соответствующий AC, откат чист): «урон без
    computeDamage (вторая формула: bank.current)» → AC-1/AC-5 краснеют (105≠205,
    журнал без событий); «locked не обнулён» (закреп переписывается из state) →
    AC-2 краснеет; «Каменный удалён» (полный сброс стола вместо applyRecordReset) →
    AC-2/E2 краснеет; «нет перехода к концу хода» (фаза choice остаётся) → AC-3
    краснеет; «второй расчёт расходится с превью» (зануление шкалы Сета в факте) →
    AC-5 краснеет; «gate снят» (`recordAllowed` обход) → AC-3 reject краснеет.
- Verification (2026-11-25): `npm run typecheck` — exit 0 (0 ошибок, включая
  tests/tsconfig); `npm run test:engine` — 50 файлов / **1247** зелёных (baseline
  1219 + 28 новых); `npm run test:game` — 51 файл / **1250** зелёных, exit 0.
  Чувствительность мутационных suites (obligations/reducer_contract/burn_tick/lock/
  reroll_outcomes/evaluate_roll/golden_run/replay_*/mode_equality) сохранена:
  harness-списки зависимостей дополнены `classes/enchant-transition.ts`
  (новый импорт reducer.ts) без правок ассертов; golden-фикстура RECORD не
  содержит — `golden_run.snapshot.json` не менялся (mtime 2026-11-24, grep RECORD
  = 0, git diff пуст).
- Скоуп-документация: хвост конца хода — предшественник (фаза 'roll', QA-фикстуры
  001/002), endTurnChain §3.7 и переход активного — story-009 (Unlocks); сгорание
  закрепа §3.5 — story-008; единый skeleton-ассерт classes-007 о «каркас reduce(RECORD)
  не трогает стол» миграционнно обновлён на контракт реализации (сброс = явный
  applyRecordReset, Каменный той же ссылкой — тот же контракт E2), мутационная
  чувствительность по модулю сохранена; obligations AC-6/мутация «действие обнуляет
  банк» перенесены на каркасное действие (ENTER_ENEMY_FACES), RECORD теперь обнуляет
  по канону §3.4 п.1.

---

## Dependencies

- Depends on: Story 004 (банк), Story 006 (закреп), damage-order-001/008/009, classes-005/007 must be DONE
- Unlocks: Story 009 (endTurnChain)