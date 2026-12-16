import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  DieId,
  DieInstance,
  Face,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { registry } from '../../../src/engine/src/data/registry';

// Story-008 (foundation-engine-core): атомарный gate ввода ENTER_FACES и
// инварианты RNG-потоков в reducer. Источник — ADR-0002/0006 (ревизия 2026-11-20),
// control-manifest Foundation, канон design/RULES.md (§1 атомарный ввод, §3.1
// состав броска, §12 Каменный/затопление), GDD dice-scoring (AC физический ввод
// покрывает ровно набор обязательства). QA-кейсы story (QL-STORY-READY 2026-11-23).
// Все проверки детерминированы (фикстуры seed=16 — адаптация story-001
// turn-machine для цепочек §3.3; потоковые проверки используют явный seed=42;
// без Math.random/таймеров/DOM);
// мутации выполняются во временных копиях в os.tmpdir и откатываются (rmSync).
//
// SCOPE: gate покрытия (единый источник — rollPolicy.requiredDice), потребление
// потоков (ROLL → playerRolls, ENTER_FACES не двигает), фазовый переход accepted
// и gate EVALUATE_ROLL. Тело оценки §3.2/обязательства §3.3/исходы REROLL —
// DEFERRED Core; полная классификация обязательств — DEFERRED Core turn-machine.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (без INIT_RUN handler — он в replay). */
function makeState(phase: Phase, seed = 16): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (значения по умолчанию — обычный д6 без эффектов). */
function die(id: string, face: number, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id,
    face,
    type: 'normal',
    owner: 'char-a',
    enchant: null,
    enchantOwner: null,
    iceCounter: 0,
    flooded: false,
    temporary: false,
    ...overrides,
  };
}

/** Персонаж партии (базовое состояние §6/§7; инвентарь пуст). */
function character(id: string, cls: 'knight' | 'mage'): CharacterState {
  return { id, class: cls, level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory: [] };
}

/** Состояние боя в заданной локации (§8.4); заряды «раз за бой» не израсходованы. */
function battle(): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location: 'glade',
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Фикстура RunState в фазе броска с партией/активным/боем; стол задаётся явно.
 * Контекст (active/battle) заполнен, чтобы rollPolicy читал весь RunState.
 */
function fixture(table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState('roll');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b'],
    party: [character('char-a', 'knight'), character('char-b', 'mage')],
    battle: battle(),
    table,
    ...overrides,
  };
}

/** Полный набор покрытия из rollPolicy(state) с заданными гранями (единый источник). */
function fullFaces(state: RunState, face: Face = 1): Record<DieId, Face> {
  return Object.fromEntries(rollPolicy(state).requiredDice.map((id) => [id, face]));
}

/** Грань д6 из draw (data-driven домен из реестра, как в reducer story-008). */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];

/**
 * Независимый оракул виртуального броска: прокручивает playerRolls тем же
 * nextInt(bound) на каждую кость requiredDice (грань=value+base) — вторая
 * реализация для сверки потребления потока, не копия reducer.
 */
function oracleRoll(state: RunState): { faces: Record<DieId, Face>; playerState: number } {
  let stream = state.rng.playerRolls;
  const faces: Record<DieId, Face> = {};
  for (const id of rollPolicy(state).requiredDice) {
    const draw = nextInt(stream, D6_BOUND);
    stream = draw.stream;
    faces[id] = draw.value + D6_BASE;
  }
  return { faces, playerState: stream.state };
}

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before); // referentially equal
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.rng.world.state).toBe(before.rng.world.state);
  expect(t.state.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
  expect(t.state.journal.length).toBe(before.journal.length);
  expect(t.state.journal.hash).toBe(before.journal.hash);
  expect(t.state.table).toBe(before.table);
  expect(t.state.bank).toBe(before.bank);
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };

