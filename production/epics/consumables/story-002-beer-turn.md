# Story 002: Пиво E18: per-персонаж 1 ход, ×2 временной группой, не стакается

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: Пиво меняет только канонический этап compute_damage в течение своего хода и только у использовавшего; при записи общего банка чужие модификаторы Пива не применяются; банк и отдельные мгновенные эффекты не умножаются; после границы хода множитель исчезает; повторное Пиво не стакается)
**Requirement**: `TR-consumables-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007 (ревизия 2026-11-20) + ADR-0002
**ADR Decision Summary**: Пиво — временная группа порядка E4; compute-damage принимает `ctx.beerCharacters` (поле есть; сборщик buildDamageContext инициализирует undefined — наполнение consumables-владеющим кодом); `beer_multiplier` — реестр; множитель — к урону записанной комбинации, не к очкам банка.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. «У того, кто использовал» (E18): состояние per-персонаж (beerActive на персонаже), при RECORD общего банка любого персонажа учитывается пиво записи, не чужие.

**Control Manifest Rules (this layer)**:
- Required: 1 ход; не стакается; этап временных множителей.
- Forbidden: умножение мгновенных эффектов (Оледенение/Рыцарь E6-специфика — Рыцарь ×все множителями, пиво входит как временной — см. ADR-0007 E6: «полная сумма разбивки × все множители»; банк не меняется).
- Guardrail: computeDamage ≤ 5 мс.

---

## Acceptance Criteria

*From GDD + RULES.md §11 (E18), scoped to this story:*

- [ ] AC-1: После `USE_CONSUMABLE beer` владельцем: флаг `beerActive` (персонаж, до конца его хода); RECORD активного с флагом → урон комбинации ×beer_multiplier (2) на этапе временных множителей; сумма/очки банка неизменны; мгновенные эффекты (зачарования/Ледяной/Магмовый/Обсидиановый/Стеклянный? — ситуативные кубики ×2 стаки — их own-механика, пиво на них не наслаивается повторно: проверить порядок E4 «пассивные→временные→ситуативные»: пиво — временной множитель банка-записи, ситуативные кубики — своя группа; величина мгновенного урона Стеклянного НЕ удваивается пивом, кроме как через базу? — по §4 пиво — множитель урона записанной комбинации; мгновенные эффекты перечислены отдельно и не умножаются (manifest: «не умножать мгновенные эффекты (кроме Рыцаря E6)»)).
- [ ] AC-2: Граница: конец хода владельца → флаг снят; следующий ход без повторного пива — ×1.
- [ ] AC-3: Нестакуемость: второе пиво в том же ходу — множитель не ×4 (один активныйbeer-флаг; счётчик подряд-пив для 004 растёт).
- [ ] AC-4: Чужое пиво: c2 с активным пивом, запись c1 (без пива) → ×2 не применяется; `beerCharacters` контекста = только владельцы с флагом на момент записи, эффект — у записи своего владельца (при общей банке — запись делает активный).
- [ ] AC-5: Превью отражает пиво симметрично факту (одна сборка контекста, Complete-контракт).

---

## Implementation Notes

*Derived from ADR-0007/0002 + compute-damage 439/633 (поле готово):*

- Состояние: `CharacterState` (или BattleState-пер-персонаж словарь) `beerActive: boolean` + `beerCountThisBattle` (для 004); сериализуемо; сброс — конец хода активного (turn endTurnChain хук / advanceTurn), счётчик — новый бой.
- `buildDamageContext`: заполнить `beerCharacters` из флагов (сейчас undefined — доводка этой story).
- Effect dispatch use-consumable: beer → установка флага (валидация владельца — 001).
- Стеклянный/Обсидиановый — ситуативная группа, пиво их мгновенный урон не трогает (manifest forbidden) — мутационный тест.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 003: этаж-флаг и Кетамин-взаимодействия.
- Story 004: «В говно».
- Story 008: сквозной replay.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: ×2 этап
  - Given: c1 пил пиво; банк 105 (сет 100 + 5); враг обычный
  - When: RECORD
  - Then: урон = база ×2 (пиво) на временном этапе; банк до обнуления 105 (очки не изменены); мгновенные зачарований-событии ×2 не получили
  - Edge cases: Стеклянный-мгновенный 200 остаётся 200 (своя ×2); Рыцарь E6 включает пиво (полная сумма ×все множители) — регрессия damage-006

- **AC-2**: граница хода
  - Given: пиво; конец хода (endTurnChain завершён)
  - When: следующий ход RECORD без пива
  - Then: ×1; флаг снят ровно на границе
  - Edge cases: LOCK/сгорание не «сбрасывают раньше времени» в том же ходу

- **AC-3**: нестакинг
  - Given: пиво в ходу
  - When: USE beer повторно в том же ходу
  - Then: множитель остаётся ×2 (не ×4); списание второго — происходит (расходник) + счётчик 004 растёт
  - Edge cases: мутация «×4» → падает

- **AC-4**: владелец
  - Given: c1 beerActive, c2 нет; ход c2, RECORD
  - When: урон
  - Then: ×1 (чужой флаг не применяется); c1beerActive до своего хода не влияет
  - Edge cases: beerCharacters=[c1] в контексте хода c2 не даёт ×2 записи c2 (таргетинг по активному)

- **AC-5**: превью
  - Given: пиво активно
  - When: previewDamage
  - Then: удвоенное значение = факту RECORD
  - Edge cases: Пустыня скрытие не ломает (проецируется)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/beer-turn.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 001; damage-001/002 (контекст, Complete)
- Unlocks: Stories 003, 004, 008
