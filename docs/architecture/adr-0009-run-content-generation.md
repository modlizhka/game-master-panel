# ADR-0009: Генерация контента забега

## Status

Accepted (валидация gm-engine-specialist 2026-12-09: вердикт BLOCKING закрыт —
блокирующие правки 1–6 учтены в тексте: типизированный скелет стадии A вместо
незаполненного `GeneratedMap`, discriminated union `MapNode` по `kind`,
детерминированный вывод слота/HP/атаки врага из таблиц реестра, единая
семантика Оракула/`seenArtifacts`, guard непустого пула перед каждым
`nextInt(bound)`, точная таблица порядка розыгрышей стадии B)

## Date

2026-12-09

## Engine Compatibility

| Field | Value |
|-------|-------|
| **Engine** | Web-стек как хост (host); генерация — чистый TypeScript в `@gm/engine`, без платформенных API (ADR-0001/0005) |
| **Domain** | Core / Content Generation (Feature-модули `engine/run`, `engine/rewards`) |
| **Knowledge Risk** | LOW — генерация не использует платформенных API; только чистый TS (массивы, discriminated unions), contract-уровень `docs/engine-reference/web/modules/engine-core.md` |
| **References Consulted** | `docs/engine-reference/web/VERSION.md`; `docs/engine-reference/web/modules/engine-core.md`; `docs/engine-reference/web/breaking-changes.md`; `docs/engine-reference/web/deprecated-apis.md`; architecture.md Phases 2/3/4; design/RULES.md §8/§9/§12 |
| **Post-Cutoff APIs Used** | None (нет API сборки/UI; TS 7 дефолты `strict`/`types: []` уже соблюдены конфигурацией пакета) |
| **Verification Required** | Два прогона одного сида дают побитово равный `GeneratedMap`; replay по журналу воспроизводит маршрут; `oracleReveal`/сериализация/рендер не двигают `rng.world`; grep-гард: `Math.random`/`Date`/`performance.now` отсутствуют в `engine/run` и `engine/rewards` |

## ADR Dependencies

| Field | Value |
|-------|-------|
| **Depends On** | ADR-0002 (чистый reducer, замкнутый union), ADR-0006 (мировой RNG-поток, mulberry32/derive/nextInt), ADR-0008 (вариант A: реестр как единственный источник чисел и пулов), ADR-0010 (generateRun ВНУТРИ INIT_RUN — C1; сериализуемость/версионирование RunState) |
| **Enables** | Epic Feature `run-floors-enemies` (содержательные узлы/Оракул), epic Feature `rewards-events` (сундуки/магазин/ивенты/награды), golden-run после Feature-миграции |
| **Blocks** | `/create-epics layer: feature` для run/rewards — истории генерации нельзя писать до принятия схемы контента и протокола розыгрышей |
| **Ordering Note** | Реализация — в Feature-историях; каркас `engine/core/run.ts` (story-002, foundation-replay) остаётся эталоном вызова до миграции. После написания ADR — `/create-control-manifest update` (правило «pending ADR-0009» в control-manifest закрывается). |

## Context

### Problem Statement

Foundation-каркас (`src/engine/src/core/run.ts`) генерирует только скелет маршрута:
типы узлов по §8.1, `revealed:false`, один placeholder pre-roll `nextInt(dice_count)`
на боевой узел. Канон требует, чтобы содержимое узлов «Ивент» и «Бой» **генерировалось
заранее** (§8.1), было **скрыто** до Оракула (§9.4) и **не перегенерировалось** при
просмотре/сохранении/рендере (GDD run-floors-enemies, AC: «повторный просмотр не
изменяет ни одного врага или события»). До определения схемы контента и протокола
потребления мирового RNG Feature-истории не могут ни писаться, ни тестироваться:
любая реализация «на месте» зафиксирует порядки розыгрышей, от которых зависит
воспроизводимость golden-run и replay.

### Constraints

- `@gm/engine` — чистый TypeScript: `Math.random`/`Date`/платформенные API запрещены (ADR-0001/0002); вся случайность — seeded RNG в `RunState.rng` (ADR-0006).
- Генерация выполняется **внутри обработчика `INIT_RUN`** мирового перехода reduce, не отдельным шагом вне reducer и не app-адаптером (ADR-0010, закрытие C1; architecture.md Phase 3 Initialization order п.5).
- Единственный источник содержательного потребления мирового потока при генерации — `nextInt` (rejection sampling, ADR-0006); modulo-bias запрещён.
- Все числа и пулы — data-driven из реестра (`design/registry/entities.yaml` → `src/engine/src/data/registry.ts`, ADR-0008 вариант A, CI-сверка `registry_tables_sync`).
- `GeneratedMap` — часть `RunState`: только JSON-сериализуемые значения; replay побайтов (ADR-0010).
- Смена схемы `map` несовместима с сохранёнными записями v1 → версионирование и отказ по версии (ADR-0010), без молчаливого проигрывания.
- Канон design/RULES.md не редактируется агентами; `[ДОПУЩЕНИЕ]` канона (равномерный выбор из допустимого пула, §9.4 E12/E15) закрепляется здесь и каналом реестра.

### Requirements

