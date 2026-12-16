# Story 004: Обсидиановый E4: мгновенный, стрит/одиночная, раскол 1/6 → грань×6

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3.5 ч (L)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: тест Обсидианового (E4) воспроизводит мгновенный эффект: величина — очки своей комбинации с ситуативными множителями, при двух кубиках стаки; отдельный экземпляр проходит иммунитет/уязвимость/фильтр Призрачного; стрит срабатывает с величиной стрита; одиночная зачётная грань не срабатывает — по §1 это не комбинация; раскол 1/6 проверяется на каждое срабатывание через seeded RNG, при расколе урон = выпавшая грань × 6 (`obsidian_split_multiplier`) отдельным экземпляром, кубик выводится; разрушение после нанесения урона и обновления банка)
**Requirements**: `TR-custom-dice-003`, `TR-custom-dice-007`, `TR-custom-dice-008`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007 (ревизия: splitDraw) + ADR-0006
**ADR Decision Summary**: `splitDraw` — сырая грань д6 раскола (1..6) из reducer (мировой поток), undefined в превью (ADR-0007): раскол = событие split при выпадении 1 (шанс 1/6 — реестр tables.dice_types.obsidian_split_chance_denominator=6); урон раскола = `выпавшая грань × obsidian_split_multiplier(6)`, отдельный экземпляр, кубик выводится; мгновенные эффекты не умножаются банком — этот урон own-событие.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Примеры: раскол при грани 1 → урон 6; при грани 6 → 36 (грань — выпавшая грань ОБСИДИАНОВОГО кубика).

**Control Manifest Rules (this layer)**:
- Required: раскол на каждое срабатывание; превью не двигает RNG (splitDraw undefined); отдельный экземпляр §4.
- Forbidden: «6д6» (старое), округления; срабатывание на одиночной зачётной грани.
- Guardrail: мировой поток — ровно один nextInt(6) на срабатывание.

---

## Acceptance Criteria

*From GDD + RULES.md §12 (E4), scoped to this story:*

- [ ] AC-1: Срабатывание (участие в комбинации): мгновенный урон = очки комбинации ×2 (ситуативно; со стаками glass/obsidian), отдельный physical-экземпляр через immunity/vulnerability/ghost (Призрачный порог проверяется к событию срабатывания И к событию раскола раздельно).
- [ ] AC-2: Стрит: срабатывает величиной стрита (125→×2=250; б.стрит 250→500); одиночная зачётная грань (1/5) — не срабатывает (не комбинация §1).
- [ ] AC-3: Раскол: на каждое срабатывание — splitDraw (world, 1..6); при «раскол» (выпадении, соответствующем шансу 1/6 по канону §12 «шанс расколоться 1/6» — трактовка: выпала 1): урон = face(кубика) × 6 отдельным экземпляром (тоже через §4), кубик выводится из набора; иначе — стандартное разрушение после урона/банка? — НЕТ: §12: «шанс расколоться 1/6; при расколе... кубик выводится»; без раскола — Обсидиановый НЕ ломается (в отличие от Стеклянного «гарантированно... ломается»): проверить §12: Стеклянный ломается всегда; Обсидиановый — только при расколе; без раскола остаётся. (Формулировка GDD AC: «разрушение происходит после нанесения урона комбинации и обновления банка» — про участие; для obsidian — при расколе. Зафиксировать различие тестами обоих.)
- [ ] AC-4: Превью `previewDamage`: splitDraw undefined — превью не двигает мировой RNG (ADR-0007 контракт, регрессия).
- [ ] AC-5: Детерминизм: тот сид → те же расколы/выведения/журнал; replay совпадает.

---

## Implementation Notes

*Derived from ADR-0007 + compute-damage (splitDraw поле есть в ctx):*

- `src/engine/src/dice/obsidian.ts`: `obsidianSplit(world, face): {split, splitDamage, world}` — nextInt(6)==выигрышный исход → damage=face×6; вызывается в sub-order §3.2 после урона участия; вывод экземпляра при расколе (id исчезает со стола; слот → refill 009).
- Поведение «без раскола остаётся на столе» vs Стеклянного — различие в разрушении (glass — всегда после участия; obsidian — только раскол) — сверка с текстом §12 и manifest-порядком (turn-004 эмулировал оба? — инвентаризировать applyEvaluateRoll, довести).
- Ghost-фильтр к событию раскола отдельно (1..6×6=6..36 < 50×этаж → почти всегда 0 — зафиксировать числами!).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 003: Стеклянный.
- Story 006: превращение в обсидиан (магма).
- Story 009: восполнение после выведения.
- damage-007/010 (Complete).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: срабатывание
  - Given: сет 100 (obsidian в составе); враг обычный; затем Призрачный этаж 3
  - When: EVALUATE_ROLL
  - Then: мгновенный 200; против Призрачного 200≥150 проходит; одиночный случай ниже порога — 0 (см. 002-стрит ниже)
  - Edge cases: банк +100 без ×2

- **AC-2**: стрит/одиночная
  - Given: малый стрит (125) с obsidian; фикстура «только одиночная 5 (obsidian)»
  - When: EVALUATE_ROLL
  - Then: 250 (стрит величиной); одиночная — события нет
  - Edge cases: большой стрит 500

- **AC-3**: раскол
  - Given: world → splitDraw=1 (раскол); face кубика 3 → урон 18; splitDraw≠1 (обычные 2..6)
  - When: срабатывание
  - Then: раскол: событие 18 (отдельный physical, ghost-проверка своя: 18<150 → 0 против Призрачного этаж 3 — журнал «фильтр»), кубик выведен, refill-слот (009); без раскола: урон участия есть, кубик НА СТОЛЕ остаётся (в отличие от glass)
  - Edge cases: glass+obsidian в одном сете — ×2×2; раскол при «участия нет» — не проверяется (нет срабатывания)

- **AC-4**: превью
  - Given: превью до EVALUATE_ROLL с obsidian-участием
  - When: previewDamage ×2
  - Then: ctx.splitDraw undefined, world rng не двинулся; факт при оценке — двигает
  - Edge cases: регрессия ADR-0007

- **AC-5**: детерминизм
  - Given: двойной прогон + replay
  - Then: равны (грани раскола/урон/выведение)
  - Edge cases: физический ввод не влияет на splitDraw (world изолирован)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/obsidian-split.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001–003; rng world (Complete); splitDraw-контракт damage (Complete)
- Unlocks: Stories 009, 010
