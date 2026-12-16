// Стадия B генерации контента забега (ADR-0009 §2) + выбор Алтаря §9.2
// (rewards-events story-004, срез B1/AC-1..4).
//
// B1 (алтарь, RULES §9.2): опции строго по индексам options[0]=артефакт,
// options[1]=расходник, options[2]=кость; для каждой категории ровно один
// nextInt мирового потока по упорядоченному allowed-пулу реестра items; пустой
// артефактный пул → options[0]=null без розыгрыша. Шаги B2–B4 (сундуки,
// магазин, сокровищница) — следующие истории эпика; до них поток после
// INIT_RUN равен «стадия A + B1» (фиксируется тестами детерминизма).
//
// Выбор алтаря (applyAltar): +50 золота из generation.tables.altar_gold
// (ADR-0008 — числа только из реестра), предмет в inventory владельца
// (params.owner или активный персонаж), артефакт — в seenArtifacts (§3
// allowed), переход к следующему узлу маршрута (routeSuccessor, run-002
// обход §8.1), фаза 'roll'. Журнал дописывает core/reducer (модуль не
// импортирует journal — composition остаётся за редьюсером, ADR-0009 §5).
//
// Изоляция: без DOM/Storage/Math.random; рантайм-импорты только через
// спецификаторы, покрытые песочницами мутационных харнессов ('../core/*',
// '../data/registry').
import type { NodePayload } from '../core/action';
import type { ArtifactId, GeneratedMap, MapNode, RunState } from '../core/state';
import type { ItemId, Registry } from '../data/registry';
import { nextInt } from '../core/rng-draws';
import type { RngState } from '../core/rng';
import { routeSuccessor } from '../core/run';
import { registry } from '../data/registry';

/** Индекс опции алтаря = категория в этом порядке (ADR-0009 §2/B1). */
const ALTAR_CATEGORY_ORDER = ['artifact', 'consumable', 'die'] as const;

export type AltarCategory = (typeof ALTAR_CATEGORY_ORDER)[number];

/** Позиция категории в options алтаря; null — неизвестная категория. */
export function altarOptionIndex(category: string): number | null {
  const index = ALTAR_CATEGORY_ORDER.indexOf(category as AltarCategory);
  return index < 0 ? null : index;
}

/** Упорядоченный allowed-пул категории (items реестра без встреченных артефактов). */
export function itemPool(reg: Registry, category: AltarCategory, seen: readonly ArtifactId[]): readonly ItemId[] {
  const entries = Object.entries(reg.items) as readonly [ItemId, { category: string; unique_per_run: boolean }][];
  return entries
    .filter(([, def]) => def.category === category)
    .filter(([id]) => category !== 'artifact' || !(seen as readonly string[]).includes(id))
    .map(([id]) => id);
}

export interface RewardStageResult {
  readonly map: GeneratedMap;
  readonly world: RngState;
}

/**
 * B1: разыграть опции алтарей маршрута (обход этажи→узлы, как стадия A;
 * алтарь 1 этажа — первый). Каждый розыгрыш потребляет мировой поток ровно
 * одним nextInt на непустую категорию; seed+состав → те же опции (AC-3 §9.2).
 */
export function fillRunContent(map: GeneratedMap, world: RngState, reg: Registry, seen: readonly ArtifactId[]): RewardStageResult {
  let stream = world;
  const floors = map.floors.map((floor) =>
    floor.map((node): MapNode => {
      if (node.kind !== 'altar') {
        return node;
      }
      const options: readonly (ItemId | null)[] = ALTAR_CATEGORY_ORDER.map((category) => {
        const pool = itemPool(reg, category, seen);
        if (pool.length === 0) {
          return null;
        }
        const draw = nextInt(stream, pool.length);
        stream = draw.stream;
        return pool[draw.value];
      });
      // ALTAR_CATEGORY_ORDER — константа из трёх категорий: индексы 0..2
      // статически не выводятся из .map, поэтому кортеж собирается явно.
      const tuple: readonly [ItemId | null, ItemId | null, ItemId | null] = [options[0], options[1], options[2]];
      return { ...node, content: { altar: { options: tuple } } };
    }),
  );
  return { map: { floors }, world: stream };
}

/** Результат выбора алтаря: новый state (журнал дописывает reducer) или причина. */
export type AltarOutcome =
  | { readonly applied: true; readonly state: RunState }
  | { readonly applied: false; readonly reason: string };

const ALTAR_NODE_TEXT = 'Текущий узел маршрута — не Алтарь';
const ALTAR_CATEGORY_TEXT = 'Недопустимая категория усиления Алтаря: ожидается artifact, consumable или die (§9.2)';
const ALTAR_OWNER_TEXT = 'Владелец предмета не найден в партии';
const ALTAR_NO_GOLD_TEXT = 'Отсутствует таблица золота Алтаря в реестре (ADR-0008)';
const ALTAR_NO_NEXT_TEXT = 'Маршрут не содержит следующего узла после Алтаря';

/**
 * NODE_ACTION {event:'altar'} в фазе 'altar' (story-004).
 * params: {category: 'artifact'|'consumable'|'die', owner?: string}.
 * Отказ (applied:false) — русская причина; state не меняется (referentially
 * equal). Успех: золото (таблица), предмет владельцу, seenArtifacts для
 * артефакта, следующий узел, фаза 'roll'; повторный payload после успеха
 * отсекается фазовым гейтом (фаза уже не 'altar') либо маркером узла.
 */
export function applyAltar(state: RunState, payload: NodePayload): AltarOutcome {
  const category = typeof payload.params?.category === 'string' ? payload.params.category : '';
  const index = altarOptionIndex(category);
  if (index === null) {
    return { applied: false, reason: ALTAR_CATEGORY_TEXT };
  }
  const current = state.map.floors.flat().find((node) => node.id === state.node);
  if (current === undefined || current.kind !== 'altar') {
    return { applied: false, reason: ALTAR_NODE_TEXT };
  }
  const option = current.content.altar.options[index];
  if (option === null) {
    return { applied: false, reason: `Выбранный вариант Алтаря недоступен: категория ${category} исчерпана (§9.2, ADR-0009 B1)` };
  }
  const ownerCharId = typeof payload.params?.owner === 'string' ? payload.params.owner : state.active;
  if (!state.party.some((character) => character.id === ownerCharId)) {
    return { applied: false, reason: ALTAR_OWNER_TEXT };
  }
  const goldEntry = registry.generation.tables.altar_gold.find((row) => row.id === 'altar');
  if (goldEntry === undefined) {
    return { applied: false, reason: ALTAR_NO_GOLD_TEXT };
  }
  const successor = routeSuccessor(state.map, state.node);
  if (successor === null) {
    return { applied: false, reason: ALTAR_NO_NEXT_TEXT };
  }
  const party = state.party.map((character) =>
    character.id === ownerCharId ? { ...character, inventory: [...character.inventory, option] } : character,
  );
  const seenArtifacts = category === 'artifact' && !state.seenArtifacts.includes(option) ? [...state.seenArtifacts, option] : state.seenArtifacts;
  return {
    applied: true,
    state: {
      ...state,
      party,
      seenArtifacts,
      gold: state.gold + goldEntry.gold,
      floor: successor.floor,
      node: successor.id,
      phase: 'roll',
    },
  };
}
