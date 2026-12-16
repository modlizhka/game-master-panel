import { registry } from '@gm/engine/src/data/registry';
import type { ComboType, ItemId } from '@gm/engine/src/data/registry';
import type {
  BreakdownEntry,
  CharacterId,
  CharacterState,
  ClassId,
  DieType,
  EnchantId,
  DebuffId,
  GeneratedEventKind,
  LocationId,
  MapNode,
  MonsterId,
  NodeKind,
  Phase,
} from '@gm/engine/src/core/state';

export const DICE_COUNT = registry.constants.dice_count;
export const PARTY_MAX = registry.constants.party_max;
export const BASE_HP = registry.constants.max_character_hp;
export const BASE_LOCK_LIMIT = registry.constants.base_lock_limit;

const ZERO = DICE_COUNT - DICE_COUNT;
const ONE = BASE_LOCK_LIMIT;
const ALTAR_GOLD_ROW = registry.generation.tables.altar_gold.find((row) => row.id === 'altar');
export const ALTAR_GOLD = ALTAR_GOLD_ROW ? ALTAR_GOLD_ROW.gold : ZERO;

export const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

export const ALTAR_CATEGORIES = ['artifact', 'consumable', 'die'] as const;
export type AltarCategory = (typeof ALTAR_CATEGORIES)[number];

export const CLASS_LABELS: Readonly<Record<ClassId, string>> = {
  knight: 'Рыцарь',
  mage: 'Маг',
};

export const CLASS_HINTS: Readonly<Record<ClassId, string>> = {
  knight: 'Мгновенный урон на первом броске в бою',
  mage: 'Зачарование костей в окне до оценки',
};

export const PHASE_LABELS: Readonly<Record<Phase, string>> = {
  setup: 'Подготовка',
  altar: 'Алтарь',
  roll: 'Бросок',
  accepted: 'Оценка броска',
  choice: 'Точка выбора',
  node: 'Узел маршрута',
  lost: 'Поражение',
};

export const NODE_KIND_LABELS: Readonly<Record<NodeKind, string>> = {
  altar: 'Алтарь',
  battle: 'Бой',
  event: 'Ивент',
  campfire: 'Костёр',
  boss: 'Босс',
};

export const EVENT_KIND_LABELS: Readonly<Record<GeneratedEventKind, string>> = {
  shop: 'Магазин',
  treasury: 'Сокровищница',
  oracle: 'Оракул',
  vagrant: 'Бродяга',
  market: 'Чёрный рынок',
  camp: 'Лагерь беженцев',
};

export const COMBO_LABELS: Readonly<Record<ComboType, string>> = {
  royal: 'Роял',
  quad: 'Каре',
  set: 'Сет',
  big_straight: 'Большой стрит',
  small_straight: 'Малый стрит',
  ones: 'Единицы',
  fives: 'Пятёрки',
};

export const DIE_TYPE_LABELS: Readonly<Record<DieType, string>> = {
  normal: 'Обычная',
  glass: 'Стеклянная',
  ice: 'Ледяная',
  magma: 'Магмовая',
  obsidian: 'Обсидиановая',
  cheat: 'Мошенника',
  stone: 'Каменная',
  dart: 'Дротик',
};

export const ENCHANT_LABELS: Readonly<Record<EnchantId, string>> = {
  burning: 'Поджигание',
  frozen: 'Оледенение',
  electrified: 'Электризация',
  blood: 'Магия крови',
};

export const ENCHANT_LIST: readonly EnchantId[] = ['burning', 'frozen', 'electrified', 'blood'];

export const DEBUFF_LABELS: Readonly<Record<DebuffId, string>> = {
  drunk: 'В говно',
};

export const MONSTER_NAMES: Readonly<Record<MonsterId, string>> = Object.fromEntries(
  registry.generation.pools.monsters.map((m) => [m.id, m.canon_name]),
) as Readonly<Record<MonsterId, string>>;

export const VARIANT_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  registry.generation.pools.enemy_variants.map((v) => [v.id, v.canon_name]),
);

export const LOCATION_NAMES: Readonly<Record<LocationId, string>> = Object.fromEntries(
  registry.generation.pools.locations.map((loc) => [loc.id, loc.canon_name]),
) as Readonly<Record<LocationId, string>>;

export const CATEGORY_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  registry.generation.pools.reward_categories.map((cat) => [cat.id, cat.canon_name]),
);

export interface ItemCatalogEntry {
  readonly id: ItemId;
  readonly name: string;
  readonly description: string;
  readonly category: string;
}

export const ITEM_CATALOG: Readonly<Record<ItemId, ItemCatalogEntry>> = Object.fromEntries(
  (Object.entries(registry.items) as [ItemId, (typeof registry.items)[ItemId]][]).map(([id, def]) => {
    const [rawName, ...rest] = def.notes.split(':');
    const name = rawName ? rawName.trim() : id;
    const rawDesc = rest.join(':').trim();
    const cleaned = rawDesc
      .replace(/\s*RULES\.md.*$/u, '')
      .replace(/\s*\(E\d+\)/gu, '')
      .replace(/\bRECORD\b/gu, 'Запись')
      .trim();
    const description = cleaned.charAt(ZERO).toUpperCase() + cleaned.slice(ONE);
    return [id, { id, name, description, category: def.category }];
  }),
) as Readonly<Record<ItemId, ItemCatalogEntry>>;

const HERO_LETTERS = ['А', 'Б', 'В', 'Г', 'Д', 'Е'] as const;

export function charIds(players: number): CharacterId[] {
  return Array.from({ length: players }, (_, idx) => `char-${String.fromCharCode(97 + idx)}`);
}

export function formatHeroName(id: CharacterId, party?: readonly CharacterState[]): string {
  const index = party ? party.findIndex((c) => c.id === id) : -99;
  const letter = index >= ZERO ? HERO_LETTERS[index] : undefined;
  if (letter) return `Герой ${letter}`;
  const suffix = id.replace(/^char-/u, '').toUpperCase();
  const codeIdx = suffix.charCodeAt(ZERO) - 65;
  const fallback = codeIdx >= ZERO ? HERO_LETTERS[codeIdx] : undefined;
  return fallback ? `Герой ${fallback}` : id;
}

export function formatBreakdownEntry(entry: BreakdownEntry): string {
  if (entry.kind === 'single') {
    return `Грань ${entry.face} (+${entry.score})`;
  }
  return `${COMBO_LABELS[entry.combo]} (+${entry.score})`;
}

export function findCurrentNode(floors: readonly (readonly MapNode[])[], nodeId: string): MapNode | null {
  for (const floor of floors) {
    for (const node of floor) {
      if (node.id === nodeId) return node;
    }
  }
  return null;
}

export function formatNodeLabel(node: MapNode): string {
  if (node.kind === 'event' && node.revealed) {
    return EVENT_KIND_LABELS[node.content.event.event];
  }
  return NODE_KIND_LABELS[node.kind];
}
