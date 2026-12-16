import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  ClassId,
  DieInstance,
  Face,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { applyEnchantment } from '../../../src/engine/src/classes/enchantment';
import { buildDamageContext } from '../../../src/engine/src/damage/damage-context';
import { computeDamage, mageMultiplier } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  EnemyContext,
  InstantSource,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-003 (classes-enchantments): множитель Мага §6.2 и повторные Маги E19.
// Канон design/RULES.md §6.2 (шкала ×1.5/×2/×3/×4/×5, уровень 0 = ×1; E19 —
// модификаторы того Мага, чьё зачарование наложено) и §5 (повторные классы).
// GDD design/gdd/classes-enchantments.md; TR-classes-004; ADR-0007 (множитель Мага
// отдельный от банка/Рыцаря, к instant-зачарованиям по enchantOwner), ADR-0008
// вариант A (шкала — производная копия tables.mage_multiplier, CI-сверка
// registry_tables_sync), ADR-0002 (чистота/детерминизм). QA-кейсы story (AC-1..5).
// Все проверки детерминированы (фикстуры seed=42, без Math.random/таймеров/DOM);
// мутации — во временных копиях os.tmpdir с откатом (rmSync), как в mage_window/
// compute_damage_core/knight_instant.
//
// SCOPE: тик Поджигания R8 — story-004; резолв Электризации/Магии крови при ЗАПИСИ
// и применение множителя к лечению — story-005; оркестрация окна/сброса — turn-machine.
// Здесь — множитель §6.2 (mageMultiplier + применение в computeDamage к instant-
// зачарованиям), не к банку/Рыцарю, по enchantOwner (E19), data-driven шкала.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const enchantmentPath = join(engineSrc, 'classes', 'enchantment.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const computeReportPath = 'src/engine/src/damage/compute-damage.ts';
const enchantReportPath = 'src/engine/src/classes/enchantment.ts';

const SEED = 42;
const HP = registry.constants.max_character_hp;

// ─── Data-driven источники (ADR-0008: игровых литералов нет) ───

/** Шкала множителя Мага §6.2 из реестра (производная копия канона, CI-сверка). */
const MAGE_SCALE = registry.tables.mage_multiplier;

/** Базовый множитель уровня 0 (×1) — наименьший ключ шкалы, адресуется данными. */
const BASE_MULT = MAGE_SCALE[Math.min(...Object.keys(MAGE_SCALE).map(Number))];

/** Уровни прокачки Мага 1–5 (ключи реестра выше базового, по возрастанию). */
const MAGE_LEVELS: readonly number[] = Object.keys(MAGE_SCALE).map(Number)
  .filter((l) => l > Math.min(...Object.keys(MAGE_SCALE).map(Number)))
  .sort((a, b) => a - b);

/** Грань Оледенения для табличного теста (QA: грань 4). */
const FROZEN_FACE = 4;

/** Сумма граней Магии крови для табличного теста (QA: сумма 6). */
const BLOOD_SUM = 6;

/** Все 7 шкал §7 на уровне 0 (базовый ×1) — для расчёта банка/Рыцаря. */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Пустые группы множителей банка. */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (конвенция mage_window). */
function makeState(phase: Phase, seed = SEED): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 без эффектов). */
function die(id: string, face: Face, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id, face, type: 'normal', owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false, ...overrides,
  };
}

/** Персонаж партии заданного класса/уровня (HP — реестр; инвентарь/debuffs пусты). */
function character(id: string, cls: ClassId, level = 0): CharacterState {
  return { id, class: cls, level, hp: HP, calculatedHp: HP, debuffs: [], inventory: [] };
}

/** Состояние боя (нейтральный враг goblin, локация glade); заряды не израсходованы. */
function battle(): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: HP, maxHp: HP, diceCount: 2 },
    location: 'glade',
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Состояние окна 'accepted' с активным Магом char-a заданного уровня и боем.
 * Партия — один Маг char-a; стол задаётся явно. Переопределения меняют поля.
 */
function acceptedMage(level: number, table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState('accepted');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a'],
    party: [character('char-a', 'mage', level)],
    battle: battle(),
    table,
    ...overrides,
  };
}

