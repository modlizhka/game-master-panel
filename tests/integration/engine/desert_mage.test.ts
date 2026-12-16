import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { applyEnchantment, enchantRejection } from '../../../src/engine/src/classes/enchantment';
import { instantDamageVisible } from '../../../src/engine/src/classes/desert-mage';
import type { Journal } from '../../../src/engine/src/core/journal';
import { journalsEqual } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, CharacterState, DieInstance, Face, LocationId, Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { buildDamageContext } from '../../../src/engine/src/damage/damage-context';
import { registry } from '../../../src/engine/src/data/registry';
import { desertVisibility } from '../../../src/engine/src/scoring/visibility';
import { collectGameValues, scanSource as scanHardcode } from '../../unit/engine/support/registry-hardcode-guard';
import { scanSource as scanIsolation } from '../../unit/engine/support/engine-isolation-scanner';

// Story-008 (classes-enchantments): Пустыня и Маг — скрытая грань, фактический HP.
// Канон design/RULES.md §8.4 (Q9 «Пустыня и Маг», НЕ редактируется); GDD
// design/gdd/classes-enchantments.md (TR-classes-009); ADR-0002 (детерминизм/чистота),
// ADR-0007 (мгновенные зачарований — отдельные экземпляры computeDamage БЕЗ множителей
// банка). Наложение на скрытую грань разрешено; грань Магу не показывается ни при выборе,
// ни после; мгновенный урон к фактическому HP сразу, величина скрыта до раскрытия при
// ЗАПИСИ/сгорании; HP врага фактический, не замораживается; расчёт тот же, видимость другая.
// QA-кейсы story (AC-1..5). Все проверки детерминированы (фикстуры граней/seed=42, HP из
// реестра max_character_hp; без Math.random/таймеров/DOM); мутации — во временных копиях
// os.tmpdir с откатом (rmSync).
//
// SCOPE: предикат видимости Пустыни/флаг раскрытия/запрет GM_OVERRIDE — dice-scoring-004
// (scoring/visibility.ts, здесь композиция); окно ENCHANT/Оледенение урон сразу — story-002;
// раскрытие при RECORD/сгорании оркеструют turn-machine-007/008 (здесь — контракт предиката
// instantDamageVisible на фикстурном флаге desertRevealed); UI-рендер скрытия — Presentation
// (TR-ux-012). Величина мгновенного урона остаётся в журнале (GameEvent.params.amount,
// replay/hash-цепочка не меняются); предикат governs показ, не стирает значение.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const visibilityPath = join(engineSrc, 'scoring', 'visibility.ts');
const desertMagePath = join(engineSrc, 'classes', 'desert-mage.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

const SEED = 42;
// HP врага/персонажа — реестр max_character_hp (QA-кейс AC-2: HP 100, грань 4 → 96).
const HP = registry.constants.max_character_hp;
// Грань цели Оледенения (QA-кейс): фактическая грань в состоянии, скрыта для UI в Пустыне.
const FACE: Face = 4;

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (конвенция reducer_contract/mage_window). */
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
function character(id: string, cls: 'knight' | 'mage', level = 0): CharacterState {
  return { id, class: cls, level, hp: HP, calculatedHp: HP, debuffs: [], inventory: [] };
}

/**
 * Состояние боя в заданной локации (§8.4). HP врага фактический (HP из реестра,
 * не заморожен); разновидности нет (без иммунитетов/уязвимостей — урон = грань).
 */
function battle(location: LocationId, overrides: Partial<BattleState> = {}): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: HP, maxHp: HP, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [2, 6],
    knightFirstRoll: {},
    ...overrides,
  };
}

/**
 * Состояние окна 'accepted' с активным Магом и боем в заданной локации; стол
 * задаётся явно. Партия — один Маг char-a (enchantOwner = активный, уровень 0 → ×1).
 * Переопределения меняют поля (desertRevealed/уровень/разновидность и т.п.).
 */
function acceptedMage(
  table: readonly DieInstance[],
  location: LocationId,
  overrides: Partial<RunState> = {},
): RunState {
  const base = makeState('accepted');
  return {
    ...base,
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

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал/стол не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before);
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.table).toBe(before.table);
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };
type VisibilityModule = { desertVisibility: typeof desertVisibility };
type DesertMageModule = { instantDamageVisible: typeof instantDamageVisible };

