# Story 002: Наполнение generateRun: скрытое содержимое узлов, порядок, успех после босса

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: для фиксированного сида повторный запуск создаёт одинаковые карты/монстров/разновидности/локации/HP/атаки; смена порядка просмотра скрытых узлов не меняет результаты RNG; тест маршрута отклоняет пропуск/повтор узла, допускает только следующий канонический узел, признаёт успех только после последнего босса)
**Requirement**: `TR-run-001`, `TR-run-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0009 (Accepted, docs/architecture/adr-0009-run-content-generation.md, 2026-12-09) + ADR-0010 + ADR-0002
**ADR Decision Summary**: `generateRun(seed, reg)` → `RunSkeleton` + `fillRunContent(skeleton, world, reg)` → `GeneratedMap`, обе стадии в одном обработчике `INIT_RUN` (мировой RNG; отдельного канала генерации вне reduce нет — ADR-0010 C1, ADR-0009 §2, architecture.md v1.3 Phase 3 п.5); мировой поток продолжается из стадии A в стадию B; `RUN_STATE_VERSION` 1→2; содержимое боёв/ивентов генерируется заранее и скрыто; карта — часть сериализуемого RunState.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Мигрируемый каркас: core/run.ts (скелет §8.1 + placeholder pre-roll nextInt(dice_count); файл УДАЛЯЕТСЯ чистым cut-over без ре-экспорта — ADR-0009 Migration п.2) + MapNode {id,kind,floor,revealed} (foundation-replay-002, Complete). Pre-roll удаляется: позицию потока занимают реальные розыгрыши A2/A3 (сдвиг golden-эталона — ожидаемое расхождение, классификация вручную).

**Control Manifest Rules (this layer)**:
- Required: генерация заранее seeded; скрытость до Оракула; узлы строго по порядку; переход только через Action/reduce.
- Forbidden: второй канал мутации/generateRun вне INIT_RUN; генерация при входе в бой; перегенерация при rerender.
- Guardrail: INIT_RUN ≤ 5 мс (генерация 5 этажей × 6 узлов).

---

## Acceptance Criteria

*From GDD + RULES.md §8.1, scoped to this story:*

- [ ] AC-1: MapNode хранит скрытое содержимое: боевой узел — сгенерированного врага (story 001) + предвычисленный сундук `chest: ChestContent` (категория + itemId; наполняет rewards-001 стадией B через общий pass; ADR-0009 §1), ивент-узел — выбранный заранее вид ивента §9.4; поле `revealed` — только видимость карты, не наличие данных.
- [ ] AC-2: Каркас последовательности §8.1 сохранён: 1 этаж Алтарь→Бой→Ивент→Бой→Костёр→Босс; 2–5 Ивент→Бой→Ивент→Бой→Костёр→Босс; 5 этажей; 30 узлов.
- [ ] AC-3: Продвижение маршрута допускает только следующий канонический узел; пропуск и возврат (повтор пройденного) отклоняются с русской причиной; состояние не меняется.
- [ ] AC-4: Победа над боссом 5 этажа — единственный путь к успешному завершению забега (победа); завершение до последнего босса недостижимо.
- [ ] AC-5: Один seed → один и тот же весь контент при повторном INIT_RUN; произвольный порядок «запросов просмотра» (чтений скрытых узлов) не меняет ничего (данные уже в state, RNG не трогается).
- [ ] AC-6: Версионная миграция: `RUN_STATE_VERSION` 1→2 — записи v1 отклоняются версионным гейтом (ADR-0010), миграция v1→v2 — явная работа будущего (ADR-0009 Consequences; сейчас записей нет).

---

## Implementation Notes

*Derived from ADR-0009/0010/0002:*

- Схема (ADR-0009 §1, финальный текст): `MapNode` = `NodeBase` & discriminated union по `kind` (`'altar'`→`AltarNodeContent`, `'battle'`/`'boss'`→`BattleNodeContent` `{enemy: EnemyContent; chest: ChestContent}`, `'event'`→`EventNodeContent` `{event: GeneratedEventKind; offer: readonly ItemId[]}`, `'campfire'`→`CampfireNodeContent`); `content` ОБЯЗАТЕЛЕН (без optional/undefined), промежуточный `RunSkeleton`/`SkeletonNode` — только вывод стадии A, в `RunState.map` не попадает. `EnemyContent` = {monster, variant, location, maxHp, diceCount}; location переезжает в контент узла, `BattleState.location` заполняется при начале боя (ADR-0009 §1/§4). Импорт run→rewards запрещён — композицию A→B задаёт `core/reducer` (ADR-0009 §5).
- INIT_RUN-обработчик (reducer.ts ~1782–1799): единственный вызов расширенного generateRun; первый узел — Алтарь (фаза 'altar' сохранена).
- Продвижение: переходы узлов — часть существующих обработчиков (завершение боя → следующий узел; NODE_ACTION-резолв → следующий); добавить guard `isNextCanonicalNode(state, target)`; reject с причиной «маршрут: только следующий узел §8.1».
- Успех: новый терминальный результат state (например phase/'won' —Solution по ADR-0002: при добавлении фазы обновить Phase union и LEGAL_PHASES; либо флаг `runComplete` — ADR-0009 терминальный исход НЕ фиксирует (вне scope генерации), решение принимается в этой story по ADR-0002 (Phase union + LEGAL_PHASES); story фиксирует требование наблюдаемо: «успех после босса 5»).
- Миграция версии: bump `RUN_STATE_VERSION` 1→2; v1-записи отклоняются версионным гейтом (ADR-0010/ADR-0009 Consequences), достройка blank-content не выполняется.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: сама генерация врага.
- Story 003: Оракул/раскрытие.
- rewards-001/002: содержимое сундуков/ивентов (вид ивента выбирается здесь, наполнение — там).
- UI-скрит карты — Presentation (ADR-0011, DEFERRED).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: скрытое содержимое
  - Given: INIT_RUN(seed=42)
  - When: чтение map.floors (без раскрытия)
  - Then: каждый боевой узел имеет врага (monster/variant/hp/diceCount), ивентный — event∈§9.4-набора; revealed=false; данные не меняются от чтений
  - Edge cases: Алтарь/Костёр — без врага; Босс — враг boss-слота

- **AC-2**: каркас §8.1
  - Given: произвольный сид
  - When: развёртка kinds
  - Then: ровно 5 этажей × 6 узлов в канонической последовательности
  - Edge cases: мутация порядка узлов → golden-тест падает

- **AC-3**: порядок прохождения
  - Given: забег на узле i
  - When: попытка перехода к i+2 (пропуск) и к i−1 (повтор)
  - Then: rejected с русской причиной; state referentially equal
  - Edge cases: i=0 — первый Алтарь; после боя 1 этаж — только Ивент

- **AC-4**: успех после последнего босса
  - Given: забег дошёл до boss этажа 5; бой выигран
  - When: завершение боя
  - Then: забег помечен успешным; любой иной путь (бой 4 этажа «боссом» не является) успеха не даёт
  - Edge cases: гибель на боссе 5 — поражение, не успех

- **AC-5**: сид-воспроизводимость
  - Given: seed B дважды; плюс «перемешанный» порядок чтений скрытых узлов между прогонами
  - When: deep-сравнение state (кроме playerRolls/режимных записей журнала)
  - Then: идентичные карты/враги/ивенты; RNG world не тронут чтениями
  - Edge cases: мутация «генерация при входе в бой» → падения AC-1/AC-5

- **AC-6**: миграция/реплей
  - Given: запись старой версии (blank MapNode)
  - When: replay/миграция
  - Then: отклоняется версионным гейтом с русской причиной (ADR-0009 Consequences, v1→v2); контент не достраивается
  - Edge cases: INIT_RUN без материализованного сида — serializeRun отклоняет (регрессия)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/run-route-generation.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 001; foundation-replay-002 (generateRun в INIT_RUN, Complete); ADR-0009 Accepted
- Unlocks: Stories 003, 004; rewards-002 (выдача по содержимому узлов); artifacts-004 (история/враг)
