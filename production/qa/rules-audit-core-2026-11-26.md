# Правила-аудит Core-прогона — 2026-11-26

**Исполнитель**: gm-rules-auditor (`RulesAuditCorePackage`)
**Объект**: три открытых вопроса Core-прогона (damage-order stories 001/002/004, turn-machine
story-010, ESC-1), собранные в один пакет.
**Канон в этом прогоне НЕ редактировался** (`design/RULES.md` — байт-в-байт утверждённый
источник; правку пути в строке 3 вынесены автору как ESC-1).

## Прочитанные разделы канона и производных

`design/RULES.md`: шапка (строки 1-8, легенда пометок), §1 (кости/очки, зачётные грани,
комбинации, стриты), §3.3, §3.4 (закрепление/Карандаш E14), §3.5 (сгорание/Часы E8),
§3.7 (конец хода, шаг 2 атака, E5 самоурон Крестика), §3.8, §4 (урон врагу: порядок
множителей, закрытый перечень типов, E4/E6, иммунитет/уязвимость, контроль 160/0),
§5 (здоровье/максимум), §6.1 (Рыцарь), §6.2 (Маг), §7 (прокачка), §8.2 (параметры врагов
по этажам), §8.3 (разновидности, E3 «Автоматические броски»), §8.4 (локации, Проклятый дом),
§9.2 (Алтарь), §10 (артефакты: Латы/Часы/Карандаш/Удочка/Крестик/Нумератор, E3/E16/E23),
§11 (расходники: Пиво/Кетамин E18), §12 (нестандартные кубики: Стеклянный/Обсидиановый E4,
раскол 1/6).

Производные: `design/registry/entities.yaml` (entities/items/formulas/constants/tables),
`docs/OPEN_QUESTIONS.md` (строки о множителе святого/типах урона — открытым вопрос по
множителям не помечен), `docs/architecture/adr-0002-deterministic-reducer.md`
(ревизия 2026-11-20), `adr-0003-ocgs-layout.md`, `adr-0007-damage-order.md`,
`adr-0008-registry-config.md` (вариант A), `adr-0010-replay-persistence.md`,
`docs/proposals/escalations-2026-11-23.md`, `production/epics/damage-order/story-001..004`,
`production/epics/turn-machine/story-010`, `tools/gen-registry.mjs`,
`tests/unit/engine/registry_tables_sync.test.ts`,
`tests/unit/engine/support/registry-hardcode-guard.ts`,
`tests/integration/engine/registry_artifact_sync.test.ts`.

---

## ВОПРОС 1 — data-driven связность множителей §4/§8.3/§11

### Вердикт

Подтверждено как **дефект адресации чисел в продуктовом коде** (не баг механики и не дыра
канона): канонические значения конвейера урона адресовались **совпадением значения
несвязанной записи реестра**, а не собственным полем. Числа в коде верны канону, но канал
связи ложный — правка §7/§1/§8.2 молча меняла бы §4/§8.3/§11.

Решение принято по прецеденту **ADR-0008 вариант A** (как `tables.knight_trigger` §6.1 и
`tables.mage_multiplier` §6.2): заведены явные производные копии с `derived_from` на канон;
парсинг канона остался только в тесте сверки; генератор канон не читает; исполняемый код из
`expression`-строк не генерируется.

Новые поля **не вводят ни одного нового правила** — они повторяют уже принятые и закрытые
решения: `docs/OPEN_QUESTIONS.md` Q1 (строки 131-137: порядок иммунитет → уязвимость ×2/×5 →
фильтр), Q2 (139-145: святой только от Крестика, ×5 против Призрачной нежити), Q3
(147-152: закрытый перечень типов) и E4/E18 (`docs/proposals/DECISIONS-E.md`). Маркеров
`[ДЫРА]` в каноне нет (`grep -c ДЫРА design/RULES.md` = 0), и ни одна из находок дырой
канона не является: расхождения касаются способа адресации чисел и формулировок ADR.

### Найденные каналы-совпадения (`src/engine/src/damage/compute-damage.ts`)

