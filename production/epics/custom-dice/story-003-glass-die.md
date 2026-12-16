# Story 003: Стеклянный E4: ×2 стаки, порядок урон→банк→разрушение, примеры канона

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3.5 ч (L)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: Стеклянный — ×2 к очкам своей комбинации мгновенно, урон наносится; при участии двух кубиков (Стеклянных/Обсидиановых) множители стакаются ×2×2; комбинация наносит урон, после чего обновляется банк, и только после этого кубик ломается и исчезает со стола; примеры: 1,1,1,5,2 одна 1 — Стеклянный → мгновенно 200, банк 205; две 1 — Стеклянные → 400, банк 405)
**Requirements**: `TR-custom-dice-003`, `TR-custom-dice-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007 (ревизия) + manifest Core «суб-порядок §3.2: Стеклянный/Обсидиановый (урон→банк→разрушение)»
**ADR Decision Summary**: ситуативная группа E4 (пассивные→временные→ситуативные); `ctx.multiplierDice` (id стеклянных/обсидиановых) — сборка контекста; мгновенный урон отдельным экземпляром через immunity/vulnerability/ghost (damage-009 Complete); `situational_die_multiplier`=2 — реестр.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. turn-004 EVALUATE_ROLL уже вызывает суб-порядок (Complete) — здесь наполнение dice-types-владельца + примеры канона числами.

**Control Manifest Rules (this layer)**:
- Required: величина = очки своей комбинации ×2 (ситуативно), стаки; порядок урон→банк→разрушение; тип наследуется комбинацией (damage-004).
- Forbidden: множитель к банку; разрушение до урона; участие без фактического (незачётный остаток — нет).
- Guardrail: ≤ 5 мс.

---

## Acceptance Criteria

*From GDD + RULES.md §4/§12 (E4), scoped to this story:*

- [ ] AC-1: EVALUATE_ROLL с glass в составе учтённой комбинации: отдельное мгновенное событие урона = очки своей комбинации ×2 (×1 на вторую glass-кость в той же группе → ×2×2=×4; стек считается по числу множитель-кубиков в экземпляре).
- [ ] AC-2: Порядок: урон применён (HP врага изменился) → банк обновлён (очки добавлены) → кубик сломан/исключён со стола; на другой RECORD не переносится (разовое разрушение).
- [ ] AC-3: Примеры канона числами: фикстура 1,1,1,5,2 с d1=glass → мгновенно 200 (сет 100×2), банк 205; с d1,d2=glass (обе в сете) → 400, банк 405.
- [ ] AC-4: Не участвует (незачётный остаток, либо кость вне учтённого экземпляра) — множителя и разрушения нет.
- [ ] AC-5: Журнал: событие мгновенного урона + разрушения (русские), replay идентичен; в Пустыне величина скрыта до раскрытия (visibility-кросс).

---

## Implementation Notes

*Derived from ADR-0007 + compute-damage multiplierDice (контракт есть, 187):*

- Сборщик контекста: `multiplierDice` ← стол (type ∈ {glass, obsidian}) ∩ участвующие; dice-types экспортирует `multiplierDiceIds(state)`.
- Разрушение: удаление экземпляра в конце перехода EVALUATE_ROLL после урона/банка (sub-order в applyEvaluateRoll — turn-004 точка вызова; владелец правила — dice-types-функция).
- Стаки: compute-damage уже «ситуативные ×2 по числу кубиков» — проверить ×2×2 (не ×4-константа; произведение множителей группы).
- Слот освобождён → refill (story 009).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 004: Обсидиановый (раскол).
- Story 009: восполнение руки.
- damage-эпик: конвейер (Complete).
- RECORD-банк — turn (Complete).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: ×2/×4
  - Given: сет из единиц (100): 1 glass; затем 2 glass в сете
  - When: EVALUATE_ROLL
  - Then: мгновенный урон 200 / 400 (стаки); банк — +100 очков (без ×2)
  - Edge cases: glass в стрите (125) → 250; смешанный сет+одиночная 5 (glass на 5) → только одиночная ×2=10, сет 100

- **AC-2**: порядок
  - Given: враг hp 150; сеть 100 glass; банк 0
  - When: EVALUATE_ROLL
  - Then: снапшоты последовательности: hp 150→−50 (урон 200), банк 0→100, glass удалён; в финальном state все три факта; разрушение не «до» (иначе порядок событий журнала/снимков расходится — тест по intermediate-эмуляции/журналу)
  - Edge cases: смерть врага от мгновенного урона до RECORD — сгорание/запись по общим правилам (банк ещё есть)

- **AC-3**: канон-примеры
  - Given: §12 примеры точно (1,1,1,5,2; glass позиции варьируются)
  - When: прогон
  - Then: 200/205; 400/405
  - Edge cases: мутация «банк ×2» → 210? нет: 405 assert ловит

- **AC-4**: без участия
  - Given: glass на грани 3 (незачётный)
  - When: EVALUATE_ROLL
  - Then: без события урона; glass НЕ сломан (на столе до сброса/конца боя — разрушение только от участия)
  - Edge cases: затем тот же glass участвует в другом броске — сработает

- **AC-5**: журнал/replay
  - Given: прогон
  - When: replay
  - Then: события/хеш равны
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/glass-die.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 002; turn-004/damage-004/006 (Complete)
- Unlocks: Story 009, 010
