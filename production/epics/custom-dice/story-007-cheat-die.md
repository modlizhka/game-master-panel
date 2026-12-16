# Story 007: Кубик мошенника E9: CHEAT_FACE после броска, 1/бой, зачарование сохранено

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: Кубик мошенника (E9) открывает выбор грани после броска, применяет её к обычной оценке, будто так и выпало, не сбрасывает зачарование и расходует ресурс боя; повторное использование отклоняется)
**Requirement**: `TR-custom-dice-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002
**ADR Decision Summary**: CHEAT_FACE {die, face} — тип union, фаза 'accepted' (окно после принятия до оценки — сосуществует с ENCHANT/GM_OVERRIDE/FISHING_ROD); каркасный reducer меняет грань + инвалидирует оверрайд (Complete-контракт story-003 scoring); «полная механика (заряды, зачарование не сбрасывается E9) — Feature dice-types».

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Заряд `charges.cheatFaceUsed` — схема Complete.

**Control Manifest Rules (this layer)**:
- Required: окно после броска; 1/бой; enchant сохранён; «будто так и выпало».
- Forbidden: сброс зачарования (контраст Жвачке/Удочке); выбор вне окна; дубль заряда.
- Guardrail: не потребляет RNG.

---

## Acceptance Criteria

*From GDD + RULES.md §12 (E9), scoped to this story:*

- [ ] AC-1: CHEAT_FACE на свой cheat-кубик в фазе 'accepted' + `!cheatFaceUsed` + владение: face := выбранное (1..6 валидно); `charges.cheatFaceUsed=true`; зачарование кубика сохранено (enchant/enchantOwner не тронуты).
- [ ] AC-2: Оценка: §3.2 по фактическим граням (эффект «как изначально выпало»): разбивка/банк/обязательства (§3.3 классификация) используют новую грань; GM_OVERRIDE инвалидирован (регрессия).
- [ ] AC-3: Повтор в том же бою → rejected («один раз за бой»); новый бой — заряд восстановлен; вне окна (roll/choice/чужой кубик/не-cheat тип) — rejected.
- [ ] AC-4: Выбор не двигает rng-потоки; сериализуем; replay идентичен.

---

## Implementation Notes

*Derived from ADR-0002 + каркас reducer (1878–1890):*

- Доработать applyCheatFace (или dice/cheat.ts): гейты (фаза 'accepted' — уже LEGAL_PHASES; владение/тип/заряд), сохранение enchant (каркас replaceFaceInvalidating — проверить: не сбрасывает ли он зачарование; для CHEAT — НЕ должен, для FISHING_ROD — должен), расход заряда.
- Валидация face: 1..6 (тип Face — структурно; вне — reject).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- d-005 Жвачка-контраст (до броска, сбрасывает).
- artifacts-004 Удочка (замена + сброс + необратимость).
- UI-окошко — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: применение
  - Given: cheat-кубик d4 (face 2, enchant burning, owner active); accepted
  - When: CHEAT_FACE{d4, 5}
  - Then: d4.face=5; burning/enchantOwner сохранены; cheatFaceUsed=true; журнал; rng bit-identical
  - Edge cases: face 7 → rejected; чужой/normal-кубик → rejected

- **AC-2**: оценка «как выпало»
  - Given: AC-1; остальные кости 1,1,1,3
  - When: EVALUATE_ROLL
  - Then: фактические грани 1,1,1,3,5: сет из единиц 100 + одиночная 5 → банк 105; Burning-тик R8 с сохранённым зачарованием (контраст: при REROLL оно снялось бы); обязательства по фактическому составу
  - Edge cases: оверрайд инвалидирован (регрессия scoring-007)

- **AC-3**: заряд/окно
  - Given: повтор CHEAT_FACE в бою; фаза 'choice'; новый бой
  - When: reduce
  - Then: первые два rejected (причины: заряд/фаза); в новом бою — легален
  - Edge cases: charges сериализуемы

- **AC-4**: replay
  - Given: лог
  - When: replay
  - Then: равны
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/cheat-die.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 002; turn-004 (окно/оценка, Complete)
- Unlocks: Story 010
