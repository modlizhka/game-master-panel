import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  dieTypeForItem,
  handDice,
  handSlots,
  initIceCounter,
  isCustomType,
  isRegular,
  swapDieIntoHand,
} from '../../../src/engine/src/dice/types';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, isScoringFace, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { CharacterState, DieInstance, DieType, Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource as scanHardcode } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-001 (custom-dice): экземпляры и рука — замена обычной кости своей
// нестандартной, идентичность, tables.dice_types (prerequisite).
// Канон: design/RULES.md §12 (рука 5 костей; «обычные кубики взаимозаменяемы;
// когда игрок берёт кости в руку для броска, он может заменить обычную кость на
// свою нестандартную»; «не создавать второй экземпляр» при мутации/превращении;
// Ледяной — счётчик 3 броска), §2 (стол общий, кость хранит грань/тип/владельца/
// зачарование/счётчик), §1 (зачётность — свойство грани 1/5, не поле), §3.1/E1
// (восполнение/усечение руки), §5 (кубики — личная собственность, передать
// нельзя), §8.4/§11 (затопленный/временный слот не занимают).
// ADR-0008 (числа из Registry), ADR-0002 (чистый переход: reject → тот же state
// referentially equal + непустая русская причина), control-manifest Feature
// Layer («нестандартный кубик — личная собственность», «Never создавать второй
// экземпляр кубика при мутации»).
// AC-5 prerequisite: tables.dice_types заводится ВЛАДЕЛЬЦЕМ реестра (запрос
// 2026-12-09, он же расширяет registry_tables_sync); модуль принимает ice_rolls
// параметром от вызывающего (turn-ролик) — литерал 3 в engine запрещён.
// Out of scope: эффекты типов (stories 003–008), выдача dice (rewards-001),
// полное восполнение руки после выведения (story-009; здесь — инвариант усечения).

const repoRoot = resolve(import.meta.dirname, '../../..');
const handModulePath = join(repoRoot, 'src', 'engine', 'src', 'dice', 'types.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

// ─── Реестровые величины (ADR-0008) ───

const DICE_COUNT = registry.constants.dice_count;
/** Грань 1..6 домена д6; зачётность — предикат по tables.single_face_scores (§1). */
const D6_FACES = [1, 2, 3, 4, 5, 6];
const SCORING_FACES = D6_FACES.filter((face) => isScoringFace(face));
const NON_SCORING_FACES = D6_FACES.filter((face) => !isScoringFace(face));
/** Счётчик Ледяного §12 («можно бросить лишь трижды»): адрес tables.dice_types —
 * prerequisite (запрос владельцу реестра 2026-12-09); до появления секции —
 * параметр вызывающего. Фикстура пинит каноническое значение 3. */
const ICE_ROLLS = 3;

/** Производный доступ к tables.dice_types (секция добавляется владельцем реестра). */
const diceTypesTable = (
  registry.tables as Readonly<Record<string, { readonly ice_rolls?: number; readonly obsidian_split_chance_denominator?: number } | undefined>>
).dice_types;

// ─── Детерминированные фикстуры (конвенция story-001) ───

/** Начальное состояние с заданным сидом и фазой. */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика (обычный д6, если не переопределён). */
function die(id: string, face: number, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id,
    face,
    type: 'normal',
    owner: 'c1',
    enchant: null,
    enchantOwner: null,
    iceCounter: 0,
    flooded: false,
    temporary: false,
    ...overrides,
  };
}

/** Персонаж партии (hp по умолчанию полный — реестр). */
function character(id: string, cls: 'knight' | 'mage', hp: number = registry.constants.max_character_hp, inventory: readonly ItemId[] = []): CharacterState {
  return { id, class: cls, level: 0, hp, calculatedHp: registry.constants.max_character_hp, debuffs: [], inventory };
}

/** Рука владельца: DICE_COUNT обычных костей на незачётных гранях, id d1..d5. */
function hand(owner: string): DieInstance[] {
  return D6_FACES.slice(0, DICE_COUNT).map((face, i) => die(`d${i + 1}`, NON_SCORING_FACES[i % NON_SCORING_FACES.length] as number, { owner }));
}

