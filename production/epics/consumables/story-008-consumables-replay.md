# Story 008: Сквозная детерминированность расходников (replay/режимы)

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: одинаковые сид, состояние и последовательность использований расходников дают одинаковые HP, журнал, RNG и итоговое состояние при повторном проигрывании)
**Requirements**: `TR-consumables-007` (детерминизм), кросс `TR-consumables-001..006, 008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006 + ADR-0010 + ADR-0002
**ADR Decision Summary**: вся случайность расходников — мировой поток (Дротик); Жвачка/Пиво/Кетамин/Кофе/Пончик — без скрытой случайности; replay=createInitialState+reduce; equalModuloMode для равенства режимов ввода.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Финальный regression-шов эпика (прецедент rewards-010).

**Control Manifest Rules (this layer)**:
- Required: детерминированные переходы; сериализуемые флаги (beer/ketamine/drunk/coffeeQueue/floorFlags).
- Forbidden: второй канал мутаций; UI-компенсация рассинхронов.
- Guardrail: —

---

## Acceptance Criteria

*From GDD, scoped to this story:*

- [ ] AC-1: Golden-скрипт: INIT_RUN(фикс. сид) → бой → цепочка «donut → beer → beer (дебафф) → coffee ×2 → gum → dart → ketamine после пива этажа (расход без эффекта)» → сравнение двойного прогона и replay(actions): hp/дебаффы/флаги этажа/очередь/журнал/itog — идентичны.
- [ ] AC-2: equalModuloMode: тот же скрипт с физическим вводом граней игрока — состояние равно по компаратору (исключения playerRolls/режимных записей).
- [ ] AC-3: Serialize→deserialize mid-run (после «В говно», до пропуска; после dart) — флаги/счётчики восстановлены, продолжение идентично не-сериализованному прогону.
- [ ] AC-4: Мутационная чувствительность: смена порядка consumption world-потока в любом обработчике эпика (инъекция-тест) меняет golden — т.е. golden его ловит.

---

## Implementation Notes

*Derived from replay-005/golden_run (Complete):*

- Тест-харнес существующий (tests/unit/engine/support, golden_run pattern); новый golden-файл фикстур не требует продакшен-кода.
- Скрипт покрывает все шесть предметов и обе границы (ход/этаж) одним логом.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: golden
  - Given: seed 4242; скрипт 12 действий
  - When: прогон×2 + replay
  - Then: хеш-цепочки равны; итоговый snapshot (hp всех, debuffs, floorFlags, coffeeQueue, charges) deep-equal
  - Edge cases: —

- **AC-2**: режимы
  - Given: тот же скрипт, ENTER_FACES/ENTER_ENEMY_FACES-версия
  - When: equalModuloMode
  - Then: равны; dart-грань (world) не изменилась от режима
  - Edge cases: —

- **AC-3**: mid-run сохранение
  - Given: снятие состояния после 6-го действия
  - When: восстановление + продолжение
  - Then: идентично цельному прогону
  - Edge cases: «drunk» не потерян при round-trip

- **AC-4**: чувствительность
  - Given: мутация (swap dart/gum world-порядка в тестовой копии)
  - When: golden-сравнение
  - Then: падает (значит ловит)
  - Edge cases: откат мутации (os.tmpdir-паттерн классов)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/consumables-replay.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001–007
- Unlocks: — (эпик закрыт)
