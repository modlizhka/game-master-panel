# Story 007: Сокровищница E11: артефакт + 50 золота, не награда боя

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: Сокровищница (E11) выдаёт случайный артефакт и 50 золота как отдельный ивент; артефакт выбирается из не встречавшихся в забеге (E12/E15); устаревшая строка §9.1 «сокровищница — 20» удалена — она не тип врага и не входит в награду за бой)
**Requirement**: `TR-rewards-003`, `TR-rewards-001`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0006 + ADR-0009 (Accepted, adr-0009-run-content-generation.md, 2026-12-09)
**ADR Decision Summary**: содержимое ивента пред-генерировано seeded (world-поток, стадия B B4) и зафиксировано до раскрытия; артефакт — из допустимого пула уникальности (`allowed`, §3); 50 золота — `generation.tables.treasury_gold`; пустой `allowed` → `offer=[]` — выдаётся только золото.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Простой детерминированный ивент: без выборов игрока (кроме владельца предмета).

**Control Manifest Rules (this layer)**:
- Required: отдельный ивент §9.4; пул без повторов; пред-генерация.
- Forbidden: выдача встреченного артефакта; упоминание Сокровищницы в награде за бой; величина 20 (устарело).
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §9.4 (E11/E12/E15), scoped to this story:*

- [ ] AC-1: Ивент-узел 'treasury': выдаёт ровно один пред-сгенерированный не встречавшийся артефакт (личный владелец) и +50 золота.
- [ ] AC-2: Сокровищница не появляется как тип врага/строка боевой награды (список §9.1 только сундук+золото) — табличная регрессия типов.
- [ ] AC-3: Детерминизм: seed → один и тот же артефакт; повторный визит того же узла (регрессия однократности) не выдаёт второй раз; replay воспроизводит.
- [ ] AC-4: Все артефакты встречены → `offer=[]`: ивент выдаёт только золото `generation.tables.treasury_gold` и не падает (ADR-0009 §3, таблица исчерпания пула).

---

## Implementation Notes

*Derived from ADR-0006/0009 + pools-001:*

- `treasury(state, owner)`: пред-ген в pass узлов (artefact = равномерный из допустимого пула на момент генерации), выдача — начисление + inventory + seenArtifacts.
- Проверка AC-2: grep-тест констант (типы наград боя = normal/boss из economy.reward_gold; 'treasury' вне enum врагов/наград).
- AC-4 закрыт ADR-0009 §3 (финальный текст, 2026-12-09): исчерпание пула артефактов → `offer=[]`, только золото; эскалация автору снимается.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: боевые награды (подтверждение не-принадлежности).
- Story 001: пул-механика.
- UI-сундук — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: выдача
  - Given: узел treasury; seed 11; артефакты clock/numerator встречены
  - When: resolve
  - Then: один из 4 невстреченных (детерминированно по сидy), +50 gold (generation.tables.treasury_gold), seen обновлён
  - Edge cases: 50, не 20 (устаревшая строка); не путать с boss-50 (разные поля)

- **AC-2**: границы перечня
  - Given: перечни типов врагов и наград боя
  - When: табличная проверка
  - Then: 'treasury' отсутствует в обоих; §9.1 даёт только сундук+10/50
  - Edge cases: —

- **AC-3**: детерминизм/однократность
  - Given: два прогона; повторный NODE_ACTION на выданном узле
  - When: сравнение
  - Then: artifact тот же; второй resolve → reject/no-op; replay воспроизводит
  - Edge cases: —

- **AC-4**: пустой пул (ADR §3)
  - Given: все 6 встречены
  - When: resolve treasury
  - Then: +50 золота, `offer=[]`, артефакт не выдаётся, state не крушится, rng не двигается (ADR-0009 §3)
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/treasury-event.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 003
- Unlocks: Story 010
