# Story 010: Сквозной детерминизм типов (replay/режимы/мутации)

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: одинаковые сид и действия воспроизводят грани, расколы, разрушения, преобразования и журнал при повторном проигрывании; физический ввод не вызывает дополнительных случайных бросков)
**Requirement**: `TR-custom-dice-008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006 + ADR-0010 + ADR-0002
**ADR Decision Summary**: раскол — мировой поток (единственный RNG-канал типов); преобразования/счётчики — детерминированные мутации; replay = reduce по журналу; equalModuloMode — режимная инвариантность (splitDraw мировой → не зависит от режима бросков игрока).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Финальный regression-шов эпика (прецеденты rewards-010/consumables-008/golden_run).

**Control Manifest Rules (this layer)**:
- Required: полный прогон; хеш-цепочка; мутационная чувствительность.
- Forbidden: второй канал случайности.
- Guardrail: —

---

## Acceptance Criteria

*From GDD, scoped to this story:*

- [ ] AC-1: Golden-забег-сценарий (INIT → бой: glass-разрушение → ice-таяние вулканом → magma→obsidian превращение → split → stone через все каналы → cheat/gum) при фиксированном сидy: двойной прогон + replay(actions) — identical (грани/расколы/выведения/журнал/hesh-цепочка).
- [ ] AC-2: Физический ввод (ENTER_FACES/ENTER_ENEMY_FACES с теми же значениями) не добавляет случайных бросков: equalModuloMode(a, b) = true; splitDraw-последовательность world идентична.
- [ ] AC-3: Мутационная чувствительность: инъекция (order swap splitDraw до/после банка в копии) меняет golden → ловится; откат через tmp-копию (паттерн classes).
- [ ] AC-4: Смена сида меняет карту/врагов, но типовые правила (стаки/счётчик/превращение/восполнение) воспроизводятся инвариантно к сидy (параметризованные фикстуры).

---

## Implementation Notes

*Derived от replay-005/golden_run (Complete):*

- Тест без продакшен-кода; сценарный лог строится на фикстурах stories 003–009.
- AC-2: физический ввод НЕ двигает playerRolls — world изолирован; assert rng.world-цепочки равны, playerRolls — исключаемы компаратором.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: golden
  - Given: seed 90210; скрипт ~25 действий
  - When: два прогона + replay
  - Then: хеши равны; журнал событий типов (раскол/таяние/превращение/восполнение) идентичен
  - Edge cases: мутация порядка consumption world → падает

- **AC-2**: режимы
  - Given: тот же скрипт, физический ввод
  - When: equalModuloMode + world-цепочка
  - Then: равны; «дополнительных случайных бросков» нет (число world-вызовов одинаково)
  - Edge cases: —

- **AC-3**: чувствительность
  - Given: мутация (splitDraw до урона участия — вместо после)
  - When: golden
  - Then: падает (ловит); откат
  - Edge cases: —

- **AC-4**: сид-инвариантность правил
  - Given: сид A/B
  - When: идентичные типовые скрипты (фикстуры)
  - Then: правила срабатывают одинаково (разница только случайных граней)
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/dice-replay.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001–009
- Unlocks: — (эпик закрыт)
