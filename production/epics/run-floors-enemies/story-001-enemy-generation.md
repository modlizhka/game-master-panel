# Story 001: Seeded-генерация врага: монстр/разновидность/локация, HP/атака §8.2

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Complete (2026-12-13; финализация: аудит AC-1…AC-5 против финального
> ADR-0009, верификация typecheck/test:engine/test:game — зелёные)
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: табличные тесты каждого боевого слота сверяют HP и атаку с §8.2; генератор выбирает монстров только из канонического списка §8.2; отдельный тест каждой разновидности — эффект и фазу применения §8.3)
**Requirement**: `TR-run-004`, `TR-run-010`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0009 (**Accepted, финальный текст файла от 2026-12-09**; стадия A, §2 протокол розыгрышей A1–A4, §1 `EnemySlot`/`EnemyContent`, §7 реестровые расширения) + ADR-0006 + ADR-0008
**ADR Decision Summary**: содержимое боёв генерируется заранее seeded (мировой поток), три независимых выбора (монстр/разновидность/локация); HP/атака — из `registry.tables.enemy_slots` (уже в реестре), поверх — эффект разновидности из `registry.generation.tables.enemy_variant_modifiers` (Бронированный ×2 maxHp, Избитый ÷ номер этажа — дробные HP фиксируются как есть, без округления). Три независимых nextInt мирового потока в порядке монстр → разновидность → локация; локация принадлежит контенту узла (`EnemyContent.location`), отдельного поля боя стадия A не создаёт.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Типы MonsterId/LocationId/EnemyVariantId уже в state.ts; перечни в реестре отсутствовали — закрыты prerequisite (см. ниже), правок core/state.ts эта story не требует.

**Control Manifest Rules (this layer)**:
- Required: seeded RNG (world-поток) для всех выборов; канонические списки; data-driven enemy_slots/generation.pools.
- Forbidden: Math.random/скрытая случайность; генерация «на лету» при входе в бой; перегенерация при просмотре; округление дробных HP.
- Guardrail: генерация всего забега — один pass при INIT_RUN, ≤ 5 мс на переход.

**Prerequisite (data-driven gap) — ВЫПОЛНЕН (2026-12-09)**: канонические перечни
§8.2–§8.4 отсутствовали в реестре. Story добавила производные копии по финальному
ADR-0009 §7 (новая корневая секция `generation`, а не `tables` — имена взяты из
файла ADR): `generation.pools.monsters` {homunculus/draugr (undead: true),
giant_rat/cobra/brute/goblin (undead: false)}, `generation.pools.enemy_variants`
(6 разновидностей §8.3 с фазой применения: elemental_bonus|retaliation|hp|damage_filter),
`generation.pools.locations` (6 локаций §8.4), `generation.tables.enemy_variant_modifiers`
{armored_variant ×2, bruised_variant ÷ этаж} — каждая с `derived_from` на конкретный
раздел канона. Пулы — УПОРЯДОЧЕННЫЕ МАССИВЫ (ADR-0009 §7/Risks: «пулы — только
readonly массивы … не Object.keys»); генератор `tools/gen-registry.mjs` проверяет
контракт пула loudly (непустой массив, уникальный `id`, одинаковый набор полей,
`derived_from` на §) и эмитит `id` закрытым union литералов → идентификаторы
совместимы с замкнутыми union core/state.ts на уровне компиляции, без приведения
типов в продуктивном коде. Тип `Registry` перегенерирован, CI-сверка
`registry_tables_sync.test.ts` расширена (сверка порядка/имён/фаз/модификаторов +
мутационная чувствительность канона и копии + негативные кейсы генератора).
Канон НЕ редактируется. Наградовые секции ADR §7 (pools.events/reward_categories,
tables.reward_gold/…) — prerequisite эпика rewards-events, здесь не заводятся.

---

## Acceptance Criteria

*From GDD + RULES.md §8.2–§8.3, scoped to this story:*