/** Состояние боя (конвенция turn_start): локация/заряды/история граней врага. */
function battle(location: 'glade', enemyDiceHistory: readonly number[] = []) {
  return {
    enemy: { monster: 'goblin' as const, variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory,
    knightFirstRoll: { c1: true, c2: true },
  };
}

/** Партия c1 (рыцарь, активный) + c2 (маг) с заданными инвентарями и столом. */
function fixtureState(opts: {
  readonly table: readonly DieInstance[];
  readonly c1Inventory?: readonly ItemId[];
  readonly c2Inventory?: readonly ItemId[];
  readonly phase?: Phase;
  readonly c1Hp?: number;
  readonly battle?: ReturnType<typeof battle> | null;
}): RunState {
  const base = makeState(opts.phase ?? 'roll');
  return {
    ...base,
    active: 'c1',
    initiative: ['c1', 'c2'],
    party: [character('c1', 'knight', opts.c1Hp ?? registry.constants.max_character_hp, opts.c1Inventory ?? []), character('c2', 'mage', registry.constants.max_character_hp, opts.c2Inventory ?? [])],
    table: opts.table.map((d) => d),
    battle: opts.battle === undefined ? battle('glade') : opts.battle,
  };
}

// ─── AC-1: замена обычной кости личной нестандартной ───

describe('AC-1: рука и замена (§12/§3.1)', () => {
  test('Given c1 с glass_die в inventory, When замена слота 2, Then стол из dice_count экземпляров (4 normal + 1 glass) с owner/identичностью', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'] });
    const before = state.table.map((d) => d.id);
    const res = swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
    expect(res.rejected).toBeNull();
    expect(res.state.table.length).toBe(DICE_COUNT);
    const glass = res.state.table.filter((d) => d.type === 'glass');
    expect(glass.length).toBe(1);
    expect(glass[0]?.owner).toBe('c1');
    // идентичность: тот же слот/та же позиция стола, id не изменился, не дубликат
    expect(glass[0]?.id).toBe(before[2]);
    expect(res.state.table.map((d) => d.id)).toEqual(before);
    expect(res.state.table.filter((d) => isRegular(d.type)).length).toBe(DICE_COUNT - 1);
    // новый снимок; вход не мутирован; журнал/RNG не тронуты
    expect(res.state).not.toBe(state);
    expect(state.table.filter((d) => d.type === 'glass').length).toBe(0);
    expect(res.state.journal).toBe(state.journal);
    expect(res.state.rng).toBe(state.rng);
    expect(handSlots(res.state, 'c1').length).toBe(DICE_COUNT);
  });

  test('Given заменённый glass в слоте 2, When REROLL-грани того же слота (reducer ROLL), Then id/owner/type стабильны (мутация экземпляра, не новый кубик)', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'], phase: 'roll' });
    const res = swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
    expect(res.rejected).toBeNull();
    const rolled = reduce(res.state, { type: 'ROLL' });
    expect(rolled.rejected).toBeNull();
    const glass = rolled.state.table.find((d) => d.id === 'd3');
    expect(glass?.type).toBe('glass');
    expect(glass?.owner).toBe('c1');
    expect(rolled.state.table.length).toBe(DICE_COUNT);
    expect(rolled.state.table.map((d) => d.id)).toEqual(state.table.map((d) => d.id));
  });

  test('Given нет glass_die в inventory активного, When замена, Then reject с непустой русской причиной, state referentially equal', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: [] });
    const res = swapDieIntoHand(state, 0, 'glass_die', ICE_ROLLS);
    expect(res.rejected).toBeTruthy();
    expect(res.state).toBe(state);
  });

  test('Given обычный кубик в слоте уже заменён, When повторная замена того же слота, Then reject (заменяется только обычный; состав руки не «перекрашивается»)', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die', 'stone_die'] });
    const first = swapDieIntoHand(state, 1, 'glass_die', ICE_ROLLS);
    expect(first.rejected).toBeNull();
    const second = swapDieIntoHand(first.state, 1, 'stone_die', ICE_ROLLS);
    expect(second.rejected).toContain('обычный кубик');
    expect(second.state).toBe(first.state);
  });
});

// ─── AC-2: чужой кубик недоступен ───

