# Feature ↔ ADR-0009 Documentation Sync — 2026-12-09

## Применено исполнителем (documentation sync, 2026-12-09)

- **Внесено**: 63 позиции (62 строки таблицы спецификации + 1 дополнительная, см. ниже)
  силами 61 edit-операции (соседние строки правились одним заменом) в 16 файлах:
  index.md (5), run-floors-enemies/EPIC.md (3), story-002 (9), story-003 (1),
  story-008 (1), story-011 (2), rewards-events/EPIC.md (4), story-001 (9),
  story-002 (2), story-003 (3), story-004 (6 spec + 1 доп. — закрытие устаревшего
  пункта «если ADR фиксирует pre-generation vs on-demand»: ADR-0009 §2/B1 закрыл его
  в пользу предвычисления), story-005 (3), story-006 (3), story-007 (6), story-008 (2),
  story-009 (3). Файлов в спецификации 17; не тронут `run-floors-enemies/story-006-volcano-iceberg.md`
  (см. next bullet). В шапке спецификации значится «58 правок» — это ошибка подсчёта
  аудитора: строк в таблице 62.
- **already-consistent / неприменимо**: 1 — `run-floors-enemies/story-006-volcano-iceberg.md`
  (позиция «L46 `tables.locations` → `generation.pools.locations`»): ссылки на
  `tables.locations` в файле нет; L45 описывает runtime-чтение `state.battle.location`,
  что консистентно ADR-0009 §4 (BattleState.location заполняется из контента при начале боя).
- **Пропущено из-за in-flight (не трогано)**:
  - `run-floors-enemies/story-001-enemy-generation.md` + строка 001 в run EPIC Stories —
    файл принадлежит ImplRun001EnemyGen; позиции E-2 (L16 «параллельная запись»,
    L29–32/L102 `tables.monsters/variants/locations`, L54 «обновить story по финальному ADR»,
    L55 «локация — BattleState.location») НЕ применены — передать implementer'у
    ДО записи design/registry/entities.yaml.
  - `combo-upgrades/**` (story-001 ImplCombo001Scales) — правок класса «а» в спецификации нет, файлы не тронуты.
- **Оставшиеся расхождения вне спецификации (не правил, фиксирую)**:
  - `production/epics/index.md:30` — «Data-driven prerequisite Feature»: имена
    `tables.monsters/variants/locations (run-001)`, `tables.economy (rewards-001)`
    устарели относительно ADR-0009 §7 (`generation.pools.*`, `generation.tables`).
  - `production/epics/rewards-events/story-007-treasury.md:45` — «economy.reward_gold»,
    ключи «normal/boss» (канон §7: `generation.tables.reward_gold`, ключи monster/boss).
- **Эскалации остаются открытыми**: E-1 (rewards-009 AC-2 / GDD «заранее сгенерированная
  награда» vs ADR-0009 §3 — рантайм-розыгрыш Чёрного рынка; AC-2 не правился),
  E-2 (run-001, см. выше), E-3 (run-002 AC-4 — терминальный исход не определён ADR/Phase;
  ложный указатель снят, решение остаётся за story по ADR-0002),
  E-4 (control-manifest.md:101 «pending ADR-0009» — вне зоны, `/create-control-manifest update`),
  E-5 (foundation-replay 002/005 «ADR-0009 pending» — историческая Complete-запись, вне scope).
- **Проверки исполнителя**: см. ниже в разделе «Тесты» (заменяет ожидание аудитора).

## Тесты (фактический прогон исполнителя)
- `node tests/agents/validate.mjs` — **PASS** (217/217: agents 56, skills 80, commands 80,
  cross-refs 1; coverage 100%).
- `npm run test:game` — **первый прогон: 2 failed files / 3 failed tests, 1464 passed (1467)** —
  обе красные точки в `tests/unit/engine/registry_hardcode_guard.test.ts` (AC-2, AC-3):
  скан продуктовых источников нашёл хардкод `0` в `src/engine/src/run/generate-enemy.ts:100`
  — файл пишется параллельно агентом ImplRun001EnemyGen (моя правка — только markdown,
  к падению отношения не имеет). **Второй прогон того же набора: 57/57 files passed**
  (состояние дерева на момент прогона уже чисто) — расхождение гонки записи/скана, не чинилось.
- Итого baseline Feature-синхронизации: test:game зелёный при неизменном markdown-проходе;
  число тестов 1467 > 1430 — прирост из параллельных implementer-историй (run-001/combo-001).

## Отчёт аудитора (спецификация правок, read-only сверочный проход)

