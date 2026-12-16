# Story 003: nextInt — rejection sampling без modulo-bias; nextFloat

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/ux/master-panel.md` («Виртуальные кости», «Детерминированный replay»)
**Requirement**: `TR-ux-019` (детерминированный RNG-контракт)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006: RNG-потоки и детерминизм режимов (ревизия 2026-11-20)
**ADR Decision Summary**: `nextInt(bound)` — rejection sampling без modulo-bias; bound — целое ≥1 (иначе внутренняя ошибка контракта, не игровое действие); честные грани 1/6 и д20 покрыты тестом равномерности; ожидаемое число draws ≤ 2, O(1). `nextFloat(stream)` возвращает value ∈ [0,1) и новое состояние; обе функции чистые.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required (ADR-0006): равномерность д6/д20 и детерминизм rejection sampling.

**Control Manifest Rules (this layer)**:
- Required: `nextInt(bound)` — rejection sampling (bound целое ≥1); состояние RNG переносимо, функции чистые.
- Forbidden: modulo-bias (наивный `% bound` без rejection); скрытая случайность/глобальный генератор; мутация входного stream.
- Guardrail: PRNG O(1) на draw; ожидаемое число draws ≤ 2.

---

## Acceptance Criteria

*From ADR-0006 Decision, scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: `nextInt(stream, bound)` — rejection sampling по коду ADR-0006 (`limit = floor(2^32/bound)*bound`); bound — целое ≥1 **и ≤ 2^32** (верхняя граница — guard от бесконечного цикла при bound>2^32, где limit=0); нарушение bound-контракта → внутренняя ошибка контракта (throw), не игровой reject.
- [x] AC-2: Равномерность д6 и д20 подтверждена статистическим тестом (фиксированные seed/N, порог χ²); чувствительность к мутации на наивный `% bound` доказывается **детерминированной rejection-фикстурой** (bound=3·10⁹, state=2), а не статистикой (modulo-bias д6/д20 ≈1e-9 статистически неловим).
- [x] AC-3: Ожидаемое число draws ≤ 2 (O(1)); `nextFloat` возвращает value ∈ [0,1) и новое состояние; обе функции чистые (не мутируют входной stream).
- [x] AC-4: Потоки независимы: продвижение одного не меняет состояние другого.

---

## Implementation Notes

*Derived from ADR-0006 Decision:*

- Код `nextInt` из ADR: `limit = Math.floor(4294967296 / bound) * bound`; цикл `do { step; x = floor(value*2^32) } while (x >= limit)`; результат `x % bound`, новый stream с обновлённым state. Guard: bound — целое, 1 ≤ bound ≤ 2^32; иначе throw (внутренняя ошибка контракта, не Transition.rejected). При bound=2^32 limit=2^32, всегда 1 draw, value=x.
- `nextFloat(stream)` = step с возвратом `{ value, stream }`; value ∈ [0,1).
- Грани д6/д20 = `nextInt(...).value + 1` (потребитель — reducer, Story 008).
- Статистика: seed=42 playerRolls, N=600_000; χ²-пороги p=0.001: df5→20.515, df19→40.79 (эталоны ≈4.73/≈24.54). N и seed фиксированы — тест не flaky.
- Мутационная чувствительность: rejection-фикстура bound=3_000_000_000, stream.state=2: draw1 x=3153583793 ≥ limit → отбрасывается; наивный `%` принял бы draw1 (value=153583793) → детерминированный тест падает.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: step/derive/нормализация сида.
- Story 008: выбор потока reducer'ом и потребление на принятых действиях.
- Story 009: равенство режимов.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

Фикстуры (вычислены по коду ADR-0006):

```
nextInt из playerRolls(seed=42), грани = value+1:
  д6  (bound=6):  [1, 4, 2, 5, 2], финальный state=0xD379700A
  д20 (bound=20): [13, 4, 8, 1, 8], финальный state=0xD379700A
Rejection-фикстура (bound=3_000_000_000, limit=3e9, stream.state=2):
  draw1: x=3153583793 ≥ limit → REJECT, state→0x6D2B79F7
  draw2: x=1395857638 < limit → ACCEPT, value=1395857638, state→0xDA56F3EC
  Наивный `% bound` принял бы draw1: value=153583793, state=0x6D2B79F7 → РАСХОЖДЕНИЕ.
