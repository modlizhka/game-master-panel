// Стадия A генерации контента забега: структура мира — кто и где стоит
// (RULES.md §8.1–§8.4; ADR-0009 §1/§2 «Стадия A — engine/run»; run-floors-enemies
// story-002, миграция каркаса foundation-replay из core/run.ts).
//
// Протокол розыгрышей (ADR-0009 §2, таблица A1–A4) — мировой RNG-поток
// `derive(seed, SPLIT_WORLD)` (ADR-0006), потребляется СТРОГО в каноническом
// порядке: этажи 1→5, внутри этажа узлы слева направо:
//   A1 каркас §8.1            — розыгрышей нет (типы узлов канонические, core/run.ts);
//   A2 battle/boss            — монстр → разновидность → локация: три независимых
//                               nextInt (run/generate-enemy.ts, §8.2–§8.4);
//   A3 event                  — тип ивента (1 nextInt по размеру пула §9.4);
//   A4 altar / campfire       — розыгрышей нет (наполнение Алтаря — стадия B;
//                               Костёр — выбор игрока без RNG, §9.3).
// Placeholder pre-roll каркаса (`nextInt(world, dice_count)` на боевой узел)
// удалён: его позицию в потоке заняли реальные розыгрыши A2/A3 (ADR-0009 §2),
// поэтому расхождение golden-эталона после миграции ожидаемо и классифицируется
// вручную (ADR-0009 Migration п.4), а не автообновлением.
//
// Вывод — `RunSkeleton` (ADR-0009 §1): промежуточный тип стадии A, наградовые
// слоты (сундук, опции Алтаря, offer магазина/Сокровищницы) в нём НЕ заполнены:
// их разыгрывает стадия B `rewards/generate.fillRunContent` (rewards-001). В
// `RunState.map` скелет не ложится — переходник к финальной схеме даёт
// `core/run.ts:pendingGeneratedMap`, композицию стадий оркестрирует обработчик
// `INIT_RUN` (ADR-0009 §5). Импорт `engine/rewards` из `engine/run` запрещён —
// порядка «A→B» он не задаёт, это делает только reducer.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine; DOM/Storage/сети/сторонних библиотек/часов/Math.random нет.
// Игровых чисел нет (ADR-0008): пулы — реестр (`generation.pools.*`) и замкнутый
// union схемы (`GENERATED_EVENT_KINDS`), HP/атака — `tables.enemy_slots`, слот —
// позиция в каркасе. Реестр инжектится параметром (ADR-0009 Key Interfaces) —
// детерминированные тесты альтернативных таблиц без патчей модульного импорта.
// Guard непустого пула (ADR-0009 §2) — общий с A2: `drawIndex` из
// run/generate-enemy.ts (пустой пул → русская причина ДО розыгрыша, `nextInt` с
// bound=0 не вызывается).
//
// Вызывается ТОЛЬКО из обработчика `INIT_RUN` (core/reducer.ts, ADR-0010 C1):
// отдельного канала генерации/мутации вне reduce нет; просмотр узла, Оракул,
// рендер и сериализация генератор не вызывают (ADR-0009 Key Interfaces, предикат
// «не перегенерировать»). Входные значения не мутируются: мировой поток
// продвигается возвращаемыми снимками, поток бросков игрока не затрагивается
// (ADR-0006).

import { derive, SPLIT_WORLD } from '../core/rng';
import type { RngState } from '../core/rng';
import { GENERATED_EVENT_KINDS } from '../core/state';
import type {
  GeneratedEventKind,
  NodeKind,
  RunSkeleton,
  SkeletonNode,
} from '../core/state';
import { floorNodeKinds, routeFloorNumbers } from '../core/run';
import { drawIndex, generateEnemy } from './generate-enemy';
import type { EnemySlot } from './generate-enemy';
import type { Registry } from '../data/registry';

/**
 * Вывод стадии A (ADR-0009 Key Interfaces): скелет маршрута и мировой поток после
 * всех розыгрышей A2/A3. `world` обработчик INIT_RUN сохраняет в `RunState.rng.world`
 * — на нём стадия B продолжает тот же мировой таймлайн (ADR-0009 §2).
 */
