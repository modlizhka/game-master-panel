# Story 004: Пустыня — видимость разбивки и запрет оверрайда

> **Epic**: Core — Dice Scoring
> **Status**: Complete
> **Layer**: Core
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/dice-scoring.md` (AC: вне Пустыни движок показывает выбранную авто-разбивку в окне до оценки; в Пустыне разбивка и сумма скрыты до раскрытия при ЗАПИСИ/сгорании (Q9); оверрайд в Пустыне отклоняется), `design/gdd/damage-order.md` (E22: границы скрытия)
**Requirement**: `TR-dice-scoring-008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизия 2026-11-20)
**ADR Decision Summary**: В Пустыне (§8.4) грани скрыты; разбивка и сумма скрыты до раскрытия при ЗАПИСИ (§3.4) и сгорании (§3.5); GM_OVERRIDE недоступен (грани скрыты). Движок вычисляет предикат видимости и отдаёт UI как состояние; UI не реализует механику скрытия сам. Расчёт тот же, видимость другая.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: предикат видимости вычисляется движком из локации/фазы; reject GM_OVERRIDE в Пустыне не меняет state/RNG.

**Control Manifest Rules (this layer)**:
- Required: зачётность = свойство грани; предикат легальности/видимости проверяется движком; расчёт в Пустыне тот же (видимость другая).
- Forbidden: вторая реализация механики скрытия в UI; GM_OVERRIDE в Пустыне; раскрытие разбивки до ЗАПИСИ/сгорания.
- Guardrail: reduce ≤ 5 мс; предикат O(1).

---

## Acceptance Criteria

*From GDD `design/gdd/dice-scoring.md` + RULES.md §8.4 (Q9/E22), scoped to this story:*

- [x] AC-1: Вне Пустыни движок предоставляет выбранную автоматическую разбивку в окне до оценки (видима); в Пустыне разбивка и сумма скрыты до раскрытия. Предикат видимости вычисляется движком из локации (`battle.location === 'desert'`) и фазы; UI читает его как состояние.
- [x] AC-2: GM_OVERRIDE в Пустыне отклоняется с русской причиной без изменения state/RNG/журнала (грани скрыты, §8.4); вне Пустыни в окне — принимается (story 003).
- [x] AC-3: Раскрытие разбивки/суммы происходит при ЗАПИСИ (RECORD) и при сгорании (§3.5) — движок переводит состояние в «раскрыто»; до раскрытия в Пустыне видны только зачётность костей (какие можно перебросить) и остаток закреплений (E22), но не сумма/разбивка/закреплённая часть.
- [x] AC-4: Расчёт оценки в Пустыне идентичен расчёту вне Пустыни (те же грани → та же сумма/разбивка в состоянии); скрытие — только видимость, не вычисление. HP врага фактический, не замораживается.

---

## Implementation Notes

*Derived from ADR-0002 + RULES.md §8.4 (Q9/E22):*

- Предикат видимости — чистая функция движка (напр. в scoring или policy): читает `battle.location` и фазу/флаг раскрытия; возвращает состояние видимости для UI. Не мутирует state/RNG. Флаг раскрытия в RunState (сериализуемый) — устанавливается при RECORD/сгорании (turn-machine-007/008 оркеструют; здесь контракт и тест).
- Обработчик GM_OVERRIDE: gate Пустыни ДО validateBreakdown — `battle.location === 'desert'` → reject «Оверрайд недоступен в Пустыне: грани скрыты» (русская причина), state referentially equal.
- Видимость не влияет на scoreRoll/computeDamage: расчёт тот же. Тест сравнивает сумму/разбивку в состоянии при desert/glade на одинаковых гранях — идентичны; различается только предикат видимости.
- Границы E22 (закреплённая часть не видна, остаток закреплений виден, грани атаки врага скрыты) — движковый предикат отдаёт UI; UI-рендер — Presentation (TR-ux-012). Здесь — движковая часть.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 003: предикат легальности разбивки, окно/инвалидация (здесь — gate Пустыни).
- Story turn-machine-007/008: раскрытие при RECORD/сгорании (здесь — контракт предиката).
- Story damage-order-008: превью записи скрыто в Пустыне (computeDamage).
- UI-рендер скрытия (грани/сумма/превью/закреп) — Presentation TR-ux-012.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: предикат видимости
  - Given: RunState с battle.location='glade' и 'desert', фаза 'accepted' (окно до оценки)
  - When: предикат видимости разбивки
  - Then: glade → разбивка/сумма видимы; desert → скрыты; предикат чист (state/RNG не меняются)
  - Edge cases: после раскрытия (RECORD/сгорание) desert → видимы; мутация «видимость не зависит от локации» → тест падает

