import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  RUN_STATE_VERSION,
  createInitialState,
  isScoringFace,
} from '../../../src/engine/src/core/state';
import * as stateApi from '../../../src/engine/src/core/state';
import type {
  Bank,
  BattleState,
  Breakdown,
  CharacterState,
  DieInstance,
  InitialStateResult,
  RunState,
} from '../../../src/engine/src/core/state';
import { INITIAL_HASH, appendEvent, emptyJournal } from '../../../src/engine/src/core/journal';
import type { Journal } from '../../../src/engine/src/core/journal';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType } from '../../../src/engine/src/data/registry';

// Story-005 (foundation-engine-core): схема RunState/DieInstance и
// createInitialState(version). Источник — architecture.md Phase 4, ADR-0002/0008/0010,
// канон design/RULES.md (§1 зачётность, §2 стол/банк, §5 HP/Q12, §12 кубики).
// Все проверки детерминированы (фикстуры, без Math.random/таймеров/DOM);
// мутации выполняются во временных копиях в os.tmpdir и откатываются (rmSync).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');

const CHAR_A = 'char-a';
const CHAR_B = 'char-b';

/** Все поля RunState по architecture.md Phase 4 (AC-1). `runComplete` —
 * терминальный исход §8.1 (run-floors-enemies story-002, ADR-0009): сериализуемый
 * флаг успеха после босса 5 этажа, версия схемы 2. */
const PHASE4_FIELDS = [
  'version', 'seed', 'rng', 'phase', 'active', 'initiative', 'coffeeQueue',
  'table', 'bank', 'party', 'gold', 'upgrades', 'floor', 'node', 'map',
  'runComplete', 'seenArtifacts', 'battle', 'floorFlags', 'journal',
] as const;

/** Контент боевого узла фикстуры (ADR-0009 §1 EnemyContent; числа — из §8.2). */
const ENEMY_F1 = { monster: 'goblin', variant: 'spiky_variant', location: 'glade', maxHp: 100, diceCount: 1 } as const;
const ENEMY_F2 = { monster: 'cobra', variant: 'armored_variant', location: 'desert', maxHp: 300, diceCount: 1 } as const;
const ENEMY_BOSS = { monster: 'draugr', variant: 'bruised_variant', location: 'cursed_house', maxHp: 200, diceCount: 2 } as const;

/** Поля CharacterState по Phase 4: hp/calculatedHp/class/level/debuffs/inventory (+id). */
const CHARACTER_FIELDS = ['id', 'class', 'level', 'hp', 'calculatedHp', 'debuffs', 'inventory'];

/** Поля DieInstance по TR-custom-dice-001 §2 (+id); зачётность НЕ хранимое поле. */
const DIE_FIELDS = [
  'id', 'face', 'type', 'owner', 'enchant', 'enchantOwner',
  'iceCounter', 'flooded', 'temporary',
];

// ─── Детерминированные фикстуры ───

function makeCharacter(id: string, hp: number, calculatedHp: number): CharacterState {
  return { id, class: 'knight', level: 0, hp, calculatedHp, debuffs: [], inventory: [] };
}

function makeDie(overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id: 'die-1', face: 3, type: 'normal', owner: CHAR_A,
    enchant: null, enchantOwner: null, iceCounter: 0, flooded: false, temporary: false,
    ...overrides,
  };
}

/** Кубики всех фикстур AC-4: обычная/Ледяной/Каменный/Стеклянный+Маг/затопленный/временный. */
function makeTable(): DieInstance[] {
  return [
    makeDie({ id: 'die-normal', face: 3 }),
    makeDie({ id: 'die-ice', face: 4, type: 'ice', iceCounter: 3 }),
    makeDie({ id: 'die-stone', face: 2, type: 'stone', owner: CHAR_B }),
    makeDie({
      id: 'die-glass', face: 5, type: 'glass', owner: CHAR_A,
      enchant: 'burning', enchantOwner: CHAR_B, // зачарование наложил Маг char-b (E19)
    }),
    makeDie({ id: 'die-flooded', face: 6, type: 'obsidian', flooded: true }),
    makeDie({ id: 'die-dart', face: 17, type: 'dart', temporary: true }),
  ];
}