Равномерность (seed=42 playerRolls, N=600_000): д6 χ²≈4.73 (df=5), д20 χ²≈24.54 (df=19).
  Критические χ² при p=0.001: df5→20.515, df19→40.79. E[draws]: д6≈1.0000000009, д20≈1.0000000037.
```

- **AC-1**: nextInt rejection sampling по коду ADR-0006; bound целое ≥1 и ≤2^32
  - Given: фикстура bound=3_000_000_000 (limit=3e9), stream.state=2 (draw1 REJECT→state 0x6D2B79F7, draw2 ACCEPT→value 1395857638, state 0xDA56F3EC); bound=1; bound=2^32
  - When: вызвать nextInt(stream,3e9) из state=2; nextInt(stream,1); nextInt(stream,2^32); передать bound=0, -1, 1.5, NaN, 2^32+1
  - Then: bound=3e9 → ровно 2 draws, value=1395857638, state=0xDA56F3EC; bound=1 → value=0, 1 draw; bound=2^32 → value=x, 1 draw; bound=0/-1/1.5/NaN/2^32+1 → внутренняя ошибка контракта (throw), НЕ игровой reject
  - Edge cases: bound=2^32 (limit=2^32, x всегда < limit); bound>2^32 → ошибка контракта (guard от бесконечного цикла); bound=6/20 → value∈[0,bound); грани=value+1; мутация limit→2^32 роняет фикстуру

- **AC-2**: равномерность д6/д20 (статистика) + детерминированная rejection-чувствительность (мутация %)
  - Given: seed=42 playerRolls; N=600_000; пороги χ² p=0.001: df5→20.515, df19→40.79; rejection-фикстура bound=3e9/state=2
  - When: (a) сгенерировать N draws nextInt(6) и nextInt(20), построить частоты, вычислить χ²; (b) детерминированно nextInt(3e9) из state=2; (c) мутация на наивный `% bound` (без rejection) и повторить (b)
  - Then: (a) χ²(д6)<20.515 и χ²(д20)<40.79; (b) value=1395857638, 2 draws; (c) наивный % принимает draw1 → value=153583793/state 0x6D2B79F7 → детерминированный тест падает (чувствительность доказана rejection-zone, НЕ статистикой)
  - Edge cases: modulo-bias д6/д20 ≈1e-9 статистически неловим — мутация ловится только (b); N и seed фиксированы (не flaky); частоты всех граней >0; χ² пересчитывается детерминированно

- **AC-3**: ожидаемое число draws ≤2 (O(1)); nextFloat ∈[0,1); обе функции чистые
  - Given: stream из seed=42; инструментация подсчёта draws; N=100_000 вызовов nextInt(6)/nextInt(20)
  - When: измерить среднее число draws на вызов; вызвать nextFloat(stream); проверить входной stream до/после
  - Then: среднее draws ≤2; nextFloat.value∈[0,1) и возвращает новое состояние; входной stream не мутирован (deep equal до/после; результат — новый объект); nextInt тоже не мутирует входной stream
  - Edge cases: bound=1 → ровно 1 draw; bound=2^32 → 1 draw; worst-case отдельного вызова не ограничен (геометрическое), но expected ≤2; nextFloat из state=0 → 0.26642920868471265; повторный вызов с тем же stream → тот же результат

- **AC-4**: потоки независимы: продвижение одного не меняет другой
  - Given: rng{world,playerRolls} из seed=42 (world.state=0x78A1ECE2, playerRolls.state=0xB1A00E41)
  - When: продвинуть playerRolls на 100 draws; отдельно продвинуть world на 100 draws
  - Then: после продвижения playerRolls состояние world побитово равно исходному (0x78A1ECE2) и наоборот; seed обоих потоков неизменен; результат world-draw не зависит от числа playerRolls-draws
  - Edge cases: 0 draws; чередование world/playerRolls; мутация «общий state на оба потока» → тест падает; ENTER_FACES не двигает ни один поток (проверяется в Story 008 AC-2)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/rng_nextint.test.ts` — must exist and pass

**Status**: [x] Verified (2026-11-23)

**Implementation**: `src/engine/src/core/rng-draws.ts` — `DrawResult` тип, `nextInt(stream, bound)` (rejection sampling, код ADR-0006 дословно; guard bound целое 1..2^32 → throw с русской причиной при нарушении) и `nextFloat(stream)` (один шаг mulberry32). Обе функции чистые: входной stream не мутируется, возвращается новый `RngState` с сохранённым `seed`. Отдельный модуль вместо дополнения `rng.ts`: тест story-002 (`rng_prng_contract.test.ts`, блок изоляции) явно утверждает, что `rng.ts` НЕ экспортирует `nextInt`/`nextFloat`, а контракт запрещает редактировать чужие модули; assignment допускает отдельный модуль. Импорт только относительный `./rng` (step/RngState story-002). Грани д6/д20 = `value + 1` — потребитель reducer Story 008, здесь не реализуется.

