# Story 003: GM_OVERRIDE — предикат легальности, окно, инвалидация, отмена

> **Epic**: Core — Dice Scoring
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/dice-scoring.md` (AC: табличный тест GM_OVERRIDE на `1 1 1 5 5`: авто 110, оверрайд «все одиночные» → 40, «Сет + одиночные» — та же авто; оверрайд вне окна отклоняется; обязательства/сгорание не меняются; отмена до оценки возвращает авто-разбивку; журнал/replay фиксируют), `design/gdd/turn-machine.md` (AC: GM_OVERRIDE принимается только в окне после принятия и до оценки)
**Requirement**: `TR-dice-scoring-006`, `TR-dice-scoring-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизия 2026-11-20)
**ADR Decision Summary**: GM_OVERRIDE — действие в замкнутом union, окно «принят, не оценён» (фаза 'accepted'); допустимы любые канонические разбивки тех же граней; зачётность определяется гранью → обязательства/сгорание не меняются; банк начисляется по выбранной разбивке без пересчёта задним числом; отмена — повторный выбор авто-разбивки до оценки. Замена грани (FISHING_ROD/CHEAT_FACE) инвалидирует оверрайд → авто-разбивка новых фактических граней; повторный GM_OVERRIDE требует новой validateBreakdown. Журнал/replay фиксируют выбор.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0002): замена грани инвалидирует GM_OVERRIDE; EVALUATE_ROLL вне фазы отклоняется; reject не меняет state/RNG/журнал.

**Control Manifest Rules (this layer)**:
- Required: окно «принят, не оценён» — ENCHANT/GM_OVERRIDE/FISHING_ROD/CHEAT_FACE сосуществуют; оценку запускает явный EVALUATE_ROLL; инвалидация GM_OVERRIDE при замене грани; зачётность = свойство грани (1/5); предикат легальности разбивки проверяется движком.
- Forbidden: оверрайд вне окна/после оценки; пересчёт задним числом; нелегальная разбивка (двойное использование кости, незачётные в экземплярах); изменение обязательств/сгорания оверрайдом.
- Guardrail: reduce ≤ 5 мс; validateBreakdown O(экземпляры).

---

## Acceptance Criteria

*From GDD `design/gdd/dice-scoring.md` + RULES.md §1 (Q10) + ADR-0002, scoped to this story:*

- [x] AC-1: `validateBreakdown(faces, b)` — предикат легальности: каждая зачётная грань (1/5) покрыта ровно одним экземпляром; экземпляр удовлетворяет условиям своего типа по §1 (Сет/Каре/Роял — группа одинаковых граней соответствующего размера; стрит — только при участии всех 5 костей); незачётные грани в экземпляры не входят; двойное использование кости запрещено. Разбивка, нарушающая предикат, отклоняется без изменения состояния.
- [x] AC-2: Табличный тест на `1 1 1 5 5`: авто 110 (Сет 100 + две пятёрки 10); оверрайд «все одиночные» → 40 (легальная каноническая разбивка тех же граней); «Сет + одиночные» — та же авто-разбивка 110. Банк начисляется по выбранной разбивке (начисление — turn-machine-004; здесь выбор разбивки в состоянии окна).
- [x] AC-3: GM_OVERRIDE принимается только в фазе 'accepted' (окно после принятия, до оценки); вне окна (после оценки/в иной фазе) отклоняется с русской причиной без изменения state/RNG/журнала. Обязательства и сгорание не меняются (зачётность определяется гранью).
- [x] AC-4: Отмена до оценки — повторный выбор автоматической разбивки возвращает авто-разбивку; пересчёта задним числом нет. Журнал и replay фиксируют выбор оверрайда и отмену.
- [x] AC-5: Замена грани в окне (FISHING_ROD/CHEAT_FACE) инвалидирует выбранный оверрайд → состояние возвращается к авто-разбивке новых фактических граней; журнал фиксирует инвалидацию; повторный GM_OVERRIDE требует новой validateBreakdown по новым граням. EVALUATE_ROLL всегда идёт по фактическим граням после всех замен.

---