function makeBreakdown(): Breakdown {
  return [
    { kind: 'combo', combo: 'set', dice: ['die-normal', 'die-stone', 'die-ice'], score: 30 },
    { kind: 'single', face: 5, die: 'die-glass', score: 5 },
  ];
}

function makeBank(): Bank {
  return {
    current: 205,
    locked: 100,
    lockedBreakdown: [
      { kind: 'combo', combo: 'set', dice: ['die-normal', 'die-stone', 'die-ice'], score: 100 },
    ],
    breakdown: makeBreakdown(),
  };
}

function makeBattle(): BattleState {
  return {
    enemy: { monster: 'draugr', variant: 'burning', hp: 300, maxHp: 300, diceCount: 2 },
    location: 'swamp',
    charges: { locksUsed: 1, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [2, 6],
    knightFirstRoll: {},
  };
}

/** Журнал с хеш-цепочкой: 300 событий → 1 завершённый сегмент + tail 44. */
function makeJournal(): Journal {
  let j = emptyJournal();
  for (let i = 0; i < 300; i++) {
    j = appendEvent(j, {
      type: 'INFRA_EVENT',
      text: `Событие номер ${i}: проверка схемы`,
      params: { n: i },
    });
  }
  return j;
}

function makeUpgrades(): Record<ComboType, number> {
  return {
    set: 2, quad: 1, royal: 0, small_straight: 3, big_straight: 1, ones: 5, fives: 2,
  };
}

/** Полная фикстура RunState со всеми полями Phase 4 (AC-1). */
function makeFullState(): RunState {
  return {
    version: RUN_STATE_VERSION,
    seed: 42,
    rng: {
      world: { seed: 0xb1a00e41, state: 0xb1a00e41 },
      playerRolls: { seed: 0x78a1ece2, state: 0x78a1ece2 },
    },
    phase: 'accepted',
    active: CHAR_A,
    initiative: [CHAR_A, CHAR_B],
    coffeeQueue: [CHAR_B],
    table: makeTable(),
    bank: makeBank(),
    party: [
      {
        id: CHAR_A, class: 'mage', level: 2, hp: 150.5, calculatedHp: 140,
        debuffs: ['drunk'], inventory: ['armor', 'coffee'],
      },
      makeCharacter(CHAR_B, -5, 100),
    ],
    gold: 250,
    upgrades: makeUpgrades(),
    floor: 2,
    node: 'f2-battle-1',
    // ADR-0009 §1 (run-002): MapNode — union по kind с обязательным контентом;
    // наградовые слоты (сундук/offer/опции Алтаря) — pending null до стадии B.
    map: {
      floors: [
        [
          { id: 'f1-altar', kind: 'altar', floor: 1, revealed: true, content: { altar: { options: ['armor', 'clock', 'ice_die'] } } },
          { id: 'f1-battle-1', kind: 'battle', floor: 1, revealed: true, content: { enemy: ENEMY_F1, chest: null } },
          { id: 'f1-event', kind: 'event', floor: 1, revealed: true, content: { event: { event: 'shop', offer: null } } },
          { id: 'f1-battle-2', kind: 'battle', floor: 1, revealed: true, content: { enemy: ENEMY_F2, chest: null } },
          { id: 'f1-campfire', kind: 'campfire', floor: 1, revealed: true, content: { campfire: true } },
          { id: 'f1-boss', kind: 'boss', floor: 1, revealed: true, content: { enemy: ENEMY_BOSS, chest: null } },
        ],
        [
          { id: 'f2-event', kind: 'event', floor: 2, revealed: false, content: { event: { event: 'treasury', offer: null } } },
          { id: 'f2-battle-1', kind: 'battle', floor: 2, revealed: false, content: { enemy: ENEMY_F1, chest: null } },
          { id: 'f2-boss', kind: 'boss', floor: 2, revealed: false, content: { enemy: ENEMY_BOSS, chest: null } },
        ],
      ],
    },
    runComplete: false,
    seenArtifacts: ['armor', 'clock'],
    battle: makeBattle(),
    floorFlags: { beerUsed: true },
    journal: makeJournal(),
  };
}

// ─── Проверочные помощники (используются и тестами, и мутационными проверками) ───

/** Все поля Phase 4 присутствуют (мутация «потеря поля» → падает). */
function assertPhase4Fields(state: RunState): void {
  expect(Object.keys(state).sort()).toEqual([...PHASE4_FIELDS].sort());
}

/** Схема сериализуема: нет функций/Date/undefined/Symbol/NaN/Infinity. */
function assertSerializable(value: unknown, path = 'state'): void {
  if (value === null) return;
  const t = typeof value;
  if (t === 'number') {
    expect(Number.isFinite(value), `число не конечно: ${path}`).toBe(true);
    return;
  }
  if (t === 'string' || t === 'boolean') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertSerializable(v, `${path}[${i}]`));
    return;
  }
  if (t === 'object') {
    expect(value instanceof Date, `Date в схеме: ${path}`).toBe(false);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      expect(v, `undefined в схеме: ${path}.${k}`).not.toBeUndefined();
      assertSerializable(v, `${path}.${k}`);
    }
    return;
  }
  throw new Error(`Недопустимый тип в сериализуемой схеме: ${t} (${path})`);
}

