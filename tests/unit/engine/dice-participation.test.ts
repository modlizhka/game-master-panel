import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, isScoringFace, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  Breakdown,
  BreakdownEntry,
  CharacterState,
  DieInstance,
  DieType,
  Face,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { participates } from '../../../src/engine/src/dice/participation';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import type { ScoreRollResult } from '../../../src/engine/src/scoring/score-roll';
import { validateBreakdown } from '../../../src/engine/src/scoring/validate-breakdown';
import { collectGameValues, scanSource as scanHardcode } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-002 (custom-dice): участие экземпляра кубика в экземпляре разбивки —
// контракт типов + матрица проверок (TR-custom-dice-003).
// Канон design/RULES.md §1 (максимальная сумма, зачётность 1/5, «одиночная грань —
// не комбинация») и §12 (нестандартные кубики: эффект применяется к СВОЕЙ
// комбинации; Стеклянный в незачётном остатке не участвует и множитель не получает);
// GDD design/gdd/custom-dice.md (Formulas: «score_roll получает фактические грани
// после применения разрешённого выбора и возвращает участие кубика в комбинации»).
// ADR-0002 (чистый переход, детерминизм, инвалидация оверрайда), ADR-0007 (оценщик
// возвращает базу без множителей — ситуативные множители применяет computeDamage),
// ADR-0008 (числа data-driven из Registry).
//
// SCOPE: здесь — предикат участия (dice/participation.ts) и его контракт для
// потребителей 003/004/006 + «оценка по фактическим граням после замен»
// (CHEAT_FACE/FISHING_ROD/GUM через фикстуру стола) + неизменность максимальной
// разбивки от типов §12 + неизменность легальности оверрайда от типов.
// Out of scope: сами эффекты типов §12 (stories 003/004/005/006), алгоритм
// разбивки (dice-scoring-001/002, Complete), предикат легальности и инвалидация
// GM_OVERRIDE как таковые (dice-scoring-003/007: tests/unit/engine/gm_override.test.ts
// — здесь участие в оверрайде читается тем же предикатом, легальность не дублируется).
//
// Все проверки детерминированы (фикстуры граней/типов, seed=42; без Math.random,
// таймеров, DOM); изоляция и data-driven — сканерами продуктов; мутационная
// чувствительность — копии в os.tmpdir с откатом (rmSync), конвенция die_instances/
// gm_override.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const participationPath = join(engineSrc, 'dice', 'participation.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const reportPath = 'src/engine/src/dice/participation.ts';

const SEED = 42;
const HP = registry.constants.max_character_hp;

// ─── Реестровые величины (ADR-0008: игровых чисел в тесте нет) ───

const DICE_COUNT = registry.constants.dice_count;
const COMBO = registry.tables.combo_scores;
const SINGLE = registry.tables.single_face_scores;
/** Ситуативный множитель «своей комбинации» §12 (Стеклянный/Обсидиановый). */
const SITUATIONAL = registry.tables.damage_multipliers.situational_die_multiplier;

/** Домен граней д6 — ключи tables.combo_scores.set (та же конвенция, что engine). */
const D6_FACES: readonly number[] = Object.keys(COMBO.set)
  .map(Number)
  .sort((a, b) => a - b);
const SCORING_FACES = D6_FACES.filter((face) => isScoringFace(face));
const NON_SCORING_FACES = D6_FACES.filter((face) => !isScoringFace(face));

/** Индексыfull руки (0..dice_count-1) — выводятся из реестра, не литералами. */
const HAND: readonly number[] = Array.from({ length: DICE_COUNT }, (_, i) => i);

/** Все кости на одной грани (длина dice_count) — для рояля/полных раскладок. */
function allOn(face: Face): readonly Face[] {
  return Array.from({ length: DICE_COUNT }, () => face);
}

// ─── Контракт идентичности: позиционные die-N ↔ id экземпляров стола ───

/** Позиционный идентификатор кости броска (контракт scoreRoll/validateBreakdown). */
function positionalId(index: number): string {
  return `die-${index}`;
}

/** Идентификатор экземпляра стола фикстуры (d1..d5) — сознательно ≠ позиционному. */
function tableId(index: number): string {
  return `d${index + 1}`;
}

/** Идентификаторы стола по позиционному id разбивки (или сам id, если он столешный). */
function toTableId(table: readonly DieInstance[], id: string): string {
  const index = id.startsWith('die-') ? Number(id.slice('die-'.length)) : -1;
  return index >= 0 && index < table.length ? (table[index]?.id ?? id) : id;
}

/** Разбивка scoreRoll (позиционные die-N) → идентификаторы экземпляров стола. */
function byTableIds(table: readonly DieInstance[], b: Breakdown): Breakdown {
  return b.map((e) =>
    e.kind === 'single'
      ? { ...e, die: toTableId(table, e.die) }
      : { ...e, dice: e.dice.map((id) => toTableId(table, id)) },
  );
}

/** Разбивка с id стола → позиционные die-N для validateBreakdown (конвенция reducer). */
function toPositional(table: readonly DieInstance[], b: Breakdown): Breakdown {
  const tableToIndex = new Map<string, number>(table.map((d, i) => [d.id, i]));
  return b.map((e) => {
    if (e.kind === 'single') {
      const idx = tableToIndex.get(e.die);
      return { ...e, die: idx === undefined ? e.die : positionalId(idx) };
    }
    return {
      ...e,
      dice: e.dice.map((id) => {
        const idx = tableToIndex.get(id);
        return idx === undefined ? id : positionalId(idx);
      }),
    };
  });
}