**Test run (2026-11-23)**:
- `npm run test:engine` — 5 файлов, 51/51 passed (финальный прогон 2026-11-23 после исправления story-004): `rng_nextint.test.ts` 13 тестов (AC-1: 4, AC-2: 3, AC-3: 3, AC-4: 2, изоляция: 1) + `rng_prng_contract.test.ts` 18/18 (story-002 не сломан) + engine_isolation 20/20 + infrastructure_smoke + registry_tables_sync.
- `npm run typecheck` — чисто (финальный прогон 2026-11-23: tsc -b src/engine src/app + tests/tsconfig.json, 0 ошибок). Промежуточная краснота была ТОЛЬКО из-за `journal.ts(95,74): TS18048` (story-004, параллельная работа); владелец уведомлён и исправил; файлы story-003 были чисты и при изолированном прогоне tsc --strict.
- Фикстуры QA воспроизведены ТОЧНО: rejection bound=3e9/state=2 → draw1 x=3153583793 REJECT (state 0x6D2B79F7), draw2 x=1395857638 ACCEPT (value=1395857638, state 0xDA56F3EC), ровно 2 draws; bound=1 → value=0/1 draw; bound=2^32 → value=x/1 draw; bound=0/-1/1.5/NaN/2^32+1/±Infinity → throw (русская причина), вход не мутирован; грани д6 [1,4,2,5,2] / д20 [13,4,8,1,8], финальный state=0xD379700A.
- Равномерность seed=42 playerRolls N=600000: χ²(д6)=4.727<20.515 (df5), χ²(д20)=24.539<40.79 (df19); все частоты >0. E[draws] N=100000: д6/д20 ≤2 (фактически ≈1; подсчёт draws точный через инверсию инкремента состояния по модулю 2^32).
- nextFloat(state=0) → 0.26642920868471265/state=0x6D2B79F5; value∈[0,1) на 1000 draws; повторный вызов с тем же stream идентичен; чистота nextInt/nextFloat подтверждена deep equal до/после (включая Object.freeze-вход и rejection-путь).
- Потоки независимы: 100 draws playerRolls не меняют world (0x78A1ECE2) и наоборот (playerRolls 0xB1A00E41); seed обоих неизменен; чередование 50+50 эквивалентно последовательным цепочкам; 0 draws — состояние не меняется.
- Мутационные проверки с откатом (os.tmpdir, исходник не тронут, зависимость ./rng подменяется стёртой копией реального rng.ts): наивный `% bound` без rejection принимает draw1 → value=153583793/state=0x6D2B79F7 ≠ эталон; limit→2^32 роняет ту же фикстуру; после отката эталоны воспроизводятся. Скан изоляции rng-draws.ts (сканер story-001) → 0 нарушений.
- Замечание: `state` в step — знаковое int32 (`(s+C)|0`, контракт story-002); QA-эталоны записаны как uint32 hex → сверка побитово через `>>>0` (значения идентичны, различие только представления).

---

## Dependencies

- Depends on: Story 002 must be DONE
- Unlocks: Story 008

---

## Completion Notes
**Completed**: 2026-11-23
**Criteria**: 4/4 passing (AC-1 ×4 тестов, AC-2 ×3, AC-3 ×3, AC-4 ×2 + изоляция ×1 = 13; все COVERED, UNTESTED нет)
**Deviations**: Реализация в отдельном модуле `src/engine/src/core/rng-draws.ts` вместо дополнения `rng.ts` — тест story-002 явно запрещает экспорт nextInt/nextFloat из rng.ts, контракт запрещает редактировать чужие модули; assignment допускает отдельный модуль. Промежуточная краснота глобального typecheck (journal.ts TS18048, story-004) устранена владельцем; финальные `npm run typecheck` и `npm run test:engine` зелёные.
**Test Evidence**: Logic — `tests/unit/engine/rng_nextint.test.ts` (13 тест-функций, 2 мутационные проверки с откатом); `npm run test:engine` 51/51 passed (story-002 18/18 и engine_isolation 20/20 не сломаны)
