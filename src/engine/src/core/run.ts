// Каркас маршрута забега: каноническая матрица §8.1, порядок узлов и адаптер
// скелет → финальная схема (RULES.md §8.1; ADR-0009 §1; ADR-0010, ревизия
// 2026-11-20; run-floors-enemies story-002 — миграция каркаса foundation-replay).
//
// Разделение ответственности (ADR-0009 §5):
// - `run/generate.ts` — СТАДИЯ A генерации (розыгрыши мирового потока A1–A4,
//   вывод `RunSkeleton`); вызывается ТОЛЬКО из обработчика `INIT_RUN`;
// - `run/generate-enemy.ts` — наполнение боевого узла (A2: монстр/разновидность/
//   локация + вывод maxHp/diceCount по таблицам реестра);
// - этот модуль — СХЕМА маршрута: типы узлов по канону §8.1 (розыгрышей нет),
//   переходник «скелет стадии A → финальный MapNode» (наградовые слоты пустые до
//   стадии B rewards-001) и порядок прохождения (успех — только последний Босс).
//
// Канон §8.1:
//   1 этаж:  Алтарь → Бой → Ивент → Бой → Костёр → Босс
//   2–5:     Ивент  → Бой → Ивент → Бой → Костёр → Босс
// Узлы проходятся строго по порядку; содержимое узлов «Ивент» и «Бой» генерируется
// заранее seeded, но скрыто, пока Оракул не открыл этаж (§8.1) — `revealed` отвечает
// только за видимость, данные лежат в `content` с момента INIT_RUN.
//
// Placeholder pre-roll каркаса foundation (`nextInt(world, dice_count)` на каждый
// боевой узел, значение не хранилось) УДАЛЁН чистым cut-over без ре-экспорта
// (ADR-0009 §2/Migration п.2): его позицию в мировом потоке заняли реальные
// розыгрыши A2 (три nextInt на боевой узел) и A3 (тип ивента). Сдвиг позиции
// мирового потока относительно каркаса — ожидаемое расхождение golden-эталона.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только type
// (схема соседнего модуля + Registry для чтения номеров этажей); DOM/Storage/сети/
// сторонних библиотек/часов/Math.random нет. Игровых чисел нет (ADR-0008): номера
// этажей — ключи `tables.enemy_slots`, нумерация узлов — индексы массивов,
// структурный ноль — позиция первого этажа в матрице §8.1.

import type {
  GeneratedMap,
  MapNode,
  NodeId,
  NodeKind,
  RunSkeleton,
  SkeletonNode,
} from './state';
import type { RunState } from './state';
import type { Registry } from '../data/registry';

/**
 * Каркас узлов одного этажа по RULES.md §8.1. Первый этаж открывается Алтарём
 * (§9.2: первый узел 1 этажа — Алтарь); этажи 2–5 начинаются с Ивента. Порядок
 * узлов — канонический и НЕ зависит от сида (шаг A1 розыгрышей не имеет);
 * содержимое скрыто до Оракула (§8.1).
 */
const FLOOR_FIRST: readonly NodeKind[] = ['altar', 'battle', 'event', 'battle', 'campfire', 'boss'];
const FLOOR_COMMON: readonly NodeKind[] = ['event', 'battle', 'event', 'battle', 'campfire', 'boss'];

/**
 * Виды узлов этажа по его позиции (индекс 0 — первый этаж с Алтарём, далее общий
 * каркас §8.1). Индекс — структурный (порядок обхода), не игровое число.
 */
export function floorNodeKinds(floorIndex: number): readonly NodeKind[] {
  return floorIndex === 0 ? FLOOR_FIRST : FLOOR_COMMON;
}

/**
 * Номера этажей маршрута — ключи таблицы реестра `enemy_slots` (§8.2, ADR-0008:
 * число и нумерация этажей data-driven, литералы не хардкодятся). Порядок —
 * порядок ключей записи реестра (1→5), обход генерации именно он (ADR-0009 §2).
 */
export function routeFloorNumbers(reg: Registry): readonly number[] {
  return Object.keys(reg.tables.enemy_slots).map(Number);
}

