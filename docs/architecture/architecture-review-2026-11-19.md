# Architecture Review Report — 2026-11-19

> Date: 2026-11-19 (written 2026-11-20)
> Mode: /architecture-review full (независимая сессия; блокер gate 3)
> Engine: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8,
> Vitest 5.1.0, Playwright 1.65.1 (исключение /setup-engine, ADR-0005)
> GDDs Reviewed: 11 (10 систем + game-concept) + UX master-panel +
> interaction-patterns + accessibility-requirements
> ADRs Reviewed: 9 (0001–0008, 0010 — все Accepted)
> Baseline: [tr-baseline-2026-11-16.md](tr-baseline-2026-11-16.md) (120 TR, ID переиспользованы без перенумерации)

## Загружено и верифицировано

- design/RULES.md (полностью), все GDD design/gdd/, systems-index,
  design/registry/entities.yaml (включая tables), design/ux/master-panel.md,
  design/ux/interaction-patterns.md, design/accessibility-requirements.md.
- Все ADR + architecture.md v1.1 + control-manifest.md +
  architecture-traceability.md + tr-baseline + tr-registry.yaml (был пуст).
- docs/engine-reference/web/: VERSION.md, breaking-changes.md,
  deprecated-apis.md, current-best-practices.md, modules/ (7 файлов).
- docs/framework/technical-preferences.md, docs/OPEN_QUESTIONS.md (R1–R9,
  Q1–Q12), docs/OPEN_ISSUES.md, DECISIONS.md, DECISIONS-E.md,
  docs/testing/golden-run.md, gate-check 2026-11-16.
- docs/consistency-failures.md отсутствует —复发-паттернов нет.
- Stories (production/epics/) отсутствуют → Phase 3b RTM пропущена
  (pre-production; RTM выполняется после /create-stories).

**Фактические проверки (не только документы):**
- `npm run test:game` — 8/8 passed (Vitest 5.1.0; Node v22.23.2).
- `npm run typecheck` (tsc -b src/engine src/app + tests) — чисто.
- `tsc --noEmit -p tsconfig.json` в @gm/engine при `composite: true` — чисто
  (снимает сомнение о noEmit+composite в TS 7 native).
- Vitest engines: `^22.12.0 || ^24.0.0 || >=26.0.0` — локальный Node удовлетворяет.
- Консультация gm-engine-specialist (EngineAuditConsult, READ-ONLY) — completed;
  находки интегрированы (C1–C10, раздел Engine Specialist Findings).

---

## Traceability Summary

Total requirements: **120**
✅ Covered: **113**
⚠️ Partial: **7**
❌ Gaps: **0**
Foundation layer gaps: **0** (Determinism → ADR-0002/0006; Data → ADR-0008;
State → ADR-0002 + Phase 4; Save-Load → ADR-0010).

GDD не менялись после baseline 2026-11-16: wording-дрейфа нет, новых TR не
выявлено, все 120 ID зарегистрированы в tr-registry.yaml (version 1,
last_updated 2026-11-20). Матрица переверена против ADR-0006/0007/0008/0010,
которых не было при первой traceability.

### Полная матрица (120 TR)

