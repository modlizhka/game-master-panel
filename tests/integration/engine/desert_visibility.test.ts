import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { journalsEqual } from '../../../src/engine/src/core/journal';
import type { Journal } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, Breakdown, DieInstance, Face, LocationId, Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import type { ScoreRollResult } from '../../../src/engine/src/scoring/score-roll';
import { desertVisibility } from '../../../src/engine/src/scoring/visibility';
import { collectGameValues, scanSource as scanHardcode } from '../../unit/engine/support/registry-hardcode-guard';
import { scanSource as scanIsolation } from '../../unit/engine/support/engine-isolation-scanner';

// Story-004 (dice-scoring): Пустыня — видимость разбивки и запрет оверрайда.
// Канон design/RULES.md §8.4 (Q9/E22, НЕ редактируется); GDD design/gdd/dice-scoring.md
// (TR-dice-scoring-008) + design/gdd/damage-order.md (E22); ADR-0002 (ревизия 2026-11-20).
// Движок вычисляет предикат видимости (scoring/visibility.ts) и отдаёт UI как состояние;
// GM_OVERRIDE в Пустыне отклоняется ДО validateBreakdown; расчёт тот же, видимость другая.
// Тест-кейсы — QA story-004 (AC-1..4). Все проверки детерминированы (фикстуры граней/seed=42,
// без Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом (rmSync).
//
// SCOPE: раскрытие при RECORD/сгорании оркеструют turn-machine-007/008 (здесь — контракт
// флага desertRevealed и предикат на фикстурном флаге); начисление банка — turn-machine-004;
// UI-рендер скрытия — Presentation (TR-ux-012); превью записи computeDamage — damage-order-008.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const visibilityPath = join(engineSrc, 'scoring', 'visibility.ts');
const scoreRollPath = join(engineSrc, 'scoring', 'score-roll.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

const SEED = 42;
// Канонический табличный набор §1 (story-003): авто 110 (Сет 100 + две пятёрки 10).
const FACES: Face[] = [1, 1, 1, 5, 5];

/** Позиционный идентификатор кости броска (контракт scoreRoll/validateBreakdown). */
function dieId(index: number): string {
  return `die-${index}`;
}

/** Очки одиночной зачётной грани из реестра (незачётная → undefined). */
function singleScore(face: Face): number | undefined {
  return registry.tables.single_face_scores[face];
}

/** Разбивка «все одиночные зачётные» позиционными die-N (легальна для любых граней). */
function allSingles(faces: readonly Face[]): Breakdown {
  const out: Breakdown[number][] = [];
  for (let i = 0; i < faces.length; i++) {
    const s = singleScore(faces[i]);
    if (s !== undefined) out.push({ kind: 'single', face: faces[i], die: dieId(i), score: s });
  }
  return out;
}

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

/**
 * Состояние боя в заданной локации (§8.4). HP врага фактический (не заморожен);
 * закреплённая часть банка > 0 задаётся отдельно (AC-3). enemyDiceHistory —
 * грани д6 последнего хода врага (для Удочки/скрытия граней атаки E22).
 */
function battle(location: LocationId, overrides: Partial<BattleState> = {}): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 37, maxHp: 50, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [2, 6],
    knightFirstRoll: {},
    ...overrides,
  };
}

/**
 * Состояние окна 'accepted' с заданным столом и локацией (идентификаторы стола
 * die-0..die-N совпадают с позиционными). Партия/активный заполнены. Банк по
 * умолчанию пуст; закреплённая часть > 0 задаётся overrides.bank (AC-3).
 */
function acceptedWithTable(
  faces: readonly Face[],
  location: LocationId,
  overrides: Partial<RunState> = {},
): RunState {
  const base = makeState('accepted');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a'],
    party: [{ id: 'char-a', class: 'knight', level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory: [] }],
    table: faces.map((f, i) => die(dieId(i), f)),
    battle: battle(location),
    ...overrides,
  };
}

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before);
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(journalsEqual(t.state.journal, before.journal)).toBe(true);
}