| # | Определение (файл:строка) | Текущий канал | Где используется (арифметика) | Каноническое основание | Риск правки несвязанной записи |
|---|---|---|---|---|---|
| F1a | `compute-damage.ts:247` `const DOUBLE = Object.values(registry.tables.upgrade_multipliers)[0]` | первый множитель шкалы прокачки §7 (уровень 1) | `:399` ситуативный кубик; `:420` Пиво; `:437` Крестик; `:470` уязвимость (не holy); `:555` ситуативный экземпляр; `:613`/`:625` Пиво (Рыцарь); `:630` ситуативный (Рыцарь) | §4 строка 237 (Крестик ×2 по нежити), §4 строка 239 (итог экземпляра ×2), §4 строка 256 (ситуативный множитель ×2, E4), §10 строка 611, §11 строка 654 (Пиво), §12 строки 679/689 | Правка §7 (уровень 1: ×2 → ×3) молча меняет Крестик, уязвимость, Пиво и оба ситуативных кубика — четыре независимых правила канона. Дополнительно порядок `Object.values` зависит от целочисленной сортировки ключей yaml |
| F1b | `compute-damage.ts:254` `const HOLY_MULTIPLIER = registry.constants.dice_count` | размер полной руки §1 (`dice_count`) | `:470` ветка holy уязвимости | §4 строка 239 («×5 для святого»), §8.3 строка 473 (Призрачный «множитель x5»), §4 строка 304 | Изменение §1 (число костей в руке) молча меняет множитель святого урона; обратная правка «×5 → ×6» в каноне вообще не имеет адреса в реестре и сегодня требует правки §1 |
| F1c | `compute-damage.ts:262` `const GHOST_BASE = registry.formulas.ghost_threshold.output_range[0] ?? 0` | нижняя граница диапазона вывода формулы (метаданные, не значение) | `:498` `threshold = GHOST_BASE * enemy.floor` | §4 строка 240 («если итог < 50 × этаж»), §8.3 строка 473 («меньше 50 × текущий этаж») | `output_range` — описание диапазона, а не коэффициент: правка границы отображения (например `[25, 250]`) или приведение диапазона к этажу 1..5 меняет фактический порог Призрачного. `expression`-строка `50 * floor` при этом не исполняется и не проверялась ни одной сверкой |
| F2 | `compute-damage.ts:280` `const SPLIT_FACE = ONES_FACE` (`:273 ONES_FACE = Math.min(...SCORING_FACES)`, `:268 SCORING_FACES = keys(tables.single_face_scores)`) | минимальная **зачётная** грань §1 | `:575` `ctx.splitDraw === SPLIT_FACE` | §12 строка 679/682 (шанс расколоться 1/6; урон = грань × 6), §12 строка 689 | Раскол Обсидианового и шаг 2 редьюсера берут «младшую грань» из разных записей: `reducer.ts:275-279` — `keys(tables.combo_scores.set)` (домен д6 §1 строка 16 «В игре 5 шестигранных костей»), `compute-damage.ts:280` — `keys(tables.single_face_scores)` (зачётные грани §1 строки 18-24). Сегодня оба дают 1; правка §1 (например «зачётные грани 3 и 5») сдвигает `SPLIT_FACE` на 3, оставив `D6_BASE` = 1 → раскол перестаёт срабатывать (или срабатывает на другой грани) при неизменном сиде. Вероятность 1/6 канонична, а вот **идентичность грани-триггера** держится на двух разных каналах |
| F3 | `compute-damage.ts:273` `ONES_FACE` → `:316` `scaleOf` (`entry.face === ONES_FACE ? 'ones' : 'fives'`) | минимум зачётных граней §1 как разделитель шкал §7 | `:316` выбор шкалы одиночной грани | §1 строки 18-24 (зачётные грани 1 и 5), §7 строки 405-420 (шкалы «Единицы», «Пятёрки») | Совпадение структурное, не числовое: любое добавление зачётной грани в §1 (третья шкала §7) молча попадёт в ветку `'fives'`. Текущая схема не выдумывает число — риск только при расширении перечня §1. Отдельного решения автора не требует; фиксируется как наблюдение для миграции |
| F4 (соседний файл) | `apply-incoming-damage.ts:50` `const DOUBLE = Object.values(registry.tables.upgrade_multipliers)[0]` | тот же канал §7 | `:97` `raw / DOUBLE` — Кетамин | §11 строка 655 («снижает получаемый урон вдвое», E18) | Делитель входящего урона персонажу адресуется шкалой прокачки §7: правка §7 молча меняет Кетамин |
| F5 (соседний файл) | `damage-journal.ts:48` `const GHOST_BASE = registry.formulas.ghost_threshold.output_range[0] ?? 0` | тот же канал формулы | `:107` порог события, `:133` `params.threshold` в журнале | §4 строка 240, §8.3 строка 473 | Журнал печатает порог из того же метаданного канала: при правке `output_range` превью, факт (`compute-damage.ts:498`) и запись журнала расходятся независимо |

