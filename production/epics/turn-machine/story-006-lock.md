# Story 006: LOCK — закреплённый банк, лимит E14, Карандаш

> **Epic**: Core — Turn Machine
> **Status**: Complete (2026-11-25)
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (AC: LOCK сохраняет активного персонажа и номер хода, не создаёт бросок; последующее сгорание — в том числе после добровольного переброса — наносит только закреплённый урон и обнуляет обе части банка по §3.5 (R5); тест лимита закреплений E14 — базовый лимит 1 за бой (base_lock_limit), Карандаш даёт второе; повторное закрепление обновляет закреплённую часть текущим банком целиком (пример 100 → закрепил → +100 → повторное фиксирует 200); LOCK сверх лимита отклоняется с причиной)
**Requirement**: `TR-turn-machine-008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer + ADR-0008: Registry-конфиг
**ADR Decision Summary**: LOCK закрепляет текущий банк, делая его несгораемым; при любом сгорании (включая после добровольного переброса) закреплённый урон всё равно наносится врагу (R5). Действие не завершает ход и не создаёт бросок; доступно в точке выбора собственного хода. Лимит закреплений (E14): базовый — 1 за бой (base_lock_limit в реестре), Карандаш даёт ещё одно (итого 2). Повторное закрепление ОБНОВЛЯЕТ закреплённую часть: фиксируется текущий банк целиком, ничего не прибавляется, никаких сумм и множителей — закрепляется только текущий банк. Закреплённый банк — снимок разбивки (lockedBreakdown).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: LOCK не создаёт бросок/не завершает ход; лимит base_lock_limit + Карандаш; повторный обновляет снимок; сверх лимита reject; мутация → тест падает.

**Control Manifest Rules (this layer)**:
- Required: закреп несгораем (R5); лимит base_lock_limit=1/бой (+Карандаш=2, E14); повторный LOCK обновляет снимок текущим банком; LOCK не создаёт бросок/не завершает ход; base_lock_limit data-driven.
- Forbidden: прибавление к закреплённому при повторном LOCK; LOCK сверх лимита; закрепление с множителями; хардкод base_lock_limit.
- Guardrail: reduce ≤ 5 мс; LOCK O(1).

---

## Acceptance Criteria

*From GDD `design/gdd/turn-machine.md` + RULES.md §3.4 п.3 (R5/E14), scoped to this story:*

- [x] AC-1: LOCK закрепляет текущий банк (несгораемый); сохраняет активного персонажа и номер хода, не создаёт бросок и не завершает ход; доступен в точке выбора собственного хода. Закреплённый банк — снимок разбивки (Bank.locked + Bank.lockedBreakdown).
- [x] AC-2: Лимит закреплений (E14): базовый — 1 за бой (`base_lock_limit` из реестра); Карандаш даёт ещё одно (итого 2). LOCK сверх доступного лимита отклоняется с русской причиной без изменения состояния.
- [x] AC-3: Повторное закрепление в пределах лимита ОБНОВЛЯЕТ закреплённую часть текущим банком целиком: пример канона 100 → закрепил → +100 → повторное закрепление фиксирует 200; ничего не прибавляется, никаких сумм и множителей — закрепляется только текущий банк.
- [ ] AC-4: При любом сгорании (включая после добровольного переброса) закреплённый урон наносится врагу (R5); обе части банка обнуляются (§3.5, turn-machine-008). *Проверяется story-008 (обработчик сгорания); здесь зафиксирован R5-инвариант схемы — закреплённая часть выделена из текущей и переживает её обнуление.*
- [x] AC-5: Лимит data-driven (`base_lock_limit`); заряды закреплений (BattleCharges.locksUsed) сбрасываются при начале нового боя; Карандаш — артефакт активного персонажа (inventory 'pencil'). *Engine-часть закрыта: лимит из реестра, счётчик читается/пишется в `state.battle.charges` (боевой, не run-уровень), Карандаш — артефакт активного; сам сброс charges при начале боя — Feature run.*

---

## Implementation Notes

*Derived from ADR-0002/0008 + RULES.md §3.4 п.3 (R5/E14):*

- Обработчик `LOCK` в reducer (заменяет каркасную ветку): gate фазы 'choice' (точка выбора своего хода); лимит = `registry.constants.base_lock_limit` + (Карандаш у активного ? 1 : 0). locksUsed ≥ лимит → reject «Лимит закреплений исчерпан». Легально → Bank.locked = Bank.current, Bank.lockedBreakdown = снимок Bank.breakdown; locksUsed++.
- Повторный LOCK: обновляет снимок (locked = current целиком), НЕ прибавляет к прежнему locked. Пример: current 100 → locked 100; current 200 → повторный locked 200 (не 300). Множители не применяются (закрепляется только текущий банк).
- LOCK не создаёт бросок/не завершает ход: фаза остаётся 'choice', активный персонаж/номер хода сохраняются; RNG не продвигается (LOCK не требует случайности).
- Сгорание (turn-machine-008): урон = Bank.locked (с множителями §4 через computeDamage), обе части обнуляются. R5 — закреплённый урон при любом сгорании.
- Заряды: BattleCharges.locksUsed сбрасывается при начале боя (Feature run/artifacts); Карандаш — inventory 'pencil' (реестр).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 008: сгорание §3.5 (закреплённый урон, обнуление).
- Story 007: RECORD (обнуление закрепа).
- Story damage-order-001: computeDamage (множители закреплённого урона).
- Feature artifacts: Карандаш (принадлежность); Feature run: сброс зарядов нового боя.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: LOCK не создаёт бросок
  - Given: точка выбора, current 100, активный char-a
  - When: LOCK
  - Then: Bank.locked=100, lockedBreakdown=снимок; фаза 'choice', активный char-a сохранён; броска нет; RNG не продвинут
  - Edge cases: LOCK вне точки выбора → reject; мутация «LOCK завершает ход» → тест падает

- **AC-2**: лимит E14
  - Given: base_lock_limit=1; без Карандаша / с Карандашом
  - When: LOCK первый; LOCK второй; LOCK третий
  - Then: без Карандаша: 1-й принят, 2-й reject; с Карандашом: 1-й/2-й приняты, 3-й reject с причиной
  - Edge cases: лимит data-driven; мутация «зашить лимит 2» → hardcode-тест падает

- **AC-3**: повторный обновляет
  - Given: current 100 → LOCK (locked 100); +100 (current 200); повторный LOCK (с Карандашом)
  - When: повторный LOCK
  - Then: locked=200 (текущий банк целиком), не 300; ничего не прибавлено; множителей нет
  - Edge cases: мутация «прибавление к locked» → тест падает

- **AC-4**: закреплённый при сгорании
  - Given: locked 100; сгорание (в т.ч. после добровольного REROLL)
  - When: сгорание (turn-machine-008)
  - Then: урон 100 (закреплённый) нанесён; обе части банка обнулены
  - Edge cases: R5 — любое сгорание; мутация «закреплённый сгорает» → тест падает

- **AC-5**: сброс зарядов
  - Given: locksUsed=1 в бою 1; начался бой 2
  - When: LOCK в бою 2
  - Then: locksUsed сброшен, LOCK доступен; base_lock_limit из реестра
  - Edge cases: мутация «заряды не сбрасываются» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/lock.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-11-25)

- `tests/unit/engine/lock.test.ts` — 23 теста, все зелёные (seed-фикстуры 42,
  оракул rollPolicy на фикстурах: точка выбора обязательна, столы с
  обязательством помечены явно; мутации — os.tmpdir с откатом):
  - **AC-1** (6): снимок `locked = current` (100) + `lockedBreakdown` =
    разбивка банка; глубокая копия — массив, запись и `dice` не разделяются с
    живой разбивкой, JSON round-trip; `current`/`breakdown` сохранены по ссылке,
    объект банка новый; ход не завершается и броска нет — фаза 'choice',
    активный/инициатива/партия/стол те же, грани `[1,1,1,2,4]` неизменны,
    `rng` тот же объект (оба потока по ссылке); журнал — appended русская
    запись «Закрепление банка» с `params {locked:100, locksUsed:1}`, префикс
    сохранён; вне точки выбора reject: фаза 'roll' (LEGAL_PHASES) и столы
    T3/T0/DBL (obligationRejection, причина содержит «точке выбора») — state/
    банк/журнал/RNG referentially equal; чистота — вход не мутирован (JSON +
    ссылки bank/battle), два вызова идентичны (state, хеш журнала, reject).
  - **AC-3** (2): канонический пример E14 — 100 → LOCK (locked 100) → current
    200/BREAKDOWN_200 → LOCK (с Карандашом) ⇒ `locked = 200`, НЕ 300, `locked
    === current`, снимок разбивки обновлён целиком (новая ссылка), locksUsed 2;
    множители не применяются — при прокачке всех 7 шкал §7 на уровень 5
    (`upgrade_multipliers[5] = 10`) закрепляется ровно текущий банк 100.
  - **AC-2** (4): без Карандаша принимается ровно `registry.constants
    .base_lock_limit`, следующий reject «Лимит закреплений исчерпан» со
    значением лимита из реестра в причине; с Карандашем у активного —
    base+1 приняты, base+2 reject; Карандаш у char-b (не активного) слота не
    даёт — второй reject; reject сверх лимита не меняет банк/charges/журнал/RNG
    (state referentially equal).
  - **AC-4 (схема) / AC-5** (3): R5 на уровне схемы — после LOCK обнуление
    `current`/`breakdown` (шаг сгорания 008) не трогает `locked`/
    `lockedBreakdown`, и обратно: сброс закреплённого (запись 007) не трогает
    текущий банк; заряды боевые — после исчерпания тот же персонаж с новым
    объектом боя (`charges.locksUsed = 0`) закрепляет снова, прочие заряды и
    враг сохранены по ссылке, объект боя новый; вне боя (battle null) LOCK
    закрепляет банк, не создавая BattleState (каркасный инвариант
    reducer_contract AC-4).
  - **QA-мутации** (8): «повторный LOCK прибавляет» (`locked: current +
    state.bank.locked`) → 300 вместо 200, AC-3 краснеет; «закрепление делится
    ссылкой» (`lockedBreakdown: breakdown`) → AC-1 краснеет; «лимит
    игнорируется» (`used >= limit` → `used > limit`) → принимается
    base+1 без Карандаша, AC-2 краснеет; «Карандаш не даёт слот» (`limit += 0`)
    → base вместо base+1, AC-2 краснеет; «LOCK двигает RNG» (draw playerRolls) →
    AC-1 краснеет; «LOCK меняет фазу» (`phase: 'roll'`) → AC-1 краснеет;
    «лимит зашит» (`let limit = 2`) → расходится с реестром, data-driven
    проверка краснеет (+ статическая: reducer читает
    `registry.constants.base_lock_limit`); «reject возвращает копию state» →
    referential-equal краснеет. Откат чист, основной код зелёный.
- Реализация: `src/engine/src/core/reducer.ts` — `applyLock` (gate: фаза
  'choice' через LEGAL_PHASES, точка выбора через `obligationRejection` —
  вызывается до диспетчеризации; лимит E14 в обработчике), `lockLimit`
  (`registry.constants.base_lock_limit` + слот Карандаша из поля выхода
  `rollPolicy(state).artifacts` — единый источник контекста активного),
  `snapshotBreakdown` (глубокая копия разбивки), `PENCIL_ITEM`/
  `PENCIL_EXTRA_LOCKS`; диспетчеризация `case 'LOCK'` выведена из каркасной
  ветки, `NEXT_PHASE`/`ACTION_JOURNAL_TEXT`/`obligationRejection` не изменены.
- `tests/unit/engine/support/registry-hardcode-guard.ts` — две записи allowlist
  (файл+паттерн строки, обоснование E14/ADR-0008): единица слота Карандаша и
  приращение `locksUsed`; базовый лимит по-прежнему только из реестра.
- Синхронизация замороженных проверок: `tests/unit/engine/obligations.test.ts`
  — QA-мутация «действие обнуляет банк» перенесена с LOCK на каркасный RECORD
  (LOCK больше не проходит каркасной веткой), инвариант §2 сохранён и усилен
  проверкой, что поведенческий LOCK не обнуляет `current` и закрепляет 100.
- Верификация: `npm run typecheck` чисто; `test:engine` 48 файлов /
  1188 тестов зелёные; `test:game` 49 файлов / **1191** тестов зелёные
  (база 1168 + 23 новых). `golden_run.snapshot.json` не менялся
  (последовательность не содержит LOCK), obligations / reducer_contract /
  stone_die / reroll_outcomes / policy_scaffold целы.

---

## Dependencies

- Depends on: Story 001 (точка выбора), Foundation registry (base_lock_limit), engine-core 005 (Bank/BattleCharges) must be DONE
- Unlocks: Story 007 (RECORD обнуление), Story 008 (сгорание закрепа)