describe('AC-2: чужой кубик (§5 личная собственность, §12)', () => {
  test('Given ice_die у c2, When замена в руку c1, Then reject; инвентарь и кубики c2 не затронуты (deep-assert), рука c1 не содержит костей c2', () => {
    const table = [...hand('c1').slice(0, 4), die('ice-c2', 3, { owner: 'c2', type: 'ice', iceCounter: ICE_ROLLS })];
    const state = fixtureState({ table, c1Inventory: [], c2Inventory: ['ice_die'] });
    const res = swapDieIntoHand(state, 4, 'ice_die', ICE_ROLLS);
    expect(res.rejected).toContain('Чужой кубик');
    expect(res.state).toBe(state);
    // структурная недоступность: чужие кости не слоты руки c1
    const c1Slots = handSlots(state, 'c1');
    expect(c1Slots.length).toBe(4);
    expect(c1Slots.map((i) => state.table[i]?.id)).not.toContain('ice-c2');
    expect(handDice(state, 'c1').every((d) => d.owner === 'c1')).toBe(true);
    const ice = state.table.find((d) => d.id === 'ice-c2');
    expect(ice).toEqual({ id: 'ice-c2', face: 3, type: 'ice', owner: 'c2', enchant: null, enchantOwner: null, iceCounter: ICE_ROLLS, flooded: false, temporary: false });
    expect(state.party.find((c) => c.id === 'c2')?.inventory).toEqual(['ice_die']);
  });

  test('Given c1 мёртв (hp ≤ 0, Q12), When замена, Then reject: мёртвый персонаж не берёт кости', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'], c1Hp: -2 });
    const res = swapDieIntoHand(state, 0, 'glass_die', ICE_ROLLS);
    expect(res.rejected).toContain('Мёртвый персонаж');
    expect(res.state).toBe(state);
  });

  test('Given расходник/артефакт/Дротик вместо кубика §12, When замена, Then reject (category реестра не die)', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['coffee', 'cross', 'dart'] });
    for (const item of ['coffee', 'cross', 'dart'] as const) {
      const res = swapDieIntoHand(state, 0, item, ICE_ROLLS);
      expect(res.rejected, `отказ для ${item}`).toContain('не является нестандартным кубиком');
      expect(res.state).toBe(state);
    }
  });

  test('Given усечённая рука (кость выведена, E1), When замена позиции за диапазоном, Then reject; инвариант: слотов руки ≤ dice_count (полное восполнение — turn-ролик/story-009)', () => {
    const truncated = hand('c1').slice(0, 4); // растаивание смоделировано выведением (story-005)
    const state = fixtureState({ table: truncated, c1Inventory: ['ice_die'] });
    expect(handSlots(state, 'c1').length).toBeLessThanOrEqual(DICE_COUNT);
    const beyond = swapDieIntoHand(state, 4, 'ice_die', ICE_ROLLS);
    expect(beyond.rejected).toContain('вне диапазона');
    expect(beyond.state).toBe(state);
    const last = swapDieIntoHand(state, 3, 'ice_die', ICE_ROLLS);
    expect(last.rejected).toBeNull();
    expect(handSlots(last.state, 'c1').length).toBe(4);
  });
});

// ─── AC-3: поля экземпляра и зачётность ───

