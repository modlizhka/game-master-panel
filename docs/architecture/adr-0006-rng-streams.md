# ADR-0006: RNG-потоки и детерминизм режимов

## Status

Accepted (ревизия 2026-11-20: закреплён PRNG-контракт mulberry32/derive/SPLIT/нормализация/bound; компаратор равенства режимов modulo playerRolls — закрытие C3/C4 architecture-review 2026-11-19)

## Date

2026-11-16

## Engine Compatibility

| Field | Value |
|-------|-------|
| **Engine** | Web DOM / TypeScript 7.0.2 (чистый TS, без игрового движка) |
| **Domain** | Core / Determinism |
| **Knowledge Risk** | LOW |
| **References Consulted** | `docs/engine-reference/web/VERSION.md`; `docs/engine-reference/web/modules/engine-core.md`; `design/RULES.md` §1, §3; architecture.md Phases 3/4 |
| **Post-Cutoff APIs Used** | None (детерминированный PRNG — стандартные возможности языка) |
| **Verification Required** | Два запуска одного сида и Action-последовательности в физическом и виртуальном режимах дают равные итоги по компаратору `equalModuloMode` (modulo rng.playerRolls и mode-записей журнала) |

## ADR Dependencies

| Field | Value |
|-------|-------|
| **Depends On** | ADR-0002 (состояние RNG внутри RunState, чистый reducer) |
| **Enables** | ADR-0010 (replay воспроизводит оба режима); golden-run |
| **Blocks** | Epic foundation (reducer/rng) — нельзя начать без определённых потоков |
| **Ordering Note** | Потоки определяются вместе с первым reducer и RNG-модулем |

## Context

### Problem Statement

Канон и UX требуют: физический и виртуальный режимы дают одинаковый итог при
одинаковых фактических действиях и гранях (TR-ux-020). При едином RNG-потоке
виртуальный `ROLL` потребляет draws на грани игрока, а физический `ENTER_FACES` —
нет; последующие случайные события (атака врага, Шипы, раскол Обсидианового,
Дротик, генерация наград) получают разные значения RNG → разный итог партии.
Инвариант невыполним без разделения потоков.

### Constraints

- Engine — чистый TypeScript, без `Math.random()`/часов (ADR-0001/0002).
- Состояние RNG сериализуемо и входит в RunState (replay).
- Offline, один процесс; thread boundaries нет.

### Requirements

- Итог партии не зависит от режима костей при одинаковых гранях/действиях —
  **равенство modulo состояния `rng.playerRolls` и mode-специфичных записей журнала**
  (виртуальный ROLL продвигает playerRolls, физический ENTER_FACES — нет; игровой итог
  HP/стол/банк/мировые события идентичны).
- RNG продвигается только принятыми действиями, которым нужна случайность.
- Replay побайтово воспроизводим в обоих режимах (с учётом равенства modulo playerRolls).

## Decision

Ввести **два раздельных seeded-потока** внутри `RunState.rng`:

```ts
type RngState = { seed: number; state: number };  // mulberry32; seed — производный сид потока (неизменен), state — текущее 32-битное состояние
type RunState = {
  rng: {
    world: RngState;       // мировой поток
    playerRolls: RngState; // поток бросков игрока
  };
  // ...
};
```

- **Мировой поток `world`**: генерация маршрута/врагов/разновидностей/локаций/наград,
  атака врага, Шипы, раскол Обсидианового (1/6), Дротик (д20), Бродяга. Потребляется
  независимо от режима костей.
- **Поток бросков игрока `playerRolls`**: виртуальные `ROLL`/`REROLL` (грани игрока).
  Физический `ENTER_FACES` **не потребляет** ни один поток (грани явные).
- **PRNG зафиксирован однозначно: mulberry32** (32-битное состояние, `Math.imul`/`>>>`,
  целочисленные операции точны по спецификации ECMAScript → побитово идентичны в любом
  браузере/Node). Альтернативы (xoshiro и др.) НЕ используются; смена алгоритма — только
  новой ревизией ADR с перегенерацией golden-эталона.

  ```ts
  // шаг потока: возвращает float [0,1) и новое состояние; чистая функция
  function step(s: number): { value: number; state: number } {
    let a = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state: a };
  }
  ```