/**
 * Загружает мутант reducer.ts: зависимости (action/journal/state/rng/rng-draws/
 * policy/run/registry) стираются в .mjs рядом, спецификаторы импортов мутанта и
 * транзитивных копий переписываются на них (конвенция reducer_contract.test.ts).
 * Мутация обязана найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-rnggate-mutant-'));
  try {
    const deps = [
      ['action', 'core/action.ts'],
      ['journal', 'core/journal.ts'],
      ['state', 'core/state.ts'],
      ['rng', 'core/rng.ts'],
      ['rng-draws', 'core/rng-draws.ts'],
      ['policy', 'core/policy.ts'],
      ['run', 'core/run.ts'],
      ['run-generate', 'run/generate.ts'],
      ['generate-enemy', 'run/generate-enemy.ts'],
      ['registry', 'data/registry.ts'],
      ['score-roll', 'scoring/score-roll.ts'],
  ['rewards-generate', 'rewards/generate.ts'],
      ['validate-breakdown', 'scoring/validate-breakdown.ts'],
      ['enchantment', 'classes/enchantment.ts'],
      ['electrify-blood', 'classes/electrify-blood.ts'],
      ['knight', 'classes/knight.ts'],
      ['burn', 'classes/burn.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
      ['damage-context', 'damage/damage-context.ts'],
      ['damage-journal', 'damage/damage-journal.ts'],
      ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
      ['enchant-transition', 'classes/enchant-transition.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8');
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from './journal'", "from './journal.mjs'")
      .replaceAll("from './action'", "from './action.mjs'")
      .replaceAll("from './state'", "from './state.mjs'")
      .replaceAll("from './rng'", "from './rng.mjs'")
      .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from './policy'", "from './policy.mjs'")
      .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
      .replaceAll("from '../core/run'", "from './run.mjs'")
      .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
      .replaceAll("from '../core/rng'", "from './rng.mjs'")
      .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from './run'", "from './run.mjs'")
      .replaceAll("from '../classes/enchantment'", "from './enchantment.mjs'")
      .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
      .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
      .replaceAll("from '../classes/knight'", "from './knight.mjs'")
      .replaceAll("from '../classes/burn'", "from './burn.mjs'")
      .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
      .replaceAll("from '../damage/damage-context'", "from './damage-context.mjs'")
      .replaceAll("from '../damage/damage-journal'", "from './damage-journal.mjs'")
      .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
      .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
      .replaceAll("from '../scoring/validate-breakdown'", "from './validate-breakdown.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
      const depFile = join(dir, `${name}.mjs`);
      const depSrc = readFileSync(depFile, 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './action'", "from './action.mjs'")
        .replaceAll("from './state'", "from './state.mjs'")
        .replaceAll("from '../core/state'", "from './state.mjs'")
        .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
        .replaceAll("from '../core/run'", "from './run.mjs'")
        .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
        .replaceAll("from '../core/rng'", "from './rng.mjs'")
        .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(depFile, depSrc, 'utf8');
    }
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (конвенция
    // reducer_contract/init_run). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: gate покрытия ENTER_FACES — единый источник rollPolicy.requiredDice ───

describe('story-008 AC-1: ENTER_FACES атомарно покрывает набор rollPolicy; неполный/избыточный → reject', () => {
  test('пустой стол → вся рука dice_count=5: полный набор принят, стол обновлён атомарно', () => {
    const state = fixture([]);
    expect(rollPolicy(state).requiredDice.length).toBe(registry.constants.dice_count);
    const faces = fullFaces(state, 3);
    const t = reduce(state, { type: 'ENTER_FACES', faces });
    assertAccept(t, state);
    expect(t.state.phase).toBe('accepted');
    // Стол материализован атомарно: ровно кости набора с введёнными гранями.
    expect(t.state.table.length).toBe(registry.constants.dice_count);
    for (const d of t.state.table) {
      expect(faces[d.id]).toBe(d.face);
      expect(d.type).toBe('normal');
      expect(d.owner).toBe(state.active);
    }
    // Банк не тронут (частичный банк/преждевременное сгорание не создаются).
    expect(t.state.bank).toBe(state.bank);
    // Вход не мутирован.
    expect(state.table.length).toBe(0);
  });

  test('3–4 незачётных → только незачётные: полный набор принят, зачётные не тронуты', () => {
    // Стол 1,2,3,4,5: зачётные 1/5, незачётные 2/3/4 → покрытие d2,d3,d4.
    const state = fixture([die('d1', 1), die('d2', 2), die('d3', 3), die('d4', 4), die('d5', 5)]);
    expect(rollPolicy(state).requiredDice).toEqual(['d2', 'd3', 'd4']);
    const faces = fullFaces(state, 6);
    const t = reduce(state, { type: 'ENTER_FACES', faces });
    assertAccept(t, state);
    // Зачётные кости сохранены по ссылке (не в покрытии), незачётные обновлены.
    const byId = new Map(t.state.table.map((d) => [d.id, d]));
    expect(byId.get('d1')).toBe(state.table[0]);
    expect(byId.get('d5')).toBe(state.table[4]);
    expect(byId.get('d2')?.face).toBe(6);
    expect(byId.get('d3')?.face).toBe(6);
    expect(byId.get('d4')?.face).toBe(6);
    expect(t.state.table.length).toBe(5);
  });

  test('Каменный исключён из покрытия (канон 1,1,1,2,2 с Каменным на 2): ввод с Каменным → reject', () => {
    // Канон §3.3: 1,1,1,2,2, одна двойка — Каменный. Каркасный rollPolicy исключает
    // Каменный и зачётные → покрытие только незачётная не-Каменная двойка.
    const state = fixture([
      die('d1', 1), die('d2', 1), die('d3', 1),
      die('stone', 2, { type: 'stone' }), die('d5', 2),
    ]);
    const required = rollPolicy(state).requiredDice;
    expect(required).toEqual(['d5']);
    expect(required).not.toContain('stone');
    // Ввод, включающий Каменный (избыточный относительно набора) → reject.
    const withStone = reduce(state, { type: 'ENTER_FACES', faces: { d5: 4, stone: 2 } });
    assertReject(withStone, state);
    // Полный набор без Каменного → принят; Каменный остаётся той же гранью.
    const ok = reduce(state, { type: 'ENTER_FACES', faces: { d5: 4 } });
    assertAccept(ok, state);
    const stoneAfter = ok.state.table.find((d) => d.id === 'stone');
    expect(stoneAfter).toBe(state.table[3]); // тот же экземпляр, грань 2 сохранена
    expect(stoneAfter?.face).toBe(2);
  });

  test('затопленный исключён из покрытия; ввод с затопленным → reject', () => {
    const state = fixture([die('d1', 2), die('flood', 3, { flooded: true }), die('d3', 4)]);
    expect(rollPolicy(state).requiredDice).toEqual(['d1', 'd3']);
    const withFlooded = reduce(state, { type: 'ENTER_FACES', faces: { d1: 6, d3: 6, flood: 3 } });
    assertReject(withFlooded, state);
    const ok = reduce(state, { type: 'ENTER_FACES', faces: { d1: 6, d3: 6 } });
    assertAccept(ok, state);
    expect(ok.state.table.find((d) => d.id === 'flood')).toBe(state.table[1]);
  });

  test('неполный ввод (минус 1 кость) → reject без изменения стола/банка/журнала/rng', () => {
    const state = fixture([]);
    const required = rollPolicy(state).requiredDice;
    const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
    const t = reduce(state, { type: 'ENTER_FACES', faces: partial });
    assertReject(t, state);
    expect(t.rejected).toContain('не покрывает');
  });

  test('избыточный ввод (+1 кость) → reject без изменений', () => {
    const state = fixture([]);
    const excess = { ...fullFaces(state, 1), 'extra-die': 6 };
    const t = reduce(state, { type: 'ENTER_FACES', faces: excess });
    assertReject(t, state);
  });

  test('пустой набор при непустом обязательстве → reject', () => {
    const state = fixture([]);
    expect(rollPolicy(state).requiredDice.length).toBeGreaterThan(0);
    const t = reduce(state, { type: 'ENTER_FACES', faces: {} });
    assertReject(t, state);
  });

  test('усечённая рука (<5) на непустом столе → фактический набор покрытия', () => {
    // 3 кости на столе, все незачётные → покрытие по фактическому числу (E1).
    const state = fixture([die('d1', 2), die('d2', 3), die('d3', 4)]);
    expect(rollPolicy(state).requiredDice).toEqual(['d1', 'd2', 'd3']);
    const t = reduce(state, { type: 'ENTER_FACES', faces: fullFaces(state, 5) });
    assertAccept(t, state);
    expect(t.state.table.length).toBe(3);
    // Неполный относительно фактического набора → reject.
    const partial = reduce(state, { type: 'ENTER_FACES', faces: { d1: 5, d2: 5 } });
    assertReject(partial, state);
  });

  test('все кости зачётные (0 незачётных) → каркасный набор пуст; пустой ввод принят, непустой → reject', () => {
    // Каркас rollPolicy: непустой стол без незачётных → пусто (полная классификация
    // «0 незачётных → вся рука» — DEFERRED Core turn-machine). Gate сверяет ровно
    // с выходом rollPolicy: пустой ввод принят, любой непустой избыточен.
    const state = fixture([die('d1', 1), die('d2', 5)]);
    expect(rollPolicy(state).requiredDice).toEqual([]);
    const empty = reduce(state, { type: 'ENTER_FACES', faces: {} });
    assertAccept(empty, state);
    const nonEmpty = reduce(state, { type: 'ENTER_FACES', faces: { d1: 1 } });
    assertReject(nonEmpty, state);
  });

  test('мутация «принять частичный ввод» → gate-тест падает (чувствительность)', async () => {
    // Мутант: gate покрытия отключён (условие всегда ложно) → неполный ввод проходит.
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'if (!coversExactly) {', to: 'if (false) {' },
    ]);
    try {
      const state = fixture([]);
      const required = rollPolicy(state).requiredDice;
      const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
      const t = mod.reduce(state, { type: 'ENTER_FACES', faces: partial });
      // Мутант принимает частичный ввод — инвариант AC-1 нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state).not.toBe(state);
    } finally {
      cleanup();
    }
    // Реальный reducer отклоняет частичный ввод.
    const state = fixture([]);
    const required = rollPolicy(state).requiredDice;
    const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
    expect(reduce(state, { type: 'ENTER_FACES', faces: partial }).rejected).not.toBeNull();
  });
});

// ─── AC-2: ROLL потребляет только playerRolls; ENTER_FACES не двигает потоки; world независим ───

describe('story-008 AC-2: ROLL → playerRolls; ENTER_FACES не потребляет потоки; world независим', () => {
  test('фикстура seed=42: world.state=0x78A1ECE2, playerRolls.state=0xB1A00E41', () => {
    const state = makeState('roll', 42);
    expect(state.rng.world.state).toBe(0x78a1ece2);
    expect(state.rng.playerRolls.state).toBe(0xb1a00e41);
  });

  test('ROLL → playerRolls.state продвинут, world.state побитово равен исходному', () => {
    const state = fixture([]);
    const worldBefore = state.rng.world.state;
    const playerBefore = state.rng.playerRolls.state;
    const t = reduce(state, { type: 'ROLL' });
    assertAccept(t, state);
    expect(t.state.rng.playerRolls.state).not.toBe(playerBefore);
    expect(t.state.rng.world.state).toBe(worldBefore);
    expect(t.state.rng.world.state).toBe(0xb2b2a921); // createRngStreams(16).world — адаптация story-001 (был 0x78a1ece2 при seed=42)
    // world — тот же объект (не пересоздан); seed потоков неизменен.
    expect(t.state.rng.world).toBe(state.rng.world);
    expect(t.state.rng.playerRolls.seed).toBe(state.rng.playerRolls.seed);
    expect(t.state.rng.world.seed).toBe(state.rng.world.seed);
  });

  test('ROLL грани совпадают с независимым оракулом nextInt(playerRolls, bound=6)', () => {
    const state = fixture([]);
    const oracle = oracleRoll(state);
    const t = reduce(state, { type: 'ROLL' });
    expect(t.state.rng.playerRolls.state).toBe(oracle.playerState);
    for (const d of t.state.table) {
      expect(d.face).toBe(oracle.faces[d.id]);
      expect(d.face).toBeGreaterThanOrEqual(D6_BASE);
      expect(d.face).toBeLessThanOrEqual(D6_BASE + D6_BOUND - 1);
    }
  });

  test('ENTER_FACES (полный набор) → оба потока не продвинуты (world и playerRolls идентичны исходным)', () => {
    const state = fixture([]);
    const t = reduce(state, { type: 'ENTER_FACES', faces: fullFaces(state, 2) });
    assertAccept(t, state);
    expect(t.state.rng.world.state).toBe(state.rng.world.state);
    expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
    expect(t.state.rng).toBe(state.rng); // потоки те же по ссылке
    expect(t.state.rng.world).toBe(state.rng.world);
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
  });

  test('серия ROLL → world неизменен; ENTER_FACES после ROLL не двигает потоки', () => {
    // Цепочка ROLL → EVALUATE_ROLL → RECORD → ROLL (каркасные переходы фаз).
    let state = fixture([]);
    const worldSeedState = state.rng.world.state;
    state = reduce(state, { type: 'ROLL' }).state;
    state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
    state = reduce(state, { type: 'RECORD' }).state; // choice → roll
    const playerAfterFirst = state.rng.playerRolls.state;
    state = reduce(state, { type: 'ROLL' }).state;
    expect(state.rng.world.state).toBe(worldSeedState); // world не зависит от бросков
    expect(state.rng.playerRolls.state).not.toBe(playerAfterFirst);
    // ENTER_FACES после ROLL (в фазе roll после RECORD) не двигает потоки.
    state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
    state = reduce(state, { type: 'RECORD' }).state;
    const beforeEnter = state.rng;
    const entered = reduce(state, { type: 'ENTER_FACES', faces: fullFaces(state, 4) });
    expect(entered.state.rng).toBe(beforeEnter);
  });

  test('мутация «ROLL трогает world» → тест независимости падает (чувствительность)', async () => {
    // Мутант: ROLL продвигает мировой поток (подмена/доп. потребление world).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'rng: { world: state.rng.world, playerRolls: stream },',
        to: 'rng: { world: { ...state.rng.world, state: (state.rng.world.state + 1) >>> 0 }, playerRolls: stream },',
      },
    ]);
    try {
      const state = fixture([]);
      const t = mod.reduce(state, { type: 'ROLL' });
      // Мутант тронул world — инвариант AC-2 нарушен.
      expect(t.state.rng.world.state).not.toBe(state.rng.world.state);
    } finally {
      cleanup();
    }
    // Реальный reducer world не трогает.
    const state = fixture([]);
    expect(reduce(state, { type: 'ROLL' }).state.rng.world.state).toBe(state.rng.world.state);
  });

  test('мутация «ENTER_FACES двигает playerRolls» → тест неподвижности падает (чувствительность)', async () => {
    // Мутант: ENTER_FACES продвигает playerRolls (грани явные, поток не должен двигаться).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'state: { ...state, table, phase: \'accepted\', journal },',
        to: 'state: { ...state, table, phase: \'accepted\', journal, rng: { ...state.rng, playerRolls: { ...state.rng.playerRolls, state: (state.rng.playerRolls.state + 1) >>> 0 } } },',
      },
    ]);
    try {
      const state = fixture([]);
      const t = mod.reduce(state, { type: 'ENTER_FACES', faces: fullFaces(state, 2) });
      expect(t.rejected).toBeNull();
      // Мутант продвинул playerRolls — инвариант AC-2 нарушен.
      expect(t.state.rng.playerRolls.state).not.toBe(state.rng.playerRolls.state);
    } finally {
      cleanup();
    }
    // Реальный reducer ENTER_FACES потоки не двигает.
    const state = fixture([]);
    const t = reduce(state, { type: 'ENTER_FACES', faces: fullFaces(state, 2) });
    expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
  });
});

// ─── AC-3: отклонённое действие не продвигает RNG и не добавляет запись журнала ───

describe('story-008 AC-3: reject не продвигает RNG и не добавляет запись журнала', () => {
  test('неполный ENTER_FACES → rng.world/playerRolls и journal.length/hash идентичны исходным', () => {
    const state = fixture([]);
    const required = rollPolicy(state).requiredDice;
    const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
    const t = reduce(state, { type: 'ENTER_FACES', faces: partial });
    assertReject(t, state);
    expect(t.state.journal.length).toBe(state.journal.length);
    expect(t.state.journal.hash).toBe(state.journal.hash);
  });

  test('нелегальное действие вне фазы (EVALUATE_ROLL в roll) → RNG/журнал не тронуты', () => {
    const state = makeState('roll');
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    assertReject(t, state);
  });

  test('несколько reject-ов подряд → RNG/journal не растут; state referentially equal', () => {
    const state = fixture([]);
    const required = rollPolicy(state).requiredDice;
    const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
    const illegal: Action[] = [
      { type: 'ENTER_FACES', faces: partial },
      { type: 'ENTER_FACES', faces: { ...fullFaces(state, 1), 'extra': 6 } },
      { type: 'EVALUATE_ROLL' },
      { type: 'LOCK' }, // вне фазы choice, случайность не нужна
      { type: 'RECORD' },
    ];
    let current = state;
    for (const action of illegal) {
      const t = reduce(current, action);
      assertReject(t, current);
      current = t.state;
    }
    expect(current).toBe(state);
    expect(current.journal.length).toBe(0);
    expect(current.rng.world.state).toBe(state.rng.world.state);
    expect(current.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
  });

  test('reject действия, которому случайность не нужна (LOCK вне фазы) → RNG не двигается', () => {
    const state = makeState('roll');
    const t = reduce(state, { type: 'LOCK' });
    assertReject(t, state);
    expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
    expect(t.state.rng.world.state).toBe(state.rng.world.state);
  });

  test('мутация «логировать reject» → length-тест падает (чувствительность)', async () => {
    // Мутант: reject ENTER_FACES добавляет запись журнала (appendEvent до gate).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'const reason = validateEnterFaces(state, action.faces);\n      if (reason !== null) {\n        return { state, rejected: reason };\n      }',
        to: 'const reason = validateEnterFaces(state, action.faces);\n      if (reason !== null) {\n        return { state: { ...state, journal: appendEvent(state.journal, { type: action.type, text: ACTION_JOURNAL_TEXT[action.type] }) }, rejected: reason };\n      }',
      },
    ]);
    try {
      const state = fixture([]);
      const required = rollPolicy(state).requiredDice;
      const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
      const t = mod.reduce(state, { type: 'ENTER_FACES', faces: partial });
      expect(t.rejected).not.toBeNull();
      // Мутант залогировал reject — инвариант AC-3 нарушен (журнал вырос).
      expect(t.state.journal.length).not.toBe(state.journal.length);
    } finally {
      cleanup();
    }
    // Реальный reducer reject не логирует.
    const state = fixture([]);
    const required = rollPolicy(state).requiredDice;
    const partial = Object.fromEntries(required.slice(0, -1).map((id) => [id, 1]));
    const t = reduce(state, { type: 'ENTER_FACES', faces: partial });
    expect(t.state.journal.length).toBe(state.journal.length);
  });
});

// ─── AC-4: принятие броска → фаза accepted; оценку запускает явный EVALUATE_ROLL ───

describe('story-008 AC-4: ROLL/ENTER_FACES → accepted; EVALUATE_ROLL легален только в accepted', () => {
  test('ROLL → phase accepted (rejected=null); ENTER_FACES → phase accepted', () => {
    const rollState = fixture([]);
    const roll = reduce(rollState, { type: 'ROLL' });
    assertAccept(roll, rollState);
    expect(roll.state.phase).toBe('accepted');

    const enterState = fixture([]);
    const enter = reduce(enterState, { type: 'ENTER_FACES', faces: fullFaces(enterState, 1) });
    assertAccept(enter, enterState);
    expect(enter.state.phase).toBe('accepted');
  });

  test('EVALUATE_ROLL в accepted принят (закрывает окно → choice); повторный вне фазы → reject', () => {
    let state = reduce(fixture([]), { type: 'ROLL' }).state;
    expect(state.phase).toBe('accepted');
    const evaluated = reduce(state, { type: 'EVALUATE_ROLL' });
    assertAccept(evaluated, state);
    expect(evaluated.state.phase).toBe('choice'); // окно закрыто, каркасный переход
    // Повторный EVALUATE_ROLL вне фазы accepted → reject.
    state = evaluated.state;
    const again = reduce(state, { type: 'EVALUATE_ROLL' });
    assertReject(again, state);
    expect(again.rejected).toContain('недоступно');
  });

  test('EVALUATE_ROLL до принятия броска (в roll) → reject', () => {
    const state = makeState('roll');
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    assertReject(t, state);
  });

  test('EVALUATE_ROLL легален только в accepted (полная матрица фаз)', () => {
    for (const phase of ALL_PHASES) {
      const state = makeState(phase);
      const t = reduce(state, { type: 'EVALUATE_ROLL' });
      if (phase === 'accepted') {
        assertAccept(t, state);
        expect(t.state.phase).toBe('choice');
      } else {
        assertReject(t, state);
      }
    }
  });

  test('окно accepted: ENCHANT/GM_OVERRIDE/FISHING_ROD/CHEAT_FACE сосуществуют (каркас, поведение Core)', () => {
    // После принятия броска действия окна легальны (фаза accepted); тело — Core.
    const state = reduce(fixture([]), { type: 'ROLL' }).state;
    const windowActions: Action[] = [
      { type: 'ENCHANT', die: 'hand-0', enchant: 'burning' },
      { type: 'GM_OVERRIDE', breakdown: [] },
      { type: 'FISHING_ROD', target: 'hand-0', source: { index: 0 } },
      { type: 'CHEAT_FACE', die: 'hand-0', face: 5 },
    ];
    for (const action of windowActions) {
      const t = reduce(state, action);
      assertAccept(t, state);
      expect(t.state.phase).toBe('accepted'); // окно не закрывается до EVALUATE_ROLL
    }
    // EVALUATE_ROLL закрывает окно.
    expect(reduce(state, { type: 'EVALUATE_ROLL' }).state.phase).toBe('choice');
  });

  test('мутация «авто-оценка при ROLL» → фазовый тест падает (чувствительность)', async () => {
    // Мутант: ROLL переводит сразу в choice (авто-оценка), минуя accepted.
    const { mod, cleanup } = await loadReducerMutant([
      { from: "phase: 'accepted',\n  };", to: "phase: 'choice',\n  };" },
    ]);
    try {
      const state = fixture([]);
      const t = mod.reduce(state, { type: 'ROLL' });
      expect(t.rejected).toBeNull();
      // Мутант пропустил фазу accepted — инвариант AC-4 нарушен.
      expect(t.state.phase).not.toBe('accepted');
    } finally {
      cleanup();
    }
    // Реальный reducer ROLL → accepted (оценку запускает явный EVALUATE_ROLL).
    const state = fixture([]);
    expect(reduce(state, { type: 'ROLL' }).state.phase).toBe('accepted');
  });
});

// ─── Детерминизм и чистота переходов story-008 ───

describe('story-008: детерминизм и чистота gate/потребления RNG', () => {
  test('два прогона одной последовательности (ROLL/ENTER_FACES/EVALUATE_ROLL) идентичны', () => {
    const run = (): RunState => {
      let state = fixture([]);
      state = reduce(state, { type: 'ROLL' }).state;
      state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
      state = reduce(state, { type: 'RECORD' }).state;
      state = reduce(state, { type: 'ENTER_FACES', faces: fullFaces(state, 5) }).state;
      state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
      return state;
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.rng).toEqual(b.rng);
  });

  test('повторный reduce(state, action) идентичен; вход не мутируется (ROLL и ENTER_FACES)', () => {
    for (const action of [
      { type: 'ROLL' } as Action,
      { type: 'ENTER_FACES', faces: fullFaces(fixture([]), 2) } as Action,
    ]) {
      const state = fixture([]);
      const snapshot = JSON.stringify(state);
      const t1 = reduce(state, action);
      const t2 = reduce(state, action);
      expect(t1).toEqual(t2);
      expect(JSON.stringify(state)).toBe(snapshot);
    }
  });

  test('разные сиды → ROLL даёт разные грани/playerRolls; world(seed) различается', () => {
    const a = reduce(makeState('roll', 42), { type: 'ROLL' }).state;
    const b = reduce(makeState('roll', 43), { type: 'ROLL' }).state;
    expect(a.rng.playerRolls.state).not.toBe(b.rng.playerRolls.state);
    expect(a.rng.world.state).not.toBe(b.rng.world.state);
  });
});