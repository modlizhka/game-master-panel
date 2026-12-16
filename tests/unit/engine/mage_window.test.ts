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
  DieInstance,
  EnemyVariantId,
  Face,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import type { Journal } from '../../../src/engine/src/core/journal';
import {
  applyEnchantment,
  clearEnchantment,
  enchantRejection,
} from '../../../src/engine/src/classes/enchantment';
import { buildDamageContext } from '../../../src/engine/src/damage/damage-context';
import { registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource as scanHardcode } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-002 (classes-enchantments): окно Мага — ENCHANT, Оледенение сразу, замена,
// переброс снимает. Канон design/RULES.md §6.2/§6.3 (НЕ редактируется); GDD
// design/gdd/classes-enchantments.md; TR-classes-002; ADR-0002 (ревизия 2026-11-20:
// окно 'accepted', null/отсутствие ENCHANT = пропуск, зачарование — поле DieInstance),
// ADR-0007 (мгновенные зачарований — отдельные экземпляры computeDamage БЕЗ множителей
// банка). QA-кейсы story (AC-1..5). Все проверки детерминированы (фикстуры seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом (rmSync).
//
// SCOPE: множитель Мага §6.2 и повторные Маги E19 (модификаторы) — story-003; тик
// Поджигания R8 — story-004; Электризация/Магия крови — story-005; детализация запретов
// Ледяного/Айсберга — story-006; переход при RECORD/конце боя — story-007; оркестрация
// окна/сброса при перебросе (ROLL/REROLL/CLOCK_REROLL) — turn-machine-004/005/008.
// Здесь — окно ENCHANT, наложение/замена, мгновенное Оледенение, контракт сброса
// clearEnchantment, поле DieInstance, отказы Ледяного/затопленного.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const enchantmentPath = join(engineSrc, 'classes', 'enchantment.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

const SEED = 42;
const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];
const HP = registry.constants.max_character_hp;

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (конвенция reducer_contract/gm_override). */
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

/** Персонаж партии (HP — реестр max_character_hp; инвентарь/debuffs пусты). */
function character(id: string, cls: 'knight' | 'mage'): CharacterState {
  return { id, class: cls, level: 0, hp: HP, calculatedHp: HP, debuffs: [], inventory: [] };
}

/** Состояние боя в заданной локации/разновидности; заряды не израсходованы. */
function battle(variant: EnemyVariantId | null = null, location: BattleState['location'] = 'glade'): BattleState {
  return {
    enemy: { monster: 'goblin', variant, hp: HP, maxHp: HP, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Состояние окна 'accepted' с активным Магом и боем; стол задаётся явно.
 * Партия — один Маг char-a (enchantOwner = активный). Переопределения меняют поля.
 */
function acceptedMage(table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState('accepted');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a'],
    party: [character('char-a', 'mage')],
    battle: battle(),
    table,
    ...overrides,
  };
}

/** Все события журнала в порядке следования (type/text/params). */
function journalEvents(j: Journal): Array<{ type: string; text: string; params?: Record<string, unknown> }> {
  const out: Array<{ type: string; text: string; params?: Record<string, unknown> }> = [];
  for (const seg of j.segments) for (const e of seg) out.push({ type: e.type, text: e.text, params: e.params });
  for (const e of j.tail) out.push({ type: e.type, text: e.text, params: e.params });
  return out;
}

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал/стол не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before); // referentially equal
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.table).toBe(before.table);
  expect(t.state.journal.length).toBe(before.journal.length);
  expect(t.state.journal.hash).toBe(before.journal.hash);
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

/** Мгновенные события урона журнала (damage-instant). */
function instantEvents(j: Journal): Array<{ type: string; text: string; params?: Record<string, unknown> }> {
  return journalEvents(j).filter((e) => e.type === 'damage-instant');
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };
type EnchantmentModule = {
  applyEnchantment: typeof applyEnchantment;
  enchantRejection: typeof enchantRejection;
  clearEnchantment: typeof clearEnchantment;
};

/** Зависимости мутанта reducer: имя .mjs → продуктовый файл engine. */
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

/** Переписывает относительные спецификаторы на соседние .mjs-копии. */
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