Канонических проверок, подтверждающих, что сегодня **результат** верен: контроль §4
(этаж 3, холод 80 по Пылающему → ×2 = 160 ≥ 150 → 160; огонь 200 по Пылающему → иммунитет → 0)
покрыт `tests/unit/engine/compute_damage_core.test.ts` и
`tests/unit/engine/cross_immunity_vulnerability.test.ts:407-415` — он проходит, то есть
расхождение только в способе адресации чисел, а не в арифметике.

### Применено (вариант A; продуктовый код не менялся)

| Файл | Изменение |
|---|---|
| `design/registry/entities.yaml` | новая запись `tables.damage_multipliers` с `derived_from` на §4 (+§8.3/§10/§11/§12) и полями `cross_multiplier`, `vulnerability_multiplier`, `holy_multiplier`, `situational_die_multiplier`, `beer_multiplier`, `ketamine_divisor`, `ghost_threshold_per_floor`; в `notes` — основание каждого поля и прямой запрет считать совпадения с §7/§1 каналом связи; `last_updated` → 2026-11-26 |
| `tools/gen-registry.mjs` | `DAMAGE_MULTIPLIER_FIELDS` (закрытый набор) + `buildDamageMultipliers()` (отсутствующая запись / лишний ключ / нечисловое или неположительное значение → loud-ошибка) + вызов в `main()`; канон по-прежнему не читается и не парсится |
| `src/engine/src/data/registry.ts` | регенерирован (`node tools/gen-registry.mjs`); тип `Registry['tables']['damage_multipliers']` — точный литеральный объект из 7 полей |
| `tests/unit/engine/registry_tables_sync.test.ts` | 4 новых теста: сверка всех 7 полей с конкретными строками §4/§11; перекрёстная сверка §8.3/§10/§12 (внутренняя непротиворечивость канона); проверка независимости от §7/§1 (правка §7 и §1 не меняет разобранные множители §4, правка §4 меняет их не через §1); мутационная чувствительность по каждому полю в обе стороны + закрытие откатом; loud-ошибка генератора на мутированной схеме. Плюс контроль совместимости старого канала: `formulas.ghost_threshold.output_range[0]`/`[1]`/`expression` обязаны совпадать с новым полем × этажи §8.2 — гарантия, что миграция адресации поведение не меняет |

Числовые литералы в коде не появлялись; `tables.damage_multipliers` не добавил в множество
игровых значений ни одного нового числа (2/5/50 уже присутствовали в §7/§1/§8.2), поэтому
`registry_hardcode_guard` и его allowlist-аудит проходят без изменений allowlist.

### Задача миграции адресации (исполняет отдельный агент; НЕ выполнялась в этом прогоне)

Область — только `src/engine/src/damage/*` (продуктовый код), правки механики запрещены.
Имена `HOLY_MULTIPLIER` и `GHOST_BASE` менять нельзя: по ним якорятся мутационные патч-строки
(`cross_immunity_vulnerability.test.ts:688`, `ghost_filter.test.ts:597`,
`compute_damage_core.test.ts:517`) — меняется только их определение (правая часть).
`DOUBLE` подлежит удалению как одноканальный ярлык, и вместе с ним правится тот же якорь
`:688` (в ветке уязвимости остаётся `VULNERABILITY_MULTIPLIER`).

Шаг 1 — определить каналы (compute-damage.ts):
1. `compute-damage.ts:247` → удалить `DOUBLE` как едиственный канал; вместо него:
   `const CROSS_MULTIPLIER = registry.tables.damage_multipliers.cross_multiplier;`
   `const VULNERABILITY_MULTIPLIER = registry.tables.damage_multipliers.vulnerability_multiplier;`
   `const BEER_MULTIPLIER = registry.tables.damage_multipliers.beer_multiplier;`
   `const SITUATIONAL_DIE_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier;`
