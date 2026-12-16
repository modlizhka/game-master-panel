# Control Manifest

> **Engine**: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8, Vitest 5.1.0, Playwright 1.65.1 (исключение из /setup-engine, ADR-0005)
> **Last Updated**: 2026-11-20
> **Manifest Version**: 2026-11-20
> **ADRs Covered**: ADR-0001, ADR-0002 (ревизии 2026-11-16/2026-11-20), ADR-0003, ADR-0004, ADR-0005, ADR-0006 (ревизия 2026-11-20), ADR-0007 (ревизия 2026-11-20), ADR-0008, ADR-0010 (ревизия 2026-11-20) (+ architecture.md v1.2; ADR-0009 генерация и ADR-0011 UI — pending)
> **Status**: Active — regenerate with `/create-control-manifest update` when ADRs change

`Manifest Version` — дата генерации. Story-файлы встраивают эту дату; `/story-readiness`
сравнивает её с полем для обнаружения устаревших правил. Always matches `Last Updated`.

Правила извлечены из Accepted ADR, technical-preferences, engine-reference/web и
утверждённой architecture.md. Обоснование каждого правила — в указанном источнике.
Канон механик — `design/RULES.md` (полон: Q1–Q12 + E1–E24); числа — data-driven из
`design/registry/entities.yaml`.

---

## Foundation Layer Rules

*Applies to: reducer, Action, RunState, seeded RNG, журнал, policy, replay, registry, save/load, engine init*

### Required Patterns

- **`@gm/engine` — чистый TypeScript без runtime-зависимостей**; владеет состоянием, правилами, вычислениями, seeded RNG и журналом — source: ADR-0001.
- **Единственный переход состояния — чистый `reduce(state, action): Transition`**; `Transition = { state: RunState; rejected: string | null }`; журнал — часть RunState, отдельного потока events нет — source: ADR-0002 + architecture.md Phase 4 (ADR-0002 ревизия 2026-11-16).
- **Публичный вход — замкнутый discriminated union `Action`**; новый тип добавляется явно, обработчик исчерпывающе разбирает варианты (exhaustive switch) — source: ADR-0002.
- **Состояние RNG внутри RunState; раздельные потоки `world` и `playerRolls`**; PRNG — mulberry32 (закреплён), `derive(seed, SPLIT_WORLD/SPLIT_PLAYER)` = splitmix32-финализатор `(seed^split)>>>0`, нормализация сида `>>>0`, `nextInt(bound)` — rejection sampling (bound целое ≥1); мировой поток не зависит от режима костей; физический ENTER_FACES не потребляет потоки; случайный сид порождает app (crypto), engine принимает число — source: ADR-0006 (ревизия 2026-11-20).
- **Равенство режимов — компаратор `equalModuloMode(a,b)`**: исключает `rng.playerRolls` и mode-записи журнала (источник граней); сравнивает rng.world/HP/стол/банк/мировые события. Сравнение «идентичные RunState» без исключений некорректно — source: ADR-0006 (ревизия 2026-11-20, TR-ux-020).
- **Одинаковые `(state, action)` → одинаковый результат**; RNG продвигается только принятыми действиями, которым нужна случайность — source: ADR-0002.
- **Нелегальное действие возвращает прежнее состояние и русскую причину `rejected`**; state/RNG/журнал не меняются — source: ADR-0002.
- **`rollPolicy(state)` принимает весь RunState** (фаза, артефакты, локация, активный персонаж); `legalActions`/`suggestions` вычисляются движком — source: architecture.md Phase 4 (ADR-0002 ревизия 2026-11-16).
- **Replay: `RunRecord = { version, seed, actions[] }`**; первый action — `INIT_RUN` с материализованным `seed:number` (app разрешает random→конкретное до логирования); `record.seed` сверочный, совпадает с `actions[0].seed`; `serializeRun` отклоняет запись без INIT_RUN/сида. Replay — `createInitialState(version)` + последовательный reduce, **инкрементальное сравнение** (хеш-цепочка журнала + ветви RunState), без массива снимков; несовместимая версия не проигрывается молча — source: ADR-0010 (ревизия 2026-11-20).
- **Журнал — структурно-разделяемый** (сегменты + tail + length + hash), append O(чанк), инкрементальная хеш-цепочка `hash=H(prevHash,event)`; плоский иммутабельный append `[...journal,e]` запрещён (O(N²) CPU/память на лимите 10 МБ) — source: ADR-0010 (ревизия 2026-11-20).
- **Игровые значения — data-driven из реестра** (типизированный Registry: dice_count, base_lock_limit, obsidian_split_multiplier, damage_types, шкалы §7); числа не хардкодятся — source: technical-preferences + architecture.md Phase 2 (ADR-0008).
- **Save/load — адаптер вне reducer** (`app/adapters/persistence`); reducer не знает о Storage — source: ADR-0004 + architecture.md Phase 3.
- **Инициализация: registry → app `createInitialState(version)` (blank-state) → app материализует сид (given|crypto random) → UI init-экран (игроки→классы→сид→инициатива, E24) → `dispatch(INIT_RUN)`**; обработчик INIT_RUN конфигурирует партию и выполняет `generateRun(seed)` ВНУТРИ reduce (мировой RNG), фаза «Алтарь». Конфигурация и генерация — через Action, не отдельным шагом вне reducer; сид фиксируется в состоянии — source: architecture.md Phase 3 + ADR-0010/0006 (ревизия 2026-11-20, закрытие C1).

