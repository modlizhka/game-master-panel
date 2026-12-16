# Панель гейм-мастера — Master Architecture

## Document Status

- Version: 1.3 (ревизия 2026-12-09: ADR-0009 Accepted — генерация контента забега;
  сигнатуры generateRun/fillRunContent синхронизированы; закрытие pending 0009)
- Last Updated: 2026-12-09
- Engine: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8,
  Vitest 5.1.0, Playwright 1.65.1 (исключение из /setup-engine, ADR-0005)
- Review mode: lean
- GDDs Covered: dice-scoring, turn-machine, damage-order, classes-enchantments,
  combo-upgrades, run-floors-enemies, rewards-events, artifacts, consumables,
  custom-dice (+ UX master-panel)
- ADRs Referenced: ADR-0001…0010 (Accepted; ревизии 2026-11-20: 0002 — union/окно
  оценки, 0006 — PRNG-контракт/компаратор, 0007 — интерфейсы урона, 0010 —
  журнал/replay/сид; ADR-0009 — генерация контента забега, Accepted 2026-12-09);
  ADR-0011 (UI) — pending
- Technical Requirements Baseline: [tr-baseline-2026-11-16.md](tr-baseline-2026-11-16.md) (120 TR);
  ID зарегистрированы в [tr-registry.yaml](tr-registry.yaml)
- Traceability: [architecture-traceability.md](architecture-traceability.md) (120 ✅ / 0 ⚠️ / 0 ❌, 0 Foundation gaps);
  отчёт [architecture-review-2026-11-19.md](architecture-review-2026-11-19.md) (CONCERNS → blocking-конфликты закрыты 2026-11-20)
- Technical Director Sign-Off: 2026-11-16 — APPROVE (условие выполнено:
  Foundation/Core ADR-0006/0007/0008/0010 + ревизия ADR-0002 написаны и Accepted;
  control-manifest.md сгенерирован; traceability 0 Foundation gaps)
- Lead Programmer Feasibility: skipped (lean mode)

## Engine Knowledge Gap Summary

Пост-cutoff мажоры (engine-reference/web/): HIGH — TypeScript 7 (нативный
компилятор, нет программного API до 7.1, дефолты `types: []`/`rootDir`, удалены
`es5`/`node10`/`baseUrl`), Vite 8 (Rolldown/Oxc, единый CJS interop, объектный
`manualChunks` удалён), Vitest 5 (`clearMocks`, `vi.mock` top-level, peer `vite`).
MEDIUM — React 19.2/19.3, TS 6, Vite 7, Vitest 4. LOW — Zustand 5.1, Playwright 1.65.

Игровая механика — чистый TypeScript без платформенных API (LOW risk). HIGH/MEDIUM
домены затрагивают сборку/тест-инфраструктуру (все системы) и UI-представление
(React 19.3). Архитектурные решения сверяются с engine-reference/web/modules/.

## System Layer Map

Стандартные игровые слои адаптированы под web/TS (ADR-0001/0003): Feature и Core
слои реализуются внутри чистого `@gm/engine`; Presentation — `@gm/app`;
Foundation — инфраструктура движка и адаптеры; Platform — браузер/сборка.

```
┌──────────────────────────────────────────────────────────────────┐
│ PLATFORM LAYER                                                    │
│  Browser DOM, Vite 8 dev/build, npm workspaces, TS 7, Vitest 5,   │
│  Playwright 1.65, localStorage/JSON export (вне reducer)          │
├──────────────────────────────────────────────────────────────────┤
│ PRESENTATION LAYER  (@gm/app: React 19 + Zustand)                 │
│  боевой экран (враги верх / поле центр / партия низ), сумка,      │
│  свиток карты, иконки игроков, ховер-модалки, погода/палитра поля,│
│  физический/виртуальный ввод, журнал, экран поражения, init-экран,│
│  Zustand-адаптер dispatch(Action), data-testid, window.__GAME__   │
├──────────────────────────────────────────────────────────────────┤
│ FEATURE LAYER  (@gm/engine)                                       │
│  rewards-events (узлы/ивенты/пулы уникальности), artifacts        │
│  (Латы/Часы/Карандаш/Удочка/Крестик/Нумератор), consumables       │
│  (Кофе/Дротик/Пончик/Жвачка/Пиво/Кетамин), custom-dice            │
│  (Стеклянный/Ледяной/Магмовый/Обсидиановый/Мошенник/Каменный),    │
│  combo-upgrades (7 шкал), run-floors-enemies (маршрут/враги/      │
│  разновидности/локации/история врага)                             │
├──────────────────────────────────────────────────────────────────┤
│ CORE LAYER  (@gm/engine)                                          │
│  turn-machine (машина хода/обязательства/конец хода/инициатива),  │
│  dice-scoring (score_roll/разбивка/GM_OVERRIDE/зачётность),       │
│  damage-order (compute_damage/порядок групп/типы/фильтры/         │
│  самоурон нежити/журнал урона), classes-enchantments              │
│  (Рыцарь/Маг/зачарования/тик Поджигания)                          │
├──────────────────────────────────────────────────────────────────┤
│ FOUNDATION LAYER  (@gm/engine + адаптеры)                         │
│  reducer (reduce(state, action)), замкнутый union Action,         │
│  RunState (сериализуемое состояние), seeded RNG (потоки),         │
│  игровой журнал (русские строки), rollPolicy/предикаты,           │
│  replay (версия+сид+журнал Action), save/load адаптер,            │
│  реестр entities.yaml → data-driven конфиг                        │
└──────────────────────────────────────────────────────────────────┘
```

