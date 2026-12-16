# Story 001: Шкалы §7: состояние, реестр, applyUpgrade-семантика

> **Epic**: Feature — Combo Upgrades
> **Status**: Complete
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/combo-upgrades.md` (AC: для каждого типа и уровня §7 множитель только своего экземпляра; отсутствие прокачки = базовое состояние; превышение/неизвестный тип отклоняются с причиной)
**Requirement**: `TR-combo-001`, `TR-combo-002`, `TR-combo-005`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008: Registry-конфиг + ADR-0002: Детерминированный reducer
**ADR Decision Summary**: шкала §7 data-driven из `registry.tables.upgrade_multipliers` (1→×2, 2→×3, 3→×4, 4→×5, 5→×10; 0 = ×1); уровни живут в `RunState.upgrades` (поле уже в схеме), изменяются только через reduce/примитив модуля; отклонение — прежнее состояние referentially equal + русская `rejected`.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Сверка `tables.upgrade_multipliers` с каноном CI-тестом registry_tables_sync уже проходит — здесь только адресация реестра.

**Control Manifest Rules (this layer)**:
- Required: 7 независимых шкал (Сет/Каре/Роял/Малый/Большой стрит/Единицы/Пятёрки), общие для партии; множитель из §7 через registry.
- Forbidden: хардкод таблицы §7; второй общий множитель забега; трактовка отсутствия записи как случайного/максимального уровня.
- Guardrail: reduce ≤ 5 мс; `upgradeLevel`/`multiplier` O(1).

---

## Acceptance Criteria

*From GDD `design/gdd/combo-upgrades.md` + RULES.md §7, scoped to this story:*

- [x] AC-1: `RunState.upgrades` содержит ровно 7 шкал канонического перечня §7; значения — уровни 0–5; отсутствие записи/уровень 0 = базовое состояние ×1 (не случайный и не максимальный уровень).
- [x] AC-2: `upgradeLevel(combo)`/`multiplier(combo)` модуля `engine/upgrades` адресуют реестр (`tables.upgrade_multipliers`); табличный тест для каждого типа и каждого уровня 0–5 возвращает {0:×1, 1:×2, 2:×3, 3:×4, 4:×5, 5:×10}.
- [x] AC-3: `applyUpgrade(state, combo)` повышает ровно указанную шкалу на 1; остальные шкалы не изменяются; уровни общие для партии (повтор класса не создаёт отдельных шкал — проверка формы состояния).
- [x] AC-4: Попытка повысить неизвестный тип комбинации или шкалу на пределе (5) отклоняется с русской причиной; состояние, RNG и журнал не меняются (referentially equal).
- [x] AC-5: Таблица множителей не продублирована в коде модуля (hardcode guard; единственный источник — реестр).

---

## Implementation Notes

*Derived from ADR-0008/0002 + RULES.md §7:*

- `src/engine/src/upgrades/`: `upgradeLevel(state, combo): number` (0 при отсутствии записи), `multiplier(state, combo): number` = уровень 0 → ×1, иначе `registry.tables.upgrade_multipliers[level]` (GDD: «отображение upgrade_level→multiplier берётся из §7»; «Отображение» — таблица, не формула).
- `applyUpgrade(state, combo)`: валидация типа по ключам перечня 7 шкал, валидация предела (максимум = максимальный ключ таблицы реестра, не литерал); иммутабельное обновление одной шкалы; `{ state, rejected }`; reject — прежний state referentially equal, журнал/RNG не меняются.
- Канал выдачи — не отдельный Action: `NODE_ACTION {event:'rest'}` (rewards-005) вызывает `applyUpgrade` внутри обработчика; нового типа в замкнутый union не добавлять (ADR-0002).
- Одиночные шкалы Единиц/Пятёрок — про одиночные зачётные грани номинала [ДОПУЩЕНИЕ §7]; групповые комбинации из 1/5 — своей групповой шкале (применение — story-002; здесь хранение).
- Тесты: `tests/unit/engine/upgrade_scales.test.ts` (имя — snake_case по конвенции
  `tests/README.md` «Files: `[system]_[feature].test.ts`»; в тексте story было
  kebab-имя `upgrade-scales.test.ts`, файл переименован при реализации).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: применение множителей поэкземплярно в `computeDamage` (группа/одиночные).
- Story 003: превью после повышения, снимок закрепления E14.
- Story 004: E21-предикаты (некликабельная ветка, «только лечение»).
- Story rewards-005: атомарность посещения Костра/Лагеря (лечение/классы/шкала).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: базовое состояние
  - Given: `createInitialState` (blank)
  - When: чтение `state.upgrades`
  - Then: ровно 7 ключей перечня §7; все уровни 0; `multiplier` = ×1 для всех; отсутствие ключа трактуется как уровень 0
  - Edge cases: мутация «отсутствие записи = 5» → тест падает

- **AC-2**: таблица реестра
  - Given: `tables.upgrade_multipliers` = {1:2, 2:3, 3:4, 4:5, 5:10}
  - When: `multiplier` для каждого из 7 типов при уровнях 0–5
  - Then: ×1/×2/×3/×4/×5/×10; значения читаются из реестра
  - Edge cases: мутация копии реестра без синхронизации канона → registry_tables_sync падает (CI покрыт)

- **AC-3**: однократное повышение
  - Given: все шкалы 0
  - When: `applyUpgrade(state, 'set')`, затем ещё раз
  - Then: set=1→2; остальные 6 шкал неизменны; шкалы общие для партии (одно поле RunState, не per-персонаж)
  - Edge cases: два Рыцаря в партии — отдельных шкал нет

- **AC-4**: отклонения
  - Given: шкала на уровне 5; тип 'triad' вне перечня
  - When: applyUpgrade на пределе / неизвестном типе
  - Then: `rejected` — русская причина; state referentially equal; журнал/RNG не изменились
  - Edge cases: мутация «позволить уровень 6» → тест падает

- **AC-5**: отсутствие хардкода
  - Given: hardcode-guard движка
  - When: скан `src/engine/src/upgrades/`
  - Then: литералов-множителей 2/3/4/5/10 нет — только адресация реестра
  - Edge cases: ввод константы ×10 в модуль → guard падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/upgrade_scales.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-12-09)

- `src/engine/src/upgrades/scales.ts` — внутренний модуль (ADR-0002: из
  `src/engine/src/index.ts` не реэкспортируется). Контракт: `UPGRADE_SCALES`
  (перечень шкал = ключи `registry.upgrades`), `MAX_UPGRADE_LEVEL` (максимальный
  ключ `registry.tables.upgrade_multipliers`, не литерал), `isUpgradeScale`,
  `upgradeLevel(state, combo)` (отсутствие записи → 0), `multiplier(state, combo)`,
  `multiplierAtLevel(combo, level)`, `applyUpgrade(state, combo) → { state, rejected }`
  — единый канал повышения уровня.
- `tests/unit/engine/upgrade_scales.test.ts` — 37 проверок, все зелёные
  (AC-1 ×6, AC-2 ×6, AC-3 ×10, AC-4 ×5, AC-5 ×4, мутационная чувствительность ×6):
  - AC-1: blank-state = ровно 7 ключей перечня §7, все уровни 0, `multiplier` ×1;
    удалённый ключ читается как уровень 0 (не максимальный/не случайный);
    `isUpgradeScale` отсекает `'triad'`, `'toString'`, `'__proto__'`.
  - AC-2: табличный тест 7 типов × уровни 0–5 = {×1, ×2, ×3, ×4, ×5, ×10};
    каждый уровень ≥1 сверен с `tables.upgrade_multipliers[level]` И с
    производной `registry.upgrades[combo][level]` (единый источник, без расхождения
    с каналом `computeDamage`); уровень вне домена → базовый ×1 (без NaN);
    `MAX_UPGRADE_LEVEL` = максимум ключей таблицы.
  - AC-3: повышение ровно одной шкалы (остальные шесть неизменны), повторный шаг
    1→2, все семь шкал независимы, отсутствие записи → явный уровень 1;
    два Рыцаря (INIT_RUN, сид 42) — одно общее `RunState.upgrades`, в
    `CharacterState` поля прокачки нет, записи партии ссылочно те же;
    замороженный вход не мутируется, новые объекты только на ветке `upgrades`
    (`table/bank/party/battle/journal/rng` — те же ссылки); `journal`/`rng`/`seed`/
    `phase` не двигаются; детерминизм повторного прогона; JSON round-trip сохраняет
    шкалы побитово (ADR-0010).
  - AC-4: шкала на пределе (5) и неизвестный тип → `rejected` с кириллицей,
    `state` referentially equal, ветки `upgrades`/`journal`/`rng` не созданы заново;
    все семь шкал на пределе → любое повышение отклоняется, множители = ×10.
  - AC-5: `scanSource` hardcode-guard по `src/engine/src/upgrades/scales.ts` → []
    (литералов-множителей 2/3/4/5/10 нет), isolation-scanner → [], в исходнике
    адресация `registry.tables.upgrade_multipliers` / `registry.upgrades`;
    `index.ts` модуль не реэкспортирует.
  - Мутации (os.tmpdir, откат `rmSync`, ассерт отсутствия остатков): «отсутствие
    записи = максимальный уровень» → AC-1 падает; «позволить уровень 6» → AC-4
    падает; «повышение всех шкал сразу» → AC-3 падает; «×10 зашит в модуль» →
    hardcode guard падает; «предел = литерал вместо ключа таблицы» → якорь AC-2
    падает. После отката скан реального модуля снова чист.
- `tests/unit/engine/support/registry-hardcode-guard.ts` — добавлены две точечные
  allowlist-записи для модуля (структурный ноль `BASE_LEVEL = 0` — нижняя граница
  домена уровней §7 / базовый индекс производной шкалы; единица `level + 1` — шаг
  повышения), обе file+pattern с обоснованием (прецеденты classes-001,
  turn-machine-009).
- Проверки: `npm run typecheck` — чисто; `npm run test:engine` — 56 файлов,
  1464 теста зелёные; `npm run test:game` — 57 файлов, 1475 тестов зелёные
  (baseline + новые, ничего не удалено/не ослаблено).
  `tests/integration/engine/golden_run.snapshot.json` не менялся
  (md5 `22ba5cdd429881258aacb8a44085a13c`).

**Отклонения/адаптации**
- Имя теста — `upgrade_scales.test.ts` (snake_case) вместо kebab-имени из текста
  story: конвенция `tests/README.md` (`[system]_[feature].test.ts`) и 35/35
  существующих engine-тестов. Строка Implementation Notes синхронизирована.
- `design/registry/entities.yaml`/`tools/gen-registry.mjs`/`src/engine/src/data/registry.ts`
  НЕ правились (единый владелец — ImplRun001EnemyGen): расширения реестра для
  семантики уровня 0 не потребовалось. Базовый ×1 уровня 0 адресуется уже
  существующей производной шкалой `registry.upgrades[combo][0]` (gen-registry
  строит её из notes записи `upgrade_multipliers`), а НЕ
  `tables.upgrade_multipliers[0]` (нулевого ключа в таблице §7 нет — ложный
  алиас). Уровни 1–5 читаются из `tables.upgrade_multipliers`, как требует AC-2.
- Новых типов в замкнутый `Action` union не добавлено (ADR-0002, Implementation
  Notes): канал выдачи — `NODE_ACTION {event:'rest'}` (rewards-005) вызывает
  `applyUpgrade` внутри обработчика. Примитив не пишет журнал посещения
  (прецедент `refillHand` — событие пишет оркестратор хода/rest-обработчик);
  предикаты предела E21 — story-004, поэкземплярное применение — story-002.

---

## Dependencies

- Depends on: Foundation engine-core/registry/replay (Complete); контракт `ctx.upgrades` от damage-order-003 (Complete)
- Unlocks: Story 002, 003, 004; rewards-005 (rest → applyUpgrade)