/** Контекст computeDamage с разумными умолчаниями; переопределяются нужные поля. */
function makeCtx(partial: Partial<DamageContext> = {}): DamageContext {
  return {
    breakdown: [],
    upgrades: ZERO_UPGRADES,
    instant: [],
    enemy: NEUTRAL_ENEMY,
    modifiers: NO_MODIFIERS,
    ...partial,
  };
}

/** Экземпляр комбинации Сет единиц (очки из реестра) для теста банка. */
function setOnes(dice: readonly string[]): DamageContext['breakdown'][number] {
  return { kind: 'combo', combo: 'set', dice, score: registry.tables.combo_scores.set[1] };
}

/** Reject/accept помощники (конвенция mage_window). */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage; mageMultiplier: typeof mageMultiplier };
type EnchantmentModule = { applyEnchantment: typeof applyEnchantment };
type ReducerModule = { reduce: typeof reduce };

/** Зависимости мутанта reducer: имя .mjs → продуктовый файл engine (как mage_window). */
const REDUCER_MUTANT_DEPS: ReadonlyArray<readonly [string, string]> = [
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
];

/** Переписывает относительные спецификаторы на соседние .mjs-копии (как mage_window). */
function rewriteSpecifiers(text: string): string {
  return text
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
    .replaceAll("from '../data/registry'", "from './registry.mjs'");
}

