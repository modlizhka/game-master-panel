import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { equalModuloMode } from '../../../src/engine/src/core/mode-equality';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { generateRun } from '../../../src/engine/src/run/generate';
import { pendingGeneratedMap } from '../../../src/engine/src/core/run';
import { fillRunContent } from '../../../src/engine/src/rewards/generate';
import { serializeRun } from '../../../src/engine/src/core/replay';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, CharacterState, DieId, DieInstance, Face, Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { appendEvent, emptyJournal, journalsEqual } from '../../../src/engine/src/core/journal';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { registry } from '../../../src/engine/src/data/registry';
import { scanSource } from '../../unit/engine/support/engine-isolation-scanner';
import { collectGameValues, scanSource as scanHardcode } from '../../unit/engine/support/registry-hardcode-guard';

// Story-009 (foundation-engine-core): компаратор equalModuloMode и равенство
// итогов физического/виртуального режимов. Источник — ADR-0006 (ревизия
// 2026-11-20, компаратор TR-ux-020), control-manifest Foundation, GDD
// ux/master-panel («Детерминированный replay») и dice-scoring (TR-dice-scoring-009).
// QA-кейсы story (QL-STORY-READY 2026-11-23). Все проверки детерминированы
// (фикстуры seed=16 — адаптация story-001 turn-machine, см. SEED; без
// Math.random/таймеров/DOM); мутации выполняются во
// временных копиях в os.tmpdir и откатываются (rmSync, try/finally).
//
// SCOPE: компаратор (исключает rng.playerRolls полностью, включая seed, и
// mode-записи журнала; сравнивает всё остальное) и равенство стола/граней/полей
// каркаса. Равенство банка/оценочных полей после оценки — DEFERRED Core
// dice-scoring + golden-run foundation-replay. AC-4: контролируемый world-draw
// в fixture-действии (инъекция); реальные world-события (generateRun/атака/
// раскол) — DEFERRED foundation-replay/Core; generateRun используется как
// эталонный мировой потребитель для сверки.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const modeEqualityPath = join(engineSrc, 'core', 'mode-equality.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

/** Сид фикстур story (адаптация story-001 turn-machine 2026-11-24: QA-цепочки
 * ROLL→EVALUATE_ROLL→RECORD/LOCK должны попадать в каноническую точку выбора
 * §3.3 — 1–2 незачётных без Дубля; seed=42 давал Дубль → gate отклоняет запись). */
const SEED = 16;

// ─── Детерминированные фикстуры (конвенция reducer_rng_gate.test.ts) ───

/** Начальное состояние с заданным сидом и фазой. */
function makeState(phase: Phase, seed: number = SEED): RunState {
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

/** Персонаж партии (базовое состояние §6/§7; HP — реестр, не литерал). */
function character(id: string, cls: 'knight' | 'mage'): CharacterState {
  const hp = registry.constants.max_character_hp;
  return { id, class: cls, level: 0, hp, calculatedHp: hp, debuffs: [], inventory: [] };
}

/** Состояние боя (§8.4); заряды «раз за бой» не израсходованы. */
function battle(): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: registry.constants.dice_count, maxHp: registry.constants.dice_count, diceCount: registry.constants.dice_count },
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


/** Грань д6 из draw (data-driven домен из реестра, как в reducer story-008). */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];

/** Грань д6, отличная от заданной (детерминированный выбор из домена реестра). */
function otherFace(face: Face): Face {
  const other = D6_FACES.find((f) => f !== face);
  if (other === undefined) throw new Error('Домен граней д6 пуст');
  return other;
}

/**
 * Независимый оракул виртуального броска: прокручивает playerRolls тем же
 * nextInt(bound) на каждую кость requiredDice (грань=value+base) — фактические
 * грани F для физического ENTER_FACES (QA AC-2), не копия reducer.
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

/** Журнал из событий через appendEvent (хеш-цепочка штампуется, story-004). */
function journalOf(...events: readonly GameEvent[]): Journal {
  let j = emptyJournal();
  for (const e of events) j = appendEvent(j, e);
  return j;
}

/** Рекурсивная заморозка (deep-frozen входы — проверка отсутствия мутаций). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
  }
  return obj;
}

/** Успех: rejected=null (каркасный контракт reduce). */
function accepted(state: RunState, action: Action): RunState {
  const t = reduce(state, action);
  expect(t.rejected).toBeNull();
  return t.state;
}

