# Story 007: Пончик без потолка; Кофе: доп. ход очередью, враг не ходит, стакается

> **Epic**: Feature — Consumables
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/consumables.md` (AC: Пончик восстанавливает заданную каноном величину без потолка, в том числе выше расчётного здоровья; тесты с Латами и без сверяют прирост с каноном, а не с максимумом; Кофе (E17): дополнительный ход владельца начинается сразу после завершения текущего хода по цепочке §3.7; враг между текущим и дополнительным ходом не ходит; несколько Кофе дают несколько дополнительных ходов подряд; каноническая инициатива остальных живых и пропуск мёртвых сохраняются; дополнительный ход не воскрешает мёртвых и не сдвигает инициативу остальных)
**Requirements**: `TR-consumables-008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0007
**ADR Decision Summary**: Пончик — прямое пополнение текущего HP (`donut_heal` реестра) без потолка (Q12); Кофе — enqueue в `coffeeQueue` (схема Complete, исполнение через turn-011 очереди — Core), доп. ход проходит общую машину (§3.8/§11), шаг 2 §3.7 для промежутка не выполняется (враг не ходит).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. turn-machine-011 (очередь, Complete) — исполняет; здесь — постановка в очередь при использовании + reject мёртвому (E17 edge «не позволяет мёртвому вернуться»).

**Control Manifest Rules (this layer)**:
- Required: +10 без клампинга; доп. ход сразу, стакается, враг не ходит между.
- Forbidden: потолок calculated; воскрешение; переписывание инициативы остальных.
- Guardrail: очередь сериализуема.

---

## Acceptance Criteria

*From GDD + RULES.md §5/§11 (E17), scoped to this story:*

- [ ] AC-1: `USE_CONSUMABLE donut`: hp владельца += `donut_heal` (реестр 10) без клампинга: hp 95→105 (выше calculated 100); с Латами (calculated 120) — тот же прирост 10; журнал-событие.
- [ ] AC-2: `USE_CONSUMABLE coffee`: enqueue `active` в `coffeeQueue` (хвост); Кофе не расходует текущий ход досрочно; при завершении текущего хода (конец цепочки) дополнительный ход исполняется сразу: тот же персонаж, враг между ходами не атакует (шаг 2 в промежутке пропущен).
- [ ] AC-3: Стакинг: 2 Кофе за ход(ы) → 2 доп. хода подряд; очередь остальных живых не изменена; мёртвый в очереди — не входит/исполняется как пропуск (не воскрешает).
- [ ] AC-4: Обязательная цепочка предыдущего хода (конец §3.7: атака? — в промежутке «до текущего→доп» шаг 2 НЕ выполняется; остальные шаги текущего хода — по цепочке) не отменяется; доп. ход — полноценный (бросок/обязательства/сгорание).
- [ ] AC-5: Отклонения: без предмета/чужой/мёртвый активный — reject без enqueue; replay детерминирован.

---

## Implementation Notes

*Derived from ADR-0002 + turn-machine-011 (очередь, Complete):*

- use-dispatch: donut → `applyHealNoCap`; coffee → `enqueueCoffee(state)` (guard мёртвый/чужой); `hp.ts`-механика (turn) уже считает без потолка.
- Исполнение: advanceTurn существующий (проверка: шаг 2 endTurnChain пропускается для переходов очереди Coffee — turn-011 реализовал «враг не ходит между текущим и доп.» — регрессия-assert).
- Тесты связки с Пивом-границами (ход-доп — новый «свой ход» пива? — beerActives граница хода владельца: доп. ход — тот же персонаж; фиксация: пиво 0-доп-хода истекло на границе; new beer в доп. ходу — легок).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- turn-machine-011/009: цепочка/очередь исполнения (Complete).
- Story 004: пропуск-дебафф (взаимодействие — там).
- UI-анимация хода — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: Пончик
  - Given: c1 hp 95 (calculated 100); с Латами: hp 115 (calculated 120/этаж 1)
  - When: USE donut
  - Then: 105; 125; без клампинга (deep-equal calculated-не-потолок); журнал
  - Edge cases: hp −5 → +5 (≤0 остаётся мёртвым? — лечение не воскрешение: −5+10=5>0 → оживает? Q12-канон: смерть = проверка шага 5; лечение вне боя может вернуть >0 — эскалационный пробел? §11 «пополняет 10 здоровья» без оговорок; OPEN_QUESTIONS R7: мёртвые пропускаются... Фиксация: hp становится 5 (арифметика без клампинга; возврат в игру — не определён каноном как «воскрешение лечением» vs «hp>0 жив»; НЕ вводим правило — тестируем арифметику hp и помечаем awaiting gm-rules-auditor для game-статуса), тест не ассертит «живость»

- **AC-2**: Кофе-сразу
  - Given: круг [c1,c2], c1 USE coffee, завершает ход (RECORD→endTurnChain)
  - When: advance
  - Then: активен снова c1 (доп. ход); c2 после; шаг 2 (атака врага) в промежутке не выполнен (hp партии не тронут атакой между; journal без enemyAttackEvent в промежутке)
  - Edge cases: Шипы текущего хода — исполнены (шаг 3 своего конца хода), это не «ход врага между»

- **AC-3**: стаки
  - Given: c1: USE coffee; в доп. ходу ещё coffee; конец
  - When: прогон очереди
  - Then: c1×3 подряд (текущий+2 доп.), затем c2; мёртвый c3 в круге пропущен как обычно; c1 с hp≤0 не получает доп. ход (reject enqueue при мёртвом)
  - Edge cases: очередь сериализуема/переживает replay

- **AC-4**: полноценность
  - Given: доп. ход
  - When: ROLL/обязательства/сгорание
  - Then: как обычный ход; банк общий; beerActives истёк между (граница хода)
  - Edge cases: —

- **AC-5**: reject/replay
  - Given: без предмета; чужой USE
  - When: reduce
  - Then: reject; coffeeQueue пуста; replay идентичен
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/donut-coffee.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 001; turn-machine-011 (очередь, Complete); artifacts-001 (Латы-фикстуры)
- Unlocks: Story 008; эскалация-пункт (лечение мёртвого) — gm-rules-auditor
