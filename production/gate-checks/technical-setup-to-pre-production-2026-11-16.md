# Gate Check: Technical Setup → Pre-Production

**Date**: 2026-11-16
**Checked by**: gate-check skill (review mode: lean)
**Target phase**: Pre-Production

## Required Artifacts: 7/13 present

- [x] Engine chosen — AGENTS.md Technology Stack: web/TypeScript (не [CHOOSE])
- [x] Technical preferences — docs/framework/technical-preferences.md заполнен
- [~] Art bible — design/art/art-bible.md (9 секций, содержание эквивалентно;
      имя не art-bible.md — AD READY, рекомендует переименовать)
- [x] ≥3 Foundation ADR — 9 ADR (0001–0008, 0010), Foundation покрыт
- [x] Engine reference — docs/engine-reference/web/ (VERSION/modules/deprecated/best-practices)
- [ ] Test framework — tests/unit/ и tests/integration/ отсутствуют; example test нет;
      Vitest/workspaces не сконфигурированы (игровой код не создан)
- [~] CI test workflow — .github/workflows/test.yml есть, но Node 20 (требуется ≥22.12)
      и запускает только OCGS-тесты, не игровые
- [x] Master architecture — docs/architecture/architecture.md (v1.0, TD sign-off)
- [ ] Architecture traceability — docs/architecture/architecture-traceability.md отсутствует
- [ ] /architecture-review report — отсутствует (должен быть в НОВОЙ сессии)
- [ ] design/accessibility-requirements.md — отсутствует
- [ ] design/ux/interaction-patterns.md — отсутствует
- [x] Control manifest — docs/architecture/control-manifest.md (76 правил)

## Quality Checks: 6/9 passing

- [x] Architecture покрывает core (state/reducer/RNG/damage/replay/registry)
- [x] Naming conventions + performance budgets заданы (technical-preferences)
- [ ] Accessibility tier — не определён (документ отсутствует)
- [x] ≥1 screen UX spec — design/ux/master-panel.md (боевой экран, полный)
- [~] Все ADR имеют Engine Compatibility — секция есть у всех, но ADR-0001…0005
      без точных пинов версий стека (0006–0010 с пинами)
- [x] Все ADR имеют GDD Requirements Addressed
- [x] Нет deprecated API в ADR (engine-reference/web/deprecated-apis сверен)
- [x] HIGH RISK домены адресованы (TS7/Vite8/Vitest5 в architecture + engine-reference)
- [ ] Traceability matrix zero Foundation gaps — матрица отсутствует (TR-baseline есть,
      120/120 покрыто в architecture.md, но отдельный traceability-индекс не создан)

## ADR Circular Dependency Check: PASS
Граф ацикличен: 0001→0002→0003→0004/0005; 0002→0006→0007/0010; 0003→0008.

## Engine Validation: PASS with note
ADR согласованы на TS 7.0.2 / Vite 8.3.8 / React 19.3.1; ранние ADR-0001…0005 без
точного пина (не противоречат, но рекомендуется проставить). Deprecated API не использованы.

## Director Panel Assessment

- Creative Director: **CONCERNS** — видение сохранено; game-concept.md Draft (sign-off
  после /design-review не зафиксирован); оформить accessibility/interaction patterns.
- Technical Director: **NOT READY** — реестр ADR-0008 блокирует Foundation (эскалация
  автору); тест-инфраструктура не сконфигурирована; CI Node 20; нет traceability +
  architecture-review; architecture.md устарел (только ADR-0001…0005); пины ADR-0001…0005.
- Producer: **NOT READY** — тесты, traceability, architecture-review, accessibility,
  interaction-patterns, art-bible путь; эскалацию ADR-0008 закрыть.
- Art Director: **READY** — art-bible.md (9 секций) закрывает art-bible по содержанию;
  переименовать в art-bible.md; asset specs — задача Pre-Production, не блокер.

## Blockers

1. **Тест-инфраструктура не сконфигурирована** — `/test-setup`: Vitest 5 + workspaces
   src/engine/src/app, tests/unit/ + tests/integration/, example test; CI Node ≥22.12
   (test.yml сейчас Node 20, только OCGS-тесты).
2. **Architecture traceability отсутствует** — создать architecture-traceability.md
   (TR-baseline 120 → ADR/architecture, zero Foundation gaps).
3. **/architecture-review не проведён** — запустить в НОВОЙ сессии (независимый ревьюер);
   отчёт в docs/architecture/.
4. **design/accessibility-requirements.md отсутствует** — создать с accessibility tier.
5. **design/ux/interaction-patterns.md отсутствует** — инициализировать pattern library.
6. **Реестр ADR-0008: эскалация автору** — секции upgrades (шкалы §7) и таблицы §1/§8.2
   отсутствуют в entities.yaml; решение автора через gm-rules-auditor до реализации
   registry-генератора в части этих таблиц.

## Recommendations (не блокеры)

- Переименовать design/art/art-bible.md → design/art/art-bible.md (алиас-ссылка),
  чтобы /asset-spec и AD-ART-BIBLE резолвились.
- Проставить точные пины версий стека в Engine Compatibility ADR-0001…0005.
- Обновить architecture.md: ADRs Referenced 0001–0010, снять выполненные условия sign-off.
- Зафиксировать sign-off game-concept.md после /design-review (Draft → Approved).
- ADR-0009 (генерация) и ADR-0011 (UI) — до соответствующих историй.

## Chain-of-Verification
5 questions checked — verdict unchanged (FAIL). Hard blockers отделены от рекомендаций;
минимальный путь к PASS: test-setup + traceability + architecture-review (новая сессия) +
accessibility/interaction-patterns + решение автора по реестру ADR-0008.

## Verdict: FAIL

Два директора NOT READY (TD, PR); обязательные артефакты Technical Setup отсутствуют
(тест-инфраструктура, traceability, architecture-review, accessibility, interaction-patterns).
Блокеры разрешимы до Pre-Production; это не глубокая дизайн-проблема — канон полон,
архитектура и ADR состоятельны. Повторить gate после устранения блокеров.