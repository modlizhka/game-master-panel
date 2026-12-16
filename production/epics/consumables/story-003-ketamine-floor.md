# Story 003: Кетамин E18: ÷2 входящий весь бой, этаж-флаг Пива, отключения

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3.5 ч (L)

## Context

**GDD**: `design/gdd/consumables.md` (AC: Кетамин уменьшает входящий урон владельца весь бой и не влияет на чужой урон; после Пива на том же этаже защита не применяется, а Кетамин без эффекта расходуется; после смены этажа прежнее Пиво не блокирует новый эффект; Пиво после Кетамина на том же этаже отключает активную защиту Кетамина; система хранит факт употребления Пива в границах этажа отдельно от длительности его множителя в одном ходе)
**Requirement**: `TR-consumables-003`, `TR-consumables-005`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007 (ревизия) + ADR-0008
**ADR Decision Summary**: входящий урон: базовый → Кетамин ÷2 у владельца → вычитание без клампинга (applyIncomingDamage `{state, dealt}`, damage-014 Complete — порядок «Кетамина ÷2 — архитектура»); `ketamine_divisor` — реестр; `floorFlags.beerUsed` — схема Complete (сброс на границе этажа — run-переход).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Разделение: «флаг пива этажа» (floorFlags) ≠ «beerActive 1 ход» (story 002) — GDD явно.

**Control Manifest Rules (this layer)**:
- Required: ÷2 только владельцу весь бой; расход без эффекта; отключение Пивом на этаже.
- Forbidden: ÷2 исходящему/чужому/мгновенным эффектам самого владельца; сброс факта этажа в пределах этажа.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §11 (E18), scoped to this story:*

- [ ] AC-1: `USE_CONSUMABLE ketamine`: списание; если `floorFlags.beerUsed===true` — защита НЕ активируется, предмет расходуется (без эффекта, E18); иначе флаг `ketamineActive(персонаж)` до конца боя.
- [ ] AC-2: Входящий урон владельцу: ÷2 (ketamine_divisor) перед вычитанием HP; на атаки по врагу/других героев/исходящие мгновенные — не влияет; dealt/журнал отражают деление; HP без клампинга.
- [ ] AC-3: Пиво после активного Кетамина на том же этаже: защита отключается (флаг снят; `floorFlags.beerUsed=true` устанавливается при употреблении Пива); последующий входящий урон — полный.
- [ ] AC-4: Смена этажа: `floorFlags.beerUsed` сбрасывается (run-переход); новый Кетамин на следующем этаже легален и действует, несмотря на пиво прошлого этажа; длительность активного Кетамина — бой (смена боя снимает).
- [ ] AC-5: Повторный Кетамин в том же бою: канон «на весь бой» —Effect не «стакается» до ÷4 (идемпотентно/второй расход — зафиксировать: второй экземпляр не удваивает деление).

---

## Implementation Notes

*Derived from ADR-0007/0008 + apply-incoming-damage (Complete):*

- Флаг: CharacterState/бой-словарь `ketamineActive` (сериализуем); предикат `ketamineGuard(state, victimId) = active && !blockedThisFight`.
- use-ketamine: проверка floorFlags.beerUsed → «расход без эффекта» ветка (журнал-причина).
- use-beer (story 002): установить `floorFlags.beerUsed=true` + отключение активного кетамина владельца (AC-3) — единый переход.
- applyIncomingDamage: ÷2 владелец — доayoutка есть (damage); проверить интеграцию (dealt÷2) и что self-урон не делится дважды.
- Сброс floorFlags — точка смены этажа (run story 002/011-связка; здесь контракт «этаж-граница»).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: сам beer-множитель хода.
- Story 004: подряд-пива дебафф.
- run-008/002: переходы этажей (зависимость-контракт).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: расход без эффекта
  - Given: c1 пил пиво на этом этаже (floorFlags.beerUsed=true); ketamine в inventory
  - When: USE ketamine
  - Then: списан; ketamineActive=false; журнал «расходован без эффекта (§11, E18)»; входящий урон 10 → −10
  - Edge cases: без пива этажа → активен; «1 ход пива» закончился, floorFlag=true → всё равно блок (отдельность факта/длительности!) — мутация-контроль

- **AC-2**: ÷2 владельцу
  - Given: c1 ketamineActive; враг атакует 11; c2 получает 8
  - When: endTurnChain шаг 2
  - Then: c1 −6 (11÷2=5.5? — деление целого урона: канон «вдвое»; фиксироватьImplemented-округление damage-контракта {state,dealt} — damage-эпик решил; тест сверяется с реализованным правилом (floor/round) — зафиксировать как есть, новых округлений не вводить — 11/2=5.5: проверить damage-поведение (dr/как реализовано), assert по факту; c2 −8 полные
  - Edge cases: исходящий урон c1 врагу — не ÷2; мгновенные эффекты c1 — не ÷2

- **AC-3**: пиво гасит защиту
  - Given: ketamineActive; тот же бой/этаж; USE beer
  - When: последующая атака 12
  - Then: −12 (защита снята при употреблении); beer ×2 на выходе — есть (независимо)
  - Edge cases: журнал фиксирует отключение

- **AC-4**: граница этажа
  - Given: пиво этажа 2 → кетамин заблокирован; смена этажа 2→3 (run)
  - When: USE ketamine на этаже 3
  - Then: активен и действует; beerUsed(false)
  - Edge cases: ketamineActives бой-граница: новый бой → снят

- **AC-5**: повтор
  - Given: ketamineActive; второй ketamine
  - When: входящий 10
  - Then: −5 (не −2.5/−0); списание второго — происходит? — расход без двойного эффекта (фиксация поведения в тесте)
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/ketamine-floor.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 002; damage-014 (÷2 канал, Complete); floorFlags схема (Complete)
- Unlocks: Story 004, 008
