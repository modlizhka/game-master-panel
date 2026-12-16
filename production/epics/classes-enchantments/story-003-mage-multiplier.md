# Story 003: Множитель Мага §6.2 и повторные Маги E19

> **Epic**: Core — Classes & Enchantments
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/classes-enchantments.md` (AC: для каждого уровня Мага тест применяет соответствующий канонический множитель к урону и лечению зачарований, но не к соседнему урону банка; повторные Маги — зачарование второго Мага на той же кости заменяет прежнее, модификаторы нового зачарования принадлежат второму Магу E19)
**Requirement**: `TR-classes-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007: Порядок урона + ADR-0008: Registry-конфиг
**ADR Decision Summary**: Множитель прокачки Мага (§6.2: уровень 1 ×1.5, 2 ×2, 3 ×3, 4 ×4, 5 ×5) относится к урону и лечению всех его зачарований; не становится общим множителем банка или Рыцаря. Повторные Маги (E19): если другой Маг накладывает зачарование на тот же кубик, прежнее заменяется новым; модификаторы нового зачарования — того Мага, чьё зачарование наложено (enchantOwner). Шкалы data-driven (ADR-0008).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: множитель §6.2 к урону/лечению зачарований, не к банку/Рыцарю; модификаторы последнего Мага; шкала сверяется CI-тестом.

**Control Manifest Rules (this layer)**:
- Required: множитель Мага §6.2 к урону/лечению его зачарований; модификаторы последнего наложенного Мага (enchantOwner); шкала data-driven из реестра.
- Forbidden: множитель Мага как общий множитель банка/Рыцаря; хардкод шкалы §6.2; модификаторы прежнего Мага после замены.
- Guardrail: reduce ≤ 5 мс; computeDamage O(экземпляры).

**Prerequisite (data-driven gap)**: шкала множителя Мага §6.2 отсутствует в `registry.tables`. Эта story добавляет производную копию `tables.mage_multiplier` (derived_from «design/RULES.md §6.2», значения {1: 1.5, 2: 2, 3: 3, 4: 4, 5: 5}, уровень 0 = ×1) в entities.yaml + тип Registry + CI-сверку. Канон НЕ редактируется (ADR-0008 вариант A).

---

## Acceptance Criteria

*From GDD `design/gdd/classes-enchantments.md` + RULES.md §6.2 (E19), scoped to this story:*

- [x] AC-1: Для каждого уровня Мага 1–5 соответствующий канонический множитель (§6.2: ×1.5/×2/×3/×4/×5) применяется к урону и лечению всех его зачарований; уровень 0 = ×1 (базовый).
- [x] AC-2: Множитель Мага НЕ становится общим множителем банка или Рыцаря: соседний урон банка (запись) и мгновенный урон Рыцаря не умножаются множителем Мага.
- [x] AC-3: Повторные Маги (E19): зачарование второго Мага на той же кости заменяет прежнее; модификаторы нового зачарования принадлежат второму Магу (enchantOwner = второй Маг); окно каждого Мага после броска сохраняется.
- [x] AC-4: Множитель применяется по enchantOwner кости (Маг, чьё зачарование наложено), не по активному персонажу хода: зачарование Мага char-b, наложенное ранее, использует множитель char-b даже если ход char-a.
- [x] AC-5: Шкала §6.2 добавлена в реестр (`tables.mage_multiplier`, derived_from §6.2) и сверяется CI-тестом с каноном; локальных коэффициентов нет.

---

## Implementation Notes

*Derived from ADR-0007/0008 + RULES.md §6.2 (E19):*

- Множитель Мага — отдельный от множителей банка: применяется к instant-эффектам зачарований (Оледенение/Поджигание/Электризация) и лечению Магии крови по уровню enchantOwner. В computeDamage (damage-order-006) instant-эффект зачарования несёт множитель своего Мага; не входит в группы банка (пассивные/временные/ситуативные).
- enchantOwner (DieInstance, story 002): при наложении = активный Маг; при замене другим Магом = новый Маг. Множитель читается по enchantOwner.level (`registry.tables.mage_multiplier[level]`, уровень 0 = ×1).
- Шкала §6.2: добавить `tables.mage_multiplier` в entities.yaml (derived_from §6.2, дробный ×1.5) + тип Registry + генератор + CI-сверка registry_tables_sync. Дробные значения хранятся как есть (без округления).
- Повторные Маги: окно каждого Мага после броска сохраняется (повторы классов разрешены §5); зачарование общей кости заменяется последним наложенным. Бейдж владельца (UI) — Presentation; здесь enchantOwner в состоянии.
- Множитель не к банку/Рыцарю: тест записи банка и Рыцаря с активным Магом высокого уровня → не умножаются.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: окно ENCHANT, enchantOwner при наложении/замене.
- Story 005: Магия крови (лечение, цель E19) — множитель применяется здесь к лечению.
- Story damage-order-006: instant-эффекты без множителей банка (множитель Мага — отдельный).
- Story 001: шкала Рыцаря §6.1 (другая шкала).
- Бейдж владельца зачарования (UI) — Presentation TR-classes-004.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: множитель по уровням
  - Given: Маг уровня 1/2/3/4/5; Оледенение грань 4; Магия крови сумма 6
  - When: computeDamage (instant зачарования) / лечение
  - Then: урон 4×1.5=6 / 8 / 12 / 16 / 20; лечение 6×1.5=9 / 12 / 18 / 24 / 30; уровень 0 → ×1
  - Edge cases: дробный ×1.5 без округления; мутация «уровень 2 ×3» → тест падает