### Назначение систем по слоям

| Система (GDD) | Слой | Модуль | Владеет исключительно |
|---|---|---|---|
| turn-machine | Core | `engine/turn` | фаза хода, обязательства, конец хода, инициатива, очередь Кофе |
| dice-scoring | Core | `engine/scoring` | score_roll, разбивка банка, зачётность, предикат GM_OVERRIDE |
| damage-order | Core | `engine/damage` | compute_damage, порядок групп, типы, фильтры, журнал урона |
| classes-enchantments | Core | `engine/classes` | способности Рыцаря/Мага, зачарования костей, тик Поджигания |
| combo-upgrades | Feature | `engine/upgrades` | 7 шкал прокачки (общие), поэкземплярные множители |
| run-floors-enemies | Feature | `engine/run` | маршрут/узлы, генерация врагов/локаций, история д6 врага, затопление |
| rewards-events | Feature | `engine/rewards` | выдача наград, ивенты (Бродяга/Чёрный рынок/магазин/отдых), пул уникальности артефактов |
| artifacts | Feature | `engine/artifacts` | эффекты артефактов, заряды за бой, пересчёт Лат |
| consumables | Feature | `engine/consumables` | эффекты расходников, флаги Пива/Кетамина, дебафф «В говно» |
| custom-dice | Feature | `engine/dice-types` | типы кубиков, счётчики/мутации/выведение, восполнение руки |
| UX master-panel | Presentation | `app/*` | отображение состояния, ввод, dispatch(Action), ховер-модалки, layout |
| reducer/Action/RunState/RNG/replay | Foundation | `engine/core` | единственный переход состояния, замкнутый контракт, детерминизм |
| save/load, dev-хук | Foundation | `app/adapters` | персистентность вне reducer, window.__GAME__ (dev) |
| Vite/TS/Vitest/Playwright/browser | Platform | конфиги/инфра | сборка, тесты, DOM-окружение |

### Engine awareness (Core/Foundation)

Core и Foundation — чистый TypeScript, платформенных API нет → LOW risk.
Зависимости от HIGH/MEDIUM доменов только в Platform (Vite 8/Vitest 5/TS 7
конфигурация) и Presentation (React 19.3). Решения по конфигурации сверяются с
`engine-reference/web/modules/{typescript,vite,vitest,react}.md`; API Zustand 5.1
и Playwright 1.65 — LOW, по `modules/{zustand,playwright}.md`.

## Module Ownership

Правило: каждый модуль единолично владеет своими данными; другие модули читают
через публичный контракт и изменяют только через `Action`/reducer. Прямых мутаций
чужого состояния нет (ADR-0001/0002). «Engine APIs» для web/TS — внутренние
контракты движка и стандартные возможности языка; платформенные API запрещены
внутри `@gm/engine`.

### Foundation Layer

| Модуль | Owns | Exposes | Consumes | Engine APIs / риск |
|---|---|---|---|---|
| `engine/core/reducer` | единственный переход `reduce(state, action)`; диспетчеризация union | `reduce`, тип `Transition` | все Core/Feature модули (обработчики действий) | чистый TS, LOW |
| `engine/core/action` | замкнутый discriminated union `Action` | тип `Action`, конструкторы/guards | reducer, UI dispatch | TS discriminated unions, LOW |
| `engine/core/state` | схема `RunState` (сериализуемая), версия состояния | тип `RunState`, `createInitialState`, миграции версий | все модули движка | чистый TS, LOW |
| `engine/core/rng` | seeded RNG, **раздельные потоки** (мировой / броски игрока) | `nextFloat/nextInt(stream)`, состояние потока в RunState | scoring, run, rewards, damage (раскол), consumables (дротик) | детерминированный PRNG mulberry32 (закреплён ADR-0006, ревизия 2026-11-20), LOW |
| `engine/core/journal` | игровой журнал (русские строки), события | `appendEvent`, тип `GameEvent`, чтение журнала | damage, turn, rewards, classes | чистый TS, LOW |
| `engine/core/policy` | `rollPolicy`, предикаты легальности/предложений (Удочка E23, Часы E8) | `rollPolicy(state)`, `legalActions(state)`, `suggestions(state)` | turn, scoring, artifacts, UI | чистый TS, LOW |
| `engine/core/replay` | запись забега (версия+сид+журнал Action), экспорт/импорт | `serializeRun`, `replay(actions)`, проверка версии | state, journal, reducer | JSON, LOW |
| `engine/data/registry` | data-driven конфиг из entities.yaml (константы, предметы, шкалы) | типизированный `Registry` (dice_count, base_lock_limit, obsidian_split_multiplier, damage_types, …) | все модули | статический импорт/генерация из YAML, LOW |
| `app/adapters/persistence` | save/load вне reducer (localStorage/JSON) | `saveRun`, `loadRun` | replay, state | browser Storage (только app), LOW |
| `app/adapters/devhook` | `window.__GAME__` (dev-only) | getState/getRejected/dispatch | store, reducer | import.meta.env.DEV (Vite 8), MEDIUM |

### Core Layer