/** Прогон последовательности принятых действий (все обязаны быть приняты). */
function runActions(state: RunState, actions: readonly Action[]): RunState {
  let s = state;
  for (const action of actions) s = accepted(s, action);
  return s;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

/**
 * Стирает продуктовый модуль engine в .mjs с переписыванием относительных
 * спецификаторов на соседние .mjs-копии (конвенция reducer_rng_gate/init_run).
 */
function stripModule(src: string): string {
  return stripTypeScriptTypes(
    src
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
      .replaceAll("from './mode-equality'", "from './mode-equality.mjs'")
      .replaceAll("from '../classes/enchantment'", "from './enchantment.mjs'")
      .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
      .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
      .replaceAll("from '../classes/knight'", "from './knight.mjs'")
      .replaceAll("from '../classes/burn'", "from './burn.mjs'")
      .replaceAll("from '../damage/damage-context'", "from './damage-context.mjs'")
      .replaceAll("from '../damage/damage-journal'", "from './damage-journal.mjs'")
      .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
      .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
      .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
      .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
      .replaceAll("from '../scoring/validate-breakdown'", "from './validate-breakdown.mjs'")
      .replaceAll("from '../core/state'", "from './state.mjs'")
      .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
      .replaceAll("from '../core/run'", "from './run.mjs'")
      .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
      .replaceAll("from '../core/rng'", "from './rng.mjs'")
      .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'"),
    { mode: 'strip' },
  );
}

/** Зависимости мутантов: имя .mjs → продуктовый файл engine. */
const MUTANT_DEPS: ReadonlyArray<readonly [string, string]> = [
  ['action', 'core/action.ts'],
  ['journal', 'core/journal.ts'],
  ['state', 'core/state.ts'],
  ['rng', 'core/rng.ts'],
  ['rng-draws', 'core/rng-draws.ts'],
  ['policy', 'core/policy.ts'],
  ['run', 'core/run.ts'],
  ['run-generate', 'run/generate.ts'],
  ['generate-enemy', 'run/generate-enemy.ts'],
  ['mode-equality', 'core/mode-equality.ts'],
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
];

/**
 * Загружает мутант reducer.ts: зависимости стираются в .mjs рядом, спецификаторы
 * мутанта и транзитивных копий переписываются на них. Мутация обязана найтись
 * в исходнике (иначе тест ошибки, не ложная чувствительность). Откат — rmSync.
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ reduce: typeof reduce; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-modeeq-reducer-mutant-'));
  try {
    for (const [name, rel] of MUTANT_DEPS) {
      writeFileSync(join(dir, `${name}.mjs`), stripModule(readFileSync(join(engineSrc, rel), 'utf8')), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripModule(mutated), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта
    // (конвенция reducer_rng_gate/init_run). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as { reduce: typeof reduce };
    return { reduce: mod.reduce, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Загружает мутант mode-equality.ts (зависимости journal/state/rng/registry —
 * .mjs рядом). Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadComparatorMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ equalModuloMode: typeof equalModuloMode; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-modeeq-comparator-mutant-'));
  try {
    for (const [name, rel] of MUTANT_DEPS) {
      writeFileSync(join(dir, `${name}.mjs`), stripModule(readFileSync(join(engineSrc, rel), 'utf8')), 'utf8');
    }
    let mutated = readFileSync(modeEqualityPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в mode-equality.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'mode-equality-mutant.mjs');
    writeFileSync(file, stripModule(mutated), 'utf8');
    // Спецификатор выбирается в runtime — намеренная загрузка модуля-мутанта
    // (конвенция reducer_rng_gate/init_run). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as { equalModuloMode: typeof equalModuloMode };
    return { equalModuloMode: mod.equalModuloMode, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: исключённые поля легитимно различаются; всё остальное сравнивается ───

describe('story-009 AC-1: equalModuloMode исключает playerRolls/mode-записи; сравнивает всё остальное', () => {
  test('(a) различаются только rng.playerRolls (продвинутый state) → true', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      rng: { world: a.rng.world, playerRolls: nextInt(a.rng.playerRolls, D6_BOUND).stream },
    };
    expect(b.rng.playerRolls.state).not.toBe(a.rng.playerRolls.state);
    expect(equalModuloMode(a, b)).toBe(true);
    expect(equalModuloMode(b, a)).toBe(true);
  });

  test('(a-edge) различие только в seed потока playerRolls → true (исключён полностью)', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      rng: { world: a.rng.world, playerRolls: { ...a.rng.playerRolls, seed: (a.rng.playerRolls.seed + 1) >>> 0 } },
    };
    expect(b.rng.playerRolls.seed).not.toBe(a.rng.playerRolls.seed);
    expect(equalModuloMode(a, b)).toBe(true);
  });

  test('(b) различаются только mode-записи журнала (ROLL vs ENTER_FACES источник) → true', () => {
    const a = fixture([]);
    const journalA = journalOf(
      { type: 'INIT_RUN', text: 'Забег инициализирован', params: { seed: SEED } },
      { type: 'ROLL', text: 'Бросок костей (виртуальный)' },
      { type: 'EVALUATE_ROLL', text: 'Оценка броска' },
    );
    const journalB = journalOf(
      { type: 'INIT_RUN', text: 'Забег инициализирован', params: { seed: SEED } },
      { type: 'ENTER_FACES', text: 'Бросок костей (физический ввод)' },
      { type: 'EVALUATE_ROLL', text: 'Оценка броска' },
    );
    expect(journalsEqual(journalA, journalB)).toBe(false); // хеш-цепочки различаются
    const b: RunState = { ...a, journal: journalB };
    expect(equalModuloMode({ ...a, journal: journalA }, b)).toBe(true);
  });

  test('(b) mode-записи с явными гранями (params) исключаются; количество mode-записей может различаться → true', () => {
    const a = fixture([]);
    const journalA = journalOf(
      { type: 'ROLL', text: 'Бросок костей (виртуальный)' },
      { type: 'RECORD', text: 'Запись результата' },
    );
    const journalB = journalOf(
      { type: 'ENTER_FACES', text: 'Бросок костей (физический ввод)', params: { 'hand-0': D6_BASE } },
      { type: 'ENTER_FACES', text: 'Бросок костей (физический ввод)', params: { 'hand-0': otherFace(D6_BASE) } },
      { type: 'RECORD', text: 'Запись результата' },
    );
    expect(equalModuloMode({ ...a, journal: journalA }, { ...a, journal: journalB })).toBe(true);
  });

  test('(c) различается rng.world.state → false', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      rng: { world: { ...a.rng.world, state: (a.rng.world.state + 1) >>> 0 }, playerRolls: a.rng.playerRolls },
    };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(c-edge) различается rng.world.seed → false (world сравнивается целиком)', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      rng: { world: { ...a.rng.world, seed: (a.rng.world.seed + 1) >>> 0 }, playerRolls: a.rng.playerRolls },
    };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(d) различается HP персонажа → false', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      party: [{ ...a.party[0], hp: a.party[0].hp - 1 }, a.party[1]],
    };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различается стол (грань экземпляра) → false', () => {
    const a = fixture([die('die-0', D6_BASE)]);
    const b: RunState = { ...a, table: [die('die-0', otherFace(D6_BASE))] };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различается банк (current) → false', () => {
    const a = fixture([]);
    const b: RunState = { ...a, bank: { ...a.bank, current: a.bank.current + 1 } };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различается инвентарь персонажа → false', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      party: [{ ...a.party[0], inventory: ['glass_die'] }, a.party[1]],
    };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различается маршрут (revealed узла map) → false', () => {
    // Карта финальной схемы (run-002): стадия A → переходник pendingGeneratedMap.
    const a = fixture([], { map: pendingGeneratedMap(generateRun(SEED, registry).skeleton) });
    const floors = a.map.floors.map((floor, i) =>
      i === 0 ? floor.map((n, k) => (k === 0 ? { ...n, revealed: true } : n)) : floor,
    );
    const b: RunState = { ...a, map: { floors } };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различаются заряды боя (locksUsed) → false', () => {
    const a = fixture([]);
    const b: RunState = {
      ...a,
      battle: { ...battle(), charges: { ...battle().charges, locksUsed: 1 } },
    };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различаются upgrades (шкала прокачки) → false', () => {
    const a = fixture([]);
    const b: RunState = { ...a, upgrades: { ...a.upgrades, ones: a.upgrades.ones + 1 } };
    expect(equalModuloMode(a, b)).toBe(false);
  });

  test('(e) различается мировое событие (не-mode запись журнала) → false', () => {
    const a = fixture([]);
    const journalA = journalOf(
      { type: 'ROLL', text: 'Бросок костей (виртуальный)' },
      { type: 'NODE_ACTION', text: 'Действие узла маршрута', params: { floor: 1 } },
    );
    const journalB = journalOf(
      { type: 'ROLL', text: 'Бросок костей (виртуальный)' },
      { type: 'NODE_ACTION', text: 'Действие узла маршрута', params: { floor: 2 } },
    );
    expect(equalModuloMode({ ...a, journal: journalA }, { ...a, journal: journalB })).toBe(false);
  });

  test('(e-edge) не-mode запись удалена из одного журнала (длина различается) → false', () => {
    const a = fixture([]);
    const journalA = journalOf(
      { type: 'ROLL', text: 'Бросок костей (виртуальный)' },
      { type: 'EVALUATE_ROLL', text: 'Оценка броска' },
    );
    const journalB = journalOf({ type: 'ENTER_FACES', text: 'Бросок костей (физический ввод)' });
    expect(equalModuloMode({ ...a, journal: journalA }, { ...a, journal: journalB })).toBe(false);
  });

  test('identical state → true; рефлексивность и симметрия на фикстурах', () => {
    const a = fixture([die('die-0', D6_BASE)]);
    expect(equalModuloMode(a, a)).toBe(true);
    expect(equalModuloMode(a, { ...a })).toBe(true);
    const b: RunState = { ...a, party: [{ ...a.party[0], hp: a.party[0].hp - 1 }, a.party[1]] };
    expect(equalModuloMode(a, b)).toBe(false);
    expect(equalModuloMode(b, a)).toBe(false);
  });

  test('мутация «компаратор сравнивает playerRolls» → (a) падает (чувствительность)', async () => {
    const { equalModuloMode: mutant, cleanup } = await loadComparatorMutant([
      {
        from: "if (key === 'rng') {\n      // playerRolls исключён полностью (включая seed); world сравнивается целиком.\n      if (!jsonEqual(a.rng.world, b.rng.world)) return false;\n      continue;\n    }",
        to: "if (key === 'rng') {\n      if (!jsonEqual(a.rng, b.rng)) return false;\n      continue;\n    }",
      },
    ]);
    try {
      const a = fixture([]);
      const b: RunState = {
        ...a,
        rng: { world: a.rng.world, playerRolls: nextInt(a.rng.playerRolls, D6_BOUND).stream },
      };
      // Мутант сравнивает playerRolls — легитимное различие (a) стало false.
      expect(mutant(a, b)).toBe(false);
    } finally {
      cleanup();
    }
    // Реальный компаратор (a) пропускает.
    const a = fixture([]);
    const b: RunState = {
      ...a,
      rng: { world: a.rng.world, playerRolls: nextInt(a.rng.playerRolls, D6_BOUND).stream },
    };
    expect(equalModuloMode(a, b)).toBe(true);
  });

  test('мутация «компаратор игнорирует rng.world» → (c) падает (чувствительность)', async () => {
    const { equalModuloMode: mutant, cleanup } = await loadComparatorMutant([
      {
        from: "if (key === 'rng') {\n      // playerRolls исключён полностью (включая seed); world сравнивается целиком.\n      if (!jsonEqual(a.rng.world, b.rng.world)) return false;\n      continue;\n    }",
        to: "if (key === 'rng') {\n      continue;\n    }",
      },
    ]);
    try {
      const a = fixture([]);
      const b: RunState = {
        ...a,
        rng: { world: { ...a.rng.world, state: (a.rng.world.state + 1) >>> 0 }, playerRolls: a.rng.playerRolls },
      };
      // Мутант игнорирует world — расхождение (c) стало true.
      expect(mutant(a, b)).toBe(true);
    } finally {
      cleanup();
    }
    // Реальный компаратор (c) ловит.
    const a = fixture([]);
    const b: RunState = {
      ...a,
      rng: { world: { ...a.rng.world, state: (a.rng.world.state + 1) >>> 0 }, playerRolls: a.rng.playerRolls },
    };
    expect(equalModuloMode(a, b)).toBe(false);
  });
});

// ─── AC-2: один сид + одинаковые грани/действия → equalModuloMode=true; прямое сравнение падает ───

/** Виртуальная последовательность: ROLL → EVALUATE_ROLL → RECORD → ROLL → EVALUATE_ROLL → LOCK. */
function virtualSequence(state: RunState): { final: RunState; actions: Action[]; rolls: Array<Record<DieId, Face>> } {
  const actions: Action[] = [];
  const rolls: Array<Record<DieId, Face>> = [];
  let s = state;
  const roll = (): void => {
    rolls.push(oracleRoll(s).faces); // фактические грани F до броска
    const action: Action = { type: 'ROLL' };
    s = accepted(s, action);
    actions.push(action);
  };
  const step = (action: Action): void => {
    s = accepted(s, action);
    actions.push(action);
  };
  roll();
  step({ type: 'EVALUATE_ROLL' });
  step({ type: 'RECORD' });
  roll();
  step({ type: 'EVALUATE_ROLL' });
  // turn-machine-007: после RECORD стол сброшен ЯВНО (applyRecordReset) — второй
  // бросок идёт всей рукой (§3.1), итог оценки может НЕ попасть в точку выбора
  // (обязательство §3.3 / предшественник сгорания). Финальное действие — по
  // состоянию (одинаковый выбор в обоих режимах: стол/грань/банк совпадают):
  // в точке выбора LOCK, иначе каркасное USE_CONSUMABLE (без RNG/фазы).
  const tail: Action = rollPolicy(s).choicePoint ? { type: 'LOCK' } : { type: 'USE_CONSUMABLE', item: 'beer' };
  step(tail);
  return { final: s, actions, rolls };
}

/** Физическая последовательность: те же действия, ROLL заменён ENTER_FACES тех же граней F. */
function physicalSequence(state: RunState, rolls: ReadonlyArray<Record<DieId, Face>>): { final: RunState; actions: Action[] } {
  const actions: Action[] = [];
  let s = state;
  let rollIndex = 0;
  const enter = (): void => {
    const action: Action = { type: 'ENTER_FACES', faces: rolls[rollIndex] };
    rollIndex++;
    s = accepted(s, action);
    actions.push(action);
  };
  const step = (action: Action): void => {
    s = accepted(s, action);
    actions.push(action);
  };
  enter();
  step({ type: 'EVALUATE_ROLL' });
  step({ type: 'RECORD' });
  enter();
  step({ type: 'EVALUATE_ROLL' });
  // turn-machine-007: хвост как в virtualSequence — по состоянию (тот же выбор
  // в обоих режимах).
  const tail: Action = rollPolicy(s).choicePoint ? { type: 'LOCK' } : { type: 'USE_CONSUMABLE', item: 'beer' };
  step(tail);
  return { final: s, actions };
}

describe('story-009 AC-2: один сид + одинаковые грани/действия → equalModuloMode=true; прямое сравнение падает by design', () => {
  test('seed=16, несколько бросков: виртуал(ROLL)/физика(ENTER_FACES тех же F) → equalModuloMode=true', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    expect(virtual.rolls.length).toBe(2); // несколько бросков
    expect(equalModuloMode(virtual.final, physical.final)).toBe(true);
    // Мировой поток идентичен (world независим от режима, story-008 AC-2).
    expect(virtual.final.rng.world).toEqual(physical.final.rng.world);
    expect(virtual.final.rng.world.state).toBe(start.rng.world.state);
    // playerRolls легитимно различается: виртуал продвинул, физика — нет.
    expect(virtual.final.rng.playerRolls.state).not.toBe(physical.final.rng.playerRolls.state);
    expect(physical.final.rng.playerRolls).toEqual(start.rng.playerRolls);
  });

  test('прямое deep-equal RunState и журнала без исключений падает by design (необходимость компаратора)', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    // Компаратор равен...
    expect(equalModuloMode(virtual.final, physical.final)).toBe(true);
    // ...а «идентичные RunState» — нет: различаются playerRolls и mode-записи.
    expect(virtual.final).not.toEqual(physical.final);
    expect(journalsEqual(virtual.final.journal, physical.final.journal)).toBe(false);
    expect(virtual.final.journal).not.toEqual(physical.final.journal);
    // Мутация «прямое сравнение вместо компаратора» → проверка равенства падает:
    const directEqual = virtual.final === physical.final || JSON.stringify(virtual.final) === JSON.stringify(physical.final);
    expect(directEqual).toBe(false);
  });

  test('пустая последовательность (только INIT_RUN из одного сида) → RunState deep-equal и equalModuloMode=true', () => {
    const blank = makeState('setup');
    const ids = ['char-a', 'char-b'];
    const action: Action = { type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: SEED, initiative: ids };
    const a = accepted(blank, action);
    const b = accepted(blank, action);
    expect(a).toEqual(b); // мировых событий достаточно, режимов ещё нет
    expect(equalModuloMode(a, b)).toBe(true);
  });

  test('различие фактических граней между режимами → equalModuloMode=false', () => {
    // Один бросок на пустом столе: покрытие — вся рука (rollPolicy), не зависит
    // от граней; различие фактических граней изолировано от gate покрытия.
    const start = fixture([]);
    const faces = oracleRoll(start).faces;
    const virtual = accepted(start, { type: 'ROLL' });
    const wrong = Object.fromEntries(Object.entries(faces).map(([id, f]) => [id, otherFace(f)]));
    const physical = accepted(start, { type: 'ENTER_FACES', faces: wrong });
    expect(equalModuloMode(virtual, physical)).toBe(false);
  });

  test('чистота компаратора: deep-frozen входы не мутируются, повторный вызов даёт тот же результат', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    deepFreeze(virtual.final);
    deepFreeze(physical.final);
    const first = equalModuloMode(virtual.final, physical.final);
    const second = equalModuloMode(virtual.final, physical.final);
    expect(first).toBe(true);
    expect(second).toBe(first);
  });
});

