# Story 005: Удочка E23: предикат предложения движком (suggestions)

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: Предложение игры (E23): при незачётных гранях после броска и подходящем кубике врага Удочка предлагается (кнопка кликабельна), игрок может завершить ход без замены; пример канона: 1,1,1,3,4 → после переброса 2 и 3; у врага 1,2,3 → можно заменить незачётный кубик зачётным)
**Requirement**: `TR-artifacts-006`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 (ревизия)
**ADR Decision Summary**: «предикат вычисляется движком, отдаётся UI как состояние» (TR-artifacts-006; rollPolicy/legalActions/suggestions — единый источник); «предложение Удочки E23 — Feature, DEFERRED» помечено в policy.ts (каркас suggestions уже эмитит Часы E8 — конвенция).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. «Кнопка кликабельна» в UI — Presentation; здесь — `rodSuggestion` часть `suggestions(state)`.

**Control Manifest Rules (this layer)**:
- Required: предложение = незачётные грани + подходящий кубик врага + владение/заряд/окно; отказ леголен (можно завершить ход).
- Forbidden: UI-самостоятельная классификация незачётных; обязательность применения.
- Guardrail: O(стола+истории).

---

## Acceptance Criteria

*From GDD + RULES.md §10 [УТОЧНЕНО E23], scoped to this story:*

- [ ] AC-1: `suggestions(state)` включает удочка-предложение (id 'fishing_rod', русская причина) ровно когда: фаза 'accepted' (после принятия/переброса, до оценки), у активного есть 'fishing_rod', `!fishingRodUsed`, есть незачётные грани своих кубиков, и в истории врага есть грань, делающая хотя бы один незачётный кубик зачётным (или иначе «подходящий для продолжения хода» — формулировка GDD: «грань кубика д6 врага, подходящая для продолжения хода»; движок: существует (target, source) с пост-условием isScoringFace(history[source]) или улучшение разбивки).
- [ ] AC-2: Отказ: завершение хода (REROLL/RECORD/сгорание по правилам) доступно одновременно с предложением; предложение не блокирует другие действия.
- [ ] AC-3: Канон-пример: после переброса 2 и 3 из 1,1,1,3,4 (стол: три зачётные 1 + две незачётные), история врага [1,2,3] — предложение есть (замена незачётной на 1 → усиление сета/новой зачётной).
- [ ] AC-4: Пустые случаи: нет незачётных / нет истории / заряд израсходован / нет владения — предложения нет; предикат не меняет state/rng.
- [ ] AC-5: Предложение детерминировано состоянием (одинаковый state → одинаковый suggestion), сериализуемо как данные подсказки.

---

## Implementation Notes

*Derived from ADR-0002 + §10 + policy.suggestions (паттерн clock-гейта, policy.ts 312–370):*

- `src/engine/src/artifacts/rod-suggestion.ts` (или секция policy): `rodSuggestion(state): { present, reason } | null`; потребляет isScoringFace (state.ts, Complete) и историю; критерий «подходящий кубик врага» — грань из истории, зачётная (1/5) или улучшающая: строгий канон-минимум — хотя бы одна зачётная грань в истории для незачётного target; «усиление разбивки» — сверхминимум не вводить без канона (E23 текст: «подходящий для продолжения хода»; пример — зачётная 1). Реализовать: существует source с isScoringFace(history[source]) и незачётный target → present; зафиксировать ссылкой на пример канона.
- Подключить в `suggestions()` рядом с clock-подсказкой; UI-потребление — Presentation (DEFERRED).
- Замена каркасной пометки «DEFERRED Core-эпик turn-machine» в policy.ts — снятие комментария (Feature исполняет).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 004: применение FISHING_ROD.
- UI-рендер кнопки — Presentation.
- Часы-предложение (E8) — Complete turn-machine-008.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: условие
  - Given: accepted; стол 1,1,1,3,4 (незачётные 3,4); история [6]; rod у активного, заряд свободен
  - When: suggestions(state)
  - Then: rod-предложение present с русской причиной
  - Edge cases: история [2,2] (все незачётные) → нет подходящего → absent (по критерию зачётной грани); «6» — незачётная тоже: 6 не зачётная → absent! (проверка критерия: только 1/5 помогают) — зафиксировать тестом

- **AC-2**: отказ леголен
  - Given: AC-1
  - When: legalActions
  - Then: REROLL/RECORD/LOCK (по обязательствам) доступны одновременно; предложение не исключает их
  - Edge cases: обязательство «Перебросить все» — предложение может сосуществовать (оценка фактических граней §3.2 — не перенос обязательства)

- **AC-3**: пример канона
  - Given: 1,1,1,3,4; переброс 3,4 → например 3,2 (всё ещё незачётные); история [1,2,3]
  - When: rodSuggestion
  - Then: present (замена target на историю[0]=1)
  - Edge cases: применить → сет 5×1 → роял? (1,1,1,1 + ...) — оценивает scoring; предложение не обещает величину

- **AC-4**: пустые случаи
  - Given: четыре мутации (все зачётные / нет истории / used / нет rod)
  - When: suggestions
  - Then: rod-часть absent во всех; state/rng не изменились
  - Edge cases: —

- **AC-5**: детерминизм
  - Given: двойной вызов
  - When: сравнение
  - Then: equal; JSON round-trip подсказки
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/rod-suggestion.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 004 (поля/семантика), run-004 (история)
- Unlocks: Presentation-кнопка; Story 008
