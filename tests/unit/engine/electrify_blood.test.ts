import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import type { Journal } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createRngStreams } from '../../../src/engine/src/core/rng';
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
import { clearEnchantment } from '../../../src/engine/src/classes/enchantment';
import {
  bloodHealAmount,
  electrifyDamage,
  electrifyInstants,
  electrifyMagnitude,
} from '../../../src/engine/src/classes/electrify-blood';
import { buildDamageContext } from '../../../src/engine/src/damage/damage-context';
import { computeDamage, mageMultiplier } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  EnemyContext,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-005 (classes-enchantments): Электризация и Магия крови — резолв при
// ЗАПИСИ, цель E19. Канон design/RULES.md §6.3 (Электризация при ЗАПИСИ:
// урон = (сумма граней наэлектризованных) × (их количество), физический;
// Магия крови: цель выбирает Маг в конце хода, лечит выбранного персонажа на
// сумму граней окровавленных костей, мёртвого воскресить нельзя), §6.2
// (множитель к урону и лечению зачарований по enchantOwner, E19), §5/Q12
// (HP без потолка, мёртвые не воскрешаются), §4 (тип Электризации физический;
// Магия крови — лечение, тип не назначается). ADR-0002 (детерминированный
// reducer, reject referentially equal), ADR-0007 (Электризация — отдельный
// мгновенный эффект computeDamage без множителей банка). QA-кейсы story
// (AC-1..5). SCOPE: оркестрация RECORD (turn-machine-007) и окно конца хода
// (turn-machine-009) — соседние stories; здесь функции величины и обработчик
// BLOOD_MAGIC_TARGET. Все проверки детерминированы (фикстуры seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом
// (rmSync), конвенция mage_window/mage_multiplier.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const electrifyBloodPath = join(engineSrc, 'classes', 'electrify-blood.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const electrifyReportPath = 'src/engine/src/classes/electrify-blood.ts';

const SEED = 42;
const HP = registry.constants.max_character_hp;

// ─── Data-driven источники (ADR-0008: игровых литералов нет) ───

/** Шкала множителя Мага §6.2 из реестра (производная копия канона, CI-сверка). */
const MAGE_SCALE = registry.tables.mage_multiplier;

/** Базовый множитель уровня 0 (×1) — наименьший ключ шкалы, адресуется данными. */
const BASE_MULT = MAGE_SCALE[Math.min(...Object.keys(MAGE_SCALE).map(Number))];

/** Уровень Мага ×2 для QA-кейса AC-5 (адресуется шкалой реестра). */
const LEVEL_X2 = Number(Object.keys(MAGE_SCALE).find((k) => MAGE_SCALE[Number(k)] === 2));

