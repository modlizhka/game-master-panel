# Story 006: Дротик: d20 physical seeded через §4, временный кубик

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: Дротик воспроизводится по сиду и создаёт каноническое отдельное событие урона физического типа, проходящее общий порядок §4; как временный кубик (E3) он исчезает со стола сразу после броска и недоступен для Удочки)
**Requirement**: `TR-consumables-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006 + ADR-0007
**ADR Decision Summary**: Дротик — отдельное событие урона физического типа с каноническим броском d20 через seeded RNG (мировой поток); проходит общий порядок §4 (immunity/vulnerability/ghost — физический); событие — не мгновенный эффект зачарования (manifest: мгновенные не умножаются банком — дротик сам instant-событие).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. `tables.consumables.dart_die_sides=20` (story 001 prerequisite). DieType 'dart' в схеме (temporary-флаг есть).

**Control Manifest Rules (this layer)**:
- Required: физический тип; §4 полностью; временный (исчезает мгновенно).
- Forbidden: включение в банк/комбинации; доступность Удочке (источник — только д6 врага, не свои); повторный бросок при просмотре.
- Guardrail: мировой поток — ровно один nextInt(20) на выстрел.

---

## Acceptance Criteria

*From GDD + RULES.md §11/§8.3, scoped to this story:*

- [ ] AC-1: `USE_CONSUMABLE dart` (списан): бросок d20 world-потоком (детерминирован сидy), отдельное событие физического урона врагу через полный §4-конвейер (включая immunity(физ нет)/vulnerability(нет у физ)/ghost-фильтр — «Призрачный: дротик <порог → 0»).
- [ ] AC-2: Дротик — временный кубик: экземпляр (если моделируется на столе) исчезает сразу после броска; в банк/оценку не входит.
- [ ] AC-3: Недоступен Удочке: история врага его не содержит (чужая грань); «кроме временных» §8.3 E3 — целеполагание FISHING_ROD на dart-грань невозможно (структурно).
- [ ] AC-4: Воспроизводимость по сидy: тот же (state, USE dart) → та же грань/урон/журнал; превью (если есть) не бросает.
- [ ] AC-5: Отклонения: вне своего хода/без предмета — reject без броска (world не двигается).

---

## Implementation Notes

*Derived from ADR-0006/0007 + compute/apply (Complete):*

- `src/engine/src/consumables/dart.ts`: `rollDart(world): {face, world}` через `nextInt(bound=20)` (bound — из реестра; reject-sampling контракт rng-draws); событие через существующий applyDamage/event-конвейер physical.
- Временный экземпляр: либо краткая жизнь на столе (type 'dart', temporary=true, удаление в том же переходе), либо только событие — решение фиксирует наблюдаемое: журнал-событие + отсутствие после; id-консистентность не обязательна (не Удочка-источник).
- Ghost: физический < порога → 0 (damage-010).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: списание/гейт.
- run-004/007: история/болото (кросс).
- UI-прицеливание — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: событие §4
  - Given: враг обычный; world seed → d20=7; затем Пылающий (физ — без иммунитета), затем Призрачный этаж 3 (7<150 → 0)
  - When: USE dart трижды (состояния)
  - Then: физическое событие урона 7 (обычный/Пылающий), 0 (Призрачный, журнал «фильтр»); HP врага по факту
  - Edge cases: не входит в банк (deep-assert bank), не «зачётная комбинация»

- **AC-2**: временность
  - Given: выстрел
  - When: состояние стола сразу после
  - Then: dart-экземпляр отсутствует (или никогда не создавался); повторного броска при чтениях нет
  - Edge cases: мутация «остаётся» → Удочка-тест 003-эпика падает

- **AC-3**: Удочка-недоступность
  - Given: dart выстрелен; FISHING_ROD
  - When: источники
  - Then: история/выбор не содержат dart; reject при попытке ссылки
  - Edge cases: «свой кубик д6» для Удочки — вражеские; dart игрока не подходит дважды (временный + свой)

- **AC-4**: сид
  - Given: двойной прогон
  - Then: та же 7/то же событие
  - Edge cases: физический ввод игрока не двигает world (ADR-0006)

- **AC-5**: reject
  - Given: без предмета; чужой ход
  - When: USE dart
  - Then: rejected; world bit-identical
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/dart-temp.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 001; damage-009/010 (фильтры, Complete); rng-draws (Complete)
- Unlocks: Story 008