2. `compute-damage.ts:254` → `const HOLY_MULTIPLIER = registry.tables.damage_multipliers.holy_multiplier;`
   (имя сохраняется — якорь `cross_immunity_vulnerability.test.ts:688`).
3. `compute-damage.ts:262` → `const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;`
   (`?? 0` больше не нужен: поле — обязательный `number`, что снимает и allowlist-паттерн
   `output_range[0] ?? 0`).

Шаг 2 — перевести места арифметики (файл:строка → новое поле):

| Файл:строка | Сейчас | Стало |
|---|---|---|
| `compute-damage.ts:399` (applySituationalDice) | `*= DOUBLE` | `*= SITUATIONAL_DIE_MULTIPLIER` (§4 E4 / §12) |
| `compute-damage.ts:420` (applyModifierGroups, Пиво) | `*= DOUBLE` | `*= BEER_MULTIPLIER` (§11) |
| `compute-damage.ts:437` (applyCross) | `* DOUBLE` | `* CROSS_MULTIPLIER` (§4/§10) |
| `compute-damage.ts:470` (applyVulnerability) | `holy ? HOLY_MULTIPLIER : DOUBLE` | `holy ? HOLY_MULTIPLIER : VULNERABILITY_MULTIPLIER` |
| `compute-damage.ts:498` (applyGhostFilter) | `GHOST_BASE * enemy.floor` | то же выражение, `GHOST_BASE` из нового поля |
| `compute-damage.ts:555` (situationalDiceInstances) | `*= DOUBLE` | `*= SITUATIONAL_DIE_MULTIPLIER` |
| `compute-damage.ts:613` (knightBankMultipliers, Пиво) | `*= DOUBLE` | `*= BEER_MULTIPLIER` |
| `compute-damage.ts:625` (вклад комбинации после временной группы) | `*= DOUBLE` | `*= BEER_MULTIPLIER` |
| `compute-damage.ts:630` (ситуативный вклад) | `*= DOUBLE` | `*= SITUATIONAL_DIE_MULTIPLIER` |
| `compute-damage.ts:280` (SPLIT_FACE) | `= ONES_FACE` (минимум §1 зачётных граней) | общий с редьюсером канал домена д6: тот же источник, что `reducer.ts:275-279` (`keys(tables.combo_scores.set)` → младшая грань), либо явно зафиксированное решение автора по грани-триггеру (см. «Решения автора», D3) |
| `apply-incoming-damage.ts:50/97` | `DOUBLE` (канал §7) | `registry.tables.damage_multipliers.ketamine_divisor` (§11 Кетамин) |
| `damage-journal.ts:48/107/133` | `formulas.ghost_threshold.output_range[0]` | `registry.tables.damage_multipliers.ghost_threshold_per_floor` (единый канал с `compute-damage.ts:498`, иначе журнал расходится с фактом) |

Шаг 3 — обновить комментарии (иначе текст станет ложью): шапка `compute-damage.ts:51-54`
(«удвоение/×5 адресуются реестром (см. константы ниже)»), блоки `:242-262`, упоминания
`(DOUBLE)` в `:393`, `:408-419`, `:427-434`, `:458-470`, `:476-496`, `:530-545`, `:594-604`;
шапка `apply-incoming-damage.ts:30-32` и блок `:44-50`.

Шаг 4 — затронутые замороженные тесты и мутационные якоря (обновляются в той же задаче,
«правим якорь, не закрепляем новую норму»):

