# Story 004: Алтарь §9.2: 50 золота, одна категория, один выбор узла

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: каждый вариант Алтаря выдаёт каноническое золото §9.2 и предмет только выбранной категории, не позволяя получить второе усиление на том же узле; награда фиксируется до раскрытия)
**Requirement**: `TR-rewards-001`, `TR-rewards-004` (Алтарь без dedicated TR — покрыт пред-генерацией/seeded-выбором; зафиксировано в QA-примечании эпика)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006 + ADR-0002
**ADR Decision Summary**: первый узел 1 этажа — Алтарь (INIT_RUN → фаза 'altar', replay-002); партия получает 50 золота и выбирает одну из трёх категорий усиления (случайный артефакт/расходник/кость), все три варианта предвычислены на стадии B (options[0]=артефакт, [1]=расходник, [2]=кость; ADR-0009 §2/B1), выбор игрока — чтение предвычисленного, розыгрыша не делает; величины золота — только реестр (`generation.tables.altar_gold`).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Каркас reducer (~247): «выбор усиления Алтаря — NODE_ACTION/Feature rewards, не INIT_RUN».

**Control Manifest Rules (this layer)**:
- Required: один выбор на узел; предмет — из пред-сгенерированного пула категории; артефакт — без повторов (E12/E15).
- Forbidden: второе усиление; выбор «категория+предмет» двумя действиями с рероллом; хардкод 50.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §9.2, scoped to this story:*

- [ ] AC-1: `NODE_ACTION {event:'altar', params:{category:'artifact'|'consumable'|'die'}}` в фазе 'altar': +50 золота (реестр) и предмет выбранной категории из предвычисленных `options` (индекс опции = категория, ADR-0009 §1/§2 B1; пустая опция = null — некликабельна; артефакт — не встречавшийся, §3 allowed); предмет закрепляется владельцу (параметр выбора/правило партии — как battle-reward owner).
- [ ] AC-2: Второй altar-payload на том же узле → reject («усиление уже выбрано §9.2»), состояние не меняется; узел после выбора продвигается (run-002 guard).
- [ ] AC-3: Предмет фиксирован до раскрытия: входит в `RunState.map` с INIT_RUN; seed+действия → тот же предмет, рантайм-розыгрышей нет (ADR-0009 §3); повторный прогон журнала (replay) даёт его же.
- [ ] AC-4: Недопустимая категория / `options[0]=null` при пустом allowed артефактов (все 6 встречены) — вариант некликабелен (политика, ADR-0009 §1/§3), выбор → reject с русской причиной; золото начисляется только при валидном выборе, не начисляется дважды; другие шкалы/поля не затронуты.

---

## Implementation Notes

*Derived from ADR-0006 + §9.2 + pools-001:*

- `altar(state, category, owner)`: начисление `generation.tables.altar_gold` (однократно — маркер узла), выдача `options[optionIndex]` (null → reject); розыгрыша нет — ADR-0009 §2/B1 закрыл вопрос pre-generation vs on-demand в пользу предвычисления на стадии B; установка `phase→'roll'`/следующий узел через общий переход run.
- Порядок consumption world-потока на узле Алтаря зафиксирован ADR-0009 §2/B1: опции предвычислены на стадии B, рантайм-розыгрышей нет; наблюдаемый контракт: seed+действия → предмет.
- Фаза 'altar' уже определена в Phase union; POLICY_LEGAL_PHASES.NODE_ACTION = ['node'] (policy.ts:147) и LEGAL_PHASES reducer синхронны — расширить значением 'altar' с регрессией гейта (NodeEventKind уже содержит 'altar'; правка допустима в этой story).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- run-011: сам INIT/первый узел (Complete).
- Story 001: пулы; story 002: боевые награды.
- UI-окно Алтаря — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: три категории
  - Given: fresh-забег фаза 'altar'
  - When: altar category='die' (seed 3)
  - Then: gold=50; предмет — die из 6 §12 (normal-исключающие категории items.die); владелец назначен; журнал
  - Edge cases: 'artifact' при seen=[все кроме 1] → именно оставшийся; пред-генерированный ряд одинаков по сидy

- **AC-2**: один выбор
  - Given: выбор сделан
  - When: второй altar-payload
  - Then: rejected; gold не 100; предмет не второй; state referentially equal
  - Edge cases: затем переход узла корректен

- **AC-3**: фиксация/replay
  - Given: журнал [INIT_RUN, NODE_ACTION altar]
  - When: replay
  - Then: тот же предмет/золото
  - Edge cases: закрытие окна (store-чтение) не меняет результат

- **AC-4**: отклонения
  - Given: category='weapon' / все артефакты встречены + 'artifact'
  - When: reduce
  - Then: reject с причиной; ноль начислений; остальное неизменно
  - Edge cases: пустой пул артефактов → gold тоже не начисляется (сделка не состоялась) — зафиксировать семантику в тесте (золото — часть одной атомарной выдачи §9.2)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/altar-node.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 003; run-011 (фаза 'altar')
- Unlocks: Story 010
