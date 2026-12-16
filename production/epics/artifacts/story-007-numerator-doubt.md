# Story 007: Нумератор: RECORD только при Дубле

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: Нумератор делает RECORD доступным при Дубле, но не при других обязательствах; остальные состояния стола и банка остаются неизменными до самой записи; при обязательном перебросе по другой причине или при подтверждении запись остаётся недоступной)
**Requirement**: `TR-artifacts-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002
**ADR Decision Summary**: обязательства §3.3: Дубль = 2 одинаковые незачётные при любом числе костей → «Перебросить все»; Нумератор снимает обязательство Дубля и разрешает RECORD (policy-реализация turn-machine-001 Complete: `recordAllowed` + NUMERATOR_ITEM инвентаря активного); при 3–4 незачётных (не парных) и при 0 незачётных без Нумератора запись недоступна (§3.3 «выбора у игрока нет»).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. turn-machine-001 (Complete, policy.ts:100/189/225/424) уже реализует предикат — story верифицирует artifacts-границы: «только Дубль», неизменность стола/банка до записи, владение активным.

**Control Manifest Rules (this layer)**:
- Required: снятие только Дубля; запись по фактическим граням.
- Forbidden: обход «Подтверждения»/0-незачётных-выбора; изменение состава комбинации; передача предмета.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §3.3/§10, scoped to this story:*

- [ ] AC-1: Дубль у активного (2 одинаковые незачётные) + 'numerator' в inventory → RECORD легален (recordAllowed=true), «Перебросить все» не обязателен; без Нумератора — RECORD rejected («обязательный переброс §3.3»).
- [ ] AC-2: Другие обязательства: «выбора нет» (0 незачётных → цикл R3 замыкается броском; 3–4 незачётных без дубля → обязательный переброс) — Нумератор НЕ разрешает RECORD; reject с причиной.
- [ ] AC-3: До самой записи стол, банк, обязательства (кроме снятого Дубля) неизменны; сама RECORD — общие правила (turn-007, Complete).
- [ ] AC-4: Нумератор не расходуются (артефакт не charge-предмет §10 лимитов) и влияет только активного персонажа хода (не пассивного владельца).

---

## Implementation Notes

*Derived from ADR-0002 + policy.ts (turn-machine-001, Complete):*

- Основная работа — тест-матрица обязательств × владение (дубль/3-незачётные/0-незачётные/цикл) + assert неизменности стола/банка до RECORD.
- При обнаружении дыры (например, владение проверялось не по активному) — точечная правка policy с регрессией obligations-теста.
- Комментарий-ссылку «Нумератор — Feature artifacts» обновить на «реализовано».

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-machine-001/007: обязательства/RECORD (Complete).
- Story 008: владение lifecycle.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: дубль снят
  - Given: незачётные {3,3} + зачётные; активный с numerator
  - When: legalActions / RECORD
  - Then: recordAllowed=true, RECORD принят по фактическим граням; без numerator — rejected «обязательный переброс»
  - Edge cases: дубль при усечённой руке (2 кости обе 3,3) — тоже снятие (E1 «любом числе костей»)

- **AC-2**: другие обязательства
  - Given: 0 незачётных (все зачётные) с numerator; 3 незачётных без пар
  - When: RECORD
  - Then: первый — reject? (0 незачётных — «выбора нет» → запись недоступна; Нумератор не помогает — GDD AC); второй — reject (обязательный переброс не Дубль)
  - Edge cases: мутация «numerator снимает всё» → падает

- **AC-3**: неизменность до записи
  - Given: AC-1 до RECORD
  - When: сравнение table/bank
  - Then: идентичны; reject/accept не трогают стол; RECORD — по turn-007
  - Edge cases: —

- **AC-4**: активность
  - Given: numerator у c2, активен c1 (без)
  - When: дубль c1 → RECORD
  - Then: rejected (владение активного); после передачи хода c2 — легален
  - Edge cases: предмет не «расходуется»: повторный дубль тем же владельцем — снова снят

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/numerator-doubt.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: turn-machine-001 (policy numerator, Complete)
- Unlocks: Story 008