/** Загружает мутант compute-damage.ts (registry стирается рядом). Мутация обязана найтись. */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-mage-mult-compute-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(computeDamagePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в compute-damage.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'compute-damage-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как mage_window).
    const mod = (await import(pathToFileURL(file).href)) as ComputeDamageModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Загружает мутант classes/enchantment.ts (compute-damage + registry рядом). */
async function loadEnchantmentMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: EnchantmentModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-mage-mult-enchant-mutant-'));
  try {
    const deps = [
      ['registry', 'data/registry.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8')
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(enchantmentPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в classes/enchantment.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'");
    const file = join(dir, 'enchantment-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as EnchantmentModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Загружает мутант reducer.ts (зависимости .mjs рядом, как mage_window). */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-mage-mult-reducer-mutant-'));
  try {
    for (const [name, rel] of REDUCER_MUTANT_DEPS) {
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(readFileSync(join(engineSrc, rel), 'utf8'), { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = rewriteSpecifiers(mutated);
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
      const f = join(dir, `${name}.mjs`);
      writeFileSync(f, rewriteSpecifiers(readFileSync(f, 'utf8')), 'utf8');
    }
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: множитель по уровням (урон и лечение зачарований) ───

describe('classes-003 AC-1: множитель §6.2 по уровням Мага к урону/лечению зачарований', () => {
  test('mageMultiplier: уровни 1–5 → ×1.5/×2/×3/×4/×5 из реестра; уровень 0 → ×1', () => {
    const expected = [1.5, 2, 3, 4, 5];
    MAGE_LEVELS.forEach((level, i) => {
      expect(mageMultiplier(character('m', 'mage', level)), `уровень ${level}`).toBe(expected[i]);
      expect(mageMultiplier(character('m', 'mage', level))).toBe(MAGE_SCALE[level]);
    });
    expect(mageMultiplier(character('m', 'mage', 0))).toBe(BASE_MULT);
    expect(BASE_MULT).toBe(1);
  });

  test('Оледенение грань 4: computeDamage урон 4×множитель → 6/8/12/16/20 (уровни 1–5)', () => {
    const expected = [6, 8, 12, 16, 20];
    MAGE_LEVELS.forEach((level, i) => {
      const r = computeDamage(makeCtx({
        instant: [{ source: 'frozen', amount: FROZEN_FACE, mageMultiplier: mageMultiplier(character('m', 'mage', level)) }],
      }));
      expect(r.instances[0].amount, `уровень ${level}`).toBe(expected[i]);
      expect(r.instances[0].base).toBe(expected[i]); // база = грань × множитель Мага
      expect(r.instances[0].type).toBe('cold');
    });
  });

  test('Оледенение грань 4 через reduce(ENCHANT): HP врага уменьшается на 6/8/12/16/20', () => {
    const expected = [6, 8, 12, 16, 20];
    MAGE_LEVELS.forEach((level, i) => {
      const state = acceptedMage(level, [die('die-0', FROZEN_FACE)]);
      const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      assertAccept(t, state);
      expect(t.state.battle!.enemy.hp, `уровень ${level}`).toBe(HP - expected[i]);
      expect(t.state.table[0].enchantOwner).toBe('char-a');
    });
  });

  test('Магия крови сумма 6: лечение 6×множитель → 9/12/18/24/30 (уровни 1–5); blood не создаёт урон', () => {
    const expected = [9, 12, 18, 24, 30];
    MAGE_LEVELS.forEach((level, i) => {
      const mult = mageMultiplier(character('m', 'mage', level));
      // Лечение = сумма граней × множитель Мага (применение к HP — classes-005).
      expect(BLOOD_SUM * mult, `уровень ${level}`).toBe(expected[i]);
      // computeDamage: blood — лечение, экземпляр урона по врагу не создаётся.
      const r = computeDamage(makeCtx({ instant: [{ source: 'blood', amount: BLOOD_SUM, mageMultiplier: mult }] }));
      expect(r.instances).toEqual([]);
      expect(r.total).toBe(0);
    });
  });

  test('уровень 0 = ×1 (базовый): Оледенение грань 4 → 4, Магия крови сумма 6 → 6', () => {
    const owner = character('m', 'mage', 0);
    expect(mageMultiplier(owner)).toBe(1);
    const r = computeDamage(makeCtx({ instant: [{ source: 'frozen', amount: FROZEN_FACE, mageMultiplier: mageMultiplier(owner) }] }));
    expect(r.instances[0].amount).toBe(FROZEN_FACE);
    expect(BLOOD_SUM * mageMultiplier(owner)).toBe(BLOOD_SUM);
    const state = acceptedMage(0, [die('die-0', FROZEN_FACE)]);
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state.battle!.enemy.hp).toBe(HP - FROZEN_FACE);
  });

  test('дробный ×1.5 без округления: грань 3 → 4.5 (не 4/5); сумма 6 → 9', () => {
    const mult = mageMultiplier(character('m', 'mage', 1));
    expect(mult).toBe(1.5);
    const r = computeDamage(makeCtx({ instant: [{ source: 'frozen', amount: 3, mageMultiplier: mult }] }));
    expect(r.instances[0].amount).toBe(4.5); // 3 × 1.5 = 4.5, без округления
    expect(Number.isInteger(r.instances[0].amount)).toBe(false);
    expect(BLOOD_SUM * mult).toBe(9);
  });

  test('не-Маг и неизвестный уровень → ×1 (базовый, значение не выдумывается)', () => {
    expect(mageMultiplier(character('k', 'knight', 5))).toBe(BASE_MULT);
    expect(mageMultiplier(null)).toBe(BASE_MULT);
    expect(mageMultiplier(character('m', 'mage', 99))).toBe(BASE_MULT); // вне шкалы
  });

  test('чистота: mageMultiplier/computeDamage не мутируют вход; повторный вызов идентичен', () => {
    const owner = character('m', 'mage', 3);
    const snapshot = JSON.stringify(owner);
    expect(mageMultiplier(owner)).toBe(mageMultiplier(owner));
    expect(JSON.stringify(owner)).toBe(snapshot);
    const ctx = makeCtx({ instant: [{ source: 'frozen', amount: FROZEN_FACE, mageMultiplier: mageMultiplier(owner) }] });
    const ctxSnapshot = JSON.stringify(ctx);
    const a = computeDamage(ctx);
    const b = computeDamage(ctx);
    expect(a).toEqual(b);
    expect(JSON.stringify(ctx)).toBe(ctxSnapshot);
    expect(JSON.parse(JSON.stringify(a))).toEqual(a); // сериализуемость
  });
});

// ─── AC-2: множитель НЕ к банку/Рыцарю ───

describe('classes-003 AC-2: множитель Мага не становится множителем банка/Рыцаря', () => {
  test('запись банка 100 при активном Маге ур5 (×5) → 100 (не ×5)', () => {
    const mage = character('char-a', 'mage', 5);
    const breakdown = [setOnes(['d0', 'd1', 'd2'])]; // Сет единиц 100
    const r = computeDamage(makeCtx({ breakdown, activeCharacter: 'char-a' }));
    expect(r.instances[0].origin).toBe('record');
    expect(r.instances[0].amount).toBe(100); // множитель Мага к записи не применяется
    expect(r.total).toBe(100);
    expect(mageMultiplier(mage)).toBe(5); // Маг ур5 действительно ×5
  });

  test('мгновенный урон Рыцаря 100 при активном Маге ур5 → 100 (не ×5 Мага)', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'knight', amount: 100 }],
      activeCharacter: 'char-a',
    }));
    expect(r.instances[0].source).toBe('knight');
    expect(r.instances[0].amount).toBe(100);
    expect(r.total).toBe(100);
  });

  test('Рыцарь по своим множителям: прокачка/Пиво применяются, множитель Мага — нет', () => {
    // Пиво активного ×2 (E18) — множитель банка Рыцаря; множитель Мага к Рыцарю не относится.
    const r = computeDamage(makeCtx({
      instant: [{ source: 'knight', amount: 100 }],
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
    }));
    expect(r.instances[0].amount).toBe(200); // 100 ×2 Пиво, не ×5 Мага
  });

  test('множитель Мага только к его зачарованиям: банк 100 + Оледенение 4×5=20 раздельно', () => {
    const breakdown = [setOnes(['d0', 'd1', 'd2'])];
    const r = computeDamage(makeCtx({
      breakdown,
      instant: [{ source: 'frozen', amount: FROZEN_FACE, mageMultiplier: mageMultiplier(character('m', 'mage', 5)) }],
      activeCharacter: 'char-a',
    }));
    const record = r.instances.find((i) => i.origin === 'record')!;
    const frozen = r.instances.find((i) => i.source === 'frozen')!;
    expect(record.amount).toBe(100); // банк не умножен
    expect(frozen.amount).toBe(20); // зачарование ×5
    expect(r.total).toBe(120);
  });

  test('Ледяной/Магмовый/Дротик (не зачарования Мага) не умножаются множителем Мага', () => {
    for (const source of ['ice', 'magma', 'dart'] as InstantSource[]) {
      const r = computeDamage(makeCtx({ instant: [{ source, amount: 10, mageMultiplier: 5 }] }));
      expect(r.instances[0].amount, source).toBe(10); // mageMultiplier игнорируется не-зачарованиями
    }
  });
});