| TR-ID | GDD | Requirement | ADR Coverage | Status | Примечание |
|---|---|---|---|---|---|
| TR-dice-scoring-001 | dice-scoring | Единица оценки — один завершённый бросок целиком; частичный ввод отклоняется движком | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-dice-scoring-002 | dice-scoring | `score_roll` — сериализуемая структура: сумма, типизированные экземпляры комбинаций, участвующие кости, незачётный остаток | ADR-0008; Phase 2 | ✅ | — |
| TR-dice-scoring-003 | dice-scoring | Экземпляры комбинаций хранятся в банке раздельно (поэкземплярная прокачка §4, §7) | ADR-0008; Phase 2 | ✅ | — |
| TR-dice-scoring-004 | dice-scoring | Разбивка — алгоритм максимальной суммы §1; двойное использование кости запрещено; детерминированный приоритет при равенстве | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-dice-scoring-005 | dice-scoring | Обязательства по фактическому числу костей (E1); стрит невозможен при <5; Дубль = 2 одинаковые незачётные при любом числе костей | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-dice-scoring-006 | dice-scoring | Зачётность = свойство грани (1/5); GM_OVERRIDE не меняет обязательства/сгорание | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-dice-scoring-007 | dice-scoring | Окно «после принятия, до оценки»; предикат легальности разбивки; нелегальная отклоняется без изменения состояния; журнал/replay фиксируют | ADR-0002; ADR-0007; Phase 4 (validateBreakdown) | ⚠️ | Инвалидация выбранной разбивки после замены грани (Удочка/Мошенник/Жвачка в окне до оценки) не зафиксирована — warning кросс-ревью 2026-11-16 не закрыт |
| TR-dice-scoring-008 | dice-scoring | Разбивка/сумма скрыты до раскрытия при ЗАПИСИ/сгорании (Q9); GM_OVERRIDE недоступен | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-dice-scoring-009 | dice-scoring | Одинаковые грани → идентичный сериализуемый результат в обоих режимах | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-dice-scoring-010 | dice-scoring | `dice_count` из реестра; локальных коэффициентов оценки нет | ADR-0008; Phase 2 | ✅ | — |
| TR-turn-machine-001 | turn-machine | Чистый `reduce(state, action)`; замкнутый union Action; PASS удалён (R1) | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-002 | turn-machine | Общий стол и банк независимы от владельца текущего хода (§2) | ADR-0002; Phase 4 (RunState) | ✅ | — |
| TR-turn-machine-003 | turn-machine | §3.1: эффект локации → восполнение руки (E1) → выбор костей; смерть от локации выбивает из инициативы (R7) | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-004 | turn-machine | §3.2: окно Мага → оценка/банк → Рыцарь → сгорание → обязательство; суб-порядок мгновенных и RNG фиксируется архитектурой | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-turn-machine-005 | turn-machine | §3.3: 0 незачётных/Дубль → «Перебросить все» без Каменного, банк сохраняется; цикл замыкается броском (R3) | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-006 | turn-machine | Не входит в переброс, остаётся до ЗАПИСИ; сброс стола при RECORD сохраняет слот/грань до конца боя | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-007 | turn-machine | Все незачётные; сужение отклоняется; три исхода §3.4 п.2 (R4) | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-008 | turn-machine | Закреп несгораем (R5); лимит base_lock_limit=1/бой (+Карандаш=2, E14); повторный LOCK обновляет снимок текущим банком | ADR-0008; ADR-0002; ADR-0007; Phase 2; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-009 | turn-machine | Урон = банк с множителями §4; обнуляет банк/закреп, сбрасывает стол (кроме Каменного), конец хода | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-010 | turn-machine | §3.5: урон закрепом → банк в 0 → конец хода; стол НЕ сбрасывается (R2) | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-011 | turn-machine | §3.7 7 шагов атомарно; тик Поджигания после каждого броска (R8); пропуск атаки при HP≤0 (R6) | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-012 | turn-machine | Максимума нет (Q12); calculated_character_hp — база не потолок; отрицательные HP допустимы | ADR-0008; Phase 2 | ✅ | — |
| TR-turn-machine-013 | turn-machine | Доп. ход сразу, враг не ходит, стакается — очередь в состоянии | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-turn-machine-014 | turn-machine | Игроки → классы → сид (given/random) → инициатива → Алтарь; сид фиксируется | ADR-0010; ADR-0006; Phase 3/4 | ⚠️ | INIT_RUN.seed опционален, record.seed сверочный: залогированный INIT_RUN обязан нести материализованный сид, иначе replay невоспроизводим (C2/NEW-8) |
| TR-turn-machine-015 | turn-machine | Русская причина; (state, action) детерминирован | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ | — |
| TR-damage-order-001 | damage-order | `compute_damage` — единственный расчёт; превью и факт с одинаковым контекстом | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-002 | damage-order | Порядок групп E4: пассивные → временные → ситуативные | ADR-0002; ADR-0006; ADR-0007; Phase 3/4 | ✅ | — |
| TR-damage-order-003 | damage-order | База по экземплярам; прокачка только к своему экземпляру | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-004 | damage-order | Ровно один тип из damage_types; Стеклянный наследует тип комбинации | ADR-0008; ADR-0007; Phase 2 | ✅ | — |
| TR-damage-order-005 | damage-order | Оледенение/Поджигание/Электризация/Магия крови/Ледяной/Магмовый — без множителей банка; Рыцарь E6 — полная сумма со всеми множителями | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-006 | damage-order | Урон комбинации → обновление банка → разрушение; стаки ×2×2 | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-007 | damage-order | Раскол 1/6 seeded RNG; урон грань×6; кубик выводится | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-008 | damage-order | ×2 по нежити в ход владельца → святой; до иммунитета/уязвимости/фильтра | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-009 | damage-order | Иммунитет обнуляет экземпляр; уязвимость ×2/×5 до фильтра, включая мгновенные | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-010 | damage-order | ghost_threshold 50×этаж к каждому экземпляру отдельно | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-011 | damage-order | = фактический урон по персонажу (модификаторы нежити да, персонажа/местности нет); физический, не святой, стакается с Шипами | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-damage-order-012 | damage-order | Каждое событие раздельно, включая обнулённые — с русской причиной | ADR-0002; ADR-0001; ADR-0004; ADR-0007; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-damage-order-013 | damage-order | Не изменяет RunState/RNG; в Пустыне скрыто | ADR-0002; ADR-0006; ADR-0001; ADR-0004; ADR-0007; Phase 3/4; Phase 1/2 (Presentation) | ✅ | — |
| TR-damage-order-014 | damage-order | Не клампится; фильтр Призрачного не к атакам врага; порядок Кетамина ÷2 — архитектура | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-classes-001 | classes | Рыцарь: первый личный бросок в бою; состояние per-Рыцарь; повторные классы | ADR-0002; Phase 4 (RunState) | ✅ | — |
| TR-classes-002 | classes | Одно зачарование одной кости после броска (или пропуск); Оледенение урон сразу; замена; переброс снимает | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-classes-003 | classes | Поле кости стола, сериализуемо; переход при сбросе/конце боя — архитектура | ADR-0002; Phase 4 (RunState: зачарование — поле кости) | ⚠️ | Явный переход при сбросе стола/конце боя не зафиксирован: судьба зачарования Каменного (остаётся до конца боя) и граница боя не описаны |
| TR-classes-004 | classes | Модификаторы последнего Мага на кости; бейдж владельца | ADR-0002; Phase 4 (RunState) | ✅ | — |
| TR-classes-005 | classes | Цель Маг в конце хода; лечение сумма граней; мёртвый отклоняется; не урон | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-classes-006 | classes | Тик в конце каждого броска ровно раз; снимает Оледенение | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-classes-007 | classes | Оледенение/Поджигание отклоняются без изменения счётчика/окна | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-classes-008 | classes | Оледенение тушит сразу; Поджигание не срабатывает | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-classes-009 | classes | Наложение на скрытую грань; урон к фактическому HP сразу, величина скрыта; HP не замораживается | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-combo-001 | combo-upgrades | 7 независимых шкал; upgrade_level→multiplier из §7 | ADR-0008; Phase 2 | ✅ | — |
| TR-combo-002 | combo-upgrades | Уровни в состоянии забега, общие; повтор класса не создаёт шкал | ADR-0002; ADR-0010; Phase 4 (RunState); Phase 3/4 | ✅ | — |
| TR-combo-003 | combo-upgrades | Повышение не меняет базовые очки банка; превью отражает новый уровень | ADR-0002; Phase 4 (RunState) | ✅ | — |
| TR-combo-004 | combo-upgrades | Превышение отклоняется; максимизированная ветка некликабельна (E21) | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ | — |
| TR-combo-005 | combo-upgrades | Отсутствие записи = базовое состояние | ADR-0008; Phase 2 | ✅ | — |
| TR-combo-006 | combo-upgrades | Закреп снимок при сгорании получает поэкземплярные множители (E14) | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-combo-007 | combo-upgrades | Полный сброс очищает уровни (§5.4) | ADR-0010; Phase 3/4 | ✅ | — |
| TR-run-001 | run-floors | Маршрут генерируется заранее seeded RNG, скрыт; узлы по порядку; успех после последнего босса | ADR-0002; ADR-0006; ADR-0010; ADR-0006 (pending ADR-0009); Phase 3/4 | ✅ | — |
| TR-run-002 | run-floors | Просмотр/Оракул/рендер не перегенерируют; тот же сид воспроизводит | ADR-0002; ADR-0006; ADR-0006 (pending ADR-0009); Phase 3/4 | ✅ | — |
| TR-run-003 | run-floors | Раскрывает сгенерированную карту без перегенерации | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-run-004 | run-floors | Монстр/разновидность/локация seeded RNG; список §8.2; HP/атака §8.2 + эффект §8.3 | ADR-0002; ADR-0006; ADR-0008; ADR-0006 (pending ADR-0009); Phase 3/4; Phase 2 | ✅ | — |
| TR-run-005 | run-floors | burning/frozen/ghost_variant реестра; immunity/vulnerability в порядке §4 | ADR-0008; ADR-0002; ADR-0007; Phase 2; Phase 1/4 (Core) | ✅ | — |
| TR-run-006 | run-floors | Урон = сумма граней Nд6; временные исчезают после броска; «Автоматические броски» переключает ввод без изменения результата | ADR-0002; ADR-0007; Phase 4 (SET_AUTO_ROLLS) | ⚠️ | Действие ручного ввода граней/урона врага при выключенных «Автоматических бросках» отсутствует в union; ENTER_FACES покрывает только обязательство игрока — C11 |
| TR-run-007 | run-floors | Последний завершённый ход врага (грани д6) в состоянии; очищается при начале боя | ADR-0002; Phase 4 (RunState) | ✅ | — |
| TR-run-008 | run-floors | Вулкан/Айсберг д6 + −1 Ледяным в начале хода; Болото после шага 7 (≤1/бой); Проклятый дом шаг 4 при HP>0; Полянка без эффектов | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-run-009 | run-floors | Затопленный не занимает слот/не бросается/свойств не теряет; возврат Удочкой; Каменный нет (E2) | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-run-010 | run-floors | HP÷этаж дробные как есть | ADR-0008; Phase 2 | ✅ | — |
| TR-run-011 | run-floors | Гибель одного — пропуск инициативы; полная — сброс забега (§5.4) | ADR-0010; ADR-0002; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-rewards-001 | rewards | Сундук/золото генерируются заранее, выдача однократно при проверке смерти врага | ADR-0002; ADR-0006; Phase 3/4; Phase 4 (RunState) | ✅ | — |
| TR-rewards-002 | rewards | Золото общее (не отрицательное); предметы личные; обмен только через сделки | ADR-0008; Phase 2 | ✅ | — |
| TR-rewards-003 | rewards | Артефакты уникальны (множество встреченных); кубики/расходники дублируются; равномерный выбор [ДОПУЩЕНИЕ] | ADR-0002; ADR-0006; ADR-0008; Phase 3/4; Phase 2 | ✅ | — |
| TR-rewards-004 | rewards | Детерминированные переходы seeded RNG; окно без действия не продвигает RNG | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-rewards-005 | rewards | Одна кость, сначала бродяга, без модификаторов; ничья переброс; ставка у владельца; выигрыш того же вида | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-rewards-006 | rewards | 2 одного вида; скрыто до подтверждения; атомарная сделка; невалидный набор не расходует RNG | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-rewards-007 | rewards | Костёр=Лагерь: шкала+классы+лечение 50% расчётного атомарно; без потолка | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-rewards-008 | rewards | Цены/лимиты; нехватка отключает покупку без изменения кошелька/RNG | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-rewards-009 | rewards | undo/redo в union нет; replay по журналу | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-artifacts-001 | artifacts | Записи реестра unique_per_run; принадлежность персонажу; после гибели исчезают | ADR-0008; Phase 2 | ✅ | — |
| TR-artifacts-002 | artifacts | 20×этаж к текущему HP; пересчёт на разницу; утрата вычитает бонус без смерти | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-artifacts-003 | artifacts | Часы/Карандаш/Удочка/Мошенник в состоянии боя; сброс нового боя; израсходован — отклонение | ADR-0002; Phase 4 (RunState) | ✅ | — |
| TR-artifacts-004 | artifacts | 0 зачётных → переброс вместо сгорания, 1/бой, = REROLL | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-artifacts-005 | artifacts | Окно после принятия до оценки; грань д6 врага (кроме Каменного/временных); сброс зачарования; нестандартный→обычный необратимо; 1/бой; возврат из Болота тот же заряд | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-artifacts-006 | artifacts | Предикат вычисляется движком, отдаётся UI как состояние | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ | — |
| TR-artifacts-007 | artifacts | Снимает обязательный переброс только при Дубле | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-consumables-001 | consumables | Личные одноразовые; свой ход; списание у владельца; повтор отклоняется | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-consumables-002 | consumables | Флаг per-персонаж, 1 ход, не стакается; ×2 у использовавшего; временная группа compute_damage | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-consumables-003 | consumables | Факт употребления в границах этажа отдельно от длительности — предикат Кетамина | ADR-0008; ADR-0002; Phase 2; Phase 4 (RunState) | ✅ | — |
| TR-consumables-004 | consumables | 2 Пива подряд за бой → дебафф-пропуск хода | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-consumables-005 | consumables | ÷2 входящий урон владельца весь бой; Пиво на этаже отключает/расходует без эффекта | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-consumables-006 | consumables | Выбор до броска; как переброс; зачарование сбрасывается; 1 бросок; Каменный нельзя | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-consumables-007 | consumables | Физический урон seeded RNG через §4; временный кубик исчезает | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-consumables-008 | consumables | Пончик +HP без потолка; Кофе доп. ход очередью, мёртвого не воскрешает | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-001 | custom-dice | Экземпляр: грань, зачётность, тип, владелец, зачарование+Маг, счётчик Ледяного, затопление, временность (§2) | ADR-0008; Phase 2 | ✅ | — |
| TR-custom-dice-002 | custom-dice | Владелец заменяет обычную кость своей; dice_count и идентичность сохраняются | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-003 | custom-dice | score_roll сообщает участие экземпляра в комбинации | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-004 | custom-dice | 1/бой, выбор после броска, зачарование не сбрасывается | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-005 | custom-dice | Счётчик 3; огонь −1 (Вулкан); при 0 тает; холод=грань при ЗАПИСИ | ADR-0002; ADR-0007; Phase 4 (RunState); Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-006 | custom-dice | Огонь=грань; Оледенение → Обсидиановый (владелец/идентичность); вода неактивна | ADR-0002; ADR-0007; Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-007 | custom-dice | Слот выводится; восполнение в начале следующего хода; разрушение после урона+банка | ADR-0002; ADR-0006; ADR-0007; Phase 3/4; Phase 1/4 (Core) | ✅ | — |
| TR-custom-dice-008 | custom-dice | Сид+действия воспроизводят грани/расколы/разрушения/журнал | ADR-0002; ADR-0006; Phase 3/4 | ✅ | — |
| TR-ux-001 | ux | Тонкий клиент reducer; состояние из Zustand; изменения только Action | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-002 | ux | rollPolicy из движка; вторая реализация классификации запрещена | ADR-0002; ADR-0007; ADR-0001; ADR-0004; Phase 1/4 (Core); Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-003 | ux | Враги верх / поле центр / партия низ; сумка слева, свиток справа, иконки; 1280×720 и 1920×1080 | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-004 | ux | Деревянный резной стол; поле меняет палитру/погоду; мультяшный вектор | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-005 | ux | Недоступное действие видимо + русская причина aria-describedby; store хранит последнее отклонение | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-006 | ux | data-testid; window.__GAME__ dev-only | ADR-0001; ADR-0004; Phase 1/2 (Presentation); technical-preferences budgets | ✅ | — |
| TR-ux-007 | ux | Светлая окантовка + модалка подробностей; клавиатура Enter/Esc | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-008 | ux | Без одного цвета; порядок фокуса; aria-disabled мёртвые; aria-live; Playwright+axe | ADR-0001; ADR-0004; Phase 1/2 (Presentation); technical-preferences budgets | ✅ | — |
| TR-ux-009 | ux | Клик/клавиши граней; буфер rollPolicy; полный ENTER_FACES; «Автоматические броски» | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-010 | ux | «СЕЙЧАС НА КОСТЯХ» через score_roll без мутации; в Пустыне скрыт | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-011 | ux | Индикатор «принят, не оценён»; Маг/GM_OVERRIDE/Удочка/Мошенник; триггер оценки — контракт Action | ADR-0002; Phase 4 (union 17 типов) | ⚠️ | Триггер оценки (действие, закрывающее окно Мага/GM_OVERRIDE/Удочка/Мошенник) отсутствует в замкнутом union; UX делегирует контракт архитектуре — C11 |
| TR-ux-012 | ux | Грани/сумма/разбивка/превью/закреп скрыты; видны зачётность/остаток закреплений/HP врага; Удочка вслепую | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-013 | ux | Монстр/разновидность/локация/HP/атака/нежить/порог/повержен; вне боя «Врага нет» | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-014 | ux | Имя/класс/HP+расчётное/метки/очередь Кофе/Пиво/Кетамин; инвентарь без передачи | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-015 | ux | Этаж/узел/сид/режим/«Автоматические броски»/золото; смена сида — действие настройки | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-016 | ux | «В Болоте»; заряды у владельца; журнал раздельных событий | ADR-0002; ADR-0001; ADR-0004; Phase 4 (RunState); Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-017 | ux | Гибель партии → экран поражения + новый забег (§5.4); граница MVP | ADR-0010; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-018 | ux | Версия RunState + сид + журнал Action; экспорт/импорт JSON; несовместимая версия не играется | ADR-0010; Phase 3/4 | ⚠️ | Пошаговая полная сериализация RunState с растущим журналом = O(N²) CPU/байт при лимите 10 МБ; представление журнала и инкрементальное сравнение не закреплены (C2, HIGH) |
| TR-ux-019 | ux | Нет Math.random/Date.now/DOM; RNG только принятыми действиями | ADR-0002; ADR-0006; Phase 3/4; technical-preferences budgets | ✅ | — |
| TR-ux-020 | ux | Физика/виртуал одинаковый итог; раздельные RNG-потоки — архитектура | ADR-0006; Phase 3/4 | ⚠️ | Requirements: равенство modulo rng.playerRolls и mode-записей журнала; Validation: «идентичные RunState/журнал». Компаратор golden-run не определён (C3) |
| TR-ux-021 | ux | Доступность из состояния после reduce; без UI-таймеров | ADR-0002; ADR-0006; ADR-0001; ADR-0004; Phase 3/4; Phase 1/2 (Presentation) | ✅ | — |
| TR-ux-022 | ux | Весь UI/журнал/причины на русском | ADR-0001; ADR-0004; Phase 1/2 (Presentation) | ✅ | — |

