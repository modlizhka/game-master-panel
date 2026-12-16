# Story 006: Ледяной и Айсберг — запреты и тушение

> **Epic**: Core — Classes & Enchantments
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/classes-enchantments.md` (AC: попытка поджечь Ледяной кубик отклоняется без изменения счётчика бросков E20; заморозка Ледяного кубика отклоняется с причиной и не меняет RunState; Айсберг — наложение Оледенения немедленно тушит горящие кубики; попытка наложить Поджигание на кубик в Айсберге не срабатывает E7)
**Requirement**: `TR-classes-007`, `TR-classes-008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer + ADR-0008: Registry-конфиг
**ADR Decision Summary**: Ледяной кубик нельзя заморозить (Оледенение не накладывается) и нельзя поджечь (Поджигание отклоняется, счётчик бросков не меняется, E20). Айсберг (E7, §8.4): горящие кубики тухнут сразу же после наложения Оледенения; попытка наложить Поджигание на кубик в Айсберге не срабатывает. Отклонение не расходует окно Мага и не меняет состояние кости. Тип кубика — DieInstance.type (реестр items).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: заморозка/поджигание Ледяного отклоняются без изменения счётчика/окна; Айсберг тушит сразу; Поджигание в Айсберге не срабатывает; мутация → тест падает.

**Control Manifest Rules (this layer)**:
- Required: Ледяной нельзя заморозить/поджечь (счётчик/окно не меняются); Айсберг — Оледенение тушит сразу, Поджигание не срабатывает; отклонение с русской причиной без изменения state.
- Forbidden: наложение Оледенения/Поджигания на Ледяной; изменение счётчика Ледяного при отклонении; расходование окна Мага при отклонении; Поджигание в Айсберге.
- Guardrail: reduce ≤ 5 мс; applyEnchantment O(1).

---

## Acceptance Criteria

*From GDD `design/gdd/classes-enchantments.md` + RULES.md §6.3/§8.4/§12 (E7/E20), scoped to this story:*

- [x] AC-1: Попытка заморозить Ледяной кубик (ENCHANT frozen на ice) отклоняется с русской причиной без изменения RunState (состояние кости, счётчик бросков iceCounter); окно Мага не расходуется.
- [x] AC-2: Попытка поджечь Ледяной кубик (ENCHANT burning на ice) отклоняется, счётчик бросков не меняется (E20); окно Мага не расходуется.
- [x] AC-3: Айсберг (E7): наложение Оледенения немедленно тушит горящие кубики (сразу после наложения заклинания); попытка наложить Поджигание на кубик в Айсберге не срабатывает.
- [x] AC-4: Отклонения не меняют state/RNG/журнал (reject referentially equal); причины русские; прочие взаимодействия типов кубиков и локаций — по §8.4/§12 без дополнительных исключений.

---

## Implementation Notes

*Derived from ADR-0002 + RULES.md §6.3/§8.4/§12 (E7/E20):*

- Gate допустимости ENCHANT (story 002): если die.type='ice' и enchant ∈ {frozen, burning} → reject «Ледяной кубик нельзя заморозить/поджечь», state referentially equal, iceCounter не меняется, окно Мага не расходовано.
- Айсберг (battle.location='iceberg'): при наложении Оледенения (ENCHANT frozen) → горящие кубики стола тухнут сразу (enchant burning → null). Поджигание в Айсберге (ENCHANT burning при location iceberg) → не срабатывает (reject или no-op по канону «не срабатывает»; окно не расходовано).
- Тип кубика — DieInstance.type ('ice'); локация — battle.location ('iceberg'). Счётчик Ледяного (iceCounter) — Feature dice-types (таяние/Вулкан); здесь только инвариант «отклонение не меняет счётчик».
- Прочие взаимодействия (Вулкан плавит Ледяной, Болото затапливает) — Feature run/dice-types; здесь запреты зачарований и Айсберг.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: окно ENCHANT, наложение/замена (здесь — gate запретов).
- Story 004: тик Поджигания (здесь — тушение Айсбергом при наложении).
- Feature dice-types: счётчик Ледяного 3, таяние от огня/Вулкана, выведение.
- Feature run: локация Айсберг (д6 урона холодом в начале хода), затопление Болотом.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: заморозка Ледяного
  - Given: Ледяной кубик iceCounter=3; ENCHANT frozen
  - When: ENCHANT
  - Then: reject с русской причиной; RunState не изменён (iceCounter=3, enchant=null); окно Мага не расходовано
  - Edge cases: мутация «заморозка Ледяного проходит» → тест падает

