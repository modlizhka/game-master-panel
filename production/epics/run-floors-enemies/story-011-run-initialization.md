# Story 011: Инициализация E24 на уровне забега: порядок, Алтарь первый, сид

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: Инициализация (E24): порядок выбора количество игроков → классы → сид (заданный или случайный) → инициатива соблюдён, первый узел забега — Алтарь; заданный сид воспроизводит забег, случайный сид фиксируется в состоянии)
**Requirement**: `TR-run-001`, `TR-run-002` (кросс: `TR-turn-machine-014`, `TR-ux-018/020` — контракт реализован Foundation/Core)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010 (материализованный сид INIT_RUN) + ADR-0006 (нормализация сида) + ADR-0009
**ADR Decision Summary**: INIT_RUN конфигурирует партию и выполняет generateRun(seed, reg) → fillRunContent(skeleton, world, reg) ВНУТРИ reduce (ADR-0009 §2); app разрешает «случайный сид» (crypto) до логирования и материализует число в действии; engine принимает число (`seed>>>0` нормализация); фаза после INIT_RUN — «Алтарь». Реализовано foundation-replay-002/turn-machine (Complete) — эта story верифицирует run-уровень и закрывает GDD-AC, не дублируя код.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None (crypto — только app-side адаптер, вне engine; devhook покрыт replay-006/007 blocked→Presentation).

**Control Manifest Rules (this layer)**:
- Required: конфигурация только через Action; сид в состоянии; случайный сид порождает app.
- Forbidden: второй канал конфигурации/генерации вне reduce; лог INIT_RUN без материализованного сида.
- Guardrail: INIT_RUN ≤ 5 мс — бюджет reduce не затронут (ADR-0009 Performance: ~90–110 nextInt, µs).

---

## Acceptance Criteria

*From GDD + docs/OPEN_QUESTIONS R-чтения E24, scoped to this story:*

- [ ] AC-1: Заполненная фикстура «игроки=2..4 → классы → сид (given|random) → инициатива» через единственное INIT_RUN даёт партию с выбранными классами, инициативу из action, фазу 'altar' и первый узел — Алтарь этажа 1.
- [ ] AC-2: Заданный сид: два INIT_RUN с ним → идентичный весь забег (карта/враги/ивенты/награды — после 002); нормализация сида (>>>0) одинаково для given и app-сгенерированного random.
- [ ] AC-3: Случайный сид фиксируется в состоянии (state.seed) и в журнале (INIT_RUN с материализованным seed); serializeRun без сида — reject (регрессия).
- [ ] AC-4: Порядок полей E24 в типе Action соблюдён (players → classes → seed? → initiative) и воспроизводится через replay; UI-порядок экранов — Presentation (DEFERRED).

---

## Implementation Notes

*Derived from replay-002 (Complete):*

- Реализация есть: INIT_RUN-обработчик (reducer.ts ~1782–1830) — работа = сквозной тест «инициализация → первый узел Алтарь → altar-выбор (заглушка до rewards-004) → первый бой» + assert'ы AC-1..4.
- Проверить границы: players vs длина classes vs party_max (4); несовпадения — reject с русской причиной; инициатива — перестановка id партии (уже валидируется replay-002 — регрессия в связке с картой).
- При необходимости — тонкая доводка сообщения reject (без смены контракта).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: содержимое карты (зависимость).
- rewards-004: реальный Алтарь-выбор.
- Init-экран UI и crypto-генерация app — Presentation (ADR-0011, DEFERRED).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: happy path
  - Given: INIT_RUN {players:3, classes:['knight','mage','mage'], seed:7, initiative:[c2,c1,c0]}
  - When: reduce
  - Then: party из 3 с классами; active=c2; phase 'altar'; node=Алтарь этажа 1; map сгенерирован
  - Edge cases: players≠classes.length → reject; party_max=4 из реестра (5 игроков → reject)

- **AC-2**: воспроизводимость
  - Given: сид 7 дважды; сид -1/2^32+7 варианты
  - When: сравнение state + нормализация
  - Then: deep-equal; нормализованные эквиваленты дают один seed
  - Edge cases: random-путь app (mock crypto → 42) совпадает с given 42

- **AC-3**: фиксация сида
  - Given: INIT_RUN со seed:42
  - When: state.seed / serializeRun(actions[0])
  - Then: seed 42 в состоянии; лог без seed → serializeRun reject
  - Edge cases: —

- **AC-4**: replay инициализации
  - Given: журнал с INIT_RUN+несколькими действиями
  - When: replay
  - Then: те же классы/инициатива/карта/фаза
  - Edge cases: порядок полей action сохранён (type-check level)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/run-initialization.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 002, 010; foundation-replay-002 (Complete)
- Unlocks: rewards-004 (altar-узел стартовый)