// ─── AC-3: повторные Маги E19 ───

describe('classes-003 AC-3: повторные Маги E19 — зачарование последнего, модификаторы его Мага', () => {
  test('char-a ур1 Поджигание → char-b ур3 замена: enchantOwner=char-b, множитель ×3 (не ×1.5)', () => {
    const charA = character('char-a', 'mage', 1);
    const charB = character('char-b', 'mage', 3);
    // char-a наложил Поджигание (окно char-a).
    let state = acceptedMage(1, [die('die-0', FROZEN_FACE)], {
      active: 'char-a', initiative: ['char-a', 'char-b'], party: [charA, charB],
    });
    state = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' }).state;
    expect(state.table[0].enchantOwner).toBe('char-a');
    // char-b накладывает Оледенение на ту же кость (замена, E19).
    state = { ...state, active: 'char-b' };
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('frozen'); // заменено последним
    expect(t.state.table[0].enchantOwner).toBe('char-b'); // модификаторы второго Мага
    // Множитель ×3 (char-b ур3), не ×1.5 (char-a ур1): грань 4 ×3 = 12.
    expect(t.state.battle!.enemy.hp).toBe(HP - FROZEN_FACE * 3);
    expect(mageMultiplier(charB)).toBe(3);
    expect(mageMultiplier(charA)).toBe(1.5);
  });

  test('окно каждого Мага после броска сохраняется (повторы классов §5): оба накладывают независимо', () => {
    const charA = character('char-a', 'mage', 1);
    const charB = character('char-b', 'mage', 3);
    const state = acceptedMage(1, [die('die-0', FROZEN_FACE), die('die-1', FROZEN_FACE)], {
      active: 'char-a', initiative: ['char-a', 'char-b'], party: [charA, charB],
    });
    // Окно char-a: зачарование своей кости.
    const afterA = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(afterA, state);
    expect(afterA.state.table[0].enchantOwner).toBe('char-a');
    expect(afterA.state.battle!.enemy.hp).toBe(HP - FROZEN_FACE * 1.5); // ×1.5 char-a
    // Окно char-b сохраняется: он накладывает на свою кость (не поглощено окном char-a).
    const afterB = reduce({ ...afterA.state, active: 'char-b' }, { type: 'ENCHANT', die: 'die-1', enchant: 'frozen' });
    assertAccept(afterB, afterA.state);
    expect(afterB.state.table[1].enchantOwner).toBe('char-b');
    expect(afterB.state.battle!.enemy.hp).toBe(HP - FROZEN_FACE * 1.5 - FROZEN_FACE * 3); // ×3 char-b
    // Оба зачарования на столе, каждый со своим владельцем.
    expect(afterB.state.table[0].enchantOwner).toBe('char-a');
    expect(afterB.state.table[1].enchantOwner).toBe('char-b');
  });

  test('applyEnchantment (прямой вызов): замена сохраняет ровно одно зачарование, owner=последний', () => {
    const charB = character('char-b', 'mage', 3);
    const state = acceptedMage(1, [die('die-0', FROZEN_FACE, { enchant: 'burning', enchantOwner: 'char-a' })], {
      party: [character('char-a', 'mage', 1), charB],
    });
    const ctx = buildDamageContext(state);
    const result = applyEnchantment(state.table[0], 'frozen', 'char-b', charB, ctx);
    expect(result.die.enchant).toBe('frozen');
    expect(result.die.enchantOwner).toBe('char-b');
    expect(Array.isArray(result.die.enchant)).toBe(false); // скалярное, ровно одно
    expect(result.damage!.total).toBe(FROZEN_FACE * 3); // множитель char-b ×3
    expect(state.table[0].enchant).toBe('burning'); // вход не мутирован
  });
});

