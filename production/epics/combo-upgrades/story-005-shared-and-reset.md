# Story 005: Общие шкалы забега и сброс при NEW_RUN

> **Epic**: Feature — Combo Upgrades
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/combo-upgrades.md` (AC: посещение Костра повышает ровно одну выбранную шкалу и выполняет остальные эффекты §9.3; Лагерь беженцев даёт идентичный результат при одинаковом начальном состоянии и выборе; после полной гибели партии новый забег не наследует уровни)
**Requirement**: `TR-combo-002`, `TR-combo-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010 (ревизия 2026-11-20) + ADR-0002
**ADR Decision Summary**: `NEW_RUN` эквивалентен blank-state (modуlo журнал): upgrades=0 по всем 7 шкалам реестра — обработчик реализован foundation-replay-004; replay по журналу Action воспроизводит каждое повышение детерминированно; уровни в RunState — общие, не per-персонаж.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Эквивалентность Костра/Лагеря проверяется на примитиве applyUpgrade до появления полноценного rest-обработчика (rewards-005); финальная сквозная проверка — в tests/integration/engine/rewards-rest-*.

**Control Manifest Rules (this layer)**:
- Required: уровни в состоянии забега; сериализуемость; откат = blank.
- Forbidden: отдельные шкалы для разных героев при повторных классах; частичное сохранение уровней после гибели.
- Guardrail: serialize/deserialize round-trip сохраняет upgrades побитово.

---

## Acceptance Criteria

*From GDD `design/gdd/combo-upgrades.md` + RULES.md §5.4, scoped to this story:*

- [ ] AC-1: Повторные классы (два Рыцаря/два Мага) используют один `RunState.upgrades`: повышение после посещения меняет ровно одну общую шкалу, никаких per-персонажных копий в состоянии нет.
- [ ] AC-2: Лагерь беженцев и Костёр на одинаковом стартовом состоянии и одинаковом выборе дают идентичный `upgrades`-результат (примитив applyUpgrade; «Лагерь не создаёт вторую таблицу наград» §9.3).
- [ ] AC-3: `NEW_RUN` после полной гибели: все 7 шкал = 0; replay-запись (версия+сид+actions) нового забега не содержит остатков предыдущего; serialize→deserialize round-trip с повышенными шкалами побитово сохраняет их.
- [ ] AC-4: Детерминизм: одинаковая последовательность applyUpgrade-вызовов на одинаковом blank-state даёт идентичное состояние (golden-снимок).

---

## Implementation Notes

*Derived from ADR-0010 + foundation-replay-004 (готовый NEW_RUN):*

- Тест-фикстура: `INIT_RUN` → ручная установка `upgrades` (unit-канал applyUpgrade) → гибель/`NEW_RUN` → assert zeros (паттерн new_run.test.ts уже проверял zero-fill — расширить комбо-спецификой: непустые фиксированные шкалы до сброса).
- Round-trip: `serializeRun`/replay-механизм foundation-replay (Complete); цель — сериализуемость поля (не новая функциональность).
- Эквивалентность rest: Костёр vs Лагерь как один обработчик с разными узлами — на этом этапе доказательство на примитиве; сквозной rest — rewards-005.
- Реализация live-прокачки вне боя в бою не легализуется (GDD edge): applyUpgrade вызывается только из rest-обработчика (rewards) и unit-тестов.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story rewards-005: полный rest-эффект (классы/лечение/атомарность/E21-«только лечение»).
- Story 004: предикаты предела.
- Presentation: отображение «унаследование» на экране поражения.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: общие шкалы
  - Given: партия 2 Рыцаря + 1 Маг; applyUpgrade('set')
  - When: чтение state.upgrades для третьего персонажа
  - Then: та же шкала=1 у всех; в схеме нет character-scoped upgrades
  - Edge cases: мутация «per-герой словарь» → не проходит тип/тест

- **AC-2**: Костёр = Лагерь (примитив)
  - Given: два идентичных blank-state
  - When: applyUpgrade одного типа в обоих
  - Then: результаты deep-equal
  - Edge cases: разные узлы при разных стартовых состояниях — различие только от состояния

- **AC-3**: сброс и round-trip
  - Given: забег с upgrades (сет=2, пятёрки=5), партия погибла → NEW_RUN
  - When: проверка нового состояния; serializeRun → replay
  - Then: все шкалы 0; map/rng от нового сида; round-trip повышенного состояния сохраняет шкалы побитово
  - Edge cases: мутация «NEW_RUN сохраняет upgrades» → падает (регрессия new_run.test.ts расширена)

- **AC-4**: golden-детерминизм
  - Given: seed фиксирован; последовательность повышений
  - When: двойной прогон
  - Then: хеш-цепочка журнала/состояния совпадают
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/upgrade-shared-reset.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 004; foundation-replay-004 (NEW_RUN, Complete)
- Unlocks: rewards-005 (rest опирается на applyUpgrade + предикаты + общую природу шкал)