/**
 * Адаптер «скелет стадии A → финальный `GeneratedMap`» (ADR-0009 §1). Розыгрышей
 * НЕ делает: только расставляет наградовые слоты, принадлежащие стадии B
 * (`rewards/generate.fillRunContent`, rewards-001), в сериализуемое
 * промежуточное значение `null` (сундук/offer ещё не разыграны; Алтарь —
 * `[null, null, null]`, т.е. ни один вариант ещё не предложен). Поле `content`
 * при этом ОБЯЗАТЕЛЬНО для каждого узла — незаполненный скелет в `RunState.map`
 * не появляется (ADR-0009 §1). Модуль `engine/rewards` в `engine/run` не
 * импортируется (ADR-0009 §5): композицию стадий задаёт `core/reducer`.
 */
export function pendingGeneratedMap(skeleton: RunSkeleton): GeneratedMap {
  return { floors: skeleton.floors.map((floor) => floor.map(pendingNode)) };
}

/** Один узел скелета → финальный MapNode с pending-наградой (0 розыгрышей). */
function pendingNode(node: SkeletonNode): MapNode {
  const base = { id: node.id, floor: node.floor, revealed: node.revealed };
  switch (node.kind) {
    case 'altar':
      return { ...base, kind: 'altar', content: { altar: { options: [null, null, null] } } };
    case 'battle':
      return { ...base, kind: 'battle', content: { enemy: node.content.enemy, chest: null } };
    case 'boss':
      return { ...base, kind: 'boss', content: { enemy: node.content.enemy, chest: null } };
    case 'event':
      return {
        ...base,
        kind: 'event',
        content: { event: { event: node.content.event, offer: null } },
      };
    case 'campfire':
      return { ...base, kind: 'campfire', content: { campfire: true } };
    default: {
      // Exhaustive-проверка: новый вид узла в union без ветки здесь — ошибка
      // компиляции (ADR-0002: замкнутые union обрабатываются исчерпывающе).
      const exhaustive: never = node;
      return exhaustive;
    }
  }
}

/**
 * Узлы маршрута в каноническом порядке прохождения: этажи 1→5, внутри этажа
 * слева направо (§8.1/ADR-0009 §2). Единственный легальный порядок — плоская
 * последовательность этого обхода; пропуск и возврат в ней не представимы
 * (легальный преемник узла — `routeSuccessor`).
 */
export function routeNodes(map: GeneratedMap): readonly MapNode[] {
  const nodes: MapNode[] = [];
  for (const floor of map.floors) {
    for (const node of floor) nodes.push(node);
  }
  return nodes;
}

/**
 * Следующий канонический узел после `nodeId` (§8.1: «узлы проходятся строго по
 * порядку»), или null после последнего узла. Функция чистая и розыгрышей не
 * делает — это предикат порядка маршрута для обработчиков продвижения (бой →
 * следующий узел, NODE_ACTION-резолв → следующий узел, Оракул story-003).
 */
export function routeSuccessor(map: GeneratedMap, nodeId: NodeId): MapNode | null {
  let matched = false;
  for (const floor of map.floors) {
    for (const node of floor) {
      if (matched) return node;
      if (node.id === nodeId) matched = true;
    }
  }
  return null;
}

/** Последний узел маршрута (терминальный узел §8.1 — Босс этажа 5) или null. */
export function terminalNode(map: GeneratedMap): MapNode | null {
  let last: MapNode | null = null;
  for (const floor of map.floors) {
    for (const node of floor) last = node;
  }
  return last;
}

/**
 * Забег стоит на терминальном Боссе (успех §8.1/GDD AC «успех только после
 * последнего босса»): текущий узел — последний узел последнего этажа и его вид
 * `boss`. Иной узел (бой 4 этажа, Босс этажа 1–4, Костёр) терминальным не
 * является, поэтому «завершение до последнего босса» структурно недостижимо.
 * Шаг 6 endTurnChain (§3.7) помечает этим `RunState.runComplete` (state.ts).
 */
export function isTerminalBossNode(state: RunState): boolean {
  const last = terminalNode(state.map);
  return last !== null && last.kind === 'boss' && last.id === state.node;
}