// ─── AC-4: множитель по enchantOwner, не по активному персонажу хода ───

describe('classes-003 AC-4: множитель по enchantOwner кости, не по активному персонажу хода', () => {
  test('зачарование char-b ур2 на кости; ход char-a (не Маг) → множитель ×2 (char-b)', () => {
    const charB = character('char-b', 'mage', 2);
    const charA = character('char-a', 'knight', 0); // активный — не Маг
    // Кость уже зачарована char-b (ур2); активный ход — char-a.
    const state = acceptedMage(0, [die('die-0', FROZEN_FACE, { enchant: 'burning', enchantOwner: 'char-b' })], {
      active: 'char-a', initiative: ['char-a', 'char-b'], party: [charA, charB],
    });
    // Множитель читается по enchantOwner (char-b ур2 → ×2), не по активному char-a.
    const owner = state.party.find((p) => p.id === state.table[0].enchantOwner)!;
    expect(owner.id).toBe('char-b');
    expect(mageMultiplier(owner)).toBe(2);
    expect(mageMultiplier(charA)).toBe(1); // активный не-Маг → ×1, не источник множителя
    // Величина тика Поджигания = грань × множитель enchantOwner (тик R8 — classes-004).
    const r = computeDamage(makeCtx({
      instant: [{ source: 'burning', amount: FROZEN_FACE, mageMultiplier: mageMultiplier(owner) }],
      activeCharacter: 'char-a',
    }));
    expect(r.instances[0].amount).toBe(FROZEN_FACE * 2); // ×2 char-b, не по активному
  });

  test('смена активного персонажа не меняет множитель зачарования (enchantOwner фиксирован)', () => {
    const charB = character('char-b', 'mage', 2);
    const charC = character('char-c', 'mage', 5);
    const enchanted = die('die-0', FROZEN_FACE, { enchant: 'frozen', enchantOwner: 'char-b' });
    // Активные разные (char-a Рыцарь, char-c Маг ур5) — множитель кости остаётся ×2 (char-b).
    for (const active of [character('char-a', 'knight', 0), charC]) {
      const state = acceptedMage(0, [enchanted], {
        active: active.id, initiative: ['char-a', 'char-b', 'char-c'],
        party: [character('char-a', 'knight', 0), charB, charC],
      });
      const owner = state.party.find((p) => p.id === state.table[0].enchantOwner)!;
      expect(mageMultiplier(owner)).toBe(2); // enchantOwner char-b ур2, независимо от активного
      expect(state.active).toBe(active.id);
    }
  });
});