### Coverage Gaps (no ADR exists)

❌ Gaps: нет. Все 120 требований адресованы ADR и/или секциями architecture.md.
7 ⚠️ — контрактные пробелы и doc-drift (см. ниже), не отсутствие решений.

### Partial-требования (7) — что именно не закрыто

1. **TR-ux-011** — триггер оценки: UX-спека («Фаза бросок принят, но не оценён»)
   явно делегирует действие, запускающее оценку, контракту Action при архитектуре.
   В замкнутом union (17 типов, architecture.md Phase 4) такого действия нет.
   Суб-порядок §3.2 зафиксирован ADR-0007, но чем закрывается окно
   Мага/GM_OVERRIDE/Удочка/Мошенник — не определено. → C11.
2. **TR-dice-scoring-007** — инвалидация выбранной разбивки GM_OVERRIDE после
   замены грани (Удочка/Мошенник/Жвачка в том же окне до оценки) не зафиксирована;
   warning кросс-ревью 2026-11-16 («Удочка в окне до оценки») остался незакрытым.
   Предикат validateBreakdown есть, но повторная проверка после мутации граней
   не описана. → C11.
3. **TR-turn-machine-014** — INIT_RUN.seed?: number опционален, record.seed —
   только сверочный (ADR-0010): залогированный INIT_RUN обязан содержать
   материализованный сид (app разрешает random→конкретное до логирования),
   иначе replay невоспроизводим. → C2/NEW-8.
