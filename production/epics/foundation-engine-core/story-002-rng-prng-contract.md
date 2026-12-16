# Story 002: PRNG-контракт — mulberry32, derive/SPLIT, нормализация сида

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/ux/master-panel.md` («Детерминированный replay»), `design/gdd/turn-machine.md` (Formulas/AC детерминизма)
**Requirement**: `TR-ux-019`, `TR-turn-machine-015` (инфраструктурный аспект детерминизма)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006: RNG-потоки и детерминизм режимов (ревизия 2026-11-20)
**ADR Decision Summary**: PRNG зафиксирован однозначно — mulberry32 (32-битное состояние, `Math.imul`/`>>>`); `derive(seed, split)` — splitmix32-финализатор от `(seed^split)>>>0` с SPLIT_WORLD=0x9E3779B9 / SPLIT_PLAYER=0x85EBCA6B; нормализация мастер-сида `>>>0`; `RngState = { seed, state }`, seed потока — производный и неизменный. Смена алгоритма — только новой ревизией ADR с перегенерацией golden-эталона.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS, стандартные возможности языка) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None (детерминированный PRNG — стандартные возможности языка). Verification Required (ADR-0006): два запуска одного сида и Action-последовательности дают равные итоги по `equalModuloMode` (проверяется в Story 009).

**Control Manifest Rules (this layer)**:
- Required: состояние RNG внутри RunState; раздельные потоки `world` и `playerRolls`; mulberry32 закреплён; `derive(seed, SPLIT_WORLD/SPLIT_PLAYER)` = splitmix32-финализатор `(seed^split)>>>0`; нормализация сида `>>>0`; случайный сид порождает app (crypto), engine принимает число.
- Forbidden: `Math.random()`/часы внутри engine; скрытая случайность вне seeded RNG / глобальный генератор; наивный XOR вместо финализатора derive.
- Guardrail: PRNG O(1) на draw; два RngState в RunState — память пренебрежима.

---

## Acceptance Criteria

*From ADR-0006 Decision (ревизия 2026-11-20), scoped to this story:*

- [x] AC-1: `step(s)` реализует mulberry32 точно по коду ADR-0006; эталонные векторы (фиксированные s → value/state) воспроизводятся побитово.
- [x] AC-2: `derive(seed, split)` — финализатор splitmix32 от `(seed^split)>>>0` по коду ADR; SPLIT_WORLD=0x9E3779B9, SPLIT_PLAYER=0x85EBCA6B; `world.state=derive(seed,SPLIT_WORLD)`, `playerRolls.state=derive(seed,SPLIT_PLAYER)`; `RngState.seed` каждого потока = derive-результат (неизменен при продвижении), `state` — текущее состояние.
- [x] AC-3: Нормализация мастер-сида `>>>0` (uint32); нечисловой/нецелый сид отклоняется с русской причиной (контракт `INIT_RUN.seed`; сам обработчик INIT_RUN — foundation-replay).
- [x] AC-4: Два запуска одного сида дают идентичные последовательности обоих потоков; derive декоррелирует соседние сиды (мутация наивного XOR вместо финализатора роняет тест декорреляции).

---

## Implementation Notes

*Derived from ADR-0006 Decision:*

- Код `step` и `derive` взят из ADR дословно (константы 0x6D2B79F5, 0x21F0AAAD, 0x735A2D97; `Math.imul`, `>>>`); имплементер не угадывает алгоритм. Альтернативы (xoshiro и др.) не используются.
- `RngState = { seed: number; state: number }`; seed — производный сид потока (для сверки/аудита), неизменен; state — текущее 32-битное состояние. Оба сериализуемы (JSON number ≤ 2^53 точны для uint32).
- Нормализация: engine принимает готовый сид числом и нормализует `>>>0`; app гарантирует целое [0, 2^32) (crypto.getRandomValues). Нечисловой/нецелый сид → отказ с русской причиной, состояние RNG не создаётся.
- Тест декорреляции: Hamming distance derive(42)/derive(43) ≥ 8 бит для обоих SPLIT (финализатор); наивный XOR даёт 1 бит → мутация падает.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 003: `nextInt`/`nextFloat` поверх step.
- Story 005: размещение `rng` в схеме RunState.
- Story 008: выбор потока reducer'ом по типу события.
- Story 009: компаратор `equalModuloMode`.
- Обработчик INIT_RUN + generateRun — эпик foundation-replay.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

Эталонные векторы вычислены ТОЧНО по коду ADR-0006 (не выдуманы):

```
step(0x00000000) → state=0x6D2B79F5, value=0.26642920868471265 (raw=1144304738)
step(0x00000001) → state=0x6D2B79F6, value=0.6270739405881613 (raw=2693262067)
step(0x0000002A) → state=0x6D2B7A1F, value=0.6011037519201636 (raw=2581720956)
step(0xFFFFFFFF) → state=0x6D2B79F4, value=0.8964226141106337 (raw=3850105811)
derive: seed=0 → world=0x64625032, player=0x4D43E3CF; seed=1 → world=0xEB721C8A, player=0x1A707EEB;
        seed=42 → world=0x78A1ECE2, player=0xB1A00E41; seed=43 → world=0xB3027897, player=0xD876145E;
        seed=0xFFFFFFFF → world=0xD267144C, player=0x98770523