- Один детерминированный проход при `INIT_RUN` создаёт весь статический контент забега: маршрут/узлы §8.1, врагов (монстр/разновидность/локация) §8.2–§8.4, типы ивент-узлов §9.4, награды боевых узлов (сундук) §9.1, содержимое Алтаря §9.2, товары Магазина и выдачу Сокровищницы §9.4.
- Пул уникальности артефактов E12/E15: артефакт, встреченный в забеге, не выдаётся повторно ни в одном источнике (сундуки, Алтарь, магазин, Сокровищница, Бродяга, Чёрный рынок).
- Оракул раскрывает `revealed` следующего этажа без новых розыгрышей; повторный просмотр/смена порядка просмотра не меняют содержимое.
- Нестандартные кубики выдаются как награды категории «кость» (§12: Стеклянный/Ледяной/Магмовый/Обсидиановый/Мошенник/Каменный).
- Replay/золотой прогон воспроизводят маршрут по сиду и журналу без побочных источников.
- Изменение реестра (пулы/числа) меняет контент предсказуемо и проверяемо (CI-сверка + детерминизм).

## Decision

**Весь статический контент забега генерируется ОДНИМ детерминированным проходом
внутри обработчика `INIT_RUN` мировым RNG-потоком в фиксированном протоколе
розыгрышей; результат сериализуется в `RunState.map` и более никогда не
перегенерируется.** Никаких скрытых источников случайности: только
`rng.world` через `nextInt` (rejection sampling); `rng.playerRolls` генерацией
не затрагивается (ADR-0006).

### 1. Схема контента (сериализуемая, часть RunState)

`MapNode` становится **discriminated union по `kind`** (strict-тип запрещает
невалидные пары «тип узла ↔ контент»; сужение `node.kind` даёт типизированный
`node.content` без type guards на честное слово). Генерация двухстадийна,
поэтому вводится и **промежуточный тип скелета** `RunSkeleton` — вывод стадии A
(структура мира), в котором наградовые слоты ещё пусты; финальный
`GeneratedMap` производит только стадия B. В `RunState.map` хранится ВСЕГДА
финальный тип: незаполненный скелет в состояние не попадает.

```ts
interface NodeBase {
  readonly id: NodeId;
  readonly floor: number;
  readonly revealed: boolean;   // флаг раскрытия Оракулом/прохождением; контент существует всегда
}

/** Контент боевого/босс-узла (RULES §8.1–§8.4). */
interface EnemyContent {
  readonly monster: MonsterId;        // упорядоченный пул реестра monsters (§8.2; нежить — флаг undead записи)
  readonly variant: EnemyVariantId;   // пул реестра enemy_variants (§8.3) [ДОПУЩЕНИЕ]: разновидность всегда есть — §8.2 «генерируется по трём характеристикам», «без разновидности» в каноне нет
  readonly location: LocationId;      // пул реестра locations (§8.4)
  /** Итоговый максимум HP: enemy_slots[floor][slot].hp с модификатором разновидности (см. §2, вывод A2). */
  readonly maxHp: number;
  /** Число д6 атаки: enemy_slots[floor][slot].dice (§8.2; слот — позиция узла, §2). */
  readonly diceCount: number;
}

/** Предвычисленный сундук боевого/босс-узла (§9.1). Золото — не в контенте: выдача читает таблицу реестра в момент начисления (§7). */
interface ChestContent {
  readonly category: 'die' | 'consumable' | 'artifact';
  readonly itemId: ItemId;            // конкретный предмет категории (реестр items)
}

/** Три варианта Алтаря §9.2; индекс опции фиксирован: 0 = артефакт, 1 = расходник, 2 = кость. null — пул пуст, вариант некликабелен (политика, аналог E21). */
interface AltarContent {
  readonly options: readonly [ItemId | null, ItemId | null, ItemId | null];
}

/** Ивент-узел §9.4. offer в фиксированном порядке категорий [artifact, consumable, die]: магазин — до 3 предметов (пропуск при пустом пуле артефактов), сокровищница — [артефакт?] (0 или 1), остальные ивенты — []. */
interface EventContent {
  readonly event: GeneratedEventKind;
  readonly offer: readonly ItemId[];
}

/** Замкнутый union типов ивентов §9.4 (маппинг на NodeEventKind действий — §6). */
type GeneratedEventKind = 'shop' | 'treasury' | 'oracle' | 'vagrant' | 'market' | 'camp';

/** Типы контента — именованные, переиспользуются в NodeContent и MapNode (без дублирования literal-типов). */
type AltarNodeContent = { readonly altar: AltarContent }
type BattleNodeContent = { readonly enemy: EnemyContent; readonly chest: ChestContent }
type EventNodeContent = { readonly event: EventContent }
type CampfireNodeContent = { readonly campfire: true }

/** Финальный контент узла (то, что лежит в RunState.map). */
type NodeContent = AltarNodeContent | BattleNodeContent | EventNodeContent | CampfireNodeContent

/** Слот боевого узла этажа — ключ таблицы enemy_slots (реестр §8.2); позиция из §8.1, не из RNG. */
type EnemySlot = 'fight1' | 'fight2' | 'boss'

type MapNode = NodeBase &
  | { readonly kind: 'altar';    readonly content: AltarNodeContent }
  | { readonly kind: 'battle';   readonly content: BattleNodeContent }
  | { readonly kind: 'boss';     readonly content: BattleNodeContent }
  | { readonly kind: 'event';    readonly content: EventNodeContent }
  | { readonly kind: 'campfire'; readonly content: CampfireNodeContent };

/** Промежуточный вывод стадии A: run-portion контента; наградовые поля пусты. */
type SkeletonNode = NodeBase &
  | { readonly kind: 'altar';    readonly content: { readonly pending: 'altar' } }
  | { readonly kind: 'battle';   readonly content: { readonly enemy: EnemyContent } }
  | { readonly kind: 'boss';     readonly content: { readonly enemy: EnemyContent } }
  | { readonly kind: 'event';    readonly content: { readonly event: GeneratedEventKind } }
  | { readonly kind: 'campfire'; readonly content: { readonly campfire: true } };

interface RunSkeleton { readonly floors: readonly (readonly SkeletonNode[])[] }
interface GeneratedMap { readonly floors: readonly (readonly MapNode[])[] }  // без изменений
```

