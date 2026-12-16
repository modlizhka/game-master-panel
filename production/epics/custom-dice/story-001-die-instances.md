# Story 001: Экземпляры и рука: замена обычной кости своей, идентичность, tables.dice_types

> **Epic**: Feature — Custom Dice
> **Status**: Complete
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: замена обычной кости на личную нестандартную сохраняет размер руки `dice_count`, владельца и идентичность экземпляра; чужой кубик не может быть выбран без канонического действия; полный перечень полей экземпляра §2)
**Requirements**: `TR-custom-dice-001`, `TR-custom-dice-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008 + ADR-0002
**ADR Decision Summary**: `DieInstance` (face/type/owner/enchant/enchantOwner/iceCounter/flooded/temporary) — схема Complete; `dice_count`=5 — реестр; замена — свойство «принадлежность слота»: владелец при взятии костей подставляет свой нестандартный вместо обычного (состав руки), identity — id сохраняется при мутациях (превращение — не новый кубик).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Выбор костей — rollPolicy/состав броска (turn, Complete); здесь — модель руки/владельца и предикаты типов.

**Prerequisite (data-driven gap)**: счётчик Ледяного (3) и вероятность раскола
(1/6) не имеют отдельного числового адреса (§12). Добавить
`tables.dice_types` (derived_from «design/RULES.md §12», вариант A):
`{ice_rolls: 3, obsidian_split_chance_denominator: 6}` — obsidian_split_multiplier=6
(урон раскола) уже в constants; не дублировать; + тип Registry + генератор +
`registry_tables_sync`. Канон НЕ редактируется.

**Control Manifest Rules (this layer)**:
- Required: dice_count рука; экземпляры с полным набором полей; идентичность при мутациях.
- Forbidden: чужой кубик в руке без действия; дублирующий экземпляр при мутации.
- Guardrail: сериализуемость.

---

## Acceptance Criteria

*From GDD + RULES.md §12/§2, scoped to this story:*

- [x] AC-1: Рука игрока: 5 позиций (dice_count), обычные взаимозаменяемы; замена позиции личным нестандартным (inventory die) → стол броска из 5 экземпляров (4 normal + 1 type), owner/identичность сохранены.
- [x] AC-2: Чужой кубик (не из inventory активного) недопустим (структурно + reject-путь канонических действий).
- [x] AC-3: Экземпляр несёт: face, тип, владельца, зачарование (+enchantOwner), iceCounter (только Ледяной — 3 из реестра; остальные — 0/не значим), flooded, temporary; зачётность — не поле (выводится isScoringFace) — схема-контракт с регрессией.
- [x] AC-4: Мутации типа (d-006 Магмовый→Обсидиановый, artifacts превращение) сохраняют id/владельца; «второй кубик» не появляется (deep-assert стола).
- [x] AC-5: `tables.dice_types` в реестре с derived_from; CI-сверка; ice_rolls=3 адресует счётчик.

---

## Implementation Notes

*Derived from ADR-0008/0002 + state-схема (Complete):*

- `src/engine/src/dice/types.ts`: `initIceCounter(type, registry)`, предикаты `isCustomType/isRegular`, `swapDieIntoHand(state, position, itemId)`-контракт для состава броска (turn-ролик).
- Инициализация iceCounter при взятии Ледяного (не при выдаче предмета) — 3 из реестра; при превращении (магма→обсидиан) счётчик не создаётся.
- Тесты идентичности: фикстура стола → мутация типа → assert.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Эффекты типов (003–008).
- Выдача dice в rewards (001-эпика rewards).
- Удочка-превращение — artifacts-004 (контракт идентичности здесь).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: замена руки
  - Given: c1 с glass_die; взятие костей
  - When: состав броска
  - Then: 5 экземпляров (dice_count), glass с owner=c1, id стабилен между рероллами того же слота
  - Edge cases: замена без предмета → reject

- **AC-2**: чужой
  - Given: ice_die у c2
  - When: рука c1
  - Then: недоступен; deep-assert inventory c2
  - Edge cases: мёртвый владелец — недоступен (не бросает)

- **AC-3**: поля экземпляра
  - Given: Ледяной с enchant (Маг-владелец), затопленный, временный dart
  - When: сериализация
  - Then: все поля в JSON; зачётность отсутствует как поле (isScoringFace — функция)
  - Edge cases: iceCounter=3 (реестр) при взятии; normal — 0

- **AC-4**: идентичность при мутации
  - Given: magma id=d7 owner=c1, enchant frozen
  - When: превращение (d-006)
  - Then: тот же id/owner; стол не вырос; type=obsidian
  - Edge cases: превращение Удочкой → normal (artifacts-004) — тот же id

- **AC-5**: реестр
  - Given: tables.dice_types
  - When: registry_tables_sync
  - Then: 3/6 сверены §12; мутация копии → падает
  - Edge cases: split_multiplier=6 (constants) ≠ знаменатель шанса — разные адреса (без дублей)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/die_instances.test.ts` + расширение `registry_tables_sync.test.ts` — существуют и проходят

