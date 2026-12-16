# Story 009: Журнал урона — раздельные события и обнулённые с причиной

> **Epic**: Core — Damage Order
> **Status**: Complete
> **Layer**: Core
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/damage-order.md` (AC: журнал содержит итог каждого события раздельно, включая обнулённые иммунитетом/фильтром — с русской причиной обнуления (тип иммунитета, порог Призрачного), чтобы игрок понимал, куда исчез удар; нулевые события журналируются: сгорание с пустой закреплённой частью и самоурон нежити величиной 0 не исчезают бесследно)
**Requirement**: `TR-damage-order-012`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer + ADR-0007: Порядок урона
**ADR Decision Summary**: Журнал — часть RunState (структурно-разделяемый, хеш-цепочка, ADR-0010); каждое событие урона — отдельная запись с русской строкой. Обнулённые иммунитетом/фильтром Призрачного события сохраняются отдельной записью с русской причиной обнуления (тип иммунитета, порог Призрачного). Нулевые события (сгорание с пустой закреплённой частью, самоурон нежити 0) также журналируются. Reject не добавляет запись журнала.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: каждое событие раздельно, включая обнулённые — с русской причиной; журнал структурно-разделяемый (append O(чанк), хеш-цепочка); replay воспроизводит журнал.

**Control Manifest Rules (this layer)**:
- Required: журнал — часть RunState, структурно-разделяемый (сегменты+tail+length+hash); каждое событие раздельно с русской причиной; обнулённые сохраняются; append O(чанк), инкрементальная хеш-цепочка.
- Forbidden: плоский append [...journal,e] (O(N²)); исчезновение обнулённых/нулевых событий из журнала; логирование reject; английские строки.
- Guardrail: RunState+журнал ≤ 10 МБ; append O(чанк).

---

## Acceptance Criteria

*From GDD `design/gdd/damage-order.md` + RULES.md §4 + ADR-0010, scoped to this story:*

- [x] AC-1: Каждое событие урона журналируется отдельной записью с русской строкой: урон записи, закреплённое сгорание, мгновенные (Рыцарь/Оледенение/Поджигание/Электризация/Ледяной/Магмовый/Обсидиановый), атака врага, Шипы, самоурон нежити — раздельно, не одной суммой.
- [x] AC-2: Обнулённые иммунитетом/фильтром Призрачного события сохраняются в журнале отдельной записью с русской причиной обнуления (тип иммунитета, порог Призрачного): игрок понимает, куда исчез удар.
- [x] AC-3: Нулевые события журналируются: сгорание с пустой закреплённой частью (урон 0) и самоурон нежити величиной 0 не исчезают из журнала бесследно.
- [x] AC-4: Журнал структурно-разделяемый (Foundation journal): append O(чанк), инкрементальная хеш-цепочка hash=H(prevHash,event); плоский append запрещён; replay воспроизводит журнал побайтово (хеш-цепочка совпадает).
- [x] AC-5: Отклонённое действие (reject) не добавляет запись журнала (length/hash неизменны); строки журнала на русском.

---

## Implementation Notes

*Derived from ADR-0002/0007/0010 + architecture.md Phase 3:*

- События урона формируют русские строки в engine (ADR-0001): computeDamage возвращает DamageResult с поэкземплярными итогами и причинами обнуления; reducer/оркестрация (turn-machine-007/008/009) вызывает `appendEvent` (core/journal.ts) на каждое событие.
- Причина обнуления: иммунитет → «Урон обнулён: иммунитет к огню» (тип); фильтр Призрачного → «Урон обнулён: порог Призрачного 150, величина 100» (порог/величина). Строки русские, человекочитаемые.
- Нулевые события: сгорание с locked=0 → запись «Сгорание: закреплённая часть пуста, урон 0»; самоурон dealt=0 → запись «Самоурон нежити: 0». Не пропускаются.
- Структурный журнал (Foundation 004): appendEvent O(чанк), хеш-цепочка; не плоский массив. Тест: серия событий → length растёт, hash детерминирован; replay той же последовательности → идентичный журнал.
- Reject-путь: до appendEvent (Foundation 008 инвариант); length/hash не меняются.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001–008: величины урона/причины обнуления (computeDamage); здесь — журналирование.
- Story turn-machine-007/008/009: оркестрация событий (запись/сгорание/конец хода), вызов appendEvent.
- Foundation engine-core 004: структурный журнал (здесь — потребление).
- UI-рендер журнала (aria-live) — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: раздельные события
  - Given: ход с записью 200, Рыцарем 100, Поджиганием 6, атакой врага 30, Шипами 12
  - When: оркестрация + appendEvent
  - Then: журнал содержит отдельные записи каждого события (не одна сумма 348); русские строки
  - Edge cases: мутация «одна суммарная запись» → тест падает

- **AC-2**: обнулённые с причиной
  - Given: огонь 200 по Пылающему (иммунитет); урон 100 по Призрачному этаж 3 (порог 150)
  - When: computeDamage + журналирование
  - Then: записи «обнулён: иммунитет к огню» и «обнулён: порог Призрачного 150, величина 100»; события не исчезают
  - Edge cases: мутация «обнулённые не журналируются» → тест падает

- **AC-3**: нулевые события
  - Given: сгорание с locked=0; самоурон нежити dealt=0
  - When: журналирование
  - Then: записи урон 0 присутствуют (не исчезают бесследно)
  - Edge cases: мутация «пропуск нулевых» → тест падает

- **AC-4**: структурный журнал
  - Given: серия из N событий урона
  - When: appendEvent каждого; replay той же последовательности
  - Then: length растёт O(чанк); hash-цепочка детерминирована; replay → идентичный журнал (хеш совпадает); плоский append отсутствует
  - Edge cases: мутация «плоский [...journal,e]» → тест производительности/структуры падает

- **AC-5**: reject без записи
  - Given: нелегальное действие; journal.length=L, hash=H
  - When: reduce(state, illegal)
  - Then: rejected — русская причина; journal.length=L, hash=H (запись не добавлена)
  - Edge cases: несколько reject подряд — журнал не растёт; мутация «логировать reject» → тест падает

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/damage_journal.test.ts` — must exist and pass

