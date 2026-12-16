# Story 003: replay(record) — детерминированное проигрывание, инкрементальное сравнение и отказ версии

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/ux/master-panel.md` («Детерминированный replay»), `design/gdd/custom-dice.md` (воспроизводимость), `design/gdd/rewards-events.md` (replay по журналу, без undo/redo)
**Requirement**: `TR-ux-018`, `TR-rewards-009`, `TR-custom-dice-008` (механизм детерминизма)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010: Replay и персистентность (ревизия 2026-11-20); ADR-0006: RNG-потоки (ревизия 2026-11-20)
**ADR Decision Summary**: `replay(record)` → последовательный reduce от `createInitialState(version)`; возвращает `{final, ok, divergedAt?, error?}`; инкрементальное сравнение (хеш-цепочка журнала + ветви RunState), НЕ полная сериализация на каждом шаге и НЕ массив всех RunState (O(N²) запрещены). Несовместимая версия → отказ с причиной, не молчаливое проигрывание как текущая. Отклонённые Action в журнал не попадают; RNG не продвигается reject-ом.

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (чистый TS engine) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0010): экспорт/импорт JSON воспроизводит каждое состояние и журнал; несовместимая версия не проигрывается молча. Полная пошаговая сверка сериализованного RunState допустима только в golden-run тестах на коротких эталонах (Story 005).

**Control Manifest Rules (this layer)**:
- Required: replay — `createInitialState(version)` + последовательный reduce, инкрементальное сравнение (хеш-цепочка журнала + ветви RunState), без массива снимков; несовместимая версия не проигрывается молча (ADR-0010). Равенство режимов — компаратор `equalModuloMode` (ADR-0006; engine-core story-009, не дублируется).
- Forbidden: плоский append журнала / полная сериализация RunState на каждом шаге replay (O(N²), C2); массив всех RunState (O(N²) памяти); молчаливое проигрывание несовместимой версии.
- Guardrail: reduce ≤ 5 мс / конец хода ≤ 16 мс; RunState + журнал ≤ 10 МБ; replay O(N) при инкрементальном сравнении.

---

## Acceptance Criteria

*From GDD `design/ux/master-panel.md` + ADR-0010 (ревизия 2026-11-20), scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: `replay(record)` проигрывает actions последовательным reduce от `createInitialState(record.version)` (1 вызов createInitialState, ровно N вызовов reduce по порядку); возвращает `ReplayResult {final, ok, divergedAt?, error?}`. **Массив всех RunState НЕ материализуется**: удерживаемых состояний ≤ 2 (prev/current) — измеримый seam: шпион reduce (счётчик вызовов) + статический скан/тестовый счётчик удержания (без накопления массива состояний; не через GC/FinalizationRegistry). Мутация «массив снимков» → структурный тест падает.
- [x] AC-2: Версионирование: несовместимая/неизвестная `version` → `{ok:false, error: непустая русская причина}`, действия не проигрываются (**0 вызовов reduce** — счётчик); молчаливое проигрывание как текущая версия запрещено; version === current → ok:true. Мутация «играть любую версию» → тест падает.
- [x] AC-3: Детерминизм и расхождения: два прогона одной записи → идентичный final (journal.hash+length, rng.world/playerRolls, HP/стол/банк). **Контракт reject при проигрывании**: запись содержит только принятые Action; reject на шаге k = повреждённая/расходящаяся запись → `{ok:false, divergedAt:k, error: русская причина}` (не молчаливое продолжение); reject не попадает в журнал, RNG на шаге k не продвинут. **Источник эталона для divergedAt зафиксирован: опциональный параметр `replay(record, reference?)`** (эталонный прогон/состояния передаёт golden-харнес; без reference divergedAt отсутствует); `divergedAt` — **0-based индекс action** первого расхождения; сравнение инкрементальное (хеш-цепочка журнала O(1) + изменённые ветви RunState), без полной сериализации на шаг.
- [x] AC-4: Физический и виртуальный прогоны одной партии (одинаковые фактические грани/действия) после replay дают `equalModuloMode(finalV, finalP) === true` (компаратор engine-core story-009, не дублируется); строгий deep-equal падает by design (rng.playerRolls и mode-записи журнала различаются); rng.world идентичен. ENTER_FACES не продвигает ни один поток. Намеренно иные грани → equalModuloMode false (чувствительность). *(Реализация: reduce-цепочки от roll-фикстуры + replay-детерминизм отдельно — см. Test Evidence, отклонение 1; полный behavioral replay DEFERRED Core turn-machine.)*

---

## Implementation Notes

*Derived from ADR-0010 Decision / Key Interfaces:*

- Сигнатура: `replay(record: RunRecord, reference?: ReplayReference): ReplayResult`; `ReplayResult = { final: RunState; ok: boolean; divergedAt?: number; error?: string }` (ADR-0010). Опциональный reference — эталон для инкрементального сравнения (golden-харнес Story 005); production replay без reference возвращает финальное состояние, divergedAt только при reject/расхождении с эталоном.
- Проверка версии ДО проигрывания: `createInitialState(record.version)` отказывает на неизвестной версии (engine-core 005) → replay возвращает `{ok:false, error}` без вызовов reduce; поддерживается только текущая версия reducer-а, миграции — явные (будущее).
- Проигрывание: `let state = createInitialState(record.version)`; для каждого action — `reduce(state, action)`; при `rejected !== null` → `{ok:false, divergedAt:i, error:rejected}` (0-based индекс); удерживаются только prev/current (для инкрементального сравнения ветвей), массив снимков не строится.
- Инкрементальное сравнение с reference: корневой hash+length журнала (O(1), engine-core 004) + сравнение изменённых ветвей RunState (RNG/HP/стол/банк); при расхождении журнала — локализация первого расходящегося сегмента/записи (engine-core 004). Полная JSON-сериализация состояния на каждом шаге запрещена (O(N²) байт); допустима только в коротких golden-run фикстурах (Story 005).
- equalModuloMode импортируется из engine-core story-009 (контракт RNG/replay-модуля); не реализуется заново.
- Чистота: без часов/DOM/Storage; детерминизм от сида записи (материализованный INIT_RUN — Story 001/002).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: serializeRun/валидация записи; Story 002: обработчик INIT_RUN/generateRun.
- Story 004: NEW_RUN (сброс) и replay записи с двумя забегами.
- Story 005: экспорт/импорт end-to-end, golden-run фикстура и эталон, бюджеты длинной партии.
- equalModuloMode и структурно-разделяемый журнал — engine-core stories 009/004 (используются, не дублируются).
- Персистентность (Storage) — Story 006 (app-адаптер, Blocked до app store).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: GAPS → REVISED). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: последовательный reduce, O(1) снимков
  - Given: валидная запись (N actions, напр. 50); шпионы createInitialState (счётчик) и reduce (счётчик); seam счёта удерживаемых состояний (статический скан/тестовый счётчик, не GC)
  - When: replay(record)
  - Then: createInitialState вызван 1 раз с record.version; reduce ровно N раз по порядку; {final, ok:true}; удерживаемых состояний ≤2 (prev/current); final совпадает с прямой reduce-цепочкой
  - Edge cases: N=1 ([INIT_RUN]); мутация «массив снимков» (in-memory patch) → структурный тест красный, restore → зелёный; полной JSON-сериализации на шаг нет (счётчик = O(1)/шаг)

- **AC-2**: несовместимая версия не проигрывается
  - Given: записи version = current+1 / неизвестная (999) / current−1; шпион reduce
  - When: replay(record) на каждый случай
  - Then: {ok:false, error: непустая русская причина}; reduce вызван 0 раз; молчаливого проигрывания как текущая версия нет
  - Edge cases: version===current → ok:true (положительный контроль); мутация «играть любую версию» (skip проверки) → тест красный (счётчик reduce>0), restore → зелёный; нечисловая версия — граница с валидацией импорта (Story 006)

- **AC-3**: детерминизм, reject-и, divergedAt
  - Given: (a) валидная запись; (b) запись с нелегальным action на индексе k (сконструирован); (c) эталонный прогон, переданный как reference
  - When: replay дважды для (a); replay(b); replay(record, reference) для (c)
  - Then: (a) два final идентичны: journal.hash+length, rng.world/playerRolls, HP/стол/банк; (b) reject не попал в журнал, RNG на шаге k не продвинут (счётчик), результат {ok:false, divergedAt:k, error: русская}; (c) divergedAt = 0-based индекс первого расхождения; сравнение инкрементальное (хеш журнала O(1)+изменённые ветви), без полной сериализации на шаг
  - Edge cases: расхождение на индексе 0 (битый INIT_RUN) и на последнем; идентичный эталон → divergedAt отсутствует, ok:true; два reject подряд — фиксируется первый; без reference divergedAt отсутствует при успешном проигрывании

- **AC-4**: физика/виртуал равны modulo mode
  - Given: виртуальная запись R_v (ROLL, сид S); прогон → извлечены фактические грани каждого броска; физическая запись R_p с ENTER_FACES тех же граней (те же цели/прочие действия)
  - When: replay(R_v); replay(R_p)
  - Then: equalModuloMode(finalV, finalP) === true (компаратор engine-core 009, не дублируется); строгий deepEqual(finalV, finalP) === false by design (rng.playerRolls и mode-записи журнала различаются); rng.world идентичен
  - Edge cases: ENTER_FACES не продвигает ни один поток (счётчик draws); намеренно иные грани → equalModuloMode false (чувствительность); полная пошаговая сериализация — только в коротких golden-фикстурах (Story 005), не здесь

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/replay.test.ts` — exists and passes (21 тест: AC-1 ×6, AC-2 ×5, AC-3 ×10).
- Integration (равенство режимов AC-4): `tests/integration/engine/replay_modes.test.ts` — exists and passes (8 тестов: кросс-режимное равенство ×5 + replay-детерминизм ×3).

