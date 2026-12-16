# Epic: Core — Turn Machine

> **Layer**: Core
> **GDD**: design/gdd/turn-machine.md
> **Architecture Module**: engine/turn
> **Status**: Complete (12/12 stories, 2026-12-09)
> **Stories**: 12 implemented (8 Logic, 4 Integration); test:game 1430 зелёных

## Overview

Машина хода: начало хода (§3.1), атомарный бросок, обязательства (§3.3), три
действия точки выбора (`RECORD`/`REROLL`/`LOCK`, R1 — без PASS), сгорание (§3.5),
строгая последовательность завершения (§3.7, 7 шагов атомарно) и инициатива
(§3.8, очередь Кофе E17). Модуль `engine/turn` владеет фазой хода, активным
персонажем, обязательствами, очередью Кофе и атомарной цепочкой конца хода;
наполняет поведенческую логику обработчиков reducer поверх Foundation-каркаса
(`reduce`/`rollPolicy`/gate ввода/RNG-потоки уже реализованы engine-core).
Оркеструет scoring (разбивка/банк), damage (computeDamage/applyIncomingDamage),
classes (окна Рыцаря/Мага/тик). Общий стол и банк продолжаются между персонажами
(§2). Числа data-driven (`dice_count`, `party_max`, `base_lock_limit`,
`calculated_character_hp`).

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | EVALUATE_ROLL запускает §3.2 (окно «принят, не оценён»); обязательства/исходы REROLL (R1/R3/R4); ENTER_ENEMY_FACES при auto-rolls off; reject не меняет state/RNG/журнал; переход зачарований | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | ROLL → playerRolls; атака врага/Шипы/раскол → world; ENTER_FACES/ENTER_ENEMY_FACES не двигают потоки; равенство режимов equalModuloMode | LOW |
| ADR-0007: Порядок урона (ревизия 2026-11-20) | конец хода §3.7 атомарно; applyIncomingDamage{state,dealt} → самоурон E5; суб-порядок мгновенных §3.2; проверка смерти на шаге 5 | LOW |
| ADR-0008: Registry-конфиг | dice_count/party_max/base_lock_limit/calculated_character_hp — data-driven | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-turn-machine-001 | Чистый reduce(state, action); замкнутый union Action; PASS удалён (R1) | ADR-0002 ✅ (контракт — Foundation engine-core 006; здесь поведенческое наполнение) |
| TR-turn-machine-002 | Общий стол и банк независимы от владельца текущего хода (§2) | ADR-0002 ✅ |
| TR-turn-machine-003 | §3.1: эффект локации → восполнение руки (E1) → выбор костей; смерть от локации выбивает из инициативы (R7) | ADR-0002/0006 ✅ |
| TR-turn-machine-004 | §3.2: окно Мага → оценка/банк → Рыцарь → сгорание → обязательство; суб-порядок мгновенных и RNG фиксируется архитектурой | ADR-0002/0007 ✅ |
| TR-turn-machine-005 | §3.3: 0 незачётных/Дубль → «Перебросить все» без Каменного, банк сохраняется; цикл замыкается броском (R3) | ADR-0002 ✅ |
| TR-turn-machine-006 | Каменный не входит в переброс, остаётся до ЗАПИСИ; сброс стола при RECORD сохраняет слот/грань до конца боя | ADR-0002 ✅ |
| TR-turn-machine-007 | REROLL: все незачётные; сужение отклоняется; три исхода §3.4 п.2 (R4) | ADR-0002 ✅ |
| TR-turn-machine-008 | Закреп несгораем (R5); лимит base_lock_limit=1/бой (+Карандаш=2, E14); повторный LOCK обновляет снимок текущим банком | ADR-0002/0008 ✅ |
| TR-turn-machine-009 | RECORD: урон = банк с множителями §4; обнуляет банк/закреп, сбрасывает стол (кроме Каменного), конец хода | ADR-0002/0007 ✅ |
| TR-turn-machine-010 | §3.5: урон закрепом → банк в 0 → конец хода; стол НЕ сбрасывается (R2) | ADR-0002/0007 ✅ |
| TR-turn-machine-011 | §3.7 7 шагов атомарно; тик Поджигания после каждого броска (R8); пропуск атаки при HP≤0 (R6) | ADR-0002/0007 ✅ |
| TR-turn-machine-012 | Максимума нет (Q12); calculated_character_hp — база не потолок; отрицательные HP допустимы | ADR-0002/0008 ✅ |
| TR-turn-machine-013 | Кофе: доп. ход сразу, враг не ходит, стакается — очередь в состоянии | ADR-0002 ✅ |
| TR-turn-machine-014 | Игроки → классы → сид (given/random) → инициатива → Алтарь; сид фиксируется | ADR-0002/0006/0010 ✅ (INIT_RUN — Foundation replay 002; здесь инициатива/пропуск мёртвых/раунд) |
| TR-turn-machine-015 | Русская причина; (state, action) детерминирован | ADR-0002 ✅ |

Untraced requirements: None.