| Модуль | Owns | Exposes | Consumes | Engine APIs / риск |
|---|---|---|---|---|
| `engine/turn` | фаза хода, активный персонаж, инициатива, очередь Кофе, обязательства, атомарная цепочка конца хода | обработчики ROLL/ENTER_FACES/RECORD/REROLL/LOCK, `advanceTurn`, `endTurnChain` | scoring, damage, classes, run, artifacts, consumables, policy, rng | чистый TS, LOW |
| `engine/scoring` | `score_roll`, разбивка банка (экземпляры), зачётность, предикат GM_OVERRIDE | `scoreRoll(faces)`, `validateBreakdown`, `applyOverride` | registry (dice_count), rng (виртуальные грани через turn) | чистый TS, LOW |
| `engine/damage` | `compute_damage`, порядок групп (пассивные→временные→ситуативные), типы, фильтры, самоурон нежити, журнал урона | `computeDamage(ctx)`, `applyDamage`, `previewDamage` | registry (damage_types, ghost_threshold), upgrades, artifacts, consumables, dice-types, classes, journal | чистый TS, LOW |
| `engine/classes` | способности Рыцаря/Мага, зачарования костей (поле кости + Маг-владелец), тик Поджигания | `knightInstant`, `applyEnchantment`, `tickBurn`, `bloodMagicTarget` | scoring, damage, dice-types, run (локация), rng | чистый TS, LOW |

### Feature Layer

| Модуль | Owns | Exposes | Consumes | Engine APIs / риск |
|---|---|---|---|---|
| `engine/upgrades` | 7 шкал прокачки (общие), поэкземплярные множители | `upgradeLevel(combo)`, `multiplier(combo)`, `applyUpgrade` | registry (§7 таблица), damage | чистый TS, LOW |
| `engine/run` | маршрут/узлы, генерация врагов/разновидностей/локаций (стадия A → `RunSkeleton`), история д6 врага, затопление/таяние, Оракул (только флаги) | `generateRun(seed, reg)` → `RunSkeleton`, `currentNode`, `enemyAttackDice`, `locationEffects`, `oracleReveal` | rng (мировой поток), registry, state | чистый TS, LOW (ADR-0009) |
| `engine/rewards` | выдача наград, предвычисление наградового контента (стадия B), ивенты (Бродяга/Чёрный рынок/магазин/Костёр/Лагерь/Сокровищница/Оракул), пул уникальности артефактов E12/E15 | `fillRunContent(skeleton, world, reg)` → `GeneratedMap`, `resolveNode`, `vagrantDuel`, `blackMarket`, `shopBuy`, `rest`, `grantReward` | rng, run (через state), registry, artifacts/consumables/dice-types (владельцы), upgrades | чистый TS, LOW (ADR-0009) |
| `engine/artifacts` | эффекты артефактов, заряды за бой, пересчёт Лат | `armorBonus`, `clockReroll`, `pencilLock`, `fishingRod`, `crossSelfDamage`, `numerator` | state (заряды/владельцы), damage, turn, run (история врага), dice-types | чистый TS, LOW |
| `engine/consumables` | эффекты расходников, флаги Пива/Кетамина (per-персонаж/этаж), дебафф «В говно», очередь Кофе | `useConsumable`, `beerActive`, `ketamineGuard`, `coffeeQueue` | state, damage, turn, dice-types (Жвачка), rng (Дротик) | чистый TS, LOW |
| `engine/dice-types` | типы кубиков, счётчики Ледяного, мутации (Магмовый→Обсидиановый), выведение/восполнение, Мошенник | `dieInstance`, `iceCounter`, `magmaTransform`, `obsidianSplit`, `cheatFace`, `refillHand` | scoring, damage, rng (раскол), run (Вулкан/Болото), state | чистый TS, LOW |

### Presentation Layer

| Модуль | Owns | Exposes | Consumes | Engine APIs / риск |
|---|---|---|---|---|
| `app/store` | Zustand-store (адаптер, не владелец игрового состояния) | `useGameStore`, селекторы, `dispatch` | engine reduce/policy/state | Zustand 5.1 `create`/`useShallow`, LOW |
| `app/screens/battle` | боевой экран (враги/поле/партия), ввод, журнал | компоненты, data-testid | store, policy (rollPolicy/legalActions/suggestions) | React 19.3, MEDIUM |
| `app/screens/init` | init-экран (игроки→классы→сид→инициатива) | компоненты | store, engine createInitialState | React 19.3, MEDIUM |
| `app/screens/defeat` | экран поражения + новый забег | компоненты | store | React 19.3, MEDIUM |
| `app/components/*` | сумка, свиток карты, иконки, ховер-модалки, карточки, панель врага, зоны («В Болоте», заряды) | компоненты | store, registry (описания предметов) | React 19.3, MEDIUM |
| `app/theme` | палитра/погода поля по локации, деревянный стол, векторная графика | CSS-токены, SVG-ассеты | run (локация), art-direction | CSS/SVG, LOW |

### ASCII dependency diagram

```
                    ┌─────────────────────────────┐
                    │  @gm/app (Presentation)      │
                    │  screens/components/theme    │
                    │  store (Zustand adapter)     │
                    └──────────────┬──────────────┘
                          dispatch(Action) │ getState/policy
                    ┌──────────────▼──────────────┐
                    │  engine/core (Foundation)    │
                    │  reducer · Action · RunState │
                    │  rng(streams) · journal      │
                    │  policy · replay · registry  │
                    └──┬───────────────────────┬──┘
              handlers │                       │ reads
        ┌──────────────▼─────────┐   ┌─────────▼──────────────┐
        │ Core: turn · scoring · │◄──►│ Feature: upgrades · run│
        │ damage · classes       │   │ rewards · artifacts ·  │
        └────────────────────────┘   │ consumables · dice-types│
                                     └────────────────────────┘
   app/adapters (persistence, devhook) ── вне reducer, только app
```

Все стрелки Core↔Feature — через состояние RunState и обработчики reducer,
не прямые вызовы с мутацией. Платформенные API (Storage, DOM) — только в app.

## Data Flow