- **AC-2**: не к банку/Рыцарю
  - Given: Маг уровня 5 (×5) активен; запись банка 100; Рыцарь разбивка 100
  - When: computeDamage (запись/Рыцарь)
  - Then: банк 100 (не ×5); Рыцарь по своим множителям (не ×5 Мага); множитель Мага только к его зачарованиям
  - Edge cases: мутация «множитель Мага на банк» → тест падает

- **AC-3**: повторные Маги E19
  - Given: char-a (Маг ур.1) наложил Поджигание; char-b (Маг ур.3) накладывает на ту же кость
  - When: ENCHAR char-b (замена)
  - Then: зачарование заменено; enchantOwner=char-b; множитель ×3 (char-b), не ×1.5 (char-a); окно каждого Мага сохранено
  - Edge cases: мутация «модификаторы прежнего Мага» → тест падает

- **AC-4**: по enchantOwner
  - Given: зачарование Мага char-b (ур.2) на кости; ход char-a (не Маг)
  - When: тик Поджигания / запись
  - Then: множитель ×2 (char-b, enchantOwner), не по активному char-a
  - Edge cases: мутация «множитель по активному» → тест падает

- **AC-5**: data-driven шкала
  - Given: реестр tables.mage_multiplier (derived_from §6.2)
  - When: computeDamage; CI-сверка registry_tables_sync
  - Then: шкала адресуется реестром; сверка с каноном проходит; мутация канона без синхронизации → тест падает
  - Edge cases: мутация «зашить ×1.5» → hardcode-тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/mage_multiplier.test.ts` — 27 тестов, все проходят (AC-1..5 + 5 мутационных проверок чувствительности с откатом os.tmpdir: «ур2×3», «множитель на банк», «модификаторы прежнего Мага», «множитель по активному», «зашить ×1.5» → hardcode guard)
- CI: `tests/unit/engine/registry_tables_sync.test.ts` расширен mage_multiplier (парсинг §6.2 канона + сверка + мутация канона/копии без синхронизации → падение; 9 тестов)

**Verification (2026-11-24)**:
- `npm run typecheck` — зелёный
- `npm run test:engine` — 893/893 (38 файлов), включая engine_isolation/hardcode guard/compute_damage_core (34)/knight_instant (26)/mage_window (35)/golden_run (golden-snapshot не менялся)
- `npm run test:game` — 896/896 (39 файлов); registry_artifact_sync/registry_generator/registry_pipeline зелёные после регенерации

**Implementation**:
- `src/engine/src/damage/compute-damage.ts` — `mageMultiplier(owner)` (экспорт, §6.2 по уровню enchantOwner, не-Маг/неизвестный уровень → ×1); `InstantEffect.mageMultiplier?`; применение к instant-зачарованиям (burning/frozen/electrified) ДО конвейера §4, отдельный от групп банка; запись/Рыцарь/Ледяной/Магмовый/Обсидиановый/Дротик не умножаются
- `src/engine/src/classes/enchantment.ts` — `applyEnchantment` принимает `ownerState: CharacterState | null` (уровень для множителя); Оледенение несёт `mageMultiplier(ownerState)`; enchantOwner = owner (id), строка перезаписи сохранена дословно
- `src/engine/src/core/reducer.ts` — вызов `applyEnchantment` мигрирован: `ownerState` из партии по `state.active`
- `design/registry/entities.yaml` — `tables.mage_multiplier` (derived_from «design/RULES.md §6.2», {1:1.5,2:2,3:3,4:4,5:5}, уровень 0 = ×1 из notes); канон НЕ редактировался
- `tools/gen-registry.mjs` — `buildMageMultiplier` (материализация уровня 0 из notes, паттерн buildUpgrades); `src/engine/src/data/registry.ts` регенерирован (`mage_multiplier: {0:1,1:1.5,2:2,3:3,4:4,5:5}`)
- `tests/unit/engine/support/registry-hardcode-guard.ts` — allowlist структурного индекса `mage_multiplier[0]` (базовый уровень 0, file+pattern, как classes-001)

**Deviations / вынужденные сопутствующие правки**:
- Сигнатура `applyEnchantment` расширена параметром `ownerState` (уровень Мага для множителя §6.2); мигрированы все вызывающие: reducer (1) + mage_window.test.ts (6 вызовов, `state.party[0]` — Маг ур0 ×1, ожидаемые величины сохранены). Мутационные подстроки соседних тестов (compute-damage/enchantment/reducer) сохранены дословно.
- Множитель размещён в `compute-damage.ts` (не новый `classes/mage.ts`): модуль уже runtime-зависимость enchantment.ts и присутствует в dep-списках всех соседних mutant-loader'ов; новый import-edge в enchantment/reducer сломал бы чужие загрузчики мутантов (которые story не редактирует).
- Лечение Магии крови: множитель экспортирован и проверен таблично (6×множитель → 9/12/18/24/30); применение к HP персонажа — classes-005 (Out of Scope), здесь blood не создаёт урон по врагу.

**Status**: [x] Created and passing (2026-11-24)

---

## Dependencies

- Depends on: Story 002 (enchantOwner), Story 001 (паттерн шкалы реестра), damage-order-006 (instant) must be DONE
- Unlocks: Story 005 (множитель к лечению Магии крови)