/** Ссылки экземпляра на кости (структурное зеркало предиката — для сверки). */
function references(entry: BreakdownEntry): readonly string[] {
  return entry.kind === 'combo' ? entry.dice : [entry.die];
}

// ─── Детерминированные фикстуры (конвенция die_instances/gm_override) ───

function makeState(phase: Phase, seed = SEED): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6, если тип не переопределён). */
function die(id: string, face: Face, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id, face, type: 'normal', owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false, ...overrides,
  };
}

function character(id: string, cls: 'knight' | 'mage'): CharacterState {
  return { id, class: cls, level: 0, hp: HP, calculatedHp: HP, debuffs: [], inventory: [] };
}

function battle(enemyDiceHistory: readonly number[] = []): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: HP, maxHp: HP, diceCount: 2 },
    location: 'glade',
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory,
    knightFirstRoll: {},
  };
}

/**
 * Стол фикстуры: грани по позициям, типы — раскладка pattern, идентификаторы
 * d1..d5 (отличны от позиционных die-N → проверка отображения идентичности).
 */
function tableOf(faces: readonly Face[], types: readonly DieType[]): DieInstance[] {
  return faces.map((face, i) => die(tableId(i), face, { type: types[i] ?? 'normal' }));
}

/** Состояние с явным столом в заданной фазе (партия — один Рыцарь char-a). */
function withTable(
  phase: Phase,
  table: readonly DieInstance[],
  overrides: Partial<RunState> = {},
): RunState {
  return {
    ...makeState(phase),
    active: 'char-a',
    initiative: ['char-a'],
    party: [character('char-a', 'knight')],
    battle: battle(),
    table,
    ...overrides,
  };
}

// ─── Матрица «грани × типы стола» (AC-1/AC-3/AC-4) ───

/** Ожидаемый экземпляр разбивки: род, тип комбинации, участники (индексы стола), очки §1. */
interface ExpectedInstance {
  readonly kind: 'combo' | 'single';
  readonly combo?: 'royal' | 'quad' | 'set' | 'small_straight' | 'big_straight';
  readonly members: readonly number[];
  readonly score: number;
}

interface FaceCase {
  readonly name: string;
  readonly faces: readonly Face[];
  readonly instances: readonly ExpectedInstance[];
  readonly leftover: readonly number[];
}

const comboOf = (
  combo: NonNullable<ExpectedInstance['combo']>,
  members: readonly number[],
  score: number,
): ExpectedInstance => ({ kind: 'combo', combo, members, score });
const singleOf = (index: number, score: number): ExpectedInstance => ({ kind: 'single', members: [index], score });

/**
 * Оракул §1 по индексам стола: какие экземпляры и какие кости в них участвуют.
 * Сочетания покрывают все ветви оценщика (стриты, все три размера группы,
 * одиночные, смешанные, полностью незачётный набор) — AC-1 матрица.
 */
const FACE_CASES: readonly FaceCase[] = [
  {
    name: 'роял единиц (все кости одной грани)',
    faces: allOn(1),
    instances: [comboOf('royal', HAND, COMBO.royal[1])],
    leftover: [],
  },
  {
    name: 'роял двоек',
    faces: allOn(2),
    instances: [comboOf('royal', HAND, COMBO.royal[2])],
    leftover: [],
  },
  {
    name: 'сет единиц + одиночная 5 + незачётная в остатке',
    faces: [1, 1, 1, 5, 3],
    instances: [comboOf('set', [0, 1, 2], COMBO.set[1]), singleOf(3, SINGLE[5])],
    leftover: [4],
  },
  {
    name: 'сет пятёрок + одиночная 1 + незачётная в остатке',
    faces: [5, 5, 5, 1, 3],
    instances: [comboOf('set', [0, 1, 2], COMBO.set[5]), singleOf(3, SINGLE[1])],
    leftover: [4],
  },
  {
    name: 'сет двоек (незачётная грань группой) + одиночная 5',
    faces: [2, 2, 2, 5, 3],
    instances: [comboOf('set', [0, 1, 2], COMBO.set[2]), singleOf(3, SINGLE[5])],
    leftover: [4],
  },
  {
    name: 'каре единиц + незачётная в остатке',
    faces: [1, 1, 1, 1, 2],
    instances: [comboOf('quad', [0, 1, 2, 3], COMBO.quad[1])],
    leftover: [4],
  },
  {
    name: 'каре двоек + одиночная 5 (без остатка)',
    faces: [2, 2, 2, 2, 5],
    instances: [comboOf('quad', [0, 1, 2, 3], COMBO.quad[2]), singleOf(4, SINGLE[5])],
    leftover: [],
  },
  {
    name: 'малый стрит 1..5',
    faces: [1, 2, 3, 4, 5],
    instances: [comboOf('small_straight', HAND, COMBO.small_straight)],
    leftover: [],
  },
  {
    name: 'большой стрит 2..6 в порядке броска',
    faces: [5, 2, 3, 4, 6],
    instances: [comboOf('big_straight', HAND, COMBO.big_straight)],
    leftover: [],
  },
  {
    name: 'без группы: одиночные 1 и 5, три незачётные в остатке',
    faces: [1, 2, 2, 4, 5],
    instances: [singleOf(0, SINGLE[1]), singleOf(4, SINGLE[5])],
    leftover: [1, 2, 3],
  },
  {
    name: 'сет троек + две незачётные в остатке',
    faces: [3, 3, 3, 2, 4],
    instances: [comboOf('set', [0, 1, 2], COMBO.set[3])],
    leftover: [3, 4],
  },
  {
    name: 'все незачётные без группы (пустая разбивка)',
    faces: [2, 2, 3, 4, 6],
    instances: [],
    leftover: HAND,
  },
];