Все изменения состояния — синхронный чистый вызов `reduce(state, action)` внутри
движка. UI не вызывает Core/Feature модули напрямую: только `dispatch(Action)`.
Потоки RNG разделены: **мировой** (генерация маршрута/врагов/наград, атака врага,
Шипы, раскол Обсидианового, Дротик, Бродяга) и **поток бросков игрока** (виртуальные
ROLL/REROLL). Физический ENTER_FACES не потребляет мировой поток → итог партии не
зависит от режима костей (вопрос 26, TR-ux-020).

### 1. Frame update path (ход игрока)

```
UI (клик/клавиши) ──dispatch(Action)──> store ──> reduce(state, action)
  ROLL / ENTER_FACES (принятие броска → фаза «принят, не оценён»):
    turn: rollPolicy(state) → состав броска (без Каменного в перебросе)
    scoring: грани (RNG-поток игрока для ROLL | явные для ENTER_FACES) → таблица
    окно до оценки: ENCHANT (Маг) / GM_OVERRIDE / FISHING_ROD / CHEAT_FACE;
      замена грани инвалидирует GM_OVERRIDE → авто-разбивка новых граней (ADR-0002)
  EVALUATE_ROLL (триггер оценки, закрывает окно → суб-порядок §3.2, ADR-0007):
    classes: окно Мага уже наложено (Оледенение — урон сразу при наложении)
    scoring: scoreRoll → экземпляры/зачётность → банк
    damage: Стеклянный/Обсидиановый (E4: урон→банк→разрушение/раскол, мировой RNG),
            мгновенный Рыцарь (E6, после всех модификаторов), тик Поджигания (R8)
    turn: проверка сгорания → классификация обязательства (§3.3)
  RECORD:
    damage: computeDamage(банк, шкалы, контекст) → урон врагу (журнал)
    turn: обнуление банка/закрепа, сброс стола (кроме Каменного) → endTurnChain
  endTurnChain (атомарно, §3.7):
    run: атака врага (RNG мировой | ENTER_ENEMY_FACES при auto-rolls off; пропуск при HP≤0 R6)
         → applyIncomingDamage {state, dealt} (Кетамин ÷2, вопрос 27) → самоурон нежити (E5 из dealt) + Шипы
    run: Проклятый дом (лечение при HP>0) → проверка партии → проверка врага
         → инициатива (очередь Кофе E17) → Болото (затопление после шага 7)
    run/dice-types: восполнение руки в начале следующего хода (E1)
  → новый RunState → store → React render (доступность из состояния, TR-ux-021)
```

Данные: `Action` → `RunState` (иммутабельный переход). Producer — UI; consumer —
reducer; результат — новый снимок состояния. Синхронно, без потоков/таймеров UI.

### 2. Event/signal path (коммуникация без связности)

Отдельной event-шины нет: межсистемная коммуникация — через **состояние RunState**
и **журнал событий**. Core/Feature модули читают контекст из state и пишут результат
в state/journal в рамках одного reduce. Журнал (`engine/core/journal`) — единственный
канал «событий» для UI: русские строки урона/эффектов/атак/отказов, включая обнулённые
фильтром события с причиной (TR-damage-order-012). UI подписан на store селекторами;
`aria-live` объявляет смену героя/сгорание. Отклонённое действие возвращает
`rejected: string` (русская причина) без изменения state/RNG (TR-turn-machine-015).

### 3. Save/load path (replay)

```
save: app/adapters/persistence ──serializeRun──> { version, seed, actions[] } → JSON
      (вне reducer; reducer не знает о Storage)
load: JSON ──replay──> createInitialState(version) → INIT_RUN (seed материализован, generateRun → fillRunContent внутри)
      → последовательный reduce(state, action) для каждого принятого Action
      → инкрементальное сравнение (хеш-цепочка журнала + ветви RunState), без массива снимков
      несовместимая версия → отказ, не молчаливое проигрывание (TR-ux-018, ADR-0010)
```

Владелец сериализации — `engine/core/replay`; персистентность (Storage/файл) —
`app/adapters/persistence`. RNG внутри RunState → replay детерминирован. Сид
фиксируется при инициализации (E24); случайный сид генерируется app один раз (crypto) и
материализуется в логируемом INIT_RUN до сохранения (ADR-0006/0010).

### 4. Initialization order

```
1. registry (data-driven конфиг из entities.yaml) — статический, до состояния
2. app: createInitialState(version) → blank-state RunState версии N (без конфигурации)
3. app: случайный сид (если выбран random) → crypto.getRandomValues → uint32 (ADR-0006);
   заданный сид — число от мастера. Сид материализуется ДО логирования INIT_RUN.
4. UI init-экран: количество игроков → классы → сид (given|random) → инициатива (E24);
   каждый шаг — настройка UI, итог — одно действие INIT_RUN { players, classes, seed, initiative }
5. dispatch(INIT_RUN) → reduce: обработчик INIT_RUN конфигурирует партию/инициативу,
   фиксирует сид, выполняет generateRun(seed, reg) → fillRunContent(skeleton, world, reg)
   ВНУТРИ перехода (мировой RNG, ADR-0006/0010/0009), фаза «Алтарь». Карта попадает
   в RunState через Action, не отдельным шагом вне reduce; рендер/Оракул/сериализация
   контент не перегенерируют (ADR-0009).
6. store инициализируется состоянием после INIT_RUN; UI рендерит Алтарь
7. adapters (persistence/devhook) подключаются после store; devhook только DEV
```

