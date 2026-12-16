# Story 008: Владение и жизненный цикл: без передачи, NEW_RUN, уникальность

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: предмет нельзя передать другому персонажу, а после полной гибели партии он отсутствует в новом забеге; дубликаты E15: встречавшийся в забеге артефакт не выдаётся повторно ни одним источником; после полной гибели пул встреченных артефактов очищается вместе с забегом; смерть владельца не передаёт его артефакты живым героям)
**Requirement**: `TR-artifacts-001`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008 + ADR-0010
**ADR Decision Summary**: items-записи `unique_per_run` (реестр, Complete); `seenArtifacts` в RunState (схема Complete, наполнение rewards-001); NEW_RUN — blank (replay-004 Complete); передача отсутствует в замкнутом union Action (19 типов, ADR-0002) и не вводится.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Сквозной lifecycle-тест артефактной стороны эпика (выдача→владение→смерть→гибель→new run).

**Control Manifest Rules (this layer)**:
- Required: артефакт уникален в забеге; принадлежность персонажу; после гибели исчезают; эффекты только от имени владельца.
- Forbidden: Action передачи; наследование предметов/seenArtifacts между забегами.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §5/§10, scoped to this story:*

- [ ] AC-1: Все шесть артефактов — в `items` реестра с `unique_per_run: true`; ни один канал (ACTION-типы) не перемещает предмет между `inventory` персонажей (union-исчерпывающий аудит + негативные тесты «передать нельзя»).
- [ ] AC-2: Смерть владельца: его артефакты остаются в его inventory (не раздаются живым), но неактивны (эффекты привязаны к активному персонажу — регрессии story 002–007).
- [ ] AC-3: Полная гибель → 'lost' → NEW_RUN: у нового blank-state empty inventories/seenArtifacts/gold; артефакт старого забега может быть выдан заново лишь в новом забеге (пул встреченных очищен), не в старом (guard rewards-001).
- [ ] AC-4: В забеге: после выдачи clock ни один источник (chest/altar/shop/treasury/market — кросс rewards) не эмитит clock повторно; seenArtifacts монотонно растёт в забеге.

---

## Implementation Notes

*Derived from ADR-0008/0010 + replay-004 (Complete):*

- Тесты связки (код не дублирует): action-union grep (нет 'transfer'/'give'), смерть владельца (hp≤0) + чужой ход с clock → clockAvailable=false (владение активного — уже в гейтах).
- AC-3 — сквозной прогон: rich-забег → гибель → NEW_RUN → INIT_RUN → алтарь (все 6 доступны заново).
- При находке утечки (например, seenArtifacts переживает NEW_RUN) — правка в replay-обработчике с регрессией new_run.test.ts.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- rewards-001/002: механика пулов/выдач (кросс).
- run-010: 'lost'-приоритет (Complete-контракт).
- UI-сумка — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: запрет передачи
  - Given: clock у c1
  - When: исчерпывающий просмотр union + попытка «переместить» любым легальным действием
  - Then: каналов нет; inventory deep-stable при всех чужих ходах
  - Edge cases: ENCHANT/USE_CONSUMABLE с чужим item — reject (владение)

- **AC-2**: мёртвый владелец
  - Given: c2 с clock мёртв (hp −5); активен c1 без clock
  - When: позиция сгорания c1
  - Then: clock недоступен c1; items c2 не перешли живым
  - Edge cases: revival-канала нет (регрессия)

- **AC-3**: новый забег
  - Given: забег с seen [clock, cross] → гибель → NEW_RUN → INIT_RUN(new seed)
  - When: altar artifact
  - Then: clock допустим заново (new run); old state полностью обнулён (deep-assert inventories/gold/seen)
  - Edge cases: мутация «seen переживает» → падает

- **AC-4**: уникальность в забеге
  - Given: clock выдан через chest
  - When: altar/shop/treasury/market-исход при seed-переборах
  - Then: clock не выпадает ни в одном источнике; seen растёт монотонно
  - Edge cases: dice/consumable — дубли допустимы (контраст, кросс rewards-001)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/artifacts-lifecycle.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001–007 (гейты владения); rewards-001; replay-004 (Complete)
- Unlocks: — (эпик закрыт)