/** Кейс со смешанным столом (группа + одиночная + остаток) — фикстура AC-3/AC-5. */
const MIXED_CASE = FACE_CASES[2] as FaceCase;

/**
 * Раскладки типов §12 по слотам руки (обычные + стекло + лёд + камень + мошенник +
 * обсидиан) — участие не должно от них зависеть.
 */
function pattern(cycle: readonly DieType[]): readonly DieType[] {
  return Array.from({ length: DICE_COUNT }, (_, i) => cycle[i % cycle.length] as DieType);
}

const TYPE_PATTERNS: ReadonlyArray<{ readonly name: string; readonly types: readonly DieType[] }> = [
  { name: 'обычные', types: pattern(['normal']) },
  { name: 'стекло/лёд/камень/обычный', types: pattern(['glass', 'ice', 'stone', 'normal']) },
  { name: 'камень/обычный/стекло', types: pattern(['stone', 'normal', 'glass']) },
  { name: 'все нестандартные §12', types: pattern(['glass', 'ice', 'stone', 'cheat', 'obsidian']) },
];

/** Сверка разбивки с оракулом §1 через предикат участия + покрытие костей. */
function assertOracle(table: readonly DieInstance[], r: ScoreRollResult, c: FaceCase): void {
  const b = byTableIds(table, r.breakdown);
  expect(b.length, `${c.name}: число экземпляров`).toBe(c.instances.length);

  const leftoverIds = r.leftover.map((l) => toTableId(table, l.die));
  expect([...leftoverIds].sort(), `${c.name}: незачётный остаток`).toEqual(
    c.leftover.map(tableId).sort(),
  );

  c.instances.forEach((inst, position) => {
    const entry = b[position];
    if (entry === undefined) throw new Error(`Экземпляр ${position} отсутствует`);
    const members = inst.members.map(tableId);
    expect(entry.kind, `${c.name}: род экземпляра ${position}`).toBe(inst.kind);
    if (inst.kind === 'combo') {
      expect(entry.kind === 'combo' && entry.combo, `${c.name}: тип комбинации ${position}`).toBe(inst.combo);
    }
    expect(entry.score, `${c.name}: очки экземпляра ${position} (база §1)`).toBe(inst.score);
    expect([...references(entry)].sort(), `${c.name}: ссылки экземпляра ${position}`).toEqual([...members].sort());
    // Предикат выделяет ровно участников экземпляра и никого больше на столе.
    for (const d of table) {
      expect(
        participates(entry, d.id),
        `${c.name}: participates(${entry.kind}#${position}, ${d.id})`,
      ).toBe(members.includes(d.id));
    }
  });

  // Взаимоисключающее покрытие: каждая кость — ровно в одном экземпляре либо в остатке.
  for (const d of table) {
    const hits = b.filter((e) => participates(e, d.id)).length;
    expect(hits, `${c.name}: экземпляр ${d.id} участвует один раз`).toBe(leftoverIds.includes(d.id) ? 0 : 1);
  }
  // Сторонний id (кость вне броска) не участвует ни в одном экземпляре.
  for (const e of b) expect(participates(e, 'd-outside-table')).toBe(false);

  expect(r.total, `${c.name}: сумма = Σ баз §1`).toBe(c.instances.reduce((sum, i) => sum + i.score, 0));
}

describe('AC-1: матрица «грани × типы стола» — разбивка содержит id участников, предикат идентифицирует участие', () => {
  for (const c of FACE_CASES) {
    for (const p of TYPE_PATTERNS) {
      test(`${c.name} × ${p.name}: участие = экземпляры §1, кости покрыты по одному разу`, () => {
        const table = tableOf(c.faces, p.types);
        assertOracle(table, scoreRoll(table.map((d) => d.face)), c);
      });
    }
  }
});

/**
 * Альтернативная легальная разбивка «все зачётные грани одиночными» (id стола, §1):
 * отличается от автоматической, поэтому GM_OVERRIDE её принимает, а не отменяет
 * (повтор авто-разбивки = отмена оверрайда, dice-scoring story-007).
 */
function singlesOverride(table: readonly DieInstance[]): Breakdown {
  const out: BreakdownEntry[] = [];
  for (const d of table) {
    if (!isScoringFace(d.face)) continue;
    out.push({ kind: 'single', face: d.face, die: d.id, score: SINGLE[d.face] });
  }
  return out;
}

