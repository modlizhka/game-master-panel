# Story 004: Дебафф «В говно»: 2 Пива подряд за бой → пропуск хода

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: два Пива подряд за один бой дают дебафф «В говно» и пропуск хода владельцем)
**Requirement**: `TR-consumables-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002
**ADR Decision Summary**: `DebuffId 'drunk'` — схема (CharacterState.debuffs, Complete); пропуск хода — инициатива turn-machine (механизм пропуска живого персонажа — новый переход в очереди хода: пропуск без броска); пиво-счётчик боя — состояние.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. «Два Пива подряд за один бой»: счётчик последовательных использований Пива владельцем в бою (story 002-поле beerCountThisBattle); срабатывание — при втором.

**Control Manifest Rules (this layer)**:
- Required: дебафф + пропуск хода владельца.
- Forbidden: пропуск чужих/очереди Кофе-дополнительных без дебаффа; накопление дебаффа >1.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §11 (E18), scoped to this story:*

- [ ] AC-1: Второе Пиво подряд тем же владельцем в одном бою (счётчик beerCountThisBattle→2, сброшенном при новом бое; «подряд» — без иных расходников-прерываний? — канон: 2 пива подряд за один бой: последовательные употребления пива; третье пиво — уже после дебаффа? зафиксировать: счётчик растёт, дебафф выдаётся при достижении 2, повтор не дублируется (de-dup по `debuffs.includes('drunk')`).
- [ ] AC-2: Следующий собственный ход владельца — пропущен: персонаж не бросает, фаза/активный переходят дальше; дебафф снимается после пропуска; Кофе-очередь дебаффнутого не получает доп. ход, пока пропуск не исполнен (взаимодействие E17×E18 — зафиксировать детерминированным порядком).
- [ ] AC-3: Эффекты пива первого/второго употребления (×2 хода) не отменяются дебаффом задним числом.
- [ ] AC-4: Новый бой — счётчик/дебафф сброшены (charges-граница); мёртвый персонаж не «исполняет» пропуск (пропускается как мёртвый).
- [ ] AC-5: Журнал — русские события дебаффа и пропуска; legalActions в пропущенном ходе — пустые (только автопроход), state сериализуем.

---

## Implementation Notes

*Derived from ADR-0002 + turn-011 (инициатива, Complete):*

- Хук при USE_CONSUMABLE beer (story 002 dispatch): счётчик++; ==2 → push 'drunk' (de-dup).
- Пропуск: в advanceTurn — при активном с 'drunk': снять дебафф, не входя в фазу броска, перейти к следующему (паттерн пропуска мёртвых R7 — единый механизм «пропуск с причиной»).
- beerCountThisBattle в battle-состоянии (reset при новом бою — связка run/charges).
- Третье пиво в бою (после исполнения пропуска) — счётчик 3: дебафф повторно? Канон молчит → де-dup: только один «drunk» за подрядку; после пропуска счётчик сбросить в 0 (фиксация; эскалация не нужна — локальное решение задокументировать комментарием §11 E18).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: ×2 пиво-ход.
- Story 007: Кофе-очередь (взаимодействие — тест).
- UI-иконка дебаффа — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: подрядка
  - Given: c1 beer (ход 1), beer (ход 1 повторно — нестикаемый множитель, счётчик 2)
  - When: после второго
  - Then: c1.debuffs=['drunk']; журнал-событие; третий beer — без второго 'drunk' (de-dup)
  - Edge cases: пиво c1, затем ход прошёл, пиво c1 снова (2-е за бой) → всё равно дебафф (канон «подряд за один бой», не «в одном ходу»)

- **AC-2**: пропуск
  - Given: круг инициативы [c1(drunk), c2]
  - When: наступание хода c1
  - Then: c1 не бросает; активен c2; 'drunk' снят; повторного пропуска нет
  - Edge cases: c1 с pending-кофе — пропуск исполняется первым, Кофе-ход не сгорает (порядок зафиксирован)

- **AC-3**: задним числом
  - Given: beer ×2 в ходу 1; RECORD в том же ходу
  - When: урон
  - Then: ×2 действовал до дебафф-пропуска; после пропуска — ×1
  - Edge cases: —

- **AC-4**: границы
  - Given: бой 2 (тот же c1)
  - When: beer×2 заново
  - Then: счётчик с 0 → дебафф снова возможен; мёртвый c1 — пропускается как мёртвый (без «двойного» пропуска)
  - Edge cases: —

- **AC-5**: сериализация
  - Given: drunk-active
  - When: replay
  - Then: тот же пропуск
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/drunk-debuff.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 002; turn-machine-011 (инициатива, Complete)
- Unlocks: Story 008