/** Успех: rejected=null, новый снимок state. */
function assertAccept(t: Transition, before: RunState): void {
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };
type VisibilityModule = { desertVisibility: typeof desertVisibility };
// Мутант scoreRoll добавляет location-параметр (имитация зависимости от локации).
type ScoreRollModule = { scoreRoll: (faces: readonly Face[], location?: string) => ScoreRollResult };

/** Зависимости мутантов reducer: имя .mjs → продуктовый файл (без visibility — gate инлайн). */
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
  const dir = mkdtempSync(join(tmpdir(), 'desert-visibility-reducer-mutant-'));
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
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт
    // невозможен; намеренная загрузка модуля-мутанта (конвенция gm_override).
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
  const dir = mkdtempSync(join(tmpdir(), 'desert-visibility-mutant-'));
  try {
    let mutated = readFileSync(visibilityPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в visibility.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'visibility-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    const mod = (await import(pathToFileURL(file).href)) as VisibilityModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Загружает мутант score-roll.ts с внедрённым location-параметром (имитация
 * «Пустыня меняет расчёт»). Продуктовый scoreRoll(faces) не зависит от локации;
 * мутант добавляет location и искажает сумму в Пустыне → AC-4 тест падает.
 * Зависимости state/registry (.mjs) переписываются на соседние копии.
 */
async function loadScoreRollLocationMutant(): Promise<{ mod: ScoreRollModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'desert-visibility-scoreroll-mutant-'));
  try {
    for (const [name, rel] of [['state', 'core/state.ts'], ['rng', 'core/rng.ts'], ['journal', 'core/journal.ts'], ['registry', 'data/registry.ts']] as const) {
      const src = readFileSync(join(engineSrc, rel), 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(scoreRollPath, 'utf8');
    // Сигнатура: добавлен location-параметр (имитация зависимости расчёта от локации).
    const sigFrom = 'export function scoreRoll(faces: readonly Face[]): ScoreRollResult {';
    if (!mutated.includes(sigFrom)) throw new Error('Мутация не найдена в score-roll.ts: сигнатура');
    mutated = mutated.replace(sigFrom, 'export function scoreRoll(faces: readonly Face[], location?: string): ScoreRollResult {');
    // Искажение суммы в Пустыне (нарушение AC-4: расчёт обязан быть идентичен).
    const retFrom = 'return { total, breakdown, leftover };';
    if (!mutated.includes(retFrom)) throw new Error('Мутация не найдена в score-roll.ts: return');
    mutated = mutated.replace(retFrom, "return { total: location === 'desert' ? total + 1 : total, breakdown, leftover };");
    mutated = mutated
      .replaceAll("from '../core/state'", "from './state.mjs'")
      .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
      .replaceAll("from '../core/run'", "from './run.mjs'")
      .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
      .replaceAll("from '../core/rng'", "from './rng.mjs'")
      .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'score-roll-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    const mod = (await import(pathToFileURL(file).href)) as ScoreRollModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: предикат видимости ───

describe('story-004 AC-1: desertVisibility — разбивка/сумма видимы вне Пустыни, скрыты в Пустыне до раскрытия', () => {
  test('glade (окно accepted) → разбивка/сумма/грани видимы', () => {
    const state = acceptedWithTable(FACES, 'glade');
    const v = desertVisibility(state);
    expect(v.breakdownVisible).toBe(true);
    expect(v.totalVisible).toBe(true);
    expect(v.facesVisible).toBe(true);
    expect(v.gmOverrideEnabled).toBe(true);
  });

  test('desert (окно accepted, не раскрыто) → разбивка/сумма/грани скрыты', () => {
    const state = acceptedWithTable(FACES, 'desert');
    const v = desertVisibility(state);
    expect(v.breakdownVisible).toBe(false);
    expect(v.totalVisible).toBe(false);
    expect(v.facesVisible).toBe(false);
    expect(v.gmOverrideEnabled).toBe(false);
  });

  test('предикат чист: state/RNG не меняются, повторный вызов идентичен', () => {
    const state = acceptedWithTable(FACES, 'desert');
    const snapshot = JSON.stringify(state);
    const rngBefore = state.rng;
    const v1 = desertVisibility(state);
    const v2 = desertVisibility(state);
    expect(v1).toEqual(v2);
    expect(JSON.stringify(state)).toBe(snapshot);
    expect(state.rng).toBe(rngBefore);
  });

  test('после раскрытия (desertRevealed=true) desert → разбивка/сумма/грани видимы', () => {
    const state = acceptedWithTable(FACES, 'desert', { desertRevealed: true });
    const v = desertVisibility(state);
    expect(v.breakdownVisible).toBe(true);
    expect(v.totalVisible).toBe(true);
    expect(v.facesVisible).toBe(true);
  });

  test('отсутствие флага раскрытия эквивалентно false (desert скрыт)', () => {
    const absent = acceptedWithTable(FACES, 'desert');
    const explicitFalse = acceptedWithTable(FACES, 'desert', { desertRevealed: false });
    expect(desertVisibility(absent)).toEqual(desertVisibility(explicitFalse));
    expect(desertVisibility(absent).breakdownVisible).toBe(false);
  });

  test('вне Пустыни флаг раскрытия на видимость не влияет (всё видно)', () => {
    const glade = acceptedWithTable(FACES, 'glade');
    const gladeRevealed = acceptedWithTable(FACES, 'glade', { desertRevealed: true });
    expect(desertVisibility(glade)).toEqual(desertVisibility(gladeRevealed));
    expect(desertVisibility(glade).breakdownVisible).toBe(true);
  });

  test('без боя (battle=null) всё видимо, оверрайд доступен', () => {
    const state = { ...acceptedWithTable(FACES, 'glade'), battle: null };
    const v = desertVisibility(state);
    expect(v.breakdownVisible).toBe(true);
    expect(v.totalVisible).toBe(true);
    expect(v.gmOverrideEnabled).toBe(true);
  });

  test('мутация «видимость не зависит от локации» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: hiddenUntilReveal всегда false (скрытие игнорирует Пустыню).
    const { mod, cleanup } = await loadVisibilityMutant([
      { from: 'const hiddenUntilReveal = desert && !revealed;', to: 'const hiddenUntilReveal = false;' },
    ]);
    try {
      const state = acceptedWithTable(FACES, 'desert');
      const v = mod.desertVisibility(state);
      // Мутант показывает разбивку в Пустыне — инвариант AC-1 нарушен.
      expect(v.breakdownVisible).toBe(true);
    } finally {
      cleanup();
    }
    // Реальный предикат скрывает разбивку в Пустыне.
    expect(desertVisibility(acceptedWithTable(FACES, 'desert')).breakdownVisible).toBe(false);
  });
});

// ─── AC-2: запрет оверрайда в Пустыне ───

describe('story-004 AC-2: GM_OVERRIDE в Пустыне отклоняется (state/RNG/журнал не меняются); вне Пустыни принят', () => {
  const legal = allSingles(FACES);

  test('desert accepted + легальная разбивка → reject с русской причиной, state referentially equal', () => {
    const state = acceptedWithTable(FACES, 'desert');
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
    assertReject(t, state);
    expect(t.rejected).toBe('Оверрайд недоступен в Пустыне: грани скрыты');
    expect(t.state.overrideBreakdown ?? null).toBeNull();
  });

  test('desert: RNG/журнал не меняются при reject (потоки и хеш-цепочка те же)', () => {
    const state = acceptedWithTable(FACES, 'desert');
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    expect(t.state.rng.world).toBe(state.rng.world);
    expect(t.state.journal).toBe(state.journal);
    expect(t.state.journal.length).toBe(state.journal.length);
    expect(t.state.journal.hash).toBe(state.journal.hash);
  });

  test('desert: даже отмена (пустая разбивка) отклоняется — gate ДО отмены/validateBreakdown', () => {
    const state = acceptedWithTable(FACES, 'desert');
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: [] });
    assertReject(t, state);
    expect(t.rejected).toBe('Оверрайд недоступен в Пустыне: грани скрыты');
  });

  test('desert после раскрытия: оверрайд всё равно недоступен (gate по локации, грани скрыты §8.4)', () => {
    const state = acceptedWithTable(FACES, 'desert', { desertRevealed: true });
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
    assertReject(t, state);
    expect(t.rejected).toBe('Оверрайд недоступен в Пустыне: грани скрыты');
  });

  test('glade тот же оверрайд принят (story-003): overrideBreakdown зафиксирован', () => {
    const state = acceptedWithTable(FACES, 'glade');
    const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
    assertAccept(t, state);
    expect(t.state.overrideBreakdown).toEqual(legal);
    expect(t.state.phase).toBe('accepted');
  });

  test('прочие локации (не Пустыня) оверрайд принимают в окне', () => {
    for (const location of ['volcano', 'iceberg', 'swamp', 'cursed_house'] as LocationId[]) {
      const state = acceptedWithTable(FACES, location);
      const t = reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
      assertAccept(t, state);
      expect(t.state.overrideBreakdown).toEqual(legal);
    }
  });

  test('мутация «оверрайд в Пустыне проходит» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: gate Пустыни удалён (условие никогда не срабатывает).
    const { mod, cleanup } = await loadReducerMutant([
      { from: "if (state.battle?.location === 'desert') {", to: 'if (false) {' },
    ]);
    try {
      const state = acceptedWithTable(FACES, 'desert');
      const t = mod.reduce(state, { type: 'GM_OVERRIDE', breakdown: legal });
      // Мутант принимает оверрайд в Пустыне — инвариант AC-2 нарушен.
      expect(t.rejected).toBeNull();
    } finally {
      cleanup();
    }
    // Реальный reducer отклоняет оверрайд в Пустыне.
    const state = acceptedWithTable(FACES, 'desert');
    expect(reduce(state, { type: 'GM_OVERRIDE', breakdown: legal }).rejected).not.toBeNull();
  });
});