| Файл | Позиция | Что держит |
|---|---|---|
| `tests/unit/engine/compute_damage_core.test.ts` | `:402`, `:403` | `expect(source).toContain('registry.tables.upgrade_multipliers')` / `'registry.formulas.ghost_threshold'` — статический якорь адресации (после миграции должен проверяять `tables.damage_multipliers`) |
| | `:408` | эталон порога из `formulas.ghost_threshold.output_range[0]` |
| | `:451-452` | мутация «бака не по экземплярам» патчит `registry.upgrades[scale][level]` — к каналу DOUBLE не привязана, но соседняя строка меняется |
| | `:517` | мутационный from-якорь `'  const threshold = GHOST_BASE * enemy.floor;'` — имя `GHOST_BASE` сохранять |
| `tests/unit/engine/multiplier_groups.test.ts` | `:47` | локальный `DOUBLE = Object.values(registry.tables.upgrade_multipliers)[0]` как источник ожидаемых ×2 (Пиво + кубики) → разделить на два эталона |
| `tests/unit/engine/cross_immunity_vulnerability.test.ts` | `:55`, `:58`, `:61` | локальные копии `DOUBLE`/`HOLY_MULTIPLIER`/`GHOST_BASE` (те же каналы) |
| | `:350`, `:454`, `:474`, `:482`, `:486` | ожидаемые итоги `SET_ONES * DOUBLE * HOLY_MULTIPLIER` |
| | `:515-521` | тест «множители адресуются реестром»: `toContain('registry.tables.upgrade_multipliers')`, `toContain('registry.constants.dice_count')`, `toContain('registry.formulas.ghost_threshold')` + `HOLY_MULTIPLIER === 5` — прямой якорь ложного канала, обязана перевестись на `damage_multipliers` |
| | `:684-688` | мутация «зашить ×5» патчит `const multiplier = w.type === 'holy' ? HOLY_MULTIPLIER : DOUBLE;` |
| `tests/unit/engine/ghost_filter.test.ts` | `:55`, `:58-62` | локальные `DOUBLE`/`GHOST_BASE` + `thresholdFor()` |
| | `:459-464` | тест data-driven: `toContain('registry.formulas.ghost_threshold')`, `toContain('GHOST_BASE * enemy.floor')`, `GHOST_BASE === 50`, `×3 = 150` |
| | `:481`, `:566`, `:597` | мутационные from/to-строки с `GHOST_BASE * …` |
| `tests/unit/engine/situational_dice.test.ts` | `:55` | локальный `DOUBLE` (ситуативные стаки ×2×2) |
| | `:638`, `:698-699` | мутационные from/to-якоря `ctx.splitDraw === SPLIT_FACE` (имя `SPLIT_FACE` сохранять) |
| | `:351-352` | д6-оракул через `constants.dice_count + 1` (домен, не множитель — не трогать) |
| `tests/unit/engine/knight_instant.test.ts` | `:59-65`, `:440` | локальные `DOUBLE`/`HOLY_MULTIPLIER`/`GHOST_BASE` + ожидание `100 * DOUBLE * HOLY_MULTIPLIER` |
| `tests/unit/engine/incoming_damage.test.ts` | `:40`, `:46`, `:264`, `:466-468`, `:544` | Кетамин ÷2 через `DOUBLE` (`toContain('registry.tables.upgrade_multipliers')`, `DOUBLE === upgrade_multipliers[1]`) + мутационная to-строка с `output_range[0]` |
| `tests/unit/engine/preview_damage.test.ts` | `:49` | локальный `DOUBLE` для эталона превью |
| `tests/unit/engine/burnout.test.ts` | `:55`, `:61` | локальные `SCORING_FACES`/`GHOST_BASE` |
| `tests/integration/engine/evaluate_roll.test.ts` | `:54` | `DOUBLE` из `upgrade_multipliers` («каноническое ×2 (E4)») |
| `tests/integration/engine/end_turn_chain.test.ts` | `:439` | `DOUBLE` из `upgrade_multipliers` |
| `tests/integration/engine/record.test.ts` | `:69-70` | `UPGRADE_X2/X3` — эталоны прокачки §7, остаются на `upgrade_multipliers` (это действительно §7, не миграция) |
| `tests/integration/engine/damage_journal.test.ts` | `:65-66`, `:459-461`, `:495`, `:684-687` | локальный `GHOST_BASE` + тест «порог адресуется `registry.formulas.ghost_threshold`» |
| `tests/unit/engine/support/registry-hardcode-guard.ts` | `:211-221` | allowlist-записи `compute-damage.ts`/`apply-incoming-damage.ts` с паттернами `upgrade_multipliers)[0]`, `output_range[0] ?? 0`: после миграции индексы исчезнут — паттерны подправить (структурные `mage_multiplier[0]`, `value: 0`, `let total = 0` остаются) |

