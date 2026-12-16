# Story 003: Карандаш E14: второй LOCK, снимок текущим банком

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: без Карандаша первый LOCK принят, второй отклонён с причиной; с Карандашом второй принят, третий отклонён; граница боя восстанавливает лимит (base_lock_limit=1, с Карандашом 2); повторное закрепление обновляет закреплённую часть текущим банком целиком (100+100→200), без прибавления сумм и множителей)
**Requirement**: `TR-artifacts-003`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0008
**ADR Decision Summary**: LOCK реализован turn-machine-006 (Complete): снимок текущего банка целиком, лимит `base_lock_limit` (реестр=1) + Карандаш (владение активного → +1), `charges.locksUsed`; фаза/активный/RNG сохранены.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Story — artifacts- сторона: `pencilLock(state)` (лимит с учётом владения), владение-источник, сквозные лимит-тесты; не пересоздавать applyLock.

**Control Manifest Rules (this layer)**:
- Required: лимит 1/2 за бой; снимок обновляется банком целиком.
- Forbidden: прибавление («100+100=300»); третий LOCK с Карандашом; накопление заряда между боями.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §3.4/§10, scoped to this story:*

- [ ] AC-1: `pencilLock(state)` = base_lock_limit (реестр) + 1, если у активного персонажа 'pencil' в inventory; лимит применяется к `charges.locksUsed` в LOCK (turn-006) — без Карандаша второй LOCK rejected с русской причиной.
- [ ] AC-2: С Карандашом: 1-й и 2-й LOCK приняты; 3-й rejected; граница нового боя восстанавливает лимит (charges.locksUsed=0).
- [ ] AC-3: Повторное закрепление обновляет снимок текущим банком целиком: 100 закреплено → доброс до 200 → 2-й LOCK → закреплённая часть = 200 (не 300, не 100); множители применяются при сгорании (story combo-003 — кросс-референс).
- [ ] AC-4: Карандаш не влияет на часы/удочку/мошенника (разные заряды); владение проверяется по активному персонажу хода.

---

## Implementation Notes

*Derived from ADR-0002/0008 + turn-machine-006 (Complete):*

- Экспорт `pencilLock(state): number` в `src/engine/src/artifacts/pencil.ts`; подключить в лимит-проверку LOCK (applyLock уже читает base_lock_limit + pencil — проверить и унифицировать источник «владение активным»).
- Тесты лимита — через публичный reduce (LOCK×3 в бою, новый бой) + unit на предикат.
- base_lock_limit — только реестр (константа=1 есть, Complete).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- combo-003: множители снимка при сгорании.
- turn-machine-008: сгорание снимка (Complete).
- Story 002/004: другие заряды.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: лимит без Карандаша
  - Given: боевая точка выбора, банк 50; c-active без pencil
  - When: LOCK; LOCK
  - Then: первый принят (закреп 50), второй rejected «лимит закреплений… (§3.4/§10)»; state второго — referentially equal
  - Edge cases: смена персонажа без смены боя — лимит общий боевой (charges), не per-персонаж

- **AC-2**: с Карандашом
  - Given: c-active с pencil; банк 100 → LOCK → доброс до 200
  - When: 2-й LOCK; 3-й LOCK; новый бой → LOCK×3
  - Then: 200 закреплён (снимок обновлён); третий rejected; в новом бою первый принят
  - Edge cases: мутация «сумма 300» → падает по значению закрепа

- **AC-3**: семантика снимка
  - Given: AC-2
  - When: RECORD vs сгорание
  - Then: RECORD — по банку с поэкземплярными шкалами; сгорание — по снимку 200 (combo-003 кросс-регрессия)
  - Edge cases: закреп после 0-банка — снимок 0 (легален? — LOCK при пустом банке: принят по общим правилам; сгорание 0) — зафиксировать текущее поведение turn-006 без изменения

- **AC-4**: изоляция зарядов
  - Given: pencil + clock + rod у владельца
  - When: LOCK×2, CLOCK_REROLL, FISHING_ROD
  - Then: независимые флаги charges; ни один лимит не «съеден» другим
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/pencil-lock.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: turn-machine-006 (Complete)
- Unlocks: Story 008