// ─── AC-3: границы скрытия E22 ───

describe('story-004 AC-3: границы E22 — зачётность/остаток закреплений/HP врага видны; сумма/разбивка/закреплённая часть/грани атаки врага скрыты', () => {
  /** Банк с закреплённой частью > 0 (AC-3: закреплённая часть скрыта в Пустыне). */
  const lockedBank = {
    current: 110,
    locked: 100,
    lockedBreakdown: [{ kind: 'combo', combo: 'set', dice: [dieId(0), dieId(1), dieId(2)], score: 100 }] as Breakdown,
    breakdown: scoreRoll(FACES).breakdown,
  };

  test('desert до раскрытия: зачётность костей видна (какие можно перебросить)', () => {
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    const v = desertVisibility(state);
    expect(v.scoringVisible).toBe(true);
  });

  test('desert до раскрытия: остаток закреплений виден', () => {
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    expect(desertVisibility(state).locksRemainingVisible).toBe(true);
  });

  test('desert до раскрытия: сумма/разбивка/закреплённая часть/превью скрыты', () => {
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    const v = desertVisibility(state);
    expect(v.totalVisible).toBe(false);
    expect(v.breakdownVisible).toBe(false);
    expect(v.lockedVisible).toBe(false);
    expect(v.previewVisible).toBe(false);
    // Закреплённая часть фактически > 0, но скрыта (не обнуляется — только видимость).
    expect(state.bank.locked).toBeGreaterThan(0);
  });

  test('desert до раскрытия: грани атаки врага скрыты (E22)', () => {
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    expect(desertVisibility(state).enemyAttackFacesVisible).toBe(false);
  });

  test('desert: фактический HP врага виден, не замораживается (§8.4 Маг)', () => {
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    const v = desertVisibility(state);
    expect(v.enemyHpVisible).toBe(true);
    // HP врага — фактическое значение из состояния, предикат его не меняет.
    expect(state.battle?.enemy.hp).toBe(37);
  });

  test('раскрытие (desertRevealed=true) открывает сумму/разбивку/закреплённую часть/превью', () => {
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank, desertRevealed: true });
    const v = desertVisibility(state);
    expect(v.totalVisible).toBe(true);
    expect(v.breakdownVisible).toBe(true);
    expect(v.lockedVisible).toBe(true);
    expect(v.previewVisible).toBe(true);
    expect(v.facesVisible).toBe(true);
  });

  test('контракт раскрытия: флаг сериализуем, RECORD/сгорание оркеструют turn-machine-007/008', () => {
    // Здесь — контракт поля: флаг читается предикатом и переживает JSON round-trip.
    const hidden = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    expect(desertVisibility(hidden).breakdownVisible).toBe(false);
    // Оркестрация turn-machine устанавливает флаг при ЗАПИСИ/сгорании (фикстурно):
    const revealed: RunState = { ...hidden, desertRevealed: true };
    expect(desertVisibility(revealed).breakdownVisible).toBe(true);
    const restored = JSON.parse(JSON.stringify(revealed)) as RunState;
    expect(restored.desertRevealed).toBe(true);
    expect(desertVisibility(restored).breakdownVisible).toBe(true);
  });

  test('glade: все поля видимы (закреплённая часть/грани атаки врага не скрыты)', () => {
    const state = acceptedWithTable(FACES, 'glade', { bank: lockedBank });
    const v = desertVisibility(state);
    expect(v.lockedVisible).toBe(true);
    expect(v.enemyAttackFacesVisible).toBe(true);
    expect(v.totalVisible).toBe(true);
    expect(v.breakdownVisible).toBe(true);
  });

  test('мутация «закреплённая часть видна в Пустыне» → тест падает (чувствительность); откат чист', async () => {
    // Мутант: lockedVisible всегда true (закреплённая часть не скрывается).
    const { mod, cleanup } = await loadVisibilityMutant([
      { from: 'lockedVisible: !hiddenUntilReveal,', to: 'lockedVisible: true,' },
    ]);
    try {
      const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
      const v = mod.desertVisibility(state);
      // Мутант показывает закреплённую часть в Пустыне — инвариант AC-3 нарушен.
      expect(v.lockedVisible).toBe(true);
    } finally {
      cleanup();
    }
    // Реальный предикат скрывает закреплённую часть в Пустыне.
    const state = acceptedWithTable(FACES, 'desert', { bank: lockedBank });
    expect(desertVisibility(state).lockedVisible).toBe(false);
  });
});

