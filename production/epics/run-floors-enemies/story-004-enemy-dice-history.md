# Story 004: Вражеские кубики E3: сумма Nд6, временные, история д6, автоброски

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: кубики врага E3 — урон атаки равен сумме выпавших граней Nд6; временные кубики (Дротик, Шипы) исчезают со стола сразу после броска; поле «Автоматические броски» переключает автоматический подсчёт и ручной ввод ГМа без изменения результата по сиду; история врага для Удочки — последний завершённый ход, очищается при начале боя)
**Requirement**: `TR-run-006`, `TR-run-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 (ревизия 2026-11-20: ENTER_ENEMY_FACES) + ADR-0006
**ADR Decision Summary**: при auto-rolls on грани врага генерирует мировой RNG, ENTER_ENEMY_FACES отклоняется; при off — атомарный полный ввод, RNG не двигается; `enemyDiceHistory` заполняется из фактических граней независимо от источника; «Автоматические броски» — app-local поле (в RunState не входит, TR-ux-020/009).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Часть уже реализована turn-machine-010 (гейт ENTER_ENEMY_FACES, pendingEnemyFaces, history в endTurnChain — reducer.ts 1463–1497, Complete); story доводит остаток E3: временные кубики и семантику «последний завершённый ход/очистка при бое», сверяет равенство режимов.

**Control Manifest Rules (this layer)**:
- Required: урон = сумма граней Nд6; временные исчезают после броска; история = грани д6 последнего завершённого хода; очистка при начале боя.
- Forbidden: накопление истории более чем 1 ход; изменение результата по сиду при переключении режима; источник граней как поле RunState.
- Guardrail: шаг 2 §3.7 ≤ бюджета endTurnChain (16 мс).

---

## Acceptance Criteria

*From GDD + RULES.md §8.3 [УТОЧНЕНО E3], scoped to this story:*

- [ ] AC-1: Урон атаки врага — сумма фактических граней N д6 (N = `enemy.diceCount`), включая элементальный бонус разновидности («д6 × этаж» = сумма кубиков), в порядке §3.7 шаг 2 (R6: HP≤0 — атака пропущена).
- [ ] AC-2: Каждый кубик, считающий урон помимо основных комбинаций (Шипы-ответка, Дротик), — временный: исчезает со стола сразу после броска; в `enemyDiceHistory` для Удочки попадают только кубики д6 врага (временные — нет; Каменного у врага не бывает).
- [ ] AC-3: `enemyDiceHistory` = грани д6 последнего завершённого хода врага (глубина ровно 1); очищается при начале каждого нового боя (включая смену этажа/узла боя).
- [ ] AC-4: Переключение auto-rolls (SET_AUTO_ROLLS, E3) не меняет результат по сиду: автопрогон и equalModuloMode-сверка с ручным вводом тех же граней дают равные состояния (мировой поток не зависит от режима бросков игрока; история из фактических граней).
- [ ] AC-5: При auto-rolls on ENTER_ENEMY_FACES отклоняется; при off — принимается атомарно полным составом (регрессия turn-machine-010 в контексте feature-наполнения).

---

## Implementation Notes

*Derived from ADR-0002/0006 + turn-machine-010 (Complete):*

- Не дублировать applyEnemyFaces — расширять существующий канал: `collectEnemyFaces`/history-логика reducer.ts (1480–1493) уже пишет фактические грани; проверить фильтрацию временных (Дротик игрока — consumables-006; вражеские «временные» — Шипастый: его ответный бросок §8.3 не входит в д6-основу атаки и в историю).
- Очистка истории: уже уходит с BattleState при новом бое (pendingEnemyFaces/history не текучи); добавить явный тест.
- Шипы (retaliation d6×этаж = сумма кубиков, временный) — effect-side story 005; здесь — классификация «временный/в историю не входит».
- Тесты: `tests/unit/engine/enemy-dice-history.test.ts` + режимное равенство через equalModuloMode (support-фикстуры engine).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 005: сам расчёт элементального бонуса/Шипов по §4/§3.7.
- artifacts-004: потребление истории Удочкой.
- dice-types-005/009: таяние/восполнение (Вулкан — story 006).
- UI-переключатель «Автоматические броски» — Presentation (DEFERRED ADR-0011); поле app-local.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: сумма Nд6
  - Given: враг этажа 3 (3д6), fixed faces {2,5,6}
  - When: endTurnChain шаг 2
  - Then: урон = 13; при Пылающем добавляется отдельный огненный экземпляр (сумма 3д6 бонуса) — не в базовую сумму
  - Edge cases: R6 — HP врага ≤0: шаг пропущен, урона нет

- **AC-2**: временные вне истории
  - Given: бой, враг Шипастый; шаг 3 (Шипы d6×этаж) бросает
  - When: чтение battle.enemyDiceHistory после хода
  - Then: история содержит только д6 атаки (diceCount граней); временный бросок Шипов/Дротика в неё не попал, со стола исчез сразу
  - Edge cases: мутация «временный остаётся на столе» → падает

- **AC-3**: глубина 1 и очистка
  - Given: ход врага A, затем ход B
  - When: история после B
  - Then: только грани B; при старте нового боя (следующий боевой узел) history=[]
  - Edge cases: бой 1→бой 2 без поражения — очистка (pending тоже снимается)

- **AC-4**: равенство режимов
  - Given: один seed; автопрогон боя; параллельно ручной ENTER_ENEMY_FACES теми же гранями
  - When: equalModuloMode(a,b) (исключая playerRolls/режимные записи)
  - Then: равны (hp/стол/банк/rng.world/мировые события); история идентична
  - Edge cases: mixed-режимы в одном бою не смешиваются (источник — тип действия в журнале)

- **AC-5**: гейты (регрессия)
  - Given: auto on: ENTER_ENEMY_FACES; auto off: частичный состав
  - When: reduce
  - Then: reject с русской причиной в обоих; состояние referentially equal
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/enemy-dice-history.test.ts` — must exist and pass (режимное равенство — там же через engine-support)

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 002; turn-machine-010 (ENTER_ENEMY_FACES, Complete)
- Unlocks: artifacts-004 (Удочка), story 005 (бонусы)