4. **TR-classes-003** — явный переход зачарований при сбросе стола (RECORD) и
   завершении боя не зафиксирован: сброс удаляет кости (поле исчезает неявно),
   но судьба зачарования Каменного (слот/грань сохраняются до конца боя, E2)
   и граница боя не описаны. GDD делегирует «фиксируется при архитектуре».
5. **TR-run-006** — при выключенных «Автоматических бросках» результат вводится
   ГМом (E3, UX, run-floors-enemies AC), но действие ручного ввода граней/урона
   врага отсутствует в union; ENTER_FACES покрывает только обязательство игрока.
   SET_AUTO_ROLLS переключает флаг без канала ввода. → C11.
6. **TR-ux-018** — ADR-0010 требует «сравнение сериализованного RunState/RNG/HP/
   стола/банка/журнала на каждом шаге»; журнал — растущий массив внутри RunState
   → полная сериализация на каждом из N шагов = O(N²) байт при лимите 10 МБ.
   Заявление «replay O(N)» неверно при наивной реализации; представление журнала
   (структурное разделение) и инкрементальное сравнение не закреплены. → C2 (HIGH).
7. **TR-ux-020** — ADR-0006 Requirements: равенство итогов modulo rng.playerRolls
   и mode-специфичных записей журнала; Validation Criteria: «идентичные
   RunState/журнал». Компаратор golden-run не определён — тест равенства режимов
   упадёт by design. → C3.

---

## Cross-ADR Conflicts

Прямых ADR↔ADR конфликтов владения данными, интеграционных контрактов,
бюджетов и циклов зависимостей **нет** (таблица ownership согласована;
граф ацикличен). Конфликты — между Accepted ADR и мастер-документом/
манифестом/справочником/инфраструктурой:

