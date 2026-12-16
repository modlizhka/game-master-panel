# Sprint 1 — Foundation — 2026-11-23 to 2026-12-07

## Sprint Goal
Реализовать инфраструктурное ядро `@gm/engine` (изоляция, seeded RNG, структурный журнал, схема RunState, замкнутый Action/reducer, policy-каркас, gate ввода, равенство режимов), data-driven реестр и engine-часть replay — фундамент для Core/Feature/Presentation по канону design/RULES.md.

## Capacity
- Режим: автономное ведение субагентами (разрешение автора 2026-11-23), последовательные волны по зависимостям.
- Оценка: ~52 ч (engine-core 22ч + registry 11ч + replay engine-часть ~19ч); буфер 20% на мутационные проверки/ревизию.
- Верификация каждой волны: npm run typecheck → npm run test:game; интеграционные тесты engine — tests/integration/engine/** (vitest include обновлён).

## Tasks

### Must Have (Critical Path)
| ID | Task | Agent/Owner | Est. Days | Dependencies | Acceptance Criteria |
|----|------|-------------|-----------|-------------|-------------------|
| EC-001 | Изоляция @gm/engine + статический сканер | gm-engine-specialist | 0.25 | None | AC-1/2/3 story-001 (Complete) |
| EC-002 | PRNG-контракт mulberry32/derive/SPLIT/нормализация | gm-engine-specialist | 0.4 | EC-001 | AC-1..4 story-002 |
| EC-003 | nextInt rejection sampling + nextFloat | gm-engine-specialist | 0.25 | EC-002 | AC-1..4 story-003 |
| EC-004 | Структурно-разделяемый журнал + хеш-цепочка | gm-engine-specialist | 0.4 | EC-001 | AC-1..4 story-004 |
| EC-005 | Схема RunState/DieInstance + createInitialState(version) | gm-engine-specialist | 0.4 | EC-002, EC-004 | AC-1..5 story-005 |
| EC-006 | Замкнутый union Action (19) + reduce/Transition | gm-engine-specialist | 0.4 | EC-005 | AC-1..5 story-006 |
| EC-007 | Каркас policy rollPolicy/legalActions/suggestions | gm-engine-specialist | 0.25 | EC-006 | AC-1..4 story-007 |
| EC-008 | Атомарный gate ввода + RNG-инварианты | gm-engine-specialist | 0.4 | EC-003, EC-006, EC-007 | AC-1..4 story-008 |
| EC-009 | equalModuloMode + равенство режимов | gm-engine-specialist | 0.4 | EC-008 | AC-1..4 story-009 |
| REG-001 | Генератор gen-registry.mjs детерминированный вывод | gm-engine-specialist | 0.4 | None (параллельно EC) | AC story-001 registry |
| REG-002 | Типизированный Registry + коммит + CI-сверка дрейфа | gm-engine-specialist | 0.4 | REG-001 | AC story-002 registry |
| REG-003 | Явная цепочка генерации перед typecheck/test + Vite8 | gm-engine-specialist | 0.25 | REG-002 | AC story-003 registry |
| REG-004 | Запрет хардкода — статический сканер engine/app | gm-engine-specialist | 0.4 | REG-002 | AC story-004 registry |
| REP-001 | serializeRun — RunRecord + валидация записи | gm-engine-specialist | 0.4 | EC-005, EC-006 | AC story-001 replay |
| REP-002 | INIT_RUN handler + generateRun внутри reduce | gm-engine-specialist | 0.5 | EC-002/003/005/006, REG | AC story-002 replay |
| REP-003 | replay(record) инкрементальное сравнение + версия | gm-engine-specialist | 0.4 | EC-004/005/006/009, REP-001/002 | AC story-003 replay |
| REP-004 | NEW_RUN — полный сброс + replay от начального | gm-engine-specialist | 0.3 | EC-005/006, REP-002/003 | AC story-004 replay |
| REP-005 | Экспорт/импорт + golden-run воспроизводимость + бюджеты | gm-engine-specialist | 0.5 | EC-002/003/004/009, REP-001..004, REG | AC story-005 replay |

### Should Have
| ID | Task | Agent/Owner | Est. Days | Dependencies | Acceptance Criteria |
|----|------|-------------|-----------|-------------|-------------------|
| QA-PLAN | QA-план спринта (test requirements per story) | qa-lead | 0.3 | stories созданы | production/qa/qa-plan-sprint-1.md |
| HYGIENE | Residual doc-drift fixes + канонические эскалации | gm-rules-auditor | 0.3 | None | производные синхронизированы; эскалации автору |

### Nice to Have
| ID | Task | Agent/Owner | Est. Days | Dependencies | Acceptance Criteria |
|----|------|-------------|-----------|-------------|-------------------|
| LINT | Линтер + конфиг (residual hygiene) | devops-engineer | 0.3 | workspace | npm run lint проходит |
| CI-NODE | CI test.yml Node20→≥22.12 | devops-engineer | 0.1 | None | CI на Node≥22.12 |

## Carryover from Previous Sprint
| Task | Reason | New Estimate |
|------|--------|-------------|
| — | Первый спринт, carryover нет | — |

## Risks
| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| Расхождение реализации с каноном | Средняя | Высокий | gm-rules-auditor; канон не редактируется; тесты по канону/ADR |
| Мутационные проверки flaky | Низкая | Средний | Детерминированные критерии (счётчик копий/rejection-фикстуры, не wall-clock) |
| Интеграционные тесты не в vitest include | Закрыто | — | include tests/integration/engine/** добавлен |
| Node<22.13 для stripTypeScriptTypes | Низкая | Средний | fail-closed guard; CI Node≥22.12 |

## Dependencies on External Factors
- ADR-0009 (генерация) — до Feature/run/rewards историй (не Foundation).
- ADR-0011 (UI) — до Presentation историй (не Foundation).
- replay adapter stories REP-006/007 (persistence/devhook) — Blocked до app store (Presentation); в этот спринт НЕ входят.

## Definition of Done for this Sprint
- [ ] All Must Have tasks completed (EC-001..009, REG-001..004, REP-001..005)
- [ ] All tasks pass acceptance criteria
- [ ] QA plan exists (`production/qa/qa-plan-sprint-1.md`)
- [ ] All Logic/Integration stories have passing unit/integration tests
- [ ] Smoke check passed (`/smoke-check sprint`)
- [ ] QA sign-off report: APPROVED or APPROVED WITH CONDITIONS (`/team-qa sprint`)
- [ ] No S1 or S2 bugs in delivered features
- [ ] Design documents updated for any deviations
- [ ] Code reviewed and merged

> **Scope check:** спринт в рамках исходных Foundation-эпиков; scope creep не ожидается.
> **Review mode:** lean → PR-SPRINT skipped — Lean mode.
> **QA Plan:** [`production/qa/qa-plan-sprint-1.md`](../qa/qa-plan-sprint-1.md) (qa-lead, 2026-11-23); QA Test Cases уже встроены в stories — план ссылается на них, не дублирует.