// ─── AC-3: одинаковые грани → идентичный сериализуемый результат стола/граней/полей каркаса ───

describe('story-009 AC-3: ENTER_FACES и ROLL одних граней → идентичный сериализуемый результат каркаса', () => {
  test('стол/грани/поля каркаса идентичны в обоих режимах (JSON-сериализация детерминирована)', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    // Стол и грани — сериализуемый игровой результат (до оценки).
    expect(JSON.stringify(virtual.final.table)).toBe(JSON.stringify(physical.final.table));
    expect(virtual.final.table).toEqual(physical.final.table);
    // Поля каркаса: фаза/партия/HP/банк/маршрут/заряды/upgrades/мировой поток.
    expect(virtual.final.phase).toBe(physical.final.phase);
    expect(virtual.final.party).toEqual(physical.final.party);
    expect(virtual.final.bank).toEqual(physical.final.bank);
    expect(virtual.final.map).toEqual(physical.final.map);
    expect(virtual.final.battle).toEqual(physical.final.battle);
    expect(virtual.final.upgrades).toEqual(physical.final.upgrades);
    expect(virtual.final.rng.world).toEqual(physical.final.rng.world);
    // (b) равенство банка/оценочных полей ПОСЛЕ оценки — DEFERRED Core
    // dice-scoring + golden-run (score_roll §3.2 вне инфраструктурного scope).
  });

  test('усечённая рука (непустой стол): физика/виртуал одних граней → идентичный стол', () => {
    // Стол непуст → rollPolicy бросает только незачётные кости (§3.1 п.3).
    const start = fixture([die('die-0', D6_BASE), die('die-1', otherFace(D6_BASE))]);
    const faces = oracleRoll(start).faces;
    expect(Object.keys(faces).length).toBe(1); // зачётная кость не бросается
    const virtual = accepted(start, { type: 'ROLL' });
    const physical = accepted(start, { type: 'ENTER_FACES', faces });
    expect(virtual.table).toEqual(physical.table);
    expect(JSON.stringify(virtual.table)).toBe(JSON.stringify(physical.table));
    expect(equalModuloMode(virtual, physical)).toBe(true);
  });

  test('Каменный (§12, E2): не бросается и не входит в покрытие; итог режимов идентичен', () => {
    const start = fixture([die('stone-0', D6_BASE, { type: 'stone' }), die('die-0', otherFace(D6_BASE))]);
    const faces = oracleRoll(start).faces;
    expect(Object.keys(faces)).not.toContain('stone-0');
    const virtual = accepted(start, { type: 'ROLL' });
    const physical = accepted(start, { type: 'ENTER_FACES', faces });
    expect(virtual.table).toEqual(physical.table);
    // Каменный остался с исходной гранью в обоих режимах.
    expect(virtual.table.find((d) => d.id === 'stone-0')?.face).toBe(D6_BASE);
    expect(equalModuloMode(virtual, physical)).toBe(true);
  });

  test('мутация «разные грани в режимах» → идентичность стола падает (чувствительность)', () => {
    const start = fixture([]);
    const faces = oracleRoll(start).faces;
    const virtual = accepted(start, { type: 'ROLL' });
    const wrong = Object.fromEntries(Object.entries(faces).map(([id, f]) => [id, otherFace(f)]));
    const physical = accepted(start, { type: 'ENTER_FACES', faces: wrong });
    expect(JSON.stringify(virtual.table)).not.toBe(JSON.stringify(physical.table));
    expect(equalModuloMode(virtual, physical)).toBe(false);
    // Корректные грани — идентичность восстановлена (откат мутации фикстуры).
    const correct = accepted(start, { type: 'ENTER_FACES', faces });
    expect(JSON.stringify(virtual.table)).toBe(JSON.stringify(correct.table));
    expect(equalModuloMode(virtual, correct)).toBe(true);
  });

  test('сериализация RunRecord детерминирована: одинаковый лог → идентичная запись (serializeRun)', () => {
    const blank = makeState('setup');
    const ids = ['char-a', 'char-b'];
    const init: Action = { type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: SEED, initiative: ids };
    const state = accepted(blank, init);
    const actions: Action[] = [init];
    const a = serializeRun(state, actions);
    const b = serializeRun(state, actions);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a).toEqual(b);
  });
});

