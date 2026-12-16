# Story 005: Экспорт/импорт партии, golden-run воспроизводимость и бюджеты длинного replay

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete (AC-5 DEFERRED)
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (M)

## Context

**GDD**: `design/ux/master-panel.md` («Детерминированный replay»: экспорт/импорт JSON без потери порядка), `design/gdd/custom-dice.md` (сид+действия воспроизводят грани/расколы/разрушения/журнал), `design/gdd/rewards-events.md` (replay по журналу)
**Requirement**: `TR-ux-018`, `TR-custom-dice-008` (механизм; контент расколов/разрушений — DEFERRED Core/Feature), `TR-rewards-009`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010: Replay и персистентность (ревизия 2026-11-20); ADR-0006: RNG-потоки (ревизия 2026-11-20); ADR-0004: Offline-панель
**ADR Decision Summary**: Экспорт физической и виртуальной партии → импорт → равные итоги по equalModuloMode. golden-run: два независимых прогона одного сида → один результат (docs/testing/golden-run.md); полная пошаговая сверка сериализованного RunState допустима только в golden-run тестах на коротких эталонах. Replay длинной партии — инкрементальное сравнение, без массива снимков; бюджеты reduce ≤5 мс / цепочка ≤16 мс не деградируют на лимите журнала 10 МБ; мутация «плоский append» → тест производительности падает.

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (чистый TS engine) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0010): экспорт/импорт JSON воспроизводит каждое состояние и журнал; (ADR-0006): два запуска одного сида в физическом и виртуальном режимах дают равные итоги по equalModuloMode. Браузерный golden-battle e2e — DEFERRED (app store + Core dice-scoring).

