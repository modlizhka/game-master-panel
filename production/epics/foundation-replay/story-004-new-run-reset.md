# Story 004: NEW_RUN — полный сброс забега и replay от начального состояния

> **Epic**: Foundation — Replay & Persistence
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/combo-upgrades.md` (полный сброс очищает уровни, §5.4), `design/gdd/run-floors-enemies.md` (полная гибель — сброс забега), `design/ux/master-panel.md` (экран поражения → новый забег)
**Requirement**: `TR-combo-007`, `TR-run-011` (engine-аспект), `TR-ux-017` (engine-часть; UI экрана — Presentation)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010: Replay и персистентность (ревизия 2026-11-20); ADR-0002: Детерминированный reducer
**ADR Decision Summary**: Replay начинает с blank-state текущей версии; NEW_RUN → новое начальное состояние (полное обнуление по §5.4: прогресс, этажи, инвентарь, прокачка); новый забег конфигурируется последующим INIT_RUN. Единственный переход состояния — чистый reduce; нелегальное действие возвращает прежнее состояние и русскую причину.

**Engine**: Web DOM — TypeScript 7.0.2, Vitest 5.1.0 (чистый TS engine) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0010): replay от начального состояния воспроизводит сброс; (ADR-0002): reject не меняет state/RNG/журнал.

**Control Manifest Rules (this layer)**:
- Required: единственный переход состояния — чистый reduce; нелегальное действие возвращает прежнее состояние и русскую причину rejected; state/RNG/журнал не меняются (ADR-0002). Replay от начального состояния (ADR-0010).
- Forbidden: прямая мутация состояния из UI/Zustand; PASS/ПАС в коде/тестах (R1); второй канал мутации вне reduce.
- Guardrail: reduce ≤ 5 мс; RunState + журнал ≤ 10 МБ.

---

## Acceptance Criteria

*From GDD (RULES §5.4/§3.7 шаг 5) + ADR-0010/0002, scoped to this story:*

- [x] AC-1: NEW_RUN легален только в фазе поражения (все персонажи мертвы, §5.4 / шаг 5 §3.7); вне фазы — reject с русской причиной, возвращённый state referentially equal входу. Принятый NEW_RUN полностью обнуляет забег: прогресс/этажи/инвентарь/прокачка (upgrades = 0 по всем 7 шкалам §7: Сет, Каре, Роял, Малый стрит, Большой стрит, Единицы, Пятёрки), gold, map, battle; сид/rng сброшены; state deep-equal `createInitialState(version)` включая журнал — новая пустая хеш-цепочка до INIT_RUN (segment, ревизия 2026-12-14).
- [x] AC-2: После NEW_RUN забег конфигурируется новым INIT_RUN (новый сид допустим); replay записи `[INIT_RUN{A}, …принятые…, NEW_RUN, INIT_RUN'{B}, …]` воспроизводит оба забега от начального состояния; уровни прокачки после сброса не переносятся (TR-combo-007); map/rng второго забега derive от B, независимы от A.
- [x] AC-3: Гибель одного персонажа (не полная) NEW_RUN не разрешает: reject с русской причиной (state referentially equal); мёртвый исключён из очереди инициативы (схема пропуска), живой продолжает; забег не сброшен (прогресс/map целы). Полное поведение инициативы/переход хода — Core turn-machine (вне скоупа, здесь gate NEW_RUN).

---

## Implementation Notes

*Derived from ADR-0010 Decision + ADR-0002 + RULES §5.4:*

- Обработчик NEW_RUN добавляется в reducer (union engine-core 006 уже содержит NEW_RUN; каркас диспетчеризации там же). Предикат легальности: все персонажи партии мертвы (hp ≤ 0 — проверка смерти по канону §3.7 шаг 5); иначе reject с русской причиной до любых изменений.
- Сброс: результат точно равен blank-state `createInitialState(version)` (engine-core 005) включая журнал — контракт segment (ревизия 2026-12-14, утверждено пользователем): NEW_RUN начинает новую пустую хеш-цепочку, граница нового забега — INIT_RUN; прежняя цепочка не переносится, событие сброса не аппендится (видимое игроку уведомление о сбросе — канал app/UI, намеренно вне персистентного журнала); Action-лог store не трогается (владелец — store, вне engine).
- Сид/rng сброшены в blank-значения; новый забег конфигурируется только последующим INIT_RUN (Story 002) — отдельного канала конфигурации нет.
- Фикстуры состояний конструируются напрямую (reduce чист; полная боевая симуляция не нужна): поражение — все мертвы; частичная гибель — 1 из 2 мёртв; середина боя — живы.
- 7 шкал прокачки — данные реестра (ADR-0008); upgrades — Record<ComboType, number>, обнуление всех ключей.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: обработчик INIT_RUN (повторная конфигурация после сброса).
- Story 003: replay(record) (здесь — переход NEW_RUN и его воспроизводимость).
- UI экрана поражения и кнопка «новый забег» — Presentation-эпик (TR-ux-017 UI-аспект).
- Полное поведение инициативы/пропуск мёртвых/переход хода — Core turn-machine; проверка смерти в бою (§3.7 шаг 5) — Core.
- Владелец Action-лога — app store (Presentation); сброс лога при новом забеге — ответственность store.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23: ADEQUATE). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: gate поражения и полное обнуление
  - Given: сконструированные состояния: (a) поражение — все персонажи мертвы; (b) жив хотя бы один; (c) середина боя. Входы deep-frozen
  - When: reduce(state, NEW_RUN) на каждый случай
  - Then: (a) rejected===null; прогресс/этажи/инвентарь/прокачка обнулены (upgrades=0 по всем 7 шкалам §7), gold=0, map/battle пусты, сид/rng сброшены; state deep-equal createInitialState(version) включая журнал — пустая цепочка до INIT_RUN (segment, ревизия 2026-12-14); (b),(c) rejected!==null, русская причина, возвращённый state toBe вход (referential)
  - Edge cases: NEW_RUN дважды — второй отказ (уже blank, не фаза поражения); сброс не трогает Action-лог (владелец store, вне engine); предикат «все мертвы» — по канону