/** Зависимости мутантов reducer: имя .mjs → продуктовый файл engine (конвенция desert_visibility). */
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
    .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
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
  const dir = mkdtempSync(join(tmpdir(), 'desert-mage-reducer-mutant-'));
  try {
    for (const [name, rel] of MUTANT_DEPS) {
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
 * Загружает мутант visibility.ts. Модуль имеет только type-импорт core/state
 * (стирается), runtime-зависимостей нет — .mjs-копии зависимостей не нужны.
 */
async function loadVisibilityMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: VisibilityModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'desert-mage-visibility-mutant-'));
  try {
    let mutated = readFileSync(visibilityPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в visibility.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'visibility-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as VisibilityModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Загружает мутант classes/desert-mage.ts: runtime-зависимость scoring/visibility
 * стирается в .mjs рядом (visibility имеет только type-импорт core/state, стирается);
 * типовой импорт core/state гасится. Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadDesertMageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: DesertMageModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'desert-mage-predicate-mutant-'));
  try {
    writeFileSync(join(dir, 'visibility.mjs'), stripTypeScriptTypes(readFileSync(visibilityPath, 'utf8'), { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(desertMagePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в classes/desert-mage.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../scoring/visibility'", "from './visibility.mjs'");
    const file = join(dir, 'desert-mage-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as DesertMageModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// Мутационные якоря reducer (уникальные подстроки applyEnchant, сохраняются дословно).
const ENCHANT_GATE_ANCHOR = 'const reason = enchantRejection(target, action.enchant, state.battle?.location ?? null);';
const HP_APPLY_ANCHOR = 'battle: { ...state.battle, enemy: { ...state.battle.enemy, hp: state.battle.enemy.hp - damage.total } },';

// ─── AC-1: наложение на скрытую грань разрешено ───

describe('classes-008 AC-1: ENCHANT в Пустыне проходит по фактической грани (gate не запрещает скрытую)', () => {
  test('desert, скрытая грань 4: ENCHANT frozen → rejected=null, зачарование наложено, грань в состоянии сохранена', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.table[0].enchant).toBe('frozen');
    expect(t.state.table[0].enchantOwner).toBe('char-a');
    expect(t.state.table[0].face).toBe(FACE); // фактическая грань в состоянии есть (скрытие — только показ)
    expect(t.state.phase).toBe('accepted'); // окно не закрыто наложением
  });

  test('desert: предикат видимости скрывает грань от Мага (facesVisible=false) и при выборе, и после', () => {
    const before = acceptedMage([die('die-0', FACE)], 'desert');
    expect(desertVisibility(before).facesVisible).toBe(false); // ни при выборе
    const t = reduce(before, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(desertVisibility(t.state).facesVisible).toBe(false); // ни после наложения
  });

  test('enchantRejection по локации desert не отказывает (все типы зачарований допустимы на скрытой грани)', () => {
    const d = die('die-0', FACE);
    for (const enchant of ['frozen', 'burning', 'electrified', 'blood'] as const) {
      expect(enchantRejection(d, enchant, 'desert')).toBeNull();
    }
  });

  test('desert: ENCHANT burning/electrified/blood также проходят (gate допустимости не запрещает Пустыню)', () => {
    for (const enchant of ['burning', 'electrified', 'blood'] as const) {
      const state = acceptedMage([die('die-0', FACE)], 'desert');
      const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant });
      assertAccept(t, state);
      expect(t.state.table[0].enchant).toBe(enchant);
    }
  });

  test('мутация «наложение в Пустыне запрещено» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: gate Пустыни добавлен в applyEnchant (запрет на скрытую грань — нарушение §8.4).
    const { mod, cleanup } = await loadReducerMutant([
      { from: ENCHANT_GATE_ANCHOR, to: `if (state.battle?.location === 'desert') return { state, rejected: 'Зачарование в Пустыне запрещено' };\n  ${ENCHANT_GATE_ANCHOR}` },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE)], 'desert');
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант отклоняет наложение в Пустыне — инвариант AC-1 нарушен.
      expect(t.rejected).not.toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer принимает наложение на скрытую грань в Пустыне.
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).rejected).toBeNull();
  });
});