/** Уровень Мага ×3 для проверок E19 (адресуется шкалой реестра). */
const LEVEL_X3 = Number(Object.keys(MAGE_SCALE).find((k) => MAGE_SCALE[Number(k)] === 3));

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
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
function character(id: string, cls: ClassId, level = 0, hp = HP): CharacterState {
  return { id, class: cls, level, hp, calculatedHp: HP, debuffs: [], inventory: [] };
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

/** Состояние точки выбора: Маг-владелец активен, стол/партия/бой заданы. */
function choiceState(
  table: readonly DieInstance[],
  party: readonly CharacterState[] = [character('char-a', 'mage', 0)],
  overrides: Partial<RunState> = {},
): RunState {
  return {
    ...makeState('choice'),
    active: party[0].id,
    initiative: party.map((p) => p.id),
    party,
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

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): Array<{ type: string; text: string; params?: Record<string, unknown> }> {
  const out: Array<{ type: string; text: string; params?: Record<string, unknown> }> = [];
  for (const seg of j.segments) for (const e of seg) out.push({ type: e.type, text: e.text, params: e.params });
  for (const e of j.tail) out.push({ type: e.type, text: e.text, params: e.params });
  return out;
}

/** Reject: тот же объект state, русская непустая причина, RNG/журнал/стол/партия не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before); // referentially equal
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.table).toBe(before.table);
  expect(t.state.party).toBe(before.party);
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ElectrifyBloodModule = {
  electrifyMagnitude: typeof electrifyMagnitude;
  electrifyInstants: typeof electrifyInstants;
  electrifyDamage: typeof electrifyDamage;
  bloodHealAmount: typeof bloodHealAmount;
};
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

/** Загружает мутант reducer.ts (зависимости .mjs рядом). Мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-electrify-blood-reducer-mutant-'));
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
 * Загружает мутант classes/electrify-blood.ts: runtime-зависимость compute-damage
 * (и транзитивный registry) стирается в .mjs рядом; типовые импорты core/state
 * стираются. Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadElectrifyBloodMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ElectrifyBloodModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-electrify-blood-mutant-'));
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
    let mutated = readFileSync(electrifyBloodPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в classes/electrify-blood.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'");
    const file = join(dir, 'electrify-blood-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as ElectrifyBloodModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: Электризация при ЗАПИСИ (Σ граней × count, physical, не после броска) ───

describe('classes-005 AC-1: Электризация резолвится при ЗАПИСИ — Σ граней × count, physical', () => {
  const twoDice = [
    die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }),
    die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
  ];

  test('2 наэлектризованные кости грани 3 и 4 → величина 7×2=14; эффект physical, отдельный мгновенный', () => {
    const party = [character('char-a', 'mage', 0)];
    expect(electrifyMagnitude(twoDice)).toBe(14);
    const effects = electrifyInstants(twoDice, party);
    expect(effects.length).toBe(1);
    expect(effects[0].source).toBe('electrified');
    expect(effects[0].amount).toBe(14);
    expect(effects[0].mageMultiplier).toBe(BASE_MULT);
    const r = electrifyDamage(twoDice, party, makeCtx());
    expect(r.instances.length).toBe(1);
    expect(r.instances[0].origin).toBe('instant');
    expect(r.instances[0].source).toBe('electrified');
    expect(r.instances[0].type).toBe('physical');
    expect(r.instances[0].amount).toBe(14);
    expect(r.total).toBe(14);
  });

  test('edge: 1 кость грань 5 → 5×1=5; пустой стол/нет наэлектризованных → 0, эффектов нет', () => {
    const one = [die('die-0', 5, { enchant: 'electrified', enchantOwner: 'char-a' })];
    expect(electrifyMagnitude(one)).toBe(5);
    expect(electrifyDamage(one, [character('char-a', 'mage', 0)], makeCtx()).total).toBe(5);
    expect(electrifyMagnitude([])).toBe(0);
    expect(electrifyMagnitude([die('die-0', 5)])).toBe(0);
    expect(electrifyInstants([], [])).toEqual([]);
    expect(electrifyDamage([], [], makeCtx()).total).toBe(0);
  });

  test('не после каждого броска: ROLL/ENTER_FACES не создают урона Электризации (HP врага не меняется)', () => {
    const state = choiceState(twoDice);
    const rolled = reduce({ ...state, phase: 'roll' }, { type: 'ROLL' });
    assertAccept(rolled, state);
    expect(rolled.state.battle!.enemy.hp).toBe(HP);
    expect(journalEvents(rolled.state.journal).some((e) => e.type === 'damage-instant')).toBe(false);
    // Каркасный RECORD (оркестрация резолва — turn-machine-007) тоже не наносит
    // урона здесь: величина поставляется функциями модуля, не броском.
    const recorded = reduce(state, { type: 'RECORD' });
    expect(recorded.state.battle!.enemy.hp).toBe(HP);
  });

  test('без множителей банка: прокачка/Пиво активного не умножают Электризацию', () => {
    const party = [character('char-a', 'mage', 0)];
    const upgrades: UpgradeLevels = { ...ZERO_UPGRADES, ones: LEVEL_X3, fives: LEVEL_X3 };
    const r = electrifyDamage(twoDice, party, makeCtx({
      upgrades,
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
    }));
    expect(r.total).toBe(14); // не ×3 прокачки и не ×2 Пива
  });

  test('защиты врага действуют: Призрачный фильтр обнуляет 14 < порога (этаж 1)', () => {
    const threshold = registry.tables.damage_multipliers.ghost_threshold_per_floor;
    expect(14).toBeLessThan(threshold);
    const r = electrifyDamage(twoDice, [character('char-a', 'mage', 0)], makeCtx({
      enemy: { ...NEUTRAL_ENEMY, hasGhostFilter: true },
    }));
    expect(r.instances[0].amount).toBe(0);
    expect(r.instances[0].zeroReason).toBe('ghost');
    expect(r.total).toBe(0);
  });

  test('чистота: electrifyMagnitude/electrifyInstants не мутируют вход; повторный вызов идентичен', () => {
    const party = [character('char-a', 'mage', 0)];
    const tableSnapshot = JSON.stringify(twoDice);
    const partySnapshot = JSON.stringify(party);
    const a = electrifyInstants(twoDice, party);
    const b = electrifyInstants(twoDice, party);
    expect(a).toEqual(b);
    expect(electrifyMagnitude(twoDice)).toBe(electrifyMagnitude(twoDice));
    expect(JSON.stringify(twoDice)).toBe(tableSnapshot);
    expect(JSON.stringify(party)).toBe(partySnapshot);
  });
});

// ─── AC-2: Магия крови — лечение живого, сумма граней, не урон ───

describe('classes-005 AC-2: Магия крови лечит выбранного живого персонажа (не урон)', () => {
  const bloodDice = [
    die('die-0', 2, { enchant: 'blood', enchantOwner: 'char-a' }),
    die('die-1', 4, { enchant: 'blood', enchantOwner: 'char-a' }),
  ];

  test('сумма граней 6, живой target HP 50 → BLOOD_MAGIC_TARGET: HP 56; фаза choice сохранена', () => {
    const target = character('char-b', 'knight', 0, 50);
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0), target]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
    assertAccept(t, state);
    expect(t.state.party.find((p) => p.id === 'char-b')!.hp).toBe(56);
    expect(t.state.phase).toBe('choice');
    const events = journalEvents(t.state.journal);
    expect(events[events.length - 1].type).toBe('BLOOD_MAGIC_TARGET');
    expect(events[events.length - 1].params).toEqual({ target: 'char-b', heal: 6 });
  });

  test('лечение без потолка (Q12): HP выше calculatedHp допустим — 100+6=106, клампинга нет', () => {
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0)]);
    expect(state.party[0].hp).toBe(HP);
    expect(state.party[0].calculatedHp).toBe(HP);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
    assertAccept(t, state);
    expect(t.state.party[0].hp).toBe(HP + 6);
    expect(t.state.party[0].hp).toBeGreaterThan(t.state.party[0].calculatedHp);
  });

  test('не урон: HP врага не меняется, событий урона нет; blood через computeDamage не создаёт экземпляр', () => {
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0)]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(HP);
    expect(journalEvents(t.state.journal).some((e) => e.type.startsWith('damage-'))).toBe(false);
    const r = computeDamage(makeCtx({ instant: [{ source: 'blood', amount: 6, mageMultiplier: BASE_MULT }] }));
    expect(r.instances).toEqual([]);
    expect(r.total).toBe(0);
  });

  test('нет окровавленных костей → лечение 0: действие принято, HP не меняется', () => {
    const state = choiceState([die('die-0', 5)], [character('char-a', 'mage', 0)]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
    assertAccept(t, state);
    expect(t.state.party[0].hp).toBe(HP);
    expect(bloodHealAmount([die('die-0', 5)], state.party)).toBe(0);
  });

  test('иммутабельность: лечится только цель; вход не мутируется; RNG/стол/бой не тронуты', () => {
    const other = character('char-c', 'knight', 0, 40);
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0), character('char-b', 'knight', 0, 50), other]);
    const snapshot = JSON.stringify(state);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
    assertAccept(t, state);
    expect(t.state.party.find((p) => p.id === 'char-a')!.hp).toBe(HP);
    expect(t.state.party.find((p) => p.id === 'char-c')!.hp).toBe(40);
    expect(t.state.table).toBe(state.table);
    expect(t.state.battle).toBe(state.battle);
    expect(t.state.rng).toBe(state.rng);
    expect(JSON.stringify(state)).toBe(snapshot);
    // Повторный вызов — идентичный результат (детерминизм).
    const t2 = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
    expect(t2).toEqual(t);
    expect(t2.state.journal.hash).toBe(t.state.journal.hash);
  });
});

// ─── AC-3: мёртвый отклоняется (E19, воскрешения нет) ───

describe('classes-005 AC-3: выбор мёртвого целью отклоняется с русской причиной (E19)', () => {
  const bloodDice = [die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-a' })];

  test('target HP 0 → reject «Магия крови не воскрешает мёртвого»; state referentially equal', () => {
    const dead = character('char-b', 'knight', 0, 0);
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0), dead]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
    assertReject(t, state);
    expect(t.rejected).toBe('Магия крови не воскрешает мёртвого');
    expect(t.state.party.find((p) => p.id === 'char-b')!.hp).toBe(0); // воскрешения нет
  });

  test('target HP отрицательный (−5) → тот же reject; state/RNG/журнал не меняются', () => {
    const dead = character('char-b', 'knight', 0, -5);
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0), dead]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
    assertReject(t, state);
    expect(t.rejected).toBe('Магия крови не воскрешает мёртвого');
  });

  test('цель вне партии → no-op (журнал): персонаж не создаётся, HP партии не меняется', () => {
    const state = choiceState(bloodDice, [character('char-a', 'mage', 0)]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-z' });
    assertAccept(t, state);
    expect(t.state.party).toEqual(state.party); // ссылка не создаёт персонажа
    expect(t.state.party.length).toBe(1);
    const events = journalEvents(t.state.journal);
    expect(events[events.length - 1].type).toBe('BLOOD_MAGIC_TARGET');
  });

  test('фазовый gate: BLOOD_MAGIC_TARGET вне фазы choice → reject (окно конца хода)', () => {
    const phases: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'node', 'lost'];
    for (const phase of phases) {
      const state = { ...choiceState(bloodDice), phase };
      const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
      assertReject(t, state);
    }
  });
});

// ─── AC-4: переброс снимает зачарование — кость не участвует ───

describe('classes-005 AC-4: переброшенная кость не участвует в Электризации/Магии крови', () => {
  test('переброс (clearEnchantment) снимает electrified: величина 14 → 4 (осталась одна кость)', () => {
    const table = [
      die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
    ];
    expect(electrifyMagnitude(table)).toBe(14);
    const rerolled = [clearEnchantment({ ...table[0], face: 2 }), table[1]];
    expect(rerolled[0].enchant).toBeNull();
    expect(rerolled[0].enchantOwner).toBeNull();
    expect(electrifyMagnitude(rerolled)).toBe(4); // 4×1, переброшенная не участвует
    expect(electrifyDamage(rerolled, [character('char-a', 'mage', 0)], makeCtx()).total).toBe(4);
  });

  test('переброс снимает blood: лечение 6 → 4; кость без зачарования не участвует', () => {
    const party = [character('char-a', 'mage', 0)];
    const table = [
      die('die-0', 2, { enchant: 'blood', enchantOwner: 'char-a' }),
      die('die-1', 4, { enchant: 'blood', enchantOwner: 'char-a' }),
    ];
    expect(bloodHealAmount(table, party)).toBe(6);
    const rerolled = [clearEnchantment({ ...table[0], face: 5 }), table[1]];
    expect(bloodHealAmount(rerolled, party)).toBe(4);
  });

  test('новое зачарование после переброса → кость снова участвует', () => {
    const party = [character('char-a', 'mage', 0)];
    const rerolled = clearEnchantment(die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }));
    expect(electrifyMagnitude([rerolled])).toBe(0);
    const reenchanted: DieInstance = { ...rerolled, enchant: 'electrified', enchantOwner: 'char-a' };
    expect(electrifyMagnitude([reenchanted])).toBe(3);
    const reblood: DieInstance = { ...rerolled, enchant: 'blood', enchantOwner: 'char-a' };
    expect(bloodHealAmount([reblood], party)).toBe(3);
  });

  test('reduce(BLOOD_MAGIC_TARGET) после переброса: лечение только по оставшимся окровавленным', () => {
    const table = [
      clearEnchantment(die('die-0', 2, { enchant: 'blood', enchantOwner: 'char-a' })),
      die('die-1', 4, { enchant: 'blood', enchantOwner: 'char-a' }),
    ];
    const state = choiceState(table, [character('char-a', 'mage', 0)]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
    assertAccept(t, state);
    expect(t.state.party[0].hp).toBe(HP + 4);
  });
});

// ─── AC-5: множитель Мага по enchantOwner; цель выбирает Маг-владелец (E19) ───

describe('classes-005 AC-5: множитель §6.2 по enchantOwner; повторные Маги — каждый свою цель', () => {
  test('Маг ур.2 (×2): Электризация сумма 7 count 2 → 14×2=28; лечение сумма 6 → 6×2=12', () => {
    const mage = character('char-a', 'mage', LEVEL_X2);
    const electrified = [
      die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
    ];
    expect(mageMultiplier(mage)).toBe(2);
    const r = electrifyDamage(electrified, [mage], makeCtx());
    expect(r.instances[0].base).toBe(28); // база = Σ×count × множитель Мага
    expect(r.instances[0].amount).toBe(28);
    expect(r.instances[0].type).toBe('physical');
    const blood = [
      die('die-2', 2, { enchant: 'blood', enchantOwner: 'char-a' }),
      die('die-3', 4, { enchant: 'blood', enchantOwner: 'char-a' }),
    ];
    expect(bloodHealAmount(blood, [mage])).toBe(12);
    const state = choiceState(blood, [mage]);
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
    assertAccept(t, state);
    expect(t.state.party[0].hp).toBe(HP + 12);
  });

  test('множитель по enchantOwner, не по активному: кости Мага ур.2, ход Рыцаря → ×2', () => {
    const mage = character('char-b', 'mage', LEVEL_X2);
    const knight = character('char-a', 'knight', 0);
    const blood = [die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-b' })];
    const state = choiceState(blood, [knight, mage], { active: 'char-a' });
    expect(mageMultiplier(knight)).toBe(BASE_MULT); // активный не-Маг — не источник множителя
    const t = reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
    assertAccept(t, state);
    expect(t.state.party.find((p) => p.id === 'char-a')!.hp).toBe(HP + 12); // 6×2 (char-b), не 6×1
    const electrified = [die('die-1', 6, { enchant: 'electrified', enchantOwner: 'char-b' })];
    expect(electrifyDamage(electrified, [knight, mage], makeCtx()).total).toBe(12);
  });

  test('повторные Маги E19: каждый выбирает свою цель; лечение по своим окровавленным костям', () => {
    const mageA = character('char-a', 'mage', LEVEL_X2);
    const mageB = character('char-b', 'mage', LEVEL_X3);
    const table = [
      die('die-0', 3, { enchant: 'blood', enchantOwner: 'char-a' }),
      die('die-1', 2, { enchant: 'blood', enchantOwner: 'char-b' }),
    ];
    // Ход Мага A: цель — Рыцарь char-c (HP 50). Лечение 3×2 + 2×3 = 12.
    const knight = character('char-c', 'knight', 0, 50);
    const stateA = choiceState(table, [mageA, mageB, knight], { active: 'char-a' });
    const tA = reduce(stateA, { type: 'BLOOD_MAGIC_TARGET', target: 'char-c' });
    assertAccept(tA, stateA);
    expect(tA.state.party.find((p) => p.id === 'char-c')!.hp).toBe(62);
    // Ход Мага B: своя цель — он сам. Величина та же (все окровавленные кости стола).
    const stateB = { ...tA.state, active: 'char-b' };
    const tB = reduce(stateB, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
    assertAccept(tB, stateB);
    expect(tB.state.party.find((p) => p.id === 'char-b')!.hp).toBe(HP + 12);
    expect(tB.state.party.find((p) => p.id === 'char-c')!.hp).toBe(62); // цель A не перелечена
  });

  test('Электризация повторных Магов: вклад каждой кости × свой множитель владельца', () => {
    const mageA = character('char-a', 'mage', LEVEL_X2);
    const mageB = character('char-b', 'mage', LEVEL_X3);
    const table = [
      die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-b' }),
    ];
    // Каноническая величина Σ×count = 7×2 = 14; множители по владельцам:
    // вклад char-a 3×2=6 ×2 = 12; вклад char-b 4×2=8 ×3 = 24; итого 36.
    expect(electrifyMagnitude(table)).toBe(14);
    const effects = electrifyInstants(table, [mageA, mageB]);
    expect(effects.length).toBe(2);
    expect(effects[0]).toEqual({ source: 'electrified', amount: 6, mageMultiplier: 2 });
    expect(effects[1]).toEqual({ source: 'electrified', amount: 8, mageMultiplier: 3 });
    expect(electrifyDamage(table, [mageA, mageB], makeCtx()).total).toBe(36);
  });

  test('владелец вне партии/не-Маг → базовый ×1 (контракт mageMultiplier, значение не выдумывается)', () => {
    const blood = [die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-z' })];
    expect(bloodHealAmount(blood, [character('char-a', 'mage', LEVEL_X2)])).toBe(6);
    const knightOwner = [character('char-k', 'knight', LEVEL_X3)];
    const bloodK = [die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-k' })];
    expect(bloodHealAmount(bloodK, knightOwner)).toBe(6);
  });
});

// ─── Мутационные проверки чувствительности (с откатом os.tmpdir) ───

describe('classes-005: мутационная чувствительность (мутанты во временных копиях, откат rmSync)', () => {
  test('мутация «Магия крови воскрешает мёртвого» → AC-3 падает', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'if (target.hp <= 0) {', to: 'if (false) {' },
    ]);
    try {
      const dead = character('char-b', 'knight', 0, 0);
      const state = choiceState([die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-a' })], [character('char-a', 'mage', 0), dead]);
      const t = mod.reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' });
      // Мутант принимает мёртвого и лечит (воскрешение) — инвариант E19 нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state.party.find((p) => p.id === 'char-b')!.hp).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
    // Реальный reducer отклоняет мёртвого.
    const dead = character('char-b', 'knight', 0, 0);
    const state = choiceState([die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-a' })], [character('char-a', 'mage', 0), dead]);
    expect(reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-b' }).rejected).toBe('Магия крови не воскрешает мёртвого');
  });

  test('мутация «лечение с потолком calculatedHp» → AC-2 (HP без потолка) падает', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: '{ ...p, hp: p.hp + heal }', to: '{ ...p, hp: Math.min(p.calculatedHp, p.hp + heal) }' },
    ]);
    try {
      const blood = [
        die('die-0', 2, { enchant: 'blood', enchantOwner: 'char-a' }),
        die('die-1', 4, { enchant: 'blood', enchantOwner: 'char-a' }),
      ];
      const state = choiceState(blood, [character('char-a', 'mage', 0)]);
      const t = mod.reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' });
      expect(t.rejected).toBeNull();
      // Мутант клампит HP базой — лечение выше calculatedHp невозможно (Q12 нарушен).
      expect(t.state.party[0].hp).toBe(HP);
      expect(t.state.party[0].hp).not.toBeGreaterThan(t.state.party[0].calculatedHp);
    } finally {
      cleanup();
    }
    // Реальный reducer лечит без потолка.
    const blood = [
      die('die-0', 2, { enchant: 'blood', enchantOwner: 'char-a' }),
      die('die-1', 4, { enchant: 'blood', enchantOwner: 'char-a' }),
    ];
    const state = choiceState(blood, [character('char-a', 'mage', 0)]);
    expect(reduce(state, { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' }).state.party[0].hp).toBe(HP + 6);
  });

  test('мутация «Электризация резолвится после броска» → AC-1 (не после броска) падает', async () => {
    // Мутант: каркасный ROLL наносит урон Электризации сразу (резолв после броска).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: "import { bloodHealAmount } from '../classes/electrify-blood';",
        to: "import { bloodHealAmount, electrifyMagnitude } from '../classes/electrify-blood';",
      },
      {
        from: 'const rolled = applyVirtualRoll(state);',
        to: 'const rolled = applyVirtualRoll(state);\n      const __electrify = electrifyMagnitude(rolled.table);\n      if (rolled.battle !== null) { rolled.battle = { ...rolled.battle, enemy: { ...rolled.battle.enemy, hp: rolled.battle.enemy.hp - __electrify } }; }',
      },
    ]);
    try {
      const table = [
        die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }),
        die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
      ];
      const state = { ...choiceState(table), phase: 'roll' as Phase };
      const t = mod.reduce(state, { type: 'ROLL' });
      expect(t.rejected).toBeNull();
      // Мутант нанёс урон Электризации при броске — триггер ЗАПИСИ нарушен.
      expect(t.state.battle!.enemy.hp).toBeLessThan(HP);
    } finally {
      cleanup();
    }
    // Реальный reducer при броске урона Электризации не наносит.
    const table = [
      die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
    ];
    const state = { ...choiceState(table), phase: 'roll' as Phase };
    expect(reduce(state, { type: 'ROLL' }).state.battle!.enemy.hp).toBe(HP);
  });

  test('мутация «множитель не по enchantOwner (по активному ходу)» → AC-5 падает', async () => {
    const { mod, cleanup } = await loadElectrifyBloodMutant([
      { from: 'party.find((p) => p.id === die.enchantOwner) ?? null', to: 'party[0] ?? null' },
    ]);
    try {
      const mage = character('char-b', 'mage', LEVEL_X2);
      const knight = character('char-a', 'knight', 0);
      const blood = [die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-b' })];
      // Активный — Рыцарь (первый в партии); владелец зачарования — Маг ур.2.
      const amount = mod.bloodHealAmount(blood, [knight, mage]);
      // Мутант берёт множитель активного (×1) вместо владельца (×2).
      expect(amount).toBe(6);
      expect(amount).not.toBe(12);
    } finally {
      cleanup();
    }
    // Реальный модуль читает множитель по enchantOwner.
    const mage = character('char-b', 'mage', LEVEL_X2);
    const knight = character('char-a', 'knight', 0);
    const blood = [die('die-0', 6, { enchant: 'blood', enchantOwner: 'char-b' })];
    expect(bloodHealAmount(blood, [knight, mage])).toBe(12);
  });

  test('мутация «переброшенная кость участвует» → AC-4 падает', async () => {
    // Мутант: фильтр зачарования снят — считаются все кости стола.
    const { mod, cleanup } = await loadElectrifyBloodMutant([
      { from: "if (die.enchant !== 'electrified') continue;", to: 'if (false) continue;' },
    ]);
    try {
      const table = [
        clearEnchantment(die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' })),
        die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
      ];
      // Мутант включает переброшенную кость: (3+4)×2=14 вместо 4×1=4.
      expect(mod.electrifyMagnitude(table)).toBe(14);
      expect(mod.electrifyMagnitude(table)).not.toBe(4);
    } finally {
      cleanup();
    }
    // Реальный модуль исключает кость без зачарования.
    const table = [
      clearEnchantment(die('die-0', 3, { enchant: 'electrified', enchantOwner: 'char-a' })),
      die('die-1', 4, { enchant: 'electrified', enchantOwner: 'char-a' }),
    ];
    expect(electrifyMagnitude(table)).toBe(4);
  });
});

// ─── Изоляция и data-driven (ADR-0001/0008) ───

describe('classes-005: изоляция engine и отсутствие хардкода игровых значений', () => {
  test('electrify-blood.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanIsolation(readFileSync(electrifyBloodPath, 'utf8'), 'classes/electrify-blood.ts')).toEqual([]);
  });

  test('electrify-blood.ts — 0 хардкода игровых значений (ADR-0008)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanSource(readFileSync(electrifyBloodPath, 'utf8'), electrifyReportPath, gameValues)).toEqual([]);
  });

  test('множитель адресуется mageMultiplier (реестр), величина — грани состояния; локальных коэффициентов нет', () => {
    const source = readFileSync(electrifyBloodPath, 'utf8');
    expect(source).toContain('mageMultiplier(owner)');
    expect(source).toContain("import { computeDamage, mageMultiplier } from '../damage/compute-damage'");
    // Литералы шкалы (§6.2 ×1.5 и т.п.) в коде отсутствуют; упоминания в
    // комментариях не считаются — скан хардкода выше проверяет код.
    expect(source).not.toMatch(/=\s*1\.5|\*\s*1\.5/);
    expect(source).not.toContain('mage_multiplier['); // шкала — через mageMultiplier, не вторая копия
  });
});