- [x] AC-1: `generateEnemy(world, floor, slot, reg)` независимо выбирает монстра из 6 §8.2, разновидность (null-отсутствия нет — ADR-0009 §1 [ДОПУЩЕНИЕ]) из 6 §8.3 и локацию из 6 §8.4;равномерный выбор — `nextInt` по размеру упорядоченного пула `registry.generation.pools.*` [ДОПУЩЕНИЕ ADR-0009 §3]; только канонические значения (Гомункул/Драугр/Гиганская крыса/Кобра/Амбал/Гоблин).
- [x] AC-2: HP и атака слота берутся из `tables.enemy_slots[этаж]` (fight1/fight2/boss: 100/1д6 … 1000/6д6); `diceCount` = N (число кубиков, не сумма); признак нежити — `generation.pools.monsters[].undead` (Гомункул/Драугр).
- [x] AC-3: Эффект разновидности применяется к генерируемым параметрам через `generation.tables.enemy_variant_modifiers`: Бронированный — maxHp ×2; Избитый — maxHp ÷ номер этажа, дробные значения фиксируются как есть (без округления, OPEN_QUESTIONS «Отклонено» п.2); остальные — phase из `generation.pools.enemy_variants` для боевой фазы (story 005).
- [x] AC-4: Тот же `(seed, позиция узла)` → идентичный враг; изменение порядка просмотра других узлов не меняет выборки (генерация — один pass, просмотр розыгрышей не потребляет).
- [x] AC-5: Перечни адресуются реестром (`generation.pools.*`); в `engine/run` нет литеральных списков монстров/вариантов/локаций и игровых чисел; CI-сверка `registry_tables_sync` проходит, guard непустого пула проверяется фикстурой.

---

## Implementation Notes

*Derived from ADR-0009/0006/0008 + §8.2–§8.3:*

- `src/engine/src/run/generate-enemy.ts`: чистая функция `(world: RngState, floor: number, slot: EnemySlot, reg: Registry) → { content: EnemyContent, enemy: EnemyState, world: RngState }` через `nextInt(bound = длина упорядоченного пула реестра)`; порядок consumption фиксирован финальным ADR-0009 §2 (стадия A, шаг A2): **монстр → разновидность → локация**; при правке протокола — ревизия ADR + перегенерация golden-эталона.
- `EnemySlot = keyof Registry['tables']['enemy_slots'][number]` — тип выводится из реестра (второго списка слотов нет); при переносе схемы `EnemyContent`/`EnemySlot` в `core/state.ts` (story-002) определение переезжает без смены контракта.
- Локация принадлежит контенту узла (ADR-0009 §1 `EnemyContent.location`); `BattleState.location` заполняется из контента при начале боя (§4) — стадия A отдельного поля боя не создаёт.
- `EnemyState` (state.ts) включает monster/variant/hp/maxHp/diceCount; снимок врага отдаётся с `hp = maxHp` (поля перечислены явно: `location` в EnemyState отсутствует).
- Variant «отсутствие» не каноничен: §8.3 выбирает одну из шести [GDD: «независимо выбираются монстр, разновидность и локация»; ADR-0009 §1].
- Избитый: `maxHp = enemy_slots[floor][slot].hp / floor` — число как есть (float); сериализуемо; величина множителя/флага — только из `generation.tables.enemy_variant_modifiers`.
- Каркасный pre-roll `nextInt(world, dice_count)` в `core/run.ts` НЕ удалён (миграция маршрута — story-002): модуль его не вызывает, один вызов = один узел = ровно 3 розыгрыша A2, двойного расхода потока нет (проверяется статически и оракулом).
- Тесты: `tests/unit/engine/enemy_generation.test.ts` (имя файла — snake_case по конвенции tests/README.md) + расширение `tests/unit/engine/registry_tables_sync.test.ts`.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: встраивание генерации в generateRun/MapNode и прохождение маршрута.
- Story 005: боёвые эффекты разновидностей (иммунитеты/Шипы/фильтр).
- Story 006–009: эффекты локаций.
- rewards-001: наполнение наград узлов (тот же мировой поток, другой owner).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: независимость и каноничность выборов
  - Given: набор сидов (≥50)
  - When: generateEnemy для всех этажей/слотов
  - Then: монстры только из 6 §8.2, разновидности только из 6 §8.3, локации только из 6 §8.4; все три поля меняются независимо (разные индексы потока)
  - Edge cases: мутация списка → rejected-генерация невозможна (типы реестра); равномерность — стат-тест по сидам не обязателен, проверяется принадлежность

- **AC-2**: таблица §8.2
  - Given: фиксированный враг каждого слота
  - When: чтение hp/maxHp/diceCount
  - Then: 1:{100/1,150/1,200/2} … 5:{500/5,750/5,1000/6}; Гомункул/Драугр undead=true, остальные false
  - Edge cases: мутация «attack — кубик урона» — атака хранится числом кубиков, не суммой (сумма — шаг 2 §3.7, story 004)