### Forbidden Approaches

- **Never `Math.random()`, `Date.now()`, `performance.now()`, `new Date()` и любые недетерминированные источники внутри engine** — ломает replay — source: ADR-0002 + technical-preferences.
- **Never импортировать React, DOM, `localStorage`, сетевые API, сторонние библиотеки внутри `@gm/engine`** — нарушает изоляцию и серверное переиспользование — source: ADR-0001.
- **Never прямая мутация состояния из UI/Zustand** — только замкнутый Action и reducer — source: ADR-0002.
- **Never скрытая случайность вне seeded RNG / глобальный генератор** — состояние RNG переносимо — source: ADR-0002.
- **Never `PASS`/ПАС в коде, UI, тестах, отчётах** — удалён из игры (R1) — source: technical-preferences.
- **Never event-шина или прямые вызовы Core/Feature модулей с мутацией** — коммуникация через RunState и журнал — source: architecture.md Phase 3.
- **Never хардкод игровых значений** — data-driven из реестра — source: technical-preferences.
- **Never генерировать маршрут/конфигурировать забег вне reduce** (отдельный `generateRun` шаг, второй канал мутации) — только внутри обработчика INIT_RUN — source: ADR-0010 (C1).
- **Never логировать INIT_RUN без материализованного сида** — replay невоспроизводим; app разрешает random до записи — source: ADR-0010.
- **Never плоский append журнала / полная сериализация RunState на каждом шаге replay** — O(N²); структурное разделение + инкрементальное сравнение — source: ADR-0010 (C2).

### Performance Guardrails

- **reducer**: один переход `reduce(state, action)` ≤ 5 мс на целевой машине — source: technical-preferences.
- **endTurnChain**: полный атомарный конец хода ≤ 16 мс — source: technical-preferences.
- **RunState + журнал** ≤ 10 МБ на забег — source: technical-preferences.

---

## Core Layer Rules

*Applies to: turn-machine, dice-scoring, damage-order, classes-enchantments*

### Required Patterns