**Единственный канал перехода — reduce.** Конфигурация забега и генерация маршрута
выполняются внутри обработчика `INIT_RUN`, не вне reducer (ADR-0010; закрытие C1).
`createInitialState(version)` возвращает blank-state; `record.seed` сверочный и обязан
совпадать с материализованным `actions[0].seed`.

Порядок загрузки модулей: registry → state → rng → reducer → Core/Feature обработчики
→ store → screens. Циклических зависимостей нет: Feature/Core читают state, не друг
друга напрямую; оркестрация — в reducer/turn.

### Границы потоков

Все переходы синхронны в одном браузерном процессе (ADR-0004, offline). Thread
boundaries нет; Web Workers не используются. Атомарная цепочка конца хода выполняется
внутри одного reduce — наблюдаемого промежуточного состояния для UI нет (TR-ux-021).

## API Boundaries

Публичные контракты модулей. Язык — TypeScript (technical-preferences). Это
контракты для реализации; точные поля уточняются в `/create-control-manifest` и
stories. Инварианты обязательны для вызывающих.

### Единая форма перехода (вопрос 25)

ADR-0002 `Transition`, engine-core `ReduceResult` и turn-machine `reduce`
согласованы в одну форму: **журнал — часть `RunState`** (ADR-0001), отдельного
потока `events` в результате нет.

```ts
type Transition = {
  state: RunState;          // новый снимок; при reject — тот же (referentially equal)
  rejected: string | null;  // русская причина отказа; null при успехе
};
function reduce(state: RunState, action: Action): Transition;
```

Гарантии reducer: чистота (нет часов/DOM/глобального RNG); `(state, action)`
детерминирован; reject не меняет state/RNG/журнал; RNG продвигается только
принятыми действиями, которым нужна случайность. Вызывающий (store/UI) не мутирует
state и не вызывает Core/Feature модули напрямую.

### Замкнутый union Action

```ts
type Action =
  | { type: 'INIT_RUN'; players: number; classes: ClassId[]; seed?: number; initiative: CharacterId[] } // seed материализуется app до логирования (ADR-0010)
  | { type: 'ROLL' }                                  // виртуальный бросок (поток игрока)
  | { type: 'ENTER_FACES'; faces: Record<DieId, Face> } // физический ввод, атомарно, полный состав
  | { type: 'EVALUATE_ROLL' }                         // триггер оценки: закрывает окно «принят, не оценён», выполняет §3.2 (ADR-0002/0007)
  | { type: 'ENTER_ENEMY_FACES'; faces: Record<EnemyDieId, Face> } // ручной ввод граней врага при auto-rolls off (E3, ADR-0002)
  | { type: 'RECORD' } | { type: 'REROLL' } | { type: 'LOCK' }
  | { type: 'GM_OVERRIDE'; breakdown: Breakdown }     // окно до оценки; предикат легальности
  | { type: 'ENCHANT'; die: DieId; enchant: EnchantId | null } // окно Мага; null = пропуск
  | { type: 'FISHING_ROD'; target: DieId; source: EnemyDieRef | 'swamp' }
  | { type: 'CHEAT_FACE'; die: DieId; face: Face }    // Мошенник, после броска
  | { type: 'GUM_FACE'; die: DieId; face: Face }      // Жвачка, до броска
  | { type: 'USE_CONSUMABLE'; item: ItemId; target?: CharacterId }
  | { type: 'CLOCK_REROLL' }                          // Часы: вместо сгорания при 0 зачётных
  | { type: 'BLOOD_MAGIC_TARGET'; target: CharacterId } // Магия крови, конец хода
  | { type: 'NODE_ACTION'; /* ивенты: shop/vagrant/market/rest/oracle/altar */ payload: NodePayload }
  | { type: 'SET_AUTO_ROLLS'; enabled: boolean }      // поле «Автоматические броски» (E3)
  | { type: 'NEW_RUN' };                              // экран поражения → новый забег
```

`PASS` отсутствует (R1). Новое взаимодействие добавляется в union явно; обработчик
исчерпывающе разбирает варианты (exhaustive switch). Инвариант: каждое действие
легально только в своей фазе; вне фазы — reject с причиной. Состав — 19 типов
(ревизия 2026-11-20: +EVALUATE_ROLL, +ENTER_ENEMY_FACES; ADR-0002).

**Окно «принят, не оценён» (TR-ux-011).** `ROLL`/`ENTER_FACES` переводят в фазу оценки;
в ней сосуществуют `ENCHANT`/`GM_OVERRIDE`/`FISHING_ROD`/`CHEAT_FACE`. Оценку запускает
явный `EVALUATE_ROLL` (закрыть окно → суб-порядок §3.2). Замена грани (`FISHING_ROD`/
`CHEAT_FACE`) инвалидирует выбранный `GM_OVERRIDE` → автоматическая разбивка новых граней
(ADR-0002). Режим костей — app-local, не поле RunState; источник граней фиксируется типом
действия в журнале Action.

### RunState (схема, сериализуемая)

```ts
type RunState = {
  version: number; seed: number;
  rng: { world: RngState; playerRolls: RngState };   // раздельные потоки (вопрос 26)
  phase: Phase; active: CharacterId; initiative: CharacterId[]; coffeeQueue: CharacterId[];
  table: DieInstance[]; bank: Bank;                  // bank: current + locked snapshot + breakdown
  party: CharacterState[];                           // hp, calculatedHp, class, level, debuffs, inventory
  gold: number; upgrades: Record<ComboType, number>; // 7 шкал, общие
  floor: number; node: NodeId; map: GeneratedMap;    // скрытый контент
  seenArtifacts: ArtifactId[];                       // уникальность (E12/E15)
  battle: BattleState | null;                        // enemy, location, charges, enemyDiceHistory
  floorFlags: { beerUsed: boolean };                 // E18
  journal: Journal;                                  // структурно-разделяемый журнал + хеш-цепочка (ADR-0010), часть состояния
};
```