**Status**: [x] Created and passing (2026-12-13)

**Verification (2026-12-13)**:
- `npx vitest run --project engine tests/unit/engine/die_instances.test.ts` — 22/22 (AC-1..5 + 5 мутационных проверок с откатом os.tmpdir)
- `npm run typecheck` — зелёный
- `npm run test:engine` — 1529/1529 (58 файлов); `npm run test:game` — 1532/1532 (59 файлов), registry_pipeline/registry_tables_sync зелёные без каскада; `node tests/agents/validate.mjs` — PASS

**Implementation**:
- `src/engine/src/dice/types.ts` — `swapDieIntoHand` (§12: замена — мутация экземпляра ТОГО ЖЕ слота через `table.map`, id/владелец/грань/зачарование сохранены, размер стола = dice_count; канонические русские reject-причины: персонаж мёртв/отсутствует, предмет не кубик §12, чужой кубик вне личного inventory, позиция вне усечённой руки, в слоте не обычный кубик), `initIceCounter` (ice — счётчик от вызывающего, иные типы 0), `isRegular`/`isCustomType`/`dieTypeForItem` (по items реестра), `handSlots`/`handDice` (рука — выводимое представление; §8.4/§11: затопленный/временный слот не занимает)
- `tests/unit/engine/die_instances.test.ts` — поведенческие AC-1..AC-5 + мутационная чувствительность: «добавление второго экземпляра» (рост стола + дубль id), «потеря владельца», «пропуск проверки inventory», «iceCounter не инициализируется», «замена нестандартной разрешена»
- AC-5 prerequisite `tables.dice_types` {ice_rolls: 3, obsidian_split_chance_denominator: 6} заведён владельцем реестра: `design/registry/entities.yaml:774` (derived_from §12, вариант A), `src/engine/src/data/registry.ts` регенерирован; сверка §12 + мутационная чувствительность — `tests/unit/engine/registry_tables_sync.test.ts` (dice_types, 2026-12-10). Дублей нет: `constants.obsidian_split_multiplier`=6 — отдельный канал урона
- Канон `design/RULES.md` не редактировался; числа data-driven (ADR-0008); сканеры изоляции/хардкода по `dice/types.ts` — 0 нарушений

**Regression fix (2026-12-13, красные 1/22)**: первопричина — некорректное ожидание мутационного теста, не код. Мутация `to: '[...state.table, swapped]'` добавляет копию экземпляра слота, сохраняя его id → у мутанта два `d3` (нарушение §12 «не создавать второй экземпляр»), а тест ожидал 1 («id не задублирован»). Исправлено усилением, не ослаблением: мутант — `table.length > dice_count` и дубль `d3` = 2; оригинал — `table.length === dice_count` и уникальность `d3` = 1. `swapDieIntoHand` не менялся.

**Deviations**:
- Имя файла теста `die_instances.test.ts` (подчёркивание — конвенция `tests/unit/engine/`), в шаблоне evidence было `die-instances`.
- `initIceCounter`/`swapDieIntoHand` принимают `iceRolls` параметром от вызывающего (turn-ролик читает `tables.dice_types`); литерал 3 в engine запрещён сканером хардкода — фикстура пинит каноническое 3.
- Выведение/восполнение усечённой руки E1 (refillHand) — story-009; здесь только инвариант замены и усечённое выводимое представление.

---

## Dependencies

- Depends on: Foundation engine/state/rng/registry (Complete); dice-scoring (Complete)
- Unlocks: Stories 002–010