- **Окно «принят, не оценён» (TR-ux-011)**: ROLL/ENTER_FACES переводят в фазу оценки; в ней сосуществуют ENCHANT/GM_OVERRIDE/FISHING_ROD/CHEAT_FACE; **оценку запускает явный `EVALUATE_ROLL`** (закрыть окно → суб-порядок §3.2); вне фазы — reject; ENCHANT null/отсутствие = пропуск окна Мага — source: ADR-0002 (ревизия 2026-11-20).
- **Последовательность §3.2 фиксирована** (выполняется EVALUATE_ROLL): окно Мага (уже наложено) → оценка/банк → Стеклянный/Обсидиановый → мгновенный Рыцарь → тик Поджигания (R8) → проверка сгорания → классификация обязательства — source: architecture.md Phase 4 + RULES §3.2 (ADR-0007).
- **Суб-порядок мгновенных эффектов детерминирован**: Маг → оценка/банк → Стеклянный/Обсидиановый (урон→банк→разрушение, раскол мировой RNG) → Рыцарь → тик Поджигания → сгорание/обязательство — source: architecture.md Phase 4 (ADR-0007).
- **Инвалидация GM_OVERRIDE**: замена грани в окне до оценки (FISHING_ROD/CHEAT_FACE) инвалидирует выбранный оверрайд → авто-разбивка новых фактических граней; повторный GM_OVERRIDE требует новой validateBreakdown; оценка по фактическим граням после замен, пересчёта задним числом нет — source: ADR-0002 (ревизия 2026-11-20, TR-dice-scoring-007).
- **Ручной ввод врага (TR-run-006, E3)**: при auto-rolls off — `ENTER_ENEMY_FACES {faces}` (атомарный полный состав кубиков врага); при auto-rolls on грани генерирует мировой RNG, ENTER_ENEMY_FACES отклоняется; источник граней не меняет механику/результат по сиду; enemyDiceHistory заполняется из фактических граней — source: ADR-0002 (ревизия 2026-11-20).
- **Переход зачарований (TR-classes-003)**: зачарование — поле DieInstance; сброс стола (RECORD) удаляет сброшенные кости с зачарованиями, Каменный остаётся (его зачарование до конца боя/переброса); завершение боя очищает стол полностью; Поджигание после RECORD не тикает на сброшенном столе (R8) — source: ADR-0002 (ревизия 2026-11-20).
- **Режим костей — app-local**, не поле RunState; выбор RNG-потока по типу события (ADR-0006), источник граней фиксируется типом действия в журнале Action — source: ADR-0002/0006.
- **Конец хода §3.7 — атомарная цепочка 7 шагов** без перестановки; пропуск атаки при HP≤0 (R6), Шипы наносятся; лечение нежити только при HP>0 — source: RULES §3.7 + architecture.md Phase 3.
- **Порядок групп множителей: пассивные (прокачка/контекст/артефакты) → временные (расходники/способности) → ситуативные (кубики)** (E4); перестановка наблюдаемо меняет результат — source: architecture.md Phase 4 (ADR-0007).
- **Мгновенный урон Рыцаря = полная сумма разбивки броска × все множители, после всех модификаторов** (E6); очки остаются в банке — source: RULES §6.1 + architecture.md Phase 4.
- **Самоурон нежити (E5) = фактический урон по персонажу** (`applyIncomingDamage` возвращает `{state, dealt}`, E5 из dealt без диффа HP/парсинга журнала; модификаторы нежити да, персонажа/местности нет); физический, не святой, стакается с Шипами — source: RULES §3.7 + ADR-0007 (ревизия 2026-11-20).
- **Зачётность = свойство грани (1/5)**, не разбивки; GM_OVERRIDE не меняет обязательства/сгорание; предикат легальности разбивки проверяется движком — source: RULES §1 + architecture.md Phase 4.
- **Каменный (E2)**: не входит в обязательный переброс, остаётся той же гранью до ЗАПИСИ; сброс стола при RECORD сохраняет слот/грань до конца боя; затопленный Удочкой не вытягивается — source: RULES §3.3/§12.
- **Часы (E8)**: при 0 зачётных — переброс вместо сгорания, 1/бой, семантически = REROLL — source: RULES §3.5.
- **`computeDamage` — единственный расчёт**; превью и факт собирают контекст через ОДНУ `buildDamageContext(state)`; превью не мутирует RunState/RNG; в Пустыне скрыто; `splitDraw` — сырая грань д6 раскола (1..6) из reducer, undefined в превью — source: ADR-0007 (ревизия 2026-11-20) + RULES §4.
- **Входящий урон**: `applyIncomingDamage` (internal, не публичный экспорт для app) — базовый урон → Кетамин ÷2 у владельца → вычитание без клампинга (HP≤0 допустим) → возврат `{state, dealt}`; проверка смерти на шаге 5 §3.7; фильтр Призрачного не к атакам врага — source: ADR-0007 (ревизия 2026-11-20).
- **Обязательства §3.3**: 0 незачётных/Дубль (2 одинаковые незачётные при любом числе костей) → «Перебросить все» без Каменного, банк сохраняется; цикл замыкается броском (R3) — source: RULES §3.3/§3.6.

### Forbidden Approaches

- **Never переставлять/пропускать шаги §3.2/§3.7** — порядок канонический — source: RULES §3.2/§3.7.
- **Never второй тик Поджигания в конце хода/раунда** — тик после каждого броска (R8); §3.7 шаг 1/§3.8 — устаревший текст — source: RULES §6.3 + R8.
- **Never умножать мгновенные эффекты (кроме Рыцаря E6) множителями банка** — Оледенение/Поджигание/Электризация/Магия крови/Ледяной/Магмовый отдельно — source: RULES §4.
- **Never клампить HP персонажа до 0/максимума** — максимума нет (Q12), отрицательные HP допустимы — source: RULES §5.
- **Never применять фильтр Призрачного к атакам врага по персонажу** — только к урону по врагу — source: architecture.md Phase 4.