Инварианты: `hp` может быть отрицательным и выше `calculatedHp` (Q12); `calculatedHp`
= 100 + бонусы Лат (база, не потолок); дробные HP хранятся как есть (Избитый);
`DieInstance` хранит грань/тип/владельца/зачарование+Маг/счётчик Ледяного/затопление/
временность; закреплённый банк — снимок разбивки (E14).

`Journal` — персистентная структура с разделением (сегменты + tail + length + hash),
НЕ плоский массив: append O(чанк), инкрементальная хеш-цепочка для сравнения replay
(ADR-0010; закрытие C2). Плоский иммутабельный append `[...journal, e]` запрещён (O(N²)).

### Публичные функции движка

```ts
// scoring
function scoreRoll(faces: Face[]): Breakdown;        // сумма, экземпляры, зачётность, остаток
function validateBreakdown(faces: Face[], b: Breakdown): boolean; // предикат GM_OVERRIDE
// damage
function computeDamage(ctx: DamageContext): DamageResult; // единственный расчёт; превью=факт
function buildDamageContext(state: RunState): DamageContext; // единая сборка контекста превью/факта (ADR-0007)
function previewDamage(state: RunState): DamageResult;    // = computeDamage(buildDamageContext(state)); не мутирует; в Пустыне скрыт UI
// policy (вопрос 25: расширенный контекст)
function rollPolicy(state: RunState): RollPolicy;    // состав броска по фазе/столу/артефактам/локации
function legalActions(state: RunState): ActionType[];
function suggestions(state: RunState): Suggestion[]; // предложение Удочки (E23), Часы (E8)
// run (ADR-0009: генерация — внутри обработчика INIT_RUN, мировой RNG;
// стадия A даёт RunSkeleton, стадия B engine/rewards — финальный GeneratedMap)
function generateRun(seed: number, reg: Registry): { skeleton: RunSkeleton; world: RngState };
function fillRunContent(skeleton: RunSkeleton, world: RngState, reg: Registry): { map: GeneratedMap; world: RngState };
// replay
function serializeRun(state: RunState, actions: Action[]): RunRecord;
function replay(record: RunRecord): ReplayResult;    // проверка версии, инкрементальное сравнение (хеш-цепочка), без массива снимков
function equalModuloMode(a: RunState, b: RunState): boolean; // равенство режимов: исключает rng.playerRolls/mode-записи (ADR-0006)
```

`rollPolicy` принимает **весь `RunState`** (не только стол): легальность зависит от
фазы, артефактов (Нумератор/Часы/Карандаш), локации (Пустыня), активного персонажа —
закрывает вопрос 25. `scoreRoll` — чистая функция от граней; оверрайд применяется
отдельным действием `GM_OVERRIDE` в окне, не параметром scoreRoll.

### Входящий урон персонажу (вопрос 27)

Владелец — `engine/damage` (функция `applyIncomingDamage`), вызывается в цепочке
конца хода. Порядок: базовый урон атаки/Шипов/локации (сумма граней, модификаторы
нежити/разновидности) → **Кетамин ÷2 только у владельца, если активен** → вычитание
из HP (без клампинга, HP≤0 допустим) → проверка смерти партии на шаге 5 §3.7 (не
после каждого события). Фильтр Призрачного к атакам врага не применяется. Самоурон
нежити (E5) равен фактическому урону, нанесённому персонажу (после входящей защиты
Кетамина): модификаторы атаки нежити учтены, модификаторы персонажа и местности —
нет; физический, не святой, стакается с Шипами; вычисляется из фактического
нанесённого урона без повторного прогона множителей.

### Суб-порядок мгновенных эффектов (вопрос 29)

В фазе оценки (§3.2) детерминированный порядок для журнала и потребления RNG:
1) окно Мага (зачарование; Оледенение — мгновенный урон сразу); 2) оценка/пополнение
банка; 3) Стеклянный/Обсидиановый своей комбинации (урон → обновление банка →
разрушение/раскол; раскол потребляет мировой RNG); 4) мгновенный Рыцаря (E6, после
всех модификаторов); 5) тик Поджигания (R8, после каждого броска); 6) проверка
сгорания → обязательство. Порядок фиксирован и воспроизводим в replay.

### Границы Presentation

`app/store`: `useGameStore` (Zustand `create<GameStore>()`), узкие селекторы,
`dispatch(action)` → reduce → set({state, rejected}). Компоненты читают состояние и
`rollPolicy/legalActions/suggestions`; не вычисляют механику. `window.__GAME__`
(dev) = { getState, getRejected, dispatch } через тот же reducer. `data-testid` на
каждом интерактивном элементе. Платформенные API (Storage, DOM) — только в app.

## ADR Audit

### ADR Quality Check

