import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  DieInstance,
  Face,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import type { Journal } from '../../../src/engine/src/core/journal';
import { enchantRejection } from '../../../src/engine/src/classes/enchantment';
import { registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource as scanHardcode } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-006 (classes-enchantments): Ледяной и Айсберг — запреты и тушение.
// Канон design/RULES.md §6.3 (Ледяной нельзя заморозить/поджечь, E20: счётчик
// бросков не меняется), §8.4 (Айсберг E7: горящие кубики тухнут сразу же после
// наложения Оледенения; Поджигание в Айсберге не срабатывает), §12 (счётчик
// Ледяного — iceCounter; таяние/Вулкан — Feature dice-types, здесь только
// инвариант «отклонение не меняет счётчик»). ADR-0002 (чистый reducer, reject
// referentially equal, русская причина), ADR-0008 (data-driven, игровых
// литералов нет). QA-кейсы story (AC-1..4).
//
// SCOPE: окно ENCHANT/наложение/замена (story-002), тик Поджигания (story-004),
// сброс стола RECORD/конец боя (story-007), счётчик 3/таяние/Вулкан (Feature
// dice-types), д6 урона холодом Айсберга в начале хода (Feature run) — соседние
// stories; здесь gate запретов Ледяного/Айсберга и тушение при наложении
// Оледенения. Все проверки детерминированы (фикстуры seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом
// (rmSync), конвенция mage_window/burn_tick/electrify_blood.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const enchantmentPath = join(engineSrc, 'classes', 'enchantment.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const enchantmentReportPath = 'src/engine/src/classes/enchantment.ts';

const SEED = 42;
const HP = registry.constants.max_character_hp;

/** Счётчик Ледяного полного ресурса (QA AC-1: 3; §12 — Feature dice-types). */
const ICE_COUNTER_FULL = 3;

/** Счётчик Ледяного после одного списания (QA AC-2: 2). */
const ICE_COUNTER_PARTIAL = 2;

/** Грань кости цели Оледенения (QA-фикстура; величина урона = грань). */
const FACE_TARGET = 4;

/** Грань горящей кости A (QA AC-3). */
const FACE_BURN_A = 3;

/** Грань горящей кости B (QA AC-3). */
const FACE_BURN_B = 5;

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (конвенция mage_window/burn_tick). */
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

/** Ледяной кубик с заданным счётчиком бросков (§12). */
function iceDie(id: string, face: Face, iceCounter: number): DieInstance {
  return die(id, face, { type: 'ice', iceCounter });
}

/** Горящая кость стола (enchant burning, Маг-владелец char-a). */
function burning(id: string, face: Face): DieInstance {
  return die(id, face, { enchant: 'burning', enchantOwner: 'char-a' });
}

/** Персонаж партии (HP — реестр max_character_hp; инвентарь/debuffs пусты). */
function character(id: string, cls: 'knight' | 'mage'): CharacterState {
  return { id, class: cls, level: 0, hp: HP, calculatedHp: HP, debuffs: [], inventory: [] };
}

/** Состояние боя в заданной локации; заряды не израсходованы. */
function battle(location: BattleState['location'] = 'glade'): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: HP, maxHp: HP, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Состояние окна 'accepted' с активным Магом char-a и боем в заданной локации.
 * Партия — один Маг char-a; стол задаётся явно. Переопределения меняют поля.
 */