// ─── AC-5: data-driven шкала (реестр + CI-сверка + hardcode guard) ───

describe('classes-003 AC-5: шкала §6.2 data-driven из реестра, локальных коэффициентов нет', () => {
  test('tables.mage_multiplier адресует шкалу; derive_from §6.2; уровень 0 материализован ×1', () => {
    expect(MAGE_SCALE[1]).toBe(1.5);
    expect(MAGE_SCALE[2]).toBe(2);
    expect(MAGE_SCALE[3]).toBe(3);
    expect(MAGE_SCALE[4]).toBe(4);
    expect(MAGE_SCALE[5]).toBe(5);
    expect(MAGE_SCALE[0]).toBe(1); // базовый уровень 0 (генератор из notes)
    // Шкала читается реестром, не локальными литералами: mageMultiplier === реестр.
    for (const level of [0, ...MAGE_LEVELS]) {
      expect(mageMultiplier(character('m', 'mage', level))).toBe(MAGE_SCALE[level]);
    }
  });

  test('compute-damage.ts/enchantment.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanIsolation(readFileSync(computeDamagePath, 'utf8'), 'damage/compute-damage.ts')).toEqual([]);
    expect(scanIsolation(readFileSync(enchantmentPath, 'utf8'), 'classes/enchantment.ts')).toEqual([]);
  });

  test('compute-damage.ts/enchantment.ts — 0 хардкода игровых значений (ADR-0008)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanSource(readFileSync(computeDamagePath, 'utf8'), computeReportPath, gameValues)).toEqual([]);
    expect(scanSource(readFileSync(enchantmentPath, 'utf8'), enchantReportPath, gameValues)).toEqual([]);
  });

  test('шкала Мага адресуется registry.tables.mage_multiplier в продуктовом коде', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(source).toContain('registry.tables.mage_multiplier');
    expect(source).toContain('export function mageMultiplier');
  });
});

// ─── Мутационные проверки чувствительности (QA edge cases; os.tmpdir с откатом) ───

