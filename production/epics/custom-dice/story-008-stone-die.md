# Story 008: Каменный E2: зачёт, слот до конца боя, запрет переворотов, следующий ход

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: Каменный не переворачивается, идёт в зачёт при каждом броске, остаётся в слоте до конца боя; при обязательном перебросе всей руки остаётся той же гранью до ЗАПИСИ, переброс возможен только на следующий ход (E2); Жвачка/Мошенник/выбор грани не могут перевернуть его вопреки прямому запрету §12; затопленный в Болоте не вытягивается Удочкой — кросс)
**Requirement**: `TR-custom-dice-002` (идентичность/рука; E2-сторона — кросс с turn-machine-006, Complete)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002
**ADR Decision Summary**: Каменный в исключении перебросов (turn-002/006 Complete: состав rollPolicy без него, RECORD сохраняет слот/грань); «сброс стола при RECORD сохраняет Каменного». Здесь — заверение всех каналов переворота (REROLL-состав, GUM_FACE, CHEAT_FACE, FISHING_ROD-источник врага — Каменный врага тоже исключён) + «переброс только на следующий ход».

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. turn-machine-002 (story Complete) покрывает REROLL/RECORD — dice-types владеет предикатом `isStoneLocked`, потребителем которого являются все окна выбора.

**Control Manifest Rules (this layer)**:
- Required: зачёт каждый бросок; слот до конца боя; запрет переворота.
- Forbidden: Жвачка/Мошенник/Удочка-источник на Каменном; «сброс на нулевую руку» (затопленный Каменный — не вытягивается, E2).
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §12/§3.3 (E2), scoped to this story:*

- [ ] AC-1: Каменный на столе идёт в зачёт каждого броска (состав/оценка включают его грань всегда), слот занят до конца боя (RECORD/сброс стола — остаётся тем же экземпляром/гранью).
- [ ] AC-2: Обязательный переброс всей руки (Дубль/подтверждение): Каменный остаётся той же гранью вне состава; «перебросить его» возможно только на следующий ход (следующий REROLL-цикл/ход — по общим правилам, грань та же, пока не завершён ход ЗАПИСАТЬ? — формулировка §3.3/§12: «не участвует в перебросах текущего хода; перебросить можно только на следующий ход» — тест фиксирует: два хода подряд без RECORD — на втором броске состав может включать Каменный? — нет: «идёт в зачёт каждый раз, когда игрок бросает кости»; «остаётся в слоте до конца боя». Переброс Каменного = смена грани — только с следующего хода. Тест на «грань не меняется в REROLL/CLOCK текущего хода» + «следующий ход — может быть сброшен» (если реализуемо составом).
- [ ] AC-3: GUM_FACE/CHEAT_FACE на Каменный → rejected (§12 прямой запрет; d-005 AC-4 кросс).
- [ ] AC-4: FISHING_ROD: источник «Каменный» невозможен (история — только д6 врага; вражеский Каменный — структурно вне), target-чужой/свой stone при замене грани — замена разрешена (это замена грани своего кубика — Удочка меняет грань любого своего; «нельзя перевернуть» про броски игрока? — Удочка §10: «заменить грань одного своего кубика» — Каменный своего? GDD: «Удочка взаимодействует только с кубиками д6, кроме Каменного и временных» — значит target stone — reject; артефакт-владение run-004/d-001: зафиксировать reject target=stone).
- [ ] AC-5: Затопленный в Болоте Каменный: FISHING_ROD{source:'swamp'} → rejected (E2; run-007); сам flooded stone — вне состава (run-007).

---

## Implementation Notes

*Derived from ADR-0002 + turn-002 (Complete):*

- Единый предикат `isStoneLocked(state, dieId)` в dice-модуле; потребители: REROLL-состав (существует), GUM/CHEAT/FISHING_ROD-гейты (правки в соответствующих обработчиках/предикатах — минимальные диффы с регрессией turn-002/gum/cheat/rod-тестов).
- «Зачёт каждый бросок» — assert в фикстуре: REROLL без него; score всегда включает.
- Следующий ход: состав rollPolicy после endTurnChain — Каменный остаётся; смена грани — только при явном перебросе разрешённым каналом (проверить реализацию turn-002 semantics, при расхождении — правка/эскалация).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-machine-002/006: обязательные перебросы/RECORD (Complete).
- run-007: затопление (источник swamp).
- artifacts-004: полная механика Удочки.
- Болото-возврат stone — там же.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: зачёт/слот
  - Given: стол [stone(6), x4]
  - When: ROLL; EVALUATE_ROLL; RECORD; следующий бросок
  - Then: stone в разбивке всегда (6 — незачётная грань, но экземпляр учтён как кость руки); после RECORD слот/граня 6 сохранены; стол сброса его не трогает
  - Edge cases: конец боя — очищается (обычный стол)

- **AC-2**: переброс-исключение
  - Given: Дубл (2 одинаковые незачётные не-stone) + stone; «Перебросить все»
  - When: REROLL
  - Then: stone не в составе (та же 6); остальные сброшены; второй ход — аналогично до явного «следующий ход» правила (assert грань стабильна всю текущую серию бросков хода)
  - Edge cases: CLOCK_REROLL — stone вне (состав незачётных без него, turn-008 контракт)

- **AC-3**: окна-запреты
  - Given: GUM armed; CHEAT-заряд; stone на столе
  - When: GUM_FACE(stone, 3); CHEAT_FACE(stone, 5)
  - Then: оба rejected «§12, E2»; ресурсы не израсходованы; state referentially equal
  - Edge cases: обычный кубик — проходит

- **AC-4**: Удочка
  - Given: история врага (без stone); FISHING_ROD target=свой stone
  - When: reduce
  - Then: rejected (Удочка не про Каменные); normal-target — проходит
  - Edge cases: вражеский stone structurally вне истории (run-004)

- **AC-5**: болото
  - Given: stone flooded (run-007 фикстура)
  - When: FISHING_ROD{source:'swamp'} на него
  - Then: rejected E2; other flooded glass — принимается (контраст)
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/stone-die.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 002; turn-002/006 (Complete)
- Unlocks: Stories 005(d-005 cross)/010