Примечание о разделении: TR-001/014 (контракт reduce/union и INIT_RUN-конфигурация)
реализованы Foundation (engine-core 006, replay 002); turn-machine наполняет
поведенческие обработчики и инициативу/раунд. Эффекты локаций/восполнение руки/
атака врага/Шипы/Болото/Проклятый дом — Feature run-floors-enemies и dice-types
(здесь — оркестрация в цепочке и вызов контрактов); артефакты (Нумератор/Часы/
Карандаш/Крестик/Удочка) — Feature artifacts (здесь — потребление зарядов/
предикатов); Кофе/Пиво/Кетамин/Пончик/Латы — Feature consumables/artifacts
(здесь — очередь/расчёт HP). Кросс-Core: scoring поставляет разбивку/банк,
damage — computeDamage/applyIncomingDamage, classes — окна/тик.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Сценарные тесты покрывают каждую строку таблицы обязательств §3.3 (состав
  броска и доступность RECORD/REROLL/LOCK); PASS отсутствует; цикл при 0 незачётных
  замыкается броском (R3); Дубль при любом числе костей (E1)
- REROLL принимает только полный набор незачётных; сужение отклоняется; три
  исхода §3.4 п.2 (R4) + случай одной кости; LOCK сохраняет персонажа/ход, лимит
  base_lock_limit (+Карандаш), повторный обновляет снимок (E14)
- RECORD: урон = банк × множители §4, обнуление банка/закрепа, сброс стола
  (Каменный остаётся), конец хода; сгорание: урон закрепом, обе части в 0, стол
  сохраняется (R2), Часы (E8) вместо сгорания 1/бой
- Конец хода §3.7: 7 шагов атомарно без перестановки; пропуск атаки при HP≤0 (R6),
  Шипы наносятся; лечение Проклятого дома только при HP>0; бой завершается на
  шаге 6, награда однократно; ENTER_ENEMY_FACES при auto-rolls off
- Инициатива: мёртвые пропускаются (R7), раунд = каждый живой по разу, Кофе (E17)
  доп. ход сразу очередью; HP без потолка (Q12), calculated_character_hp — база,
  восстановление после босса не уменьшает более высокое, Пончик без потолка,
  Латы на разницу
- Каждое отклонённое действие — русская причина, (state, action) детерминирован;
  reject referentially equal, RNG/журнал не меняются
- Все Logic и Integration stories have passing test files in `tests/`
- Все Visual/Feel и UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (для этого эпика не ожидаются — чистый engine)

## Next Step

Run `/create-stories turn-machine` to break this epic into implementable stories.

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [Обязательства §3.3 — rollPolicy, Дубль E1, Нумератор, legalActions](story-001-obligations.md) | Logic | Complete (2026-11-24) | ADR-0002 |
| 002 | [Каменный E2 — исключение из переброса и сохранение при RECORD](story-002-stone-die.md) | Logic | Complete (2026-11-25) | ADR-0002 |
| 003 | [Начало хода §3.1 — локация, восполнение руки E1, смерть R7](story-003-turn-start.md) | Integration | Complete (2026-11-25) | ADR-0002/0006 |
| 004 | [EVALUATE_ROLL — последовательность §3.2 и начисление банка](story-004-evaluate-roll.md) | Integration | Complete (2026-11-25) | ADR-0002/0007 |
| 005 | [REROLL — полный набор и три исхода §3.4 п.2 (R4)](story-005-reroll-outcomes.md) | Logic | Complete (2026-11-25) | ADR-0002 |
| 006 | [LOCK — закреплённый банк, лимит E14, Карандаш](story-006-lock.md) | Logic | Complete (2026-11-25) | ADR-0002/0008 |
| 007 | [RECORD — урон банка, обнуление, сброс стола, конец хода](story-007-record.md) | Integration | Complete (2026-11-25) | ADR-0002/0007 |
| 008 | [Сгорание §3.5 — закреплённый урон, сохранение стола R2, Часы E8](story-008-burnout.md) | Logic | Complete (2026-11-25) | ADR-0002/0007 |
| 009 | [Конец хода §3.7 — атомарная цепочка 7 шагов](story-009-end-turn-chain.md) | Integration | Complete (2026-11-25) | ADR-0002/0007 |
| 010 | [ENTER_ENEMY_FACES — ручной ввод врага и атака (E3, R6)](story-010-enemy-faces.md) | Logic | Complete (2026-11-26) | ADR-0002/0006 |
| 011 | [Инициатива §3.8 — пропуск мёртвых R7, раунд, Кофе E17](story-011-initiative-coffee.md) | Logic | Complete (2026-12-09) | ADR-0002 |
| 012 | [Расчётное здоровье Q12 — босс, Пончик, Латы на разницу](story-012-calculated-hp.md) | Logic | Complete (2026-12-09) | ADR-0002/0008 |

> **QA Review (QL-STORY-READY)**: ADEQUATE 2026-11-24 (inline-оценка тестируемости;
> сценарные тесты каждой строки §3.3/§3.7 + мутационная проверка порядка;
> тест-кейсы встроены в stories). Порядок: 001 → {002, 005, 006}; 001 → 003 → 004;
> {004, 006} → 007; 004 → 008; {007, 008} → 009; 009 → {010, 011}; 009 → 012.
> Кросс-Core: scoring (разбивка/банк) → 004; damage (computeDamage/
> applyIncomingDamage) → 007/008/009; classes (окна/тик) → 004/009. Кросс-Feature:
> run/dice-types/artifacts/consumables — оркестрация в 003/009/011/012.