// ─── AC-2: мгновенный урон к фактическому HP сразу; величина скрыта до раскрытия ───

describe('classes-008 AC-2: Оледенение в Пустыне — урон к фактическому HP сразу, величина скрыта до раскрытия', () => {
  test('desert, грань 4, HP врага 100: ENCHANT frozen → HP 96 сразу (урон 4 применён)', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    expect(state.battle!.enemy.hp).toBe(HP);
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(t, state);
    expect(t.state.battle!.enemy.hp).toBe(HP - FACE); // 96 — урон применён сразу при наложении
    const inst = instantEvents(t.state.journal);
    expect(inst.length).toBe(1);
    expect(inst[0].params).toMatchObject({ source: 'frozen', damageType: 'cold', base: FACE, amount: FACE });
  });

  test('desert до раскрытия: величина мгновенного урона скрыта (instantDamageVisible=false), но значение в журнале есть', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(instantDamageVisible(t.state)).toBe(false); // величина скрыта до раскрытия
    // Значение остаётся в журнале (replay/hash-цепочка не меняются); скрытие — показ, не стирание.
    expect(instantEvents(t.state.journal)[0].params).toMatchObject({ amount: FACE });
  });

  test('desert: HP фактический сразу (не заморожен) — уменьшен на грань, не отложен до раскрытия', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(t.state.desertRevealed ?? false).toBe(false); // не раскрыто
    expect(t.state.battle!.enemy.hp).toBe(HP - FACE); // HP уже фактический, без ожидания раскрытия
  });

  test('мутация «урон отложен до раскрытия» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: HP не уменьшается в Пустыне до раскрытия (нарушение §6.3/§8.4 — урон сразу).
    const { mod, cleanup } = await loadReducerMutant([
      { from: HP_APPLY_ANCHOR, to: 'battle: { ...state.battle, enemy: { ...state.battle.enemy, hp: (state.battle.location === \'desert\' && state.desertRevealed !== true) ? state.battle.enemy.hp : state.battle.enemy.hp - damage.total } },' },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE)], 'desert');
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант оставляет HP 100 до раскрытия — инвариант AC-2 нарушен.
      expect(t.state.battle!.enemy.hp).toBe(HP);
    } finally {
      cleanup();
    }
    // Реальный reducer применяет урон сразу.
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).state.battle!.enemy.hp).toBe(HP - FACE);
  });

  test('мутация «величина видна до раскрытия» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: instantDamageVisible всегда true (скрытие величины игнорирует Пустыню).
    const { mod, cleanup } = await loadDesertMageMutant([
      { from: 'return desertVisibility(state).breakdownVisible;', to: 'return true;' },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE)], 'desert');
      const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант показывает величину в Пустыне до раскрытия — инвариант AC-2 нарушен.
      expect(mod.instantDamageVisible(t.state)).toBe(true);
    } finally {
      cleanup();
    }
    // Реальный предикат скрывает величину до раскрытия.
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(instantDamageVisible(t.state)).toBe(false);
  });
});

// ─── AC-3: HP врага фактический, не замораживается ───

