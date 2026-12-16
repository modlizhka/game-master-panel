# Story 004: E21 предел: отклонения и предикаты некликабельной ветки

> **Epic**: Feature — Combo Upgrades
> **Status**: Complete (2026-12-13)
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/combo-upgrades.md` (AC: попытка повысить сверх предела или неизвестный тип отклоняется с причиной, состояние посещения и все шкалы неизменны; максимизированная ветка некликабельна; если все шкалы и классы на пределе — доступно только восполнение здоровья, посещение не расходуется впустую)
**Requirement**: `TR-combo-004`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer (ревизии)
**ADR Decision Summary**: `rollPolicy(state)` принимает весь RunState; `legalActions`/`suggestions` вычисляются движком и отдаются UI как состояние (TR-artifacts-006 паттерн); недоступное действие видимо, отключено, с русской причиной — но сама причиной является reject движка, не UI-логика.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Предикаты потребуют уровни классов (§6, CharacterState.level, максимум 5) — классы Complete.

**Control Manifest Rules (this layer)**:
- Required: отклонение сверх предела без изменения других шкал; предикат вычисляется движком.
- Forbidden: UI-самостоятельная проверка предела; переполнение/конвертация в золото/автовыбор другой комбинации (GDD прямо запрещает).
- Guardrail: reduce ≤ 5 мс; O(7 шкал) предикат.

---

## Acceptance Criteria

*From GDD `design/gdd/combo-upgrades.md` + RULES.md §9.3 (E21), scoped to this story:*

- [x] AC-1: `maxedUpgradeTargets(state): readonly ComboType[]` (или эквивалентный предикат `canUpgrade(state, combo)`): шкалы на уровне 5 исключены из допустимых целей повышения.
- [x] AC-2: `restOnlyHealing(state): boolean` — true, когда все 7 шкал на пределе И все классы партии на пределе прокачки: посещение Костра/Лагеря предлагает только восполнение здоровья и не расходуется впустую.
- [x] AC-3: Отклонение `applyUpgrade` сверх предела — русская причина (ссылка на §7/предел 5); ни одна шкала не изменилась; состояние посещения (флаг узла) не израсходовано — семантика проверяется в тандеме с rewards-005.
- [x] AC-4: Предикаты — чистые функции состояния: одинаковый (state) → одинаковый результат; не потребляют RNG.

---

## Implementation Notes

*Derived from ADR-0002 + RULES.md §9.3 [УТОЧНЕНО] E21:*

- Реализовать в `src/engine/src/upgrades/` (`cap.ts`; в `engine/index.ts` НЕ реэкспортируется —
  internal-контракт ADR-0002, прецедент `upgrades/scales.ts` story-001); максимум уровня —
  из реестра (последний индекс `registry.upgrades[combo]` = максимальный ключ
  `tables.upgrade_multipliers`), не литерал 5.
- Предел класса: `CharacterState.level` ≥ предела его класса — максимального ключа
  §6-таблицы реестра (`tables.knight_trigger` / `tables.mage_multiplier`; ключи непрерывны
  от 0, т.е. предел = длина таблицы − 1 = 5). Чисел не хардкодится (ADR-0008).
- Потребители: rewards-005 (`rest`-обработчик NODE_ACTION фильтрует цели и применяет E21), Presentation — disabled-кнопки с причиной (ADR-0011 deferred, не здесь).
- `suggestions(state)` policy может обогатиться rest-подсказкой — но ownership rest у rewards; здесь только предикаты.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story rewards-005: обработка rest-визита (лечение, классы, атомарность, «не расходуется впустую»).
- Story 001: самreject applyUpgrade (здесь — предикаты поверх него).
- Presentation (ADR-0011): визуальная некликабельность, aria-disabled.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: фильтр целей
  - Given: шкалы: five_single=5, остальные <5
  - When: maxedUpgradeTargets / canUpgrade
  - Then: five_single исключена из целей; остальные 6 доступны
  - Edge cases: все 7 = 5 → пустой список целей

- **AC-2**: только лечение
  - Given: все шкалы = 5; все персонажи level = 5
  - When: restOnlyHealing(state)
  - Then: true; при одном классе level<4 → false (ещё есть что улучшать)
  - Edge cases: mixed — шкалы все 5, классы не все 5 → false; мутация «игнор классов» → падает

- **AC-3**: отклонение без последствий
  - Given: шкала на 5
  - When: applyUpgrade
  - Then: rejected — русская причина; шкалы/state referentially equal; RNG/журнал не тронуты
  - Edge cases: одновременно запрос на неизвестный тип → та же семантика reject

- **AC-4**: чистота
  - Given: один state
  - When: двойной вызов предикатов
  - Then: равные результаты; rng в state не изменился
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/upgrade-cap-predicates.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-12-13)

- `src/engine/src/upgrades/cap.ts` — новый внутренний модуль E21 (ADR-0002: из
  `src/engine/src/index.ts` не реэкспортируется). Контракт:
  `scaleCap(combo)` (предел шкалы = последний индекс производной шкалы реестра
  `registry.upgrades[combo]`, т.е. длина − 1; неизвестная шкала → NaN),
  `canUpgrade(state, combo)`, `maxedUpgradeTargets(state)` (некликабельные цели),
  `upgradeTargets(state)` (допустимые цели, пусто ⇔ все на пределе),
  `classLevelCap(classId)` (предел класса = максимальный ключ §6-таблицы реестра
  `tables.knight_trigger` / `tables.mage_multiplier`), `isClassMaxed(character)`,
  `partyClassesMaxed(state)`, `restOnlyHealing(state)`,
  `upgradeRejection(state, combo)` — русская причина отказа.
  `reducer.ts`/`policy.ts` не тронуты: история даёт только чистые предикаты поверх
  существующего канала `applyUpgrade` (upgrades/scales.ts, story-001).
- `tests/unit/engine/upgrade-cap-predicates.test.ts` — 39 проверок, все зелёные
  (AC-1 ×7, AC-2 ×9, AC-3 ×8, AC-4 ×7, мутационная чувствительность ×8):
  - AC-1: `scaleCap` = `registry.upgrades[combo].length − 1` = `MAX_UPGRADE_LEVEL` =
    максимум ключей `tables.upgrade_multipliers` для всех семи шкал; blank-state —
    0 некликабельных, 7 целей; `fives` на пределе → исключена, остальные шесть
    доступны (порядок = порядок перечня реестра); все 7 на пределе → пустой список
    целей; частичный предел (set/ones/royal) → разбиение полное и без пересечения;
    уровень ВНЕ домена (cap+1, cap+3) тоже некликабелен и совпадает с отказом
    `applyUpgrade`; неизвестная шкала (`'triad'`) не попадает ни в цели, ни в maxed,
    `scaleCap` → NaN.
  - AC-2: `classLevelCap` адресует §6-таблицы реестра (knight_trigger/mage_multiplier);
    `isClassMaxed` — кап−1 false, кап true, кап+2 true; все шкалы + вся партия на
    пределе → `restOnlyHealing` true; все шкалы на пределе, один класс ниже → false
    (для каждого класса отдельно); шкалы не все на пределе, классы все → false;
    партия 4 с повторными классами проверяется по каждой записи; решётка
    шкала×класс сверяется с независимым эталоном по полям состояния (rawLevel/
    classCapOf, без логики модуля); пустая партия — вакуумная конъюнкция (документировано).
  - AC-3: отказ на пределе — непустая кирилличная причина со ссылкой `§7`, числом
    предела из реестра и именем шкалы; `state` и ветка `upgrades` referentially equal,
    ни одна из семи шкал не изменила уровень; при всех шкалах на пределе отказ
    не трогает `rng`/`journal`/`party`/`map`/`node`/`floorFlags`/`phase`/`gold`/`seed`
    (ссылочно) — ни одна ветка состояния не израсходована; неизвестный тип → та же
    семантика; решётка шкала × уровень (0..cap+2): `upgradeRejection` = текст
    `applyUpgrade(...).rejected` и `canUpgrade` ⇔ принятие перехода; отказ не
    отравляет легальные цели; JSON-снимок состояния до/после серии отказов идентичен.
  - AC-4: двойной вызов предикатов на замороженном входе → равные результаты,
    `rng`/`journal`/`upgrades`/`party` остаются теми же объектами; сериализованный
    снимок `rng` не двигается предикатами и отказом; детерминизм двух независимых
    прогонов одного сида; JSON round-trip состояния сохраняет выводы (ADR-0010);
    `scanSource` hardcode-guard по `cap.ts` → [] (ни одного игрового литерала, в т.ч.
    «5»; адресация `registry.upgrades` / `knight_trigger` / `mage_multiplier`),
    isolation-scanner → []; `index.ts` модуль не реэкспортирует.
  - Мутации (os.tmpdir, откат `rmSync`, ассерт отсутствия остатков и чистоты
    реальных исходников): «кламп вместо reject» в `scales.ts` → AC-3 падает
    (`rejected` null, state меняется, предикат расходится с каналом); «предел §7 =
    литерал 5» → hardcode guard падает (поведение сегодня совпадает, ловит статика
    ADR-0008); «предел класса = литерал вместо §6-таблицы» → guard + AC-2 падают
    (ложное «только лечение»); «restOnly без `partyClassesMaxed`» → AC-2 падает;
    «`isClassMaxed` через `>` вместо `≥`» → предельный класс считается прокачиваемым;
    «неизвестная шкала — легальная цель» → AC-1/AC-3 падают; «фильтр целей не
    работает» → AC-1 падает (максимизированная ветка возвращается в целях).
- Проверки (2026-12-13): `tsc -b src/engine src/app` — чисто (ошибок нет);
  `tests/unit/engine/upgrade-cap-predicates.test.ts` — 39/39 зелёные изолированно и
  в полном engine-прогоне; смежный кластер `upgrade_scales` + `engine_isolation` +
  `registry_tables_sync` — зелёный (112 проверок на 4 файла);
  `node tests/agents/validate.mjs` — PASS (217/217, coverage 100 %);
  `tests/integration/engine/golden_run.snapshot.json` не менялся
  (md5 `22ba5cdd429881258aacb8a44085a13c`).
- Полный прогон на момент сдачи (`npm run test:game`): 63 файла, 1695 проверок —
  1689 зелёные, 6 красные; `upgrade-cap-predicates.test.ts` в этом прогоне зелёный
  (все 39). Красные — только чужие in-flight работы (зафиксированы, не правились):
  `registry_hardcode_guard.test.ts` ×2 (нарушения ADR-0008 в `src/engine/src/core/state.ts`
  и `src/engine/src/run/generate.ts:75` — литералы `2` и `0`),
  `golden_run.test.ts` ×2 (эталон `version:1` против `version:2`/`MapNode.content`),
  `registry_pipeline.test.ts` ×2 (сборка артефакта реестра). В раннем прогоне того же
  часа падали дополнительно `runstate_schema` ×6, `run-route-generation` ×4,
  `init_run` ×3, `reducer_contract` ×1, `initiative_coffee` ×1 — тот же чужий участок
  (FinalizeRun001: `core/state.ts` MapNode/`content`, `run/generate.ts`,
  `GENERATED_EVENT_KINDS`; FinishDice001Instances: мутационный loader `stone_die.test.ts`
  без `../core/rng` во временной копии). `npm run typecheck` падает только на
  `tsc --noEmit -p tests/tsconfig.json` и только по чужим файлам;
  `tsc -b src/engine src/app` — чисто. К `src/engine/src/upgrades/cap.ts` и его тесту
  ни одно падение не относится: скан продуктовых источников ругается исключительно
  на чужие файлы.

**Отклонения/адаптации**
- Предикаты вынесены в НОВЫЙ файл `src/engine/src/upgrades/cap.ts`, а не добавлены в
  `upgrades/scales.ts` (история допускала оба варианта): `scales.ts` — готовый артефакт
  story-001 с чужими in-flight читателями, отдельный модуль исключает конфликт, и
  E21-предикаты имеют своего потребителя (rewards-005, Presentation), а не только
  канал повышения. `core/reducer.ts`/`core/policy.ts` не тронуты: story-004 — чистые
  функции, списание посещения остаётся у rest-обработчика (rewards-005).
- Allowlist hardcode-guard НЕ расширялся: в `cap.ts` нет ни одного числового литерала
  (оба предела выводятся из ключей/индексов реестра через `Math.max(...keys)`), поэтому
  файлов+pattern записей не потребовалось — в отличие от `scales.ts` (`BASE_LEVEL = 0`,
  `level + 1`).
- Имя теста оставлено ровно как в Test Evidence story:
  `tests/unit/engine/upgrade-cap-predicates.test.ts`. Конвенция `tests/README.md`
  требует snake_case (`upgrade_cap_predicates.test.ts`), но переименование файла
  истории — вне объёма этой работы; путь зафиксирован в Required evidence, поэтому
  отклонение оформлено здесь (прецедент-описание — story-001, там имя синхронизировано
  с конвенцией).
- AC-1 «уровень 5»: предел выводится из реестра (`registry.upgrades[combo]` /
  `tables.upgrade_multipliers`), а не как литерал 5; equality-якорь с
  `MAX_UPGRADE_LEVEL` (общий предел §7) закреплён тестом, чтобы предикат и reject
  `applyUpgrade` не разъехались при правке канона.
- AC-2 «классы на пределе»: вывод предела = максимальный ключ §6-таблицы реестра
  (ключи непрерывны от 0, т.е. длина − 1) — фиксирован в doc-комментарии
  `classLevelCap`; второго источника чисел нет, значения 5 в модуле нет.
- AC-3 «флаг узла не израсходован» — DEFERRED на rewards-005: в `RunState` нет поля
  расхода посещения (`MapNode.revealed` — скрытость содержимого маршрута §8.1, а не
  флаг посещения), поэтому здесь проверяется достижимое сегодня сильное условие:
  отклонение не меняет ни одной ветки состояния (все ссылки идентичны, JSON-снимок
  равен), т.е. движок ничего не списывает. Атомарность rest-эффекта и «не расходуется
  впустую» — оркестрация rewards-005 (E21-предикат уже отдан ей в фильтрах
  `upgradeTargets`/`restOnlyHealing`).
- Причина отказа не дублируется: `upgradeRejection` читает её из reject
  `applyUpgrade` (текст и число предела принадлежат переходу story-001); локальной
  строки-копии в модуле нет (ловится мутацией «кламп вместо reject»).

---

## Dependencies

- Depends on: Story 001; classes-001/003 (уровни классов в реестре, Complete)
- Unlocks: Story 005; rewards-005 (E21 в rest-обработчике)