---

## Feature Layer Rules

*Applies to: combo-upgrades, run-floors-enemies, rewards-events, artifacts, consumables, custom-dice*

### Required Patterns

- **7 независимых шкал прокачки** (Сет/Каре/Роял/Малый стрит/Большой стрит/Единицы/Пятёрки), общие для партии; множитель из §7 через registry; поэкземплярное применение — source: RULES §7 + architecture.md Phase 2.
- **Генерация забега заранее через seeded RNG** (маршрут/враги/разновидности/локации/награды); просмотр/Оракул/рендер не перегенерируют — source: RULES §8 + architecture.md Phase 3 (pending ADR-0009).
- **Артефакты уникальны в забеге** (множество встреченных `seenArtifacts`); кубики/расходники дублируются; равномерный выбор из допустимого пула [ДОПУЩЕНИЕ] — source: RULES §9.4 (E12/E15).
- **Заряды за бой** (Часы/Карандаш/Удочка/Мошенник) в состоянии боя; сброс нового боя; израсходованный — отклонение с причиной — source: RULES §10/§12.
- **Латы (E16)**: бонус 20×этаж к текущему HP; пересчёт на РАЗНИЦУ при смене этажа (идемпотентен); утрата вычитает только бонус без смерти — source: RULES §10.
- **Удочка (E3/E23)**: окно после принятия до оценки; грань д6 врага (кроме Каменного/временных); сброс зачарования; нестандартный→обычный необратимо; 1/бой; возврат из Болота тот же заряд; игра предлагает при незачётных — source: RULES §10.
- **Типы кубиков**: счётчик Ледяного 3 (огонь −1, при 0 тает); Магмовый→Обсидиановый от Оледенения (E13); Обсидиановый раскол 1/6 → урон грань×6 (E4); Мошенник выбор после броска (зачарование не сбрасывается, E9); выведение/восполнение руки в начале следующего хода (E1) — source: RULES §12.
- **Ивенты атомарны**: Бродяга (одна кость, сначала бродяга, ничья переброс, без модификаторов, E10); Чёрный рынок (2 одного вида, скрыто до подтверждения, E12); магазин (цены/лимиты); Костёр=Лагерь (шкала+классы+лечение 50% расчётного, E21 предел) — source: RULES §9.
- **Расходники**: Пиво per-персонаж 1 ход не стакается, 2 подряд → «В говно» пропуск хода (E18); Кетамин ÷2 весь бой, Пиво на этаже отключает; Жвачка до броска (сброс зачарования, E9); Кофе доп. ход сразу очередью, враг не ходит, стакается (E17); Дротик временный кубик — source: RULES §11.

### Forbidden Approaches

- **Never выдавать повторный артефакт в забеге** — пул уникальности — source: RULES §9.4 (E12/E15).
- **Never перегенерировать контент при просмотре/Оракуле/рендере** — seeded, заранее — source: RULES §8.
- **Never превысить предел шкалы / кликать максимизированную ветку** — отклонение; нечего улучшать → только лечение (E21) — source: RULES §9.3.
- **Never создавать второй экземпляр кубика при мутации/превращении** — мутирует существующий, сохраняя владельца/идентичность — source: RULES §12.
- **Never воскрешать мёртвого Магией крови / Кофе** — отклонение — source: RULES §6.3/§11 (E19/E17).

---

## Presentation Layer Rules

*Applies to: @gm/app — React 19 + Zustand, screens, components, theme, adapters*

### Required Patterns