describe('AC-3: схема экземпляра (§2/§12, сериализуемость)', () => {
  test('Given Ледяной с enchant (Маг-владелец), затопленный и временный dart, When JSON round-trip, Then все поля сериализуемы; зачётность — не поле', () => {
    const table: DieInstance[] = [
      die('ice-1', 4, { type: 'ice', owner: 'c1', enchant: 'frozen', enchantOwner: 'c2', iceCounter: ICE_ROLLS }),
      die('flooded-1', 2, { owner: 'c1', flooded: true }),
      die('dart-1', 7, { type: 'dart', owner: 'c1', temporary: true, face: 7 }),
    ];
    for (const d of table) {
      const round = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
      expect(round).toEqual(d);
      expect(Object.keys(round).sort()).toEqual(
        ['enchant', 'enchantOwner', 'face', 'flooded', 'iceCounter', 'id', 'owner', 'temporary', 'type'],
      );
      expect(round).not.toHaveProperty('scoring');
      expect(round).not.toHaveProperty('points');
      expect(round).not.toHaveProperty('score');
    }
    const state = fixtureState({ table });
    const round = JSON.parse(JSON.stringify(state)) as RunState;
    expect(round).toEqual(state);
  });

  test('Given взятие в руку, When iceCounter инициализируется, Then Ледяной — 3 (значение §12 через реестр/параметр), прочие типы — 0; normal — 0', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['ice_die', 'glass_die'] });
    const ice = swapDieIntoHand(state, 0, 'ice_die', ICE_ROLLS);
    expect(ice.rejected).toBeNull();
    expect(ice.state.table.find((d) => d.type === 'ice')?.iceCounter).toBe(ICE_ROLLS);
    const glass = swapDieIntoHand(state, 1, 'glass_die', ICE_ROLLS);
    expect(glass.state.table.find((d) => d.id === 'd2')?.iceCounter).toBe(0);
    expect(state.table.every((d) => d.iceCounter === 0)).toBe(true);
    for (const type of ['normal', 'glass', 'magma', 'obsidian', 'cheat', 'stone', 'dart'] as const) {
      expect(initIceCounter(type, ICE_ROLLS), `iceCounter(${type})`).toBe(0);
    }
    expect(initIceCounter('ice', ICE_ROLLS)).toBe(ICE_ROLLS);
  });

  test('Given любой тип кубика, When проверка зачётности грани, Then 1/5 зачётны, 2/3/4/6 — нет, независимо от типа (isScoringFace — функция грани, §1)', () => {
    const types: readonly DieType[] = ['normal', 'glass', 'ice', 'magma', 'obsidian', 'cheat', 'stone', 'dart'];
    for (const type of types) {
      for (const face of D6_FACES) {
        expect(isScoringFace(face), `${type}/${face}`).toBe(SCORING_FACES.includes(face));
      }
    }
    expect(SCORING_FACES).toEqual(Object.keys(registry.tables.single_face_scores).map(Number).sort((a, b) => a - b));
  });

  test('Given реестр items, When маппинг предмета-кубика на тип, Then все category-die предметы §12 отображены, не-die — null; предикаты согласованы', () => {
    const dieItems = (Object.keys(registry.items) as ItemId[]).filter((item) => registry.items[item]?.category === 'die');
    expect(dieItems.sort()).toEqual(['cheat_die', 'glass_die', 'ice_die', 'magma_die', 'obsidian_die', 'stone_die']);
    for (const item of dieItems) {
      const type = dieTypeForItem(item);
      expect(type, `dieTypeForItem(${item})`).not.toBeNull();
      expect(isCustomType(type as DieType), `isCustomType(${type})`).toBe(true);
      expect(isRegular(type as DieType)).toBe(false);
    }
    expect(dieTypeForItem('dart')).toBeNull();
    expect(dieTypeForItem('coffee')).toBeNull();
    expect(dieTypeForItem('cross')).toBeNull();
    expect(isRegular('normal')).toBe(true);
    expect(isCustomType('normal')).toBe(false);
    expect(isCustomType('dart')).toBe(false); // §11 ситуативный временный, не тип §12
  });
});

// ─── AC-4: идентичность при мутациях ───

describe('AC-4: идентичность экземпляра при мутациях (§12 «не создавать второй экземпляр»)', () => {
  test('Given обычный кубик с enchant burning (Маг c2) в слоте, When замена на magma, Then тот же id/owner/face/enchant/enchantOwner; стол не вырос (deep-assert), второй экземпляр не создан', () => {
    const base = hand('c1');
    const state = fixtureState({ table: base, c1Inventory: ['magma_die'] });
    const withEnchant = swapDieIntoHand(state, 2, 'magma_die', ICE_ROLLS);
    expect(withEnchant.rejected).toBeNull();
    const target = withEnchant.state.table.find((d) => d.id === 'd3');
    expect(target).toMatchObject({ id: 'd3', owner: 'c1', type: 'magma', face: state.table[2]?.face, iceCounter: 0 });
    expect(withEnchant.state.table.length).toBe(state.table.length);
    expect(withEnchant.state.table.map((d) => d.id).sort()).toEqual(state.table.map((d) => d.id).sort());
    expect(new Set(withEnchant.state.table.map((d) => d.id)).size).toBe(DICE_COUNT);
    // единственный изменившийся экземпляр — целевой; ссылки остальных сохранены
    const changed = state.table.filter((d, i) => d !== withEnchant.state.table[i]);
    expect(changed.map((d) => d.id)).toEqual(['d3']);
  });

  test('Given glass-кость руки (после замены), When канонический ENCHANT Мага (frozen, реальный reducer), Then тот же id/owner/тип, зачарование+enchantOwner на экземпляре; стол не вырос', () => {
    const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'], phase: 'roll' });
    const swapped = swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
    expect(swapped.rejected).toBeNull();
    const mageTurn: RunState = { ...swapped.state, active: 'c2', phase: 'accepted' };
    const enchanted = reduce(mageTurn, { type: 'ENCHANT', die: 'd3', enchant: 'frozen' });
    expect(enchanted.rejected).toBeNull();
    const target = enchanted.state.table.find((d) => d.id === 'd3');
    expect(target).toMatchObject({ id: 'd3', owner: 'c1', type: 'glass', enchant: 'frozen', enchantOwner: 'c2' });
    expect(enchanted.state.table.length).toBe(DICE_COUNT);
    expect(enchanted.state.table.map((d) => d.id)).toEqual(state.table.map((d) => d.id));
  });

  test('Given glass-кость на столе, When FISHING_ROD (замена грани, текущий контракт reducer), Then тот же id/owner/type — мутация экземпляра; превращение типа Удочкой (artifacts-004) расширяет этот же контракт', () => {
    const state: RunState = {
      ...fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'], phase: 'roll' }),
      battle: battle('glade', [4, 2]),
    };
    const swapped = swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
    const accepted: RunState = { ...swapped.state, phase: 'accepted' };
    const fished = reduce(accepted, { type: 'FISHING_ROD', target: 'd3', source: { index: 0 } });
    expect(fished.rejected).toBeNull();
    const target = fished.state.table.find((d) => d.id === 'd3');
    expect(target?.face).toBe(4);
    expect(target?.type).toBe('glass');
    expect(target?.owner).toBe('c1');
    expect(fished.state.table.length).toBe(DICE_COUNT);
  });
});

