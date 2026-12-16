# ADR-0010: Replay и персистентность

## Status

Accepted (ревизия 2026-11-20: структурно-разделяемый журнал + инкрементальное сравнение replay (O(N) вместо O(N²)); материализованный сид в логируемом INIT_RUN; scope лимита памяти — закрытие C2/C10 architecture-review 2026-11-19)

## Date

2026-11-16

## Engine Compatibility

| Field | Value |
|-------|-------|
| **Engine** | Web DOM / TypeScript 7.0.2; browser Storage (только app) |
| **Domain** | Foundation / Save-Load |
| **Knowledge Risk** | LOW |
| **References Consulted** | `docs/engine-reference/web/modules/engine-core.md`; `docs/testing/golden-run.md`; `design/ux/master-panel.md` (replay); architecture.md Phase 3/4 |
| **Post-Cutoff APIs Used** | None (JSON, localStorage — только в app-адаптере) |
| **Verification Required** | Экспорт/импорт JSON воспроизводит каждое состояние и журнал; несовместимая версия не проигрывается молча |

## ADR Dependencies

| Field | Value |
|-------|-------|
| **Depends On** | ADR-0002 (чистый reducer, RNG в RunState), ADR-0004 (offline, персистентность вне reducer), ADR-0006 (раздельные потоки) |
| **Enables** | golden-run, e2e replay, будущая персистентность забега |
| **Blocks** | Epic foundation/replay — формат записи до реализации save/load |
| **Ordering Note** | Формат RunRecord фиксируется вместе с reducer и RNG |

## Context

### Problem Statement

Забег должен воспроизводиться по сиду и журналу действий (канон, UX). Персистентность
(save/load) и replay не специфицированы: формат записи, версионирование, владелец
сериализации, граница с reducer. Без этого e2e/golden-run не могут сверять точное
состояние, а сохранение рискует мутировать состояние вне reducer.

### Constraints

- Reducer чистый, не знает о Storage (ADR-0002/0004).
- RNG внутри RunState; replay детерминирован (ADR-0006).
- Offline; персистентность — адаптер app.

### Requirements

- Запись: версия начального RunState + сид + упорядоченный журнал принятых Action.
- Replay пошагово воспроизводит состояние/журнал; проверка версии.
- Экспорт/импорт JSON без потери порядка.

## Decision

**Формат записи `RunRecord`**:

```ts
type RunRecord = {
  version: number;        // версия схемы RunState
  seed: number;           // исходный сид (E24: given | random, фиксируется)
  actions: Action[];      // упорядоченный журнал ПРИНЯТЫХ Action (ENTER_FACES с гранями, цели, GM_OVERRIDE)
};
```

- **Владелец сериализации — `engine/core/replay`**: `serializeRun(state, actions)` →
  RunRecord; `replay(record)` → последовательный `reduce` от `createInitialState(version)`
  (blank-state; конфигурация — через обязательный первый `INIT_RUN`).
- **Представление журнала — структурно-разделяемый журнал** (закрывает O(N²) CPU/память):
  `RunState.journal` — НЕ плоский массив с копированием на каждый append. Журнал хранится
  как персистентная структура с разделением (сегментированный массив/rope): append копирует
  только последний чанк + spine, прежние снимки разделяют неизменённые сегменты.

  ```ts
  // журнал: персистентный список сегментов фиксированного размера (напр. 256 записей)
  type Journal = {
    segments: readonly (readonly GameEvent[])[]; // завершённые сегменты разделяются между снимками
    tail: readonly GameEvent[];                  // текущий незаполненный сегмент
    length: number;                              // общее число записей
    hash: string;                                // инкрементальная хеш-цепочка (см. ниже)
  };
  // append: O(размер чанка) вместо O(N); при заполнении tail — новый сегмент, spine копируется
  function appendEvent(j: Journal, e: GameEvent): Journal;
  ```

  Иммутабельный append плоского массива `[...journal, e]` запрещён: он копирует N ссылок
  на каждый reduce → O(N²) копирований за забег/replay и GC-churn, срывающий бюджеты
  reduce ≤ 5 мс / конец хода ≤ 16 мс на лимите 10 МБ.