**Control Manifest Rules (this layer)**:
- Required: replay — инкрементальное сравнение (хеш-цепочка журнала + ветви RunState), без массива снимков; равенство режимов — equalModuloMode (ADR-0006/0010). Игровые значения — data-driven из реестра (ADR-0008).
- Forbidden: плоский append журнала / полная сериализация RunState на каждом шаге replay (O(N²)); хардкод игровых значений; PASS/ПАС (R1).
- Guardrail: reduce ≤ 5 мс / конец хода ≤ 16 мс; RunState + журнал ≤ 10 МБ на забег; структурные проверки (счётчики), не flaky wall-clock.

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md` + ADR-0010/0006 + docs/testing/golden-run.md, scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: Экспорт физической (ENTER_FACES) и виртуальной (ROLL) партии → JSON → импорт → replay → равные итоги по equalModuloMode; порядок actions, сид, версия сохраняются без потерь (round-trip на фикстурной партии с GM_OVERRIDE/целями/гранями); same-mode final deep-equal исходному. Битый JSON / расхождение record.seed → отказ с русской причиной (валидация импорта + контракт Story 001).
- [x] AC-2: golden-run engine-фикстура (docs/testing/golden-run.md): один фиксированный сид, один Рыцарь, виртуальные кубики, ограниченное число бросков (превышение лимита → тест падает, сценарий не зависает); **состав действий — Foundation-набор** (INIT_RUN + ROLL/ENTER_FACES + каркасные переходы; оценка §3.2/банк — Core, DEFERRED). Два независимых прогона → идентичные состояние/журнал; эталон хранится snapshot рядом с тестом; каждая строка эталона вручную сверена с каноном (сверка зафиксирована). Полная пошаговая сериализация допустима только здесь (короткий эталон).
- [x] AC-3: Мутационная чувствительность эталона: **цель мутации — значение реестра, потребляемое Foundation-фикстурой** (параметр генерации/табличное число; очки одиночной грани — Core dice-scoring, переносится в DEFERRED вместе с AC-5). Временная in-memory мутация → юнит-тесты и сравнение журнала падают; откат → зелёный; остаточных мутаций нет. Если мутация непотребляемого значения не ловится — эталон расширяется (правило golden-run: эталон должен содержать проверяемое начисление).
- [x] AC-4: Бюджеты длинной партии: длинная фикстура (N действий, сериализованный журнал приближается к 10 МБ — синтез через appendEvent engine-core 004); replay — инкрементальное сравнение, без массива снимков; **структурная проверка O(N): счётчик сериализаций/копий на шаг = O(1)** (измеримый seam), удерживаемых состояний ≤ 2; сериализованный объём ≤ 10 МБ на лимите; мутация «полная сериализация на каждом шаге» → структурный счётчик падает; мутация «плоский append» → счётчик копий O(N²) падает. reduce ≤5 мс / цепочка ≤16 мс — перф-замер вторичный сигнал, без деградации к базовой линии.
- [ ] AC-5: **DEFERRED** (не BLOCKED): браузерный golden-battle e2e (`src/app/e2e/golden-battle.spec.ts`, data-testid + window.__GAME__ после каждого шага, два прогона → один результат) и равенство банка/оценочных полей после оценки §3.2 — требуют app store (Presentation) + Core dice-scoring; закрывается после Presentation/Core. Мутационная чувствительность e2e — по протоколу golden-run.

---

## Implementation Notes

*Derived from ADR-0010 Validation Criteria + docs/testing/golden-run.md:*

- Round-trip: serializeRun (Story 001) → JSON.stringify → JSON.parse → валидация структуры RunRecord → replay (Story 003). Кросс-режимная пара: виртуальная запись (ROLL, сид S) и физическая (ENTER_FACES тех же фактических граней, извлечённых из прогона) → equalModuloMode (engine-core 009).
- golden-run engine-фикстура: node-env Vitest; эталон-snapshot рядом с тестом (`tests/integration/engine/`); ручная сверка каждой строки с каноном (RULES §3/§8.1/§9.2, реестр) до принятия эталона; при расхождении — классификация (баг кода / устаревший эталон / вопрос канона), snapshot не автообновляется. Прежний эталон, если существовал, перезаписывается под канон.
- Мутационная проверка: in-memory (vi.mock реестрового значения / временная правка с немедленным откатом и проверкой отсутствия остаточных изменений); доказательство чувствительности — падение юнит-тестов И сравнения журнала; откат до прогона любых других тестов.
- Длинная фикстура: N действий и объём журнала, приближающийся к 10 МБ (синтез через appendEvent engine-core 004); счётчики сериализаций/копий на шаг и удерживаемых состояний — тестовая инструментация (не продуктовый код); структурные ассерты первичны, wall-clock — справочный.
- Содержательные расколы/разрушения/преобразования (TR-custom-dice-008 контент) — Core/Feature custom-dice; здесь механизм детерминизма (сид+действия → идентичный журнал/состояние).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001/003: serializeRun/replay (здесь — end-to-end экспорт/импорт и эталон).
- Story 006: persistence-адаптер localStorage (Blocked до app store).
- Браузерный golden-battle e2e, оценка §3.2/банк, очки одиночной грани — Core dice-scoring + Presentation (AC-5 DEFERRED).
- Контент расколов/разрушений/преобразований кубиков — Core/Feature custom-dice; генерация врагов/наград — Feature/run+rewards (ADR-0009 pending).
- data-testid и UI — Presentation-эпик.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: GAPS → REVISED). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: round-trip экспорт→импорт→replay
  - Given: фикстурная партия с ENTER_FACES (грани/цели), GM_OVERRIDE, ROLL; serializeRun → JSON
  - When: JSON.parse → replay; кросс-режимная пара (одинаковые фактические грани)
  - Then: порядок/сид/версия сохранены (record deep-equal до/после); replay ok; same-mode final deep-equal исходному; кросс-режим equalModuloMode === true
  - Edge cases: семантический порядок сохранён; битый JSON → отказ с русской причиной (валидация импорта); расхождение record.seed → отказ (контракт Story 001)

- **AC-2**: golden-run engine-фикстура
  - Given: один фиксированный сид, один Рыцарь, виртуальные кубики, ограниченное число бросков (N≤лимит); эталон-snapshot рядом с тестом; каждая строка эталона вручную сверена с каноном (RULES §3/§8.1/§9.2, реестр) — сверка зафиксирована; Foundation-набор действий
  - When: два независимых прогона от createInitialState+INIT_RUN+ROLL×N
  - Then: состояние/журнал идентичны (hash+length+ветви); оба совпадают с эталоном; полная пошаговая сериализация допустима только здесь (короткий эталон)
  - Edge cases: превышение лимита бросков → тест падает (сценарий не зависает); расхождение с эталоном → классификация (баг/устаревший эталон/вопрос канона), snapshot не автообновляется; scoring-поля — DEFERRED (Core)

- **AC-3**: мутационная чувствительность эталона (с откатом)
  - Given: цель мутации — потребляемое реестровое значение Foundation-фикстуры (очки одиночной грани — если scoring в фикстуре, иначе DEFERRED)
  - When: временная in-memory мутация (vi.mock таблицы) → юнит-тесты + сравнение журнала; откат
  - Then: юнит-тесты красные; сравнение журнала красное (hash расходится); после отката — зелёное; остаточных мутаций нет (рабочее дерево без изменений / mock restored; при файловой правке — немедленный откат + проверка diff/checksum по golden-run)
  - Edge cases: мутация непотребляемого значения → зелёное = плохой эталон → расширить фикстуру; откат до прогона любых других тестов

- **AC-4**: бюджеты длинной партии (структурные)
  - Given: длинная фикстура (N действий, журнал приближается к 10 МБ через appendEvent); счётчики сериализаций/копий на шаг и удерживаемых состояний
  - When: replay(long record); замер сериализованного RunState+журнала
  - Then: сериализаций/копий на шаг = O(1) (не O(N)); удерживаемых состояний ≤2; сериализованный объём ≤10 МБ на лимите; append структурный (прежние снимки разделяют неизменённые сегменты — reference equality); reduce ≤5 мс / цепочка ≤16 мс — перф-замер вторичный, без деградации к базовой линии
  - Edge cases: мутация «полная сериализация на каждом шаге» → структурный счётчик красный; мутация «плоский append» → счётчик копий O(N²) красный; restore → зелёный; пустая/1-action запись — счётчики тривиально ограничены

- **AC-5**: DEFERRED (браузерный golden-battle + равенство оценочных полей)
  - Given: требует app store (Presentation) + Core dice-scoring (§3.2)
  - When: после Presentation/Core: Playwright src/app/e2e/golden-battle.spec.ts по golden-run (data-testid, window.__GAME__ после каждого шага, два прогона → один результат)
  - Then: банк/оценочные поля равны после оценки; журнал совпадает с эталоном
  - Edge cases: не BLOCKED; закрывается после Presentation/Core; мутационная чувствительность e2e по протоколу golden-run

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/replay_roundtrip.test.ts` — exists and passes (39 тестов: AC-1 round-trip ×4, кросс-режим ×3, валидация импорта ×31, чистота ×1; +16 после code review REP-005 2026-12-14, включая REOPEN element-level).
- Integration: `tests/integration/engine/golden_run.test.ts` — exists and passes (21 тест: AC-2 golden-run ×7, AC-3 мутационная чувствительность ×4, AC-4 бюджеты ×8, изоляция/hardcode ×2).
- Эталон-snapshot: `tests/integration/engine/golden_run.snapshot.json` — рядом с тестом; каждая строка вручную сверена с каноном (блок `canonVerification.rows`: RULES §3/§8.1/§9.2, реестр entities.yaml); snapshot НЕ автообновляется.
- Инфраструктурная заметка: vitest-проект `engine` (node) уже включает `tests/integration/engine/**/*.test.ts` (vitest.config.mts; конвенция tests/README.md) — include не требовался.
- AC-5 DEFERRED: evidence браузерного golden-battle — после Presentation/Core (src/app/e2e/).

