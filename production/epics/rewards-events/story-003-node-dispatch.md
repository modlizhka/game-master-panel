# Story 003: NODE_ACTION: диспетчер ивентов, seeded-выбор из §9.4, окно без RNG

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: событие выбирается из канонического набора §9.4; для одинаковых сида и действий события совпадают; открытие окна без действия не продвигает RNG; Оракул раскрывает именно ранее сгенерированный следующий этаж)
**Requirement**: `TR-rewards-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0006
**ADR Decision Summary**: `NODE_ACTION {payload:{event, params}}` — единственный канал ивентов (union уже включает тип, фаза 'node', LEGAL_PHASES-гейт — Foundation-каркас); содержательная диспетчеризация по шести ивентам §9.4 — этот модуль; вид ивента узла пред-генерирован (run-002 pass), диспетчер не «вытягивает» заново.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. NodeEventKind (action.ts:43) сейчас = 'shop'|'vagrant'|'market'|'rest'|'oracle'|'altar'; ADR-0009 §6/Migration п.3 требует расширить union значениями `treasury` (Сокровищница) и `camp` (Лагерь беженцев; отдых в Костре и Лагере остаётся общим `rest`, `camp` различает сгенерированный вид узла) — payload-union версионируется вместе со схемой, round-trip/golden-обязательны.

**Control Manifest Rules (this layer)**:
- Required: детерминированные переходы seeded RNG; событие узла — из пред-генерации; окно без действия не двигает RNG.
- Forbidden: реролл события при входе; отдельное действие «открыть окно» со случайностью; прямые мутации из UI.
- Guardrail: ≤ 5 мс на переход.

---

## Acceptance Criteria

*From GDD + RULES.md §9.4, scoped to this story:*

- [ ] AC-1: Вид ивента каждого узла 'event' пред-выбран seeded из шести канонических §9.4 (Магазин/Сокровищница/Оракул/Бродяга/Чёрный рынок/Лагерь; генерируемый вид — GeneratedEventKind = shop|treasury|oracle|vagrant|market|camp, маппинг §6 ADR-0009) при генерации (run-002); один сид → один ряд событий; повторный вход/выход из узла не меняет его.
- [ ] AC-2: `resolveNode(state, payload)` маршрутизирует payload.event к обработчикам (004–009); расхождение пред-выбранного узла с payload.event (ивент-узел требует своего события; battle-узел не принимает NODE_ACTION) → reject с русской причиной без мутаций.
- [ ] AC-3: Действия просмотра (открытие/закрытие окна, чтение описаний) не моделируются отдельными Action и не двигают RNG — состояние узла меняется только осмысленным payload (покупка/ставка/выбор/подтверждение).
- [ ] AC-4: Завершённый ивент (или отказ от выбора, где канон позволяет) продвигает маршрут к следующему каноническому узлу (run-002 guard); Оракул вызывает oracleReveal (run-003) без новой генерации.
- [ ] AC-5: Фаза гейта: NODE_ACTION легален только в 'node' (регрессия Foundation-гейта); altars — фаза 'altar' (story 004).

---

## Implementation Notes

*Derived from ADR-0002/0006 + reducer-каркас (1915+):*

- Наполнить `applyNodeAction` в core/reducer (или делегировать `src/engine/src/rewards/resolve-node.ts`): switch payload.event; unknown event/несовпадение с узлом → reject.
- Пред-выбор вида — в pass run-002 (world-поток: event kind → содержимое ивента заранее: товары магазина/сгенерированные награды сделок; ADR-0009 §2 — стадия A: event kind A3, стадия B: shop/treasury offer B3/B4).
- Params: строго типизированные per-event формы (shop:{item}, vagrant:{stakeKind, stakeItem?, die?}, market:{itemA,itemB,confirm}, rest:{comboTarget}, oracle:{}); параметры сериализуемы (ADR-0010).
- Просмотр окна UI — dispatch не требует (store-локальное), AC-3 подтверждается тестом: любое количество «входов» между Action не меняет rng.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Stories 004–009: сама семантика ивентов.
- run-002/003: генерация/раскрытие карты.
- NEW_RUN/'lost'-гейты (010/replay-004).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: ряд событий
  - Given: seed 9; все ивент-узлы (5 этажей × 2)
  - When: чтение пред-выбранных kinds
  - Then: каждый ∈ §9.4; два прогона равны; вход/выход не меняет
  - Edge cases: мутация «выбор при входе» → сид-воспроизводимость падает

- **AC-2**: маршрутизация/reject
  - Given: узел event='shop'; payload {event:'vagrant'}
  - When: NODE_ACTION
  - Then: rejected «узловое событие не совпадает…»; state referentially equal; корректный payload → обработчик 006
  - Edge cases: battle-узел в фазе 'node'? — фаза иная; NODE_ACTION вне 'node' → reject (гейт)

- **AC-3**: просмотры без RNG
  - Given: состояние узла; серия чтений (store selectors) без dispatch
  - When: сравнение rng
  - Then: bit-identical; повторный валидный payload после «просмотра» даёт тот же результат, что без него
  - Edge cases: отдельного Action «открыть» нет

- **AC-4**: продвижение
  - Given: завершённый ивент
  - When: resolvable-переход
  - Then: следующий канонический узел (run-002 guard); oracle-payload → revealed-этаж без rng-сдвига
  - Edge cases: незавершённый (покупка не сделана, ивент «пропускаем?» — канон: ивент требует выбора/сделки; отказ только где разрешён §9: рынок/ставка не «отказные» — фиксировать reject «требуется действие ивента»)

- **AC-5**: фазы
  - Given: 'altar' vs 'node'
  - When: NODE_ACTION altar в 'node' и наоборот
  - Then: rejects; happy-пути проходят
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/node-dispatch.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 001; run-002/003
- Unlocks: Stories 004–009; rewards-010