Шаг 5 — проверки миграции (по порядку): `npm run typecheck` → `npm run test:engine` →
`node tests/agents/validate.mjs` → точечно `compute_damage_core`, `multiplier_groups`,
`cross_immunity_vulnerability`, `ghost_filter`, `situational_dice`, `knight_instant`,
`incoming_damage`, `damage_journal`, `registry_tables_sync`, `registry_artifact_sync`,
`registry_hardcode_guard`, `engine_isolation`. Ожидаемый результат — **все числовые эталоны
не меняются** (поля реестра равны прежним каналам, это закреплено новым тестом сверки);
если меняется хоть один ожидаемый итог — миграция выполнена неверно, а не «тест устарел».
Golden-снапшот (`tests/integration/engine/golden_run.snapshot.json`) и `golden_run.test.ts` менять
нельзя: совпадение значений сохраняет и журнал, и хеши (ADR-0010).

---

## ВОПРОС 2 — story-010: gate `ENTER_ENEMY_FACES` по флагу или по фазе

### Вердикт

Классификация: **(б) — требуется уточнение производного документа (ADR-0002), не канона;
реализация багом не является.** Оформлено как **ESC-2** в
`docs/proposals/escalations-2026-11-23.md`.

Обоснование по канону: §3.7 шаг 2 предписывает только то, что враг атакует после любого
завершения хода (записи или сгорания), с пропуском при HP ≤ 0 (R6); §8.3 E3 описывает поле
«Автоматические броски» как переключаемую функцию подсчёта (в физическом режиме результат
может ввести ГМ), а §10 (E3 «история результатов врага») привязывает `enemyDiceHistory` к
фактическим граням **независимо от источника**. Ни один раздел не требует, чтобы
`reduce()` отклонял действие по значению флага настройки app. Реализованный фазовый гейт
окна ручного ввода (`policy.ts:408-410` `enemyFacesWindow` + `reducer.ts:1390-1406`
`enemyFacesRejection`, общий предикат для `legalActions`) канону соответствует.

Расхождение — с буквальным предложением ADR-0002 (ревизия 2026-11-20)
«`ENTER_ENEMY_FACES` в этом режиме отклоняется», которое противоречит другому положению
того же ADR: «режим костей — app-local, не поле RunState… как и „Автоматические броски“
через `SET_AUTO_ROLLS`». Чистый `reduce(state, action)` флаг не видит; замороженный
контракт story-006 (`reducer_contract.test.ts:662-675`) дополнительно запрещает
`SET_AUTO_ROLLS` менять state/журнал и вводить ключи `mode`/`autoRolls`. Молча выбрать одну
из двух несовместимых формулировок агент не вправе → решение автора.

Варианты и последствия (полный текст — ESC-2):
- **A. Признать фазовое окно достаточным** — уточнить формулировку ADR-0002; кода нет.
  `equalModuloMode` остаётся корректным (сравнение по фактическим граням,
  `ENTER_ENEMY_FACES` исключён из сопоставления как mode-запись), `enemyDiceHistory` —
  из фактических граней обоих каналов. Цена: ручной dispatch в фазе `choice` при
  включённом флаге для движка законен и подавляет мировой бросок шага 2
  (`reducer.ts:1469-1485` — world не расходуется), то есть world-поток смешанного прогона
  расходится с чисто-авто прогоном на том же сиде; различение режима остаётся
  обязательством app/панели.
- **B. Требовать отклонения в движке** — легальный канал режима (параметр вызова
  `reduce`/`legalActions`, но НЕ поле `RunState`). Последствия: смена сигнатур публичного
  API engine и всех вызовов (app, replay, golden-run), пересинхронизация матриц policy
  006/007 и `policy_scaffold`, а главное — режим становится входом воспроизведения, что
  требует ревизии ADR-0010 и отмены положения ADR-0002 «режим не логируется как игровое
  действие». `equalModuloMode` обязан сравнивать прогоны при одинаковом значении канала,
  иначе расхождение пойдёт не по граням, а по режиму; `enemyDiceHistory` — без изменений.

Reducer, `policy.ts`, `mode-equality.ts` и тексты AC-2 в этом прогоне не изменялись.

---

## ВОПРОС 3 — ESC-1: путь движка в шапке канона

### Вердикт

**Актуально, остаётся открытым; правка канона не выполнена.** Проверено:
`design/RULES.md:3` содержит `packages/engine`; вхождений в остальном тексте канона нет
(`grep -c packages/engine design/RULES.md` = 1). Фактический layout — `src/engine/`
(`@gm/engine`) и `src/app/` (`@gm/app`), что зафиксировано ADR-0003 (Accepted; строки 16,
23, 47: пакеты под `src/`, «параллельная конвенция `packages/`» отклонена). Класс —
косметика пути в каноне, механика/числа не затронуты; агенты канон не правят, поэтому
заявка остаётся за автором.

