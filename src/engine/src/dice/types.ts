// Экземпляры и рука нестандартных кубиков (custom-dice story-001;
// TR-custom-dice-001/002, ADR-0008/0002; канон design/RULES.md §12/§2/§3.1/E1).
//
// Модель (state.ts, turn/turn-start): RunState не несёт отдельного инвентаря рук —
// кубики есть экземпляры общего стола с владельцем (§2); «рука» персонажа —
// выводимое представление: непотопленные нетемповые его кости стола в порядке стола
// (§8.4: затопленный «не занимает слот»; §11: Дротик — ситуативный временный кубик,
// не слот руки). Личная нестандартная кость — предмет категории 'die' реестра
// (items glass_die/ice_die/magma_die/obsidian_die/cheat_die/stone_die),
// «личная собственность» — владелец экземпляра (control-manifest, Feature Layer).
//
// Инварианты:
// - Замена обычной кости личной нестандартной (swapDieIntoHand) мутирует экземпляр
//   слота: id/владелец/грань/зачарование сохраняются, ВТОРОЙ экземпляр не создаётся
//   (§12 «не создавать второй экземпляр», control-manifest «Never создавать второй
//   экземпляр кубика при мутации/превращении»); стол остаётся тем же по размеру —
//   рука сохраняет dice_count (constants реестра), а не растёт.
// - Чужой кубик недоступен структурно: предмет ищется в inventory активного
//   персонажа (RULES.md §5: кубики передать нельзя), мёртвый владелец не берёт
//   кости в руку (hp ≤ 0, Q12/§3.8).
// - Инициализация счётчика Ледяного — при ВЗЯТИИ в руку (§12: 3 броска), не при
//   выдаче предмета; при превращении (Магмовый→Обсидиановый, d-006) счётчик не
//   создаётся — этот модуль превращений не реализует (story-006/008).
// - Числа data-driven (ADR-0008): размер руки — registry.constants.dice_count,
//   категория предмета — registry.items; счётчик Ледяного (ice_rolls §12) пока не
//   имеет адреса в реестре — передан параметром от вызывающего (turn-ролик),
//   запрос tables.dice_types владельцу реестра 2026-12-09; литерал 3 в engine
//   запрещён сканером хардкода.
// - Иммутабельность и чистый переход (ADR-0002): вход не мутируется, принятая
//   замена — новый снимок, отказ — тот же state referentially equal + непустая
//   русская причина (Transition); журнал не пополняется (событие состава броска
//   пишет turn-ролик, конвенция refillHand).
//
// Чистый TypeScript без runtime-зависимостей/DOM/времени (ADR-0001): импорты
// только соседних модулей engine; случайность не потребляется (RNG не двигается).

import { registry } from '../data/registry';
import type { ItemId } from '../data/registry';
import type { Transition } from '../core/reducer';
import type { CharacterId, DieInstance, DieType, RunState } from '../core/state';

/** Нестандартные типы §12 (Стеклянный/Ледяной/Магмовый/Обсидиановый/Мошенника/Каменный). */
const CUSTOM_DICE_TYPES: readonly DieType[] = [
  'glass',
  'ice',
  'magma',
  'obsidian',
  'cheat',
  'stone',
];

/**
 * Предметы-кубики §12 → тип экземпляра. Ключи — только идентификаторы реестра
 * (ItemId, category 'die'); Дротик (dart) — consumable ситуативной кости (§11),
 * в руку как нестандартный кубик §12 не подставляется (отказ), его экземпляром
 * оперирует артефактная ветка (artifacts).
 */
const DIE_ITEM_TYPES: Readonly<Partial<Record<ItemId, DieType>>> = {
  glass_die: 'glass',
  ice_die: 'ice',
  magma_die: 'magma',
  obsidian_die: 'obsidian',
  cheat_die: 'cheat',
  stone_die: 'stone',
};

/** Обычный кубик д6 (взаимозаменяемые кости руки, §12/§1). */
export function isRegular(type: DieType): boolean {
  return type === 'normal';
}

/** Нестандартный тип §12; Дротик (temporary, §11) — не тип §12. */
export function isCustomType(type: DieType): boolean {
  return CUSTOM_DICE_TYPES.includes(type);
}

/**
 * Тип экземпляра для предмета-кубика реестра (items, category 'die');
 * null — предмет не является нестандартным кубиком §12 (артефакт/расходник/Дротик).
 */