describe('AC-1: контракт идентичности участников (позиционные die-N и id стола)', () => {
  test('разбивка scoreRoll ссылается на позиции броска die-N; тот же предикат читает и их, и id стола после отображения reducer', () => {
    const table = tableOf([1, 1, 1, 5, NON_SCORING_FACES[0]], pattern(['glass', 'normal', 'ice', 'normal', 'stone']));
    const r = scoreRoll(table.map((d) => d.face));
    // Позиционное представление (выход оценщика): участие адресуется die-N.
    const setEntry = r.breakdown.find((e) => e.kind === 'combo');
    expect(setEntry).toBeDefined();
    for (const i of [0, 1, 2]) expect(participates(setEntry as BreakdownEntry, positionalId(i))).toBe(true);
    expect(participates(setEntry as BreakdownEntry, positionalId(4))).toBe(false);
    // Табличное представление (state.bank.breakdown, GM_OVERRIDE): тот же предикат по id экземпляра.
    const mapped = byTableIds(table, r.breakdown);
    const mappedSet = mapped.find((e) => e.kind === 'combo') as BreakdownEntry;
    expect(participates(mappedSet, 'd1')).toBe(true);
    expect(participates(mappedSet, 'die-0')).toBe(false);
  });

  test('QA AC-1: смешанный стол [d1:1(glass), d2:1, d3:1, d4:5(ice), d5:2] → сет {d1,d2,d3} одной группой, одиночная 5 — d4, d5 в остатке; очки §1 без ×2 стекла; d1 не в одиночных экземплярах', () => {
    const table = [
      die('d1', 1, { type: 'glass' }),
      die('d2', 1),
      die('d3', 1),
      die('d4', 5, { type: 'ice', iceCounter: registry.tables.dice_types.ice_rolls }),
      die('d5', NON_SCORING_FACES[0]),
    ];
    const r = scoreRoll(table.map((d) => d.face));
    const b = byTableIds(table, r.breakdown);
    const setEntry = b.find((e) => e.kind === 'combo') as BreakdownEntry;
    const fiveEntry = b.find((e) => e.kind === 'single') as BreakdownEntry;
    expect(references(setEntry)).toEqual(['d1', 'd2', 'd3']);
    expect(references(fiveEntry)).toEqual(['d4']);
    // Стеклянный в сете — участник группы и НЕ одиночный экземпляр (сет — одна группа).
    expect(participates(setEntry, 'd1')).toBe(true);
    expect(b.some((e) => e.kind === 'single' && participates(e, 'd1'))).toBe(false);
    expect(participates(fiveEntry, 'd5')).toBe(false);
    expect(r.leftover.map((l) => l.die)).toEqual(['die-4']);
    // База без ситуативных множителей (ADR-0007): очки реестром, ×2 стекла нет.
    expect(r.total).toBe(COMBO.set[1] + SINGLE[5]);
    expect(r.total).not.toBe((COMBO.set[1] + SINGLE[5]) * SITUATIONAL);
  });

  test('чистота предиката: вход не мутируется, повторный вызов детерминирован', () => {
    const entry: BreakdownEntry = { kind: 'combo', combo: 'set', dice: [tableId(0), tableId(1), tableId(2)], score: COMBO.set[1] };
    const snapshot = JSON.stringify(entry);
    const first = participates(entry, tableId(0));
    const second = participates(entry, tableId(0));
    expect(first).toBe(true);
    expect(second).toBe(first);
    expect(JSON.stringify(entry)).toBe(snapshot);
    expect(participates(entry, tableId(3))).toBe(false);
  });
});