### C1 🔴 architecture.md + control-manifest.md vs ADR-0010/ADR-0006
- **Type**: State management / Integration contract.
- **architecture.md:249–251, control-manifest.md:35 claim**:
  `createInitialState: игроки→классы→сид (given|random через RNG)→инициатива`;
  отдельный шаг `run.generateRun(seed)` вне reduce.
- **ADR-0010 claim**: blank-state `createInitialState(version)`; конфигурация
  только через INIT_RUN (обязательный первый action); record.seed сверочный.
  **ADR-0006 claim**: случайный сид порождает app (crypto.getRandomValues),
  engine только принимает число.
- **Impact**: control-manifest — actionable rules sheet для имплементеров;
  текущий текст учит второму каналу мутации (карта попадает в RunState мимо
  Action) и невоспроизводимому init. Генерация маршрута должна происходить
  внутри обработчика INIT_RUN (мировой RNG).
- **Resolution**: (1) синхронизировать architecture.md Phase 3 init-order и
  control-manifest с ADR-0010/0006, перегенерировать манифест; (2) явно
  зафиксировать generateRun внутри INIT_RUN.

### C2 🔴 ADR-0010 vs performance budgets (O(N²) replay/журнал)
- **Type**: Performance budget.
- **ADR-0010 claims**: «replay O(N)», пошаговое сравнение сериализованного
  состояния на каждом шаге; журнал ≤ 10 МБ.
- **technical-preferences claims**: reduce ≤ 5 мс, атомарный конец хода ≤ 16 мс,
  вкладка ≤ 256 МБ.
- **Impact**: наивный иммутабельный append `[...journal, e]` копирует N ссылок
  на каждый reduce → O(N²) копирований за забег/replay; полная сериализация
  на каждом шаге сравнения — O(N²) байт (десятки ГБ memcpy на лимите).
  GC-churn угрожает 16 мс цепочке и 60 fps ввода на длинных забегах.
- **Resolution**: закрепить структурно-разделяемый журнал (сегментированный
  массив/rope: append копирует последний чанк + spine) и инкрементальное
  сравнение (хеш-цепочка журнала/сравнение суффикса); полную пошаговую сверку
  оставить golden-run тестам, production replay — финальное состояние +
  первая дивергенция. Ревизия ADR-0010 до старта кодинга.

### C3 🟡 ADR-0006 internal: Requirements vs Validation Criteria
- **Type**: Integration contract (внутри ADR).
- Requirements (:50–55): равенство modulo rng.playerRolls и mode-записей
  журнала. Validation (:161): «идентичные RunState/журнал».
- **Impact**: компаратор golden-run, не исключающий playerRolls/mode-записи,
  падает by design; имплементер не знает, что сравнивать.
- **Resolution**: определить компаратор равенства режимов в ADR-0006/
  control-manifest (исключить rng.playerRolls и mode-специфичные записи журнала).

### C4 🟡 ADR-0006: RNG-контракт не закреплён до эталона
- **Type**: Integration contract / Determinism.
- Decision: mulberry32 (:62, :83); Risks: «mulberry32/xoshiro» (:140) —
  алгоритм не зафиксирован однозначно. `derive(seed, SPLIT_*)`, значения
  SPLIT_WORLD/SPLIT_PLAYER, нормализация сида (>>> 0, seed > 2^32), валидация
  bound (≤0/нецелое) не специфицированы; ADR отсылает к «контракту RNG-модуля»,
  которого нет.
- **Impact**: первый golden-эталон станет имплементер-зависимым; мутационная
  проверка чувствительности потеряет смысл.
- **Resolution**: закрыть в control-manifest/ADR-0006 до записи эталона
  (не блокирует gate, блокирует golden-run). Специалист: MEDIUM-HIGH.
  32-битное состояние mulberry32 для dice-roguelite достаточно (LOW).

### C5 🔴 engine-reference/web/modules vs ADR-0002/ADR-0010 (doc-drift)
- **Type**: Integration contract.
- **zustand.md:31**: `result.rejected.reason` — против закреплённого
  `Transition.rejected: string | null` (TS-ошибка компиляции);
  **:26**: `createInitialState(seed)` — против `createInitialState(version)`;
  пример store не ведёт Action-лог (ADR-0010 делает app-store владельцем лога:
  append при rejected === null).
- **vitest.md:30**: третья сигнатура `createInitialState({ seed: 42 })`;
  **:31–32**: `reduce(state, {type:'ROLL'})` на blank-state ожидает
  `rejected === null` — корректный движок обязан отклонить (первый action —
  INIT_RUN, reject вне фазы). Пример учит нелегальному переходу как happy-path.
- **Impact**: справочник — именно тот документ, который агенты читают
  post-cutoff; имплементер, копирующий пример, теряет replay и получает
  нерабочий контракт. HIGH для имплементеров.
- **Resolution**: синхронизировать оба примера с Accepted ADR-0002/0010
  (включая Action-лог и INIT_RUN-первый).

### C6 🟡 architecture.md: устаревшие секции ADR Audit / Required ADRs / Open Questions
- **Type**: Documentation drift (ложные блокеры).
- ADR Audit (:400, :407–408) требует «обновить сигнатуру ADR-0002» — ревизия
  уже выполнена (:5, :54–62). Required ADRs / Open Questions (:437–441,
  :447–459, :510–513) перечисляют ADR-0006/0007/0008/0010 как «написать до
  кодинга» — все Accepted.
- **Impact**: ложный блокер для gate-check и ложное «условие до кодинга».
- **Resolution**: обновить секции под фактический статус ADR.

### C7 🟡 ADR-0008: инфраструктурные пробелы registry
- **Type**: Integration contract / Build.
- `type Registry` в Key Interfaces (:91–99) не содержит `tables` (добавлены
  решением автора A, :76–86); formulas/entities — только комментарием.
- npm `prebuild` автозапускается только перед `build`: `tsc -b`, `tsc --noEmit`
  и `vitest` его не триггерят. Стратегия артефакта (коммит + CI-сверка дрейфа
  vs gitignore + явная генерация во всех командах) не выбрана (:127
  «генерация в CI/pre-commit» двусмысленно); src/engine/.gitignore не игнорирует
  src/data/registry.ts → артефакт коммитабелен.
- Детерминированность вывода генератора (сортировка ключей, без timestamp)
  не закреплена — нужна для стабильности tsbuildinfo/CI-сверки.
- **Resolution**: ревизия ADR-0008: tables в типе Registry, выбранная стратегия
  артефакта + явная цепочка генерации перед typecheck/test, детерминированный
  вывод. Генератор писать .mjs/plain JS (не импортировать typescript — запрет
  программного API до 7.1 соблюдён). Vite 8 CJS interop к генератору не
  применяется (plain Node, yaml@2 dual ESM/CJS) — non-issue.

