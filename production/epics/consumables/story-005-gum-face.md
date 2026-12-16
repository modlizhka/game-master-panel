# Story 005: Жвачка E9: выбор до броска, как переброс, Каменный reject

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: Жвачка — окно выбора грани открывается до броска, зачарование выбранного кубика сбрасывается, результат учитывается как после переброса и влияет ровно на один бросок; следующий бросок не наследует эффект; попытка перевернуть Каменный кубик отклоняется)
**Requirement**: `TR-consumables-006`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002
**ADR Decision Summary**: `GUM_FACE {die, face}` — тип union, фаза 'roll' (до броска; LEGAL_PHASES Foundation, Complete); поведение-заглушка journal-only (reducer ~1912) — наполнение здесь; «выбор грани не разрешает нарушить атомарность обязательного физического ввода остальных костей» (GDD edge).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Взаимодействие с Каменным (E2) — dice-types владеет запретом переворота; здесь — интеграция reject; «учитывается как после переброса» = грань выбирается, зачарование сброшено (контраст Мошеннику E9, где окно после броска и зачарование сохраняется).

**Control Manifest Rules (this layer)**:
- Required: до броска; 1 бросок; сброс зачарования выбранного.
- Forbidden: Каменный (прямой запрет §12); перенос эффекта на следующий бросок; частичный физический ввод.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §11 (E9), scoped to this story:*

- [ ] AC-1: `GUM_FACE` легален: активный владел Жвачкой (USE_CONSUMABLE gum — активация окна со списанием предмета; выбор — отдельным действием GUM_FACE; эффект одноразовый: ровно на один ближайший бросок).
- [ ] AC-2: Выбранная грань применяется к обычному броску как «после переброса»: итоговая разбивка по фактическим граням (REROLL-семантика §3.4 п.2 без RNG для выбранной кости; остальные — обычный бросок); зачарование выбранного кубика сброшено (enchant/enchantOwner null).
- [ ] AC-3: Ровно один бросок: следующий бросок без новой Жвачки — без спец-окна (GUM_FACE rejected «эффект исчерпан»); активация не «зависает».
- [ ] AC-4: Каменный кубик: выбор/переворот rejected («Каменный нельзя перевернуть (§12)»), состояние/Жвачка не израсходованы (нет частичного расхода — атомарность отката).
- [ ] AC-5: Физический ввод: жвачка не превращает ENTER_FACES в частичный ввод; бросок остаётся атомарным полным составом.

---

## Implementation Notes

*Derived from ADR-0002 + d-008 (Каменный):*

- Флаг «gumArmed» (персонаж, до ближайшего броска) — состояние; USE gum → armed; GUM_FACE(die,face) в фазе 'roll' → применяет face к назначаемой кости броска (проект «виртуальный» pre-selected: face уходит в состав будущего ROLL как фиксированная грань, остальные — playerRolls; или в physically-entered — как предвыбранная допустимая). Реализация — единый механизм «выбор грани до броска» с scoring-контрактом (REROLL-семантика, §3.4 п.2 «как после переброса»); сверка с финальным поведением applyRoll.
- Сброс enchant выбранного — как REROLL (enchant-transition контракт, classes-007 Complete).
- Каменный: предикат `isStoneLocked(state, dieId)` (d-008) перед применением.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: списание (общий dispatch).
- d-007: Кубик мошенника (после броска, без сброса зачарования — контраст).
- d-008: запрет Каменного (владение предикатом).
- UI выбора грани — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: активация
  - Given: gum у активного, фаза 'roll'
  - When: USE gum → GUM_FACE
  - Then: предмет списан при активации; armed; выбор валиден
  - Edge cases: GUM без armed → reject; без предмета → reject

- **AC-2**: «как переброс»
  - Given: armed; выбор d1→5 (было enchant burning на d1)
  - When: ROLL
  - Then: d1.face=5 (зачётная), зачарование снято; остальные кости — обычные грани playerRolls; разбивка по факту
  - Edge cases: двойной выбор в одном броске (две GUM_FACE) → вторая rejected (1 кость/бросок? — канон: эффект на один бросок, кость одна; фиксация: один выбор за бросок)

- **AC-3**: один бросок
  - Given: armed использован; следующий ход
  - When: GUM_FACE
  - Then: rejected «Жвачка: эффект на один бросок исчерпан (§11)»; новая активация легальна с новым предметом
  - Edge cases: armed без броска (RECORD? — нет броска — armed висит до броска; конец хода — armed сгорает? зафиксировать: эффект до ближайшего броска; вне боя сброшен — поведение теста)

- **AC-4**: Каменный
  - Given: armed; стол/рука с Каменным
  - When: GUM_FACE(каменный)
  - Then: rejected (§12 E2); gum не израсходован ( armed остаётся); state referentially equal
  - Edge cases: Ледяной — разрешён (не «нельзя перевернуть» — счётчик броска тратится обычным порядком? — бросок ещё не произошёл; applying preface — не расходует iceCounter отдельно — расход при броске (d-005); тест фиксирует отсутствие двойного расхода)

- **AC-5**: атомарность ввода
  - Given: physical-режим
  - When: ENTER_FACES после armed
  - Then: полный состав; выбор не ломает гейт; face-консистентность (выбранная 5 входит в полный ввод) — reject частичного ввода (регрессия ENTER_FACES)
  - Edge cases: equalModuloMode не затронут

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/gum-face.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001; d-008 (Каменный-предикат); classes-007 (enchant-переход, Complete)
- Unlocks: Story 008