describe('AC-2: оценка по фактическим граням после разрешённой замены (пересчёта задним числом нет)', () => {
  test('CHEAT_FACE d5 2→5 до EVALUATE_ROLL: пятёрка вошла в разбивку, id стола в bank.breakdown, d4 не участвует', () => {
    const table = tableOf([1, 1, 1, 2, 2], pattern(['normal', 'normal', 'normal', 'stone', 'cheat']));
    const state = withTable('accepted', table);
    const before = scoreRoll(state.table.map((d) => d.face));
    expect(before.breakdown.some((e) => participates(byTableIds(table, [e])[0] as BreakdownEntry, 'd5'))).toBe(false);

    const cheated = reduce(state, { type: 'CHEAT_FACE', die: 'd5', face: 5 });
    expect(cheated.rejected).toBeNull();
    expect(cheated.state.table.map((d) => d.face)).toEqual([1, 1, 1, 2, 5]);

    const evaluated = reduce(cheated.state, { type: 'EVALUATE_ROLL' });
    expect(evaluated.rejected).toBeNull();
    const bank = evaluated.state.bank.breakdown;
    const setEntry = bank.find((e) => e.kind === 'combo') as BreakdownEntry;
    const fiveEntry = bank.find((e) => e.kind === 'single') as BreakdownEntry;
    expect(references(setEntry)).toEqual(['d1', 'd2', 'd3']);
    expect(references(fiveEntry)).toEqual(['d5']);
    expect(fiveEntry.kind === 'single' && fiveEntry.face).toBe(5);
    // Камень в остатке: не участник ни одного экземпляра разбивки состояния.
    for (const e of bank) expect(participates(e, 'd4')).toBe(false);
  });

  test('FISHING_ROD (грань из истории врага) d3 2→1: кость вошла в сет по фактической грани, до замены была в остатке', () => {
    const table = tableOf([1, 1, 2, 3, 4], pattern(['normal', 'normal', 'glass', 'normal', 'normal']));
    const state = withTable('accepted', table, { battle: battle([1]) });
    const before = scoreRoll(table.map((d) => d.face));
    expect(before.breakdown.every((e) => !participates(byTableIds(table, [e])[0] as BreakdownEntry, 'd3'))).toBe(true);
    expect(before.leftover.some((l) => toTableId(table, l.die) === 'd3')).toBe(true);

    const fished = reduce(state, { type: 'FISHING_ROD', target: 'd3', source: { index: 0 } });
    expect(fished.rejected).toBeNull();
    expect(fished.state.table.map((d) => d.face)).toEqual([1, 1, 1, 3, 4]);

    const r = scoreRoll(fished.state.table.map((d) => d.face));
    const setEntry = byTableIds(fished.state.table, r.breakdown).find((e) => e.kind === 'combo') as BreakdownEntry;
    expect(references(setEntry)).toEqual(['d1', 'd2', 'd3']);
    expect(participates(setEntry, 'd3')).toBe(true);
    expect(r.leftover.map((l) => toTableId(fished.state.table, l.die)).sort()).toEqual(['d4', 'd5']);
  });

  test('GUM_FACE: до оценки снимка разбивки нет; участие — по фактической грани стола (фикстура выбранной грани)', () => {
    // Полная механика Жвачки (выбор грани действием) — вне story-002: здесь контракт
    // «оценка по фактическим граням после разрешённого выбора» на фикстуре стола.
    const gummed = tableId(4);
    const gumFace = SCORING_FACES[1] as Face; // грань 5 — зачётная, выбранная Жвачкой
    const before = [die('d1', 1), die('d2', 2), die('d3', 2), die('d4', 2), die(gummed, NON_SCORING_FACES[3])];
    // Тот же экземпляр (id/тип сохранены), грань — выбранная Жвачкой.
    const after = before.map((d) => (d.id === gummed ? die(d.id, gumFace, { type: d.type }) : d));

    const preRoll = scoreRoll(before.map((d) => d.face));
    expect(preRoll.leftover.map((l) => toTableId(before, l.die))).toEqual([gummed]);
    expect(preRoll.breakdown.every((e) => !participates(byTableIds(before, [e])[0] as BreakdownEntry, gummed))).toBe(true);

    const rolling = withTable('roll', after);
    const declared = reduce(rolling, { type: 'GUM_FACE', die: gummed, face: gumFace });
    expect(declared.rejected).toBeNull();
    // Снимка оценки до EVALUATE_ROLL нет — пересчитывать задним числом нечего.
    expect(declared.state.bank.breakdown).toEqual([]);
    expect(declared.state.overrideBreakdown ?? null).toBeNull();

    const postRoll = scoreRoll(after.map((d) => d.face));
    const b = byTableIds(after, postRoll.breakdown);
    expect(postRoll.total).toBe(COMBO.set[2] + SINGLE[1] + SINGLE[gumFace]);
    const setEntry = b.find((e) => e.kind === 'combo') as BreakdownEntry;
    expect(references(setEntry)).toEqual(['d2', 'd3', 'd4']);
    expect(participates(setEntry, gummed)).toBe(false);
    const gumSingle = b.find((e) => participates(e, gummed)) as BreakdownEntry;
    expect(gumSingle.kind).toBe('single');
  });

  test('пересчёта задним числом нет: после EVALUATE_ROLL CHEAT_FACE отклонён, bank.breakdown — та же ссылка и те же участники', () => {
    const table = tableOf([1, 1, 1, 5, NON_SCORING_FACES[0]], pattern(['normal', 'normal', 'normal', 'cheat', 'normal']));
    const evaluated = reduce(withTable('accepted', table), { type: 'EVALUATE_ROLL' });
    expect(evaluated.rejected).toBeNull();
    const bank = evaluated.state.bank.breakdown;
    const attempt: Transition = reduce(evaluated.state, { type: 'CHEAT_FACE', die: 'd4', face: NON_SCORING_FACES[0] });
    expect(attempt.rejected).not.toBeNull();
    expect(/[а-яё]/i.test(attempt.rejected as string)).toBe(true);
    expect(attempt.state).toBe(evaluated.state);
    expect(attempt.state.bank.breakdown).toBe(bank);
  });

  test('оверрайд заменой грани инвалидируется (контракт scoring-007), а участие — по авто-разбивке новых граней', () => {
    const table = tableOf([1, 1, 1, 2, 2], pattern(['normal', 'normal', 'normal', 'normal', 'cheat']));
    const state = withTable('accepted', table);
    const override = singlesOverride(table);
    const overridden = reduce(state, { type: 'GM_OVERRIDE', breakdown: override });
    expect(overridden.rejected).toBeNull();
    expect(overridden.state.overrideBreakdown).not.toBeNull();
    // Участие в оверрайде читается тем же предикатом: одиночные — только свои кости.
    for (const e of overridden.state.overrideBreakdown as Breakdown) {
      expect(participates(e, 'd1')).toBe(references(e).includes('d1'));
      expect(participates(e, 'd5')).toBe(false);
    }

    const cheated = reduce(overridden.state, { type: 'CHEAT_FACE', die: 'd5', face: 5 });
    expect(cheated.rejected).toBeNull();
    expect(cheated.state.overrideBreakdown ?? null).toBeNull();
    const fresh = byTableIds(cheated.state.table, scoreRoll(cheated.state.table.map((d) => d.face)).breakdown);
    const five = fresh.find((e) => e.kind === 'single') as BreakdownEntry;
    expect(participates(five, 'd5')).toBe(true);
  });
});

