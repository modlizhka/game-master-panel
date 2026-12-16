# Story 003: Оракул: раскрытие без перегенерации, стабильность сериализации

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: до Оракула содержимое следующего этажа скрыто, после — раскрыто в каноническом объёме; сериализация и повторный рендер не перегенерируют врагов или события; повторный просмотр, сохранение и загрузка не вызывают новых случайных выборов)
**Requirement**: `TR-run-003` (+ `TR-run-002`)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0009 (Accepted, adr-0009-run-content-generation.md, 2026-12-09) + ADR-0002/0010
**ADR Decision Summary**: Оракул — узел-ивент, раскрывающий уже сгенерированную карту следующего этажа (§9.4 «Полностью открывает карту ивентов и врагов следующего этажа»), без новой генерации; состояние раскрытия (`revealed`) сериализуемо и переживает save/load/replay.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Оркестрация вызова — NODE_ACTION{event:'oracle'} (rewards-003 диспетчеризует; здесь — `oracleReveal` модуля run).

**Control Manifest Rules (this layer)**:
- Required: раскрытие существующих данных; отсутствие потребления RNG.
- Forbidden: перегенерация при просмотре/рендере/загрузке; раскрытие раньше Оракула.
- Guardrail: oracleReveal O(узлов этажа), RNG не двигается.

---

## Acceptance Criteria

*From GDD + RULES.md §8.1/§9.4, scoped to this story:*

- [ ] AC-1: До раскрытия узлы следующего этажа `revealed=false` (данные существуют, видимость выключена); после Оракула все узлы следующего этажа раскрыты (ивенты и враги — канонический объём §9.4).
- [ ] AC-2: `oracleReveal` не потребляет мировой/игроковый RNG (rng-потоки bit-identical до/после) и не изменяет содержимое узлов.
- [ ] AC-3: Повторный вызов/повторный просмотр идемпотентен; serializeRun → load/replay сохраняет раскрытие без изменений.
- [ ] AC-4: Оракул не открывает чужие этажи (только следующий) и не продвигает маршрут.

---

## Implementation Notes

*Derived from ADR-0009 + §8.1:*

- `src/engine/src/run/oracle-reveal.ts`: чистая `state → state` (флаг `revealed` этажа N+1 относительно текущего `state.node`); вызывается из NODE_ACTION-обработчика ивента oracle (rewards-003) либо по контракту «оркестрация узла — run, диспетчер — rewards».
- Журнал — событие раскрытия (русский текст по конвенции journal).
- Тест на «renedr»-эквивалентность: двойное применение + replay-снимок (паттерн foundation-replay-005).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: генерация скрытого содержимого.
- rewards-003: диспетчеризация NODE_ACTION-ивентов (включая вызов oracle).
- Свиток карты в UI — Presentation (ADR-0011, DEFERRED).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: объём раскрытия
  - Given: забег на узле «Ивент» этажа 1 (Оракул выбран в этом ивенте)
  - When: oracleReveal
  - Then: все 6 узлов этажа 2 revealed=true (враги/ивенты видны модели); этажи 3–5 скрыты
  - Edge cases: Оракул на последнем ивенте этажа 5 — следующий этажа нет: no-op с корректным состоянием (не падает)

- **AC-2**: RNG не тронут
  - Given: снимок rng до
  - When: двойной вызов oracleReveal
  - Then: rng.world/playerRolls bit-identical; содержимое узлов deep-equal
  - Edge cases: мутация «перегенерация при раскрытии» → падает по содержимому

- **AC-3**: идемпотентность и round-trip
  - Given: раскрытый этаж; serialize → deserialize/replay
  - When: повторный oracleReveal
  - Then: состояние не изменилось; flags сохранены
  - Edge cases: загрузка до/после Оракула воспроизводит тот же флаг

- **AC-4**: границы
  - Given: текущий узел — бой (не Оракул)
  - When: прямой вызов контракта
  - Then: раскрыт только следующий этаж; `state.node`/phase не изменились
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/oracle-reveal.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 002 (скрытое содержимое)
- Unlocks: rewards-003 (event-kind oracle в диспетчере)