- **AC-2**: поджигание Ледяного E20
  - Given: Ледяной кубик iceCounter=2; ENCHANT burning
  - When: ENCHANT
  - Then: reject; iceCounter=2 (не изменился); окно не расходовано
  - Edge cases: мутация «счётчик уменьшился» → тест падает

- **AC-3**: Айсберг E7
  - Given: локация iceberg; горящие кубики на столе; ENCHANT frozen на кость
  - When: ENCHANT frozen
  - Then: горящие кубики тухнут сразу (burning→null); ENCHANT burning в Айсберге → не срабатывает
  - Edge cases: Оледенение вне Айсберга не тушит другие кости; мутация «Поджигание в Айсберге срабатывает» → тест падает

- **AC-4**: reject без изменений
  - Given: нелегальное ENCHANT (Ледяной/Айсберг)
  - When: reduce
  - Then: state referentially equal; RNG/журнал не меняются; причина русская
  - Edge cases: несколько отклонений подряд — state не меняется; мутация «логировать reject» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/ice_iceberg.test.ts` — 28 тестов, все проходят (AC-1..4 + чистота/детерминизм + изоляция/hardcode guard enchantment.ts/reducer.ts + 7 мутационных проверок чувствительности с откатом os.tmpdir: заморозка Ледяного проходит / поджигание Ледяного проходит / Айсберг не тушит / счётчик меняется при отклонении / Поджигание в Айсберге срабатывает / тушение вне Айсберга / логировать reject)

**Verification (2026-11-24)**:
- `npm run typecheck` — зелёный
- `npm run test:engine` — 984/984 (41 файл), включая reducer_contract/mage_window/mage_multiplier/burn_tick/electrify_blood/registry_pipeline/golden_run/engine_isolation/hardcode guard (golden-snapshot не менялся)
- `npm run test:game` — 987/987 (42 файла); 959 существующих тестов не сломаны

**Implementation**:
- `src/engine/src/classes/enchantment.ts` — `enchantRejection(die, enchant, location)` расширен третьим параметром `location: LocationId | null` (локация текущего боя либо null): Поджигание в Айсберге → reject «Поджигание в Айсберге не срабатывает (§8.4, E7)»; запреты Ледяного frozen/burning (§6.3/E20) и затопленной (§8.4) сохранены дословно. Новых runtime-импортов нет (LocationId — type-импорт core/state).
- `src/engine/src/core/reducer.ts` — обработчик ENCHANT: gate передаёт `state.battle?.location ?? null`; при легальном ENCHANT frozen в Айсберге горящие кости стола тухнут сразу (`clearEnchantment`: burning → null, enchantOwner → null; незатронутые кости сохраняют ссылку). Импорт `clearEnchantment` добавлен в существующий импорт classes/enchantment (новых модулей в графе нет — dep-list мутант-загрузчиков соседних тестов не менялся).
- `tests/unit/engine/mage_window.test.ts` — миграция вызывающего: 7 прямых вызовов `enchantRejection` дополнены третьим аргументом `null` (поведение/ассерты не менялись).
- `src/engine/src/core/state.ts`, `core/action.ts`, `data/registry.ts`, `classes/burn.ts`, `classes/electrify-blood.ts`, `classes/enchant-transition.ts` — НЕ менялись.

**Deviations / вынужденные сопутствующие правки**:
- Контракт `enchantRejection` расширен обязательным параметром `location` (чистый cutover без shim): единственный продуктовый вызывающий — reducer ENCHANT; тестовый вызывающий mage_window мигрирован (7 вызовов, аргумент `null` — боя нет, прежние причины сохранены).
- Мутант-загрузчик ice_iceberg.test.ts: мутации gate enchantment.ts проверяются через `reduce` (мутант enchantment подставляется в граф зависимостей reducer-мутанта вторым параметром загрузчика); dep-list идентичен burn_tick (включая classes/burn). Чужие загрузчики не редактировались.

**Status**: [x] Created and passing (2026-11-24)

---

## Dependencies

- Depends on: Story 002 (окно ENCHANT/gate), Foundation engine-core 005 (DieInstance.type/iceCounter) must be DONE
- Unlocks: Story 008 (Пустыня и Маг)