describe('AC-3: стеклянный в незачётном остатке не участвует ни в одном экземпляре, множитель не применяется', () => {
  const glassLeftover = [
    die('d1', 1),
    die('d2', 1),
    die('d3', 1),
    die('d4', NON_SCORING_FACES[0], { type: 'glass' }),
    die('d5', 5),
  ];

  test('participates(glass) ложна во всех экземплярах разбивки, кость стоит в leftover', () => {
    const r = scoreRoll(glassLeftover.map((d) => d.face));
    const b = byTableIds(glassLeftover, r.breakdown);
    for (const e of b) expect(participates(e, 'd4')).toBe(false);
    expect(r.leftover.map((l) => toTableId(glassLeftover, l.die))).toEqual(['d4']);
  });

  test('оценка не применяет ситуативный множитель: bank = Σ баз §1, стеклянный остался на столе (E4 только для участника)', () => {
    const evaluated = reduce(withTable('accepted', glassLeftover), { type: 'EVALUATE_ROLL' });
    expect(evaluated.rejected).toBeNull();
    const base = COMBO.set[1] + SINGLE[5];
    expect(evaluated.state.bank.current).toBe(base);
    expect(evaluated.state.bank.breakdown.reduce((sum, e) => sum + e.score, 0)).toBe(base);
    expect(evaluated.state.table.some((d) => d.id === 'd4' && d.type === 'glass')).toBe(true);
  });

  test('контраст: тот же сет с стеклянным участником — множитель своей комбинации применён (участие — единственный дискриминатор)', () => {
    const glassMember = [
      die('d1', 1, { type: 'glass' }),
      die('d2', 1),
      die('d3', 1),
      die('d4', NON_SCORING_FACES[0]),
      die('d5', 5),
    ];
    const r = scoreRoll(glassMember.map((d) => d.face));
    const setEntry = byTableIds(glassMember, r.breakdown).find((e) => e.kind === 'combo') as BreakdownEntry;
    expect(participates(setEntry, 'd1')).toBe(true);
    expect(r.total).toBe(COMBO.set[1] + SINGLE[5]);

    const evaluated = reduce(withTable('accepted', glassMember), { type: 'EVALUATE_ROLL' });
    expect(evaluated.state.bank.current).toBe(COMBO.set[1] * SITUATIONAL + SINGLE[5]);
  });
});

describe('AC-4: типы §12 не меняют максимальную разбивку (рояль, стрит при усечённой руке — регрессия E1)', () => {
  test('рояль 1,1,1,1,1 из стеклянных/каменных/ледяных — одна группа всех dice_count костей, очки royal[1]', () => {
    for (const p of TYPE_PATTERNS) {
      const table = tableOf(allOn(1), p.types);
      const r = scoreRoll(table.map((d) => d.face));
      const b = byTableIds(table, r.breakdown);
      expect(b.length, p.name).toBe(1);
      const royal = b[0] as BreakdownEntry;
      expect(royal.kind === 'combo' && royal.combo).toBe('royal');
      for (const d of table) expect(participates(royal, d.id)).toBe(true);
      expect(r.total).toBe(COMBO.royal[1]);
      expect(r.leftover).toEqual([]);
    }
  });

  test('разбивка не зависит от раскладки типов: идентична обычному столу при тех же гранях (матрица целиком)', () => {
    for (const c of FACE_CASES) {
      const normal = tableOf(c.faces, pattern(['normal']));
      const reference = scoreRoll(normal.map((d) => d.face));
      for (const p of TYPE_PATTERNS) {
        const table = tableOf(c.faces, p.types);
        expect(byTableIds(table, scoreRoll(table.map((d) => d.face)).breakdown), `${c.name} × ${p.name}`).toEqual(
          byTableIds(normal, reference.breakdown),
        );
      }
    }
  });

  test('стрит требует dice_count костей: усечённая рука 1,2,3,4 → стрита нет, группа нет, одиночная 1, остаток 3 (E1)', () => {
    const truncated = [1, 2, 3, 4].map((face, i) => die(tableId(i), face, { type: i === 1 ? 'glass' : 'normal' }));
    const r = scoreRoll(truncated.map((d) => d.face));
    expect(r.breakdown.some((e) => e.kind === 'combo')).toBe(false);
    const one = byTableIds(truncated, r.breakdown)[0] as BreakdownEntry;
    expect(references(one)).toEqual(['d1']);
    expect(r.leftover.map((l) => toTableId(truncated, l.die)).sort()).toEqual(['d2', 'd3', 'd4']);
    expect(r.total).toBe(SINGLE[1]);
  });

  test('усечённая рука 2,3,4,5: стрит невозможен, группа невозможна — участие только у одиночной 5', () => {
    const truncated = [2, 3, 4, 5].map((face, i) => die(tableId(i), face, { type: i === 0 ? 'stone' : 'ice', iceCounter: registry.tables.dice_types.ice_rolls }));
    const r = scoreRoll(truncated.map((d) => d.face));
    const b = byTableIds(truncated, r.breakdown);
    expect(b.length).toBe(1);
    expect(participates(b[0] as BreakdownEntry, 'd4')).toBe(true);
    for (const id of ['d1', 'd2', 'd3']) expect(participates(b[0] as BreakdownEntry, id)).toBe(false);
    expect(r.total).toBe(SINGLE[5]);
  });

  test('полная рука 1,2,3,4,5 при нестандартных типах — стрит единственной группой всех костей (без побочных экземпляров)', () => {
    const table = tableOf([1, 2, 3, 4, 5], pattern(['glass', 'stone', 'ice', 'cheat', 'obsidian']));
    const r = scoreRoll(table.map((d) => d.face));
    const b = byTableIds(table, r.breakdown);
    expect(b.length).toBe(1);
    const straight = b[0] as BreakdownEntry;
    for (const d of table) expect(participates(straight, d.id)).toBe(true);
    expect(r.total).toBe(COMBO.small_straight);
  });

  test('каре при усечённой руке остаётся каре (размер группы — dice_count-1), тип не добавляет экземпляров', () => {
    const quad = [1, 1, 1, 1].map((face, i) => die(tableId(i), face, { type: 'stone' }));
    const r = scoreRoll(quad.map((d) => d.face));
    const b = byTableIds(quad, r.breakdown);
    expect(b.length).toBe(1);
    const entry = b[0] as BreakdownEntry;
    expect(entry.kind === 'combo' && entry.combo).toBe('quad');
    for (const d of quad) expect(participates(entry, d.id)).toBe(true);
    expect(r.total).toBe(COMBO.quad[1]);
  });
});

