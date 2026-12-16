# Индекс игровых систем

Все перечисленные документы производны от [design/RULES.md](../RULES.md). Канонические
значения и таблицы здесь не повторяются. Межсистемные формулы и константы адресуются через
[design/registry/entities.yaml](../registry/entities.yaml).

Канон полон: все вопросы Q1–Q12 закрыты принятыми решениями
([docs/proposals/DECISIONS.md](../../docs/proposals/DECISIONS.md)), решений-пробелов нет.
Чтения новой редакции канона (R1–R9) зарегистрированы в
[docs/OPEN_QUESTIONS.md](../../docs/OPEN_QUESTIONS.md) и обязательны для производных
документов. Приоритет при расхождении: `design/RULES.md` → принятые решения → раздел R →
GDD/UX. GDD описывают правила канона со ссылками на конкретные разделы.

## Карта систем

| Порядок | Система | Документ | Основные разделы канона |
| --- | --- | --- | --- |
| Foundation | Оценка костей | [dice-scoring.md](dice-scoring.md) | §1, §2 |
| Foundation | Машина хода | [turn-machine.md](turn-machine.md) | §2, §3, §5 |
| Foundation | Порядок урона | [damage-order.md](damage-order.md) | §4, §3.5, §3.7, §8.3, §12 |
| Core | Классы и зачарования | [classes-enchantments.md](classes-enchantments.md) | §6 |
| Core | Прокачка комбинаций | [combo-upgrades.md](combo-upgrades.md) | §7, §9.3 |
| Core | Забег, этажи и враги | [run-floors-enemies.md](run-floors-enemies.md) | §5, §8 |
| Feature | Награды и события | [rewards-events.md](rewards-events.md) | §9 |
| Feature | Артефакты | [artifacts.md](artifacts.md) | §10 |
| Feature | Расходники | [consumables.md](consumables.md) | §11 |
| Feature | Нестандартные кубики | [custom-dice.md](custom-dice.md) | §12 |

Панель и её взаимодействие описаны отдельно в [ux/master-panel.md](../ux/master-panel.md).

## Статусы ревью (2026-11-16)

Первый полный OCGS-аудит (`/design-review --depth full` + `/review-all-gdds`).
Кросс-отчёт: [gdd-cross-review-2026-11-16.md](gdd-cross-review-2026-11-16.md);
журналы — `reviews/`. Эскалации автору E1–E24:
[escalations-2026-11-16.md](../../docs/proposals/escalations-2026-11-16.md).
**2026-11-16: автор принял решения по всем E1–E24** ([DECISIONS-E.md](../../docs/proposals/DECISIONS-E.md));
они внесены в канон и реестр. Все 10 GDD, UX-спека и game-concept синхронизированы
с новым каноном; формулировок «ждёт решения автора» не осталось; AC поведенческие.
Создана арт-библия [design/art/art-bible.md](../art/art-bible.md).

| Система | Статус | Основание |
| --- | --- | --- |
| dice-scoring | Synced | E1/E2/E10 внесены; Approved после /design-review |
| turn-machine | Synced | E1/E2/E5/E6/E8/E14/E17/E23/E24 внесены |
| damage-order | Synced | E4/E5/E6/E22 внесены |
| classes-enchantments | Synced | E6/E7/E19/E20 внесены |
| combo-upgrades | Synced | E14/E21 внесены |
| run-floors-enemies | Synced | E3/E7/E22/E24 внесены |
| rewards-events | Synced | E10/E11/E12/E15/E21 внесены |
| artifacts | Synced | E3/E5/E8/E14/E15/E16/E23 внесены |
| consumables | Synced | E3/E9/E17/E18 внесены |
| custom-dice | Synced | E1/E2/E4/E9/E13/E20 внесены |

Статус Approved проставляется после повторного `/design-review` синхронизированных
GDD. Канонических блокеров нет; `/create-architecture` разблокирован.

## Граф зависимостей

Каждая связь ниже двунаправленна и повторена в разделах Dependencies обоих документов.
Стрелка обозначает поток данных или вызова, а не одностороннее владение правилом.

| Система | Связанные системы |
| --- | --- |
| dice-scoring | turn-machine, combo-upgrades, custom-dice, rewards-events |
| turn-machine | dice-scoring, damage-order, classes-enchantments, run-floors-enemies, artifacts, consumables, custom-dice |
| damage-order | turn-machine, classes-enchantments, combo-upgrades, run-floors-enemies, artifacts, consumables, custom-dice |
| classes-enchantments | turn-machine, damage-order, run-floors-enemies, custom-dice |
| combo-upgrades | dice-scoring, damage-order, rewards-events |
| run-floors-enemies | turn-machine, damage-order, classes-enchantments, rewards-events, artifacts, consumables, custom-dice |
| rewards-events | run-floors-enemies, combo-upgrades, dice-scoring, artifacts, consumables, custom-dice |
| artifacts | turn-machine, damage-order, run-floors-enemies, rewards-events, custom-dice |
| consumables | turn-machine, damage-order, run-floors-enemies, rewards-events, custom-dice |
| custom-dice | dice-scoring, turn-machine, damage-order, classes-enchantments, run-floors-enemies, rewards-events, artifacts, consumables |

## Правила сопровождения

- Изменение механики сначала вносится в канон по решению владельца правил, затем ссылки и
  сценарии приёмки синхронизируются во всех затронутых GDD.
- Канон полон, пробелов значений и открытых вопросов нет: GDD описывают правила со ссылкой
  на раздел канона, без формулировок «не определено» и «до решения автора». Изменение
  механики возможно только через обновление канона по решению владельца правил
  ([docs/proposals/DECISIONS.md](../../docs/proposals/DECISIONS.md) — история принятых
  решений); чтения раздела R обязательны и описываются как правила.
- Новая двунаправленная связь добавляется в этот граф и в Dependencies обеих систем в одной
  правке. Числа и формулы не копируются между GDD.
- Acceptance Criteria описывают наблюдаемое поведение движка; UX-проверки находятся в
  спецификации панели и не заменяют проверки механики.