- **UI — тонкий клиент reducer'а**: компоненты не мутируют HP/банк/кости/RNG; состояние из Zustand-store; изменения только `dispatch(Action)` — source: ADR-0001/0002 + TR-ux-001.
- **Пул легальных костей и обязательность — из `rollPolicy` движка**; предложения (Удочка/Часы) — из `suggestions` — source: TR-ux-002 + architecture.md Phase 4.
- **Стабильные `data-testid`** на каждом интерактивном элементе и значении сценария; e2e адресует по ним — source: technical-preferences + golden-run.
- **`window.__GAME__` = {getState, getRejected, dispatch} только в development-сборке**; в production не публикуется — source: ADR-0004 + golden-run.
- **Недоступное действие видимо, отключено, с русской причиной `aria-describedby`**; store хранит последнее отклонение (тип+причина), успешное действие очищает — source: TR-ux-005 + UX-спека.
- **Доступность кнопок — только из состояния после reduce**; без UI-таймеров/пошаговой анимации цепочки — source: TR-ux-021.
- **Ховер → светлая окантовка + модалка подробностей** (артефакты/расходники/кубики/враги/погода); клавиатура Enter/Esc; содержимое — канон + состояние движка — source: TR-ux-007 + art-direction.
- **Layout: враги верх / поле центр / партия низ; сумка слева, свиток справа, иконки со стороны игроков (вне поля)**; деревянный резной стол; поле меняет палитру/погоду под локацию; мультяшный вектор — source: TR-ux-003/004 + art-direction.
- **Доступность**: состояния различимы без одного цвета (монохром); порядок фокуса враг→поле→партия→сумка→свиток; мёртвые `aria-disabled`; `aria-live` polite журнал / assertive смена героя/сгорание; Playwright + axe — source: TR-ux-008.
- **Весь UI, журнал, причины отказов — на русском** — source: TR-ux-022 + technical-preferences.
- **Физический ввод**: буфер только кости из rollPolicy, полный ввод одним ENTER_FACES; поле «Автоматические броски» (по умолчанию вкл., E3); живое превью через score_roll без мутации (в Пустыне скрыто) — source: TR-ux-009/010 + RULES §1.
- **Пустыня (E22)**: грани/сумма/разбивка/превью/закреплённая часть скрыты до раскрытия при ЗАПИСИ/сгорании; видны зачётность/остаток закреплений/фактический HP врага; грани атаки врага скрыты; Удочка вслепую; GM_OVERRIDE отключён с причиной — source: RULES §8.4 + TR-ux-012.

### Forbidden Approaches

- **Never вторая реализация механики в UI** (классификация Дубля/обязательства/точка выбора/расчёт урона) — только функции движка — source: technical-preferences + ADR-0001.
- **Never `ReactDOM.render`/`hydrate`, `defaultProps`/`propTypes` для function-компонентов, string refs** — removed в React 19 — source: engine-reference/web/deprecated-apis.
- **Never `forwardRef` для новых function-компонентов** — ref как обычный prop — source: deprecated-apis (legacy).
- **Never Canvas/WebGL** — DOM-рендер — source: technical-preferences.
- **Never публиковать `window.__GAME__` в production** — dev-only — source: ADR-0004.

---

## Global Rules (All Layers)

### Naming Conventions

| Element | Convention | Example |
|---|---|---|
| Classes / React-компоненты | PascalCase | `EnemyPanel`, `DiceTable` |
| Variables | camelCase; булевы `is/has/can` | `isAlive`, `hasLocked` |
| Action types | UPPER_SNAKE_CASE строковые литералы | `RECORD`, `ENTER_FACES`, `GM_OVERRIDE` |
| Files | kebab-case; тесты `*.test.ts` рядом; e2e `src/app/e2e/*.spec.ts` | `turn-machine.ts` |
| Constants | UPPER_SNAKE_CASE; значения data-driven из реестра | `base_lock_limit` |
| Screens / components | каталоги `src/app/src/screens/`, `src/app/src/components/` | — |

### Performance Budgets

| Target | Value |
|---|---|
| Framerate | 60 fps отзывчивости UI (панель событийная) |
| Frame budget | reduce ≤ 5 мс; атомарный конец хода ≤ 16 мс |
| Draw calls | не применимо (DOM; бюджет узлов/перерисовок) |
| Memory ceiling | RunState+журнал ≤ 10 МБ; вкладка ≤ 256 МБ |

### Approved Libraries / Addons

- **Runtime `@gm/app`**: `react` 19.3.1, `react-dom` 19.3.1, `zustand` 5.1.0.
- **Dev/build**: `vite` 8.3.8, `@vitejs/plugin-react` 6.3.0, `typescript` 7.0.2, `vitest` 5.1.0, `@playwright/test` 1.65.1, `@types/react` 19.3.0, `@types/react-dom` 19.3.0.
- **`@gm/engine`**: зависимостей нет.
- Новые зависимости — через ADR + добавление в technical-preferences.

