# Story 010: Сквозная детерминированность: replay наград, нет undo, сброс при гибели

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: для одинаковых сида и действий награды Алтаря, сундуков, события, Бродяга и Чёрный рынок совпадают; закрытие и повторное открытие окна и загрузка сохранения воспроизводят тот же результат; механики undo/redo в замкнутом union `Action` нет; все выданные предметы закрепляются за выбранным персонажем, золото остаётся общим, а полная гибель партии удаляет и то, и другое при сбросе забега)
**Requirement**: `TR-rewards-004`, `TR-rewards-009`, `TR-rewards-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0006 + ADR-0010
**ADR Decision Summary**: replay = createInitialState + последовательный reduce по журналу (инкрементальное сравнение, хеш-цепочка); undo/redo отсутствует; NEW_RUN очищает gold/inventory/seenArtifacts/map; мировой поток — единственный источник наград.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Это story — сквозной golden-регресс всего эпика; кода минимум, ценность — связность.

**Control Manifest Rules (this layer)**:
- Required: детерминированные переходы; replay-эквивалентность; «окно без действия не продвигает RNG».
- Forbidden: второй канал изменений (кроме reduce); UI-side откат.
- Guardrail: полный забег с наградами ≤ бюджета сериализации (10 МБ RunState+журнал).

---

## Acceptance Criteria

*From GDD, scoped to this story:*

- [ ] AC-1: Golden-забег: фиксированный сид + скрипт (алтарь, 2 боя с наградами, магазин, костёр, сокровищница, бродяга, чёрный рынок) → снимок (hash журнала + ключевые поля); повторный прогон и `replay(actions)` — идентичны.
- [ ] AC-2: EqualModuloMode: тот же скрипт с физическим вводом граней игрока (ENTER_FACES/ENTER_ENEMY_FACES те же значения) → состояние равно по компаратору (мировые награды не зависят от режима костей игрока).
- [ ] AC-3: undo/redo отсутствует: ни одного Action-типа отмены; любое действие необратимо только новым действием; «закрыть/открыть окно» не Action — rng не двигается между ними.
- [ ] AC-4: Полная гибель после наград: 'lost' → NEW_RUN: gold=0, инвентари пусты, seenArtifacts=[]; следующий INIT_RUN начинает чистый ряд наград (иная карта по иному сидy).
- [ ] AC-5: Закрепление владельца: все выданные предметы — в inventory выбранного персонажа; gold — общий; передача между персонажами отсутствует в union (нет Action) и не достигается.

---

## Implementation Notes

*Derived from ADR-0010/0006 + replay-005 (Complete):*

- Тест строится поверх stories 001–009; golden-хеш — формат golden_run существующих тестов (engine-support).
- AC-2 — готовый компаратор `equalModuloMode` (engine-core, Complete).
- При расхождении хеша между прогонами — искать порядок consumption world-потока в pass генерации (run-002/rewards-001) — общая детерминизм-правка.
- Никаких новых модулей; файл интеграционного теста — артефакт.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Реализации ивентов (001–009).
- Save/load app-адаптеры — foundation-replay 006/007 (Blocked → Presentation).
- e2e — Presentation (ADR-0011, DEFERRED).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: golden
  - Given: seed 2026-12-09; скрипт 8 узлов
  - When: двойной прогон + replay журнала
  - Then: hash-цепочки равны; награды совпадают (алтарь-предмет, сундуки, ивенты, duel-исходы, box-награда)
  - Edge cases: мутация порядка consumption в любом обработчике → падает

- **AC-2**: режимы
  - Given: авто-прогон; прогон ENTER_FACES-дубликатами
  - When: equalModuloMode
  - Then: равны (исключения — playerRolls/режимные журнал-записи); hp/gold/inventory/rng.world совпадают
  - Edge cases: ручной ENTER_ENEMY_FACES — история/урон идентичны (run-004 связка)

- **AC-3**: нет undo
  - Given: grep union Action + UI-каналы
  - When: поиск отмены
  - Then: типов отмены нет; «view»-действия отсутствуют в журнале; rng между view-эмуляциями не двигается
  - Edge cases: —

- **AC-4**: сброс
  - Given: забег с 3 наградами → гибель → NEW_RUN → INIT_RUN (seed другой)
  - When: сравнение
  - Then: пустые gold/inventory/seen; новый ряд наград ≠ старого (детерминирован новым сидy)
  - Edge cases: мутация «seen переживает NEW_RUN» → падает

- **AC-5**: владение
  - Given: выдачи разным владельцам
  - When: аудит inventory всех персонажей
  - Then: каждый предмет у своего; gold один общий; transfer-канала нет
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/rewards-replay.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001–009; replay-004/005 (Complete)
- Unlocks: — (эпик закрыт)