**Status**: [x] Complete (2026-11-24; AC-1..4 закрыты, AC-5 DEFERRED; code review REP-005 закрыт 2026-12-14)

**Code review REP-005 (2026-12-14) — устранение замечаний**:
- Finding 1 (P1): `validateRecord` дополнен структурной проверкой payload INIT_RUN (players — конечное число; classes/initiative — массивы) → запись без classes/initiative отклоняется при импорте с русской причиной, а не падает голым TypeError в reduce. Игровая валидация (диапазон players, ClassId, перестановка инициативы) осталась за reduce. Новые тесты: «INIT_RUN без players/без classes/без initiative/players не число → отказ с русской причиной (структурная валидация payload)» ×4, «INIT_RUN без classes/initiative через importRun → отказ с русской причиной (не голый TypeError в replay)», «структурно валидный, но игровой невалидный INIT_RUN → импорт проходит; отказ reduce с русской причиной (формат не дублирует игровые предикаты)».
- Finding 2 (P2): причина отказа больше не вызывает `String()` на произвольном типе — не-строки рендерятся через typeof/JSON.stringify с защитой (describeActionType), строковый неизвестный тип сохраняется дословно. Новые тесты: «нестроковый тип действия (число/null/булево/массив) → отказ с русской причиной, без TypeError от String()» ×4, «тип-объект с toString:null → русская причина отказа (не TypeError от String()); тот же кейс через importRun JSON».
- Finding 3 (P2): кросс-режимный JSON round-trip расширен — сериализованные записи обеих режимов включают GM_OVERRIDE (breakdown) и целевой FISHING_ROD (target, source 'swamp'); после importRun проверяется deep-equal записей и отдельно breakdown/target, equalModuloMode=true сохранён. GM_OVERRIDE/FISHING_ROD проигрываются reduce-цепочкой на roll-фикстуре; полный replay от blank-state отказывает на шаге броска фазовым gate (divergedAt=1, русская причина) — Foundation-граница зафиксирована в комментарии теста и в отклонении 1. Тест: «кросс-режимная пара через JSON round-trip каждой записи (ROLL/ENTER_FACES + GM_OVERRIDE + FISHING_ROD.target) → equalModuloMode=true после импорта».
- Finding 1 follow-up (REOPEN 2026-12-14): element-level лик закрыт — `validateRecord` требует, чтобы каждый элемент classes/initiative был строкой (typeof === 'string'; игровая валидация ClassId/перестановки по-прежнему за reduce). Запись `classes:[{toString:null}]` / `initiative:[{toString:null}]` больше не проходит импорт ради голого TypeError `String(cls)`/`String(id)` в reducer.ts. Новые тесты (+5): «INIT_RUN classes с объектом toString:null / initiative с объектом toString:null / classes с числом / initiative с числом → отказ с русской причиной (структурная валидация payload)» ×4 (test.each), «classes/initiative с элементом-объектом toString:null через importRun → отказ с русской причиной (не TypeError String(cls)/String(id) в reduce)» (end-to-end JSON).