- **AC-2**: повторная конфигурация и replay обоих забегов
  - Given: запись [INIT_RUN{seed:A}, …принятые…, NEW_RUN, INIT_RUN'{seed:B}, …]; до сброса upgrades>0 (fixture-состояние либо доступные действия)
  - When: replay(record); осмотр сегмента после сброса
  - Then: replay ok; после NEW_RUN upgrades=0 (не переносятся, TR-combo-007); INIT_RUN' конфигурирует новую партию с сидом B; final совпадает с прямой цепочкой; map/rng второго забега derive от B, независимы от A
  - Edge cases: A===B допустим (сброс всё равно полный); иной players во втором забеге; невалидный INIT_RUN' → отказ, прежнее состояние сохранено

- **AC-3**: гибель одного не разрешает NEW_RUN
  - Given: сконструированное состояние партии из 2 персонажей: один мёртв, один жив
  - When: reduce(state, NEW_RUN); осмотр схемы инициативы
  - Then: NEW_RUN отклонён (русская причина, state toBe вход); мёртвый исключён из очереди инициативы (схема пропуска), живой продолжает; забег не сброшен (прогресс/map целы)
  - Edge cases: гибель предпоследнего — ещё не поражение (1 жив); полное поведение инициативы/переход хода — Core turn-machine (вне скоупа, здесь gate NEW_RUN)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/new_run.test.ts` — exists and passes (22 теста, AC-1: 9, AC-2: 6, AC-3: 5, изоляция/hardcode guard: 2)

**Verification (2026-11-24)**:
- `npm run typecheck` — зелёный (engine/app build + tests tsconfig).
- `npm run test:engine` — 20 файлов, 350 тестов, все зелёные (включая reducer_contract 25 / policy_scaffold 19 / init_run 23 / reducer_rng_gate 31 / replay 21 / replay_modes 8 / replay_serialize 17 / registry_pipeline 11 — не сломаны).
- `npm run test:game` — 21 файл, 353 теста, все зелёные.
- Мутационные проверки чувствительности (os.tmpdir, откат rmSync): «сброс заменён сохранением прогресса» → обнуление падает; «журнал обнулён молча» → стартовая запись падает; «окно NEW_RUN расширено на боевую фазу» → частичная гибель принимается.
- engine_isolation/hardcode guard reducer.ts: 0 нарушений (включено в new_run.test.ts и init_run.test.ts).

**Отклонения/документированные решения (согласованы с Main 2026-11-24)**:
- Gate NEW_RUN — фаза `'lost'` (LEGAL_PHASES). hp-предикат смерти (hp≤0) и переход в `'lost'` — DEFERRED Core turn-machine (§3.7 шаг 5); явный hp-предикат в обработчике не добавляется: канонически `'lost'` = «полегла вся партия» (state.ts Phase doc, §5.4), а матрица policy_scaffold `legalActions≡reduce` требует синхронности с фазовым gate policy.ts. Частичная гибель/живые — боевые фазы → reject фазовым gate (AC-1/AC-3 фикстуры построены так).
- Полностью принятая запись replay() с NEW_RUN в середине недостижима из blank-state в Foundation-каркасе (переход в `'lost'` — DEFERRED Core). AC-2 покрыт: (a) прямая reduce-цепочка от defeat-фикстуры `[INIT_RUN{A},…,NEW_RUN,INIT_RUN'{B},…]` — оба забега, upgrades=0 не переносятся, map/rng второго от B, A===B допустим, невалидный INIT_RUN' → reject; (b) replay() независимого сегмента `[INIT_RUN'{B},…]` от blank ≡ состояние после сброса+INIT_RUN' включая журнал (segment, ревизия 2026-12-14) — «replay от начального состояния воспроизводит сброс» (ADR-0010); (c) регресс: replay() полной записи останавливается на NEW_RUN (reject, divergedAt=2, прежнее состояние сохранено). Прецедент — replay-003 AC-4 (roll-фикстура).
- Журнал сброса — ревизия контракта 2026-12-14 (segment, утверждено пользователем): NEW_RUN начинает новую пустую хеш-цепочку (`journal := blank.state.journal`), граница нового забега — INIT_RUN; прежние записи не переносятся, событие сброса не аппендится. Прежняя формулировка (прежние записи сохранены + appendEvent `{type:'NEW_RUN', text:'Новый забег'}`) заменена: carry делал round-trip serializeRun→importRun→replay невоспроизводимым (блокер REP-006). Action-лог store не трогается (владелец — store, вне engine). Мутация чувствительности «журнал обнулён молча» заменена на «журнал перенесён из прежнего забега» (tests/unit/engine/new_run.test.ts). RUN_STATE_VERSION не повышался: RunRecord не содержит NEW_RUN, формат записи не изменился.

**Status**: [x] Created and passing (2026-11-24)

---

## Dependencies

- Depends on: Story 002, Story 003 must be DONE; внешние (эпик foundation-engine-core): story-005 (RunState/createInitialState), story-006 (union Action/reduce) must be DONE
- Unlocks: Story 005 (replay записи со сбросом)