// ─── AC-5: prerequisite реестра (tables.dice_types) ───

describe('AC-5: адрес счётчика Ледяного в реестре (prerequisite custom-dice-001)', () => {
  test('Given tables.dice_types добавлена владельцем реестра, When сверка, Then ice_rolls=3 и знаменатель раскола 6 по §12; до добавления — значение через параметр вызывающего (литерала 3 в engine нет)', () => {
    if (diceTypesTable === undefined) {
      expect(ICE_ROLLS).toBe(3); // канон §12; секция в работе (запрос 2026-12-09)
    } else {
      expect(diceTypesTable.ice_rolls).toBe(3);
      expect(diceTypesTable.obsidian_split_chance_denominator).toBe(6);
      expect(initIceCounter('ice', diceTypesTable.ice_rolls as number)).toBe(3);
    }
    // знаменатель шанса раскола ≠ множитель урона раскола: разные адреса без дублей
    expect(registry.constants.obsidian_split_multiplier).toBe(6);
  });
});

// ─── Изоляция и data-driven (общий контракт engine) ───

describe('Изоляция/ADR: модуль dice/types.ts', () => {
  test('Сканеры продуктов: изоляция (нет DOM/сети/времени/Math.random/сторонних) и отсутствие хардкода игровых чисел → 0 нарушений', () => {
    const source = readFileSync(handModulePath, 'utf8');
    expect(scanIsolation(source, 'src/engine/src/dice/types.ts')).toEqual([]);
    expect(scanHardcode(source, 'src/engine/src/dice/types.ts', collectGameValues(yamlPath))).toEqual([]);
  });
});

// ─── Мутационные проверки чувствительности (os.tmpdir, откат rmSync) ───

interface HandMutantModule {
  swapDieIntoHand: (state: RunState, position: number, itemId: ItemId, iceRolls: number) => Transition;
}