// ─── AC-4: расчёт идентичен ───

describe('story-004 AC-4: расчёт в Пустыне идентичен расчёту вне Пустыни (те же грани → та же сумма/разбивка); различается только предикат', () => {
  test('scoreRoll на одинаковых гранях: desert vs glade → сумма/разбивка идентичны', () => {
    const desert = acceptedWithTable(FACES, 'desert');
    const glade = acceptedWithTable(FACES, 'glade');
    const faces = FACES;
    const desertScore = scoreRoll(desert.table.map(({ face }) => face));
    const gladeScore = scoreRoll(glade.table.map(({ face }) => face));
    expect(desertScore).toEqual(gladeScore);
    expect(desertScore.total).toBe(110);
    expect(scoreRoll(faces)).toEqual(desertScore);
  });

  test('EVALUATE_ROLL: сумма/разбивка в состоянии идентичны desert vs glade (начисление — turn-machine-004)', () => {
    const desert = acceptedWithTable(FACES, 'desert');
    const glade = acceptedWithTable(FACES, 'glade');
    const desertEval = reduce(desert, { type: 'EVALUATE_ROLL' });
    const gladeEval = reduce(glade, { type: 'EVALUATE_ROLL' });
    assertAccept(desertEval, desert);
    assertAccept(gladeEval, glade);
    // Каркас EVALUATE_ROLL не начисляет банк (turn-machine-004); стол/грани те же,
    // авто-разбивка по фактическим граням идентична в обеих локациях.
    const desertAuto = scoreRoll(desertEval.state.table.map(({ face }) => face));
    const gladeAuto = scoreRoll(gladeEval.state.table.map(({ face }) => face));
    expect(desertAuto).toEqual(gladeAuto);
    expect(desertEval.state.table.map(({ face }) => face)).toEqual(gladeEval.state.table.map(({ face }) => face));
  });

  test('различается только предикат видимости: расчёт тот же, видимость разная', () => {
    const desert = acceptedWithTable(FACES, 'desert');
    const glade = acceptedWithTable(FACES, 'glade');
    // Расчёт идентичен.
    expect(scoreRoll(desert.table.map(({ face }) => face)))
      .toEqual(scoreRoll(glade.table.map(({ face }) => face)));
    // Предикат видимости различается.
    expect(desertVisibility(desert)).not.toEqual(desertVisibility(glade));
    expect(desertVisibility(desert).breakdownVisible).toBe(false);
    expect(desertVisibility(glade).breakdownVisible).toBe(true);
  });

  test('HP врага фактический в обеих локациях (не замораживается)', () => {
    const desert = acceptedWithTable(FACES, 'desert');
    const glade = acceptedWithTable(FACES, 'glade');
    expect(desert.battle?.enemy.hp).toBe(glade.battle?.enemy.hp);
    expect(desert.battle?.enemy.hp).toBe(37);
    expect(desertVisibility(desert).enemyHpVisible).toBe(true);
    expect(desertVisibility(glade).enemyHpVisible).toBe(true);
  });

  test('мутация «Пустыня меняет расчёт» → тест падает (чувствительность); откат чист', async () => {
    // Мутант scoreRoll(faces, location): в Пустыне сумма искажена (+1) — AC-4 нарушен.
    const { mod, cleanup } = await loadScoreRollLocationMutant();
    try {
      const desertTotal = mod.scoreRoll(FACES, 'desert').total;
      const gladeTotal = mod.scoreRoll(FACES, 'glade').total;
      // Мутант даёт разные суммы для одинаковых граней — инвариант AC-4 нарушен.
      expect(desertTotal).not.toBe(gladeTotal);
    } finally {
      cleanup();
    }
    // Реальный scoreRoll не зависит от локации: одинаковые грани → одинаковая сумма.
    expect(scoreRoll(FACES).total).toBe(110);
    const desert = acceptedWithTable(FACES, 'desert');
    const glade = acceptedWithTable(FACES, 'glade');
    expect(scoreRoll(desert.table.map(({ face }) => face)))
      .toEqual(scoreRoll(glade.table.map(({ face }) => face)));
  });
});