### C8 🟡 ADR-0007: интерфейсные шероховатости
- **Type**: Integration contract (MEDIUM-LOW).
- `applyIncomingDamage(state, target, raw): RunState` — возврат только RunState
  заставляет вызывающего добывать «фактический урон» для самоурона E5 диффом HP
  или парсингом журнала (хрупко); чище `{ state, dealt }`.
- Семантика `splitDraw?: number` не закреплена (сырая грань д6 vs решённый
  boolean раскола).
- `previewDamage(state)` и reducer собирают DamageContext независимо — нужен
  единый `buildDamageContext(state)`, иначе превью и факт разъедутся на сборке
  контекста, а не на расчёте.
- applyIncomingDamage держать internal (не публичный экспорт @gm/engine как
  канал мутации для app).
- **Конфликта с инвариантом «единственный переход — reduce» НЕТ** (специалист
  CONFIRM): инвариант относится к публичной границе пакета; внутренняя
  функциональная декомпозиция reduce — стандартный паттерн.

### C9 🟡 src/engine/tsconfig.json: exclude тестов
- **Type**: Build / Infrastructure.
- `include: ["src"]` без `exclude` при конвенции colocation-тестов
  (technical-preferences: тесты *.test.ts рядом с модулем): composite +
  emitDeclarationOnly начнёт эмитить .d.ts тестов в dist/ и тайпчекать
  vitest-импорты с `types: []` / `lib: es2023`.
- **Resolution**: добавить `exclude: ["src/**/*.test.ts"]` или отдельный
  tsconfig для тестов до появления тестов.

### C10 ⚪ LOW: scope лимита памяти
- technical-preferences: «RunState + журнал ≤ 10 МБ» vs ADR-0010: «журнал ≤ 10 МБ»
  — разный scope. Унифицировать формулировку.

### C11 🟡 Замкнутый union Action неполон относительно UX/GDD
- **Type**: Integration contract (Core).
- Нет действия-триггера оценки (TR-ux-011) и действия ручного ввода граней/урона
  врага при выключенных «Автоматических бросках» (TR-run-006).
- Инвалидация GM_OVERRIDE после замены грани в окне до оценки не описана
  (TR-dice-scoring-007).
- Переключатель физического/виртуального режимов может быть app-local
  (ADR-0006: выбор потока по типу события, не по режиму UI) — допустимо, но
  должно быть явно зафиксировано, чтобы имплементер не добавил режим в RunState
  без необходимости.
- **Resolution**: ревизия ADR-0002/0007 + architecture.md Phase 4: расширить
  union явно (новые действия — через замкнутый union, не мимо него), описать
  инвалидацию оверрайда и переход зачарований при сбросе/конце боя
  (TR-classes-003).

---

## ADR Dependency Order

Все `Depends On` ссылаются на Accepted ADR — неразрешённых зависимостей нет.
Циклов нет (подтверждено gate-check 2026-11-16 и повторной проверкой).

### Recommended ADR Implementation Order (topologically sorted)

```
Foundation (no dependencies):
  1. ADR-0001: Изоляция движка
  2. ADR-0002: Детерминированный reducer (ревизия Transition выполнена)
  3. ADR-0003: Layout src/ (требует 0001, 0002)
  4. ADR-0006: RNG-потоки (требует 0002)
Depends on Foundation:
  5. ADR-0004: Offline-панель (требует 0001, 0002, 0003)
  6. ADR-0005: Исключение /setup-engine (требует 0003; процессное)
  7. ADR-0008: Registry-конфиг (требует 0003)
  8. ADR-0007: Порядок урона (требует 0002, 0006)
  9. ADR-0010: Replay/персистентность (требует 0002, 0004, 0006)
Pending (не блокеры Foundation):
  ADR-0009: Генерация забега — до Feature/run историй
  ADR-0011: UI-архитектура — до e2e
```

⚠️ Неразрешённых зависимостей и 🔴 циклов: нет.

---

## GDD Revision Flags (Architecture → Design Feedback)

Механических противоречий GDD проверенному стеку нет (внешнего игрового движка
нет; HIGH-RISK engine-находок, меняющих механику, не выявлено). Flags —
синхронизация производных документов с Accepted ADR и реестром решений:

| Документ | Допущение | Реальность (ADR/канон) | Действие |
|---|---|---|---|
| design/ux/master-panel.md:142 | «случайный сид и инициатива создаются движком через seeded RNG, панель не генерирует случайность сама» | ADR-0006: случайный сид — app crypto.getRandomValues, engine принимает число; E24: инициативу выбирает мастер (INIT_RUN.initiative) | Правка UX (механика не меняется) |
| design/ux/master-panel.md:342–344 | «до его принятия формулировка фиксирует целевой инвариант, а не реализованный контракт» | ADR-0006 Accepted — инвариант стал контрактом (равенство modulo playerRolls) | Правка UX |
| docs/testing/golden-run.md:60–64 | «затронутые E1–E24 сценарии не включаются в эталон до решения автора» | E1–E24 закрыты 2026-11-16 (DECISIONS-E) | Правка doc |
| docs/OPEN_QUESTIONS.md:193 (Q7) | «при расколе 6д6 — отдельный экземпляр урона» | E4 заменил на грань×6 (obsidian_split_multiplier); канон §12 актуален | Реестр решений — эскалация автору (агенты не правят) |
| design/RULES.md:3 | «Движок (`packages/engine`) обязан соответствовать» | ADR-0003: workspace src/engine | Канон — эскалация автору (косметика пути) |

Статусы систем в systems-index менять не требуется: flags не затрагивают
механику GDD-систем (все Synced; Approved после повторного /design-review).

---

## Engine Compatibility Issues

### Engine Audit Results
- Engine: Web DOM — TS 7.0.2 / React 19.3.1 / Zustand 5.1.0 / Vite 8.3.8 /
  Vitest 5.1.0 / Playwright 1.65.1.
- ADRs with Engine Compatibility section: **9/9**.
- Version consistency: **9/9** согласованы; stale-версий нет.
- Deprecated API references: **0** (grep по списку deprecated-apis.md:
  rollupOptions/manualChunks/esbuild/baseUrl/node10/forwardRef/defaultProps/
  ReactDOM.render/vi.mock/workspace.ts — чисто).
- Post-Cutoff APIs Used: единственный — ADR-0008 (Vite 8 static import /
  build-time генерация); сверен с modules/vite.md (Rolldown/Oxc,
  build.rolldownOptions) — противоречий между ADR нет.
