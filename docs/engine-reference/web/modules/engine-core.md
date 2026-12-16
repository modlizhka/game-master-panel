# Web Engine Core — Quick Reference

Last verified: 2026-11-20 | Engine: `@gm/engine` (чистый TypeScript, без зависимостей)

Этот модуль описывает не внешний API, а проектные контракты игрового ядра
(ADR-0001, ADR-0002, канон `design/RULES.md`). Кода пока нет — контракты
зафиксированы документами и обязательны для будущей реализации.

## Invariants (не нарушать)

- Пакет `@gm/engine` не импортирует React, DOM, `localStorage`, сетевые API и
  сторонние библиотеки; `lib` конфига TS — без DOM.
- Вся случайность — seeded RNG, состояние генератора внутри `RunState`.
  `Math.random()`, `Date.now()`, `performance.now()` запрещены.
- Единственный переход состояния — чистый `reduce(state, action)`; одинаковые
  state + action + RNG дают одинаковый результат.
- `Action` — замкнутый discriminated union; новые действия добавляются явно
  в тип и reducer. Оверрайд ГМа — `GM_OVERRIDE` (§1 канона, Q10).
- Нелегальное действие отклоняется с русской причиной; состояние, журнал и
  RNG не меняются.
- Русские записи игрового журнала формирует движок, не UI.

## Contract Shapes (целевые)

```ts
// Замкнутый union действий — источник состава: architecture.md Phase 4 (19 типов, без PASS;
// ревизия 2026-11-20: +EVALUATE_ROLL, +ENTER_ENEMY_FACES — ADR-0002)
type Action =
  | { type: 'INIT_RUN'; players: number; classes: ClassId[]; seed?: number; initiative: CharacterId[] } // seed материализуется app до логирования (ADR-0010)
  | { type: 'ROLL' } | { type: 'ENTER_FACES'; faces: Record<DieId, Face> }
  | { type: 'EVALUATE_ROLL' }                          // триггер оценки: закрывает окно «принят, не оценён» → §3.2
  | { type: 'ENTER_ENEMY_FACES'; faces: Record<EnemyDieId, Face> } // ручной ввод врага при auto-rolls off (E3)
  | { type: 'RECORD' } | { type: 'REROLL' } | { type: 'LOCK' }
  | { type: 'GM_OVERRIDE'; breakdown: Breakdown }      // замена грани инвалидирует оверрайд (ADR-0002)
  | { type: 'ENCHANT'; die: DieId; enchant: EnchantId | null }
  | { type: 'FISHING_ROD'; target: DieId; source: EnemyDieRef | 'swamp' }
  | { type: 'CHEAT_FACE'; die: DieId; face: Face } | { type: 'GUM_FACE'; die: DieId; face: Face }
  | { type: 'USE_CONSUMABLE'; item: ItemId; target?: CharacterId }
  | { type: 'CLOCK_REROLL' } | { type: 'BLOOD_MAGIC_TARGET'; target: CharacterId }
  | { type: 'NODE_ACTION'; payload: NodePayload } | { type: 'SET_AUTO_ROLLS'; enabled: boolean }
  | { type: 'NEW_RUN' };

// Единая форма перехода (ADR-0002): журнал — часть RunState (структурно-разделяемый, ADR-0010)
type Transition = { state: RunState; rejected: string | null };
declare function reduce(state: RunState, action: Action): Transition;
declare function rollPolicy(state: RunState): RollPolicy;   // весь RunState: фаза/артефакты/локация/персонаж
declare function legalActions(state: RunState): ActionType[];
declare function suggestions(state: RunState): Suggestion[];
// TS-обёртки camelCase; канонические реестр-имена snake_case (score_roll/compute_damage)
declare function scoreRoll(faces: Face[]): Breakdown;
declare function computeDamage(ctx: DamageContext): DamageResult;  // ctx.breakdown + шкалы + мгновенные + enemy
declare function buildDamageContext(state: RunState): DamageContext; // единая сборка превью/факта (ADR-0007)
declare function previewDamage(state: RunState): DamageResult;     // = computeDamage(buildDamageContext(state)); без RNG
// internal (не публичный экспорт для app): фактический урон для самоурона E5
declare function applyIncomingDamage(state: RunState, target: CharacterId, raw: number): { state: RunState; dealt: number };
declare function equalModuloMode(a: RunState, b: RunState): boolean; // равенство режимов modulo playerRolls/mode-записи (ADR-0006)
```

Источник контрактов — architecture.md Phase 4 и ADR-0002/0006/0007/0010 (ревизии 2026-11-20).
RNG — раздельные потоки `RunState.rng {world, playerRolls}` (ADR-0006: mulberry32, derive/SPLIT
закреплены); превью не потребляет RNG; replay без материализации всех снимков, инкрементальное
сравнение по хеш-цепочке журнала (ADR-0010). Окно «принят, не оценён» закрывает `EVALUATE_ROLL`;
замена грани (`FISHING_ROD`/`CHEAT_FACE`) инвалидирует `GM_OVERRIDE` (ADR-0002).

## Replay Contract

- Запись забега: версия начального `RunState`, исходный сид, упорядоченный
  журнал принятых `Action` (включая `ENTER_FACES` с гранями и `GM_OVERRIDE`).
  Первый action — `INIT_RUN` с **материализованным** `seed: number` (app разрешает
  random→конкретное до логирования); `record.seed` сверочный, совпадает с `actions[0].seed`.
- Replay: `createInitialState(version)` (blank-state) + последовательный `reduce`;
  конфигурация и `generateRun` — внутри обработчика `INIT_RUN`, не вне reduce.
  Сравнение инкрементальное (хеш-цепочка журнала + ветви RunState), не полная
  сериализация на каждом шаге; production replay возвращает финальное состояние +
  первую дивергенцию, без массива снимков. Полная пошаговая сверка — только golden-run тесты.
- Журнал — структурно-разделяемый (сегменты + tail + hash), append O(чанк);
  плоский иммутабельный append `[...journal, e]` запрещён (O(N²) CPU/память).
- Экспорт/импорт JSON без потери порядка; несовместимая версия не проигрывается
  молча как текущая. Равенство режимов — `equalModuloMode` (исключает playerRolls/mode-записи).

## Common Mistakes
- Вычислять урон/разбивку в UI вместо `compute_damage`/`score_roll`.
- Продвигать RNG в превью, рендере или отклонённой команде.
- Возвращать мутированный исходный state вместо нового снимка.
- Добавлять «временное» действие мимо union или обрабатывать его только в UI.
- Хардкодить числа механик: значения — из `design/registry/entities.yaml`.
- Тестировать движок с DOM/таймерами: среда `node`, seeded RNG.
- Плоский append журнала `[...journal, e]` вместо структурно-разделяемого (O(N²) на длинных забегах).
- Полная сериализация RunState на каждом шаге replay вместо инкрементального сравнения.
- Логировать INIT_RUN без материализованного сида (random не разрешён app до записи) — replay невоспроизводим.
- Вызывать generateRun отдельным шагом вне reduce вместо обработчика INIT_RUN (второй канал мутации).
- Оценивать бросок автоматически без EVALUATE_ROLL или менять разбивку после замены грани без инвалидации GM_OVERRIDE.
- Читать `result.rejected.reason` (rejected — string|null, не объект) или `createInitialState(seed)` (сигнатура — version).