**Status**: [x] Created and passing — 2026-11-24

**Evidence (2026-11-24)**:
- `tests/integration/engine/damage_journal.test.ts` — 32 теста, все зелёные (AC-1..5:
  раздельные события хода запись 200/Рыцарь 100/Поджигание 6/атака 30/Шипы 12 → 5 записей,
  не сумма 348; два экземпляра разбивки 200/5 раздельно; метки мгновенных источников
  Оледенение/Электризация/Ледяной/Магмовый/Обсидиановый/Дротик; обнулённые с русской
  причиной — «Урон обнулён: иммунитет к огню» (огонь 200 по Пылающему), «Урон обнулён:
  порог Призрачного 150, величина 100» (этаж 3), дательный падеж всех 4 типов
  (физическому/огню/холоду/святому), порог data-driven этаж 1→50/этаж 5→250; нулевые
  события — «Сгорание: закреплённая часть пуста, урон 0», «Самоурон нежити: 0»,
  нулевые атака/Шипы; структурный журнал — серия 300 событий length растёт,
  сегменты+tail, hash=звено последнего, инкрементальная цепочка H(prevHash,event),
  replay идентичен (journalsEqual/firstDivergence null/каноническая сериализация),
  per-append ≤ chunk+spine копий (счётчик, не wall-clock); reject — ROLL в choice →
  русская причина, journal.length/hash неизменны, серия reject не растит журнал,
  принятый RECORD растит на 1; чистота — глубокая заморозка входа, повтор идентичен).
- Реализация: `src/engine/src/damage/damage-journal.ts` — формирование GameEvent из
  DamageResult/величин: `recordDamageEvents`/`burnDamageEvents` (поэкземплярные итоги,
  обнулённые с причиной immune/ghost), `burnEvents`/`emptyBurnEvent` (locked=0 →
  нулевая запись не пропускается), `enemyAttackEvent`/`thornsEvent`/`undeadSelfDamageEvent`
  (атака/Шипы/самоурон E5 раздельно, dealt=0 журналируется). Порог Призрачного —
  registry.formulas.ghost_threshold × этаж (не литерал). Модуль только формирует события:
  appendEvent не вызывает (оркестрация — turn-machine-007/008/009), структурный журнал
  потребляет core/journal.ts (Foundation 004). Числа data-driven; игровых литералов нет.
- 6 мутаций с откатом в os.tmpdir: английская строка причины (appendEvent отвергает,
  /[а-яё]/i падает), пропуск нулевого сгорания, исчезновение обнулённых, одна суммарная
  запись вместо поэкземплярных, плоский [...journal,e] (счётчик копий O(N) > chunk+spine),
  логирование reject в reducer (length/hash растут) — все падают; после отката модуль чист.
- `npm run typecheck` — чисто; `npm run test:engine` — 801 passed (35 файлов);
  `npm run test:game` — 804 passed (36 файлов). Защищённые наборы не сломаны:
  compute_damage_core 34 / multiplier_groups 22 / cross_immunity_vulnerability 41 /
  ghost_filter 25 / situational_dice 31 / knight_instant 26 / incoming_damage 48;
  engine_isolation и hardcode guard чистые (damage-journal.ts скан clean);
  registry_pipeline зелёный; golden-snapshot не менялся.
- Координация: damage-journal.ts/damage_journal.test.ts — только story-009; модуль
  damage-context.ts соседней story-008 (ImplDamage008Preview) не тронут; core/journal.ts,
  compute-damage.ts, reducer.ts импортируются без изменений.

---

## Dependencies

- Depends on: Story 001 (DamageResult/причины), Foundation engine-core 004 (журнал) must be DONE
- Unlocks: turn-machine-007/008/009 (журналирование событий), golden-run