- **Инкрементальная хеш-цепочка журнала**: каждое событие несёт `hash = H(prevHash, event)`
  (детерминированный некриптографический хеш, напр. FNV-1a над сериализацией события);
  `Journal.hash` — хеш последнего события. Сравнение журналов двух состояний — O(1) по
  корневому хешу + длине; при расхождении — поиск первого расходящегося сегмента/записи.
- **Replay: инкрементальное сравнение, не полная сериализация на каждом шаге**:
  - production replay (`replay(record)`) проигрывает действия и возвращает финальное
    состояние + первую дивергенцию; пошаговое сравнение с эталоном — инкрементальное
    (хеш-цепочка журнала + сравнение изменённых ветвей RunState: RNG/HP/стол/банк),
    НЕ полная JSON-сериализация состояния на каждом из N шагов (это O(N²) байт).
  - полная пошаговая сверка сериализованного RunState допустима только в golden-run
    тестах на коротких эталонных партиях, где N мало; production replay её не использует.
  - `replay` НЕ материализует массив всех RunState (O(N²) памяти); возвращает
    `{ final, ok, divergedAt?, error? }`.
- **Персистентность — `app/adapters/persistence`** (localStorage/JSON-файл), вне reducer;
  reducer не импортирует Storage. Save вызывает serializeRun; load — replay/восстановление.
- **Версионирование**: несовместимая версия RunRecord → отказ с причиной, не молчаливое
  проигрывание как текущая; миграции версий — явные. `createInitialState(version)` конструирует
  blank-state указанной версии; при единственном reducer текущей версии поддерживается
  только она, более старые версии — через явные миграции (будущее); несовместимая/неизвестная
  версия → отказ.
- Отклонённые Action в журнал не попадают; RNG не продвигается reject-ом.
- **Владелец Action-лога между сейвами — app store**: аппендит Action в локальный
  лог только при `rejected === null`; `RunState.journal` (русские строки) не является
  источником Action-лога и не восстанавливает его. serializeRun получает лог из store.
- **Материализованный сид в логируемом INIT_RUN (обязательно)**: `INIT_RUN.seed` в union
  опционален для удобства UI (random), но app ОБЯЗАН разрешить random→конкретное число
  (crypto.getRandomValues, ADR-0006) ДО логирования действия. Залогированный `INIT_RUN`
  всегда содержит материализованный `seed: number`; `record.seed` — сверочный (E24) и
  обязан совпадать с `actions[0].seed`. Replay без материализованного сида невоспроизводим
  → serializeRun отклоняет запись, если `actions[0]` не INIT_RUN или его seed не число.
- **Начальная конфигурация — один источник**: replay начинает с blank-state текущей
  версии; `INIT_RUN` (players/classes/initiative/seed) — обязательный первый элемент
  `actions`; генерация маршрута (`generateRun`) выполняется ВНУТРИ обработчика INIT_RUN
  (мировой RNG), не отдельным шагом вне reduce (ADR-0006; закрывает C1).
- Физический и виртуальный режимы дают равный replay при одинаковых гранях/действиях
  (ADR-0006, компаратор `equalModuloMode`: исключает rng.playerRolls и mode-записи журнала).

### Architecture Diagram

```
save: state + actions ──engine/replay.serializeRun──> RunRecord ──app/persistence──> JSON/Storage
load: JSON ──app/persistence──> RunRecord ──engine/replay.replay──>
        createInitialState(version) → INIT_RUN (seed материализован, generateRun внутри) → reduce×N
        инкрементальное сравнение (хеш-цепочка журнала + ветви RunState); version mismatch → reject
```

### Key Interfaces

```ts
function serializeRun(state: RunState, actions: Action[]): RunRecord; // требует actions[0]=INIT_RUN с seed:number
function replay(record: RunRecord): ReplayResult;                     // инкрементальное сравнение, без массива снимков
type ReplayResult = { final: RunState; ok: boolean; divergedAt?: number; error?: string };
function createInitialState(version: number): RunState;  // blank-state; конфигурация через INIT_RUN
function appendEvent(j: Journal, e: GameEvent): Journal; // O(чанк), структурное разделение
function equalModuloMode(a: RunState, b: RunState): boolean; // ADR-0006: исключает playerRolls/mode-записи
```