**Scope**: 59 документов — 52 Feature-истории (combo-upgrades 5, run-floors-enemies 11,
rewards-events 10, artifacts 8, consumables 8, custom-dice 10) + 6 EPIC.md + production/epics/index.md.
**Канон**: docs/architecture/adr-0009-run-content-generation.md (Accepted 2026-12-09),
architecture.md v1.3, control-manifest.md 2026-11-20, tr-registry.yaml v1, registry/architecture.yaml.

## Верификация до правок
- Manifest Version 2026-11-20: 52/52.
- Blocked в Feature-историях: 0.
- ADR-файлы 0002/0006/0007/0008/0009/0010: все существуют; ADR-0011 только как "Presentation DEFERRED" вне Governing ADRs.
- TR-ID: 50/50 существуют и active в tr-registry.yaml; superseded/отсутствующих нет — ID не менялись.
- Каналы множителей §4: combo-upgrades адресует tables.upgrade_multipliers только как шкалу §7 (не как канал §4);
  damage-order уже на tables.damage_multipliers — расхождений нет.
- Реестр: секции `generation.*` пока НЕТ; src/engine/src/run/ не создан (implementer run-001 в работе).

## Таблица правок (класс а — формулировочная синхронизация к финальному ADR)
| Файл:строка | Класс | Действие |
|---|---|---|
| index.md:27 | а | "дописывается параллельно" → "Accepted 2026-12-09 (путь)" |
| index.md:38 | а | то же |
| index.md:5 | а | architecture.md v1.2 → v1.3 |
| index.md:32 | а | эскалация "пустой пул Сокровищница/Бродяга" → закрыта ADR-0009 §3 |
| index.md Next Step | а | строка о проходе feature-adr-sync |
| run-floors-enemies/EPIC.md:23-25 | а | pre-roll → стадии A/B, RunSkeleton→GeneratedMap, pre-roll удаляется |
| run-floors-enemies/EPIC.md:34 | а | tables.monsters/variants/locations → generation.pools.* (ADR §7) |
| run-floors-enemies/EPIC.md:35 | а | ADR-0009 Accepted (без "параллельно"); протокол §2 |
| run-floors-enemies/story-002:16 | а | ADR-0009 Accepted финальный |
| run-floors-enemies/story-002:17 | а | generateRun(seed) → generateRun(seed, reg)→RunSkeleton + fillRunContent |
| run-floors-enemies/story-002:20 | а | pre-roll как placeholder → удаляется при миграции |
| run-floors-enemies/story-002:33 | а | AC-1: rewardRef → chest: ChestContent |
| run-floors-enemies/story-002:38 | а | AC-6: миграция v1→v2, отказ по версии (ADR Consequences) |
| run-floors-enemies/story-002:46 | а | content?: draft → discriminated union по kind, content обязателен, location в EnemyContent |
| run-floors-enemies/story-002:49 | а | снят ложный указатель "решить по ADR-0009" (терминальный исход не в scope ADR) |
| run-floors-enemies/story-002:50 | а | bump RUN_STATE_VERSION 1→2, без достройки blank-content |
| run-floors-enemies/story-002:100 | а | QA AC-6: отказ по версии вместо достройки |
| run-floors-enemies/story-003:16 | а | ADR-0009 Accepted финальный |
| run-floors-enemies/story-011:17 | а | generateRun → +fillRunContent (ADR §2) |
| run-floors-enemies/story-011:28 | а | бюджет reduce: µs, ~90-110 nextInt |
| run-floors-enemies/story-006:46 | а | tables.locations → generation.pools.locations |
| run-floors-enemies/story-008:46 | а | tables.locations → generation.pools.locations |
| rewards-events/EPIC.md:33 | а | tables.economy → generation.tables.* |
| rewards-events/EPIC.md:34 | а | ADR-0009 Accepted финальный; Decision Summary → стадия B |
| rewards-events/EPIC.md:108 | а | QA-примечание: generation.tables |
| rewards-events/EPIC.md DoD | а | пулы — формула allowed §3 |
| rewards-events/story-001:16 | а | ADR-0009 Accepted финальный |
| rewards-events/story-001:22-29 | а | tables.economy → generation.tables (reward_gold ключи monster/boss) |
| rewards-events/story-001 AC-1 | а | предикат + referenced; переброс категории B2 |
| rewards-events/story-001 AC-2 | а | generation.tables.reward_gold; seenArtifacts только при получении |
| rewards-events/story-001 AC-4 | а | registry-имя |
| rewards-events/story-001 AC-5 | а | единый предикат allowed §3 (+Бродяга, Чёрный рынок) |
| rewards-events/story-001:54 | а | порядок розыгрышей = таблица §2, guard непустого пула |
| rewards-events/story-001 QA:84,94 | а | registry-имя |
| rewards-events/story-002:45 | а | источник = content.chest (ADR §4); канал — Feature |
| rewards-events/story-002 QA:88 | а | generation.tables.reward_gold |
| rewards-events/story-003:20 | а | NodeEventKind +treasury +camp (ADR §6) |
| rewards-events/story-003:46 | а | порядок §2 (A3/B3/B4) |
| rewards-events/story-003 AC-1 | а | GeneratedEventKind маппинг §6 |
| rewards-events/story-004:17 | а | options предвычислены стадией B; altar_gold имя |
| rewards-events/story-004 AC-1 | а | предмет из options, null для пустой опции |
| rewards-events/story-004 AC-3 | а | фиксация в map при INIT_RUN, без рантайм-розыгрыша |
| rewards-events/story-004 AC-4 | а | null-опция некликабельна (политика §1/§3) |
| rewards-events/story-004:45 | а | розыгрыш заменён выдачей options[i] |
| rewards-events/story-004:46 | а | факт: POLICY_LEGAL_PHASES.NODE_ACTION=['node'] (policy.ts:147) → расширить 'altar' |
| rewards-events/story-005:20 | а | rest_heal_fraction → generation.tables |
| rewards-events/story-005:44 | а | Лагерь: NodeEventKind 'camp' (ADR §6) |
| rewards-events/story-005 AC-5 | а | Костёр/Лагерь без розыгрышей (B5) |
| rewards-events/story-006:17 | а | shop_prices/shop_limit_each → generation.tables |
| rewards-events/story-006 AC-1 | а | registry-имя |
| rewards-events/story-006 AC-5 | а | пустой allowed → артефакта в offer нет (B3) |
| rewards-events/story-007:16 | а | ADR-0009 Accepted финальный |
| rewards-events/story-007:17 | а | treasury_gold имя; пустой allowed → только золото |
| rewards-events/story-007 AC-4 | а | ЭСКАЛАЦИЯ СНЯТА: offer=[] + только золото (ADR §3) |
| rewards-events/story-007:46 | а | то же в Implementation Notes |
| rewards-events/story-007 QA AC-1/AC-4 | а | имя таблицы; поведение по ADR вместо awaiting-escalation |
| rewards-events/story-008:45 | а | отдельного потока на кубик нет (ADR §3) |
| rewards-events/story-008 QA AC-3 | а | пустой пул → компенсация shop_prices.artifact |
| rewards-events/story-009 AC-4 | а | пул пуст → сделка нелегальна, reject, RNG цел |
| rewards-events/story-009:45 | а | розыгрыш из allowed в момент Action + метка эскалации E-1 |
| rewards-events/story-009:110 | а | зависимость → ADR §3 + E-1 |

