# Story 006: Магазин §9.4: цены/лимиты, кошелёк неотрицателен, отклонения

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: Магазин показывает товары и применяет канонические цены и лимит покупок каждого вида; покупка без достаточного золота отклоняется без изменения кошелька, инвентаря и RNG; остальные товары не изменяются и не покупаются автоматически; золото не может уйти в отрицательное состояние)
**Requirement**: `TR-rewards-008`, `TR-rewards-002`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0008 + ADR-0009
**ADR Decision Summary**: товар магазина пред-генерирован (виды/предметы — seeded pass, ADR-0009); `shopBuy` — атомарный переход; цены/лимиты — `generation.tables.shop_prices` (100/20/50) и `generation.tables.shop_limit_each=1`; конкретный артефакт — из допустимого пула (uniqueness).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. «Можно купить всё сразу, но лишь по одной штуке каждого вида» — три независимых покупки по одному разу.

**Control Manifest Rules (this layer)**:
- Required: цены/лимиты каждого вида; недоступность при нехватке/исчерпании лимита без побочных эффектов.
- Forbidden: автопокупка; отрицательный кошелёк; второй экземпляр вида.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §9.4, scoped to this story:*

- [ ] AC-1: `shopBuy(state, kind∈{artifact,consumable,die}, owner?)`: списание цены (generation.tables.shop_prices), выдача пред-сгенерированного товара вида (артефакт — не встречавшийся; дубликат-ограничения нет для dice/consumable), предмет — личному владельцу, золото общее.
- [ ] AC-2: Повторная покупка того же вида в этом магазине → reject («лимит одного за визит §9.4»); остальные виды доступны; купленные не меняются.
- [ ] AC-3: Нехватка золота → reject без изменения gold/inventory/RNG (мировой поток не трогается); частичная покупка невозможна (цена целая).
- [ ] AC-4: Кошелёк никогда не уходит < 0; «купить всё сразу» = три валидныхpayload-покупки (каждая своим действием либо пакетный payload — выбрать единый канал и зафиксировать; лимит на вид соблюдается).
- [ ] AC-5: Товары пред-генерированы: два прогона seed+действий → те же предметы; пул артефактов пуст → артефакта в offer НЕТ (товаров 2; ADR-0009 §2/B3), ручной выбор артефакта → reject.

---

## Implementation Notes

*Derived from ADR-0002/0008/0009 + pools-001:*

- Товарная корзина узла: `{artifact, consumable, die}` сгенерированы заранее (мировой pass), sold-флаги в состоянии узла.
- `shopBuy` — один переход на покупку; лимит = sold-флаг; цена/выдача атомарно.
- Reject-причины русские; referentially equal state.
- Покупка не двигает rng (товар уже есть) — AC-3 контроль «RNG не изменился».

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: пулы/uniqueness-предикат.
- Story 008/009: ставки/обмены (не покупки).
- UI-витрина — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: покупка вида
  - Given: gold 120; узел shop (пред-ген: artifact=clock, consumable=gum, die=ice)
  - When: buy 'artifact' owner=c1
  - Then: gold 20; clock → inventory c1; seenArtifacts+clock; журнал
  - Edge cases: buy 'die' → 70 (50), buy 'consumable' → 50 (20)

- **AC-2**: лимит вида
  - Given: artifact куплен
  - When: второй buy 'artifact'
  - Then: rejected («одна штука каждого вида §9.4»); consumable/die доступность не затронута; state referentially equal
  - Edge cases: новый магазин (следующий визит) — лимиты сброшены (состояние узла новое)

- **AC-3**: нехватка
  - Given: gold 30
  - When: buy 'artifact' (100)
  - Then: reject; gold 30; rng world/player bit-identical; sold-флаги не тронуты
  - Edge cases: ровно цена → проходит; цена+1 копейка? — нет дробного золота

- **AC-4**: неотрицательность
  - Given: gold 20
  - When: buy 'consumable' (20) → gold 0; buy 'die' → reject
  - Then: нигде <0; «всё сразу» при gold 170 → три покупки → 0
  - Edge cases: мутация «allow -80» → падает

- **AC-5**: пред-генерация
  - Given: один сид, два прогона; и сценарий всех артефактов встреченных
  - When: покупки
  - Then: товары идентичны прогонам; пустой artifact-пул → товар/выбор недоступен с причиной
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/shop-buy.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 003; run-002 (пред-генерация узлов)
- Unlocks: Story 010
