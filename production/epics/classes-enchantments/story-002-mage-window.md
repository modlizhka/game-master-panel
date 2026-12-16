# Story 002: Окно Мага — ENCHANT, Оледенение сразу, замена, переброс снимает

> **Epic**: Core — Classes & Enchantments
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/classes-enchantments.md` (AC: каждое зачарование имеет сценарный тест своего триггера — немедленное Оледенение; повторное наложение оставляет ровно одно зачарование на кости; переброс удаляет его; заморозка Ледяного кубика отклоняется с причиной и не меняет RunState)
**Requirement**: `TR-classes-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизия 2026-11-20) + ADR-0007: Порядок урона
**ADR Decision Summary**: ENCHANT — окно «принят, не оценён» (фаза 'accepted'); Маг после каждого броска может наложить одно зачарование на одну кость стола или пропустить (enchant: null / отсутствие ENCHANT до EVALUATE_ROLL = пропуск). Оледенение наносит мгновенный урон сразу при наложении (грань кости, холод). Повторное наложение заменяет прежнее (на кости ровно одно зачарование); переброс снимает зачарование. Зачарование — поле DieInstance (+ enchantOwner).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): ENCHANT в окне; null/отсутствие = пропуск; reject не меняет state/RNG; Оледенение урон сразу при наложении.

**Control Manifest Rules (this layer)**:
- Required: окно «принят, не оценён» — ENCHANT/GM_OVERRIDE/FISHING_ROD/CHEAT_FACE сосуществуют; ENCHANT null/отсутствие = пропуск окна Мага; Оледенение урон сразу; замена оставляет одно; переброс снимает; зачарование — поле DieInstance.
- Forbidden: второе зачарование на кости; наложение вне окна; повторный эффект старого типа при замене; заморозка Ледяного.
- Guardrail: reduce ≤ 5 мс; applyEnchantment O(1).

---

## Acceptance Criteria

*From GDD `design/gdd/classes-enchantments.md` + RULES.md §6.2/§6.3, scoped to this story:*

- [ ] AC-1: Маг после каждого броска может пропустить зачарование (ENCHANT enchant:null или отсутствие ENCHANT до EVALUATE_ROLL) либо выбрать одну кость стола и один доступный эффект (ENCHANT die, enchant). Окно — фаза 'accepted'; вне окна ENCHANT отклоняется.
- [ ] AC-2: Оледенение наносит свой урон немедленно при наложении (урон = грань этой кости, тип холод); величина передаётся в computeDamage отдельным мгновенным эффектом (без множителей банка). Мгновенный эффект нового Оледенения происходит только при фактическом наложении на допустимую кость.
- [ ] AC-3: Повторное наложение оставляет ровно одно зачарование на кости (заменяет прежнее); замена не вызывает повторно эффект старого типа. Переброшенная кость теряет зачарование (включая Поджигание).
- [ ] AC-4: Зачарование — поле DieInstance (enchant + enchantOwner), сериализуемо; на одной кости только одно зачарование (§6.3 допущение).
- [ ] AC-5: Заморозка Ледяного кубика отклоняется с русской причиной без изменения RunState (детализация запретов Ледяного/Айсберга — story 006); окно Мага при отклонении не расходуется.

---

## Implementation Notes

*Derived from ADR-0002 (ревизия 2026-11-20) + RULES.md §6.2/§6.3:*

- Обработчик `ENCHANT` в reducer (заменяет каркасную ветку): gate фазы 'accepted'; enchant:null → пропуск (журнал, окно закрыто для Мага); enchant задан → проверка допустимости кости (не Ледяной для Оледенения/Поджигания — story 006; не затопленный; кость стола). Легально → зачарование записывается в DieInstance.enchant + enchantOwner=активный Маг.
- Оледенение: при наложении sofort мгновенный урон = грань кости (холод) → computeDamage instant (damage-order-006 величина; здесь триггер). Урон применяется к HP врага сразу (оркестрация turn-machine-004/009). Замена старого зачарования не вызывает эффект старого типа.
- Переброс снимает: обработчики ROLL/REROLL/CLOCK_REROLL (turn-machine) сбрасывают enchant переброшенных костей. Здесь — контракт и тест; оркестрация сброса — turn-machine-005/008.
- Ровно одно зачарование: поле enchant скалярное (EnchantId|null), не массив; повторное наложение перезаписывает. enchantOwner — Маг-владелец (E19, story 003).
- Пропуск окна: отсутствие ENCHANT до EVALUATE_ROLL равнозначно null (ADR-0002); EVALUATE_ROLL не требует ENCHANT.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 003: множитель Мага §6.2, повторные Маги E19 (enchantOwner модификаторы).
- Story 004: тик Поджигания R8.
- Story 005: Электризация/Магия крови (резолв при записи).
- Story 006: запреты Ледяного/Айсберга (детализация).
- Story 007: переход зачарований при RECORD/конце боя.
- Story turn-machine-004/005: оркестрация окна/сброса при перебросе.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: окно и пропуск
  - Given: фаза 'accepted' (Маг активен); фазы 'roll'/'choice'
  - When: ENCHANT die+enchant; ENCHANT null; отсутствие ENCHANT до EVALUATE_ROLL; ENCHANT вне окна
  - Then: 'accepted' → наложено/пропущено; null/отсутствие → пропуск (EVALUATE_ROLL проходит); вне окна → reject с русской причиной, state referentially equal
  - Edge cases: мутация «ENCHANT вне окна проходит» → тест падает