- **AC-3**: HP-разновидности
  - Given: этажи 1–5; Бронированный / Избитый
  - When: generateEnemy
  - Then: Бронированный maxHp×2 (1 этаж boss 400); Избитый 3 этаж fight1: 300÷3=100; 4 этаж fight1: 400÷4=100; 3 этаж fight2: 450÷3=150; нецелые (напр. 150÷… ) хранятся дробными как есть
  - Edge cases: деление без округления; мутация «ceil» → падает

- **AC-4**: воспроизводимость
  - Given: один seed; два вызова с одинаковым состоянием world
  - When: сравнение результатов; затем перестановка порядка «просмотра» узлов
  - Then: идентично; просмотр не потребляет поток (генерация — один pass)
  - Edge cases: equalModuloMode-компаратор не задевает (мировой поток детерминирован seed'ом)

- **AC-5**: реестр
  - Given: generation.pools.monsters/enemy_variants/locations + generation.tables.enemy_variant_modifiers + derived_from
  - When: registry_tables_sync
  - Then: сверка с §8.2–§8.4 проходит; мутация копии без канона → падает; grep списков в engine/run пуст
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/enemy_generation.test.ts` + расширение `tests/unit/engine/registry_tables_sync.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-12-13)

**Фактические прогоны (2026-12-13, финализация):**
- `npm run typecheck` — зелёный (включая `tsc --noEmit -p tests/tsconfig.json`;
  присваивания pool-id → `MonsterId`/`LocationId`/`EnemyVariantId` в тестах
  подтверждают совместимость union реестра и схемы без приведения типов).
- `npm run test:engine` — **58 files / 1529 tests passed** (92.4 s). В том числе:
  `enemy_generation.test.ts` — 33 теста зелёные (AC-1…AC-5, guard непустого
  пула фикстурой, оракул «ровно 3 розыгрыша A2» монстр→разновидность→локация,
  6 мутационных проверок чувствительности протокола/таблиц с чистым откатом);
  `registry_tables_sync.test.ts` — 24 теста зелёные (секция generation:
  порядок/имена/фазы `pools.monsters|enemy_variants|locations`,
  `tables.enemy_variant_modifiers` ×2/÷этаж из канона §8.3, сверка признака
  нежити с боевым предиктом engine, мутация канона → падение, негативные
  кейсы генератора, `derived_from` у всех записей).
- `npm run test:game` — **59 files / 1532 tests passed**.
- Golden-снапшот **не менялся**: `golden_run.test.ts` зелёный — стадия A
  модулем `run/generate-enemy.ts` мировой поток `generateRun` не затрагивает
  (продуктовый граф генерацию врагов ещё не вызывает; расхождение эталона —
  ожидаемое следствие миграции story-002 по ADR-0009 Migration, не здесь).
- `gen:registry` идемпотентен: повторная генерация `src/engine/src/data/registry.ts`
  побайтово идентична (pipeline-тест зелёный).

**Статус prerequisite:** реестровые перечни §8.2–§8.4 (`generation.pools.*`,
`generation.tables.enemy_variant_modifiers`) — **выполнены 2026-12-09**,
подтверждены CI-сверкой и регенерацией артефакта (см. выше).

**Отклонения:**
- Каркасный pre-roll `nextInt(world, dice_count)` в `core/run.ts` **сохранён
  осознанно** (текст story/ADR-0009 Migration п.2: удаление при миграции
  маршрута — story-002); двойного расхода потока нет: `generate-enemy.ts`
  его не вызывает, один узел = ровно 3 розыгрыша A2 (оракул-тест +
  мутация «лишний розыгрыш» зелёные).
- При первом полном прогоне `test:engine` (20:21) временно падал
  `registry_pipeline.test.ts:153` — вложенный песочный `test:engine` застал
  редактируемый параллельным агентом красный `die_instances.test.ts`
  (чужой фикс combo-dice-001). Повторные прогоны (20:24, изолированный) —
  зелёные; к финализации `die_instances.test.ts` починен владельцем.

---

## Dependencies

- Depends on: ADR-0009 Accepted; foundation engine-core (rng-draws, Complete); enemy_slots в реестре (Complete)
- Unlocks: Stories 002, 005, 006–009; dice-types (locational cross)