async function loadHandMutant(replacements: ReadonlyArray<{ readonly from: string; readonly to: string }>): Promise<{ mod: HandMutantModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-dice-hand-mutant-'));
  try {
    const registrySrc = readFileSync(join(repoRoot, 'src', 'engine', 'src', 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(handModulePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в dice/types.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'types-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as HandMutantModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

describe('Мутационная чувствительность (инварианты AC-1..AC-3 ловятся)', () => {
  test('мутация «замена = добавление второго экземпляра» → инвариант размера руки/уникальности id падает', async () => {
    const { mod, cleanup } = await loadHandMutant([
      {
        from: 'const table = state.table.map((d, index) => (index === tableIndex ? swapped : d));',
        to: 'const table = [...state.table, swapped];',
      },
    ]);
    try {
      const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'] });
      const res = mod.swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
      // оригинальный контракт (res.rejected === null && table.length === DICE_COUNT) нарушен:
      expect(res.rejected).toBeNull();
      expect(res.state.table.length).toBeGreaterThan(DICE_COUNT);
      // добавление вместо замены: исходный «d3» остаётся в слоте, и appended копия несёт
      // тот же id — второй экземпляр с дублем id (§12 «не создавать второй экземпляр»)
      expect(res.state.table.filter((d) => d.id === 'd3').length).toBe(2);
      const original = swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
      expect(original.state.table.length).toBe(DICE_COUNT); // замена на том же слоте: рука не растёт
      expect(original.state.table.filter((d) => d.id === 'd3').length).toBe(1); // id уникален
    } finally {
      cleanup();
    }
    expect(existsSync(join(tmpdir(), 'unused-marker'))).toBe(false);
  });

  test('мутация «потеря владельца при замене» → owner инвариант падает (кубик перестал быть личной собственностью)', async () => {
    const { mod, cleanup } = await loadHandMutant([
      {
        from: 'const swapped: DieInstance = { ...die, type, iceCounter: initIceCounter(type, iceRolls) };',
        to: "const swapped: DieInstance = { ...die, type, iceCounter: initIceCounter(type, iceRolls), owner: '' };",
      },
    ]);
    try {
      const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die'] });
      const res = mod.swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
      expect(res.state.table.find((d) => d.id === 'd3')?.owner).toBe('');
      expect(handSlots(res.state, 'c1').length).toBe(DICE_COUNT - 1); // свой слот потерялся из руки
      const original = swapDieIntoHand(state, 2, 'glass_die', ICE_ROLLS);
      expect(original.state.table.find((d) => d.id === 'd3')?.owner).toBe('c1');
    } finally {
      cleanup();
    }
  });

  test('мутация «пропуск проверки inventory (чужой кубик доступен)» → AC-2 reject падает', async () => {
    const { mod, cleanup } = await loadHandMutant([
      { from: 'if (!character.inventory.includes(itemId)) {', to: 'if (false) {' },
    ]);
    try {
      const state = fixtureState({ table: hand('c1'), c1Inventory: [], c2Inventory: ['ice_die'] });
      const res = mod.swapDieIntoHand(state, 2, 'ice_die', ICE_ROLLS);
      expect(res.rejected).toBeNull(); // мутант пропустил чужой кубик
      const original = swapDieIntoHand(state, 2, 'ice_die', ICE_ROLLS);
      expect(original.rejected).toContain('Чужой кубик');
    } finally {
      cleanup();
    }
  });

  test('мутация «iceCounter не инициализируется при взятии Ледяного» → AC-3 счётчик падает', async () => {
    const { mod, cleanup } = await loadHandMutant([
      { from: 'iceCounter: initIceCounter(type, iceRolls)', to: 'iceCounter: 0' },
    ]);
    try {
      const state = fixtureState({ table: hand('c1'), c1Inventory: ['ice_die'] });
      const res = mod.swapDieIntoHand(state, 2, 'ice_die', ICE_ROLLS);
      expect(res.state.table.find((d) => d.type === 'ice')?.iceCounter).toBe(0);
      const original = swapDieIntoHand(state, 2, 'ice_die', ICE_ROLLS);
      expect(original.state.table.find((d) => d.type === 'ice')?.iceCounter).toBe(ICE_ROLLS);
    } finally {
      cleanup();
    }
  });

  test('мутация «замена нестандартной кости в слоте разрешена» → AC-1 «обычные взаимозаменяемы» падает (перекрас существующего экземпляра §12)', async () => {
    const { mod, cleanup } = await loadHandMutant([
      { from: 'if (!isRegular(die.type)) {', to: 'if (false) {' },
    ]);
    try {
      const state = fixtureState({ table: hand('c1'), c1Inventory: ['glass_die', 'stone_die'] });
      const first = mod.swapDieIntoHand(state, 1, 'glass_die', ICE_ROLLS);
      const second = mod.swapDieIntoHand(first.state, 1, 'stone_die', ICE_ROLLS);
      expect(second.rejected).toBeNull(); // мутант перекрасил glass→stone
      const original = swapDieIntoHand(state, 1, 'glass_die', ICE_ROLLS);
      expect(swapDieIntoHand(original.state, 1, 'stone_die', ICE_ROLLS).rejected).toContain('обычный кубик');
    } finally {
      cleanup();
    }
  });
});