Итого: 58 правок класса «а» в 17 файлах.

## Эскалации
E-1 (канон) rewards-009 AC-2 / GDD "заранее сгенерированная награда" vs ADR-0009 §3 (Чёрный рынок —
рантайм-розыгрыш из allowed). AC-2 НЕ правился.
E-2 (критично) run-floors-enemies/story-001 — файл в работе у ImplRun001EnemyGen: tables.monsters/variants/locations
→ generation.pools.monsters/enemy_variants/locations (ADR §7); location принадлежит EnemyContent, не BattleState.
Правка не внесена — передать implementer'у ДО записи design/registry/entities.yaml.
E-3 (мелкий) run-002 AC-4: терминальный исход успеха не определён ни ADR-0009, ни Phase (state.ts:67).
E-4 control-manifest.md:101 "pending ADR-0009" — закрывается /create-control-manifest update (манифест не правился).
E-5 foundation-replay/story-002,005 — "ADR-0009 pending" в Complete-истории Foundation; вне scope Feature-прохода.

## Код и реестр
Агент не изменил ни одного файла в src/engine и design/registry.

## Тесты
node tests/agents/validate.mjs и npm run test:game — НЕ выполнялись (у агента нет shell/write).
Ожидание: 1430/1430 зелёных, typecheck чисто, validate.mjs PASS, golden md5 22ba5cdd неизменен.
Если краснота — вероятная причина: параллельная работа ImplCombo001Scales (src/engine/src/upgrades/*,
production/epics/combo-upgrades/story-001*) и ImplRun001EnemyGen (src/engine/src/run/*,
design/registry/entities.yaml, registry.ts, registry_tables_sync.test.ts). Не чинить.
