import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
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
import { applyEnchantment, clearEnchantment } from '../../../src/engine/src/classes/enchantment';
import { burnInstants, burnMagnitude, tickBurn } from '../../../src/engine/src/classes/burn';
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

// Story-004 (classes-enchantments): Поджигание — тик после каждого броска R8,
// снятие Оледенения. Канон design/RULES.md §6.3 (Поджигание: в конце каждого
// броска, пока горящая кость не переброшена; урон = Σ граней горящих, огонь;
// снимает Оледенение — поджигание оледеневшей кости превращает её в обычную;
// [ДОПУЩЕНИЕ] ровно одно зачарование, повторное наложение заменяет) и §4 (тип
// Поджигания огонь). R8 (docs/OPEN_QUESTIONS.md): тик после каждого броска
// приоритетнее устаревших §3.7 шаг 1 / §3.8 («в конце хода») — второго тика нет;
// тик в конце раунда не допускается. ADR-0007 (суб-порядок §3.2 шаг 5 после
// Рыцаря; Поджигание — отдельный мгновенный эффект computeDamage без множителей
// банка; множитель Мага по enchantOwner), ADR-0002 (чистота/детерминизм),
// ADR-0008 (data-driven, игровых литералов нет). QA-кейсы story (AC-1..5).
//
// SCOPE: оркестрация EVALUATE_ROLL/endTurnChain (turn-machine-004/009), переход
// при RECORD (story-007), наложение/замена/переброс (story-002), множитель Мага
// (story-003) — соседние stories; здесь функции величины/тика tickBurn и их
// контракты. Снятие Оледенения при поджигании оледеневшей реализовано заменой
// (story-002 applyEnchantment, скалярное одно зачарование §6.3): горящая кость не
// может одновременно быть оледеневшей; тик не снимает Поджигание (R8 «пока не
// переброшена»). Все проверки детерминированы (фикстуры seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом
// (rmSync), конвенция mage_window/mage_multiplier/electrify_blood.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const burnPath = join(engineSrc, 'classes', 'burn.ts');
const enchantmentPath = join(engineSrc, 'classes', 'enchantment.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const burnReportPath = 'src/engine/src/classes/burn.ts';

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

/** Грань горящей кости A (QA AC-1: 3). */
const FACE_A = 3;

/** Грань горящей кости B (QA AC-1: 4). */
const FACE_B = 4;

/** Сумма граней двух горящих костей (QA AC-1: 3+4=7). */
const BURN_SUM = FACE_A + FACE_B;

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

/** Горящая кость стола (enchant burning, Маг-владелец char-a). */
function burning(id: string, face: Face, owner = 'char-a'): DieInstance {
  return die(id, face, { enchant: 'burning', enchantOwner: owner });
}

/** Персонаж партии заданного класса/уровня (HP — реестр; инвентарь/debuffs пусты). */
function character(id: string, cls: ClassId, level = 0, hp = HP): CharacterState {
  return { id, class: cls, level, hp, calculatedHp: HP, debuffs: [], inventory: [] };
}

/** Состояние боя (нейтральный враг goblin, локация glade); заряды не израсходованы. */
function battle(variant: string | null = null): BattleState {
  return {
    enemy: { monster: 'goblin', variant, hp: HP, maxHp: HP, diceCount: 2 },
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
  return {
    ...makeState('accepted'),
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

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): Array<{ type: string; text: string; params?: Record<string, unknown> }> {
  const out: Array<{ type: string; text: string; params?: Record<string, unknown> }> = [];
  for (const seg of j.segments) for (const e of seg) out.push({ type: e.type, text: e.text, params: e.params });
  for (const e of j.tail) out.push({ type: e.type, text: e.text, params: e.params });
  return out;
}

/** Мгновенные события урона (damage-instant) в порядке следования. */
function instantEvents(j: Journal): Array<{ type: string; text: string; params?: Record<string, unknown> }> {
  return journalEvents(j).filter((e) => e.type === 'damage-instant');
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type BurnModule = {
  burnMagnitude: typeof burnMagnitude;
  burnInstants: typeof burnInstants;
  tickBurn: typeof tickBurn;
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

/**
 * Загружает мутант reducer.ts с дописанным импортом/вызовом tickBurn (шаблон
 * «тик в конце хода» / «два тика за бросок» / «тик на сброшенном столе»).
 * Зависимости .mjs рядом (включая classes/burn); мутация обязана найтись.
 * Откат — rmSync временного каталога.
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-burn-tick-reducer-mutant-'));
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
 * Загружает мутант classes/burn.ts: runtime-зависимость compute-damage (и
 * транзитивный registry) стирается в .mjs рядом; типовые импорты core/state
 * стираются. Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadBurnMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: BurnModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-burn-tick-mutant-'));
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
    let mutated = readFileSync(burnPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в classes/burn.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'");
    const file = join(dir, 'burn-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as BurnModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: тик после каждого броска; Σ граней горящих (огонь), ровно один раз ───

describe('classes-004 AC-1: тик Поджигания после броска — Σ граней горящих (огонь), ровно один раз', () => {
  test('2 горящие кости грани 3 и 4 → tickBurn урон 7 (огонь), один мгновенный эффект', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    const r = tickBurn(table, party, makeCtx());
    expect(r.total).toBe(BURN_SUM); // 3+4=7
    expect(r.instances.length).toBe(1); // один владелец → один эффект (один тик)
    expect(r.instances[0]).toMatchObject({ origin: 'instant', source: 'burning', type: 'fire', base: BURN_SUM, amount: BURN_SUM });
    expect(burnMagnitude(table)).toBe(BURN_SUM);
  });

  test('одна горящая кость → сумма = её грань (edge case)', () => {
    const table = [burning('die-a', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    const r = tickBurn(table, party, makeCtx());
    expect(r.total).toBe(FACE_B);
    expect(r.instances.length).toBe(1);
    expect(r.instances[0].type).toBe('fire');
    expect(burnMagnitude(table)).toBe(FACE_B);
  });

  test(' burnMagnitude/burnInstants: только enchant=burning; прочие зачарования не участвуют', () => {
    const table = [
      burning('die-a', FACE_A),
      die('die-b', FACE_B, { enchant: 'frozen', enchantOwner: 'char-a' }),
      die('die-c', 6, { enchant: 'electrified', enchantOwner: 'char-a' }),
      die('die-d', 2),
    ];
    expect(burnMagnitude(table)).toBe(FACE_A); // только горящая die-a
    const effects = burnInstants(table, [character('char-a', 'mage', 0)]);
    expect(effects.length).toBe(1);
    expect(effects[0]).toMatchObject({ source: 'burning', amount: FACE_A });
  });

  test('тик сохраняется на следующем броске, пока кость не переброшена (R8): повторный tickBurn той же величины', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    const first = tickBurn(table, party, makeCtx());
    // Тик не снимает Поджигание (R8 «пока не переброшена»): кости остаются горящими.
    expect(table[0].enchant).toBe('burning');
    expect(table[1].enchant).toBe('burning');
    const second = tickBurn(table, party, makeCtx());
    expect(second.total).toBe(first.total); // следующий бросок тикает снова
    expect(second).toEqual(first);
  });

  test('суб-порядок §3.2: тик после Рыцаря — отдельный огонь-экземпляр, очки разбивки не умножаются банком', () => {
    // Рыцарь E6 (physical, полная сумма разбивки) и тик Поджигания (fire, Σ граней) —
    // разные источники; тик идёт после Рыцаря и не наследует его множители банка.
    const table = [burning('die-a', FACE_A)];
    const party = [character('char-a', 'mage', 0)];
    const ctx = makeCtx({
      breakdown: [{ kind: 'combo', combo: 'set', dice: ['die-a'], score: registry.tables.combo_scores.set[1] }],
      instant: [{ source: 'knight', amount: registry.tables.combo_scores.set[1] }],
    });
    const r = tickBurn(table, party, ctx);
    // tickBurn обнуляет разбивку и Рыцаря: остаётся только огонь-тик величиной FACE_A.
    expect(r.instances.length).toBe(1);
    expect(r.instances[0]).toMatchObject({ source: 'burning', type: 'fire', amount: FACE_A });
  });
});

// ─── AC-2: нет второго тика в конце хода/раунда ───

describe('classes-004 AC-2: тик только после броска; конца хода/раунда без броска — тика нет', () => {
  test('конец хода без броска (каркас RECORD/RECORD→roll): горящая кость не тикает, HP врага не меняется', () => {
    const state = { ...acceptedMage(0, [burning('die-a', FACE_A)]), phase: 'choice' as Phase };
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'RECORD' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(hpBefore); // тика Поджигания в конце хода нет
    expect(instantEvents(t.state.journal).filter((e) => e.params?.source === 'burning')).toEqual([]);
    // turn-machine-007 (реализован): RECORD сбрасывает стол явным applyRecordReset —
    // горящая кость уходит ВМЕСТЕ с зачарованием (classes-007/AC-1), тика до сброса
    // не произошло (§3.7 шаг 1 — Поджигание в цепочке конца хода оркеструет 009;
    // здесь событий burning-урона нет, кость со стола снята).
    expect(t.state.table.find((d) => d.id === 'die-a')).toBeUndefined();
  });

  test('EVALUATE_ROLL (turn-machine-004) оркестрирует ровно один тик Поджигания шагом 5: урон = грань горящей кости', () => {
    // До story-004 каркас не тикал; теперь суб-порядок §3.2 вызывает tickBurn
    // после Рыцаря: горящая кость FACE_A даёт мгновенный огонь FACE_A (×1 Мага 0).
    const state = acceptedMage(0, [burning('die-a', FACE_A)]);
    const hpBefore = state.battle!.enemy.hp;
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(hpBefore - FACE_A);
    const burn = instantEvents(t.state.journal).filter((e) => e.params?.source === 'burning');
    expect(burn.length).toBe(1); // один тик за бросок, не два
    expect(burn[0]?.params?.amount).toBe(FACE_A);
  });

  test('tickBurn — чистая величина по броску; вызов вне броска (конец хода) не оркеструется модулем', () => {
    // Модуль не читает фазу/часы/RNG и не привязан к концу хода: величина зависит
    // только от горящих костей стола. Конец хода без броска не вызывает tickBurn
    // (оркестрация turn-machine-004 шаг 5); здесь контракт чистой функции.
    const table = [burning('die-a', FACE_A)];
    const party = [character('char-a', 'mage', 0)];
    const r1 = tickBurn(table, party, makeCtx());
    const r2 = tickBurn(table, party, makeCtx());
    expect(r1).toEqual(r2); // детерминизм, нет скрытого состояния/времени
    expect(r1.total).toBe(FACE_A);
  });
});

// ─── AC-3: снятие Оледенения — поджигание оледеневшей превращает в обычную ───

describe('classes-004 AC-3: поджигание оледеневшей кости снимает Оледенение (§6.3, замена story-002)', () => {
  test('оледеневшая кость + ENCHANT burning → Оледенение снято (замена), ровно одно зачарование burning', () => {
    const state = acceptedMage(0, [die('die-a', FACE_B, { enchant: 'frozen', enchantOwner: 'char-a' })]);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-a', enchant: 'burning' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('burning'); // Оледенение заменено Поджиганием
    expect(Array.isArray(t.state.table[0].enchant)).toBe(false); // скалярное, ровно одно (§6.3)
    expect(t.state.table[0].enchantOwner).toBe('char-a');
    // Поджигание при наложении мгновенного урона не создаёт (тик R8 — после броска).
    expect(instantEvents(t.state.journal)).toEqual([]);
  });

  test('applyEnchantment frozen→burning: Оледенение снято, кость горящая; тик не возвращает Оледенение', () => {
    const frozen = die('die-a', FACE_B, { enchant: 'frozen', enchantOwner: 'char-a' });
    const party = [character('char-a', 'mage', 0)];
    const ctx = makeCtx();
    const applied = applyEnchantment(frozen, 'burning', 'char-a', party[0], ctx);
    expect(applied.die.enchant).toBe('burning'); // Оледенение снято заменой
    expect(applied.damage).toBeNull(); // Поджигание при наложении урона не создаёт
    expect(frozen.enchant).toBe('frozen'); // вход не мутирован
    // Тик Поджигания: горящая кость тикает огнём; Оледенение не восстанавливается.
    const r = tickBurn([applied.die], party, ctx);
    expect(r.total).toBe(FACE_B);
    expect(r.instances[0].type).toBe('fire');
    expect(applied.die.enchant).toBe('burning'); // тик не снимает Поджигание и не возвращает frozen
  });

  test('скалярный инвариант §6.3: горящая кость не может быть одновременно оледеневшей (снятие при наложении)', () => {
    // «Поджигание снимает Оледенение с горящих костей» реализовано тем, что на
    // кости ровно одно зачарование: поджигание оледеневшей заменяет frozen → burning,
    // Оледенение снято в момент наложения. Тик видит только burning (frozen недостижим).
    const frozen = die('die-a', FACE_B, { enchant: 'frozen', enchantOwner: 'char-a' });
    const applied = applyEnchantment(frozen, 'burning', 'char-a', character('char-a', 'mage', 0), makeCtx());
    expect(applied.die.enchant).not.toBe('frozen'); // Оледенение снято
    expect(burnMagnitude([applied.die])).toBe(FACE_B); // кость участвует в тике как горящая
    expect(burnMagnitude([frozen])).toBe(0); // оледеневшая (до поджигания) не тикает
  });
});

// ─── AC-4: переброс снимает burning; RECORD сброшенный стол — тика нет ───

describe('classes-004 AC-4: переброс снимает Поджигание; сброшенный стол (RECORD) не тикает', () => {
  test('переброшенная горящая кость теряет burning (clearEnchantment) и не тикает subsequently', () => {
    const hot = burning('die-a', FACE_A);
    const party = [character('char-a', 'mage', 0)];
    expect(tickBurn([hot], party, makeCtx()).total).toBe(FACE_A); // до переброса тикает
    const rerolled = clearEnchantment(hot);
    expect(rerolled.enchant).toBeNull(); // переброс снимает Поджигание (story-002)
    expect(rerolled.enchantOwner).toBeNull();
    expect(burnMagnitude([rerolled])).toBe(0);
    expect(tickBurn([rerolled], party, makeCtx()).total).toBe(0); // после переброса не тикает
    expect(tickBurn([rerolled], party, makeCtx()).instances).toEqual([]);
  });

  test('после RECORD стол сброшен (горящих костей нет) → tickBurn не тикает', () => {
    // Контракт story-007: RECORD удаляет сброшенные кости с зачарованиями; на
    // сброшенном столе горящих костей нет. tickBurn пустого стола → 0/нет эффектов.
    const resetTable: readonly DieInstance[] = [];
    const party = [character('char-a', 'mage', 0)];
    expect(burnMagnitude(resetTable)).toBe(0);
    const r = tickBurn(resetTable, party, makeCtx());
    expect(r.total).toBe(0);
    expect(r.instances).toEqual([]);
  });

  test('RECORD с горящими костями: сброшенный стол не тикает старые горящие (фикстура сброса)', () => {
    const hot = burning('die-a', FACE_A);
    const party = [character('char-a', 'mage', 0)];
    expect(tickBurn([hot], party, makeCtx()).total).toBe(FACE_A);
    // Сброс стола при RECORD (story-007): кости удалены → стол пуст/без горящих.
    const afterRecord = [die('die-new', 2)]; // новый стол без зачарований
    expect(burnMagnitude(afterRecord)).toBe(0);
    expect(tickBurn(afterRecord, party, makeCtx()).total).toBe(0);
  });
});

// ─── AC-5: величина и тип; множитель Мага по enchantOwner; без множителей банка ───

describe('classes-004 AC-5: Σ граней → computeDamage instant огонь; множитель Мага по enchantOwner, без банка', () => {
  test('горящие 3+4, Маг ×2 (enchantOwner) → урон 7×2=14 (огонь)', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', LEVEL_X2)];
    const r = tickBurn(table, party, makeCtx());
    expect(r.total).toBe(BURN_SUM * MAGE_SCALE[LEVEL_X2]); // 7×2=14
    expect(r.instances[0]).toMatchObject({ source: 'burning', type: 'fire', base: BURN_SUM * MAGE_SCALE[LEVEL_X2], amount: BURN_SUM * MAGE_SCALE[LEVEL_X2] });
    expect(MAGE_SCALE[LEVEL_X2]).toBe(2);
  });

  test('множитель по enchantOwner (E19), не по активному персонажу хода', () => {
    // Владелец зачарования char-b (Маг ×3), активный хода — char-a (Маг ×1).
    const table = [burning('die-a', FACE_A, 'char-b')];
    const party = [character('char-a', 'mage', 0), character('char-b', 'mage', LEVEL_X3)];
    const r = tickBurn(table, party, makeCtx({ activeCharacter: 'char-a' }));
    expect(r.total).toBe(FACE_A * MAGE_SCALE[LEVEL_X3]); // 3×3=9, множитель владельца char-b
    expect(MAGE_SCALE[LEVEL_X3]).toBe(3);
  });

  test('повторные Маги E19: каждый Маг умножает свой вклад; эффекты по владельцам', () => {
    const table = [burning('die-a', FACE_A, 'char-a'), burning('die-b', FACE_B, 'char-b')];
    const party = [character('char-a', 'mage', 0), character('char-b', 'mage', LEVEL_X2)];
    const effects = burnInstants(table, party);
    expect(effects.length).toBe(2); // по владельцу
    expect(effects[0]).toMatchObject({ source: 'burning', amount: FACE_A, mageMultiplier: BASE_MULT });
    expect(effects[1]).toMatchObject({ source: 'burning', amount: FACE_B, mageMultiplier: MAGE_SCALE[LEVEL_X2] });
    const r = tickBurn(table, party, makeCtx());
    expect(r.total).toBe(FACE_A * BASE_MULT + FACE_B * MAGE_SCALE[LEVEL_X2]); // 3×1 + 4×2 = 11
  });

  test('без множителей банка: Пиво/Стеклянный/прокачка не умножают тик Поджигания', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    // Контекст с «банком»: прокачка, Пиво активного, Стеклянный-множитель, разбивка.
    const ctx = makeCtx({
      breakdown: [{ kind: 'combo', combo: 'set', dice: ['die-a', 'die-b'], score: registry.tables.combo_scores.set[1] }],
      upgrades: { ...ZERO_UPGRADES, set: 2 },
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
      multiplierDice: ['die-a'],
      tableDice: [die('die-a', FACE_A, { type: 'glass', enchant: 'burning', enchantOwner: 'char-a' }), burning('die-b', FACE_B)],
      modifiers: { passive: [{ multiply: 3 }], temporary: [{ multiply: 3 }], situational: [{ multiply: 3 }] },
    });
    const r = tickBurn(table, party, ctx);
    // Величина = Σ граней (7), без множителей банка; разбивка обнулена tickBurn.
    expect(r.total).toBe(BURN_SUM);
    expect(r.instances.length).toBe(1);
    expect(r.instances[0]).toMatchObject({ source: 'burning', type: 'fire', base: BURN_SUM, amount: BURN_SUM });
  });

  test('защиты врага действуют: уязвимость к огню ×2 (Замороженный), иммунитет обнуляет (Пылающий)', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    const vulnerable = tickBurn(table, party, makeCtx({ enemy: { ...NEUTRAL_ENEMY, vulnerableTo: 'fire' } }));
    expect(vulnerable.total).toBe(BURN_SUM * 2); // 7×2=14 (уязвимость к огню)
    const immune = tickBurn(table, party, makeCtx({ enemy: { ...NEUTRAL_ENEMY, immuneTo: 'fire' } }));
    expect(immune.total).toBe(0); // иммунитет к огню → 0
    expect(immune.instances[0].zeroReason).toBe('immune');
  });

  test('уровень 0 = ×1 (базовый): тик 3+4 → 7; mageMultiplier адресуется реестром', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    expect(mageMultiplier(party[0])).toBe(BASE_MULT);
    expect(BASE_MULT).toBe(1);
    expect(tickBurn(table, party, makeCtx()).total).toBe(BURN_SUM);
  });
});

// ─── Чистота/детерминизм/сериализуемость (ADR-0002) ───

describe('classes-004: чистота/детерминизм/сериализуемость tickBurn (ADR-0002)', () => {
  test('tickBurn не мутирует table/party/ctx; повторный вызов идентичен', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', LEVEL_X2)];
    const ctx = makeCtx();
    const tableSnapshot = JSON.stringify(table);
    const partySnapshot = JSON.stringify(party);
    const ctxSnapshot = JSON.stringify(ctx);
    const r1 = tickBurn(table, party, ctx);
    const r2 = tickBurn(table, party, ctx);
    expect(r1).toEqual(r2);
    expect(JSON.stringify(table)).toBe(tableSnapshot);
    expect(JSON.stringify(party)).toBe(partySnapshot);
    expect(JSON.stringify(ctx)).toBe(ctxSnapshot);
    expect(table[0].enchant).toBe('burning'); // тик не снимает Поджигание
  });

  test('DamageResult сериализуем (JSON round-trip); одинаковый вход → идентичный результат', () => {
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', LEVEL_X2)];
    const r = tickBurn(table, party, makeCtx());
    const roundTripped = JSON.parse(JSON.stringify(r));
    expect(roundTripped).toEqual(r);
  });

  test('burnInstants/burnMagnitude чистые: вход не мутируется, детерминированный порядок владельцев', () => {
    const table = [burning('die-a', FACE_A, 'char-b'), burning('die-b', FACE_B, 'char-a')];
    const party = [character('char-a', 'mage', 0), character('char-b', 'mage', 0)];
    const snapshot = JSON.stringify(table);
    const e1 = burnInstants(table, party);
    const e2 = burnInstants(table, party);
    expect(e1).toEqual(e2);
    expect(e1[0].amount).toBe(FACE_A); // первый владелец на столе — char-b
    expect(JSON.stringify(table)).toBe(snapshot);
    expect(burnMagnitude(table)).toBe(BURN_SUM);
  });
});

// ─── Изоляция/hardcode guard модуля (ADR-0001/0008) ───

describe('classes-004: burn.ts — изоляция engine и запрет хардкода (ADR-0001/0008)', () => {
  test('burn.ts — 0 нарушений изоляции engine (нет Math.random/Date.now/DOM/сторонних импортов)', () => {
    expect(scanIsolation(readFileSync(burnPath, 'utf8'), 'classes/burn.ts')).toEqual([]);
  });

  test('burn.ts — 0 хардкода игровых значений (величины из граней/реестра, литералов нет)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanSource(readFileSync(burnPath, 'utf8'), burnReportPath, gameValues)).toEqual([]);
  });

  test('множитель адресуется mageMultiplier (реестр); величина — грани состояния; локальных коэффициентов нет', () => {
    const source = readFileSync(burnPath, 'utf8');
    expect(source).toContain('mageMultiplier');
    expect(source).toContain("source: 'burning'");
    // Модуль не вводит игровых числовых литералов (скан выше); шкала — из реестра.
    const gameValues = collectGameValues(yamlPath);
    expect(scanSource(source, burnReportPath, gameValues)).toEqual([]);
  });
});

// ─── Мутационные проверки чувствительности (os.tmpdir, откат rmSync) ───

describe('classes-004: мутационные проверки чувствительности (QA edge cases)', () => {
  test('мутация «тик в конце хода» → тест AC-2 (нет тика в конце хода) падает; откат чист', async () => {
    // Мутант: RECORD (конец хода) тикает Поджигание — устаревший §3.7 шаг 1.
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: "import { bloodHealAmount } from '../classes/electrify-blood';",
        to: "import { bloodHealAmount } from '../classes/electrify-blood';\nimport { tickBurn } from '../classes/burn';",
      },
      {
        from: "    case 'RECORD':\n    case 'REROLL':",
        to: "    case 'RECORD': {\n      const burn = tickBurn(state.table, state.party, buildDamageContext(state));\n      const journalBurn = appendEvent(state.journal, { type: action.type, text: ACTION_JOURNAL_TEXT[action.type] });\n      return { state: { ...state, phase: NEXT_PHASE[action.type] ?? state.phase, journal: journalBurn, battle: state.battle === null ? null : { ...state.battle, enemy: { ...state.battle.enemy, hp: state.battle.enemy.hp - burn.total } } }, rejected: null };\n    }\n    case 'REROLL':",
      },
    ]);
    try {
      const state = { ...acceptedMage(0, [burning('die-a', FACE_A)]), phase: 'choice' as Phase };
      const t = mod.reduce(state, { type: 'RECORD' });
      // Мутант тикает в конце хода — инвариант AC-2 (нет второго тика) нарушен.
      expect(t.state.battle!.enemy.hp).toBe(HP - FACE_A);
    } finally {
      cleanup();
    }
    // Откат: реальный reducer не тикает в конце хода (AC-2 зелёный).
    const state = { ...acceptedMage(0, [burning('die-a', FACE_A)]), phase: 'choice' as Phase };
    expect(reduce(state, { type: 'RECORD' }).state.battle!.enemy.hp).toBe(HP);
  });

  test('мутация «два тика за бросок» → тест AC-1 (ровно один тик) падает; откат чист', async () => {
    // Мутант tickBurn: дублирует мгновенные эффекты (два тика за бросок).
    const { mod, cleanup } = await loadBurnMutant([
      {
        from: 'return computeDamage({ ...ctx, breakdown: [], instant: burnInstants(table, party) });',
        to: 'const effects = burnInstants(table, party); return computeDamage({ ...ctx, breakdown: [], instant: [...effects, ...effects] });',
      },
    ]);
    try {
      const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
      const party = [character('char-a', 'mage', 0)];
      const r = mod.tickBurn(table, party, makeCtx());
      // Мутант создаёт два тика — инвариант AC-1 (ровно один тик за бросок) нарушен.
      expect(r.instances.length).toBe(2);
      expect(r.total).toBe(BURN_SUM * 2);
    } finally {
      cleanup();
    }
    // Откат: реальный tickBurn — ровно один тик (AC-1 зелёный).
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    const r = tickBurn(table, party, makeCtx());
    expect(r.instances.length).toBe(1);
    expect(r.total).toBe(BURN_SUM);
  });

  test('мутация «Оледенение не снимается» → тест AC-3 (снятие при поджигании) падает; откат чист', async () => {
    // Мутант applyEnchantment: при поджигании оледеневшей сохраняет frozen (Оледенение не снято).
    const dir = mkdtempSync(join(tmpdir(), 'gm-burn-tick-enchant-mutant-'));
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
      const from = 'const enchanted: DieInstance = { ...die, enchant, enchantOwner: owner };';
      const to = "const enchanted: DieInstance = { ...die, enchant: enchant === 'burning' && die.enchant === 'frozen' ? 'frozen' : enchant, enchantOwner: owner };";
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в enchantment.ts: ${from}`);
      mutated = mutated.replace(from, to);
      mutated = mutated.replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'");
      const file = join(dir, 'enchantment-mutant.mjs');
      writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
      const mod = (await import(pathToFileURL(file).href)) as { applyEnchantment: typeof applyEnchantment };
      const frozen = die('die-a', FACE_B, { enchant: 'frozen', enchantOwner: 'char-a' });
      const applied = mod.applyEnchantment(frozen, 'burning', 'char-a', character('char-a', 'mage', 0), makeCtx());
      // Мутант оставляет Оледенение — инвариант AC-3 (снятие при поджигании) нарушен.
      expect(applied.die.enchant).toBe('frozen');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Откат: реальное applyEnchantment снимает Оледенение (AC-3 зелёный).
    const frozen = die('die-a', FACE_B, { enchant: 'frozen', enchantOwner: 'char-a' });
    const applied = applyEnchantment(frozen, 'burning', 'char-a', character('char-a', 'mage', 0), makeCtx());
    expect(applied.die.enchant).toBe('burning');
  });

  test('мутация «тик на сброшенном столе» → тест AC-4 (пустой стол не тикает) падает; откат чист', async () => {
    // Мутант burnMagnitude/burnInstants: тикает даже на пустом (сброшенном) столе.
    const { mod, cleanup } = await loadBurnMutant([
      {
        from: "const faces = table.filter((d) => d.enchant === 'burning').map((d) => d.face);",
        to: "const faces = table.length === 0 ? [4] : table.filter((d) => d.enchant === 'burning').map((d) => d.face);",
      },
      {
        from: 'const facesByOwner = new Map<CharacterId | null, number>();',
        to: "const facesByOwner = new Map<CharacterId | null, number>();\n  if (table.length === 0) facesByOwner.set('char-a', 4);",
      },
    ]);
    try {
      const party = [character('char-a', 'mage', 0)];
      const r = mod.tickBurn([], party, makeCtx());
      // Мутант тикает на сброшенном столе — инвариант AC-4 нарушен.
      expect(r.total).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
    // Откат: реальный tickBurn на сброшенном столе не тикает (AC-4 зелёный).
    const party = [character('char-a', 'mage', 0)];
    expect(tickBurn([], party, makeCtx()).total).toBe(0);
    expect(tickBurn([], party, makeCtx()).instances).toEqual([]);
  });

  test('мутация «Пиво умножает Поджигание» → тест AC-5 (без множителей банка) падает; откат чист', async () => {
    // Мутант tickBurn: прогоняет тик через разбивку банка (Пиво/прокачка умножают).
    const { mod, cleanup } = await loadBurnMutant([
      {
        from: 'return computeDamage({ ...ctx, breakdown: [], instant: burnInstants(table, party) });',
        to: "return computeDamage({ ...ctx, breakdown: [{ kind: 'combo', combo: 'set', dice: table.map((d) => d.id), score: burnMagnitude(table) }], instant: [] });",
      },
    ]);
    try {
      const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
      const party = [character('char-a', 'mage', 0)];
      const ctx = makeCtx({ activeCharacter: 'char-a', beerCharacters: ['char-a'] });
      const r = mod.tickBurn(table, party, ctx);
      // Мутант умножает тик Пивом банка — инвариант AC-5 (без множителей банка) нарушен.
      expect(r.total).toBe(BURN_SUM * 2);
      expect(r.instances[0].source).toBe('record');
    } finally {
      cleanup();
    }
    // Откат: реальный tickBurn без множителей банка (AC-5 зелёный).
    const table = [burning('die-a', FACE_A), burning('die-b', FACE_B)];
    const party = [character('char-a', 'mage', 0)];
    const ctx = makeCtx({ activeCharacter: 'char-a', beerCharacters: ['char-a'] });
    const r = tickBurn(table, party, ctx);
    expect(r.total).toBe(BURN_SUM);
    expect(r.instances[0].source).toBe('burning');
  });
});