- **AC-2**: запрет оверрайда в Пустыне
  - Given: desert, фаза 'accepted', легальная разбивка
  - When: GM_OVERRIDE
  - Then: reject с русской причиной; state referentially equal; RNG/журнал не меняются; вне Пустыни (glade) тот же оверрайд принят
  - Edge cases: мутация «оверрайд в Пустыне проходит» → тест падает

- **AC-3**: границы скрытия E22
  - Given: desert до раскрытия; закреплённая часть банка > 0
  - When: предикат видимости полей
  - Then: зачётность костей видна (какие перебросить); остаток закреплений виден; сумма/разбивка/закреплённая часть скрыты; грани атаки врага скрыты
  - Edge cases: раскрытие при RECORD и при сгорании открывает сумму/разбивку; мутация «закреплённая часть видна в Пустыне» → тест падает

- **AC-4**: расчёт идентичен
  - Given: одинаковые грани, desert vs glade
  - When: scoreRoll / EVALUATE_ROLL (начисление — turn-machine-004, здесь чистая оценка)
  - Then: сумма/разбивка в состоянии идентичны; различается только предикат видимости; HP врага фактический
  - Edge cases: мутация «Пустыня меняет расчёт» → тест падает

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/desert_visibility.test.ts` — must exist and pass

**Status**: [x] Created — `tests/integration/engine/desert_visibility.test.ts` (34 теста, все зелёные, 2026-11-24)

**Verification (2026-11-24)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests).
- `npm run test:engine` — 26 файлов / 520 тестов passed (486 существующих не сломаны; reducer_contract 25, gm_override 38, score_roll 26, golden_run 21, registry_pipeline 11, engine_isolation и hardcode guard чистые).
- `npm run test:game` — 27 файлов / 523 теста passed.
- Реализация: `scoring/visibility.ts` — чистый O(1)-предикат `desertVisibility(state)` (только type-импорт core/state, без runtime-зависимостей): группа «грани/сумма/разбивка/превью/закреплённая часть» скрыта в Пустыне до раскрытия (`desert && !desertRevealed`); зачётность/остаток закреплений/фактический HP врага видны всегда; грани атаки врага скрыты в Пустыне (E22); GM_OVERRIDE отключён. Флаг `desertRevealed?: boolean` добавлен в RunState (сериализуемый, конвенция overrideBreakdown; НЕ в createInitialState — схема 19 полей Phase 4 не нарушена); устанавливают turn-machine-007/008 при RECORD/сгорании. Gate Пустыни в `core/reducer.ts applyGmOverride` ДО validateBreakdown/отмены: `battle.location === 'desert'` → reject «Оверрайд недоступен в Пустыне: грани скрыты», state referentially equal, RNG/журнал не меняются (инлайн-проверка без новых импортов reducer — dep-list мутант-загрузчиков siblings не адаптировался).
- Покрытие: AC-1 предикат (glade видим/desert скрыт; чистота state/RNG; после раскрытия desert видим; отсутствие флага ≡ false; вне Пустыни флаг не влияет; battle=null всё видно); AC-2 запрет (desert легальная разбивка → reject русская причина referentially equal; RNG/журнал те же; отмена пустой разбивкой тоже reject — gate ДО отмены; после раскрытия gate по локации сохраняется; glade/прочие локации принимают); AC-3 границы E22 (зачётность/остаток закреплений/HP врага видны; сумма/разбивка/закреплённая часть/превью скрыты при locked>0; грани атаки врага скрыты; раскрытие открывает группу; контракт флага сериализуем); AC-4 расчёт идентичен (scoreRoll desert/glade одинаковые грани → идентичны 110; EVALUATE_ROLL стол/авто-разбивка идентичны; различается только предикат; HP врага фактический 37).
- Мутационная чувствительность (os.tmpdir, откат rmSync): «видимость не зависит от локации» → AC-1 падает; «оверрайд в Пустыне проходит» (gate удалён) → AC-2 падает; «закреплённая часть видна в Пустыне» → AC-3 падает; «Пустыня меняет расчёт» (scoreRoll+location искажает сумму) → AC-4 падает; после отката модули чисты.
- golden-snapshot НЕ менялся; канон design/RULES.md НЕ редактировался.

---

## Dependencies

- Depends on: Story 003 (GM_OVERRIDE gate), Foundation engine-core 005/006 (схема/reduce) must be DONE
- Unlocks: damage-order-008 (превью в Пустыне), turn-machine-007/008 (раскрытие)