describe('classes-008 AC-3: HP врага виден фактический всегда (не замораживается); скрыта только величина урона', () => {
  test('desert: enemyHpVisible=true всегда (до и после раскрытия); скрыта только величина мгновенного урона', () => {
    const hidden = acceptedMage([die('die-0', FACE)], 'desert');
    const revealed = acceptedMage([die('die-0', FACE)], 'desert', { desertRevealed: true });
    expect(desertVisibility(hidden).enemyHpVisible).toBe(true);
    expect(desertVisibility(revealed).enemyHpVisible).toBe(true);
    // Величина урона при этом скрыта до раскрытия — отдельная граница, не HP.
    expect(instantDamageVisible(hidden)).toBe(false);
    expect(instantDamageVisible(revealed)).toBe(true);
  });

  test('desert: HP врага изменяется и остаётся фактическим (предикат не скрывает HP)', () => {
    const state = acceptedMage([die('die-0', FACE), die('die-1', FACE)], 'desert');
    const t1 = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(t1.state.battle!.enemy.hp).toBe(HP - FACE); // 96
    expect(desertVisibility(t1.state).enemyHpVisible).toBe(true);
    const t2 = reduce(t1.state, { type: 'ENCHANT', die: 'die-1', enchant: 'frozen' });
    expect(t2.state.battle!.enemy.hp).toBe(HP - FACE - FACE); // 92 — HP продолжает отражать факт
    expect(desertVisibility(t2.state).enemyHpVisible).toBe(true);
  });

  test('HP врага фактический во всех локациях (предикат enemyHpVisible не зависит от локации/флага)', () => {
    for (const location of ['desert', 'glade', 'volcano', 'iceberg'] as LocationId[]) {
      for (const revealed of [undefined, false, true]) {
        const state = acceptedMage([die('die-0', FACE)], location, revealed === undefined ? {} : { desertRevealed: revealed });
        expect(desertVisibility(state).enemyHpVisible).toBe(true);
      }
    }
  });

  test('мутация «HP заморожен в Пустыне» → тест падает (чувствительность, отклонено Q9); откат чист', async () => {
    // Мутант: enemyHpVisible скрывает HP в Пустыне (заморозка отображаемого HP — нарушение Q9).
    const { mod, cleanup } = await loadVisibilityMutant([
      { from: 'enemyHpVisible: true,', to: 'enemyHpVisible: !desert,' },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE)], 'desert');
      // Мутант скрывает HP в Пустыне — инвариант AC-3 нарушен.
      expect(mod.desertVisibility(state).enemyHpVisible).toBe(false);
    } finally {
      cleanup();
    }
    // Реальный предикат показывает HP всегда.
    expect(desertVisibility(acceptedMage([die('die-0', FACE)], 'desert')).enemyHpVisible).toBe(true);
  });
});

// ─── AC-4: раскрытие при RECORD/сгорании; расчёт идентичен вне Пустыни ───