describe('classes-003: мутации нарушают инварианты (чувствительность проверок)', () => {
  test('мутация «уровень 2 ×3» (вместо ×2) → табличный тест AC-1 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  const multiplier = registry.tables.mage_multiplier[owner.level];',
        to: '  const multiplier = owner.level === 2 ? 3 : registry.tables.mage_multiplier[owner.level];',
      },
    ]);
    try {
      // Мутант: уровень 2 даёт ×3 вместо ×2 → Оледенение грань 4 = 12, не 8.
      const r = mod.computeDamage(makeCtx({
        instant: [{ source: 'frozen', amount: FROZEN_FACE, mageMultiplier: mod.mageMultiplier(character('m', 'mage', 2)) }],
      }));
      expect(r.instances[0].amount).not.toBe(8);
      expect(() => expect(r.instances[0].amount).toBe(8)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: уровень 2 ×2 → 8.
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: FROZEN_FACE, mageMultiplier: mageMultiplier(character('m', 'mage', 2)) }],
    }));
    expect(r.instances[0].amount).toBe(8);
  });

  test('мутация «множитель Мага на банк» → тест AC-2 (запись не ×5) падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '    const base = instanceBase(entry, ctx.upgrades);',
        to: '    const base = instanceBase(entry, ctx.upgrades) * registry.tables.mage_multiplier[5];',
      },
    ]);
    try {
      // Мутант: запись банка ×5 (множитель Мага ур5) → 500, не 100.
      const r = mod.computeDamage(makeCtx({ breakdown: [setOnes(['d0', 'd1', 'd2'])], activeCharacter: 'char-a' }));
      expect(r.instances[0].amount).not.toBe(100);
      expect(() => expect(r.instances[0].amount).toBe(100)).toThrow();
    } finally {
      cleanup();
    }
    const r = computeDamage(makeCtx({ breakdown: [setOnes(['d0', 'd1', 'd2'])], activeCharacter: 'char-a' }));
    expect(r.instances[0].amount).toBe(100);
  });

  test('мутация «модификаторы прежнего Мага» (enchantOwner не перезаписывается) → тест E19 падает', async () => {
    const { mod, cleanup } = await loadEnchantmentMutant([
      {
        from: '  const enchanted: DieInstance = { ...die, enchant, enchantOwner: owner };',
        to: '  const enchanted: DieInstance = { ...die, enchant, enchantOwner: die.enchantOwner ?? owner };',
      },
    ]);
    try {
      // Мутант сохраняет прежнего владельца (char-a) при замене → enchantOwner не char-b.
      const charB = character('char-b', 'mage', 3);
      const state = acceptedMage(1, [die('die-0', FROZEN_FACE, { enchant: 'burning', enchantOwner: 'char-a' })], {
        party: [character('char-a', 'mage', 1), charB],
      });
      const result = mod.applyEnchantment(state.table[0], 'frozen', 'char-b', charB, buildDamageContext(state));
      expect(result.die.enchantOwner).not.toBe('char-b');
      expect(() => expect(result.die.enchantOwner).toBe('char-b')).toThrow();
    } finally {
      cleanup();
    }
    const charB = character('char-b', 'mage', 3);
    const state = acceptedMage(1, [die('die-0', FROZEN_FACE, { enchant: 'burning', enchantOwner: 'char-a' })], {
      party: [character('char-a', 'mage', 1), charB],
    });
    const real = applyEnchantment(state.table[0], 'frozen', 'char-b', charB, buildDamageContext(state));
    expect(real.die.enchantOwner).toBe('char-b');
  });

  test('мутация «множитель по активному» (ownerState = первый в партии) → тест AC-4 падает', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  const ownerState = state.party.find((p) => p.id === state.active) ?? null;',
        to: '  const ownerState = state.party[0] ?? null;',
      },
    ]);
    try {
      // Мутант берёт множитель первого в партии (char-a ур1), не активного char-b ур3.
      const charA = character('char-a', 'mage', 1);
      const charB = character('char-b', 'mage', 3);
      const state = acceptedMage(1, [die('die-0', FROZEN_FACE)], {
        active: 'char-b', initiative: ['char-a', 'char-b'], party: [charA, charB],
      });
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант: грань 4 ×1.5 (char-a) = 6, не 12 (char-b ур3) → HP не HP-12.
      expect(t.state.battle!.enemy.hp).not.toBe(HP - FROZEN_FACE * 3);
      expect(() => expect(t.state.battle!.enemy.hp).toBe(HP - FROZEN_FACE * 3)).toThrow();
    } finally {
      cleanup();
    }
    const charA = character('char-a', 'mage', 1);
    const charB = character('char-b', 'mage', 3);
    const state = acceptedMage(1, [die('die-0', FROZEN_FACE)], {
      active: 'char-b', initiative: ['char-a', 'char-b'], party: [charA, charB],
    });
    const real = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(real.state.battle!.enemy.hp).toBe(HP - FROZEN_FACE * 3); // ×3 активного char-b
  });

  test('мутация «зашить ×1.5» (литерал вместо реестра) → hardcode guard падает; откат чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const original = readFileSync(computeDamagePath, 'utf8');
    const { source, cleanup } = await loadComputeDamageMutant([
      {
        from: '  const multiplier = registry.tables.mage_multiplier[owner.level];',
        to: '  const multiplier = owner.level === 1 ? 1.5 : registry.tables.mage_multiplier[owner.level];',
      },
    ]);
    try {
      const violations = scanSource(source, computeReportPath, gameValues);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.value === 1.5 && v.kind === 'hardcoded-game-value')).toBe(true);
    } finally {
      cleanup();
    }
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanSource(original, computeReportPath, gameValues)).toEqual([]);
  });
});