| ADR | Engine Compat | Version | GDD Linkage | Conflicts | Valid |
|---|---|---|---|---|---|
| ADR-0001 Изоляция engine | ✅ | ✅ (TS без движка) | ✅ (все системы) | None | ✅ |
| ADR-0002 Детерминированный reducer | ✅ | ✅ | ✅ (кости/бой/golden-run/UX) | None | ✅ (ревизии 2026-11-16 Transition + 2026-11-20 union/окно оценки) |
| ADR-0003 Layout src/ | ✅ | ✅ | ✅ (foundational) | None | ✅ |
| ADR-0004 Offline-панель | ✅ | ✅ | ✅ (ввод/режимы) | None | ✅ |
| ADR-0005 Исключение /setup-engine | ✅ | ✅ | ✅ (процессное) | None | ✅ |
| ADR-0006 RNG-потоки | ✅ | ✅ | ✅ (детерминизм/режимы) | None | ✅ (ревизия 2026-11-20: PRNG-контракт/компаратор) |
| ADR-0007 Порядок урона | ✅ | ✅ | ✅ (урон/классы/кубики) | None | ✅ (ревизия 2026-11-20: интерфейсы) |
| ADR-0008 Registry-конфиг | ✅ | ✅ | ✅ (data-driven) | None | ✅ |
| ADR-0009 Генерация контента забега | ✅ | ✅ | ✅ (run-floors/rewards/custom-dice/artifacts/combo/UX) | None (стадии/скелет согласованы с 0010 C1 и 0006 потоками; валидация специалиста 2026-12-09) | ✅ (Accepted 2026-12-09) |
| ADR-0010 Replay/персистентность | ✅ | ✅ | ✅ (replay/init) | None | ✅ (ревизия 2026-11-20: журнал/replay/сид) |

Все 10 ADR имеют секции Engine Compatibility и GDD Requirements Addressed; пины версий
согласованы (TS 7.0.2 / Vite 8.3.8 / React 19.3.1 / Zustand 5.1.0 / Vitest 5.1.0 /
Playwright 1.65.1). Post-cutoff API в engine не используются (чистый TS). Конфликтов
с layer/ownership decisions нет. Ревизии 2026-11-20 закрыли C1–C11 architecture-review
2026-11-19 (см. отчёт); ADR-0009 принят 2026-12-09 (генерация контента; не Foundation
gap); ADR-0011 — pending (UI).

### Traceability Coverage (120 TR → ADR / architecture)

Foundational покрытие ADR-0001…0005: изоляция (все TR-ux-001/019, TR-*-Determinism),
детерминизм/reducer/Action (TR-turn-machine-001/015, TR-dice-scoring-001/004/007/009,
TR-ux-020), layout (инфраструктура), offline (TR-ux-006/018, save/load), процесс (ADR-0005).

| Группа TR | Покрытие | Статус |
|---|---|---|
| turn-machine (15) | ADR-0002/0006/0007/0010 + Core/turn, Phase 3/4 | ✅ (TR-turn-machine-014 ⚠️→закрыт ревизией 0010) |
| dice-scoring (10) | ADR-0002/0006/0007 + scoring, Phase 4 | ✅ (TR-dice-scoring-007 ⚠️→закрыт ревизией 0002) |
| damage-order (14) | ADR-0007/0008 + damage, Phase 4 (вопросы 27/29) | ✅ |
| classes-enchantments (9) | ADR-0002/0007 + classes, Phase 4 суб-порядок | ✅ (TR-classes-003 ⚠️→закрыт ревизией 0002) |
| combo-upgrades (7) | ADR-0008 + upgrades + registry | ✅ |
| run-floors-enemies (11) | ADR-0002/0006/0008/0009/0010 + run, Phase 3 init/generateRun | ✅ (TR-run-006 ⚠️→закрыт ревизией 0002; ADR-0009 Accepted 2026-12-09) |
| rewards-events (9) | ADR-0002/0006/0008/0009 + rewards, Phase 4 NODE_ACTION | ✅ (генерация контента наград — ADR-0009 стадия B) |
| artifacts (7) | ADR-0002/0007/0008 + artifacts, Phase 4 | ✅ |
| consumables (8) | ADR-0002/0006/0007 + consumables, Phase 4 | ✅ |
| custom-dice (8) | ADR-0002/0006/0007/0008 + dice-types, Phase 4 | ✅ |
| ux (22) | ADR-0001/0002/0004/0006/0010 + Presentation, Phase 2/4 | ✅ (TR-ux-011/018/020 ⚠️→закрыты ревизиями 0002/0010/0006) |

**120 адресовано, 0 gaps, 0 Foundation gaps.** Ревизии 2026-11-20 закрыли 7 partial
(TR-ux-011/018/020, TR-dice-scoring-007, TR-turn-machine-014, TR-classes-003, TR-run-006).
Актуальная матрица — [architecture-traceability.md](architecture-traceability.md);
отчёт — [architecture-review-2026-11-19.md](architecture-review-2026-11-19.md).

### Решения архитектурной сессии — оформлены в ADR (2026-11-16, ревизии 2026-11-20)

- Раздельные RNG-потоки (вопрос 26) — **ADR-0006** (Accepted; PRNG-контракт закреплён 2026-11-20).
- Единая форма Transition + журнал в RunState (вопрос 25) — **ADR-0002** (ревизия 2026-11-16).
- Порядок групп множителей и входящий урон (вопросы 27/29, E4/E5/E6) — **ADR-0007** (Accepted).
- Data-driven реестр → конфиг (вопрос 28) — **ADR-0008** (Accepted; tables вариант A).
- Replay/версионирование RunState (TR-ux-018) — **ADR-0010** (Accepted; журнал/replay ревизия 2026-11-20).
- Окно оценки/ручной ввод врага/инвалидация оверрайда/переход зачарований (C11) — **ADR-0002** (ревизия 2026-11-20).

## Required ADRs

### Написаны и Accepted (Foundation & Core) — до кодинга

1. **ADR-0001** Изоляция engine — ✅ Accepted.
2. **ADR-0002** Детерминированный reducer — ✅ Accepted (ревизии 2026-11-16 Transition,
   2026-11-20 union/окно оценки: EVALUATE_ROLL, ENTER_ENEMY_FACES, инвалидация GM_OVERRIDE,
   переход зачарований).
