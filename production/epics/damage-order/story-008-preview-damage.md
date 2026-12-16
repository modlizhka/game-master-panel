# Story 008: Превью записи — buildDamageContext, без мутации, Пустыня

> **Epic**: Core — Damage Order
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/damage-order.md` (AC: превью записи совпадает с фактическим событием при неизменном состоянии и не меняет ни одно поле RunState, включая RNG; в Пустыне превью скрыто до раскрытия (Q9), закреплённая часть не видна, остаток закреплений виден, грани атаки врага скрыты E22)
**Requirement**: `TR-damage-order-001`, `TR-damage-order-013`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007: Порядок урона (ревизия 2026-11-20)
**ADR Decision Summary**: `previewDamage(state)` и reducer собирают `DamageContext` через ОДНУ функцию `buildDamageContext(state)` — иначе превью и факт разъедутся на сборке контекста. Различие только в `splitDraw`: reducer передаёт извлечённую грань раскола, превью — undefined (детерминированная часть). `previewDamage = computeDamage(buildDamageContext(state))`; не потребляет RNG, не мутирует RunState; «превью=факт» — идентичность детерминированного расчёта, не случайных событий. В Пустыне превью скрыто (расчёт тот же, видимость другая).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0007): превью не мутирует RunState/RNG; единый buildDamageContext; splitDraw undefined в превью; мутация «превью потребляет RNG» → тест падает.

**Control Manifest Rules (this layer)**:
- Required: computeDamage — единственный расчёт; превью и факт через ОДНУ buildDamageContext; превью не мутирует RunState/RNG; splitDraw undefined в превью; в Пустыне скрыто.
- Forbidden: вторая сборка контекста для превью; потребление RNG в превью; показ случайного раскола в превью; мутация state в previewDamage.
- Guardrail: reduce ≤ 5 мс; previewDamage O(экземпляры).

---

## Acceptance Criteria

*From GDD `design/gdd/damage-order.md` + ADR-0007, scoped to this story:*

- [x] AC-1: `buildDamageContext(state)` — единая сборка контекста для превью и факта; `previewDamage(state) = computeDamage(buildDamageContext(state))`. Превью записи совпадает с фактическим событием при неизменном состоянии (детерминированная часть).
- [x] AC-2: Превью не изменяет ни одно поле RunState, включая RNG (оба потока), HP, инвентарь, банк; state referentially equal / глубокая идентичность после вызова. Превью не потребляет RNG.
- [x] AC-3: Различие превью/факта только в `splitDraw`: reducer передаёт извлечённую сырую грань д6 раскола (1..6), превью — undefined; превью не включает случайный раскол Обсидианового (показывает детерминированную часть).
- [x] AC-4: В Пустыне превью записи скрыто до раскрытия при ЗАПИСИ/сгорании (Q9): расчёт тот же, видимость другая; закреплённая часть не видна, остаток закреплений виден, грани атаки врага скрыты (E22). Предикат видимости — движковый (dice-scoring-004).
- [x] AC-5: Превью и факт используют один computeDamage (нет второго расчёта); при одинаковом контексте (без splitDraw) результаты идентичны.

---

## Implementation Notes

*Derived from ADR-0007 (ревизия 2026-11-20) + architecture.md Phase 4:*

- `buildDamageContext(state)` в `src/engine/src/damage/`: собирает breakdown (банк/выбранная разбивка), upgrades (шкалы из состояния), instant (эффекты), enemy (HP/разновидность/этаж), modifiers (группы активного персонажа). Одна функция для превью и reducer-факта.
- `previewDamage(state)` — публичная (app вызывает для превью записи): `computeDamage(buildDamageContext(state))` с splitDraw undefined. Чистая: не мутирует state, не потребляет RNG. Возвращает DamageResult (детерминированная часть).
- Факт в reducer (turn-machine-007 RECORD): buildDamageContext(state) + splitDraw из мирового RNG (если Обсидиановый сработал) → computeDamage. Детерминированная часть идентична превью; раскол — случайное событие, не в превью.
- Видимость Пустыни: предикат из dice-scoring-004; previewDamage вычисляет расчёт всегда, UI скрывает показ в Пустыне (Presentation). Границы E22 — движковый предикат отдаёт UI.
- Тест идентичности: previewDamage(state) vs computeDamage(buildDamageContext(state)) без splitDraw → идентичны; state после previewDamage глубокой идентичен исходному (включая rng.world/playerRolls).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: computeDamage (здесь — сборка контекста и превью).
- Story 005: раскол/splitDraw (здесь — undefined в превью).
- Story dice-scoring-004: предикат видимости Пустыни.
- Story turn-machine-007: факт RECORD (splitDraw из reducer).
- UI-рендер превью/скрытия — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: единый контекст
  - Given: RunState с банком/разбивкой/шкалами/врагом
  - When: previewDamage(state); computeDamage(buildDamageContext(state)) без splitDraw
  - Then: результаты идентичны; превью = факт (детерминированная часть)
  - Edge cases: мутация «вторая сборка контекста для превью» → тест падает

- **AC-2**: без мутации
  - Given: RunState (rng.world/playerRolls, HP, банк, инвентарь зафиксированы)
  - When: previewDamage(state)
  - Then: state глубокой идентичен исходному (все поля, включая оба потока RNG); RNG не потреблён
  - Edge cases: многократный вызов — state не меняется; мутация «превью двигает RNG» → тест падает

- **AC-3**: splitDraw undefined
  - Given: Обсидиановый в комбинации; превью (splitDraw undefined) vs факт (splitDraw=1)
  - When: previewDamage; computeDamage с splitDraw=1
  - Then: превью — детерминированный урон комбинации без раскола; факт — с расколом грань×6
  - Edge cases: превью не показывает случайный раскол; мутация «превью включает раскол» → тест падает

- **AC-4**: Пустыня
  - Given: desert до раскрытия; превью записи
  - When: previewDamage + предикат видимости
  - Then: расчёт идентичен glade; видимость скрыта (предикат); закреплённая часть не видна, остаток закреплений виден, грани атаки скрыты
  - Edge cases: раскрытие при RECORD/сгорании; мутация «Пустыня меняет расчёт превью» → тест падает

- **AC-5**: единственный расчёт
  - Given: одинаковый контекст без splitDraw
  - When: previewDamage vs computeDamage
  - Then: идентичны (нет второго расчёта)
  - Edge cases: мутация «отдельная формула превью» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/preview_damage.test.ts` — must exist and pass