export interface SkeletonResult {
  readonly skeleton: RunSkeleton;
  readonly world: RngState;
}

/**
 * Слот врага для боевого узла — из его ПОЗИЦИИ в каркасе §8.1, не из RNG
 * (ADR-0009 §2 «Вывод слота и характеристик врага»): первый `battle` этажа →
 * `fight1`, второй → `fight2`, `boss` → `boss` (на этаже ровно два боя и босс).
 * Индекс первого боя берётся из массива каркаса — игровых чисел в выводе нет
 * (ADR-0008).
 */
function enemySlotFor(kinds: readonly NodeKind[], nodeIndex: number, kind: NodeKind): EnemySlot {
  if (kind === 'boss') return 'boss';
  return kinds.indexOf('battle') === nodeIndex ? 'fight1' : 'fight2';
}

/**
 * Генерирует скелет забега (стадия A, ADR-0009 §2) из мастер-сида. Чистая функция
 * `(seed, reg)`: одинаковые сид и реестр дают идентичный скелет и идентичный
 * мировой поток; вход не мутируется, побочных эффектов нет.
 *
 * Обход — канонический (этажи 1→5 по ключам `enemy_slots`, внутри этажа узлы
 * слева направо); порядок розыгрышей фиксирован таблицей A1–A4 и является
 * контрактом схемы: перестановка строк меняет выборки и воспроизводимость,
 * поэтому ловится мутационным тестом последовательности (ADR-0009 Validation).
 *
 * @throws Error с русской причиной, если хотя бы один пул A2/A3 пуст (guard
 *         непустого пула ADR-0009 §2) или этаж вне `enemy_slots` (§8.2);
 *         розыгрышей при отказе нет.
 */
export function generateRun(seed: number, reg: Registry): SkeletonResult {
  // Мировой поток: производный сид от мастер-сида (ADR-0006, splitmix32).
  const worldSeed = derive(seed, SPLIT_WORLD);
  let world: RngState = { seed: worldSeed, state: worldSeed };
  const floors = routeFloorNumbers(reg).map((floor, floorIndex) => {
    const kinds = floorNodeKinds(floorIndex);
    return kinds.map((kind, nodeIndex): SkeletonNode => {
      // Индекс узла — структурный идентификатор позиции, не игровое значение.
      const base = { id: `node-${String(floor)}-${String(nodeIndex)}`, floor, revealed: false };
      if (kind === 'battle' || kind === 'boss') {
        // A2: три независимых nextInt мирового потока (монстр→разновидность→локация)
        // + вывод maxHp/diceCount по таблицам реестра (розыгрышей нет).
        const slot = enemySlotFor(kinds, nodeIndex, kind);
        const generated = generateEnemy(world, floor, slot, reg);
        world = generated.world;
        return kind === 'battle'
          ? { ...base, kind: 'battle', content: { enemy: generated.content } }
          : { ...base, kind: 'boss', content: { enemy: generated.content } };
      }
      if (kind === 'event') {
        // A3: тип ивента — равномерный выбор из пула §9.4 [ДОПУЩЕНИЕ E15]; повторы
        // одного вида на разных узлах допустимы (канон не запрещает, ADR-0009 §2).
        const draw = drawIndex(world, GENERATED_EVENT_KINDS, 'GENERATED_EVENT_KINDS (§9.4)');
        const event: GeneratedEventKind = GENERATED_EVENT_KINDS[draw.value];
        world = draw.stream;
        return { ...base, kind: 'event', content: { event } };
      }
      if (kind === 'altar') {
        // A4: Алтарь — розыгрышей нет; опции §9.2 наполняет стадия B (pending).
        return { ...base, kind: 'altar', content: { pending: 'altar' } };
      }
      // A4: Костёр §9.3 — выбор игрока (повышение шкалы/отдых), RNG не потребляет.
      return { ...base, kind: 'campfire', content: { campfire: true } };
    });
  });
  return { skeleton: { floors }, world };
}
