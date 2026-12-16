# Epic: Foundation — Engine Core

> **Layer**: Foundation
> **GDD**: cross-cutting (design/gdd/turn-machine.md, design/gdd/dice-scoring.md, design/gdd/custom-dice.md, design/ux/master-panel.md — инфраструктурные аспекты)
> **Architecture Module**: engine/core/{reducer, action, state, rng, journal, policy}
> **Status**: Complete (9/9 stories, 2026-11-23)
> **Stories**: 9 implemented — изоляция/PRNG/nextInt/журнал/схема/union+reducer/policy/gate+RNG/equalModuloMode; test:game 302 зелёных

## Overview

Ядро чистого TypeScript-движка `@gm/engine`: единственный переход состояния
`reduce(state, action): Transition`, замкнутый discriminated union `Action`
(19 типов, без PASS — R1), сериализуемая схема `RunState` (фаза/стол/банк/партия/
RNG/журнал), seeded RNG с раздельными потоками (mulberry32, derive/SPLIT закреплены
ADR-0006), структурно-разделяемый журнал с хеш-цепочкой (представление ADR-0010),
каркас policy-контрактов (`rollPolicy(state)`/`legalActions`/`suggestions`).
Поведенческая логика фаз/обязательств наполняется Core-эпиком turn-machine;
этот эпик владеет инфраструктурными контрактами и их инвариантами.

## Governing ADRs

| ADR | Decision Summary | Engine Risk |
|-----|-----------------|-------------|
| ADR-0001: Изоляция движка | Чистый TS без зависимостей; запрет React/DOM/Storage/сети; журнал и русские строки — в engine | LOW |
| ADR-0002: Детерминированный reducer (ревизии 2026-11-16/2026-11-20) | Transition={state, rejected: string\|null}; замкнутый union 19 типов (+EVALUATE_ROLL/ENTER_ENEMY_FACES); reject не меняет state/RNG/журнал; инвалидация GM_OVERRIDE; переход зачарований; режим костей app-local | LOW |
| ADR-0006: RNG-потоки (ревизия 2026-11-20) | mulberry32 step; derive=splitmix32(seed^split); SPLIT_WORLD=0x9E3779B9/SPLIT_PLAYER=0x85EBCA6B; нормализация >>>0; nextInt rejection sampling (bound≥1); ENTER_FACES не двигает потоки; equalModuloMode | LOW |

## GDD Requirements

| TR-ID | Requirement | ADR Coverage |
|-------|-------------|--------------|
| TR-turn-machine-001 | Чистый reduce(state, action); замкнутый union Action; PASS удалён (R1) | ADR-0002 ✅ |
| TR-turn-machine-015 | Русская причина отказа; (state, action) детерминирован | ADR-0002 ✅ |
| TR-turn-machine-002 | Общий стол и банк независимы от владельца текущего хода (§2) — схема RunState | ADR-0002 ✅ |
| TR-turn-machine-012 | Максимума HP нет (Q12); calculated_character_hp — база не потолок; отрицательные HP допустимы — инварианты схемы | ADR-0002/0008 ✅ |
| TR-dice-scoring-001 | Единица оценки — один завершённый бросок целиком; частичный ввод отклоняется движком (gate reducer) | ADR-0002 ✅ |
| TR-dice-scoring-009 | Одинаковые грани → идентичный сериализуемый результат в обоих режимах | ADR-0006 ✅ |
| TR-custom-dice-001 | Экземпляр кубика: грань, зачётность, тип, владелец, зачарование+Маг, счётчик Ледяного, затопление, временность (§2) — схема DieInstance | ADR-0002/0008 ✅ |
| TR-ux-019 | Чистота движка: нет Math.random/Date.now/DOM; RNG только принятыми действиями | ADR-0001/0002/0006 ✅ |
| TR-ux-020 | Инвариант режимов: физика/виртуал одинаковый итог (equalModuloMode) | ADR-0006 ✅ |

Untraced requirements: None.

Примечание о разделении: полные AC указанных GDD (обязательства §3.3, исходы REROLL,
оценка §1 и т.д.) закрываются Core-эпиками (turn-machine, dice-scoring); здесь —
инфраструктурные аспекты (контракт перехода, схема, RNG, журнал, policy-каркас).
`rollPolicy` принимает весь RunState (ревизия ADR-0002); наполнение фазовой логики —
Core-эпик turn-machine.

## Definition of Done

This epic is complete when:
- All stories are implemented, reviewed, and closed via `/story-done`
- Инварианты ADR проверены тестами: два запуска одного сида и Action-последовательности
  идентичны; reject referentially equal + русская причина; ENTER_FACES не двигает потоки;
  equalModuloMode исключает rng.playerRolls/mode-записи; nextInt равномерен (д6/д20),
  rejection sampling без modulo-bias; derive декоррелирует соседние сиды
- Структурный журнал: append O(чанк), хеш-цепочка детерминирована; плоский append отсутствует
- Статическая проверка изоляции: нет запрещённых импортов/API в @gm/engine (ADR-0001);
  union исчерпывающе разобран (exhaustive switch), PASS отсутствует нигде
- Все Logic и Integration stories have passing test files in `tests/`
- Все Visual/Feel и UI stories have evidence docs with sign-off in `production/qa/evidence/`
  (для этого эпика не ожидаются — чистый engine)

## Next Step

Эпик реализован (9/9 Complete). Следующий: replay engine-часть → Foundation-верификация → Core-эпики.

## Stories

| # | Story | Type | Status | ADR |
|---|-------|------|--------|-----|
| 001 | [Изоляция @gm/engine и статическая проверка чистоты](story-001-engine-isolation.md) | Logic | Complete | ADR-0001 |
| 002 | [PRNG-контракт — mulberry32, derive/SPLIT, нормализация сида](story-002-rng-prng-contract.md) | Logic | Complete | ADR-0006 |
| 003 | [nextInt — rejection sampling без modulo-bias; nextFloat](story-003-rng-nextint.md) | Logic | Complete | ADR-0006 |
| 004 | [Структурно-разделяемый журнал с инкрементальной хеш-цепочкой](story-004-journal-structural.md) | Logic | Complete | ADR-0010 |
| 005 | [Схема RunState, DieInstance и createInitialState(version)](story-005-runstate-schema.md) | Logic | Complete | ADR-0002 |
| 006 | [Замкнутый union Action (19 типов) и контракт reduce/Transition](story-006-action-union-reducer.md) | Logic | Complete | ADR-0002 |
| 007 | [Каркас policy — rollPolicy(state)/legalActions/suggestions](story-007-policy-scaffold.md) | Logic | Complete | ADR-0002 |
| 008 | [Атомарный gate ввода и инварианты RNG-потоков в reducer](story-008-reducer-rng-gate.md) | Integration | Complete | ADR-0002/0006 |
| 009 | [equalModuloMode и равенство итогов физического/виртуального режимов](story-009-mode-equality.md) | Integration | Complete | ADR-0006 |

> **QA Review (QL-STORY-READY)**: GAPS → REVISED 2026-11-23 (уточнены AC 001/003/004/005/008/009;
> 37 тест-кейсов встроены в stories; кросс-эпиковые части помечены DEFERRED, не BLOCKED).
> Порядок: 001 → {002, 004}; 002 → 003; {002, 004} → 005 → 006 → 007 → 008 → 009.
