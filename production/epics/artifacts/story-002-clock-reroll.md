# Story 002: Часы E8: перехват сгорания, заряд за бой, = REROLL

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: Часы (E8) — при броске без зачётных граней предлагают переброс вместо сгорания, идентичный REROLL (исходы §3.4 п.2, сброс зачарований переброшенных костей); повтор в том же бою отклонён, новый бой восстанавливает заряд)
**Requirement**: `TR-artifacts-003`, `TR-artifacts-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 (ревизия 2026-11-20)
**ADR Decision Summary**: CLOCK_REROLL — тип union (есть), гейт `clockRerollGate` в policy (позиция сгорания + бой + `charges.clockRerollUsed=false` + владение Часами), перехват ДО applyBurnout; семантика = REROLL §3.4 п.2 (R4: три исхода, незачётные без Каменного/затопленных, снятие зачарований, playerRolls) — реализовано turn-machine-008 (Complete); заряды сбрасываются с новым BattleState.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Story верифицирует/доводит artifacts-сторону: предикат `clockAvailable(state)` как единый источник для gate/legalActions/suggestions + сквозные тесты заряда.

**Control Manifest Rules (this layer)**:
- Required: 0 зачётных; 1/бой; = REROLL; сброс нового боя.
- Forbidden: Часы при наличии зачётных; второй перехват в бою; «бесплатный» состав с Каменным.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §3.5/§10, scoped to this story:*

- [ ] AC-1: Позиция сгорания (после классификации EVALUATE_ROLL при 0 зачётных) + владение Часами активного персонажа + `!clockRerollUsed` → CLOCK_REROLL легален и предложен (suggestions содержит Часы); иначе reject с русской причиной (turn-machine-008 гейты — регрессия).
- [ ] AC-2: Исполнение идентично REROLL: исходы §3.4 п.2 (R4) по сидy, зачарования переброшенных костей сброшены, playerRolls потреблён, Каменный/затопленные вне состава; фаза/банк — по правилам REROLL.
- [ ] AC-3: Заряд: второй CLOCK_REROLL в том же бою → rejected (причина «использованы»); `clockRerollUsed` сериализуем; новый бой (следующий боевой узел) — флаг false.
- [ ] AC-4: Отказ от Часов (игрок завершает ход → сгорание) не блокирует ничего; сгорание исполняется общими правилами (§3.5).

---

## Implementation Notes

*Derived from ADR-0002 + turn-machine-008 (Complete):*

- `src/engine/src/artifacts/clock.ts`: `clockAvailable(state): boolean` (владение+бой+позиция+заряд) — единый предикат для policy-gate и suggestions (паттерн obligationRejection, policy.ts уже ссылается: «clockRerollGate/suggestions наполнены story-008» — проверить полноту: владение по inventory активного).
- Заряд-сброс: `BattleState.charges` создаётся при новом бое (run/turn) — тест сквозняком.
- Основная работа — верификация поведения + предикат-обобщение; кодовая правка точечная.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-machine-008: исполнение перехвата (Complete).
- Story 003/004: Карандаш/Удочка (соседние заряды).
- UI — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: гейт
  - Given: после EVALUATE_ROLL 0 зачётных; c-active с clock / без clock
  - When: CLOCK_REROLL + legalActions + suggestions
  - Then: с часами — легально + предложение «Часы: переброс вместо сгорания…»; без — reject с причиной; при 1 зачётной — reject (регрессия policy.ts:354)
  - Edge cases: не боевая фаза → reject (story-363 причина)

- **AC-2**: = REROLL
  - Given: fixed playerRolls; незачётные [d1,d2] + зачарования burning на d1; Каменный d3 незачётный
  - When: CLOCK_REROLL
  - Then: d1/d2 переброшены (исход R4 по граням), enchant d1 снят, d3 не брошен; банк/фаза как при REROLL
  - Edge cases: мутация «двигает world-поток» → падает (playerRolls только)

- **AC-3**: заряд
  - Given: CLOCK_REROLL применён; тот же бой: ещё одна позиция сгорания
  - When: CLOCK_REROLL
  - Then: rejected «использованы один раз за бой (§3.5, E8)»; serialize сохраняет; новый бой — снова легален
  - Edge cases: «новый бой» — следующий боевой узел (run) — deep-assert charges

- **AC-4**: отказ
  - Given: позиция сгорания, Часы не применены
  - When: подтверждение/завершение → applyBurnout
  - Then: сгорание по §3.5 (закреп→урон, банк 0); clock-заряд не израсходован? — нет: отказ не расходует (не использованы) — assert false; конец хода
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/clock-charge.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: turn-machine-008 (Complete); story 001? — нет (независима)
- Unlocks: Story 008