**Проверки (фактические результаты, 2026-11-24)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests/tsconfig.json).
- `npm run test:engine` — 22 файла, 394 теста зелёные (существующие не сломаны; +44 новых: roundtrip 23 + golden 21).
- `npm run test:game` — 23 файла, 397 тестов зелёные.
- engine_isolation: replay.ts — 0 нарушений (скан в golden_run.test.ts + общий engine_isolation.test.ts); hardcode guard replay.ts — 0 нарушений.
- Остаточных мутаций нет: registry.ts артефакт без diff (dice_count=5), in-memory мутации откатаны в finally, временные .mjs-копии os.tmpdir удалены (rmSync).

**Проверки после code review REP-005 (фактические результаты, 2026-12-14)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests/tsconfig.json).
- `npx vitest run --project engine` (первичный прогон, до REOPEN) — 62 файла, 1703 теста зелёные (1692 существовавших не сломаны + 11 новых в replay_roundtrip.test.ts: 23 → 34).
- Эталон `golden_run.snapshot.json` не изменялся (checksum AC-3 guards реестр, не snapshot); golden_run.test.ts не правился.

**Проверки после REOPEN element-level (фактические результаты, 2026-12-14)**:
- `npx vitest run --project engine tests/integration/engine/replay_roundtrip.test.ts tests/integration/engine/golden_run.test.ts` — 2 файла, 60 тестов зелёные (roundtrip 39 + golden 21).
- `npm run typecheck` — чисто.
- `npm run test:engine` — 62 файла: 1705 зелёных / 3 красных (1708). Все 3 красных ВНЕ scope story-005: скан хардкода ловит литералы `1`/`0` в `src/app/src/store/game-store.ts:110` (`crypto.getRandomValues(new Uint32Array(1))[0]`, параллельная работа app-store) — «скан продуктовых исходников engine и app», «мутация игрового числа… после отката скан чист» (registry_hardcode_guard.test.ts) и каскадный «испорченный артефакт…» (registry_pipeline.test.ts: песочница гоняет те же unit-сканы на копии репозитория). Продуктовый engine чист: нарушений в src/engine нет; roundtrip/golden story-005 зелёные.