## Implementation Notes

*Derived from ADR-0002 (ревизия 2026-11-20) + RULES.md §1:*

- `validateBreakdown` — чистая функция в `src/engine/src/scoring/` (или рядом со score-roll): проверяет покрытие зачётных граней ровно одним экземпляром, условия типов (§1, реестр combo_scores), отсутствие двойного использования и незачётных в экземплярах. Стрит — только при 5 костях.
- Обработчик `GM_OVERRIDE` в reducer (заменяет каркасную ветку): gate фазы 'accepted' (LEGAL_PHASES уже есть); validateBreakdown по фактическим граням стола; нелегальная → reject referentially equal. Легальная → выбранная разбивка фиксируется в состоянии окна (поле выбранной разбивки RunState; схема — уточнить при реализации, сериализуемо), журнал appendEvent (выбор). Зачётность/обязательства не пересчитываются.
- Инвалидация: обработчики FISHING_ROD/CHEAT_FACE (Feature artifacts/dice-types наполняют замену грани) сбрасывают выбранную разбивку к авто новых граней + журнал инвалидации. Здесь — контракт инвалидации и тест на фикстурной замене грани; полная замена грани — Feature.
- Отмена: повторный GM_OVERRIDE с авто-разбивкой (или явный выбор авто) до оценки → авто; журнал. Начисление банка по выбранной разбивке — turn-machine-004 (EVALUATE_ROLL читает выбранную разбивку).
- В Пустыне GM_OVERRIDE недоступен — story 004 (предикат видимости); здесь gate окна/легальности.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 004: запрет GM_OVERRIDE в Пустыне, видимость разбивки.
- Story turn-machine-004: начисление банка по выбранной разбивке, EVALUATE_ROLL.
- Feature artifacts/dice-types: полная механика FISHING_ROD/CHEAT_FACE (замена грани, заряды); здесь — контракт инвалидации.
- UI-показ разбивки ГМу — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: предикат легальности
  - Given: грани `1,1,1,5,5`; разбивки: легальная (Сет 1 + 2 пятёрки), «все одиночные», нелегальные (Сет из 2 костей, стрит при 4 костях, незачётная 2 в экземпляре, кость в двух экземплярах, незакрытая зачётная грань)
  - When: validateBreakdown(faces, b)
  - Then: легальные → true; нелегальные → false; reducer GM_OVERRIDE с нелегальной → reject, state referentially equal, RNG/журнал не меняются
  - Edge cases: Роял требует 5 одинаковых; Каре 4; Сет 3; мутация «принять двойное использование» → тест падает

- **AC-2**: табличный тест §1
  - Given: `1,1,1,5,5`, фаза 'accepted'
  - When: GM_OVERRIDE «все одиночные»; GM_OVERRIDE «Сет + одиночные»
  - Then: выбранная разбивка «все одиночные» → сумма 40; «Сет + одиночные» → 110 (авто); зачётность костей не изменилась (1/5 зачётные)
  - Edge cases: оверрайд не меняет обязательства/сгорание (грань та же); мутация «оверрайд меняет зачётность» → тест падает

- **AC-3**: окно
  - Given: фазы 'accepted' / 'choice' (после оценки) / 'roll'
  - When: GM_OVERRIDE в каждой
  - Then: 'accepted' → принят (легальная разбивка); 'choice'/'roll' → reject с русской причиной, state/RNG/журнал не меняются
  - Edge cases: после EVALUATE_ROLL оверрайд недоступен; мутация «оверрайд после оценки» → тест падает

- **AC-4**: отмена и журнал
  - Given: 'accepted', выбран оверрайд «все одиночные» (40)
  - When: повторный выбор авто-разбивки до оценки; serializeRun/replay
  - Then: возвращена авто-разбивка 110; журнал содержит записи выбора и отмены; replay воспроизводит выбор (хеш-цепочка журнала совпадает)
  - Edge cases: пересчёта задним числом нет (банк до оценки не начислен); отмена после оценки невозможна