// ─── Чистота/детерминизм, сериализуемость и изоляция модуля ───

describe('story-004: чистота предиката, сериализуемость флага, изоляция и data-driven модуля', () => {
  test('desertVisibility детерминирован: одинаковый state → одинаковый результат', () => {
    const state = acceptedWithTable(FACES, 'desert');
    expect(desertVisibility(state)).toEqual(desertVisibility(state));
  });

  test('флаг desertRevealed сериализуем (JSON round-trip без потерь)', () => {
    const state = acceptedWithTable(FACES, 'desert', { desertRevealed: true });
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(restored.desertRevealed).toBe(true);
    expect(restored).toEqual(state);
    expect(desertVisibility(restored)).toEqual(desertVisibility(state));
  });

  test('visibility.ts — 0 нарушений изоляции engine и 0 хардкода игровых значений', () => {
    expect(scanIsolation(readFileSync(visibilityPath, 'utf8'), 'scoring/visibility.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(visibilityPath, 'utf8'), 'src/engine/src/scoring/visibility.ts', gameValues)).toEqual([]);
  });

  test('reducer.ts — 0 нарушений изоляции engine и 0 хардкода (gate Пустыни)', () => {
    expect(scanIsolation(readFileSync(reducerPath, 'utf8'), 'core/reducer.ts')).toEqual([]);
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(reducerPath, 'utf8'), 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
  });

  test('предикат не мутирует state при любых локациях/флаге (вход неизменен)', () => {
    for (const location of ['desert', 'glade', 'volcano'] as LocationId[]) {
      for (const revealed of [undefined, false, true]) {
        const state = acceptedWithTable(FACES, location, revealed === undefined ? {} : { desertRevealed: revealed });
        const snapshot = JSON.stringify(state);
        desertVisibility(state);
        expect(JSON.stringify(state)).toBe(snapshot);
      }
    }
  });
});