Схема остаётся JSON-сериализуемой (числа/строки/массивы/объекты, без
`undefined` — отсутствие товара в offer выражается отсутствием элемента в
упорядоченном массиве категорий, а не `undefined`).

### 2. Протокол розыгрышей (фиксируется этим ADR)

Генерация — чистая функция `(seed, registry)`. Мировой поток:
`derive(seed, SPLIT_WORLD)` (ADR-0006), потребляется **строго в каноническом
порядке**: этажи 1→5, внутри этажа узлы слева направо (§8.1). Порядок
розыгрышей — таблица, а не импровизация имплементера; любое изменение порядка
или состава розыгрышей = ревизия ADR + смена версии схемы + перегенерация
golden-эталона.

**Инвариант непустого пула (контракт ADR-0006 `bound ≥ 1`):** перед КАЖДЫМ
вызовом `nextInt` пул выбора пересчитывается и обязан быть непустым; при длине
0 розыгрыш НЕ выполняется, а применяется skip/null/collapse/reject из таблицы
исчерпания §3. Имплементация не может вызвать `nextInt(pool.length)` с пустым
пулом — это внутреннее нарушение контракта, ловится детерминированным
фикстур-тестом последовательности (см. Validation).

Проход состоит из двух стадий, склеенных в одном обработчике `INIT_RUN`
(мировой поток, выведенный стадией A, продолжается стадией B; скелет стадии A —
тип `RunSkeleton`, финальный `GeneratedMap` даёт стадия B):

**Стадия A — `engine/run` (структура мира: кто и где стоит):**

| Шаг | Узел (по обходу) | Розыгрыши (все `nextInt` по размерам упорядоченных пулов реестра) |
|---|---|---|
| A1 | каркас §8.1 | нет — типы узлов канонические, детерминированы без RNG |
| A2 | battle/boss | монстр (1), разновидность (1), локация (1) — три независимых `nextInt` (GDD run-floors: «независимо выбираются монстр, разновидность и локация») |
| A3 | event | тип ивента (1) — равномерный выбор из 6 пула §9.4 [ДОПУЩЕНИЕ E15, закреплено]; повторы одного вида на разных узлах допустимы (канон не запрещает) |
| A4 | altar / campfire | нет (наполнение — стадия B; кампфаер — без RNG) |

**Вывод слота и характеристик врага (розыгрышей нет, только таблицы):**
`slot` боевого узла определяется его позицией на этаже в каркасе §8.1: первый
узел `kind='battle'` этажа → `fight1`, второй → `fight2`, узел `kind='boss'`
→ `boss` (на этажах §8.1 ровно два боя и один босс). Далее
`hp₀ = enemy_slots[floor][slot].hp`, `diceCount = enemy_slots[floor][slot].dice`
(реестр, ADR-0008). Модификатор разновидности (таблица реестра
`enemy_variant_modifiers`, §7): `armored` → `maxHp = hp₀ × 2`; `bruised` →
`maxHp = hp₀ ÷ floor` — деление на **номер текущего этажа** (целое 1–5 из
каркаса §8.1), не функция округления; дробное значение хранится как есть, без
округления (OPEN_QUESTIONS «Отклонено п.2», GDD run-floors AC); остальные разновидности →
`maxHp = hp₀`. Элементальные бонусы Пылающего/Замороженного и Шипы — боевые
эффекты (порядок §4), в контент узла не входят.

Placeholder pre-roll каркаса (`nextInt(world, dice_count)` на каждый боевой
узел) **удаляется** при миграции: его роль принимают реальные розыгрыши A2/A3.
Сдвиг позиции мирового потока относительно каркаса — ожидаемое расхождение
golden-эталона после Feature-миграции (§Migration, классификация вручную).

**Стадия B — `engine/rewards` (награды и товары):** обход тот же (этажи 1→5,
узлы слева направо; Алтарь этажа 1 обрабатывается первым), поток продолжается
от вывода стадии A. Точная последовательность на узел:

| Шаг | Узел (по обходу) | Розыгрыши и маппинг |
|---|---|---|
| B1 | altar | опции строго по индексам `options[0]=артефакт (1), [1]=расходник (1), [2]=кость (1)`: для каждой категории один `nextInt(|allowed категории|)`; артефактный пул пуст → `options[0]=null`, розыгрыша нет |
| B2 | battle/boss | сундук: категория (1) — равномерная из упорядоченного `[die, consumable, artifact]` [ДОПУЩЕНИЕ E15]; выпала `artifact`, а `allowed` пуст → переброс из `[die, consumable]` (+1 розыгрыш, детерминированно, инвариант непустого пула); затем предмет (1) — равномерный из `allowed` выпавшей категории (не пуст по construction: die/consumable пулы постоянны, артефактный проверен) |
| B3 | event=shop | товары строго по порядку категорий `[artifact, consumable, die]` → `offer` в этом же порядке; артефактный `allowed` пуст → артефакт в offer отсутствует (товаров 2); расходник/кость — по одному `nextInt` |
| B4 | event=treasury | артефакт (1) из `allowed`; пул пуст → `offer=[]` (выдаётся только золото таблицы) |
| B5 | event=oracle/vagrant/market/camp, campfire | нет розыгрышей: Оракул — флаги, Бродяга/Чёрный рынок — рантайм-разрешение §3, Костёр/Лагерь §9.3 — выбор игрока без RNG |

После стадий A+B `INIT_RUN` записывает финальный `map` в `RunState.map`,
итоговый поток — в `RunState.rng.world`; `seenArtifacts` остаётся пустым:
полученных предметов ещё нет, а резервация предъявленного контента выводится
из самого `map` (§3), отдельного хранимого множества резервов нет.

### 3. Пул уникальности артефактов E12/E15 (единственный канал)

Формула допустимости артефакта для ЛЮБОЙ выдачи (генерация или рантайм-действие):

```
allowed(reg, state) = pool_artifacts(reg)            // упорядоченный пул категории 'artifact'
                      − RunState.seenArtifacts       // полученные (приобретённые) артефакты
                      − referenced(map, state)       // артефакты неразоданного контента узлов
referenced(map, state) = { a ∈ ItemId : a встречается в поле itemId/options/offer контента
                           узла, который ещё не выдан (a ∉ seenArtifacts) }
```

- `seenArtifacts` пополняется **reducer'ом только при получении** артефакта
  игроком (покупка, открытие сундука, выигрыш Бродяге, обмен Чёрного рынка,
  выбор Алтаря). Предъявление без получения (Оракул раскрыл следующий этаж,
  товар виден в магазине, вариант Алтаря не выбран) `seenArtifacts` НЕ
  меняет и RNG не двигает — такие артефакты уже исключены слагаемым
  `referenced` (они содержатся в неразоданном контенте `map`). Формула
  покрывает смысл E12 «встречали — больше не найдут» без побочных записей, а
  предикат «Оракул меняет только флаги `revealed`» (§4) остаётся строгим.
- На стадии B `referenced` — накапливаемое локальное множество уже
  размещённых в скелет артефактов (порядок обхода фиксирован, поэтому более
  поздние розыгрыши всегда видят более ранние резервы; отдельного
  «до-состояния» нет). После `INIT_RUN` формула вычисляется из `RunState`
  (map + seenArtifacts) — хранимого множества резервов не существует.
- Рантайм-выдачи (выигрыш Бродяги §9.4, обмен Чёрного рынка, покупка в
  магазине из предвычисленного offer — без нового розыгрыша) делают розыгрыш из
  `allowed(...)` **в момент соответствующего Action** мировым потоком — это
  легальное рантайм-потребление world RNG (ADR-0006 перечисляет Бродягу);
  предвычисленный контент (сундук/магазин/сокровищница/Алтарь) рантайм-розыгрышей
  не требует.
- Исчерпание пула — финальные случаи [ДОПУЩЕНИЕ], фиксируются таблицами реестра:
  - сундук: категория схлопывается к {die, consumable} (строка B2);
  - магазин: артефакт в offer отсутствует (товаров 2);
  - сокровищница: без артефакта, выдаёт только золото таблицы;
  - Алтарь: вариант `null` — некликабелен (политика), выбор другого варианта доступен;
  - Бродяга (ставка-артефакт, пул пуст) → денежная компенсация по таблице
    `shop_prices.artifact` (золотом, величина — только из реестра);
  - Чёрный рынок (артефакты, пул пуст) → сделка нелегальна, reject с русской
    причиной (паттерн Edge Cases GDD rewards-events: недопустимый набор не
    расходует RNG).
- Равномерность выбора — `[ДОПУЩЕНИЕ]` §9.4 E15, закреплено здесь как
  равномерный `nextInt` по упорядоченному пулу; веса — только через новую
  таблицу реестра, не кодом.

### 4. Рантайм-переходы, читающие генерацию (не пишущие)

- **Вход в узел / `oracleReveal`**: только смена флагов `revealed` (Оракул —
  весь следующий этаж §9.4; прохождение — текущий узел). Розыгрышей нет,
  `rng.world` не двигается.
- **Начало боя**: `battle.enemy` конструируется из `content.enemy`
  (hp=maxHp, diceCount — уже итоговые), `battle.location` — из контента;
  розыгрышей нет.
- **Конец боя (победа)**: начисление золота по таблице `reward_gold`
  (обычный/босс) + раскрытие предвычисленного сундука; `content.chest` —
  источник, повторная проверка смерти не дублирует награду (флаг/переход
  фазы — в Feature-реализации).
- **Открытие окна (магазин/сундук/Бродяга-ставка)**: только чтение `map` —
  «открытие окна без действия не продвигает RNG» (AC rewards-events).
- **Кубики как награда**: выдача создаёт `DieInstance` стандартного типа из
  `itemId` контента; счётчики/мутации §12 — ответственность `engine/dice-types`
  (Feature), генерация выдаёт тип, не состояние кубика.