/** Загружает мутант reducer.ts (зависимости .mjs рядом). Мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-mage-window-reducer-mutant-'));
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

/**
 * Загружает мутант classes/enchantment.ts: runtime-зависимость compute-damage
 * (и транзитивный registry) стирается в .mjs рядом; типовые импорты core/state
 * стираются. Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadEnchantmentMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: EnchantmentModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-mage-window-enchant-mutant-'));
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

// ─── AC-1: окно 'accepted' и пропуск (null / отсутствие ENCHANT) ───

describe('classes-002 AC-1: окно Мага accepted; наложение либо пропуск (null/отсутствие)', () => {
  test('accepted: ENCHANT die+burning → наложено, enchantOwner=активный Маг, окно не закрыто', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' });
    assertAccept(t, state);
    expect(t.state.phase).toBe('accepted'); // окно сосуществует, не закрывается до EVALUATE_ROLL
    expect(t.state.table[0].enchant).toBe('burning');
    expect(t.state.table[0].enchantOwner).toBe('char-a');
    expect(t.state.table[0].id).toBe('die-0'); // мутация экземпляра, id сохранён
    expect(instantEvents(t.state.journal)).toEqual([]); // Поджигание при наложении урона не создаёт
  });

  test('ENCHANT enchant:null → пропуск (журнал), стол не меняется; EVALUATE_ROLL проходит', () => {
    // Зачётная грань 5: после оценки 0 незачётных → обязательство reroll-all,
    // фаза 'choice' (story-004); при незачётной 4 был бы предшественник сгорания.
    const state = acceptedMage([die('die-0', 5)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: null });
    assertAccept(t, state);
    expect(t.state.table).toBe(state.table); // пропуск не трогает кости
    expect(t.state.table[0].enchant).toBeNull();
    expect(journalEvents(t.state.journal).some((e) => e.text === 'Маг: зачарование пропущено')).toBe(true);
    const evalT = reduce(t.state, { type: 'EVALUATE_ROLL' });
    assertAccept(evalT, t.state);
    expect(evalT.state.phase).toBe('choice');
  });

  test('отсутствие ENCHANT до EVALUATE_ROLL = пропуск: оценка проходит без ENCHANT', () => {
    // Зачётная грань 5 — иначе (незачётная 4) исходом был бы предшественник
    // сгорания §3.5 (story-004), а не точка выбора.
    const state = acceptedMage([die('die-0', 5)]);
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    assertAccept(t, state);
    expect(t.state.phase).toBe('choice');
    expect(t.state.table[0].enchant).toBeNull();
  });

  test('ENCHANT вне окна (все фазы кроме accepted) → reject, state referentially equal', () => {
    for (const phase of ALL_PHASES.filter((p) => p !== 'accepted')) {
      const state = { ...acceptedMage([die('die-0', 4)]), phase };
      const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      assertReject(t, state);
    }
  });

  test('окно accepted: ENCHANT сосуществует с GM_OVERRIDE/CHEAT_FACE (фаза не меняется)', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const actions: Action[] = [
      { type: 'ENCHANT', die: 'die-0', enchant: 'burning' },
      { type: 'GM_OVERRIDE', breakdown: [] },
      { type: 'CHEAT_FACE', die: 'die-0', face: 5 },
    ];
    let current = state;
    for (const action of actions) {
      const t = reduce(current, action);
      assertAccept(t, current);
      expect(t.state.phase).toBe('accepted');
      current = t.state;
    }
    expect(reduce(current, { type: 'EVALUATE_ROLL' }).state.phase).toBe('choice');
  });
});

// ─── AC-2: Оледенение — мгновенный урон сразу при наложении (без множителей банка) ───

describe('classes-002 AC-2: Оледенение наносит урон сразу при наложении (грань, холод)', () => {
  test('грань 4 → мгновенный урон 4 (холод) сразу; HP врага уменьшен; отдельное событие', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - 4); // урон сразу при наложении
    const inst = instantEvents(t.state.journal);
    expect(inst.length).toBe(1);
    expect(inst[0].text).toBe('Оледенение: урон 4 (холод)');
    expect(inst[0].params).toMatchObject({ source: 'frozen', damageType: 'cold', base: 4, amount: 4 });
    expect(t.state.table[0].enchant).toBe('frozen');
  });

  test('без множителей банка: прокачка/банк/Стеклянный не умножают мгновенное Оледенение', () => {
    // Банк с разбивкой и прокачкой, Стеклянный кубик активного на столе — множители
    // банка (§4/§7) не применяются к мгновенному зачарованию (ADR-0007).
    const glass = die('die-glass', 5, { type: 'glass' });
    const target = die('die-0', 4);
    const state = acceptedMage([target, glass], {
      bank: {
        current: 100, locked: 0, lockedBreakdown: null,
        breakdown: [{ kind: 'combo', combo: 'set', dice: ['die-glass'], score: 100 }],
      },
      upgrades: { ...makeState('accepted').upgrades, set: 5 },
    });
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    // Величина = грань кости (4), не умножена прокачкой/банком/Стеклянным.
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - 4);
    expect(instantEvents(t.state.journal)[0].params).toMatchObject({ base: 4, amount: 4 });
    expect(t.state.bank).toBe(state.bank); // банк не начисляется/не меняется при наложении
  });

  test('защиты врага действуют: уязвимость к холоду ×2 (Пылающий), иммунитет обнуляет (Замороженный)', () => {
    const vulnerable = acceptedMage([die('die-0', 4)], { battle: battle('burning_variant') });
    const tv = reduce(vulnerable, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(tv.state.battle!.enemy.hp).toBe(HP - 8); // 4 ×2 уязвимость (свойство защитника)
    expect(instantEvents(tv.state.journal)[0].params).toMatchObject({ base: 4, amount: 8 });

    const immune = acceptedMage([die('die-0', 4)], { battle: battle('frozen_variant') });
    const ti = reduce(immune, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(ti.state.battle!.enemy.hp).toBe(HP); // иммунитет к холоду → 0
    expect(instantEvents(ti.state.journal)[0].text).toBe('Урон обнулён: иммунитет к холоду');
    expect(ti.state.table[0].enchant).toBe('frozen'); // зачарование наложено, урон обнулён
  });

  test('замена старого зачарования на Оледенение — эффект только нового (один мгновенный)', () => {
    const state = acceptedMage([die('die-0', 4, { enchant: 'burning', enchantOwner: 'char-a' })]);
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('frozen');
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - 4);
    const inst = instantEvents(t.state.journal);
    expect(inst.length).toBe(1); // только новое Оледенение; эффект старого (Поджигание) не вызван
    expect(inst[0].params).toMatchObject({ source: 'frozen' });
  });

  test('Оледенение без боя (battle=null): зачарование наложено, урон не применяется', () => {
    const state = acceptedMage([die('die-0', 4)], { battle: null });
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('frozen');
    expect(instantEvents(t.state.journal)).toEqual([]); // нет врага — нет события урона
  });
});

// ─── AC-3: замена оставляет ровно одно; переброс снимает (контракт) ───

describe('classes-002 AC-3: повторное наложение заменяет; переброс снимает зачарование', () => {
  test('Поджигание → Оледенение: ровно одно зачарование (frozen, burning заменён)', () => {
    const state = acceptedMage([die('die-0', 4, { enchant: 'burning', enchantOwner: 'char-a' })]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(t.state.table[0].enchant).toBe('frozen');
    expect(Array.isArray(t.state.table[0].enchant)).toBe(false); // скалярное, не массив
  });

  test('повторные Маги E19: зачарование второго Мага заменяет, enchantOwner=второй Маг', () => {
    const state = acceptedMage([die('die-0', 4, { enchant: 'burning', enchantOwner: 'char-a' })], {
      active: 'char-b',
      initiative: ['char-a', 'char-b'],
      party: [character('char-a', 'mage'), character('char-b', 'mage')],
    });
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(t.state.table[0].enchant).toBe('frozen');
    expect(t.state.table[0].enchantOwner).toBe('char-b'); // модификаторы того Мага, чьё зачарование (E19)
  });

  test('замена Оледенения на Поджигание не вызывает мгновенный урон (эффект старого не повторён)', () => {
    const state = acceptedMage([die('die-0', 4, { enchant: 'frozen', enchantOwner: 'char-a' })]);
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' });
    expect(t.state.table[0].enchant).toBe('burning');
    expect(t.state.battle!.enemy.hp).toBe(hpBefore); // Поджигание при наложении урона не создаёт
    expect(instantEvents(t.state.journal)).toEqual([]);
  });

  test('контракт сброса clearEnchantment: переброс снимает зачарование (включая Поджигание)', () => {
    for (const enchant of ['frozen', 'burning', 'electrified', 'blood'] as const) {
      const enchanted = die('die-0', 4, { enchant, enchantOwner: 'char-a' });
      const cleared = clearEnchantment(enchanted);
      expect(cleared.enchant).toBeNull();
      expect(cleared.enchantOwner).toBeNull();
      expect(cleared.id).toBe('die-0'); // id/грань/тип сохранены
      expect(cleared.face).toBe(4);
      expect(enchanted.enchant).toBe(enchant); // вход не мутирован
    }
  });

  test('clearEnchantment: кость без зачарования возвращается той же ссылкой (без аллокации)', () => {
    const plain = die('die-0', 4);
    expect(clearEnchantment(plain)).toBe(plain);
  });

  test('фикстурный сброс после наложения: reduce(ENCHANT) → clearEnchantment снимает поле', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const enchanted = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' }).state;
    expect(enchanted.table[0].enchant).toBe('burning');
    // Оркестрация переброса — turn-machine-005/008; здесь контракт сброса на фикстуре.
    const rerolledTable = enchanted.table.map(clearEnchantment);
    expect(rerolledTable[0].enchant).toBeNull();
    expect(rerolledTable[0].enchantOwner).toBeNull();
  });
});

// ─── AC-4: зачарование — поле DieInstance (enchant + enchantOwner), сериализуемо ───

describe('classes-002 AC-4: зачарование — скалярное поле DieInstance, сериализуемо', () => {
  test('enchant + enchantOwner сериализуемы: JSON round-trip RunState без потерь', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    const roundTripped = JSON.parse(JSON.stringify(t.state)) as RunState;
    expect(roundTripped).toEqual(t.state);
    expect(roundTripped.table[0].enchant).toBe('frozen');
    expect(roundTripped.table[0].enchantOwner).toBe('char-a');
  });

  test('enchant — скалярное поле (строка|null), не массив; на кости ровно одно зачарование', () => {
    const state = acceptedMage([die('die-0', 4)]);
    let current = state;
    for (const enchant of ['burning', 'frozen', 'electrified'] as const) {
      current = reduce(current, { type: 'ENCHANT', die: 'die-0', enchant }).state;
      expect(Array.isArray(current.table[0].enchant)).toBe(false);
      expect(typeof current.table[0].enchant).toBe('string');
    }
    expect(current.table[0].enchant).toBe('electrified'); // последнее наложенное, одно
  });

  test('applyEnchantment (прямой вызов): скалярная перезапись, damage=null для не-Оледенения', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const ctx = buildDamageContext(state);
    const burning = applyEnchantment(state.table[0], 'burning', 'char-a', state.party[0], ctx);
    expect(burning.die.enchant).toBe('burning');
    expect(burning.die.enchantOwner).toBe('char-a');
    expect(burning.damage).toBeNull();
    const frozen = applyEnchantment(state.table[0], 'frozen', 'char-a', state.party[0], ctx);
    expect(frozen.damage).not.toBeNull();
    expect(frozen.damage!.total).toBe(4);
    expect(state.table[0].enchant).toBeNull(); // вход не мутирован
  });
});

// ─── AC-5: Ледяной отклоняется (окно не расходуется, RunState не изменён) ───

describe('classes-002 AC-5: заморозка/поджигание Ледяного и затопленного отклоняются', () => {
  test('Ледяной + ENCHANT frozen → reject русской причиной; RunState/iceCounter не изменены', () => {
    const ice = die('die-ice', 4, { type: 'ice', iceCounter: 3 });
    const state = acceptedMage([ice]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    assertReject(t, state);
    expect(t.state.table[0].iceCounter).toBe(3);
    expect(t.state.table[0].enchant).toBeNull();
    expect(t.state.battle!.enemy.hp).toBe(HP); // урон не нанесён
  });

  test('окно Мага при отклонении не расходуется: последующий ENCHANT/EVALUATE_ROLL легальны', () => {
    // Зачётная грань 5 у второй кости: после оценки 1 незачётная (Ледяной 4) →
    // точка выбора (story-004); при двух незачётных 4 был бы Дубль/сгорание.
    const state = acceptedMage([die('die-ice', 4, { type: 'ice', iceCounter: 3 }), die('die-0', 5)]);
    const rejected = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    assertReject(rejected, state);
    // Окно не израсходовано: наложение на допустимую кость проходит.
    const ok = reduce(rejected.state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(ok, rejected.state);
    expect(reduce(ok.state, { type: 'EVALUATE_ROLL' }).state.phase).toBe('choice');
  });

  test('Ледяной + ENCHANT burning (E20) → reject; счётчик бросков не меняется', () => {
    const ice = die('die-ice', 4, { type: 'ice', iceCounter: 2 });
    const state = acceptedMage([ice]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' });
    assertReject(t, state);
    expect(t.state.table[0].iceCounter).toBe(2);
  });

  test('затопленная кость (§8.4) → reject; состояние не изменено', () => {
    const flooded = die('die-swamp', 4, { flooded: true });
    const state = acceptedMage([flooded]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-swamp', enchant: 'frozen' });
    assertReject(t, state);
    expect(t.state.table[0].enchant).toBeNull();
  });

  test('кость вне стола → принятый no-op (журнал), стол не меняется (конвенция окна)', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-absent', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table).toBe(state.table);
    expect(t.state.battle!.enemy.hp).toBe(HP);
  });

  test('enchantRejection (прямой вызов): Ледяной frozen/burning и затопленный — причины, прочее null', () => {
    expect(enchantRejection(die('d', 4, { type: 'ice' }), 'frozen', null)).not.toBeNull();
    expect(enchantRejection(die('d', 4, { type: 'ice' }), 'burning', null)).not.toBeNull();
    expect(enchantRejection(die('d', 4, { flooded: true }), 'frozen', null)).not.toBeNull();
    expect(enchantRejection(die('d', 4), 'frozen', null)).toBeNull();
    expect(enchantRejection(die('d', 4, { type: 'ice' }), 'electrified', null)).toBeNull();
  });
});

// ─── Чистота и детерминизм переходов ENCHANT ───

describe('classes-002: чистота и детерминизм ENCHANT', () => {
  test('повторный вызов reduce(state,ENCHANT) → идентичный результат; вход не мутируется', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const snapshot = JSON.stringify(state);
    const action: Action = { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' };
    const t1 = reduce(state, action);
    const t2 = reduce(state, action);
    expect(t1).toEqual(t2);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  test('два прогона последовательности (наложение/замена/пропуск/оценка) идентичны', () => {
    const run = (): RunState => {
      let state = acceptedMage([die('die-0', 4), die('die-1', 2)]);
      state = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' }).state;
      state = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state;
      state = reduce(state, { type: 'ENCHANT', die: 'die-1', enchant: null }).state;
      state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
      return state;
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.rng).toEqual(b.rng); // ENCHANT не потребляет RNG
  });

  test('ENCHANT не продвигает RNG-потоки (world и playerRolls те же)', () => {
    const state = acceptedMage([die('die-0', 4)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(t.state.rng.world.state).toBe(state.rng.world.state);
    expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
  });
});

// ─── Мутационные проверки чувствительности (QA edge cases) ───

describe('classes-002: мутации нарушают инварианты (чувствительность проверок)', () => {
  test('мутация «ENCHANT вне окна проходит» → фазовый тест падает', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: "ENCHANT: ['accepted'],", to: "ENCHANT: ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost']," },
    ]);
    try {
      const state = { ...acceptedMage([die('die-0', 4)]), phase: 'roll' as Phase };
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант принимает ENCHANT вне окна — инвариант AC-1 нарушен.
      expect(t.rejected).toBeNull();
    } finally {
      cleanup();
    }
    const state = { ...acceptedMage([die('die-0', 4)]), phase: 'roll' as Phase };
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).rejected).not.toBeNull();
  });

  test('мутация «Оледенение не сразу (урон отложен)» → тест немедленного урона падает', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'if (damage !== null && state.battle !== null) {', to: 'if (false) {' },
    ]);
    try {
      const state = acceptedMage([die('die-0', 4)]);
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант не применяет урон при наложении — AC-2 (урон сразу) нарушен.
      expect(t.state.battle!.enemy.hp).toBe(HP);
      expect(instantEvents(t.state.journal)).toEqual([]);
    } finally {
      cleanup();
    }
    const state = acceptedMage([die('die-0', 4)]);
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state.battle!.enemy.hp).toBe(HP - 4);
  });

  test('мутация «два зачарования на кости» → тест ровно одного падает', async () => {
    const { mod, cleanup } = await loadEnchantmentMutant([
      {
        from: 'const enchanted: DieInstance = { ...die, enchant, enchantOwner: owner };',
        to: 'const enchanted: DieInstance = { ...die, enchant: [die.enchant, enchant], enchantOwner: owner };',
      },
    ]);
    try {
      const state = acceptedMage([die('die-0', 4, { enchant: 'burning', enchantOwner: 'char-a' })]);
      const result = mod.applyEnchantment(state.table[0], 'frozen', 'char-a', state.party[0], buildDamageContext(state));
      // Мутант хранит два зачарования — AC-3 (ровно одно) нарушен.
      expect(Array.isArray(result.die.enchant)).toBe(true);
    } finally {
      cleanup();
    }
    const state = acceptedMage([die('die-0', 4, { enchant: 'burning', enchantOwner: 'char-a' })]);
    const real = applyEnchantment(state.table[0], 'frozen', 'char-a', state.party[0], buildDamageContext(state));
    expect(Array.isArray(real.die.enchant)).toBe(false);
    expect(real.die.enchant).toBe('frozen');
  });

  test('мутация «массив зачарований» → тест скалярного поля падает', async () => {
    const { mod, cleanup } = await loadEnchantmentMutant([
      {
        from: 'const enchanted: DieInstance = { ...die, enchant, enchantOwner: owner };',
        to: 'const enchanted: DieInstance = { ...die, enchant: [enchant], enchantOwner: owner };',
      },
    ]);
    try {
      const state = acceptedMage([die('die-0', 4)]);
      const result = mod.applyEnchantment(state.table[0], 'frozen', 'char-a', state.party[0], buildDamageContext(state));
      // Мутант делает enchant массивом — AC-4 (скалярное поле) нарушен.
      expect(Array.isArray(result.die.enchant)).toBe(true);
    } finally {
      cleanup();
    }
    const state = acceptedMage([die('die-0', 4)]);
    const real = applyEnchantment(state.table[0], 'frozen', 'char-a', state.party[0], buildDamageContext(state));
    expect(Array.isArray(real.die.enchant)).toBe(false);
  });

  test('мутация «заморозка Ледяного проходит» → тест отказа падает', async () => {
    const { mod, cleanup } = await loadEnchantmentMutant([
      { from: "if (die.type === 'ice' && enchant === 'frozen') {", to: 'if (false) {' },
    ]);
    try {
      const ice = die('die-ice', 4, { type: 'ice', iceCounter: 3 });
      // Мутант пропускает заморозку Ледяного — AC-5 (запрет §6.3) нарушен.
      expect(mod.enchantRejection(ice, 'frozen', null)).toBeNull();
    } finally {
      cleanup();
    }
    const ice = die('die-ice', 4, { type: 'ice', iceCounter: 3 });
    expect(enchantRejection(ice, 'frozen', null)).not.toBeNull();
  });
});

// ─── Изоляция engine и запрет хардкода (ADR-0001/0008) ───

describe('classes-002: изоляция engine и data-driven числа', () => {
  test('enchantment.ts/reducer.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanIsolation(readFileSync(enchantmentPath, 'utf8'), 'classes/enchantment.ts')).toEqual([]);
    expect(scanIsolation(readFileSync(reducerPath, 'utf8'), 'core/reducer.ts')).toEqual([]);
  });

  test('enchantment.ts/reducer.ts — 0 хардкода игровых значений (ADR-0008)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(enchantmentPath, 'utf8'), 'src/engine/src/classes/enchantment.ts', gameValues)).toEqual([]);
    expect(scanHardcode(readFileSync(reducerPath, 'utf8'), 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
  });
});