- **Нормализация мастер-сида**: `seed >>> 0` (uint32). Сид приходит числом в `INIT_RUN.seed`;
  app гарантирует целое в диапазоне [0, 2^32) (crypto.getRandomValues → uint32); engine
  нормализует `>>> 0` и отклоняет нечисловой/нецелый сид с русской причиной. `RngState.seed`
  хранит производный сид потока (для сверки/аудита), `state` — текущее состояние.
- **Вывод потоков из мастер-сида детерминирован**: `derive(seed, split)` = финализатор
  splitmix32 от `(seed ^ split) >>> 0` (НЕ наивный XOR — он даёт корреляцию соседних сидов):

  ```ts
  const SPLIT_WORLD = 0x9E3779B9;   // золотое сечение 2^32
  const SPLIT_PLAYER = 0x85EBCA6B;  // финализатор-константа murmur3
  function derive(seed: number, split: number): number {
    let z = ((seed >>> 0) ^ (split >>> 0)) >>> 0;
    z = Math.imul(z ^ (z >>> 16), 0x21F0AAAD) >>> 0;
    z = Math.imul(z ^ (z >>> 15), 0x735A2D97) >>> 0;
    return (z ^ (z >>> 15)) >>> 0;
  }
  // world.state = derive(seed, SPLIT_WORLD); playerRolls.state = derive(seed, SPLIT_PLAYER)
  // RngState.seed каждого потока = соответствующий derive-результат (неизменен)
  ```

  Константы и алгоритм derive закреплены здесь и в control-manifest; имплементер не угадывает.
- **Случайный сид при инициализации порождает app** (`crypto.getRandomValues` в
  адаптере), не engine (запрет `Math.random`); сид приходит числом в `INIT_RUN.seed`.
  Engine только принимает готовый сид. Залогированный `INIT_RUN` обязан содержать
  материализованный сид (app разрешает random→конкретное до логирования; ADR-0010).
- Каждый поток — независимый mulberry32; состояние обоих сериализуется в RunState и
  восстанавливается при replay (32-битные целые точно представимы в JSON number ≤ 2^53).
- **`nextInt(bound)` — rejection sampling** (без modulo-bias); `bound` обязан быть целым
  ≥ 1 (иначе engine отклоняет вызов — внутренняя ошибка контракта, не игровое действие).
  Честные грани 1/6 и д20 покрыты тестом равномерности. Ожидаемое число draws ≤ 2, O(1).

  ```ts
  function nextInt(stream: RngState, bound: number): { value: number; stream: RngState } {
    // bound: целое >= 1; rejection sampling без modulo-bias
    const limit = Math.floor(4294967296 / bound) * bound; // кратно bound
    let s = stream.state, x: number;
    do { const r = step(s); s = r.state; x = Math.floor(r.value * 4294967296); } while (x >= limit);
    return { value: x % bound, stream: { ...stream, state: s } };
  }
  ```
- Выбор потока — по типу события, не по режиму UI. Режим костей влияет только на
  источник граней игрока (RNG playerRolls vs явный ввод), не на мировой поток.

### Компаратор равенства режимов (TR-ux-020)

Равенство итогов физического и виртуального режимов при одинаковых фактических гранях и
действиях проверяется **modulo** следующих полей (они легитимно различаются):

- `rng.playerRolls` (виртуальный ROLL продвигает поток, физический ENTER_FACES — нет);
- mode-специфичные записи журнала, фиксирующие источник граней (тип действия ROLL vs
  ENTER_FACES и явные грани); игровой итог HP/стола/банка/мировых событий идентичен.

Компаратор `equalModuloMode(a: RunState, b: RunState): boolean` исключает `rng.playerRolls`
и mode-записи журнала, сравнивает всё остальное (включая `rng.world`, HP, стол, банк,
инвентарь, маршрут, заряды, upgrades). Golden-run и тест равенства режимов используют
именно его; сравнение «идентичные RunState/журнал» без исключений — НЕкорректно и падает
by design. Компаратор — часть контракта RNG/replay-модуля, закрепляется в control-manifest.

### Architecture Diagram