Обновлено в `docs/proposals/escalations-2026-11-23.md`: статус (открыт, перепроверен
2026-11-26), точная одно-строчная правка строки 3 (`packages/engine` → `src/engine`),
основание с цитатами ADR-0003, перечень мест где `packages/engine` ещё встречается
(только исторические отчёты/логи — не правятся), и порядок внесения после решения автора.

---

## Решения, которые ждут автора (нумерованы)

1. **D1 (ESC-1)** — утвердить правку одной строки `design/RULES.md:3`: `packages/engine` →
   `src/engine` (ADR-0003). Механика не меняется.
2. **D2 (ESC-2, вариант A или B)** — разрешить несогласованность ADR-0002 по гейту
   `ENTER_ENEMY_FACES`: A — признать отклонение по фазовому окну + обязательство app,
   уточнить текст ADR; B — потребовать отклонения по флагу и утвердить канал режима в
   сигнатуре движка с ревизией ADR-0002/ADR-0010.
3. **D3 (F2)** — подтвердить, что грань-триггер раскола Обсидианового (шанс 1/6 по §12) —
   это «младшая грань домена д6» (как в `reducer.ts:275-279`), и обязать единый канал
   адресации; либо назвать каноническую грань явно. Сейчас `compute-damage.ts:280` берёт
   её из зачётных граней §1 — два разных канала дают одно значение и разойдутся при
   правке §1.
4. **D4 (реестр, по прецеденту)** — подтвердить расширение политики `tables` записью
   `tables.damage_multipliers` (вариант A применён по прецеденту
   `knight_trigger`/`mage_multiplier`). Возражение автора = откат одной записи +
   соответствующих тестов, продуктовый код не затрагивался.
5. **D5 (наблюдение, не дыра)** — перечень нежити для Крестика/E5 зашит в код
   (`compute-damage.ts:288-290`: `monster === 'homunculus' || monster === 'draugr'`), а §8.3
   помечен `[ДОПУЩЕНИЕ]`. Числом это не является и hardcode-guard не ловит. Решение
   автора: завести монстров в `entities` реестра с атрибутом нежити (потребует
   расширения `ENTITY_ATTRS` генератора) или оставить код-предикат. В этом прогоне
   не изменялось.

## Классификация найденных расхождений

| Находка | Класс |
|---|---|
| F1a–F1c, F4, F5 | неверный канал адреса числа в продуктовом коде (устаревшая data-driven адресация) → задача миграции, не баг механики |
| F2 | риск расхождения двух каналов адресации одного канонического факта (§12) → требует подтверждения автора (D3) |
| F3 | структурное совпадение без числового дублирования → наблюдение, решения не требует |
| Отсутствие явных полей множителей в реестре | закрыто в этом прогоне (вариант A) |
| `packages/engine` в каноне | противоречие канона и Accepted ADR-0003 → ESC-1, ждёт автора (D1) |
| `ENTER_ENEMY_FACES` gate | несогласованность внутри производного ADR-0002 (не канона) → ESC-2, ждёт автора (D2) |
| Перечень нежити в коде | не дыра канона; вопрос прослеживаемости данных → D5 |

## Что проверялось и результат

| Проверка | Результат |
|---|---|
| `npm run typecheck` (`pretypecheck` → `gen:registry`, `tsc -b src/engine src/app`, tests `--noEmit`) | чисто (после исправления переноса строки перед `as` — TS 7.0.2 не принимает `as` в начале продолжения выражения в скобках) |
| `npm run test:engine` | 53 файла / 1336 тестов — все зелёные (включая `registry_tables_sync` 14, `registry_generator`, `registry_hardcode_guard`, `engine_isolation`, `registry_pipeline`, `registry_artifact_sync`) |
| `node tests/agents/validate.mjs` | PASS 217/217 (агенты 56, скиллы 80, команды 80, кросс-ссылки 1) |
| Файлы параллельных агентов | на момент прогонов `tests/unit/engine/initiative_coffee.test.ts`, `tests/unit/engine/calculated_hp.test.ts` и `src/engine/src/turn/hp.ts` ещё отсутствовали в дереве (создаются соседними агентами), поэтому в прогон `test:engine` не входили; ни один из них мной не читался для правки и не изменялся. Временных падений чужих файлов в прогоне не было |
| `design/RULES.md` | к файлу не применялась ни одна запись (инструменты правки не вызывались) — канон остался байт-в-байт тем же, что и до прогона; в git он числится неотслеженным (`?? design/RULES.md`), как и весь пласт design-документов этого прогона |
| Продуктовый код `src/engine/src/**` | не изменялся; изменён только сгенерированный артефакт `src/engine/src/data/registry.ts` (перезапуск генератора) |