describe('classes-008 AC-4: раскрытие величины при RECORD/сгорании; расчёт урона тот же, что вне Пустыни', () => {
  test('desert: до раскрытия величина скрыта; после desertRevealed=true (ЗАПИСЬ/сгорание) — видна', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(instantDamageVisible(t.state)).toBe(false); // до раскрытия
    // Фикстурный флаг раскрытия (оркестрация RECORD/сгорания — turn-machine-007/008).
    const revealed = { ...t.state, desertRevealed: true };
    expect(instantDamageVisible(revealed)).toBe(true); // после раскрытия величина видна
    // Величина в журнале не менялась раскрытием (значение то же).
    expect(instantEvents(revealed.journal)[0].params).toMatchObject({ amount: FACE });
  });

  test('раскрытие не меняет расчёт/HP: величина и HP те же до и после флага', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    const revealed = { ...t.state, desertRevealed: true };
    expect(revealed.battle!.enemy.hp).toBe(t.state.battle!.enemy.hp); // HP не пересчитывается раскрытием
    expect(instantEvents(revealed.journal)).toEqual(instantEvents(t.state.journal));
  });

  test('расчёт идентичен: desert vs glade на одинаковых гранях → тот же итог/разбивка мгновенного урона', () => {
    const desert = acceptedMage([die('die-0', FACE)], 'desert');
    const glade = acceptedMage([die('die-0', FACE)], 'glade');
    const td = reduce(desert, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    const tg = reduce(glade, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    // HP-дельта идентична (расчёт не зависит от локации).
    expect(desert.battle!.enemy.hp - td.state.battle!.enemy.hp).toBe(glade.battle!.enemy.hp - tg.state.battle!.enemy.hp);
    // Поэкземплярная разбивка/итог мгновенного урона идентичны.
    expect(instantEvents(td.state.journal)).toEqual(instantEvents(tg.state.journal));
  });

  test('applyEnchantment/computeDamage: desert vs glade → идентичный DamageResult (одинаковые грани)', () => {
    const d = die('die-0', FACE);
    const desert = acceptedMage([d], 'desert');
    const glade = acceptedMage([d], 'glade');
    const owner = desert.party.find((p) => p.id === desert.active) ?? null;
    const rd = applyEnchantment(d, 'frozen', desert.active, owner, buildDamageContext(desert));
    const rg = applyEnchantment(d, 'frozen', glade.active, owner, buildDamageContext(glade));
    expect(rd.damage).toEqual(rg.damage); // расчёт тот же, видимость другая
    expect(rd.damage!.total).toBe(FACE);
  });

  test('вне Пустыни величина видна всегда (glade): instantDamageVisible=true без раскрытия', () => {
    const state = acceptedMage([die('die-0', FACE)], 'glade');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(instantDamageVisible(t.state)).toBe(true);
  });

  test('мутация «расчёт Пустыни отличается» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: в Пустыне применяется дополнительный урон (расчёт зависит от локации — нарушение AC-4).
    const { mod, cleanup } = await loadReducerMutant([
      { from: HP_APPLY_ANCHOR, to: 'battle: { ...state.battle, enemy: { ...state.battle.enemy, hp: state.battle.enemy.hp - damage.total - (state.battle.location === \'desert\' ? 1 : 0) } },' },
    ]);
    try {
      const desert = acceptedMage([die('die-0', FACE)], 'desert');
      const glade = acceptedMage([die('die-0', FACE)], 'glade');
      const td = mod.reduce(desert, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      const tg = mod.reduce(glade, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант: HP-дельта в Пустыне отличается от Полянки — инвариант AC-4 нарушен.
      expect(desert.battle!.enemy.hp - td.state.battle!.enemy.hp).not.toBe(glade.battle!.enemy.hp - tg.state.battle!.enemy.hp);
    } finally {
      cleanup();
    }
    // Реальный расчёт идентичен.
    const desert = acceptedMage([die('die-0', FACE)], 'desert');
    const glade = acceptedMage([die('die-0', FACE)], 'glade');
    const td = reduce(desert, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    const tg = reduce(glade, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(desert.battle!.enemy.hp - td.state.battle!.enemy.hp).toBe(glade.battle!.enemy.hp - tg.state.battle!.enemy.hp);
  });
});

// ─── AC-5: GM_OVERRIDE недоступен, ENCHANT разрешён (разные контракты) ───

describe('classes-008 AC-5: GM_OVERRIDE в Пустыне отклонён, ENCHANT разрешён (видимость ≠ легальность)', () => {
  test('desert accepted: GM_OVERRIDE отклонён (грани скрыты), ENCHANT на ту же кость разрешён', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const ov = reduce(state, { type: 'GM_OVERRIDE', breakdown: [] });
    assertReject(ov, state);
    expect(ov.rejected).toBe('Оверрайд недоступен в Пустыне: грани скрыты');
    const en = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    assertAccept(en, state); // разные контракты: оверрайд запрещён, наложение разрешено
    expect(en.state.table[0].enchant).toBe('frozen');
  });

  test('desert: предикат gmOverrideEnabled=false, но наложение проходит (легальность ENCHANT не зависит от видимости)', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    expect(desertVisibility(state).gmOverrideEnabled).toBe(false);
    expect(enchantRejection(state.table[0], 'frozen', 'desert')).toBeNull();
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).rejected).toBeNull();
  });

  test('мутация «ENCHANT запрещён как GM_OVERRIDE» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: ENCHANT в Пустыне отклоняется тем же gate, что GM_OVERRIDE (смешение контрактов).
    const { mod, cleanup } = await loadReducerMutant([
      { from: ENCHANT_GATE_ANCHOR, to: `if (state.battle?.location === 'desert') return { state, rejected: 'Оверрайд недоступен в Пустыне: грани скрыты' };\n  ${ENCHANT_GATE_ANCHOR}` },
    ]);
    try {
      const state = acceptedMage([die('die-0', FACE)], 'desert');
      const t = mod.reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
      // Мутант запрещает ENCHANT как GM_OVERRIDE — инвариант AC-5 нарушен.
      expect(t.rejected).not.toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer: ENCHANT разрешён, GM_OVERRIDE отклонён.
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    expect(reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' }).rejected).toBeNull();
    expect(reduce(state, { type: 'GM_OVERRIDE', breakdown: [] }).rejected).not.toBeNull();
  });
});