### 5. Границы Feature-модулей (что где живёт)

| Контент/логика | Владелец | Комментарий |
|---|---|---|
| Каркас маршрута §8.1, выбор монстра/разновидности/локации (стадия A), тип ивента (A3), вывод `maxHp`/`diceCount`, `currentNode`, `oracleReveal`, `enemyAttackDice`, `locationEffects` | `engine/run` (стадия A) | архитек.md: run-floors-enemies → engine/run |
| Предвычисление наград (стадия B: опции Алтаря, сундуки, offer магазина/Сокровищницы), начисление золота/предметов, рантайм-разрешение ивентов (Бродяга, Чёрный рынок, Костёр/Лагерь, покупка), пул E12/E15 | `engine/rewards` (стадия B + рантайм) | архитек.md: rewards-events → engine/rewards; владение `seenArtifacts` — уже ADR-0008 |
| Эффекты артефактов, кубиков, расходников | `engine/artifacts` / `engine/dice-types` / `engine/consumables` | потребляют ВЫДАННОЕ, генерацию не касаются |
| Оркестрация стадий A→B | `engine/core/reducer` (обработчик `INIT_RUN`) | композиция в одном переходе; модули не импортируют друг друга ради генерации — новый импорт run→rewards запрещён, порядок задаёт reducer |

Состав 19 типов `Action` не меняется: генерация не вводит новых действий —
`INIT_RUN`/`NODE_ACTION` (payload-виды §6) покрывают контур; изменения union —
только Feature-истории rewards (см. §6 про `treasury`/`camp`).

### 6. Имена ивент-видов: генерация vs действия

`GeneratedEventKind` (схема контента) и `NodeEventKind` (payload действия,
`src/engine/src/core/action.ts`) — разные замкнутые множества; маппинг
фиксируется здесь, чтобы UI/rewards не смешивали их:

| §9.4 ивент | GeneratedEventKind | NodeEventKind (действие) |
|---|---|---|
| Магазин | `shop` | `shop` |
| Сокровищница | `treasury` | **`treasury` — добавить в union** (Feature-история rewards; ADR-0002: новые действия явно в union) |
| Оракул | `oracle` | `oracle` |
| Бродяга | `vagrant` | `vagrant` |
| Чёрный рынок | `market` | `market` |
| Лагерь беженцев | `camp` | **`camp` — добавить** (отдых в Костре и Лагере остаётся общим `rest`; `camp` различает сгенерированный вид узла) |
| Алтарь (не ивент, стартовый узел) | — (kind узла `altar`) | `altar` |

### 7. Реестровые расширения (ADR-0008 вариант A)

Генерация не хардкодит пулы и числа — Feature-data-история добавляет в
`design/registry/entities.yaml` (с перегенерацией `registry.ts`, CI-сверка):

- `generation.pools` (упорядоченные массивы — индексы `nextInt` стабильны):
  - `monsters`: 6 записей (Гомункул/Драугр/Гиганская крыса/Кобра/Амбал/Гоблин),
    поле `undead: boolean` (§8.2/§8.3 [ДОПУЩЕНИЕ]: Гомункул, Драугр);
  - `enemy_variants`: 6 (§8.3: burning/frozen/spiky/armored/ghost/bruised —
    идентификаторы латиницей, EFFECT-семантика — ссылки на существующие
    `entities.*_variant` + новые spiky/armored/bruised);
  - `locations`: 6 (§8.4);
  - `events`: 6 (§9.4, тип A3-розыгрыша);
  - `reward_categories`: [die, consumable, artifact] (порядок B2-розыгрыша категории и B3 offer).
- `generation.tables`: `reward_gold` {monster:10, boss:50} §9.1;
  `altar_gold` 50 §9.2; `treasury_gold` 50 §9.4; `shop_prices`
  {artifact:100, consumable:20, die:50} §9.4 (и канал компенсации Бродяги §3);
  `enemy_variant_modifiers` {armored: ×2, bruised: ÷floor} §8.3 — каждая с
  `derived_from` на раздел канона и `referenced_by` на GDD (как `enemy_slots`).
- Равномерность весов по умолчанию = отсутствие весовой таблицы; при появлении
  тюнинга — новая запись реестра, не код.

### Architecture Diagram

```
INIT_RUN (core/reducer, единственный канал)
  │ validate → createRngStreams(seed)
  ├─ stage A: engine/run.generateRun(seed, reg)
  │     derive(SPLIT_WORLD) → world₀
  │     каркас §8.1 (A1, без RNG)
  │       ─ battle/boss: monster/variant/location (3×nextInt) → EnemyContent
  │       ─ event: GeneratedEventKind (1×nextInt)
  │     → RunSkeleton (sc₁), world₁
  ├─ stage B: engine/rewards.fillRunContent(sc₁, world₁, reg)
  │     обход 1→5, узлы слева направо:
  │       altar: options[0..2] (1–3×nextInt, null при пустом allowed)
  │       battle/boss: chest category+item (2–3×nextInt: категория +
  │                    [переброс при схлопывании B2] + предмет)
  │       event=shop: offer (2–3×nextInt); event=treasury: artifact (0–1)
  │     → GeneratedMap map₂ (финальный content), world₂
  └─ state.map = map₂; state.rng.world = world₂; seenArtifacts=[]; phase='altar'

Дальнейшие переходы (NODE_ACTION/oracleReveal/начало боя/endTurnChain):
  читают map.content; reveal — только флаги; розыгрыши world — легальные
  рантайм-события (атака врага, Бродяга, Чёрный рынок); сундук не розыгрывает
  — он готов в контенте.
Рендер/store/сериализация/Оракул: 0 вызовов generateRun/fillRunContent/nextInt.
```

