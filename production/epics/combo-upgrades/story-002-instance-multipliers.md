# Story 002: Поэкземплярные множители §7 в compute_damage (группа/одиночные)

> **Epic**: Feature — Combo Upgrades
> **Status**: Complete
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/combo-upgrades.md` (AC: табличный тест типа×уровня проверяет множитель только этого экземпляра и неизменность остальных вкладов; тест групповой комбинации из Единиц и отдельный из Пятёрок доказывают групповую шкалу; одиночные грани в соседнем броске — свои шкалы)
**Requirement**: `TR-combo-001`, `TR-combo-006`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0007: Порядок урона + ADR-0008: Registry-конфиг
**ADR Decision Summary**: шкалы §7 — пассивная группа порядка E4, применяются к базе ПО СВОЕМУ экземпляру разбивки (`instanceBase` уже в compute-damage через `registry.upgrades[scale][level]`, TR-damage-order-003); соседние экземпляры, мгновенные эффекты и банк множитель не получают; новых округлений нет.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: табличные сценарии всех 7 типов × уровней 0–5 на стыке scoring-разбивка → computeDamage.

**Control Manifest Rules (this layer)**:
- Required: 7 независимых шкал; множитель из §7 через registry; поэкземплярное применение.
- Forbidden: общий множитель забега; применение шкалы к чужому экземпляру/мгновенному эффекту; хардкод таблицы §7.
- Guardrail: reduce ≤ 5 мс; computeDamage без мутаций (превью = факт по одному контексту).

---

## Acceptance Criteria

*From GDD `design/gdd/combo-upgrades.md` + RULES.md §4/§7, scoped to this story:*

- [x] AC-1: Табличный тест: для каждого из 7 типов и каждого уровня §7 уровень применяется только к очкам экземпляра своего типа; вклады соседних экземпляров не меняются; итог = сумма новых вкладов.
- [x] AC-2: Сет/Каре из единиц (состав 1,1,1,x,y) используют шкалу Сета/Каре, НЕ шкалу Единиц; отдельная одиночная зачётная 1 в другой части разбивки — шкалу Единиц; то же для пятёрок.
- [x] AC-3: Множители не распространяются на мгновенные эффекты (Оледенение/Поджигание/Электризация/Магия крови/Ледяной/Магмовый) — их величины неизменны при росте шкал; Рыцарь E6 меняется только через базу слагаемого.
- [x] AC-4: Модуль `engine/upgrades` поставляет шкалу в контекст урона единым источником (`ctx.upgrades` из RunState); второй копии таблицы §7 в damage нет.
- [x] AC-5: Сет/Каре/Роял не разбиваются ради прокачки на одиночные экземпляры: тип определяется исходной канонической разбивкой scoring (edge GDD).

---

## Implementation Notes

*Derived from ADR-0007/0008 + RULES.md §4/§7:*

- Проверить/достроить маппинг «тип экземпляра → шкала» в `instanceBase` (compute-damage.ts:343–346 читает `registry.upgrades[scale][level]`): для групп scale = тип группы (set/quad/royal/small_straight/big_straight), для одиночных зачётных граней — ones/fives по допущению §7.
- Тесты строят разбивку через score_roll (scoring Complete) и гоняют computeDamage с `ctx.upgrades` по всем уровням; сверка с ручным перемножением по §7 (реестр).
- Мгновенные эффекты: зафиксировать величины при upgrades все 0 и при upgrades=5 — совпадают (кроме экземпляров группы).
- Новых Action-типов нет; модуль upgrades — владелец вычислений уровня/множителя, damage — потребитель контекста.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: хранение/повышение шкал (applyUpgrade).
- Story 003: превью после изменения уровня; снимок E14 при сгорании.
- Story 004: предикаты предела E21.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: таблица тип×уровень
  - Given: фикстура стола с разбивкой, содержащей каждый из 7 типов + соседние экземпляры
  - When: computeDamage при уровнях 0–5 исследуемого типа
  - Then: вклад своего экземпляра = база × {1,2,3,4,5,10}; вклады соседа byte-identical; итог = сумма вкладов
  - Edge cases: сет из единиц + одиночная 5 одновременно — независимость шкал; мутация «множитель на весь банк» → падает

- **AC-2**: группа против одиночных
  - Given: разбивка броска 1,1,1,3,4: сет(из 1) + ничего одиночного зачётного; вторая фикстура — сет + одиночная 5
  - When: computeDamage при levels: set=3, ones=1
  - Then: сет ×4 (уровень 3); одиночные 1 в другой части разбивки ×2; уровня ones сет не касается
  - Edge cases: каре из пятёрок + одиночная 5 — аналогично; мутация «группа наследует шкалу ones» → падает

- **AC-3**: мгновенные не затронуты
  - Given: стол с Оледенением/Поджиганием на костях, банк 100
  - When: computeDamage при upgrades все 5 против всех 0
  - Then: величины мгновенных событий идентичны; множится только экземплярная база
  - Edge cases: —

- **AC-4**: единый источник
  - Given: src/engine/src/upgrades/ + damage
  - When: grep-аудит + typecheck
  - Then: второй копии таблицы §7 нет; контекст идёт из RunState/Registry
  - Edge cases: —

- **AC-5**: тип из разбивки
  - Given: сет из единиц
  - When: score_roll → computeDamage
  - Then: один экземпляр типа set; классификация scoring не изменена прокаткой
  - Edge cases: —

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/upgrade-instance-multipliers.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-12-13)

- Задача 1 (маппинг «тип экземпляра → шкала»): прочитан `src/engine/src/damage/compute-damage.ts`
  (`scaleOf` :334–337, `instanceBase` :343–347) — маппинг **корректен** (комбинация → своя
  шкала `entry.combo`; одиночная 1 → `ones`; одиночная 5 → `fives`; Сет/Каре/Роял единиц/пятёрок
  идут групповым шкалам по §7 [ДОПУЩЕНИЕ]). **Правок кода не потребовалось**; эмпирическая
  фиксация — AC-1/AC-2 ниже и мутационная чувствительность.
- `tests/integration/engine/upgrade-instance-multipliers.test.ts` — 29 проверок, все зелёные
  (AC-1 ×8, AC-2 ×7, AC-3 ×1, AC-4 ×5, AC-5 ×4, мутации ×4):
  - AC-1: таблица 7 типов × уровни 0–5 на разбивке `scoreRoll` (set/quad/royal/small_straight/
    big_straight/ones/fives фикстуры граней); вклад = ручной оракул §7 (перемножение из
    `tables.upgrade_multipliers`, уровень 0 → ×1 — независимый канал к читаемому реализацией
    `registry.upgrades`, эквивалентность каналов сверяется отдельной проверкой); соседние
    экземпляры чужой шкалы byte-identical прогону без прокачки; итог = сумма вкладов;
    целевой экземпляр неизменен при шести остальных шкалах на пределе.
  - AC-2: сет из единиц (1,1,1,x,y) ×4 при set=3 и неизменен при ones=5; сет из единиц +
    одиночная 5 — независимость; каре из единиц/каре из пятёрок/роял из единиц — свои шкалы,
    ones/fives их не касаются; сет из пятёрок; смешанная разбивка [2,2,2,1,5] — три шкалы
    одновременно, каждый вклад по своей.
  - AC-3: мгновенные (frozen/burning/electrified/blood/ice/magma) — величины идентичны при
    upgrades все 0 против всех 5; Магия крови не создаёт экземпляр урона; Рыцарь E6 меняется
    только через базу слагаемого (amount = Σ прокачанных баз разбивки: 105 → 1050, amount=base
    без модификаторов).
  - AC-4: статический скан compute-damage.ts (строки без комментариев): `registry.upgrades` —
    ровно 1 вхождение (instanceBase); `upgrade_multipliers`/литеральный массив §7 — 0 во всех
    трёх файлах damage; hardcode guard (scanSource с allowlist-путями от корня) — 0 нарушений;
    `buildDamageContext` кладёт `upgrades: state.upgrades` (RunState→ctx, формы типов
    совпадают); чувствительность скана доказана на внедрённых second-каналах.
  - AC-5: [1,1,1,3,4] → ровно один экземпляр combo `set`, одиночных нет, ones=5×set=0 не меняет
    вклад; [1,1,1,1,3] → каре, не «сет+одиночная», разбивка детерминирована повторным вызовом;
    computeDamage не мутирует ctx, повторный прогон идентичен.
  - Мутации (os.tmpdir, откат rmSync; якоря :335/:345/:346/:714 найдены в исходнике):
    «сет наследует ones» → AC-2 падает (×2 вместо ×4); «§7 на мгновенные» → AC-3 падает
    (frozen 300 вместо 30); «двойной канал §7» → AC-1 оракул падает (×9) и статический скан
    ловит `upgrade_multipliers`; «общий множитель на весь банк» (всегда шкала set) → соседний
    экземпляр меняется, изоляция AC-1 падает. После каждой мутации канон восстановлен.
- Верификация (2026-12-13): `npm run typecheck` зелёный и `npm run test:engine` 59/59 файлов,
  1558/1558 тестов — в консистентном окне 20:34; изолированный прогон
  `tests/integration/engine/upgrade-instance-multipliers.test.ts` — 29/29 (20:33 и 20:46, т.е.
  и после чужих правок). В полном прогоне engine 20:44 (61 файл) артефакт story-002 combo
  НЕ в списке падающих. Финальные полные `typecheck`/`test:engine`/`test:game` на момент
  фиксации красные по честно зафиксированной причине — чужой in-flight run-wave:
  (a) 20:39–20:43 непарсящийся union `MapNode = NodeBase & | …` в `core/state.ts:376-380`
  (PARSE_ERROR правки FinalizeRun001; скобки восстановлены в 20:43); (b) миграция
  `generateRun` → `run/generate.ts` с незакрытым импортом `core/reducer.ts:38` и
  красным предусловием `enemy_generation.test.ts:483` (владелец ImplRun002Route, активная
  правка в момент прогонов); (c) 11 typecheck-ошибок в `tests/unit/engine/runstate_schema.test.ts`
  (×9), `mode_equality.test.ts`, `init_run.test.ts` — старые фикстуры skeleton-узлов без
  обязательного `content` против новой семантики MapNode (ADR-0009, тот же run-wave).
  Ни одна ошибка/падение не указывает на файлы combo-002; синхронизация волны — переписка
  с FinalizeRun001 (20:43–20:45) и фиксация Main.
- `golden_run.snapshot.json` не изменялся; `src/engine/src/damage/compute-damage.ts` не изменялся
  (маппинг верен — правок не потребовалось).

---

## Dependencies

- Depends on: Story 001 (шкалы в состоянии); dice-scoring-001/002 (Complete); damage-order-003 (instanceBase-контракт, Complete)
- Unlocks: Story 003 (превью/E14 поверх применения)
