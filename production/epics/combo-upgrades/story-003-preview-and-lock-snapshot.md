# Story 003: Повышение без переброса: банк, превью, снимок E14 при сгорании

> **Epic**: Feature — Combo Upgrades
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/combo-upgrades.md` (AC: после оценки броска повышение уровня не меняет сумму банка и разбивку, но превью `compute_damage` отражает новый уровень без повторного броска; сгорание после повторного закрепления (Карандаш) наносит обновлённый снимок с поэкземплярными множителями)
**Requirement**: `TR-combo-003`, `TR-combo-006`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0007 (ревизия 2026-11-20)
**ADR Decision Summary**: превью и факт собираются через одну `buildDamageContext(state)` и не мутируют RunState/RNG; повторное закрепление (Карандаш, E14) обновляет закреплённую часть текущим банком целиком, и при сгорании наносится именно этот снимок; множители §7 применяются поэкземплярно так же, как при записи (§4).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Сценарий «повышение при существующем банке» — изолированный юнит-тест состояния движка (GDD Edge Cases: легально прокачка только вне боя), не игровой сценарий.

**Control Manifest Rules (this layer)**:
- Required: превью через одну сборку контекста; снимок закрепа — поэкземплярные множители.
- Forbidden: перезапуск броска/изменение сохранённых базовых очков при росте уровня; второй канал расчёта сгораний.
- Guardrail: reduce ≤ 5 мс; preview не мутирует state/RNG.

---

## Acceptance Criteria

*From GDD `design/gdd/combo-upgrades.md`, scoped to this story:*

- [ ] AC-1: После оценки броска с банком изменение уровня шкалы не меняет сумму банка и состав/базовые очки разбивки; бросок не перезапускается.
- [ ] AC-2: Превью `compute_damage` на том же состоянии отражает новый уровень (дельта = свой экземпляр × новая шкала) без повторного броска; превью не трогает RunState/RNG/журнал.
- [ ] AC-3: Закрепление фиксирует снимок; повторное закрепление (Карандаш, E14) заменяет снимок текущим банком целиком (100 закреплено + 100 накидано → 200); сгорание наносит обновлённый снимок с поэкземплярными множителями §7 текущего состояния.
- [ ] AC-4: Отсутствие закреплённой части → сгорание даёт нулевой урон по общему правилу (регрессия неизменности).

---

## Implementation Notes

*Derived from ADR-0002/0007 + GDD Formulas:*

- Использовать существующие `previewDamage`/`buildDamageContext` (damage Complete): контекст читает `state.upgrades` — проверка, что превью пересобирается на каждом запросе, а не кэширует шкалу.
- Снимок закрепа: LOCK/snapshot реализован turn-machine-006 (`locksUsed`, снимок банка); здесь — тест, что при сгорании (turn-machine-008 `applyBurnout`) урон закрепа проходит `computeDamage` с текущим `ctx.upgrades` поэкземплярно, а не «сумма × общий множитель».
- Юнит-фикстура: состояние «после EVALUATE_ROLL, банк=105 (сет из единиц 100 + одиночная 5)»; правка `upgrades.set` → assert банк/разбивка идентичны, превью выросло по сет-экземпляру.
- Сценарий Карандаша: LOCK(bank=100) → bank=200 → LOCK повторно → burnout → урон = 200-снимок с текущими шкалами.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001/002: хранение и само применение множителей.
- Story 004: предел/E21.
- turn-machine-006/008: механика LOCK-лимитов и сгорания (Complete) — здесь только сверка множителей снимка.
- Выдача повышения на Костре — rewards-005.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: банк неизменен
  - Given: EVALUATE_ROLL выполнен, банк 105, разбивка зафиксирована
  - When: прямое изменение `upgrades.set` = 3 (unit-фикстура, вне боя легально по GDD edge)
  - Then: `state.bank` и entries разбивки идентичны (базовые очки сохранены); RNG/журнал не тронуты
  - Edge cases: мутация «повышение пересобирает банк» → падает

- **AC-2**: превью по новому уровню
  - Given: состояние AC-1 до/после повышения
  - When: previewDamage (одна сборка контекста)
  - Then: дельта превью = 100 × (4−1) для сетевого экземпляра; повторный вызов без мутаций; RunState referentially stable
  - Edge cases: превью в Пустыне скрыто — не противоречит (скрытие — Presentation-слой поверх того же контекста)

- **AC-3**: снимок E14 с множителями
  - Given: бой с Карандашом; LOCK при банке 100; доброс до 200; повторный LOCK; сгорание
  - When: applyBurnout → computeDamage снимка
  - Then: урон = обновлённый снимок 200, поэкземплярно × текущие шкалы §7 (не старым снимком 100 и не общим множителем)
  - Edge cases: мутация «сгорание по первому снимку» → падает

- **AC-4**: пустой закрем
  - Given: закреплённой части нет
  - When: сгорание
  - Then: урон 0, нулевое событие (регрессия emptyBurnEvent), шкалы не влияют

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/upgrade-preview-snapshot.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Story 001, 002; turn-machine-006/008 (LOCK-лимиты/сгорание, Complete); damage-001 (preview, Complete)
- Unlocks: Story 005; rewards-005 (rest-эквивалентность состояний)
