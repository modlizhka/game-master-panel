# Story 010: Гибель: пропуск инициативы R7, приоритет полного сброса над маршрутом

> **Epic**: Feature — Run, Floors & Enemies
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/run-floors-enemies.md` (AC: смерть одного героя пропускает только его инициативу (включая гибель от стартового эффекта локации, R7), полная гибель очищает весь прогресс; Edge: если погибла вся партия, сброс забега имеет приоритет над продолжением маршрута; награда за бой не сохраняет инвентарь/прокачку §5.4)
**Requirement**: `TR-run-011`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0010
**ADR Decision Summary**: инициатива/пропуск мёртвых — turn-machine-011 (Complete: R7, раунд, очередь Кофе); переход в phase 'lost' — шаг 5 §3.7 проверки смерти (endTurnChain, Complete); NEW_RUN = blank + первая запись журнала (replay-004). Здесь — сквозные сценарии run-уровня: гибель от локации на шаге 1, приоритет сброса над продвижением узла, смерть не передаёт артефакты (кросс artifacts-008).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Дробные/отрицательные HP — инвариант Q12 (без клампинга) — «мёртв» = hp ≤ 0 предикатом.

**Control Manifest Rules (this layer)**:
- Required: mёртвый пропускается в круге инициативы; полная гибель → 'lost' → только NEW_RUN; прогресс не сохраняется.
- Forbidden: воскрешение Кофе/Магией крови (регрессия Core); продолжение маршрута после 'lost'; наследование инвентаря/золота.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §3.8/§5.4, scoped to this story:*

- [ ] AC-1: Гибель персонажа от стартового эффекта локации (шаг 1 §3.1: Вулкан/Айсберг/шанс Пустыни? — нет: только локации урона) выбивает его из текущего хода: он не бросает, ход переходит следующему живому; круг инициативы дальше пропускает его (R7).
- [ ] AC-2: Гибель одного из нескольких — забег продолжается: узел/бой не сброшены, маршрут не прерван; предметы погибшего остаются в его инвентаре (не передаются живым).
- [ ] AC-3: Гибель всей партии (в т.ч. в середине хода/цепочки) переводит в 'lost' с приоритетом над любым продолжением маршрута: последующие переходов узлов нет; единственный выход — NEW_RUN (сброс инвентаря/золота/шкал/карты/наград).
- [ ] AC-4: NEW_RUN после 'lost' не наследует ни один прогресс (сквозной сценарий с заполненным состоянием: gold/inventory/upgrades/seenArtifacts/map — всё обнулено; регрессия replay-004 на комбинированной фикстуре).
- [ ] AC-5: Отклонения: любое действие (ROLL/NODE_ACTION/…) в фазе 'lost', кроме NEW_RUN/SET_AUTO_ROLLS, — reject с русской причиной.

---

## Implementation Notes

*Derived from turn-machine-011/009 + replay-004 (все Complete):*

- Основная работа — сквозные интеграционные сценарии, не новый код; при расхождении (например, 'lost' выставляется только шагом 5, а локация-смерть на шаге 1 обязана тоже переводить — проверить конец цепочки: шаг 1 смерть → выбивание; 'lost' — когда умер последний живой) — точечная правка в turn/reducer с регрессией.
- Фикстура: партия 4 (разные классы), бой в Вулкане/Айсберге, поэтапная гибель; assert на каждом шаге круга.
- Проверить: очередь Кофе не воскрешает и не даёт ход мёртвому (E17, Core-регрессия).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-machine-011/003: сама механика R7/пропуска (Complete).
- rewards-010: сброс gold/наград при NEW_RUN (перекрёстная проверка там же).
- artifacts-008: «смерть не передаёт артефакты» как ownership-тест (тут — сценарная рамка).
- Экран поражения UI — Presentation (DEFERRED).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: локационная смерть на шаге 1
  - Given: инициатива [a,b,c]; a hp=2; Вулкан fixed face {5}
  - When: начало хода a
  - Then: a hp −3 (≤0), не бросает; активен b; следующий круг пропускает a; c и b ходят
  - Edge cases: a — последний живой → 'lost' (AC-3)

- **AC-2**: один мёртв — забег жив
  - Given: партия 4, один погиб в бою
  - When: завершение боя / следующий узел
  - Then: маршрут продвигается; инвентарь погибшего не перераспределён; его предметы/кубики недоступны броска нет (владелец мёртв)
  - Edge cases: его нестандартные кубики на столе? — не попадают (кубики бросает только активный живой)

- **AC-3**: полная гибель — приоритет
  - Given: бой; последний персонаж умирает от шага 2/3
  - When: продолжение цепочки
  - Then: phase 'lost'; попытки продвижения узла/следующего боя отсутствуют; награда погибшего боя не выдаётся
  - Edge cases: simultaneous (шипанул сам?) — порядок шагов фиксирован, проверка на шаге 5

- **AC-4**: NEW_RUN чистота
  - Given: rich-state (gold 340, инвентари, upgrades, seenArtifacts, map, battle) → 'lost' → NEW_RUN → INIT_RUN
  - When: deep-сверка с blank
  - Then: всё обнулено; журнал — сброс + новая игра; replay двух забегов независимо
  - Edge cases: мутация «сохранить gold» → падает (регрессия new_run)

- **AC-5**: гейт 'lost'
  - Given: phase 'lost'
  - When: ROLL / RECORD / NODE_ACTION / USE_CONSUMABLE
  - Then: rejected (русские причины); legalActions=['NEW_RUN', 'SET_AUTO_ROLLS']
  - Edge cases: двойной NEW_RUN — второй rejected (фаза уже setup)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/death-priority.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 002, 006; turn-machine-003/009/011 (Complete); replay-004 (Complete)
- Unlocks: story 011; rewards-010