3. **ADR-0003** Layout src/ — ✅ Accepted.
4. **ADR-0004** Offline-панель — ✅ Accepted.
5. **ADR-0005** Исключение /setup-engine — ✅ Accepted (процессное).
6. **ADR-0006** RNG-потоки — ✅ Accepted (ревизия 2026-11-20: mulberry32/derive/SPLIT/
   нормализация/bound, компаратор equalModuloMode).
7. **ADR-0007** Порядок урона — ✅ Accepted (ревизия 2026-11-20: {state,dealt}/splitDraw/
   buildDamageContext/internal).
8. **ADR-0008** Registry-конфиг — ✅ Accepted (tables вариант A; инфраструктурные
   уточнения C7 — тип Registry/prebuild-цепочка/детерминизм вывода — до кодинга).
9. **ADR-0010** Replay/персистентность — ✅ Accepted (ревизия 2026-11-20: структурно-
   разделяемый журнал, инкрементальное сравнение, материализованный сид INIT_RUN).
10. **ADR-0009** Генерация контента забега (Feature) — ✅ Accepted 2026-12-09:
    seeded-генерация всего статического контента одним проходом внутри INIT_RUN
    мировым RNG (стадии A engine/run → B engine/rewards, типизированный
    RunSkeleton), протокол розыгрышей зафиксирован, пул уникальности E12/E15
    единой формулой allowed, Оракул/просмотр/рендер не перегенерируют. Покрывает
    TR-run-*, TR-rewards-001/003/004.

### Pending (не Foundation gaps)

11. **ADR-0011: UI-архитектура и доступность** — Zustand-адаптер, data-testid,
    window.__GAME__ dev-only, ховер-модалки, aria-live/фокус, погода/палитра поля,
    векторная графика (арт-библия). Presentation. Покрывает TR-ux-003…017/021/022.
    До e2e/UI историй.

### Приоритет запуска

Foundation/Core ADR написаны и Accepted (0001–0008, 0010); ADR-0009 (Feature,
генерация контента) — Accepted 2026-12-09; инфраструктурные уточнения
C7 (registry) и C9 (tsconfig exclude тестов) закрыты ревизиями 2026-11-20;
control-manifest/engine-reference синхронизированы (Manifest Version 2026-11-20).
`/gate-check pre-production` пройден (вердикт CONCERNS, residual hygiene — в первом
спринте). Далее: `/create-epics layer: foundation` → `/create-stories` → Foundation-спринты
(reducer/RNG/state/registry/journal → golden-run); `/create-epics layer: feature` (run,
rewards — блокиратор ADR-0009 снят);
ADR-0011 — до UI/e2e историй Vertical Slice; `/create-control-manifest update` —
закрыть pending-пометки ADR-0009 (строки «pending ADR-0009») и добавить после ADR-0011.

## Architecture Principles

1. **Канон прежде всего.** `design/RULES.md` — единственный источник механики;
   реализация и UI подчиняются канону. Расхождение кода и канона — баг кода. Новый
   пробел эскалируется автору, не трактуется агентом. Числа — data-driven из реестра.
2. **Чистое детерминированное ядро.** `@gm/engine` — чистый TypeScript без
   зависимостей и платформенных API; вся случайность — seeded RNG в RunState
   (раздельные потоки); изменения только через замкнутый `Action` и `reduce`;
   одинаковые (state, action) → одинаковый результат; replay побайтово воспроизводим.
3. **UI — тонкий клиент.** Компоненты не реализуют механику и не мутируют состояние;
   читают состояние/`rollPolicy`/предикаты движка, отправляют `Action`. Доступность
   кнопок — из состояния после reduce; причины отказов — русские строки движка.
4. **Единственный владелец данных.** Каждый модуль единолично владеет своими
   данными; межсистемная коммуникация — через RunState и журнал, без прямых мутаций
   и event-шины. Оркестрация — в reducer/turn.
5. **Offline-first, проверяемость.** Панель работает без сервера; персистентность —
   адаптер вне reducer. Стабильные `data-testid`, dev-only `window.__GAME__`,
   golden-run и мутационная проверка чувствительности — обязательные gates готовности.

## Open Questions

Архитектурные вопросы 25–29 из [OPEN_ISSUES.md](../OPEN_ISSUES.md) **решены** в этом
документе: 25 — единая форма Transition + rollPolicy(state) (Phase 4); 26 — раздельные
RNG-потоки (Phase 3/4); 27 — входящий урон/Кетамин/момент смерти (Phase 4); 28 — реестр
items заполнен, data-driven конфиг (Phase 2/4, ADR-0008); 29 — суб-порядок мгновенных
и RNG (Phase 4). Открытых канонических вопросов нет.

Инфраструктурные уточнения C7 (ADR-0008: tables в типе Registry, явная цепочка генерации
перед typecheck/test, детерминированный вывод) и C9 (exclude тестов в engine tsconfig)
закрыты ревизиями 2026-11-20; синхронизация control-manifest и engine-reference с
ревизиями ADR-0002/0006/0007/0010 выполнена 2026-11-20. Foundation/Core ADR написаны и
Accepted; `/gate-check pre-production` пройден (CONCERNS, residual hygiene — в первом
спринте). Открытых архитектурных блокеров нет. ADR-0009 (генерация контента забега) —
Accepted 2026-12-09; ADR-0011 — до UI/e2e историй;
`/create-control-manifest update` после его написания (пометка pending ADR-0009 в
control-manifest закрывается обновлением манифеста).