describe('AC-5: легальность разбивки по экземплярам не зависит от типов §12 (предикат — scoring-007, здесь не дублируется)', () => {
  /** Разбивка по оракулу §1 (id стола) — авто-форма для кейса матрицы. */
  function oracleBreakdown(c: FaceCase): Breakdown {
    return c.instances.map((inst) =>
      inst.kind === 'combo'
        ? { kind: 'combo', combo: inst.combo ?? 'set', dice: inst.members.map(tableId), score: inst.score }
        : {
            kind: 'single',
            face: (c.faces[inst.members[0] as number] as Face),
            die: tableId(inst.members[0] as number),
            score: inst.score,
          },
    );
  }

  test('validateBreakdown даёт один verdict для одинаковых граней/разбивки на всех раскладках типов', () => {
    for (const c of FACE_CASES) {
      const auto = TYPE_PATTERNS.map((p) => {
        const table = tableOf(c.faces, p.types);
        return validateBreakdown(table.map((d) => d.face), toPositional(table, oracleBreakdown(c)));
      });
      const singles = TYPE_PATTERNS.map((p) => {
        const table = tableOf(c.faces, p.types);
        return validateBreakdown(table.map((d) => d.face), toPositional(table, singlesOverride(table)));
      });
      expect(auto, c.name).toEqual(auto.map(() => true));
      expect(singles, c.name).toEqual(singles.map(() => true));
    }
  });

  test('альтернативная разбивка ГМа (не авто) принимается; участие экземпляров в ней читается предикатом, тип не влияет', () => {
    // Четыре единицы: авто — каре {d1..d4}; ГМ разбивает иначе — сет {d2,d3,d4} +
    // одиночная d1 (Стеклянный вне комбинации → по §12 множителя своей комбы нет).
    const table = tableOf([1, 1, 1, 1, 5], pattern(['glass', 'normal', 'normal', 'normal', 'stone']));
    const auto = byTableIds(table, scoreRoll(table.map((d) => d.face)).breakdown);
    expect(participates(auto[0] as BreakdownEntry, 'd1')).toBe(true);

    const override: Breakdown = [
      { kind: 'combo', combo: 'set', dice: ['d2', 'd3', 'd4'], score: COMBO.set[1] },
      { kind: 'single', face: 1, die: 'd1', score: SINGLE[1] },
      { kind: 'single', face: 5, die: 'd5', score: SINGLE[5] },
    ];
    expect(validateBreakdown(table.map((d) => d.face), toPositional(table, override))).toBe(true);
    const accepted = reduce(withTable('accepted', table), { type: 'GM_OVERRIDE', breakdown: override });
    expect(accepted.rejected).toBeNull();
    expect(accepted.state.overrideBreakdown).not.toBeNull();
    const setEntry = (accepted.state.overrideBreakdown as Breakdown).find((e) => e.kind === 'combo') as BreakdownEntry;
    expect(references(setEntry)).toEqual(['d2', 'd3', 'd4']);
    expect(participates(setEntry, 'd1')).toBe(false);
    expect(participates(setEntry, 'd5')).toBe(false);
  });

  test('оверрайд с чужим id: validateBreakdown false и GM_OVERRIDE отклонён (state referentially equal) на любом типе стола', () => {
    for (const p of TYPE_PATTERNS) {
      const table = tableOf(MIXED_CASE.faces, p.types);
      const state = withTable('accepted', table);
      const alien: Breakdown = [
        { kind: 'combo', combo: 'set', dice: [tableId(0), tableId(1), tableId(2)], score: COMBO.set[1] },
        { kind: 'single', face: 5, die: 'd7', score: SINGLE[5] },
      ];
      expect(validateBreakdown(table.map((d) => d.face), toPositional(table, alien)), p.name).toBe(false);
      const rejected = reduce(state, { type: 'GM_OVERRIDE', breakdown: alien });
      expect(rejected.rejected, p.name).not.toBeNull();
      expect(/[а-яё]/i.test(rejected.rejected as string)).toBe(true);
      expect(rejected.state).toBe(state);
    }
  });

  test('двойное использование кости и незачётная грань в одиночном экземпляре — нелегальны независимо от типа кубика', () => {
    for (const p of TYPE_PATTERNS) {
      const table = tableOf(MIXED_CASE.faces, p.types);
      const doubleUse: Breakdown = [
        { kind: 'combo', combo: 'set', dice: [tableId(0), tableId(1), tableId(2)], score: COMBO.set[1] },
        { kind: 'single', face: 1, die: tableId(0), score: SINGLE[1] },
      ];
      const nonScoringSingle: Breakdown = [
        { kind: 'single', face: 1, die: tableId(0), score: SINGLE[1] },
        { kind: 'single', face: 1, die: tableId(1), score: SINGLE[1] },
        { kind: 'single', face: 1, die: tableId(2), score: SINGLE[1] },
        { kind: 'single', face: 5, die: tableId(3), score: SINGLE[5] },
        { kind: 'single', face: MIXED_CASE.faces[4] as Face, die: tableId(4), score: 0 },
      ];
      expect(validateBreakdown(table.map((d) => d.face), toPositional(table, doubleUse)), p.name).toBe(false);
      expect(validateBreakdown(table.map((d) => d.face), toPositional(table, nonScoringSingle)), p.name).toBe(false);
    }
  });

  test('участие в разбивке ГМа не зависит от типа кубика: один и тот же оверрайд легален и читается предикатом на любой раскладке', () => {
    const override: Breakdown = [
      { kind: 'combo', combo: 'set', dice: ['d1', 'd2', 'd3'], score: COMBO.set[1] },
      { kind: 'single', face: 5, die: 'd4', score: SINGLE[5] },
    ];
    for (const p of TYPE_PATTERNS) {
      const table = tableOf(MIXED_CASE.faces, p.types);
      expect(validateBreakdown(table.map((d) => d.face), toPositional(table, override)), p.name).toBe(true);
      const r = scoreRoll(table.map((d) => d.face));
      const autoSet = byTableIds(table, r.breakdown).find((e) => e.kind === 'combo') as BreakdownEntry;
      expect(references(autoSet), p.name).toEqual(['d1', 'd2', 'd3']);
      expect(participates(autoSet, 'd4'), p.name).toBe(false);
      expect(participates(autoSet, 'd5'), p.name).toBe(false);
    }
  });
});