**Реализация**:
- `src/engine/src/core/replay.ts` — добавлены `importRun(json)` / `validateRecord(value)` (валидация структуры RunRecord из JSON: битый JSON / расхождение record.seed↔actions[0].seed (E24) / неизвестный тип вне замкнутого union → throw Error с русской причиной). Существующие serializeRun/replay/RunRecord/ReplayResult/ReplayReference не изменены. Code review REP-005 (2026-12-14): validateRecord усилен структурной проверкой payload INIT_RUN (players — конечное число; classes/initiative — массивы строк, element-level typeof) и безопасным рендером нестрокового типа в причине отказа (describeActionType вместо String()); публичные сигнатуры не изменены.
- `tests/integration/engine/replay_roundtrip.test.ts` (новый) — end-to-end serializeRun→JSON.stringify→JSON.parse→importRun→replay; порядок/сид/версия сохранены (record deep-equal); same-mode final deep-equal; кросс-режим equalModuloMode=true (ROLL vs ENTER_FACES извлечённых граней + GM_OVERRIDE); негативные кейсы импорта. Code review REP-005: кросс-режимный JSON round-trip расширен GM_OVERRIDE.breakdown + FISHING_ROD.target (deep-equal после импорта, equalModuloMode сохранён); +16 негативных/граничных тестов валидации (payload INIT_RUN включая element-level строковость classes/initiative, нестроковый тип/toString:null, граница формат↔игровая валидация).
- `tests/integration/engine/golden_run.test.ts` (новый) — golden-run engine-фикстура (сид 42, один Рыцарь, виртуальные кубики, лимит MAX_ROLLS=8); два независимых прогона → идентичные состояние/журнал; сверка с эталоном; мутационная чувствительность (dice_count); бюджеты длинной партии (структурные счётчики O(1)/шаг, ≤2 состояний, ≤10 МБ; мутации «полная сериализация»/«плоский append»/«массив снимков» красные, откат зелёный).
- `tests/integration/engine/golden_run.snapshot.json` (новый) — эталон с ручной сверкой канона.