// ─── Чистота/детерминизм, сериализуемость и изоляция модуля ───

describe('classes-008: чистота предиката, сериализуемость флага, изоляция и data-driven модуля', () => {
  test('instantDamageVisible детерминирован: одинаковый state → одинаковый результат', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    expect(instantDamageVisible(state)).toEqual(instantDamageVisible(state));
  });

  test('instantDamageVisible чист: state/RNG не меняются, повторный вызов идентичен', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const snapshot = JSON.stringify(state);
    const rngBefore = state.rng;
    const v1 = instantDamageVisible(state);
    const v2 = instantDamageVisible(state);
    expect(v1).toBe(v2);
    expect(JSON.stringify(state)).toBe(snapshot);
    expect(state.rng).toBe(rngBefore);
  });

  test('предикат не мутирует state при любых локациях/флаге (вход неизменен)', () => {
    for (const location of ['desert', 'glade', 'volcano'] as LocationId[]) {
      for (const revealed of [undefined, false, true]) {
        const state = acceptedMage([die('die-0', FACE)], location, revealed === undefined ? {} : { desertRevealed: revealed });
        const snapshot = JSON.stringify(state);
        instantDamageVisible(state);
        expect(JSON.stringify(state)).toBe(snapshot);
      }
    }
  });

  test('флаг desertRevealed сериализуем (JSON round-trip без потерь); предикат совпадает после restore', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert', { desertRevealed: true });
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(restored.desertRevealed).toBe(true);
    expect(restored).toEqual(state);
    expect(instantDamageVisible(restored)).toBe(instantDamageVisible(state));
  });

  test('отсутствие флага раскрытия эквивалентно false (desert: величина скрыта)', () => {
    const absent = acceptedMage([die('die-0', FACE)], 'desert');
    const explicitFalse = acceptedMage([die('die-0', FACE)], 'desert', { desertRevealed: false });
    expect(instantDamageVisible(absent)).toBe(instantDamageVisible(explicitFalse));
    expect(instantDamageVisible(absent)).toBe(false);
  });

  test('вне Пустыни флаг раскрытия на видимость величины не влияет (всё видно)', () => {
    const glade = acceptedMage([die('die-0', FACE)], 'glade');
    const gladeRevealed = acceptedMage([die('die-0', FACE)], 'glade', { desertRevealed: true });
    expect(instantDamageVisible(glade)).toBe(instantDamageVisible(gladeRevealed));
    expect(instantDamageVisible(glade)).toBe(true);
  });

  test('без боя (battle=null) величина видна (нет Пустыни)', () => {
    const state = { ...acceptedMage([die('die-0', FACE)], 'glade'), battle: null };
    expect(instantDamageVisible(state)).toBe(true);
  });

  test('ENCHANT в Пустыне не двигает RNG и не меняет хеш-цепочку журнала сверх добавленных событий', () => {
    const state = acceptedMage([die('die-0', FACE)], 'desert');
    const t = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    expect(t.state.rng.world).toBe(state.rng.world);
    // Журнал изменён (добавлены события), но детерминирован: повторный переход идентичен.
    const t2 = reduce(state, { type: 'ENCHANT', die: 'die-0', enchant: 'frozen' });
    expect(journalsEqual(t.state.journal, t2.state.journal)).toBe(true);
  });

  test('desert-mage.ts — 0 нарушений изоляции engine и 0 хардкода игровых значений', () => {
    expect(scanIsolation(readFileSync(desertMagePath, 'utf8'), 'classes/desert-mage.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(desertMagePath, 'utf8'), 'src/engine/src/classes/desert-mage.ts', gameValues)).toEqual([]);
  });

  test('reducer.ts — 0 нарушений изоляции engine и 0 хардкода (ENCHANT/HP Пустыни)', () => {
    expect(scanIsolation(readFileSync(reducerPath, 'utf8'), 'core/reducer.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(reducerPath, 'utf8'), 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
  });
});
