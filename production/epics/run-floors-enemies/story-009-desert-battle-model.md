# Story 009: Пустыня E22: боевая модель скрытия (атака/Удочка вслепую, фактический HP)

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: скрытие граней и фактический HP врага в Пустыне с раскрытием при ЗАПИСИ и сгорании, закреплённая часть не видна / остаток закреплений виден / грани атаки врага скрыты / Удочка вслепую (E22); GM_OVERRIDE в Пустыне недоступен (§1))
**Requirement**: `TR-run-008` (локации §8.4; кросс: `TR-ux-012` — скрытие как свойство модели; dedicated TR-run для Пустыни в реестре отсутствует — покрытие закреплено traceability через run-008, Presentation-проекция — TR-ux-012)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 (ревизия) + ADR-0007
**ADR Decision Summary**: скрытие — модель видимости движка (visibility.ts dice-scoring Complete: грани/сумма/разбивка/превью скрыты до раскрытия при RECORD/сгорании; зачётность и «можно перебросить» — видны); Пустыня и Маг — classes-008 (Complete); HP врага — фактический, не замораживается; GM_OVERRIDE reject в Пустыне — реализован (policy/scoring). Здесь — боевые границы E22, не покрытые scoring/classes.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Не трогать реализованное скрытие стола — добавить недостающие предикаты: скрытие граней атаки врага (данные есть в state для движка; UI-проекция — Presentation), «Удочка вслепую» (источник доступен, значения граней model-hidden).

**Control Manifest Rules (this layer)**:
- Required: раскрытие при ЗАПИСИ (§3.4) и сгорании (§3.5); фактический HP; Удочка применима (выбор вслепую).
- Forbidden: заморозка HP-отображения; отключение Удочки; GM_OVERRIDE в Пустыне; UI-решение о скрытии помимо предиката движка.
- Guardrail: предикаты — чистые функции state.

---

## Acceptance Criteria

*From GDD + RULES.md §8.4 [УТОЧНЕНО E22], scoped to this story:*

- [ ] AC-1: Грани атаки врага в Пустыне скрыты до раскрытия: модель предоставляет `isEnemyFacesHidden(state)`; фактические грани присутствуют в состоянии (история/журнал не лгут), величина урон-события скрыта presentation-предикатом до момента раскрытия.
- [ ] AC-2: Удочка в Пустыне применима: FISHING_ROD легален (окно/заряд — artifacts-004), но выбор источника — вслепую: значения грань-источников не раскрываются предикатом видимости; результат замены раскрывается на общих основаниях (оценка по фактическим граням).
- [ ] AC-3: HP врага — фактический, меняется сразу (мгновенные эффекты Оледенения/Поджигания видны как число HP, величина события скрыта до раскрытия — регрессия classes-008).
- [ ] AC-4: Закреплённая часть не видна; остаток закреплений (лимит/счётчик) виден — предикаты модели (регрессия/расширение visibility.ts без изменения контракта).
- [ ] AC-5: Раскрытие — ровно при RECORD и при сгорании (после сгорания — раскрытое состояние до конца хода); мёртвый персонаж/другая локация не затронуты.

---

## Implementation Notes

*Derived from ADR-0002 + §8.4 E22 + visibility.ts (Complete):*

- Расширить `src/engine/src/scoring/visibility.ts` (или run-обёртку) предикатами: `enemyFacesHidden(state)`, `lockedSnapshotHidden(state)` — единый источник для UI (Presentation потребляет; TR-artifacts-006 паттерн «предикат движка»).
- Не менять reducer-переходы: скрытие — проекция, не удаление данных; replay-журнал сохраняет фактические значения.
- Тест связки: Пустыня + Удочка (source из enemyDiceHistory) — грань заменена, предикат скрытия до оценки true, после раскрытия — фактические значения.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- classes-008: Пустыня × Маг (Complete).
- dice-scoring visibility (Complete): грани стола/сумма/разбивка/превью.
- artifacts-004: механика Удочки.
- UI-рендер скрытия — Presentation (DEFERRED ADR-0011).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: скрытие атаки
  - Given: Пустыня, ход врага завершён (грани {6,6})
  - When: выборка модели до/после раскрытия
  - Then: enemyFacesHidden=true до; journal/hp содержат фактические 12 урона; флаг false после раскрытия хода (запись/сгорание игрока завершили ход)
  - Edge cases: не-Пустыня — флаг всегда false

- **AC-2**: Удочка вслепую
  - Given: Пустыня; враг ходил; у игрока незачётные; FISHING_ROD в окне
  - When: reduce FISHING_ROD(source index)
  - Then: accepted; грань заменена фактическим значением истории; предикат скрытия не давал значения до раскрытия; GM_OVERRIDE при этом недоступен (регрессия)
  - Edge cases: состав/обязательства следующего броска не изменены заменой (§10)

- **AC-3**: фактический HP
  - Given: Пустыня; Оледенение (мгновенный урон)
  - When: сравнение hp до/после
  - Then: hp врага изменился сразу (без «заморозки» числа); событие величины — скрыто предикатом
  - Edge cases: раскрытие при записи показывает корректную историю

- **AC-4**: границы закрепа
  - Given: LOCK выполнен (закреплён банк 100)
  - When: выборка видимости
  - Then: значение закрепа скрыто (lockedSnapshotHidden=true), locksUsed-остаток виден; в не-Пустыне — оба видны
  - Edge cases: сгорание раскрывает снимок

- **AC-5**: моменты раскрытия
  - Given: RECORD; отдельный сценарий — сгорание
  - When: переход
  - Then: после обоих — раскрытое состояние (флаги false до конца хода); в легальном забеге повторного скрытия того же броска нет
  - Edge cases: мёртвый персонаж (шаг 1) — модель не ломается

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/desert-battle-model.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 002, 004; dice-scoring-004 (visibility, Complete); classes-008 (Complete); artifacts-004 (параллельно — контракт предиката)
- Unlocks: Presentation-эпик (скрытие UI); — 