- Missing Engine Compatibility sections: нет.

### Engine Specialist Findings (gm-engine-specialist, EngineAuditConsult)

Специалист CONFIRM по существу всех решений: два RNG-потока, чистые
helper-функции внутри единственного публичного reduce, prebuild-генерация
registry, replay по журналу Action без массива снимков — инженерно состоятельны
для пинов стека. Пересмотра архитектуры не требуется.

Подтверждённые/добавленные находки (интегрированы в C1–C10):
- NEW-1 (HIGH): init-flow architecture.md/control-manifest против ADR-0010/0006 → C1.
- NEW-9 (HIGH): O(N²) CPU replay/журнал → C2.
- NEW-5 (MEDIUM-HIGH): RNG-контракт до эталона → C4.
- NEW-4 (MEDIUM): Validation vs Requirements ADR-0006 → C3.
- NEW-8 (MEDIUM): материализованный сид в INIT_RUN; semantics
  createInitialState(version) при единственном reducer текущей версии → C2/C11.
- NEW-7 (MEDIUM): registry tables/prebuild/детерминизм вывода → C7.
- NEW-6 (MEDIUM-LOW): applyIncomingDamage {state, dealt}, splitDraw semantics,
  buildDamageContext, internal-статус → C8.
- NEW-3 (MEDIUM): exclude тестов в engine tsconfig → C9.
- NEW-2 (MEDIUM): устаревшие секции architecture.md → C6.
- zustand.md/vitest.md doc-drift (HIGH для имплементеров) → C5.

CHALLENGE-as-non-issue (проверено специалистом, рисков нет):
- TS7 template-literal Unicode: контракты не содержат type-level строковых
  утилит; registry генерирует plain ASCII snake_case литералы. LOW/non-issue.
- Vite 8 CJS interop для yaml-генератора: генератор вне Vite (plain Node),
  yaml@2 dual ESM/CJS → правила interop Vite не применяются. Non-issue.
- Vitest 5 clearMocks: engine-тесты чистые, без моков; накопленная история
  моков не используется. Non-issue для engine (актуально для будущих app-тестов).
- React 19.3: offline SPA без SSR/RSC; ref-as-prop/Activity/ViewTransition
  опциональны; удалённые API в ADR не используются. Non-issue.
- --checkers order-dependent diagnostics: влияет только на порядок диагностик,
  не на runtime-детерминизм; зафиксировать одинаковое значение в CI/local —
  гигиена. LOW.
- Состав union: engine-core.md «17 типов» — пересчитано, ровно 17, PASS
  отсутствует. Консистентно.
- mulberry32 32-bit: для dice-roguelite (тысячи draws) статистически достаточно;
  период 2^32 и birthday-коллизии ~2^16 не релевантны длине партии. LOW.

### CI-замечание (вне ADR)
- .github/workflows/test.yml — Node 20 и только OCGS-тесты (npm test);
  tests.yml — Node 22 + typecheck + test:game (актуальный). Vitest 5 требует
  Node ≥22.12 (engines ^22.12.0 || ^24 || >=26). Устаревший test.yml привести
  к Node ≥22.12 или удалить дубль, чтобы CI не валился на игровых тестах.

---

## Architecture Document Coverage

- Все 10 систем systems-index + UX master-panel присутствуют в Layer Map /
  Module Ownership / Data Flow / API Boundaries. Orphaned-архитектуры нет
  (каждый модуль ↔ GDD/UX).
- Data Flow покрывает все межсистемные потоки GDD: бросок→оценка→банк→урон→
  конец хода→награды/продвижение; replay/save-load; init; UI↔engine.
- API boundaries поддерживают интеграционные требования GDD, кроме пробелов
  C11 (триггер оценки, ручной ввод врага, инвалидация оверрайда).
- **Расхождение слоёв (LOW)**: systems-index относит combo-upgrades и
  run-floors-enemies к Core; architecture.md — к Feature. Архитектурная
  переклассификация допустима (зависимости от Core сохранены, Foundation
  покрыт), но стоит зафиксировать явно, чтобы gate/epic-планирование не
  расходилось с индексом.

---

## Verdict: CONCERNS

- Все 120 требований адресованы (113 ✅ / 7 ⚠️ / 0 ❌); Foundation/Core gaps: 0.
- Блокирующих ADR↔ADR конфликтов нет; канон полон, реализация ему не противоречит.
- До старта кодинга обязательны: C1 (манифест/init-flow учит второму каналу
  мутации), C2 (O(N²) replay/журнал vs бюджеты), C4 (RNG-контракт до эталона),
  C5 (справочник учит нерабочему контракту) и 7 partial-контрактов (C11 и др.).
- Это spec-completion + doc-sync, не redesign: специалист подтверждает, что
  архитектурного пересмотра не требуется.

### Blocking Issues (must resolve before coding, not before gate)

1. C1 — синхронизировать control-manifest + architecture.md init-order с
   ADR-0010/0006; generateRun внутри INIT_RUN.
2. C2 — ревизия ADR-0010: структурно-разделяемый журнал + инкрементальное
   сравнение replay + материализованный сид в логируемом INIT_RUN.
3. C4 — закрепить RNG-алгоритм/derive/SPLIT/нормализацию/компаратор в
   control-manifest до записи golden-эталона.
4. C5 — синхронизировать engine-reference zustand.md/vitest.md с ADR-0002/0010.
5. C11 — расширить union явно (триггер оценки, ручной ввод врага), описать
   инвалидацию GM_OVERRIDE и переход зачарований при сбросе/конце боя.

### Required ADRs (prioritised, most foundational first)

1. **Ревизия ADR-0010** (replay/журнал/INIT_RUN-сид) — Foundation, C2.
2. **Ревизия ADR-0006** (PRNG-контракт + компаратор режимов) — Foundation, C3/C4.
3. **Ревизия ADR-0002/0007 + architecture.md Phase 4** (union: триггер оценки,
   ручной ввод врага; инвалидация оверрайда; переход зачарований;
   {state, dealt}/buildDamageContext/internal) — Core, C8/C11.
4. **Синхронизация control-manifest + architecture.md + engine-reference**
   (не новый ADR; doc-sync) — C1/C5/C6/C7.
5. **ADR-0009** (генерация забега/контента) — Feature, до run/rewards историй.
6. **ADR-0011** (UI-архитектура/доступность) — Presentation, до e2e.
7. Инфраструктура: exclude тестов в engine tsconfig (C9); стратегия артефакта
   registry + явная генерация перед typecheck/test (C7); Node ≥22.12 в test.yml.

---

## Handoff