**Status**: [x] Complete (2026-11-24)

**Проверки (фактические результаты, 2026-11-24)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests/tsconfig.json).
- `npm run test:engine` — 19 файлов, 328 тестов зелёные (включая replay_serialize 17 — не сломаны).
- `npm run test:game` — 20 файлов, 331 тест зелёный.
- engine_isolation: replay.ts — 0 нарушений (скан в replay.test.ts AC-3 + общий engine_isolation.test.ts).

**Реализация**:
- `src/engine/src/core/replay.ts` — `replay(record, reference?)`, `ReplayResult`, `ReplayReference` (+ существующие RunRecord/serializeRun story-001). Проверка версии ДО reduce (createInitialState(record.version) отказ → {ok:false, error}, reduce×0); последовательный reduce, удерживаются только prev/current (≤2); reject на шаге k → {ok:false, divergedAt:k, error}, остановка; инкрементальное сравнение с reference (journalsEqual O(1) + структурные ветви RunState, firstDivergence локализует расхождение журнала); без полной JSON-сериализации на шаг. equalModuloMode НЕ дублируется (импорт в тестах AC-4 из core/mode-equality.ts).
- `ReplayReference = { states: readonly RunState[] }` — эталонные состояния ПОСЛЕ каждого действия (0-based); материализует golden-харнес (story-005), production replay без reference.