// ─── Общий контракт engine: изоляция и data-driven ───

describe('Изоляция/ADR: модуль dice/participation.ts', () => {
  test('сканеры продуктов → 0 нарушений (нет DOM/сети/времени/Math.random/сторонних импортов, хардкода игровых чисел)', () => {
    const source = readFileSync(participationPath, 'utf8');
    expect(scanIsolation(source, reportPath)).toEqual([]);
    expect(scanHardcode(source, reportPath, collectGameValues(yamlPath))).toEqual([]);
  });

});

// ─── Мутационная чувствительность (os.tmpdir, откат rmSync) ───

interface ParticipationMutantModule {
  participates: (entry: BreakdownEntry, dieId: string) => boolean;
}

/** Загрузка мутанта participation.ts в os.tmpdir (type-only импорты стираются). */
async function loadParticipationMutant(
  replacements: ReadonlyArray<{ readonly from: string; readonly to: string }>,
): Promise<{ mod: ParticipationMutantModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-participation-mutant-'));
  try {
    let mutated = readFileSync(participationPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в dice/participation.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'participation-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as ParticipationMutantModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

const PREDICATE_SOURCE = 'return entry.kind === \'combo\' ? entry.dice.includes(dieId) : entry.die === dieId;';

describe('Мутационная чувствительность (AC-1/AC-3 ловятся предикатом)', () => {
  test('мутация «одиночный экземпляр ни для кого не участник» → матрица AC-1 падает на одиночных костях', async () => {
    const { mod, cleanup } = await loadParticipationMutant([{ from: PREDICATE_SOURCE, to: 'return entry.kind === \'combo\' ? entry.dice.includes(dieId) : false;' }]);
    try {
      const case_ = FACE_CASES[2] as FaceCase;
      const table = tableOf(case_.faces, pattern(['normal']));
      const r = scoreRoll(table.map((d) => d.face));
      const b = byTableIds(table, r.breakdown);
      const five = b.find((e) => e.kind === 'single') as BreakdownEntry;
      expect(b.some((e) => e.kind === 'single')).toBe(true);
      // Инвариант AC-1: каждая зачётная кость — участник ровно одного экземпляра.
      const real = table.map((d) => b.filter((e) => participates(e, d.id)).length);
      const mutant = table.map((d) => b.filter((e) => mod.participates(e, d.id)).length);
      expect(real).toEqual([1, 1, 1, 1, 0]);
      expect(mod.participates(five, 'd4')).toBe(false);
      expect(mutant).not.toEqual(real);
      expect(mutant).toEqual([1, 1, 1, 0, 0]);
      expect(mutant.filter((h) => h === 1).length).toBe(case_.instances.flatMap((i) => i.members).length - 1);
    } finally {
      cleanup();
    }
  });

  test('мутация «все кости стола участвуют в любой комбинации» → AC-3 (кость остатка не участник) падает', async () => {
    const { mod, cleanup } = await loadParticipationMutant([{ from: PREDICATE_SOURCE, to: 'return entry.kind === \'combo\' ? entry.dice.length >= 0 : entry.die === dieId;' }]);
    try {
      const glassLeftover = [
        die('d1', 1),
        die('d2', 1),
        die('d3', 1),
        die('d4', NON_SCORING_FACES[0], { type: 'glass' }),
        die('d5', 5),
      ];
      const r = scoreRoll(glassLeftover.map((d) => d.face));
      const setEntry = byTableIds(glassLeftover, r.breakdown).find((e) => e.kind === 'combo') as BreakdownEntry;
      // Инвариант AC-3: стеклянный в незачётном остатке не участвует ни в одном экземпляре.
      expect(toTableId(glassLeftover, r.leftover[0]?.die as string)).toBe('d4');
      expect(r.breakdown.every((e) => !participates(byTableIds(glassLeftover, [e])[0] as BreakdownEntry, 'd4'))).toBe(true);
      expect(participates(setEntry, 'd4')).toBe(false);
      expect(r.breakdown.every((e) => !mod.participates(byTableIds(glassLeftover, [e])[0] as BreakdownEntry, 'd4'))).toBe(false);
      expect(mod.participates(setEntry, 'd4')).toBe(true);
    } finally {
      cleanup();
    }
  });
});
