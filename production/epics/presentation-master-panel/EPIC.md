# Epic: Presentation — Master Panel (боевая кабина)

> **Layer**: Presentation
> **GDD**: design/ux/master-panel.md (+ design/ux/interaction-patterns.md P1–P8, design/accessibility-requirements.md — Tier Standard/WCAG 2.1 AA, design/art/art-bible.md)
> **Architecture Module**: app/screens/{battle, init, defeat} + app/components/* + app/theme
> **Status**: Ready (UI/e2e-истории — Blocked до ADR-0011 Accepted, architecture.md «Приоритет запуска»)
> **Stories**: Not yet created — run `/create-stories presentation-master-panel`
> **Created**: 2026-12-14 (`/create-epics layer: presentation`, review mode lean — PR-EPIC skipped, Lean mode, not a PHASE-GATE)

## Overview

Боевая кабина ГМа по UX-спеке: один боевой экран без смены контекста между ходами —
враги верх / поле бросков (стол+банк+действия+журнал) центр / карточки партии низ;
сумка слева, свиток карты справа, иконки игроков со стороны игроков — все три зоны
вне игрового поля (1280×720 и 1920×1080, прокрутка без наложения). Init-экран E24:
игроки → классы → сид (given|random) → инициатива → одно действие INIT_RUN, игра
начинается с Алтаря; пропуск/перестановка шага невозможны. Экран поражения при гибели
всей партии (§5.4) + новый забег (NEW_RUN, engine-часть Complete). Компоненты: кость
стола (грань — главный элемент, бейджи типа/владельца/зачарования/Ледяного/затопления),
банк с разбивкой и превью RECORD, три действия точки выбора (ЗАПИСАТЬ/ПЕРЕБРОСИТЬ
НЕЗАЧЁТНЫЕ/ЗАКРЕПИТЬ; PASS отсутствует, R1), «Перебросить все» без Каменного,
индикатор «принят, не оценён» + EVALUATE_ROLL, окно Мага/GM_OVERRIDE/Удочка/Мошенник/
Жвачка/Часы, панель врага, карточки партии (HP без потолка, очередь Кофе, Пиво/Кетамин/
«В говно»), сумка с зарядами, зона «В Болоте», журнал раздельных событий, ховер-модалки
(светлая окантовка, Enter/Esc), физический/виртуальный ввод (буфер rollPolicy, полный
ENTER_FACES; «Автоматические броски» по умолчанию вкл., E3), Пустыня E22 (скрытие
граней/суммы/разбивки/превью/закрепа до раскрытия). Theme: деревянный резной стол,
палитра/погода поля по локации (стол прежний), мультяшный вектор по арт-библии.
UI — тонкий клиент: доступность только из состояния после reduce (без UI-таймеров),
пул/обязательность из rollPolicy/legalActions/suggestions движка, русские причины
aria-describedby, стабильные data-testid, доступность без опоры на один цвет
(монохромный скриншот), порядок фокуса враг→поле→партия→сумка→свиток, aria-live
(polite журнал / assertive смена героя и сгорание), Playwright + axe. Весь UI/журнал/
причины — на русском. Граница MVP (game-concept): боевой экран + оба режима костей +
журнал + seeded replay + экран поражения; небоевые экраны магазина/костра — вне MVP
(объявлено UX-спекой явно); контент предметов/локаций/узлов отображается по мере
готовности Feature-эпиков (engine-обработчики).

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0001: Изоляция engine | UI не реализует механику; DOM/Storage только в app; числа — data-driven из Registry (описания предметов для модалок) | LOW |
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | Замкнутый Action; окно «принят, не оценён» + EVALUATE_ROLL; инвалидация GM_OVERRIDE при замене грани; ENTER_ENEMY_FACES при auto-rolls off; reject с русской причиной | LOW |
| ADR-0004: Offline-панель | Локальная панель без backend; оба режима костей — одни правила; dev-хук не внешний сервис | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | Режим костей app-local; рендер/превью/rejected не двигают RNG; равенство режимов equalModuloMode | LOW |
| ADR-0010: Replay и персистентность (ревизия 2026-11-20) | Экспорт/импорт JSON в UI; несовместимая версия — отказ с причиной; NEW_RUN — полный сброс | LOW |
| ADR-0011: UI-архитектура и доступность — **PENDING (не написан)** | Zustand-адаптер, data-testid, window.__GAME__ dev-only, ховер-модалки, aria-live/фокус, погода/палитра поля, векторная графика; покрывает TR-ux-003…017/021/022; **до e2e/UI историй** (architecture.md) | — |

Engine Risk эпика: MEDIUM — React 19.3 post-cutoff (architecture.md: screens/components
MEDIUM; сверка engine-reference/web/modules/react.md, deprecated-apis: без
ReactDOM.render/hydrate, defaultProps/propTypes, string refs, forwardRef для новых
function-компонентов). Governing Accepted ADRs — LOW; MEDIUM — риск UI-модулей, не ADR.

⚠️ ADR-0011 pending: TR-ux покрыты Accepted ADR-0001/0002/0004/0006/0010 +
architecture.md Presentation (architecture-traceability.md: 22/22 ✅, untraced 0 —
это не gap покрытия). Но отдельный UI-ADR отложен до UI/e2e: истории экранов/
компонентов/theme и e2e помечаются Blocked до ADR-0011 Accepted
(`/architecture-decision`), затем `/create-control-manifest update`. Эпик создаётся
сейчас; порядок историй учитывает блокер.

## GDD Requirements

UI-аспекты TR-ux (store-аспекты 001/005/006/018/019/020/021 — эпик
presentation-app-store; 005/006/021 — общие, аспекты разделены).

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-ux-002 | rollPolicy из движка; вторая реализация классификации запрещена | ADR-0002/0001 ✅ |
| TR-ux-003 | Враги верх / поле центр / партия низ; сумка слева, свиток справа, иконки; 1280×720 и 1920×1080 | ADR-0001/0004 + architecture Presentation ✅ (ADR-0011 pending) |
| TR-ux-004 | Деревянный резной стол; поле меняет палитру/погоду; мультяшный вектор | ADR-0001/0004 + architecture Presentation ✅ (ADR-0011 pending) |
| TR-ux-005 | Недоступное действие видимо + русская причина aria-describedby (UI-аспект; хранение — store) | ADR-0002/0004 ✅ |
| TR-ux-006 | data-testid на каждом интерактивном элементе (UI-аспект; devhook — store-эпик) | ADR-0004 + technical-preferences/golden-run ✅ |
| TR-ux-007 | Светлая окантовка + модалка подробностей; клавиатура Enter/Esc | ADR-0001/0004 + architecture Presentation ✅ (ADR-0011 pending) |
| TR-ux-008 | Без одного цвета; порядок фокуса; aria-disabled мёртвые; aria-live; Playwright+axe | ADR-0001/0004 + architecture Presentation ✅ (ADR-0011 pending) |
| TR-ux-009 | Клик/клавиши граней; буфер rollPolicy; полный ENTER_FACES; «Автоматические броски» | ADR-0002/0006 ✅ |
| TR-ux-010 | «СЕЙЧАС НА КОСТЯХ» через score_roll без мутации; в Пустыне скрыт | ADR-0002/0006 ✅ |
| TR-ux-011 | Индикатор «принят, не оценён»; Маг/GM_OVERRIDE/Удочка/Мошенник; триггер оценки — контракт Action | ADR-0002 (ревизия 2026-11-20) ✅ |
| TR-ux-012 | Пустыня: грани/сумма/разбивка/превью/закреп скрыты; видны зачётность/остаток закреплений/HP врага; Удочка вслепую | ADR-0002/0001/0004 + RULES §8.4 ✅ |
| TR-ux-013 | Монстр/разновидность/локация/HP/атака/нежить/порог/повержен; вне боя «Врага нет» | ADR-0001/0004 + architecture Presentation ✅ |
| TR-ux-014 | Имя/класс/HP+расчётное/метки/очередь Кофе/Пиво/Кетамин; инвентарь без передачи | ADR-0002/0001/0004 ✅ |
| TR-ux-015 | Этаж/узел/сид/режим/«Автоматические броски»/золото; смена сида — действие настройки | ADR-0001/0004 + architecture Presentation ✅ |
| TR-ux-016 | «В Болоте»; заряды у владельца; журнал раздельных событий | ADR-0002/0001/0004 ✅ |
| TR-ux-017 | Гибель партии → экран поражения + новый забег (§5.4); граница MVP (UI-аспект; NEW_RUN engine — Complete) | ADR-0010/0004 ✅ |
| TR-ux-021 | Доступность из состояния после reduce; без UI-таймеров (UI-аспект; атомарный set — store) | ADR-0002/0006 ✅ |
| TR-ux-022 | Весь UI/журнал/причины на русском | ADR-0001/0004 + technical-preferences ✅ |

**GDD Requirements Covered by ADRs**: 18 / 18. **Untraced requirements**: None
(ADR-0011 pending — процессный блокер UI/e2e-историй, не gap трассировки).

## Cross-epic dependencies

- presentation-app-store: store/dispatch/Action-лог/rejected — до историй экранов.
- Foundation engine-core/registry/replay — Complete; Core (turn/scoring/damage/classes) — Complete.
- Feature-эпики (engine): отображение предметов/зарядов/локаций/узлов/нестандартных
  кубиков — по мере реализации Feature-историй (Ready, не Complete); MVP-боевой экран
  (один класс Рыцарь, game-concept) реализуем на Core.
- REP-006/007 (foundation-replay): persistence/devhook — владелец scope эпик
  presentation-app-store; браузерный smoke/e2e панели использует их контракты.
- ADR-0011 — до UI/e2e-историй этого эпика (architecture.md).

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- All acceptance criteria from `design/ux/master-panel.md` («Приёмочные проверки UX») are verified
- Layout/зоны проверены по data-testid при 1280×720 и 1920×1080; монохромный скриншот читается
- Каждая отключённая кнопка имеет связанный aria-describedby текст причины; Playwright + axe зелёные
- E2e адресует по data-testid (не по русскому тексту/координатам), сверяет DOM с фактическим
  состоянием через window.__GAME__ (golden-run протокол); повторный рендер/открытие инвентаря/
  rejected не меняют RNG
- Экспорт физического и виртуального сценариев после импорта повторяют состояние и журнал;
  одинаковые грани/действия → одинаковый итог по equalModuloMode
- Все Logic и Integration stories have passing test files in `tests/`
- All Visual/Feel and UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (арт-осмотр: деревянный стол, палитра/погода локации, ховер-модалки, вектор без полигонов/пикселей)

## Next Step

1. `/architecture-decision` → ADR-0011 (UI-архитектура и доступность) → Accepted →
   `/create-control-manifest update` (до UI/e2e-историй).
2. Run `/create-stories presentation-master-panel` to break this epic into implementable stories
   (store-эпик presentation-app-store — первым; UI/e2e-истории Blocked до ADR-0011).