### Forbidden APIs (web/TS 7.0.2 / Vite 8 / Vitest 5 / React 19)

Source: `docs/engine-reference/web/deprecated-apis.md`.

- **TS 7**: `target: es5`, `downlevelIteration`, `moduleResolution: node/node10/classic`, `module: amd/umd/systemjs/none`, `baseUrl`, `esModuleInterop: false`, `import ... assert`, программный API `typescript` (до 7.1) — removed; использовать `bundler`/`esnext`, `with`, side-by-side `@typescript/typescript6`.
- **Vite 8**: `esbuild`-опции, `build.rollupOptions`, объектный `output.manualChunks`, `transformWithEsbuild`, Babel-опции plugin-react — deprecated/removed; использовать `oxc`, `build.rolldownOptions`, `codeSplitting`.
- **Vitest 5**: `workspace`, top-level `bench`, `vi.mock` внутри describe, не-awaited `resolves/rejects` — removed; использовать `test.projects`, фикстуру bench, top-level mock, всегда `await`.
- **React 19**: `ReactDOM.render/hydrate`, `defaultProps`/`propTypes` для функций, string refs — removed; `createRoot`/`hydrateRoot`, дефолты параметров, ref-as-prop.

### Cross-Cutting Constraints

- **Канон прежде всего**: `design/RULES.md` — единственный источник механики; расхождение кода и канона — баг кода; новый пробел эскалируется автору через `gm-rules-auditor`, не трактуется агентом — source: AGENTS.md + ADR-0005.
- **Data-driven**: игровые числа из `design/registry/entities.yaml`, не хардкодятся и не дублируются вне канона/реестра — source: technical-preferences.
- **Offline-first**: без сервера/обязательной сети; персистентность — адаптер вне reducer — source: ADR-0004.
- **Layout пакетов**: npm workspaces `src/engine` (`@gm/engine`), `src/app` (`@gm/app`); build в `src/app/dist/` — source: ADR-0003.
- **Исключение /setup-engine**: engine-модули OCGS не устанавливаются, стек не подменяется; специалисты `gm-*` — source: ADR-0005.
- **Порядок проверок готовности**: `npm run lint` → `npm run typecheck` → `npm test` → `npm run test:e2e --workspace @gm/app` (если UI/механика) → фактический браузерный прогон; golden-run + мутационная проверка — source: technical-preferences + golden-run.
- **Покрытие тестами**: 100% переходов машины хода и строк порядка урона сценариями по канону; общий порог строк движка ≥ 90% — source: technical-preferences.

---

## ADR Coverage Status

**Написаны и Accepted:** ADR-0001…0008, ADR-0010. Ревизии 2026-11-20 (закрытие
C1–C11 architecture-review 2026-11-19): ADR-0002 (union +EVALUATE_ROLL/ENTER_ENEMY_FACES,
окно оценки, инвалидация GM_OVERRIDE, переход зачарований), ADR-0006 (PRNG-контракт
mulberry32/derive/SPLIT/нормализация/bound, компаратор equalModuloMode), ADR-0007
({state,dealt}/splitDraw/buildDamageContext/internal), ADR-0010 (структурно-разделяемый
журнал, инкрементальное сравнение replay, материализованный сид INIT_RUN). Источники
правил обновлены; architecture.md v1.2, engine-core.md синхронизированы.

**Pending (правила пока из architecture.md):**
- **ADR-0009** — генерация забега и контент (Feature); правило генерации seeded
  закреплено в architecture.md Phase 3, отдельный ADR ещё не написан.
- **ADR-0011** — UI-архитектура и доступность (Presentation, defer до реализации UI).

**Эскалация ADR-0008 ЗАКРЫТА (2026-11-16, решение автора — вариант A):** реестр
расширен секцией `tables` (производные копии канонических таблиц §1/§7/§8.2,
`derived_from` на канон); CI-тест `tests/unit/engine/registry_tables_sync.test.ts`
сверяет копии с каноном (мутационная проверка чувствительности пройдена).
Парсинг канона в генераторе Registry запрещён — только в тесте сверки.

**Инфраструктурные уточнения до кодинга (C7/C9):** ADR-0008 — `tables` в типе Registry,
явная цепочка генерации registry.ts перед typecheck/test (npm prebuild не покрывает tsc/vitest),
детерминированный вывод генератора; src/engine/tsconfig.json — exclude тестов при colocation.
После написания ADR-0009/0011 — `/create-control-manifest update`.