**Отклонения (согласованы с Main 2026-11-24)**:
1. **AC-4 равенство режимов проверено на reduce-цепочках от roll-фикстуры** (паттерн story-009 mode_equality.test.ts); полный replay behavioral-партии (altar→roll→броски) DEFERRED Core turn-machine — переход altar→roll появится в Core-эпике. В Foundation-каркасе из blank-state достижимы только INIT_RUN/SET_AUTO_ROLLS (фаза altar), поэтому replay(record) от createInitialState не может принять ROLL/ENTER_FACES; буква «replay обеих» для полного behavioral flow закрывается в Core/golden-run (story-005 эталон — короткая фикстура). Replay-детерминизм проверен отдельно на достижимых записях.
2. **Минимальная адаптация тест-инфраструктуры replay_serialize.test.ts** (прецедент story-002 deviation 2): replay.ts получил runtime-импорты (reducer/state/journal) — загрузчик мутантов `loadReplayMutant` расширен dep/specifier rewrite под новые зависимости. Ассерты/логика тестов НЕ изменены; все 17 тестов зелёные.
3. **final при отказе версии** — blank-state текущей версии (заполнитель обязательного поля ReplayResult.final по сигнатуре ADR-0010); запись не проигрывается (ok:false, reduce×0). createInitialState вызывается дважды: ×1 с record.version (проверка) + ×1 blank-заполнитель; счётчик reduce = 0.

**Файлы**:
- `src/engine/src/core/replay.ts` — replay/ReplayResult/ReplayReference (дополнен модуль story-001).
- `tests/unit/engine/replay.test.ts` (новый) — 21 тест.
- `tests/integration/engine/replay_modes.test.ts` (новый) — 8 тестов.
- `tests/unit/engine/replay_serialize.test.ts` — адаптация загрузчика мутантов (см. отклонение 2).

---

## Dependencies

- Depends on: Story 001, Story 002 must be DONE; внешние (эпик foundation-engine-core): story-004 (журнал/хеш-цепочка), story-005 (createInitialState), story-006 (reduce), story-009 (equalModuloMode) must be DONE
- Unlocks: Story 004, Story 005, Story 006