Декорреляция derive(42) vs derive(43): Hamming(финализатор)=17 бит; Hamming(наивный XOR)=1 бит.
```

- **AC-1**: step(s) = mulberry32 по коду ADR-0006, побитовые эталонные векторы
  - Given: эталонные векторы выше (step(0), step(1), step(42), step(0xFFFFFFFF))
  - When: вызвать step(s) для каждого эталонного s
  - Then: state совпадает побитово (===), value совпадает побитово (raw = floor(value*2^32) равен эталону); value ∈ [0,1); state — 32-битное целое
  - Edge cases: s=0; s=0xFFFFFFFF (переполнение `(s+0x6D2B79F5)|0` → 0x6D2B79F4); отрицательное s нормализуется >>>0; цепочка step(step(s).state) детерминирована; мутация Math.imul→* роняет вектор

- **AC-2**: derive = splitmix32-финализатор (seed^split)>>>0; SPLIT-константы; RngState.seed неизменен
  - Given: SPLIT_WORLD=0x9E3779B9, SPLIT_PLAYER=0x85EBCA6B; векторы derive(42): world=0x78A1ECE2, player=0xB1A00E41; derive(0): world=0x64625032, player=0x4D43E3CF
  - When: вычислить derive(seed,split) для эталонов; построить rng{world,playerRolls} из мастер-сида 42; продвинуть оба потока несколькими step
  - Then: derive совпадает побитово с векторами; world.state=derive(42,SPLIT_WORLD), playerRolls.state=derive(42,SPLIT_PLAYER); RngState.seed каждого потока = derive-результат и НЕ меняется при продвижении (state меняется, seed — нет)
  - Edge cases: seed=0; seed=0xFFFFFFFF; мутация SPLIT-константы роняет вектор; наивный XOR вместо финализатора даёт другой результат (ловится AC-4); seed потока неизменен после N draws

- **AC-3**: нормализация мастер-сида >>>0 (uint32); нечисловой/нецелый сид → русская причина
  - Given: функция нормализации сида (контракт INIT_RUN.seed; сам обработчик — foundation-replay)
  - When: нормализовать 42, 0, 0xFFFFFFFF, -1, 2^32; передать нечисловые/нецелые: "42", 1.5, NaN, Infinity, null
  - Then: целые → uint32 (42→42; -1→0xFFFFFFFF; 2^32→0 через >>>0); нечисловой/нецелый → отказ с непустой русской причиной (напр. «Недопустимый сид: ожидается целое число»), /[а-яё]/i
  - Edge cases: 1.5/NaN/Infinity → отказ; строка "42" → отказ (тип); -1 → 0xFFFFFFFF (нормализация, не отказ); 2^32 → 0 (app гарантирует [0,2^32), engine нормализует >>>0); отказ не создаёт состояние RNG

- **AC-4**: два запуска одного сида идентичны; derive декоррелирует соседние сиды (мутация XOR)
  - Given: мастер-сид 42; эталон Hamming: derive(42)^derive(43) = 17 бит (финализатор) vs 1 бит (наивный XOR)
  - When: (a) дважды построить оба потока из сида 42 и сгенерировать по 1000 draws; (b) вычислить Hamming distance derive(42)/derive(43) для WORLD и PLAYER; (c) мутация: заменить финализатор наивным XOR и повторить (b)
  - Then: (a) последовательности обоих потоков побитово идентичны; (b) Hamming ≥ 8 для обоих SPLIT; (c) мутация даёт Hamming=1 → тест декорреляции падает
  - Edge cases: соседние сиды 0/1, 42/43, 0xFFFFFFFE/0xFFFFFFFF; оба SPLIT проверяются; мутация откатывается; один и тот же сид → один результат в двух прогонах

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/rng_prng_contract.test.ts` — exists and passes

**Status**: [x] Verified (2026-11-23)

**Implementation**: `src/engine/src/core/rng.ts` — `RngState`/`RngStreams`/`StepResult`/`SeedNormalization` типы, `SPLIT_WORLD`/`SPLIT_PLAYER`, `step`/`derive` (код ADR-0006 дословно), `normalizeSeed` (>>>0 + русская причина отказа), `createRngStreams` (оба потока из мастер-сида; seed потока = derive-результат). `nextInt`/`nextFloat` НЕ реализованы (story-003).

**Test run (2026-11-23)**:
- `npm run typecheck` — чисто (tsc -b src/engine src/app + tests/tsconfig.json).
- `npm run test:engine` — 4 файла, 38/38 passed: `rng_prng_contract.test.ts` 18 тестов (AC-1: 4, AC-2: 5, AC-3: 4, AC-4: 4, изоляция: 1) + engine_isolation 20/20 (не сломан) + infrastructure_smoke + registry_tables_sync.
- Эталонные векторы step(0/1/42/0xFFFFFFFF) и derive(0/1/42/43/0xFFFFFFFF) воспроизведены побитово (raw = floor(value·2^32)); нормализация 42/0/0xFFFFFFFF/-1/2^32 → uint32; "42"/1.5/NaN/Infinity/null → русская причина, состояние не создаётся; два запуска сида 42 × 1000 draws обоих потоков идентичны; Hamming derive(42)/derive(43) = 17 ≥ 8 для обоих SPLIT (соседние пары 0/1 и 0xFFFFFFFE/0xFFFFFFFF также ≥ 8).
- Мутационные проверки с откатом (временные файлы в os.tmpdir, исходник не тронут): Math.imul→наивное умножение роняет вектор step(0); мутация SPLIT_WORLD роняет вектор derive(42); наивный XOR вместо финализатора даёт Hamming=1 (<8) → декорреляция падает; после отката эталоны воспроизводятся.
- Скан изоляции rng.ts (сканер story-001) → 0 нарушений; Math.imul/>>> допустимы.

---

## Dependencies

- Depends on: Story 001 must be DONE
- Unlocks: Story 003, Story 005