function acceptedMage(
  table: readonly DieInstance[],
  location: BattleState['location'] = 'glade',
  overrides: Partial<RunState> = {},
): RunState {
  return {
    ...makeState('accepted'),
    active: 'char-a',
    initiative: ['char-a'],
    party: [character('char-a', 'mage')],
    battle: battle(location),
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

/** Мгновенные события урона журнала (damage-instant). */
function instantEvents(j: Journal): Array<{ type: string; text: string; params?: Record<string, unknown> }> {
  return journalEvents(j).filter((e) => e.type === 'damage-instant');
}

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

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };

/** Зависимости мутанта reducer: имя .mjs → продуктовый файл engine (как mage_window/burn_tick). */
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

/** Переписывает относительные спецификаторы на соседние .mjs-копии (как mage_window/burn_tick). */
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

/**
 * Загружает мутант reducer.ts (зависимости .mjs рядом). Мутация обязана найтись.
 * enchantmentReplacements — опциональная мутация зависимости classes/enchantment
 * (gate проверяется через reduce: мутант enchantment подставляется в граф reducer).
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
  enchantmentReplacements: ReadonlyArray<{ from: string; to: string }> = [],
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-ice-iceberg-reducer-mutant-'));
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
      let depSource = readFileSync(f, 'utf8');
      if (name === 'enchantment') {
        for (const { from, to } of enchantmentReplacements) {
          if (!depSource.includes(from)) throw new Error(`Мутация не найдена в classes/enchantment.ts: ${from}`);
          depSource = depSource.replace(from, to);
        }
      }
      writeFileSync(f, rewriteSpecifiers(depSource), 'utf8');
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


// ─── AC-1: заморозка Ледяного отклоняется (счётчик/окно не меняются) ───

describe('classes-006 AC-1: заморозка Ледяного отклоняется — RunState/iceCounter/окно не изменены', () => {
  test('Ледяной iceCounter=3 + ENCHANT frozen → reject русской причиной; счётчик/кость/HP не изменены', () => {
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    assertReject(t, state);
    expect(t.state.table[0].iceCounter).toBe(ICE_COUNTER_FULL);
    expect(t.state.table[0].enchant).toBeNull();
    expect(t.state.table[0].enchantOwner).toBeNull();
    expect(t.state.battle!.enemy.hp).toBe(HP); // мгновенный урон не нанесён
    expect(instantEvents(t.state.journal)).toEqual([]);
  });

  test('окно Мага при отклонении не расходуется: последующий ENCHANT/EVALUATE_ROLL легальны', () => {
    // Зачётная грань 5 у второй кости: после оценки 1 незачётная (Ледяной 4) →
    // точка выбора (story-004); при двух незачётных 4 был бы Дубль/сгорание.
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL), die('die-0', 5)]);
    const rejected = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    assertReject(rejected, state);
    const ok = reduce(rejected.state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(ok, rejected.state);
    expect(ok.state.table[1].enchant).toBe('frozen');
    expect(reduce(ok.state, { type: 'EVALUATE_ROLL' }).state.phase).toBe('choice');
  });

  test('enchantRejection (прямой вызов): Ледяной frozen — русская причина; прочие зачарования Ледяного допустимы', () => {
    const ice = iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL);
    const reason = enchantRejection(ice, 'frozen', null);
    expect(reason).not.toBeNull();
    expect(/[а-яё]/i.test(reason as string)).toBe(true);
    expect(enchantRejection(ice, 'electrified', null)).toBeNull();
    expect(enchantRejection(ice, 'blood', null)).toBeNull();
  });
});

// ─── AC-2: поджигание Ледяного отклоняется (E20, счётчик не меняется) ───

describe('classes-006 AC-2: поджигание Ледяного отклоняется (E20) — счётчик/окно не изменены', () => {
  test('Ледяной iceCounter=2 + ENCHANT burning → reject; iceCounter=2 не изменился', () => {
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_PARTIAL)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' });
    assertReject(t, state);
    expect(t.state.table[0].iceCounter).toBe(ICE_COUNTER_PARTIAL);
    expect(t.state.table[0].enchant).toBeNull();
    expect(t.state.battle!.enemy.hp).toBe(HP);
  });

  test('окно Мага при отклонении Поджигания не расходуется: последующий ENCHANT легален', () => {
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_PARTIAL), die('die-0', FACE_TARGET)]);
    const rejected = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' });
    assertReject(rejected, state);
    const ok = reduce(rejected.state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' });
    assertAccept(ok, rejected.state);
    expect(ok.state.table[1].enchant).toBe('burning');
  });

  test('запрет не зависит от локации: Ледяной burning отклоняется и в Айсберге, и вне боя', () => {
    for (const overrides of [{ battle: battle('iceberg') }, { battle: null }]) {
      const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_PARTIAL)], 'glade', overrides);
      const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' });
      assertReject(t, state);
      expect(t.state.table[0].iceCounter).toBe(ICE_COUNTER_PARTIAL);
    }
  });

  test('enchantRejection (прямой вызов): Ледяной burning — русская причина (E20)', () => {
    const reason = enchantRejection(iceDie('die-ice', FACE_TARGET, ICE_COUNTER_PARTIAL), 'burning', null);
    expect(reason).not.toBeNull();
    expect(/[а-яё]/i.test(reason as string)).toBe(true);
  });
});

// ─── AC-3: Айсберг (E7) — Оледенение тушит сразу; Поджигание не срабатывает ───

describe('classes-006 AC-3: Айсберг E7 — Оледенение тушит горящие сразу; Поджигание не срабатывает', () => {
  test('iceberg + ENCHANT frozen → все горящие кости стола тухнут сразу (burning → null)', () => {
    const state = acceptedMage(
      [die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A), burning('die-b', FACE_BURN_B)],
      'iceberg',
    );
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('frozen'); // цель оледенена
    expect(t.state.table[1].enchant).toBeNull(); // горящие потушены сразу
    expect(t.state.table[1].enchantOwner).toBeNull();
    expect(t.state.table[2].enchant).toBeNull();
    expect(t.state.table[2].enchantOwner).toBeNull();
    expect(t.state.table[1].face).toBe(FACE_BURN_A); // грань/id сохранены
    expect(t.state.table[1].id).toBe('die-a');
    // Мгновенный урон Оледенения цели применён (грань, холод); тушение урона не создаёт.
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - FACE_TARGET);
    const inst = instantEvents(t.state.journal);
    expect(inst.length).toBe(1);
    expect(inst[0].params).toMatchObject({ source: 'frozen' });
  });

  test('iceberg: горящая цель Оледенения заменяется (burning → frozen), прочие горящие тухнут', () => {
    const state = acceptedMage([burning('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'iceberg');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('frozen');
    expect(t.state.table[1].enchant).toBeNull();
  });

  test('iceberg + ENCHANT burning → reject (не срабатывает); state referentially equal, окно не расходовано', () => {
    const state = acceptedMage([die('die-0', FACE_TARGET)], 'iceberg');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' });
    assertReject(t, state);
    expect(t.state.table[0].enchant).toBeNull();
    // Окно не израсходовано: Оледенение в Айсберге после отказа легально.
    const ok = reduce(t.state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(ok, t.state);
    expect(ok.state.table[0].enchant).toBe('frozen');
  });

  test('Оледенение вне Айсберга не тушит другие кости (glade): горящие остаются', () => {
    const state = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'glade');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[1].enchant).toBe('burning');
    expect(t.state.table[1]).toBe(state.table[1]); // незатронутая кость — та же ссылка
  });

  test('прочие зачарования в Айсберге не тушат: electrified оставляет горящие; burning вне Айсберга легален', () => {
    const electrified = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'iceberg');
    const te = reduce(electrified, { type: 'ENCHANT', die: 'die-0', enchant: 'electrified' });
    assertAccept(te, electrified);
    expect(te.state.table[1].enchant).toBe('burning'); // тушит только Оледенение (E7)

    const glade = acceptedMage([die('die-0', FACE_TARGET)], 'glade');
    const tg = reduce(glade, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' });
    assertAccept(tg, glade);
    expect(tg.state.table[0].enchant).toBe('burning');
  });

  test('enchantRejection (прямой вызов): burning в iceberg — причина; frozen в iceberg и burning вне — null', () => {
    expect(enchantRejection(die('d', FACE_TARGET), 'burning', 'iceberg')).not.toBeNull();
    expect(enchantRejection(die('d', FACE_TARGET), 'frozen', 'iceberg')).toBeNull();
    expect(enchantRejection(die('d', FACE_TARGET), 'burning', 'glade')).toBeNull();
    expect(enchantRejection(die('d', FACE_TARGET), 'burning', null)).toBeNull();
  });
});

// ─── AC-4: reject без изменений (referentially equal, RNG/журнал, русские причины) ───

describe('classes-006 AC-4: отклонения не меняют state/RNG/журнал; причины русские', () => {
  test('несколько отклонений подряд (Ледяной frozen/burning, Айсберг burning) — state тот же объект', () => {
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL), die('die-0', FACE_TARGET)], 'iceberg');
    const actions: Action[] = [
      { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' },
      { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' },
      { type: 'ENCHANT', die: 'die-0', enchant: 'burning' },
    ];
    let current = state;
    for (const action of actions) {
      const t = reduce(current, action);
      assertReject(t, current);
      expect(t.state).toBe(state); // все отказы возвращают исходный объект
      current = t.state;
    }
    expect(current.table[0].iceCounter).toBe(ICE_COUNTER_FULL);
  });

  test('отклонение не продвигает RNG-потоки и не журналируется (журнал тот же объект)', () => {
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)], 'iceberg');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    assertReject(t, state);
    expect(t.state.rng.world.state).toBe(state.rng.world.state);
    expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
    expect(journalEvents(t.state.journal)).toEqual(journalEvents(state.journal));
  });

  test('потушенные кости сохраняют прочие поля; вход не мутирован; JSON round-trip без потерь', () => {
    const state = acceptedMage(
      [die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A), iceDie('die-ice', FACE_BURN_B, ICE_COUNTER_FULL)],
      'iceberg',
    );
    const snapshot = JSON.stringify(state);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(JSON.stringify(state)).toBe(snapshot); // вход не мутирован
    expect(t.state.table[2]).toBe(state.table[2]); // Ледяной не тронут тушением
    expect(t.state.table[2].iceCounter).toBe(ICE_COUNTER_FULL);
    const roundTripped = JSON.parse(JSON.stringify(t.state)) as RunState;
    expect(roundTripped).toEqual(t.state);
  });
});

// ─── Чистота и детерминизм переходов (ADR-0002) ───

describe('classes-006: чистота и детерминизм gate/тушения (ADR-0002)', () => {
  test('повторный вызов reduce(state,ENCHANT) → идентичный результат; журнал/hash совпадают', () => {
    const state = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'iceberg');
    const action: Action = { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' };
    const t1 = reduce(state, action);
    const t2 = reduce(state, action);
    expect(t1).toEqual(t2);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
  });

  test('два прогона последовательности (отказ Ледяного → тушение Айсбергом → отказ burning) идентичны', () => {
    const run = (): RunState => {
      let state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL), die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'iceberg');
      state = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' }).state;
      state = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state;
      state = reduce(state, { type: 'ENCHANT', die: 'die-a', enchant: 'burning' }).state;
      return state;
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.rng).toEqual(b.rng); // ENCHANT не потребляет RNG
  });
});

// ─── Изоляция/hardcode guard модулей (ADR-0001/0008) ───

describe('classes-006: изоляция engine и запрет хардкода (ADR-0001/0008)', () => {
  test('enchantment.ts — 0 нарушений изоляции engine (нет Math.random/Date.now/DOM/сторонних импортов)', () => {
    expect(scanIsolation(readFileSync(enchantmentPath, 'utf8'), enchantmentReportPath)).toEqual([]);
  });

  test('enchantment.ts — 0 хардкода игровых значений (запреты по типам/локации, литералов нет)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(enchantmentPath, 'utf8'), enchantmentReportPath, gameValues)).toEqual([]);
  });

  test('reducer.ts — 0 нарушений изоляции engine и 0 хардкода игровых значений', () => {
    const source = readFileSync(reducerPath, 'utf8');
    expect(scanIsolation(source, 'src/engine/src/core/reducer.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(source, 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
  });
});

// ─── Мутационные проверки чувствительности (os.tmpdir, откат rmSync) ───

describe('classes-006: мутационные проверки чувствительности (QA edge cases)', () => {
  test('мутация «заморозка Ледяного проходит» → тест отказа падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([], [
      { from: "if (die.type === 'ice' && enchant === 'frozen') {", to: 'if (false) {' },
    ]);
    try {
      const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
      // Мутант пропускает заморозку Ледяного — AC-1 (запрет §6.3) нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state.table[0].enchant).toBe('frozen');
    } finally {
      cleanup();
    }
    // Откат: реальный reducer отклоняет заморозку Ледяного (AC-1 зелёный).
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
    expect(reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' }).rejected).not.toBeNull();
  });

  test('мутация «поджигание Ледяного проходит» → тест отказа падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([], [
      { from: "if (die.type === 'ice' && enchant === 'burning') {", to: 'if (false) {' },
    ]);
    try {
      const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_PARTIAL)]);
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' });
      // Мутант пропускает поджигание Ледяного — AC-2 (запрет E20) нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state.table[0].enchant).toBe('burning');
    } finally {
      cleanup();
    }
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_PARTIAL)]);
    expect(reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'burning' }).rejected).not.toBeNull();
  });

  test('мутация «Айсберг не тушит» → тест немедленного тушения падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: "const extinguish = action.enchant === 'frozen' && state.battle?.location === 'iceberg';", to: 'const extinguish = false;' },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'iceberg');
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант не тушит горящие при Оледенении в Айсберге — AC-3 (E7) нарушен.
      expect(t.state.table[1].enchant).toBe('burning');
    } finally {
      cleanup();
    }
    const state = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'iceberg');
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state.table[1].enchant).toBeNull();
  });

  test('мутация «счётчик меняется при отклонении» → тест неизменности iceCounter падает; откат чист', async () => {
    // Мутант: ветка отказа ENCHANT списывает 1 бросок Ледяного (нарушение E20).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  if (reason !== null) {\n    return { state, rejected: reason };\n  }',
        to: "  if (reason !== null) {\n    return { state: { ...state, table: state.table.map((d) => d.id === target.id ? { ...d, iceCounter: d.iceCounter - 1 } : d) }, rejected: reason };\n  }",
      },
    ]);
    try {
      const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
      // Мутант меняет счётчик при отклонении — AC-1/AC-2 (E20) нарушены.
      expect(t.rejected).not.toBeNull();
      expect(t.state.table[0].iceCounter).toBe(ICE_COUNTER_FULL - 1);
      expect(t.state).not.toBe(state);
    } finally {
      cleanup();
    }
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    expect(t.state.table[0].iceCounter).toBe(ICE_COUNTER_FULL);
    expect(t.state).toBe(state);
  });

  test('мутация «Поджигание в Айсберге срабатывает» → тест отказа падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([], [
      { from: "if (enchant === 'burning' && location === 'iceberg') {", to: 'if (false) {' },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE_TARGET)], 'iceberg');
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' });
      // Мутант принимает Поджигание в Айсберге — AC-3 (E7) нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state.table[0].enchant).toBe('burning');
    } finally {
      cleanup();
    }
    const state = acceptedMage([die('die-0', FACE_TARGET)], 'iceberg');
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'burning' }).rejected).not.toBeNull();
  });

  test('мутация «тушение вне Айсберга» → тест «вне Айсберга не тушит» падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: "const extinguish = action.enchant === 'frozen' && state.battle?.location === 'iceberg';", to: "const extinguish = action.enchant === 'frozen';" },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'glade');
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант тушит вне Айсберга — AC-3 (тушение только в Айсберге) нарушен.
      expect(t.state.table[1].enchant).toBeNull();
    } finally {
      cleanup();
    }
    const state = acceptedMage([die('die-0', FACE_TARGET), burning('die-a', FACE_BURN_A)], 'glade');
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state.table[1].enchant).toBe('burning');
  });

  test('мутация «логировать reject» → тест неизменности журнала падает; откат чист', async () => {
    // Мутант: ветка отказа ENCHANT дописывает событие в журнал (нарушение AC-4).
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  if (reason !== null) {\n    return { state, rejected: reason };\n  }',
        to: "  if (reason !== null) {\n    return { state: { ...state, journal: appendEvent(state.journal, { type: action.type, text: reason }) }, rejected: reason };\n  }",
      },
    ]);
    try {
      const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
      // Мутант журналирует отказ — AC-4 (журнал не меняется) нарушен.
      expect(t.state.journal).not.toBe(state.journal);
      expect(t.state.journal.length).toBeGreaterThan(state.journal.length);
    } finally {
      cleanup();
    }
    const state = acceptedMage([iceDie('die-ice', FACE_TARGET, ICE_COUNTER_FULL)]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-ice', enchant: 'frozen' });
    expect(t.state.journal).toBe(state.journal);
  });
});