**Status**: [x] Created and passing — 2026-11-24

**Evidence (2026-11-24)**:
- `tests/unit/engine/preview_damage.test.ts` — 22 теста, все зелёные (AC-1..5:
  идентичность previewDamage(state) = computeDamage(buildDamageContext(state)) без
  splitDraw на 6 наборах состояния (пустой/Стеклянный/Обсидиановый/Призрачный этаж 3/
  прокачка set 2+ones 1/без боя); канон §4 со Стеклянным — банк 205 (Сет×2 + пятёрка 5)
  + мгновенно 200, breaksDie; сборка контекста из состояния (breakdown банка/оверрайда,
  upgrades, enemy из battle.enemy + реестра entities: нежить homunculus/draugr, immune_to/
  vulnerable_to burning/frozen, hasGhostFilter ghost_threshold, crossActive через
  crossApplies — Крестик неактивного не удваивает; modifiers — пустые generic-группы,
  эффекты активного адресуются полями контекста; multiplierDice — только glass/obsidian
  активного владельца, не затопленные; tableDice — стол целиком; activeCharacter);
  оверрайд ГМа используется превью и фактом без пересчёта задним числом (3×10+5 без Сета);
  без мутации: глубокая идентичность state после превью включая rng.world/playerRolls/HP/
  банк/инвентарь, многократный вызов повторяем, deepFreeze не бросает, ссылки банка/шкал/
  стола сохраняются; splitDraw undefined в превью — раскол не показывается, RNG не
  потреблён; факт splitDraw=1 — раскол грань×obsidian_split_multiplier отдельным
  экземпляром splitsDie, детерминированная часть факта идентична превью; splitDraw≠1 —
  факт без раскола идентичен превью; Пустыня: расчёт до раскрытия идентичен Полянке,
  desertVisibility скрывает preview/locked, остаток закреплений и HP врага видны, грани
  атаки врага скрыты и после раскрытия (E22); после desertRevealed=true превью видимо,
  расчёт не меняется; 6 мутаций с откатом в os.tmpdir: вторая сборка контекста (игнор
  оверрайда), превью мутирует state, превью двигает RNG, превью включает раскол,
  Пустыня меняет расчёт, отдельная формула превью — все падают).
- Реализация: `src/engine/src/damage/damage-context.ts` — `buildDamageContext(state)`
  (единая сборка превью/факта: выбранная разбивка overrideBreakdown ?? bank.breakdown,
  шкалы из состояния, enemy из реестра entities + isUndeadMonster/crossApplies,
  кубики-множители активного по владельцу/не затопленные; splitDraw не задаётся) и
  `previewDamage(state) = computeDamage(buildDamageContext(state))` (чистая, без RNG,
  детерминированная часть; в Пустыне расчёт тот же — скрытие показа через desertVisibility,
  Presentation). Величины мгновенных эффектов (Рыцарь E6/Электризация/Ледяной/Магмовый)
  и флаг Пива per-персонаж не выводимы из RunState без правил владеющих stories
  (classes-enchantments/dice-types/consumables) — instant пуст, beerCharacters undefined;
  владеющие stories расширяют эту единую сборку (граница EPIC damage-order). Числа
  data-driven; игровых литералов в модуле нет.
- `npm run typecheck` — чисто; `npm run test:engine` — 801 passed (35 файлов);
  `npm run test:game` — 804 passed (36 файлов). Защищённые наборы не сломаны:
  compute_damage_core 34 / multiplier_groups 22 / cross_immunity_vulnerability 41 /
  ghost_filter 25 / situational_dice 31 / knight_instant 26 / incoming_damage 48;
  engine_isolation и hardcode guard чистые (damage-context.ts скан clean в составе теста);
  registry_pipeline зелёный; golden-snapshot не менялся.
- Примечание: в первом полном прогоне test:engine зафиксировано транзитное падение
  registry_pipeline (песочница «испорченный артефакт», параллельная активность соседних
  stories); повторные полные прогоны test:engine/test:game — все зелёные. К модулю
  story-008 отношения не имеет (damage-context.ts не участвует в генерации реестра).

---

## Dependencies

- Depends on: Story 001 (computeDamage), Story 005 (splitDraw), dice-scoring-004 (видимость) must be DONE
- Unlocks: turn-machine-007 (факт RECORD), Presentation (превью UI)