```
Action ──> reduce ──> событие требует случайности?
                         │
            ┌────────────┴────────────┐
   грани игрока (ROLL)         мировое событие
            │                            │
   rng.playerRolls.next()        rng.world.next()
            │                            │
            └────────────┬───────────────┘
                  новый RunState.rng (оба потока)
ENTER_FACES (физика) ──> грани явные, потоки не двигаются
```

### Key Interfaces

```ts
function nextInt(stream: RngState, bound: number): { value: number; stream: RngState };
function nextFloat(stream: RngState): { value: number; stream: RngState };
// reducer выбирает поток по событию; обновлённый stream записывается в RunState.rng
```

## Alternatives Considered

### Alternative 1: Единый поток + компенсация draws
- **Description**: Один RNG; физический режим «прокручивает» поток на число draws, которые потратил бы виртуальный ROLL.
- **Pros**: Один поток, проще состояние.
- **Cons**: Компенсация хрупкая (зависит от числа костей/перебросов), ломается при усечённой руке/Каменном; скрытая логика синхронизации режимов.
- **Rejection Reason**: Нарушает простоту и детерминизм; компенсация — источник рассинхронизации.

### Alternative 2: Ослабить инвариант UX
- **Description**: Разрешить разные итоги режимов; равенство только в пределах одного режима.
- **Pros**: Не требует разделения потоков.
- **Cons**: Противоречит каноническому требованию воспроизводимости партии и UX-инварианту (TR-ux-020); спорную партию нельзя сверить между режимами.
- **Rejection Reason**: Канон и UX требуют одинаковый итог; ослабление недопустимо.

## Consequences

### Positive
- Итог партии не зависит от режима костей; инвариант UX выполним.
- Replay детерминирован в обоих режимах; golden-run сверяет точное состояние.
- Потоки независимы — проще тестировать и рассуждать.

### Negative
- Два состояния RNG вместо одного; сериализация чуть больше.
- Выбор потока должен быть явным в каждом случайном событии.

### Risks
- Случайное потребление не того потока → рассинхронизация. **Mitigation**: тип события определяет поток; тест равенства режимов + мутационная проверка.
- Недетерминированный PRNG. **Mitigation**: алгоритм зафиксирован однозначно (mulberry32, см. Decision), тест двух запусков одного сида; смена алгоритма — только ревизией ADR с перегенерацией эталона.

## GDD Requirements Addressed

| GDD System | Requirement | How This ADR Addresses It |
|------------|-------------|--------------------------|
| turn-machine.md | TR-turn-machine-001/015: детерминированный reducer, RNG в RunState | Раздельные потоки в RunState.rng |
| dice-scoring.md | TR-dice-scoring-009: одинаковые грани → идентичный результат в обоих режимах | ENTER_FACES не двигает потоки; ROLL — playerRolls |
| custom-dice.md | TR-custom-dice-008: сид+действия воспроизводят расколы/разрушения | Раскол — мировой поток, детерминирован |
| ux/master-panel.md | TR-ux-019/020: чистота движка, равенство режимов | Мировой поток не зависит от режима костей |

## Performance Implications
- **CPU**: PRNG O(1) на draw; пренебрежимо.
- **Memory**: два RngState (~числа) в RunState; пренебрежимо.
- **Load Time**: none.
- **Network**: none (offline).

## Migration Plan
Кода нет — решение фиксирует контракт для первого RNG-модуля и reducer.

## Validation Criteria
- Два запуска одного сида и Action-последовательности (физика и виртуал) дают равные итоги по компаратору `equalModuloMode` (исключает rng.playerRolls и mode-записи журнала; rng.world/HP/стол/банк/мировые события идентичны).
- Мутация: изменение потока одного события ломает равенство режимов → тест падает.
- Replay физической партии по журналу ENTER_FACES воспроизводит итог без повторного ввода.

## Related Decisions
- [ADR-0002: Детерминированный reducer](adr-0002-deterministic-reducer.md)
- [ADR-0010: Replay и персистентность](adr-0010-replay-persistence.md)
- [architecture.md Phases 3/4](architecture.md)
- [docs/testing/golden-run.md](../testing/golden-run.md)