### Key Interfaces

```ts
// src/engine/src/run/generate.ts — engine/run (Feature, стадия A)
// Вызывается ТОЛЬКО из обработчика INIT_RUN (core/reducer). Чистая.
// Отличие от каркаса: (1) явный reg: Registry вместо модульного импорта
// registry — чистая инъекция для детерминированных тестов альтернативных
// таблиц; (2) типизированный вывод RunSkeleton (наградовые слоты пусты),
// НЕ финальный GeneratedMap (устраняет невалидные незаполненные узлы).
interface SkeletonResult { readonly skeleton: RunSkeleton; readonly world: RngState }
function generateRun(seed: number, reg: Registry): SkeletonResult;

// src/engine/src/rewards/generate.ts — engine/rewards (Feature, стадия B)
// Вызывается ТОЛЬКО из того же обработчика сразу за стадией A. Чистая.
// Принимает скелет + мировой поток стадии A, возвращает финальный
// GeneratedMap (все content заполнены) + продвинутый мировой поток.
interface GenerationResult { readonly map: GeneratedMap; readonly world: RngState }
function fillRunContent(skeleton: RunSkeleton, world: RngState, reg: Registry): GenerationResult;

// src/engine/src/core/state.ts — схема (см. §1 Decision): NodeBase, MapNode
// (discriminated union по kind), SkeletonNode, RunSkeleton, EnemyContent,
// ChestContent, AltarContent, EventContent, GeneratedEventKind, NodeContent;
// Registry — глубокий readonly (ADR-0008), новые поля generation.* (§7).

// Предикат «не перегенерировать» (структурно, не декларацией):
// 1) generateRun/fillRunContent экспортируются, но в ПРОДУКТИВНОМ графе
//    (@gm/engine/src, @gm/app/src) единственный разрешённый импорт/вызов —
//    core/reducer.ts (обработчик INIT_RUN). Static-гард
//    (engine-isolation-scanner-паттерн) сканирует продуктивные модули;
//    тестовые файлы вызывают генераторы напрямую (unit-фикстуры) — это
//    allowlist сканера, не дыра: тесты не входят в рантайм партии.
// 2) reduce(state, NODE_ACTION{oracle}) ≡ state, кроме map.revealed-флагов:
//    rng.world по ссылке не меняется; весь map.content deep-equal;
//    seenArtifacts не двигается (§3 — предъявление не запись).
// 3) serializeRun/deserialize/рендер не добавляют розыгрышей (тест: два прогона
//    одинаковых действий с переставленным порядком просмотров → равные RunState).
```

## Alternatives Considered

### Alternative 1: Lazy-генерация контента при входе в узел
- **Description**: `INIT_RUN` фиксирует только каркас; враг/ивент/награда узла розыгрываются в обработчике входа в узел.
- **Pros**: Меньше в `map`, «свежесть» содержимого.
- **Cons**: Противоречит §8.1 («генерируется заранее») и §9.4: Оракул обязан раскрыть следующий этаж — значит войти в него генерацией, т.е. просмотр становится генерирующим событием; AC run GDD «смена порядка просмотра скрытых узлов не меняет результаты RNG» невыполнима, когда ещё не сгенерированные узел/этаж раскрываются в произвольном порядке.
- **Rejection Reason**: Просмотр/Оракул начали бы перегенерировать и потреблять RNG — прямой конфликт с каноном и architecture.md Phase 3.

### Alternative 2: Генерация app-адаптером (INIT_RUN с готовым map в payload)
- **Description**: App вычисляет контент (например, отдельным движком) и кладёт результат в payload `INIT_RUN`.
- **Pros**: Engine «проще»; контент меняется без релиза движка.
- **Cons**: Второй владелец игрового состояния вне reducer (нарушение ADR-0002); app обязан иметь тот же seeded-RNG и реестр — рассинхрон версий ломает replay/golden-run; union Action перестаёт быть замкнутым по смыслу (payload с игровым состоянием).
- **Rejection Reason**: ADR-0001/0002: вся механика в engine; UI — тонкий клиент.

### Alternative 3: Отдельный RNG-поток для генерации (derive(seed, SPLIT_GEN))
- **Description**: Третий поток `rng.gen`, изолирующий розыгрыши маршрута от мировых событий.
- **Pros**: Изменения генерации не сдвигают позиции мировых рантайм-розыгрышей (атака врага и т.п.) — меньше golden-дивергенций.
- **Cons**: Ломает ментальную модель одного мирового таймлайна (ADR-0006); контент узлов и мировые события перестают быть единой последовательностью world-stream — компаратор равенства режимов и документация усложняются; выигрыш иллюзорен: сам протокол розыгрышей фиксирует позицию, и правки протокола всё равно двигают поток.
- **Rejection Reason**: ADR-0006 закрепил мировой поток именно для генерации маршрута/врагов/наград; третий поток — против существующего контракта без выигрыша в детерминизме.