- **Immediate actions**: ревизии ADR-0010/0006 (Foundation) → синхронизация
  control-manifest/architecture.md/engine-reference → расширение union
  (ADR-0002/0007) → ADR-0009/0011 по мере подхода к соответствующим историям.
- **Gate guidance**: после закрытия C1/C2/C4/C5 и partial-контрактов —
  `/gate-check pre-production`. Вердикт advisory: пользователь решает,
  продолжать ли несмотря на CONCERNS.
- **Rerun trigger**: повторный `/architecture-review` после каждого нового ADR;
  после закрытия перечисленных конфликтов достаточно точечной сверки
  документов (полный пересмотр не требуется — специалист).
- **RTM**: выполняется после `/create-stories` (production/epics появится);
  TR-ID зарегистрированы и стабильны для встраивания в stories.

## History

| Date | Verdict | Notes |
|---|---|---|
| 2026-11-16 | (gate FAIL) | Первый gate-check: architecture-review не проведён (блокер 3) |
| 2026-11-19 | CONCERNS | Полный review в новой сессии; 120 TR: 113/7/0; 0 Foundation gaps; C1–C11; консультация gm-engine-specialist; реестр TR зарегистрирован |

---

## Addendum — 2026-11-20: закрытие blocking-конфликтов

Вердикт ревью CONCERNS; blocking-конфликты C1–C11 закрыты ревизиями ADR и
синхронизацией документов в той же сессии (по решению автора «Закрыть
blocking-конфликты сейчас»). Исходные находки выше сохранены как история.

### Выполненные ревизии и синхронизация

| Конфликт | Закрытие | Файлы |
|---|---|---|
| C1 (init-flow vs ADR-0010/0006) | generateRun внутри INIT_RUN; createInitialState(version) blank-state; app материализует сид (crypto) | architecture.md Phase 3, control-manifest.md, ADR-0010 |
| C2 (O(N²) replay/журнал) | структурно-разделяемый журнал (сегменты+tail+hash), инкрементальное сравнение, материализованный сид INIT_RUN | ADR-0010, architecture.md RunState, control-manifest, engine-core.md |
| C3 (компаратор режимов) | equalModuloMode (исключает rng.playerRolls/mode-записи) | ADR-0006, ADR-0010, architecture.md, engine-core.md, control-manifest |
| C4 (PRNG-контракт) | mulberry32 закреплён; derive=splitmix32(seed^split); SPLIT_WORLD=0x9E3779B9/SPLIT_PLAYER=0x85EBCA6B; нормализация >>>0; nextInt rejection sampling (bound≥1) | ADR-0006, control-manifest |
| C5 (doc-drift справочника) | zustand.md: rejected string, createInitialState(version), Action-лог в store; vitest.md: INIT_RUN первый, ROLL из blank-state rejected; best-practices: legalActions(s.run) | engine-reference/web/modules/{zustand,vitest}.md, current-best-practices.md |
| C6 (устаревшие секции) | ADR Audit/Required ADRs/Open Questions обновлены под фактический статус (9 Accepted, 0009/0011 pending) | architecture.md |
| C7 (registry инфраструктура) | tables в типе Registry; стратегия артефакта коммит+CI-сверка; явная генерация перед typecheck/test; детерминированный вывод | ADR-0008 |
| C8 (интерфейсы урона) | applyIncomingDamage→{state,dealt} (internal); splitDraw=сырая грань д6; единый buildDamageContext | ADR-0007, architecture.md, engine-core.md, control-manifest |
| C9 (tsconfig exclude) | exclude тестов при colocation (composite+emitDeclarationOnly) | src/engine/tsconfig.json |
| C10 (scope лимита) | RunState+журнал ≤10 МБ единый scope | ADR-0010 |
| C11 (union неполон) | +EVALUATE_ROLL (триггер оценки), +ENTER_ENEMY_FACES (ручной ввод врага); инвалидация GM_OVERRIDE после замены грани; переход зачарований при сбросе/конце боя; режим костей app-local | ADR-0002, architecture.md Phase 4 (19 типов), engine-core.md, control-manifest |

### Верификация закрытия (2026-11-20)

- `npm run typecheck` (tsc -b src/engine src/app + tests) — чисто.
- `npm run test:game` — 8/8 passed (Vitest 5.1.0, Node v22.23.2).
- engine `tsc --noEmit -p` при composite — чисто.
- PRNG-контракт ADR-0006 проверен throwaway-скриптом: детерминизм (same seed →
  identical sequence), декорреляция derive (adjacent seeds differ, world≠player),
  равномерность d6 (600k draws, max deviation 0.07%), d20 range [0,19], JSON
  round-trip 32-bit состояний exact. Скрипт удалён (не permanent test).
- Cross-file contract consistency: 19 action types идентичны в architecture.md и
  engine-core.md (без PASS); createInitialState(version)/equalModuloMode/структурный
  журнал/{state,dealt}/buildDamageContext единообразны во всех владельцах контракта;
  устаревшие формы (result.rejected.reason, createInitialState(seed/{seed}))
  отсутствуют в положительных примерах (остались только в Common Mistakes как
  предупреждения и в тексте находок ревью).
- Traceability: 7 partial → ✅, **120/120 покрыто, 0 gaps, 0 Foundation gaps**
  (architecture-traceability.md обновлён).

### Остаточные процессные пункты (не blocking, не gaps покрытия TR)

- ADR-0009 (генерация забега) — до Feature/run историй; ADR-0011 (UI) — до e2e.
- CI `.github/workflows/test.yml` Node 20 → ≥22.12 (или удалить дубль; tests.yml
  уже Node 22 + typecheck + test:game).
- Линтер выбрать и внести в technical-preferences (`npm run lint` — заглушка).
- GDD revision flags (производные документы): ux/master-panel.md:142 (сид/инициатива
  через движок → app crypto по ADR-0006), ux:342–344 (устаревшая оговорка «до принятия
  решения»), golden-run.md:60–64 (E1–E24 уже закрыты) — правки производных документов;
  OPEN_QUESTIONS.md Q7 (6д6→грань×6) и RULES.md:3 (packages/engine→src/engine) —
  эскалация автору (канон/реестр решений агенты не правят).

### Обновлённый вердикт

**CONCERNS → blocking-конфликты закрыты.** Архитектура состоятельна (специалист
CONFIRM, redesign не требуется); Foundation/Core ADR написаны и Accepted, контракты
воспроизводимости закреплены, документы синхронизированы. Готово к
`/gate-check pre-production` (вердикт advisory; остаточные процессные пункты не
блокируют покрытие TR). Повторный полный review не требуется — точечная сверка
при написании ADR-0009/0011.