// ─── AC-4: мутация потребления не того потока ломает равенство режимов ───

/**
 * Контролируемый world-draw в fixture-действии (инъекция, не продуктовое
 * игровое событие; реальные world-события — DEFERRED foundation-replay/Core).
 * Корректный вариант: одно nextInt(bound=dice_count) из rng.world (тот же
 * потребитель, что generateRun); мутант: тот же draw из rng.playerRolls.
 * Возвращает новый снимок с продвинутым потоком; вход не мутируется.
 */
function fixtureWorldDraw(state: RunState, fromPlayerRolls: boolean): RunState {
  const bound = registry.constants.dice_count;
  if (fromPlayerRolls) {
    const draw = nextInt(state.rng.playerRolls, bound);
    return { ...state, rng: { world: state.rng.world, playerRolls: draw.stream } };
  }
  const draw = nextInt(state.rng.world, bound);
  return { ...state, rng: { world: draw.stream, playerRolls: state.rng.playerRolls } };
}

describe('story-009 AC-4: потребление не того потока одним событием ломает равенство → тест падает', () => {
  test('(a) корректный world-draw в обоих режимах → мировой поток синхронен, equalModuloMode=true', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    // Одно и то же fixture-действие (world-draw) в обоих режимах.
    const a = fixtureWorldDraw(virtual.final, false);
    const b = fixtureWorldDraw(physical.final, false);
    expect(a.rng.world.state).toBe(b.rng.world.state); // мировой поток не зависит от режима
    expect(equalModuloMode(a, b)).toBe(true);
  });

  test('(b) мутация «событие потребляет playerRolls вместо world» в одном режиме → equalModuloMode=false (чувствительность)', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    const a = fixtureWorldDraw(virtual.final, false); // корректно: world
    const b = fixtureWorldDraw(physical.final, true); // мутация: playerRolls вместо world
    // Мировой поток рассинхронизирован между режимами.
    expect(a.rng.world.state).not.toBe(b.rng.world.state);
    expect(equalModuloMode(a, b)).toBe(false); // проверка равенства падает на мутации
    // Откат: корректный draw восстанавливает равенство.
    const bCorrect = fixtureWorldDraw(physical.final, false);
    expect(equalModuloMode(a, bCorrect)).toBe(true);
  });

  test('несколько world-draws: корректные синхронны; мутация одного события в серии ломает равенство', () => {
    const start = fixture([]);
    const virtual = virtualSequence(start);
    const physical = physicalSequence(start, virtual.rolls);
    let a = virtual.final;
    let b = physical.final;
    for (let i = 0; i < 3; i++) {
      a = fixtureWorldDraw(a, false);
      b = fixtureWorldDraw(b, false);
    }
    expect(a.rng.world.state).toBe(b.rng.world.state);
    expect(equalModuloMode(a, b)).toBe(true);
    // Мутация одного (последнего) события серии в физическом режиме.
    const bMutated = fixtureWorldDraw(physical.final, false);
    const bMutated2 = fixtureWorldDraw(bMutated, false);
    const bMutated3 = fixtureWorldDraw(bMutated2, true);
    expect(equalModuloMode(a, bMutated3)).toBe(false);
  });

  test('мутация «ROLL потребляет world» в reducer → равенство режимов падает; после отката зелёный', async () => {
    // Мутант reducer: виртуальный бросок дополнительно продвигает мировой поток.
    const { reduce: mutantReduce, cleanup } = await loadReducerMutant([
      {
        from: 'rng: { world: state.rng.world, playerRolls: stream },',
        to: 'rng: { world: nextInt(state.rng.world, D6_BOUND).stream, playerRolls: stream },',
      },
    ]);
    try {
      const start = fixture([]);
      const faces = oracleRoll(start).faces;
      const virtualMutated = mutantReduce(start, { type: 'ROLL' });
      expect(virtualMutated.rejected).toBeNull();
      const physical = accepted(start, { type: 'ENTER_FACES', faces });
      // Мутант рассинхронизировал world — равенство режимов нарушено.
      expect(equalModuloMode(virtualMutated.state, physical)).toBe(false);
    } finally {
      cleanup();
    }
    // Реальный reducer: ROLL world не трогает — равенство восстановлено.
    const start = fixture([]);
    const faces = oracleRoll(start).faces;
    const virtual = accepted(start, { type: 'ROLL' });
    const physical = accepted(start, { type: 'ENTER_FACES', faces });
    expect(equalModuloMode(virtual, physical)).toBe(true);
  });

  test('эталонный мировой потребитель generateRun: одинаковый сид → идентичный world; playerRolls не затронут', () => {
    // generateRun — реальный world-потребитель (INIT_RUN handler); сверка
    // детерминизма мирового потока как эталон для fixture-инъекции AC-4.
    const a = generateRun(SEED, registry);
    const b = generateRun(SEED, registry);
    expect(a.world).toEqual(b.world);
    expect(a.skeleton).toEqual(b.skeleton);
    expect(pendingGeneratedMap(a.skeleton)).toEqual(pendingGeneratedMap(b.skeleton));
    const streams = createRngStreams(SEED);
    if (!streams.ok) throw new Error(streams.reason);
    // generateRun продвинул world относительно производного сида...
    expect(a.world.state).not.toBe(streams.streams.world.state);
    expect(a.world.seed).toBe(streams.streams.world.seed);
    // ...и не тронул playerRolls (ADR-0006).
    const blank = makeState('setup');
    const ids = ['char-a', 'char-b'];
    const configured = accepted(blank, { type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: SEED, initiative: ids });
    expect(configured.rng.playerRolls).toEqual(streams.streams.playerRolls);
    // INIT_RUN потребляет A1–A4 + B1 (алтарь, ADR-0009 §2) — сверка композицией.
    expect(configured.rng.world).toEqual(fillRunContent(pendingGeneratedMap(a.skeleton), a.world, registry, []).world);
  });
});

// ─── Изоляция и хардкод: mode-equality.ts — чистый engine-модуль ───

describe('story-009: изоляция engine и запрет хардкода (mode-equality.ts)', () => {
  test('mode-equality.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanSource(readFileSync(modeEqualityPath, 'utf8'), 'core/mode-equality.ts')).toEqual([]);
  });

  test('mode-equality.ts — 0 хардкода игровых значений (ADR-0008)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(modeEqualityPath, 'utf8'), 'src/engine/src/core/mode-equality.ts', gameValues)).toEqual([]);
  });
});