# Story 005: Костёр/Лагерь §9.3: атомарно шкала+классы+лечение 50%, E21

> **Epic**: Feature — Rewards & Events
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3.5 ч (L)

## Context

**GDD**: `design/gdd/rewards-events.md` (AC: Костёр и Лагерь беженцев при одинаковом состоянии и выборе дают идентичные изменения шкал, классов и HP §9.3; лечение = 50% расчётного здоровья (`calculated_character_hp`), сценарии с Латами и без сверяются с реестром; потолок к HP не применяется; E21: максимизированная ветка некликабельна, при всём на пределе — только восполнение здоровья, посещение не расходуется впустую)
**Requirement**: `TR-rewards-007`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0007 + ADR-0008
**ADR Decision Summary**: все эффекты посещения применяются атомарно (один reduce-переход); лечение — 50% расчётного здоровья (реестр `calculated_character_hp`, без потолка — Q12); повышение шкалы — `applyUpgrade` (combo-001), рост классов — +1 уровень способности §6 (предел 5); «Лагерь не создаёт вторую таблицу наград».

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Канон-пример §9.3: «50 без Лат; 50 + 10 × этаж с Латами» — производная от calculated (100 + 20×этаж), не отдельная формула; 50% — `generation.tables.rest_heal_fraction`.

**Control Manifest Rules (this layer)**:
- Required: Костёр=Лагерь одним кодом; атомарность; лечение без потолка; E21-предикаты combo-004.
- Forbidden: расходование посещения «впустую»; вторая таблица лагеря; лечение от текущего HP.
- Guardrail: ≤ 5 мс.

---

## Acceptance Criteria

*From GDD + RULES.md §9.3/§5, scoped to this story:*

- [ ] AC-1: `rest(state, nodeKind∈{campfire,camp}, choice)` атомарно: выбранная шкала +1 (applyUpgrade; выбор валиден по combo-004 предикатам), каждый персонаж +1 уровень класса (предел 5 — достигнутый не растёт; при ВСЕХ на пределе и всех шкалах — choice='heal_only' легален), каждый персонаж +`round? нет:` heal = 0.5 × calculatedHp (реестр, дробные как есть? calculated целые + бонус Ллат целые → 50/50+10×этаж целые; округления не вводить — величина канонична) к текущему HP.
- [ ] AC-2: Идентичность: одинаковые state и choice для campfire vs camp → deep-equal результат (золото не меняется; лечение, классы, шкала).
- [ ] AC-3: Лечение не имеет потолка: hp 90/calculated 100 → 140; с Латами этаж 3: calculated 160, heal 80; текущее HP выше расчётного — всё равно растёт (лечение, не «до базы»).
- [ ] AC-4: E21: choice несуществующей/максимизированной шкалы → reject без частичных эффектов (ни классов, ни лечения — атомарность); все шкалы и классы на пределе → доступен только heal_only, посещение не теряется; после heal_only узел завершается.
- [ ] AC-5: Отклонение (unknown combo, вне фазы 'node') — state referentially equal; детерминизм без RNG (лечение/уровни — детерминированы; мировой поток не трогается — ADR-0009 §2/B5: Костёр/Лагерь без розыгрышей, выбор игрока).

---

## Implementation Notes

*Derived from ADR-0002/0007/0008 + combo-001/004:*

- `rest` — единая функция для Костра (узел campfire) и Лагеря (NodeEventKind 'camp' §9.4 — ADR-0009 §6; отдых общий 'rest'; payload-действие различает источник узла): различие только источник узла; «повторно использует правила Костра без отдельной ветки баланса».
- Классы: `CharacterState.level` +1, максимум — ключи tables.knight_trigger/mage_multiplier (5); мёртвых персонажей канон не выделяет — лечение всем (§9.3 «всем персонажам партии»): решение «мертвый лечится?» — в каноне смерть необратима до конца забега (§5), hp≤0 остаётся ≤0? — [ПРОБЕЛ не изобретаем]: применять canon-чтение «лечение всем» как прибавку величины к hp каждого (hp может остаться ≤0 — смерть не отменяется? противоречие) → ЭСКАЛАЦИЯ не нужна: OPEN_QUESTIONS/канон молчат — безопасное каноничное поведение: лечение применяется всем персонажам как +heal к hp (Q12 без клампинга; resurrection каноном не введено — hp может остаться ≤0 и персонаж остаётся мёртвым; зафиксировать в тесте и комментарии со ссылкой «пробел эскалирован автору, если требуется» — см. QA Edge). Формально: новый пробел эскалируется автору (RULES.md §10) — story помечает тест ожиданием текущего канона: лечение живым (hp>0), мёртвые не воскрешаются (регрессия «never воскрешать» Core-манифеста для Магии крови/Кофе как аналог).
- Лечение + 0.5×calculated — только реестр; round-off не вводить (величины целые при целых calculated; Латы целые).
- Атомарность: один `{...state, upgrades, party, ...}`.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- combo-001/004: applyUpgrade/предикаты.
- Story 006/008: траты/ставки (не здесь).
- UI-окно Костра — Presentation.
- Восстановление после босса — turn-machine-012 (Complete).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: полный эффект
  - Given: партия [рыцарь lvl2, маг lvl5], шкалы set=1, hp [40, 100], Лат нет (calculated 100), узел campfire, choice 'set'
  - When: rest
  - Then: set=2; классы [3, 5 (предел)]; hp [90, 150]; один переход; rng/world не двигается
  - Edge cases: choice с уже 5-й шкалой → reject (AC-4); choice 'heal_only' легален всегда? — нет: только при E21 (иначе reject «выберите шкалу») — зафиксировать в тесте

- **AC-2**: идентичность источников
  - Given: два одинаковых state; choice одинаков; узлы campfire и event-rest (Лагерь)
  - When: rest
  - Then: deep-equal результатов (включая журнал-тексты: «Костёр» vs «Лагерь» — допустимо различие ONLY текста события, не величин)
  - Edge cases: мутация «лагерь лечит иначе» → падает по величинам

- **AC-3**: без потолка
  - Given: Латы этаж 3 (calculated 160), hp 120
  - When: rest heal_only-компонент
  - Then: hp 200 (120 + 80) — выше расчётного, не клампится
  - Edge cases: hp −10 (мёртвый) — остаётся ≤0/не воскрешается (см. Implementation Notes; тест-ожидание живым); Пончик-паритет Q12

- **AC-4**: E21
  - Given: все шкалы 5, все классы 5
  - When: choice 'set'; затем 'heal_only'
  - Then: первый — reject (причина); второй — принят (лечение), узел завершён, посещения не потеряно
  - Edge cases: mixed (шкалы не все 5) → heal_only reject; частично максимизированные цели — валидные цели остаются

- **AC-5**: чистота reject
  - Given: invalid payload (combo 'pair')
  - When: rest
  - Then: referentially equal; журнал не вырос
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/rest-campfire.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 003; combo-001/004; registry calculated_character_hp (Complete)
- Unlocks: Story 010; EPIC-combo сквозная эквивалентность (AC GDD «Костёр/Лагерь»)