### Alternative 4: Хранить только seed, контент пересчитывать при загрузке
- **Description**: В `RunState` — `map` без контента; при replay/load контент пересоздаётся из `(seed, версия-кода)`.
- **Pros**: Меньше состояние.
- **Cons**: Записи становятся зависимыми от версии КОДА, а не данных: правка пулов/порядка молча меняет старые сейвы (ADR-0010 требует явных миграций/отказа по версии); «скрытый контент map в RunState» (architecture.md Phase 4) исчезает — UI/replay вынуждены звать генератор, что открывает дверь перегенерации при просмотре.
- **Rejection Reason**: Нарушает сериализуемость/версионируемость и предикат «генерация одна на забег».

## Consequences

### Positive
- Весь забег полностью определён сидом и версией реестра: golden-run/replay/сверка
  спорных партий получают один источник; «повторный просмотр не меняет ничего»
  выполняется структурно (данные уже в состоянии).
- Протокол розыгрышей — таблица в ADR: Feature-истории реализуют порядок
  механически, мутационные тесты ловят сдвиг любой строки.
- E12/E15 закрываются одной формулой `allowed = pool − seen − referenced(undelivered)`
  вместо special-case на каждый источник выдачи.
- Чистая инъекция `reg` в сигнатуры: детерминированные тесты альтернативных
  реестров без патчей модульного импорта.

### Negative
- `map` в `RunState` растёт с 30 узлов × ~6 полями: сериализация/снимки больше
  (десятки КБ → килобайты; вкладка 256 МБ, лимит RunState+journal 10 МБ — без риска).
- Placeholder pre-roll каркаса и схема `MapNode` меняются → golden-эталон
  `golden_run.snapshot.json` после Feature-миграции требует классификации
  расхождения и перегенерации (workflow golden-run, НЕ автообновление).
- `RUN_STATE_VERSION` 1→2 при приземлении схемы: v1-записи отклоняются версионным
  гейтом (ADR-0010), миграция v1→v2 — явная работа будущего (сейчас записей нет).
- Схлопывание исчерпания пула — `[ДОПУЩЕНИЕ]`: при появлении авторского решения
  правится таблицей реестра + ревизией раздела §3 этого ADR.

### Risks
- **Сдвиг протокола «случайно» при рефакторинге** (перестановка stage A/B, лишний
  `nextInt`) → молчаливая дивергенция replay. *Mitigation*: фикстура-реестр +
  золотой fixture «seed → последовательность (этап, узел, bound)» в Feature-тестах;
  golden-run ловит по `map` и `rng.world`.
- **Порядок `Object.keys` Record'ов нестабилен для индексов** → *Mitigation*: пулы —
  только `readonly массивы` (precedent: `damageTypes`), ключи узлов — канонический
  порядок §8.1, не Object.keys.
- **Двойной учёт артефакта (seen + referenced)** при выдаче: выданный артефакт
  остаётся в `content` → *Mitigation*: `referenced` исключает уже полученные
  (`a ∉ seenArtifacts`), формула в §3 точная; тест «сундук → следующий розыгрыш
  не содержит его».
- **Рантайм-выдача ломает предвычисленный контент** (Бродяга забирает артефакт
  из будущего сундука) → невозможно: рантайм-розыгрыш берёт из `allowed` c
  резервацией referenced; инвариант «контент не конфликтует с рантайм-выдачами» —
  регресс-тест.
- **App читает скрытый контент** (спойлер Оракула) → Presentation обязан фильтровать
  по `revealed` (ADR UI-скоуп, ADR-0011); engine не скрывает физически — офлайн-
  панель, доверие локальное; зафиксировано в Risks для UI-ADR.
- **Исчерпание пула 6 артефактов до конца забега** математически возможно
  (15 сундуков + Алтарь + магазин ×N) → *Mitigation*: правила §3; при нехватке
  глубины пула — расширение реестра артефактов (канон), не обход кода.

## GDD Requirements Addressed

| GDD System | Requirement | How This ADR Addresses It |
|------------|-------------|--------------------------|
| run-floors-enemies.md | «Содержимое будущих боёв и событий генерируется заранее через seeded RNG, но скрыто»; Оракул открывает без перегенерации; «независимо выбираются монстр, разновидность и локация»; AC: одинаковый сид → одинаковые карты/врага/HP/атаки; смена порядка просмотра не меняет RNG; AC сериализации/повторного рендера | Протокол §2 (A2: три независимых nextInt), схема §1, флаги revealed + предикат «не перегенерировать» §4/Key Interfaces; всё в RunState → replay |
| rewards-events.md | Overview: «выдаёт заранее определённые награды»; «награда Алтаря, сундука, Сокровищницы или Чёрного рынка фиксируется до раскрытия»; пулы E12/E15 «выдача без повторов из оставшегося пула», равномерный выбор [ДОПУЩЕНИЕ]; «открытие окна без действия не продвигает RNG»; золото 10/50/50, цены магазина | Стадия B (кандидаты сундуков/Алтаря/магазина/Сокровищницы предвычислены), формула `allowed` §3, таблицы реестра §7, §4 «окно = чтение» |
| custom-dice.md | TR-custom-dice: нестандартные кубики — награды/предметы (категория die) | ChestContent.category='die' + кандидаты Алтаря/магазина из пула `items` категории die (§12); выдача инстанса — dice-types, генерация даёт тип |
| artifacts.md | Уникальность артефактов забега (E12), `seenArtifacts` | Единый канал §3; владение seenArtifacts уже ADR-0008 — ADR-0009 уточняет семантику: в `seenArtifacts` только получение, «предъявлен и не получен» исключается слагаемым `referenced` из контента |
| combo-upgrades.md | Костёр/Лагерь: повышение шкалы — выбор игрока, не RNG | `campfire: true` / `camp`-ивент без розыгрышей (§2, конец стадии A/B) |
| ux/master-panel.md | Оракул/свиток карты показывает скрытый контент по флагам | Схема `revealed` + предикат рендера (UI-фильтр, делегирован ADR-0011) |