/** HP round-trip точен, без клампинга (мутация «кламп до 0/максимума» → падает). */
function assertHpExact(original: readonly CharacterState[], restored: readonly CharacterState[]): void {
  expect(restored.length).toBe(original.length);
  for (let i = 0; i < original.length; i++) {
    expect(restored[i].hp, `hp персонажа ${original[i].id}`).toBe(original[i].hp);
    expect(restored[i].calculatedHp).toBe(original[i].calculatedHp);
  }
}

/** Зачётность = свойство грани 1/5 (канон §1); мутация «зачётность не от грани» → падает. */
function assertScoringByFace(scoring: (face: number) => boolean): void {
  for (const face of [1, 2, 3, 4, 5, 6]) {
    expect(scoring(face), `грань ${face}`).toBe(face === 1 || face === 5);
  }
}

function unwrap(result: InitialStateResult): RunState {
  if (!result.ok) throw new Error(`Ожидался blank-state, получен отказ: ${result.reason}`);
  return result.state;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type StateModule = {
  RUN_STATE_VERSION: number;
  createInitialState: typeof createInitialState;
  isScoringFace: typeof isScoringFace;
};

/**
 * Загружает мутант state.ts: зависимости (rng/journal/registry — без собственных
 * импортов) стираются в .mjs рядом, спецификаторы импортов мутанта переписываются
 * на них. Мутация обязана найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadStateMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: StateModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-state-mutant-'));
  try {
    const deps = [
      ['rng', 'core/rng.ts'],
      ['journal', 'core/journal.ts'],
      ['registry', 'data/registry.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8');
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(join(engineSrc, 'core/state.ts'), 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в state.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from './rng'", "from './rng.mjs'")
      .replaceAll("from './journal'", "from './journal.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'state-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    const mod = (await import(pathToFileURL(file).href)) as StateModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Мутант десериализации с клампингом HP до [0, calculatedHp] (нарушение Q12).
 * Схемный модуль не вычисляет hp — клампинг мог бы появиться только на пути
 * загрузки/сохранения; мутант воспроизводит именно этот путь round-trip.
 */
async function loadClampMutant(): Promise<{
  roundTripClamped: (state: RunState) => RunState;
  cleanup: () => void;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-hp-clamp-mutant-'));
  try {
    const code = [
      '// Мутант: клампинг HP при десериализации (нарушение инвариантов Q12).',
      'export function roundTripClamped(state) {',
      '  const parsed = JSON.parse(JSON.stringify(state));',
      '  parsed.party = parsed.party.map((ch) => ({',
      '    ...ch,',
      '    hp: Math.min(Math.max(ch.hp, 0), ch.calculatedHp),',
      '  }));',
      '  return parsed;',
      '}',
      '',
    ].join('\n');
    const file = join(dir, 'hp-clamp-mutant.mjs');
    writeFileSync(file, code, 'utf8');
    const mod = (await import(pathToFileURL(file).href)) as {
      roundTripClamped: (state: RunState) => RunState;
    };
    return { roundTripClamped: mod.roundTripClamped, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: сериализуемая схема Phase 4, JSON round-trip без потерь ───

describe('story-005 AC-1: RunState — сериализуемая схема Phase 4, JSON round-trip без потерь', () => {
  test('полная фикстура → round-trip deep-equal; все 19 полей Phase 4; нет функций/Date/undefined', () => {
    const state = makeFullState();
    assertPhase4Fields(state);
    assertSerializable(state);
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(restored).toEqual(state);
    // 32-битные состояния RNG точны (QA: 0xB1A00E41, 0x78A1ECE2)
    expect(restored.rng.world.state).toBe(0xb1a00e41);
    expect(restored.rng.playerRolls.state).toBe(0x78a1ece2);
    // upgrades — 7 шкал, ключи реестра
    expect(Object.keys(restored.upgrades).sort()).toEqual(Object.keys(registry.upgrades).sort());
    expect(Object.keys(restored.upgrades).length).toBe(7);
    // журнал с хеш-цепочкой сохранён (сегменты + tail + length + hash)
    expect(restored.journal.length).toBe(300);
    expect(restored.journal.segments.length).toBe(1);
    expect(restored.journal.tail.length).toBe(44);
    expect(restored.journal.hash).toBe(state.journal.hash);
    expect(restored.journal.hash).not.toBe(INITIAL_HASH);
  });

  test('rng.state=0xFFFFFFFF → round-trip точен (uint32 ≤ 2^53)', () => {
    const state: RunState = {
      ...makeFullState(),
      rng: {
        world: { seed: 0xffffffff, state: 0xffffffff },
        playerRolls: { seed: 0, state: 0 },
      },
    };
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(restored.rng.world.state).toBe(0xffffffff);
    expect(restored.rng.world.seed).toBe(0xffffffff);
    expect(restored.rng.playerRolls.state).toBe(0);
    expect(restored).toEqual(state);
  });

  test('battle=null, пустые initiative/coffeeQueue/seenArtifacts, дробный/отрицательный hp → round-trip без потерь', () => {
    const state: RunState = {
      ...makeFullState(),
      initiative: [],
      coffeeQueue: [],
      seenArtifacts: [],
      battle: null,
      party: [makeCharacter(CHAR_A, -0.5, 100), makeCharacter(CHAR_B, 150.5, 140)],
    };
    assertSerializable(state);
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(restored).toEqual(state);
    expect(restored.battle).toBeNull();
    expect(restored.party[0].hp).toBe(-0.5);
    expect(restored.party[1].hp).toBe(150.5);
  });

  test('мутация «потеря поля» (floorFlags выпадает из blank-state) → тест полноты падает; откат', async () => {
    const { mod, cleanup } = await loadStateMutant([
      { from: '      floorFlags: { beerUsed: false },\n', to: '' },
    ]);
    try {
      const blank = unwrap(mod.createInitialState(RUN_STATE_VERSION));
      expect(() => assertPhase4Fields(blank)).toThrow();
    } finally {
      cleanup();
    }
    // откат: продуктовый модуль по-прежнему содержит все поля Phase 4
    assertPhase4Fields(unwrap(createInitialState(RUN_STATE_VERSION)));
    assertPhase4Fields(makeFullState());
  });
});

// ─── AC-2: общий стол и банк — поля верхнего уровня, не per-owner ───

describe('story-005 AC-2: общий стол/банк не привязаны к владельцу текущего хода (TR-turn-machine-002)', () => {
  test('смена active A→B → ссылки на table/bank не меняются и не дублируются', () => {
    const stateA = makeFullState();
    const stateB: RunState = { ...stateA, active: CHAR_B };
    expect(stateB.table).toBe(stateA.table);
    expect(stateB.bank).toBe(stateA.bank);
    expect(stateB.table).toEqual(stateA.table);
    expect(stateB.bank).toEqual(stateA.bank);
    // один общий стол/банк: поля верхнего уровня, не вложены в персонажа
    assertPhase4Fields(stateA);
    for (const ch of stateA.party) {
      expect(Object.keys(ch).sort()).toEqual([...CHARACTER_FIELDS].sort());
      expect(Object.keys(ch)).not.toContain('table');
      expect(Object.keys(ch)).not.toContain('bank');
    }
  });

  test('партия 1..party_max → один общий стол/банк на партию (схемный инвариант)', () => {
    const base = makeFullState();
    for (let n = 1; n <= registry.constants.party_max; n++) {
      const party = Array.from({ length: n }, (_, i) => makeCharacter(`char-${i}`, 100, 100));
      const state: RunState = { ...base, party, active: party[0].id };
      expect(state.table).toBe(base.table);
      expect(state.bank).toBe(base.bank);
      expect(state.party.length).toBe(n);
      for (const ch of state.party) {
        expect(Object.keys(ch)).not.toContain('table');
        expect(Object.keys(ch)).not.toContain('bank');
      }
    }
  });

  test('active вне инициативы (фикстура) → стол/банк те же', () => {
    const stateA = makeFullState();
    const state: RunState = { ...stateA, active: 'char-outsider', initiative: [CHAR_A, CHAR_B] };
    expect(state.initiative).not.toContain(state.active);
    expect(state.table).toBe(stateA.table);
    expect(state.bank).toBe(stateA.bank);
  });
});

// ─── AC-3: схемные инварианты HP (Q12) ───

describe('story-005 AC-3: hp отрицательный/дробный/выше calculatedHp; максимума нет (Q12)', () => {
  test('hp=-5/150.5/220 при calculatedHp=140 → хранятся как есть, round-trip точен', () => {
    const cases: Array<{ hp: number; calculatedHp: number }> = [
      { hp: -5, calculatedHp: 140 },
      { hp: 150.5, calculatedHp: 140 },
      { hp: 220, calculatedHp: 140 },
    ];
    for (const { hp, calculatedHp } of cases) {
      const ch = makeCharacter(CHAR_A, hp, calculatedHp);
      const state: RunState = { ...makeFullState(), party: [ch] };
      const restored = JSON.parse(JSON.stringify(state)) as RunState;
      assertHpExact(state.party, restored.party);
      expect(restored.party[0].hp).toBe(hp); // без клампинга до 0/максимума
    }
  });

  test('поля максимума/потолка в CharacterState нет; calculatedHp — база, не потолок', () => {
    const ch = makeCharacter(CHAR_A, 220, 140);
    expect(Object.keys(ch).sort()).toEqual([...CHARACTER_FIELDS].sort());
    expect('maxHp' in ch).toBe(false);
    expect('max_hp' in ch).toBe(false);
    expect('hpCap' in ch).toBe(false);
    expect(ch.hp).toBeGreaterThan(ch.calculatedHp); // выше базы допустимо
    // база без Лат — 100 (реестр max_character_hp как НАЧАЛЬНОЕ здоровье, не потолок)
    const base = makeCharacter(CHAR_B, 100, registry.constants.max_character_hp);
    expect(base.calculatedHp).toBe(100);
  });

  test('пример канона §5: 100→120→90→120→140→150→220 → каждый шаг round-trip точен', () => {
    const hpChain = [100, 120, 90, 120, 140, 150, 220];
    const baseChain = [100, 120, 120, 120, 140, 140, 140];
    const party = hpChain.map((hp, i) => makeCharacter(`char-${i}`, hp, baseChain[i]));
    const state: RunState = { ...makeFullState(), party };
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    assertHpExact(party, restored.party);
    expect(restored.party.map((c) => c.hp)).toEqual(hpChain);
  });

  test('edge: hp=0, hp=-0.5, hp>>calculatedHp → без клампинга, round-trip точен', () => {
    const party = [
      makeCharacter('char-zero', 0, 100),
      makeCharacter('char-frac', -0.5, 100),
      makeCharacter('char-over', 10000, 140),
    ];
    const state: RunState = { ...makeFullState(), party };
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    assertHpExact(party, restored.party);
  });

  test('мутация «кламп до 0/максимума» при round-trip → тест инвариантов падает; откат', async () => {
    const { roundTripClamped, cleanup } = await loadClampMutant();
    try {
      const state: RunState = {
        ...makeFullState(),
        party: [
          makeCharacter(CHAR_A, -5, 140),
          makeCharacter(CHAR_B, 220, 140),
          makeCharacter('char-frac', 150.5, 140),
        ],
      };
      const clamped = roundTripClamped(state);
      // мутант обязан НАРУШИТЬ инвариант (тест чувствителен к клампингу)
      expect(() => assertHpExact(state.party, clamped.party)).toThrow();
      expect(clamped.party[0].hp).toBe(0); // -5 клампнут до 0
      expect(clamped.party[1].hp).toBe(140); // 220 клампнут до calculatedHp
    } finally {
      cleanup();
    }
    // откат: продуктовый round-trip сохраняет значения точно
    const state: RunState = {
      ...makeFullState(),
      party: [makeCharacter(CHAR_A, -5, 140), makeCharacter(CHAR_B, 220, 140)],
    };
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    assertHpExact(state.party, restored.party);
  });
});

// ─── AC-4: DieInstance — все поля TR-custom-dice-001, зачётность от грани ───

describe('story-005 AC-4: DieInstance хранит грань/тип/владельца/зачарование+Маг/счётчик/затопление/временность', () => {
  test('фикстуры всех типов → все поля присутствуют, round-trip без потерь', () => {
    const table = makeTable();
    expect(table.length).toBe(6);
    for (const die of table) {
      expect(Object.keys(die).sort()).toEqual([...DIE_FIELDS].sort());
      const restored = JSON.parse(JSON.stringify(die)) as DieInstance;
      expect(restored).toEqual(die);
    }
    const [normal, ice, stone, glass, flooded, dart] = table;
    expect(normal.face).toBe(3);
    expect(normal.type).toBe('normal');
    expect(ice.type).toBe('ice');
    expect(ice.iceCounter).toBe(3);
    expect(stone.type).toBe('stone');
    expect(stone.face).toBe(2);
    expect(stone.owner).toBe(CHAR_B);
    expect(glass.type).toBe('glass');
    expect(glass.enchant).toBe('burning');
    expect(glass.enchantOwner).toBe(CHAR_B); // Маг — владелец зачарования (E19)
    expect(flooded.flooded).toBe(true);
    expect(dart.temporary).toBe(true);
    expect(dart.type).toBe('dart');
  });

  test('зачётность = свойство грани: 1/5 зачётные, 2/3/4/6 незачётные; не хранимое поле', () => {
    assertScoringByFace(isScoringFace);
    // зачётность выводима и не хранится в экземпляре
    for (const die of makeTable()) {
      expect(Object.keys(die)).not.toContain('scoring');
      expect(Object.keys(die)).not.toContain('isScoring');
    }
    // грани вне д6 (Дротик д20) не зачётные как одиночные
    expect(isScoringFace(17)).toBe(false);
    expect(isScoringFace(20)).toBe(false);
  });

  test('edge: iceCounter=0 (растаял), зачарование=null, затопленный/временный → round-trip точен', () => {
    const melted = makeDie({ id: 'die-melted', type: 'ice', iceCounter: 0, face: 1 });
    const plain = makeDie({ id: 'die-plain', enchant: null, enchantOwner: null });
    const flooded = makeDie({ id: 'die-swamp', type: 'glass', flooded: true, enchant: null });
    const temporary = makeDie({ id: 'die-temp', type: 'dart', temporary: true, face: 20 });
    for (const die of [melted, plain, flooded, temporary]) {
      const restored = JSON.parse(JSON.stringify(die)) as DieInstance;
      expect(restored).toEqual(die);
    }
    expect(melted.iceCounter).toBe(0);
    expect(plain.enchant).toBeNull();
    // затопленный не занимает слот/не бросается — схемные флаги сохранены
    expect(flooded.flooded).toBe(true);
    expect(temporary.temporary).toBe(true);
  });

  test('мутация экземпляра сохраняет владельца/идентичность (не создаёт второй экземпляр)', () => {
    const state = makeFullState();
    const ice = state.table.find((d) => d.id === 'die-ice');
    expect(ice).toBeDefined();
    if (!ice) return;
    // таяние: счётчик уменьшается, id/владелец/тип прежние
    const melted: DieInstance = { ...ice, iceCounter: ice.iceCounter - 1 };
    expect(melted.id).toBe(ice.id);
    expect(melted.owner).toBe(ice.owner);
    expect(melted.type).toBe(ice.type);
    const tableAfter = state.table.map((d) => (d.id === ice.id ? melted : d));
    expect(tableAfter.length).toBe(state.table.length); // второй экземпляр не создан
    expect(tableAfter.filter((d) => d.id === ice.id).length).toBe(1);
    // превращение Магмовый→Обсидиановый (E13): тип меняется, идентичность сохраняется
    const magma = makeDie({ id: 'die-magma', type: 'magma', owner: CHAR_B });
    const obsidian: DieInstance = { ...magma, type: 'obsidian' };
    expect(obsidian.id).toBe(magma.id);
    expect(obsidian.owner).toBe(magma.owner);
    // затопление (Болото): флаг меняется, свойства/владелец сохраняются
    const flooded: DieInstance = { ...magma, flooded: true };
    expect(flooded.id).toBe(magma.id);
    expect(flooded.owner).toBe(magma.owner);
    expect(flooded.type).toBe(magma.type);
    // прежний снимок не мутирован
    expect(ice.iceCounter).toBe(3);
  });

  test('мутация «зачётность не от грани» → тест зачётности падает; откат', async () => {
    const { mod, cleanup } = await loadStateMutant([
      {
        from: 'return registry.tables.single_face_scores[face] !== undefined;',
        to: 'return true;', // зачётность отвязана от грани (напр. от разбивки/флага)
      },
    ]);
    try {
      expect(() => assertScoringByFace(mod.isScoringFace)).toThrow();
    } finally {
      cleanup();
    }
    // откат: продуктовый предикат по-прежнему следует грани 1/5
    assertScoringByFace(isScoringFace);
  });
});

// ─── AC-5: createInitialState(version) — blank-state, отказ неизвестной версии ───

describe('story-005 AC-5: createInitialState(version) blank-state; неизвестная версия → отказ; конфигурация только INIT_RUN', () => {
  test('createInitialState(N) → blank-state версии N: без партии/маршрута/боя, журнал пуст', () => {
    const result = createInitialState(RUN_STATE_VERSION);
    expect(result.ok).toBe(true);
    const state = unwrap(result);
    expect(state.version).toBe(RUN_STATE_VERSION);
    assertPhase4Fields(state);
    assertSerializable(state);
    // партия не сконфигурирована (конфигурация — через INIT_RUN)
    expect(state.party).toEqual([]);
    expect(state.initiative).toEqual([]);
    expect(state.coffeeQueue).toEqual([]);
    expect(state.active).toBe('');
    // сгенерированного маршрута нет (generateRun — внутри обработчика INIT_RUN)
    expect(state.map.floors).toEqual([]);
    expect(state.node).toBe('');
    expect(state.floor).toBe(0);
    expect(state.table).toEqual([]);
    expect(state.battle).toBeNull();
    expect(state.seenArtifacts).toEqual([]);
    expect(state.gold).toBe(0);
    expect(state.floorFlags).toEqual({ beerUsed: false });
    // 7 шкал на уровне 0 (базовый ×1)
    expect(Object.keys(state.upgrades).sort()).toEqual(Object.keys(registry.upgrades).sort());
    for (const level of Object.values(state.upgrades)) expect(level).toBe(0);
    // журнал пуст, стартовый хеш цепочки
    expect(state.journal.length).toBe(0);
    expect(state.journal.hash).toBe(INITIAL_HASH);
    // RNG-потоки созданы из placeholder-сида, uint32, декоррелированы
    for (const stream of [state.rng.world, state.rng.playerRolls]) {
      expect(Number.isInteger(stream.seed)).toBe(true);
      expect(Number.isInteger(stream.state)).toBe(true);
      expect(stream.seed).toBeGreaterThanOrEqual(0);
      expect(stream.seed).toBeLessThanOrEqual(0xffffffff);
      expect(stream.state).toBe(stream.seed);
    }
    expect(state.rng.world.seed).not.toBe(state.rng.playerRolls.seed);
    // blank-state сериализуем без потерь
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  test('два вызова createInitialState(N) → идентичный blank-state (детерминизм)', () => {
    const a = unwrap(createInitialState(RUN_STATE_VERSION));
    const b = unwrap(createInitialState(RUN_STATE_VERSION));
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test('версия 999 → отказ с непустой русской причиной, не молчаливое создание текущей', () => {
    const result = createInitialState(999);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('ожидался отказ');
    expect(result.reason.length).toBeGreaterThan(0);
    expect(/[а-яё]/i.test(result.reason)).toBe(true);
    expect(result.reason).toBe('Неизвестная версия состояния');
    expect('state' in result).toBe(false);
  });

  test('версия 0/отрицательная/нецелая/нечисловая → отказ с русской причиной', () => {
    const badVersions: unknown[] = [0, -1, -100, 1.5, NaN, Infinity, '1', null, undefined];
    for (const v of badVersions) {
      const result = createInitialState(v as number);
      expect(result.ok, `версия ${String(v)}`).toBe(false);
      if (result.ok) continue;
      expect(result.reason.length).toBeGreaterThan(0);
      expect(/[а-яё]/i.test(result.reason)).toBe(true);
    }
  });

  test('публичная API-поверхность: нет отдельного канала конфигурации/мутации партии', () => {
    // Единственные value-экспорты модуля: версия схемы, blank-state конструктор,
    // предикат зачётности и замкнутый перечень видов ивента схемы (ADR-0009 §1 —
    // данные, не канал мутации). Функций конфигурации партии/добавления персонажа/
    // мутации состояния нет — конфигурация только через INIT_RUN (foundation-replay).
    const api = stateApi;
    expect(Object.keys(api).sort()).toEqual([
      'GENERATED_EVENT_KINDS', 'RUN_STATE_VERSION', 'createInitialState', 'isScoringFace',
    ]);
    expect(api.GENERATED_EVENT_KINDS).toEqual(['shop', 'treasury', 'oracle', 'vagrant', 'market', 'camp']);
    expect(Array.isArray(api.GENERATED_EVENT_KINDS)).toBe(true);
    expect(typeof api.createInitialState).toBe('function');
    expect(api.createInitialState.length).toBe(1); // сигнатура (version), не (seed)
    for (const name of Object.keys(api)) {
      expect(/configure|addCharacter|setParty|mutate|initRun/i.test(name)).toBe(false);
    }
  });

  test('мутация «молчаливая текущая версия» → тест отказа падает; откат', async () => {
    const { mod, cleanup } = await loadStateMutant([
      {
        from:
          "  if (version !== RUN_STATE_VERSION) {\n" +
          "    return { ok: false, reason: 'Неизвестная версия состояния' };\n" +
          '  }\n',
        to: '',
      },
    ]);
    try {
      const result = mod.createInitialState(999);
      // мутант молчаливо создаёт текущую версию — проверка отказа обязана упасть
      expect(() => expect(result.ok).toBe(false)).toThrow();
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.state.version).toBe(RUN_STATE_VERSION);
    } finally {
      cleanup();
    }
    // откат: продуктовый модуль по-прежнему отказывает неизвестной версии
    expect(createInitialState(999).ok).toBe(false);
    expect(createInitialState(RUN_STATE_VERSION).ok).toBe(true);
  });
});