- **AC-5**: инвалидация при замене грани
  - Given: 'accepted', выбран оверрайд; фикстурная замена грани (FISHING_ROD/CHEAT_FACE меняет грань кости)
  - When: замена грани; затем EVALUATE_ROLL
  - Then: выбранный оверрайд инвалидирован → авто-разбивка новых фактических граней; журнал фиксирует инвалидацию; оценка по новым граням; повторный GM_OVERRIDE требует новой validateBreakdown
  - Edge cases: замена на ту же грань — оверрайд остаётся валидным (грани не изменились); мутация «оверрайд переживает замену грани» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/gm_override.test.ts` — must exist and pass

**Status**: [x] Created — `tests/unit/engine/gm_override.test.ts` (38 тестов, все зелёные, 2026-11-24)

**Verification (2026-11-24)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests).
- `npm run test:engine` — 25 файлов / 486 тестов passed (448 существующих не сломаны; reducer_contract 25, policy_scaffold 19, score_roll 26, registry_pipeline, engine_isolation и hardcode guard чистые).
- `npm run test:game` — 26 файлов / 489 тестов passed.
- Покрытие: AC-1 предикат (легальные Сет+пятёрки/все одиночные; нелегальные Сет из 2/стрит при 4/незачётная 2 одиночной/кость в двух/незакрытая зачётная/ссылка вне броска/очки не из реестра; размеры Роял 5/Каре 4/Сет 3; Сет двоек легален; стрит только при 5; пустой набор; чистота); AC-2 табличный §1 (авто 110, все одиночные 40, Сет+одиночные 110; банк/зачётность не меняются); AC-3 окно (accepted принят, choice/roll/прочие reject, после EVALUATE_ROLL недоступен); AC-4 отмена (повторный авто → 110, журнал выбора/отмены, replay/round-trip, банк до оценки не начислен); AC-5 инвалидация (CHEAT_FACE/FISHING_ROD → авто новых граней + журнал, та же грань не инвалидирует, повторный оверрайд требует новой валидации, EVALUATE_ROLL по фактическим граням).
- Мутационная чувствительность (os.tmpdir, откат rmSync): «принять двойное использование» → предикат падает; «оверрайд меняет зачётность» → AC-2 падает; «оверрайд после оценки» → AC-3 падает; «оверрайд переживает замену грани» → AC-5 падает; после отката модули чисты.

**Implementation**: `src/engine/src/scoring/validate-breakdown.ts` — `validateBreakdown(faces, b): boolean` (позиционные die-N, чистая, data-driven из реестра); `src/engine/src/core/reducer.ts` — обработчик GM_OVERRIDE (окно 'accepted', выбор/отмена авто, reject referentially equal), инвалидация в FISHING_ROD/CHEAT_FACE (замена грани → авто новых граней + журнал); `src/engine/src/core/state.ts` — опциональное сериализуемое поле `overrideBreakdown?: Breakdown | null` (отсутствие/null = авто). Начисление банка — turn-machine-004; запрет в Пустыне — story-004; полная механика Удочки/Мошенника — Feature artifacts/dice-types.

**Deviations (минимальные адаптации, не ассерты)**: новые runtime-импорты reducer (scoring/score-roll, scoring/validate-breakdown) потребовали расширения dep-list мутант-загрузчиков (reducer_contract/reducer_rng_gate/init_run/new_run/mode_equality/replay/replay_serialize/golden_run) и compile-фикстуры reducer_contract; каркасные фикстуры GM_OVERRIDE адаптированы под предикат (reducer_contract canonical → пустая разбивка/auto; replay_roundtrip → легальная полная разбивка); мутация «недетерминированный журнал» нацелена на каркасный блок (первое вхождение ACTION_JOURNAL_TEXT теперь в GM_OVERRIDE handler). Golden-run snapshot НЕ изменялся (поле overrideBreakdown отсутствует в blank/auto-состояниях).

---

## Dependencies

- Depends on: Story 001 (scoreRoll/авто-разбивка), Story 002 (фактические грани), Foundation engine-core 006/008 (reduce/окно) must be DONE
- Unlocks: Story 004 (Пустыня); turn-machine-004 (начисление по выбранной разбивке)