## Performance Implications

- **CPU**: ~90–110 вызовов `nextInt` (O(1)) на забег при `INIT_RUN`; µs-масштаб,
  бюджет reduce ≤ 5 мс (registry-контракт) не затронут.
- **Memory**: контент 30 узлов (числа/строки) — единицы КБ; вкладка 256 МБ /
  RunState+journal ≤ 10 МБ (ADR-0010) — без давления.
- **Load Time**: replay не генерирует заново — `map` едет в состоянии; нагрузка
  перенесена в сериализацию (пренебрежимо).
- **Network**: none (offline, ADR-0004).

## Migration Plan

1. **Feature-data история**: добавить `generation.*` в `design/registry/entities.yaml`,
   перегенерировать `registry.ts`, обновить `registry_tables_sync`.
2. **Feature-run история**: создать `src/engine/src/run/generate.ts` — перенос каркаса
   из `src/engine/src/core/run.ts` (файл удалить, чистый cut-over без ре-экспорта)
   + стадия A (вывод `RunSkeleton`); обновить композицию в `core/reducer.ts`
   (INIT_RUN: `generateRun` → `fillRunContent`), пути scanner-тестов
   (`tests/integration/engine/init_run.test.ts`: runPath), удалить placeholder
   pre-roll.
3. **Feature-rewards история**: `src/engine/src/rewards/generate.ts` — стадия B
   (скелет → финальный `GeneratedMap`); схема `MapNode` → discriminated union с
   `content` (§1) + `RUN_STATE_VERSION`→2; маппинг `NodeEventKind`
   (+`treasury`, `camp` — payload-union версионируется вместе со схемой,
   round-trip/golden-тесты обязательны).
4. После миграции — перегенерация `tests/integration/engine/golden_run.snapshot.json`
   по workflow golden-run с явной классификацией расхождения (маршрут каркаса →
   полный контент), НЕ автообновлением.
5. До Feature-историй текущий каркас не меняется: ADR документирует целевую схему.

## Validation Criteria

- **Детерминизм**: два прогона `generateRun(seed, reg)+fillRunContent(...)` одного
  сида/реестра дают deep-equal `GeneratedMap` и равные `world`.
- **Replay**: RunRecord (seed + журнал) проигрывается в идентичный `map` с
  контентом; правка порядка `revealed`-просмотров в журнале — тот же контент.
- **Data-driven чувствительность**: мутация фикстуры `reg` (изменение размера
  пула `monsters`, значения `reward_gold`, `dice_count`) меняет контент
  предсказуемо по протоколу §2; удаление розыгрыша A2 из имплементации роняет
  fixture-тест последовательности розыгрышей (мутационная проверка).
- **E12/E15**: регресс-тесты — ни одна выдача (генерация/рантайм) не возвращает
  артефакт из `seen ∪ referenced`; пустой `allowed` ведёт себя по таблице §3;
  «два сундука одного забега не содержат один артефакт».
- **Не перегенерация**: скан call-sites `generateRun|fillRunContent` — только
  `core/reducer.ts` (INIT_RUN); тест `oracleReveal`/`NODE_ACTION{oracle}`:
  `rng.world` та же ссылка, `content` deep-equal, изменились лишь флаги.
- **Guard непустого пула**: фикстурный реестр с уменьшенными пулами (1 артефакт,
  пустой после первой выдачи) — все `nextInt` вызываются только на непустых
  `allowed` (шпион счётчика draws), сундуки схлопываются по §2/B2, Алтарь
  отдаёт `null`-вариант; ни одного вызова `nextInt(bound=0)` (иначе контракт
  ADR-0006 нарушен — тест краснеет).
- **Чистота**: grep-гард `engine/run`, `engine/rewards` — нет `Math.random`,
  `Date`, `performance.now`, DOM/Storage импортов (scanner-тест ADR-0001).

## Related Decisions

- [ADR-0002: Детерминированный reducer](adr-0002-deterministic-reducer.md) — union/reduce, reject-контракт
- [ADR-0006: RNG-потоки](adr-0006-rng-streams.md) — мировой поток, nextInt/rejection sampling, derive/SPLIT
- [ADR-0008: Registry-конфиг](adr-0008-registry-config.md) — вариант A, derived_from/CI-сверка, владение seenArtifacts
- [ADR-0010: Replay и персистентность](adr-0010-replay-persistence.md) — generateRun ВНУТРИ INIT_RUN (C1), версионирование
- [architecture.md](architecture.md) v1.2 — Phase 3 Initialization order, Phase 4 RunState (скрытый контент map), Module Ownership (engine/run, engine/rewards)
- [design/RULES.md](../../design/RULES.md) §3.8, §8, §9, §12 — канон
- [run-floors-enemies.md](../../design/gdd/run-floors-enemies.md), [rewards-events.md](../../design/gdd/rewards-events.md) — GDD-требования
