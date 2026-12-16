# Story 009: Выведение и восполнение руки E1 (таяние/раскол/разрушение/затопление)

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: Восполнение руки (E1): слоты выведенных кубиков (таяние Ледяного, раскол Обсидианового, разрушение Стеклянного, затопление Болотом) восполняются обычными кубиками в начале следующего хода любого игрока; до этого рука усечена, стрит невозможен при <5 кубиков, Дубль = 2 одинаковые незачётные при любом числе костей на столе → «Перебросить все»)
**Requirement**: `TR-custom-dice-007` (+ кросс `TR-turn-machine-003` — точка «начало хода», Complete)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0007
**ADR Decision Summary**: §3.1: восполнение слотов выведенных кубиков — шаг начала хода (turn-machine-003 оркестрирует, owner правил вывод/восполнение — dice-types `refillHand`); усечённая рука — свойства стрита/Дубля (scoring/policy, Complete).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Все четыре канала выведения: melt (d-005), split (d-004), glass destroy (d-003), flood (run-007; затопленный ≠ выведенный — слот «пуст» для броска, refill НЕ должен «восполнять» затопленный, иначе Удочка-возврат теряет смысл: GDD перечисляет затопление в каналах восполнения — ЭСКАЛАЦИЯ vs run-007 (затопленный ждёт Удочку): компромисс-реализация: refill восполняет выведенные (melt/split/destroy); затопленный — не выведен (экземпляр жив «в болоте», слот не занимает; возврат Удочкой; восполнение «затопленного слота» обычным = потеря возвращаемого — против §10. Фиксируем: refill только 3 канала, затопление — awaiting-escalation, тест помечен) — решение зафиксировать с gm-rules-auditor.

**Control Manifest Rules (this layer)**:
- Required: восполнение обычным в начале следующего хода любого игрока; усечение до этого.
- Forbidden: стрит при <5; «мгновенное» восполнение в том же ходу.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §1/§3.1 (E1), scoped to this story:*

- [ ] AC-1: После таяния/раскола/разрушения: рука усечена (4 кости) до начала следующего хода; стрит невозможен; Дубль при 2 костях (одинаковые незачётные) → обязательный «Перебросить все».
- [ ] AC-2: Начало следующего хода ЛЮБОГО игрока: выведенные слоты восполняются обычными костями (dice_count); тип restored — normal; владелец — игрок хода (рука — его бросок? общий стол §2 — моделирование: состав следующего броска полный 5).
- [ ] AC-3: Повторное восполнение идемпотентно (нет «раздувания» >5); в том же ходу (между ходами одного игрока) — нет восполнения до перехода.
- [ ] AC-4: Затопленный кубик НЕ восполняется обычным (ждёт Удочку — см. Engine Notes/эскалация), слот не занимает (run-007).
- [ ] AC-5: Журнал/сид: восполнения детерминированы; replay равен; equalModuloMode — рука не зависит от режима.

---

## Implementation Notes

*Derived from ADR-0002 + turn-003 (шаг 1, Complete):*

- `src/engine/src/dice/refill.ts`: `refillHand(state): state` (slot-count нормализация к dice_count обычными; маркер «выведено на восполнение» в battle-состоянии); вызов — turn-start эффект (после локации, до выбора костей — §3.1 порядок: локация→восполнение→выбор, TR-turn-machine-003 — оркестрация там же).
- Стрит/Дубль — регрессия (scoring-003/turn-001) с усечённой рукой.
- Эскалация AC-4 — комментарий + запись в production/qa (gm-rules-auditor), не молчать в коде.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-003: шаг 1 порядок (Complete).
- d-003..005: сами выведения (генерируют запрос на refill).
- run-007: болото.
- UI — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: усечение
  - Given: glass разрушен (после RECORD-примера); стол 4 (включая stone)
  - When: EVALUATE_ROLL/классификация при 4
  - Then: стрит rejected/невозможен; {3,3} незачётные → «Перебросить все» (E1)
  - Edge cases: —

- **AC-2**: восполнение
  - Given: AC-1; конец хода; начало хода другого игрока
  - When: turn-start
  - Then: слот полон (5 костей состава), restored — normal; id новый у обычного (выведенный id не воскресает)
  - Edge cases: два выведения — два восстановления; без выведений — no-op идемпотентный

- **AC-3**: границы
  - Given: выведение внутри хода, затем REROLL того же хода
  - When: состав
  - Then: остаётся усечённой (4) до перехода хода
  - Edge cases: CLOCK_REROLL — тоже

- **AC-4**: болото-контраст
  - Given: glass flooded; конец хода
  - When: refill next turn
  - Then: слот затопленного НЕ заполнен обычным (flooded ждёт Удочку; awaiting-escalation-комментарий в тесте; stone flooded — аналог)
  - Edge cases: возврат Удочкой — тип restored, не normal

- **AC-5**: replay
  - Given: скрипт с 3 выведениями
  - When: двойной прогон + replay
  - Then: равны
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/hand-refill.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 003, 004, 005, 008; turn-003 (Complete)
- Unlocks: Story 010