## Alternatives Considered

### Alternative 1: Snapshot-сейвы (полный RunState)
- **Description**: Сохранять сериализованный RunState целиком.
- **Pros**: Быстрое восстановление без replay.
- **Cons**: Не воспроизводит журнал действий; спорную партию нельзя перепроверить по шагам; версионирование снимков сложнее.
- **Rejection Reason**: Канон/UX требуют replay по журналу действий; snapshot не даёт пошаговой сверки.

### Alternative 2: Event-sourcing отдельный store
- **Description**: Отдельное event-хранилище вне RunState.
- **Pros**: Гибкая история событий.
- **Cons**: Дублирует журнал RunState; второй владелец состояния; сложнее детерминизм.
- **Rejection Reason**: Журнал — часть RunState (ADR-0001/0002); отдельный store нарушает единого владельца.

## Consequences

### Positive
- Забег воспроизводим по сиду+журналу; golden-run/e2e сверяют точное состояние.
- Персистентность отделена от reducer; engine чистый.
- Версионирование защищает от молчаливого проигрывания несовместимых записей.

### Negative
- Replay O(N действий) при загрузке (инкрементальное сравнение, структурно-разделяемый журнал); для длинных забегов бюджетировать. Наивный плоский журнал дал бы O(N²) — запрещён.
- Формат RunRecord требует поддержки версий/миграций.

### Risks
- Расхождение порядка Action при экспорте. **Mitigation**: упорядоченный журнал, тест экспорт/импорт.
- Медленный replay длинного забега. **Mitigation**: структурно-разделяемый журнал + инкрементальная хеш-цепочка (O(N) вместо O(N²)); бюджет reduce ≤ 5 мс / цепочка ≤ 16 мс; при необходимости snapshot-кэш поверх replay (будущее).

## GDD Requirements Addressed

| GDD System | Requirement | How This ADR Addresses It |
|------------|-------------|--------------------------|
| ux/master-panel.md | TR-ux-018: запись версия+сид+журнал Action, экспорт/импорт, проверка версии | RunRecord + serializeRun/replay |
| turn-machine.md | TR-turn-machine-014: инициализация, сид фиксируется | createInitialState(version) + INIT_RUN с материализованным seed |
| combo-upgrades.md | TR-combo-007: сброс очищает уровни | replay от начального состояния |
| run-floors-enemies.md | TR-run-011: полная гибель — сброс забега | NEW_RUN → новое начальное состояние |

## Performance Implications
- **CPU**: replay O(N) при инкрементальном сравнении и структурно-разделяемом журнале; наивный плоский журнал/полная сериализация на шаге = O(N²) — запрещены.
- **Memory**: RunRecord компактен (сид+действия); **RunState + журнал ≤ 10 МБ на забег** (единый scope с technical-preferences; журнал — часть RunState, не отдельный лимит); вкладка ≤ 256 МБ.
- **Load Time**: replay при загрузке; кэш — будущее.
- **Network**: none (offline).

## Migration Plan
Кода нет — формат RunRecord и replay-модуль создаются в foundation.

## Validation Criteria
- Экспорт физической и виртуальной партии → импорт → равные итоги по `equalModuloMode` (ADR-0006).
- serializeRun отклоняет запись без INIT_RUN первым или без материализованного seed.
- Мутация: плоский append журнала вместо структурного → тест бюджета/производительности длинного забега деградирует (O(N²)); хеш-цепочка ловит расхождение журнала.
- Несовместимая версия → отказ с причиной.
- golden-run: два независимых прогона одного сида → один результат.

## Related Decisions
- [ADR-0002: Детерминированный reducer](adr-0002-deterministic-reducer.md)
- [ADR-0004: Offline-панель](adr-0004-offline-panel.md)
- [ADR-0006: RNG-потоки](adr-0006-rng-streams.md)
- [architecture.md Phase 3/4](architecture.md)
- [docs/testing/golden-run.md](../testing/golden-run.md)