## Артефакты прогона

- `design/registry/entities.yaml` — `tables.damage_multipliers` (+ `last_updated`)
- `tools/gen-registry.mjs` — закрытая схема и builder
- `src/engine/src/data/registry.ts` — регенерированный артефакт
- `tests/unit/engine/registry_tables_sync.test.ts` — 4 новых теста сверки/мутаций
- `docs/proposals/escalations-2026-11-23.md` — ESC-1 обновлён (статус, одно-строчная правка,
  основание ADR-0003), добавлен ESC-2 с двумя вариантами и последствиями
- `docs/OPEN_QUESTIONS.md` — раздел «Открытые эскалации (2026-11-26)»: ESC-1/ESC-2 с
  классом расхождения и затронутыми разделами; снята устаревшая фраза «открытых эскалаций нет»
- `production/epics/damage-order/story-001-compute-damage-core.md`,
  `story-002-multiplier-groups.md`, `story-004-ghost-filter.md` — ответы аудитора на
  примечания data-driven
- `production/epics/turn-machine/story-010-enemy-faces.md` — вердикт по gate (отсылка к ESC-2)
- `design/gdd/artifacts.md` — синхронизация устаревшей формулировки утраты Лат (см. дополнение)

---

## Дополнение (2026-11-26, вне пакета трёх вопросов): рассинхрон GDD по утрате Лат

**Источник:** запрос агента `ImplTurn012V2` (story-012 turn-machine, расчётное здоровье Q12/E16).

**Расхождение:** `design/gdd/artifacts.md:90` (Edge Cases) утверждало «при утрате Лат бонус
вычитается из текущего HP», что при буквальном чтении даёт hp 5 → −15 (смерть) и противоречит
собственной строке 94 того же документа, манифестному запрету на клампинг HP и канону.

**Каноническая проверка:** `design/RULES.md` §10 строки 614-618 ([УТОЧНЕНО] Латы, E16):
бонус добавляется напрямую к текущему HP; при утрате «вычитается только бонус, текущий урон
не переносится (пример: 5/120 → при потере Лат 5/100). Смерть от снятия Лат не наступает»;
подтверждение решения автора — `docs/proposals/DECISIONS-E.md:149-153` (E16, «HP не клампится
и не обнуляется»); реестр `items.armor.notes` («утрата вычитает только бонус (E16)»);
`design/ux/master-panel.md:117` — формулировка каноническая, расхождения нет.

**Классификация:** устаревший производный документ (GDD). НЕ дыра канона (решение автора E16
существует и недвусмысленно), НЕ баг реализации, НЕ неверный эталон. Реализация story-012
(`src/engine/src/turn/hp.ts`, утрата = минус бонус из расчётного здоровья, hp сохраняется)
канону соответствует; проверки `tests/unit/engine/calculated_hp.test.ts:297-325` и мутации
`:518`/`:536` («бонус вычитается из hp» → тест падает) фиксируют канон и переписыванию не
подлежат.

**Применено:** `design/gdd/artifacts.md:89-93` переформулирован — «вычитается только бонус —
из расчётного здоровья, а текущее HP сохраняется и текущий урон не переносится», со ссылкой на
§10 и на соседний пункт с авторским примером. Механика и числа не менялись, `design/RULES.md`
не редактировался, отдельная эскалация автору не заводится: правка противоречила уже принятому
решению автора, а не требовала нового.

**Не правится (история):** `docs/proposals/systems-proposals.md:500` содержит ту же старую
фразу — это предложение до E16, синхронизация исторических proposals не входит в практику
прогона (прецедент: `production/legacy-plans/`, отчёты аудитов).