export function dieTypeForItem(item: ItemId): DieType | null {
  if (registry.items[item].category !== 'die') return null;
  return DIE_ITEM_TYPES[item] ?? null;
}

/**
 * Значение счётчика бросков при взятии кубика в руку (§12; AC-3):
 * Ледяной — счётчик реестра ice_rolls (3 броска; адрес tables.dice_types —
 * prerequisite, см. шапку модуля), прочие типы — 0 (поле не значимо).
 * При превращении типа (Магмовый→Обсидиановый, d-006) счётчик НЕ создаётся —
 * вызывающий обязан сохранить поле экземпляра, а не звать эту функцию.
 */
export function initIceCounter(type: DieType, iceRolls: number): number {
  return type === 'ice' ? iceRolls : 0;
}

/**
 * Индексы столовых позиций (слотов) руки владельца: непотопленные нетемповые
 * кубики этого владельца на общем столе, в порядке стола (§2/§8.4/§11).
 * Рука может быть усечена выведением костей (таяние/раскол/разрушение, E1) —
 * полное восполнение обеспечивает шаг 2 начала хода (refillHand/turn-ролик;
 * story-009 epic custom-dice), здесь — только выводимое представление.
 */
export function handSlots(state: RunState, owner: CharacterId): readonly number[] {
  const slots: number[] = [];
  state.table.forEach((die, index) => {
    if (die.owner === owner && !die.flooded && !die.temporary) slots.push(index);
  });
  return slots;
}

/** Экземпляры руки владельца (те же объекты стола; порядок — по столу). */
export function handDice(state: RunState, owner: CharacterId): readonly DieInstance[] {
  return handSlots(state, owner).map((index) => state.table[index]);
}

/**
 * Замена обычной кости руки личной нестандартной (контракт состава броска для
 * turn-роли; RULES.md §12 «когда игрок берёт кости в руку для броска, он может
 * заменить обычную кость на свою нестандартную», §3.1, AC-1/AC-2).
 *
 * `position` — индекс слота в handSlots(state, state.active); `itemId` — предмет
 * категории 'die' из inventory активного персонажа; `iceRolls` — счётчик Ледяного
 * из реестра (см. initIceCounter). Принятая замена: экземпляр слота мутируется по
 * типу (тот же id/владелец/грань/зачарование), iceCounter инициализируется по
 * типу; размер стола/руки и состав прочих слотов не меняются, RNG и журнал не
 * трогаются. Отказ (state referentially equal): персонаж мёртв или отсутствует;
 * предмет не кубик §12 или не в личном inventory (чужой недоступен); позиция вне
 * усечённой руки; в слоте не обычная кость.
 */
export function swapDieIntoHand(
  state: RunState,
  position: number,
  itemId: ItemId,
  iceRolls: number,
): Transition {
  const owner = state.active;
  const character = state.party.find((c) => c.id === owner);
  if (character === undefined) {
    return { state, rejected: 'Активный персонаж не найден в партии' };
  }
  if (character.hp <= 0) {
    return { state, rejected: 'Мёртвый персонаж не берёт кости в руку' };
  }
  const type = dieTypeForItem(itemId);
  if (type === null) {
    return { state, rejected: `Предмет «${itemId}» не является нестандартным кубиком §12` };
  }
  if (!character.inventory.includes(itemId)) {
    return {
      state,
      rejected: `Чужой кубик недоступен: «${itemId}» нет в инвентаре активного персонажа`,
    };
  }
  const slots = handSlots(state, owner);
  if (!Number.isInteger(position) || position < 0 || position >= slots.length) {
    return {
      state,
      rejected: 'Позиция руки вне диапазона: рука усечена выведенными костями',
    };
  }
  const tableIndex = slots[position];
  const die = tableIndex === undefined ? undefined : state.table[tableIndex];
  if (die === undefined) {
    return { state, rejected: 'Слот руки не найден на столе' };
  }
  if (!isRegular(die.type)) {
    return {
      state,
      rejected: `Заменить можно только обычный кубик: в слоте тип «${die.type}»`,
    };
  }
  const swapped: DieInstance = { ...die, type, iceCounter: initIceCounter(type, iceRolls) };
  const table = state.table.map((d, index) => (index === tableIndex ? swapped : d));
  return { state: { ...state, table }, rejected: null };
}