- **AC-2**: Оледенение сразу
  - Given: кость грань 4, Оледенение наложено
  - When: ENCHANT frozen
  - Then: мгновенный урон 4 (холод) сразу при наложении; отдельный мгновенный эффект (без множителей банка)
  - Edge cases: замена старого зачарования на Оледенение — эффект только нового; мутация «Оледенение при записи» → тест падает

- **AC-3**: замена и переброс
  - Given: кость с Поджиганием; повторное Оледенение; переброс кости
  - When: ENCHANT frozen (замена); REROLL кости
  - Then: ровно одно зачарование (frozen, burning заменён); эффект старого типа не вызван; переброс → enchant=null
  - Edge cases: мутация «два зачарования на кости» → тест падает; переброс снимает Поджигание

- **AC-4**: поле DieInstance
  - Given: зачарование наложено
  - When: сериализация RunState
  - Then: enchant + enchantOwner сериализуемы (JSON round-trip); скалярное поле, не массив
  - Edge cases: мутация «массив зачарований» → тест падает

- **AC-5**: Ледяной отклоняется
  - Given: Ледяной кубик, ENCHANT frozen
  - When: ENCHANT
  - Then: reject с русской причиной; RunState не изменён; окно Мага не расходовано
  - Edge cases: заморозка Ледяного недостижима (§6.3); мутация «заморозка Ледяного проходит» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/mage_window.test.ts` — 32 теста, все проходят (AC-1..5 + чистота/детерминизм + 5 мутационных проверок чувствительности с откатом os.tmpdir + изоляция/hardcode guard модулей)

**Verification (2026-11-24)**:
- `npm run typecheck` — зелёный
- `npm run test:engine` — 864/864 (37 файлов), включая reducer_contract 25/gm_override 38/knight_trigger 26/engine_isolation/hardcode guard/registry_pipeline/golden_run (golden-snapshot не менялся)
- `npm run test:game` — 867/867 (38 файлов); 832+ существующих теста не сломаны

**Implementation**:
- `src/engine/src/classes/enchantment.ts` (новый) — applyEnchantment (скалярная перезапись enchant+enchantOwner, Оледенение → InstantEffect{source:'frozen',amount:грань} через computeDamage на готовом контексте с пустой разбивкой — без множителей банка), enchantRejection (затопленный §8.4; Ледяной frozen/burning §6.3/E20), clearEnchantment (контракт сброса при перебросе, §6.2), тип EnchantmentApplication
- `src/engine/src/core/reducer.ts` — каркасная ветка ENCHANT заменена обработчиком applyEnchant: gate 'accepted' (LEGAL_PHASES), enchant:null → пропуск (журнал), кость вне стола → принятый no-op (конвенция CHEAT_FACE/FISHING_ROD), отказ допустимости → reject referentially equal (окно не расходуется), легально → enchant/enchantOwner в DieInstance + Оледенение урон сразу к HP врага (без клампинга, Q12) + отдельное событие damage-instant (recordDamageEvents); контекст урона — единая buildDamageContext (ADR-0007)
- `src/engine/src/core/state.ts` — НЕ менялся: поля DieInstance.enchant/enchantOwner уже существовали (foundation engine-core 005)

**Deviations / вынужденные сопутствующие правки**:
- Runtime-импорты reducer.ts (classes/enchantment, damage/damage-context, damage/damage-journal) потребовали адаптации dep-list/rewrite-цепочек 12 мутант-загрузчиков reducer/replay (reducer_contract, reducer_rng_gate, init_run ×2, new_run, gm_override, desert_visibility, damage_journal, replay, replay_serialize, golden_run, mode_equality) + compile-фикстуры tsc в reducer_contract — только списки зависимостей и переписывание спецификаторов, ассерты чужих тестов не менялись (разрешено контрактом задачи).
- Кость вне стола: ENCHANT принимается как no-op с журналом (не reject) — конвенция каркасных обработчиков окна и требование существующих матриц легальности (reducer_contract AC-4 на пустом столе, policy_scaffold sync, reducer_rng_gate); допустимость (Ледяной/затопленный) проверяется только для существующей кости.
- Оркестрация сброса при ROLL/REROLL/CLOCK_REROLL — turn-machine-005/008 (здесь контракт clearEnchantment + тест на фикстурном сбросе); множитель Мага §6.2/модификаторы E19 — story-003; детализация Ледяного/Айсберга — story-006.

**Status**: [x] Created and passing (2026-11-24)

---

## Dependencies

- Depends on: Foundation engine-core 005/006 (DieInstance/reduce/окно), damage-order-006 (мгновенные) must be DONE
- Unlocks: Stories 003, 004, 005, 006, 008; turn-machine-004 (окно в суб-порядке)