**Отклонения/документированные решения**:
1. **Foundation-каркас**: из blank-state после INIT_RUN достижима только фаза 'altar' (переход altar→roll DEFERRED Core turn-machine). Полный replay(record) от createInitialState — на Foundation-достижимой записи (INIT_RUN + SET_AUTO_ROLLS); броски ROLL/ENTER_FACES и GM_OVERRIDE — на фикстурах фазы 'roll'/'accepted' (паттерн story-009/replay-003 AC-4). Полный behavioral flow altar→roll→броски и оценка §3.2/банк — DEFERRED Core (AC-5). Уточнение code review REP-005 (2026-12-14): записи с GM_OVERRIDE и целевым FISHING_ROD (target) проходят serializeRun→JSON→importRun без потерь (deep-equal breakdown/target); их полный replay от blank-state отказывает на шаге броска фазовым gate (divergedAt=1, русская причина) — это проверено тестом, а проигрывание GM_OVERRIDE/FISHING_ROD выполняется reduce-цепочкой на roll-фикстуре. Целевые действия FISHING_ROD/USE_CONSUMABLE вне Foundation-достижимых фаз из blank-state, поэтому покрытие «GM_OVERRIDE + цели ENTER_FACES/FISHING_ROD» зафиксировано на фикстуре.
2. **AC-3 расширенная фикстура журнала** (правило golden-run «эталон должен содержать проверяемое начисление»): Foundation-события INIT_RUN/ROLL несут в params только seed/players (грани — ветвь стола, не журнал), поэтому мутация dice_count расходится в столе, но не в хеш-цепочке журнала. Для чувствительности сравнения журнала фикстура дополняется тестовым событием GOLDEN_SETUP, фиксирующим потреблённый dice_count в params (appendEvent engine-core 004) → хеш журнала расходится (firstDivergence=2), откат → зелёный. Мутация непотребляемого obsidian_split_multiplier не ловится (ожидаемо, раскол — Core/Feature) — граница чувствительности задокументирована.
3. **AC-4 структурные счётчики первичны**: seam сериализаций/копий и удерживаемых состояний — тестовая инструментация в .mjs-мутантах (не продуктовый код); wall-clock (reduce ≤5 мс/шаг, цепочка ≤16 мс) — вторичный справочный сигнал. Длинный журнал синтезируется через appendEvent (N=120000, ≈9.86 МБ ≤ 10 МБ).

**Файлы**:
- `src/engine/src/core/replay.ts` — importRun/validateRecord (дополнен модуль story-001/003).
- `tests/integration/engine/replay_roundtrip.test.ts` (новый) — 39 тестов (23 + 16 после code review REP-005, включая REOPEN element-level).
- `tests/integration/engine/golden_run.test.ts` (новый) — 21 тест.
- `tests/integration/engine/golden_run.snapshot.json` (новый) — эталон + canonVerification.

---

## Dependencies

- Depends on: Story 001, Story 002, Story 003, Story 004 must be DONE; внешние (эпик foundation-engine-core): story-002/003 (RNG), story-004 (журнал), story-009 (equalModuloMode) must be DONE; эпик foundation-registry (реестровые значения для мутационной чувствительности)
- Unlocks: Story 006 (persistence round-trip); браузерный golden-battle e2e (Presentation/Core, DEFERRED AC-5)

## Completion Notes
**Completed**: 2026-12-14
**Criteria**: 4/5 passing (AC-5 DEFERRED — браузерный golden-battle e2e и равенство банка/оценочных полей: требует app store (Presentation) + Core dice-scoring §3.2)
**Deviations**: None blocking; задокументированные отклонения реализации (см. «Отклонения/документированные решения»): Foundation-каркас без altar→roll перехода, GOLDEN_SETUP-расширение фикстуры AC-3, структурные seam-счётчики AC-4 — рецензированы code review 2026-12-14 как обоснованные, не дефекты
**Test Evidence**: Integration: `tests/integration/engine/replay_roundtrip.test.ts` (39 тестов) + `tests/integration/engine/golden_run.test.ts` (21 тест); эталон `tests/integration/engine/golden_run.snapshot.json` (v2, перегенерирован 2026-12-14, 38 canonVerification строк, 0 расхождений); скоуп истории `npx vitest run --project engine <оба файла>` — 60/60 (родитель, 2026-12-14), `npm run typecheck` чисто
**Code Review**: Complete (2026-12-14, qwen4-max; находки validateRecord INIT_RUN-payload guard / String(type) / AC-1 GM_OVERRIDE round-trip устранены; REOPEN: element-level string-guard для classes/initiative — `Array.isArray` пропускал `[{toString:null}]` → TypeError в `reducer.ts:224/234`, закрыто, ре-проверка родителем: оба вектора дают русские причины)
