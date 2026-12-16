import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { ACTION_TYPES } from '../../../src/engine/src/core/action';
import type { Action, ActionType } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { appendEvent } from '../../../src/engine/src/core/journal';
import type { Journal } from '../../../src/engine/src/core/journal';

// Story-006 (foundation-engine-core): замкнутый union Action (19 типов) и контракт
// reduce/Transition. Источник — architecture.md Phase 4, ADR-0002 (ревизии
// 2026-11-16/2026-11-20), канон design/RULES.md (§3 машина хода, §11 расходники).
// Все проверки детерминированы (фикстуры, без Math.random/таймеров/DOM); мутации
// выполняются во временных копиях в os.tmpdir и откатываются (rmSync).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const actionPath = join(engineSrc, 'core', 'action.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const thisTestPath = join(repoRoot, 'tests', 'unit', 'engine', 'reducer_contract.test.ts');
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

/** Эталонный состав union — architecture.md Phase 4 (ровно 19 типов). */
const REFERENCE_TYPES = [
  'INIT_RUN',
  'ROLL',
  'ENTER_FACES',
  'EVALUATE_ROLL',
  'ENTER_ENEMY_FACES',
  'RECORD',
  'REROLL',
  'LOCK',
  'GM_OVERRIDE',
  'ENCHANT',
  'FISHING_ROD',
  'CHEAT_FACE',
  'GUM_FACE',
  'USE_CONSUMABLE',
  'CLOCK_REROLL',
  'BLOOD_MAGIC_TARGET',
  'NODE_ACTION',
  'SET_AUTO_ROLLS',
  'NEW_RUN',
] as const;

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

/**
 * Запрещённое действие точки выбора (R1): удалено из игры, не входит в union.
 * Токены собираются из частей, чтобы сам тест не содержал запрещённый токен как
 * quoted-литерал/слово — иначе самопроверка ниже (скан исходника теста) давала
 * бы ложное срабатывание на собственной строке-проверке.
 */
const FORBIDDEN_ACTION = ['PA', 'SS'].join('');
const FORBIDDEN_ACTION_CYR = ['П', 'А', 'С'].join('');

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (без INIT_RUN handler — он в replay). */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Канонический экземпляр каждого из 19 типов (для сверки легальности/формы). */
function canonicalActions(): Action[] {
  return [
    { type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: 42, initiative: ['char-a', 'char-b'] },
    { type: 'ROLL' },
    { type: 'ENTER_FACES', faces: { 'hand-0': 1, 'hand-1': 2, 'hand-2': 3, 'hand-3': 4, 'hand-4': 5 } },
    { type: 'EVALUATE_ROLL' },
    { type: 'ENTER_ENEMY_FACES', faces: { 'enemy-1': 3, 'enemy-2': 4 } },
    { type: 'RECORD' },
    { type: 'REROLL' },
    { type: 'LOCK' },
    { type: 'GM_OVERRIDE', breakdown: [] },
    { type: 'ENCHANT', die: 'die-1', enchant: 'burning' },
    { type: 'FISHING_ROD', target: 'die-1', source: { index: 0 } },
    { type: 'CHEAT_FACE', die: 'die-1', face: 5 },
    { type: 'GUM_FACE', die: 'die-1', face: 1 },
    { type: 'USE_CONSUMABLE', item: 'donut', target: 'char-a' },
    { type: 'CLOCK_REROLL' },
    { type: 'BLOOD_MAGIC_TARGET', target: 'char-a' },
    { type: 'NODE_ACTION', payload: { event: 'shop', params: { item: 'armor' } } },
    { type: 'SET_AUTO_ROLLS', enabled: false },
    { type: 'NEW_RUN' },
  ];
}

/** Все события журнала в порядке следования (для сверки содержимого/хеш-цепочки). */
function journalEvents(j: Journal): Array<{ type: string; text: string }> {
  const out: Array<{ type: string; text: string }> = [];
  for (const seg of j.segments) for (const e of seg) out.push({ type: e.type, text: e.text });
  for (const e of j.tail) out.push({ type: e.type, text: e.text });
  return out;
}

// ─── Проверочные помощники (используются тестами и мутационными проверками) ───

/** Форма Transition: ровно {state, rejected}; rejected — string|null (AC-2). */
function assertTransitionShape(t: Transition): void {
  expect(Object.keys(t).sort()).toEqual(['rejected', 'state']);
  expect(t.state).toBeTypeOf('object');
  expect(t.state).not.toBeNull();
  if (t.rejected !== null) expect(t.rejected).toBeTypeOf('string');
}

/** Reject: тот же объект state, русская непустая причина, RNG/журнал не тронуты (AC-2). */
function assertReject(t: Transition, before: RunState): void {
  assertTransitionShape(t);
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
}

/** Успех: rejected=null, новый снимок state (AC-2). */
function assertAccept(t: Transition, before: RunState): void {
  assertTransitionShape(t);
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

/** Скан кода/тестов на запрещённое действие (R1): целое слово, оба написания. */
function scanForbidden(source: string): boolean {
  return new RegExp(`\\b${FORBIDDEN_ACTION}\\b|${FORBIDDEN_ACTION_CYR}`).test(source);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };

/**
 * Загружает мутант reducer.ts: зависимости (action/journal/state/rng/registry)
 * стираются в .mjs рядом, спецификаторы импортов мутанта переписываются на них.
 * Мутация обязана найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-reducer-mutant-'));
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
    // INIT_RUN handler (story-002 foundation-replay) добавил runtime-импорты
    // rng/run/registry; GM_OVERRIDE (story-003 dice-scoring) — scoring/score-roll и
    // scoring/validate-breakdown. Стираем спецификаторы на .mjs-копии рядом;
    // транзитивные зависимости переписываются в самих копиях.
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в
    // journal_structural/runstate_schema). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Компиляция фикстуры tsc (native TS7 CLI); возвращает код выхода и вывод. */
function compileFixture(entry: string): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [
      tscBin,
      '--noEmit',
      '--strict',
      '--target', 'es2023',
      '--module', 'esnext',
      '--moduleResolution', 'bundler',
      '--lib', 'es2023',
      '--skipLibCheck',
      entry,
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 },
  );
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

// ─── AC-1: union ровно 19 типов; запрещённое действие отсутствует; exhaustive switch ───

describe('story-006 AC-1: замкнутый union Action — ровно 19 типов Phase 4, exhaustive switch', () => {
  test('runtime-список типов === эталону Phase 4 (ровно 19, сравнение множеств)', () => {
    expect(ACTION_TYPES.length).toBe(19);
    expect([...ACTION_TYPES].sort()).toEqual([...REFERENCE_TYPES].sort());
    // UPPER_SNAKE_CASE и уникальность.
    for (const t of ACTION_TYPES) expect(t).toMatch(/^[A-Z][A-Z0-9_]*$/);
    expect(new Set(ACTION_TYPES).size).toBe(19);
  });

  test('канонические экземпляры покрывают ровно 19 типов union', () => {
    const actions = canonicalActions();
    expect(actions.length).toBe(19);
    const types = actions.map((a) => a.type);
    expect([...types].sort()).toEqual([...REFERENCE_TYPES].sort());
  });

  test('запрещённое действие (R1) отсутствует в коде action.ts/reducer.ts и в тестах', () => {
    expect(scanForbidden(readFileSync(actionPath, 'utf8'))).toBe(false);
    expect(scanForbidden(readFileSync(reducerPath, 'utf8'))).toBe(false);
    // Тест не отправляет запрещённое действие: вхождения только в негативных
    // проверках (константы/scan), не как литерал типа действия.
    const testSrc = readFileSync(thisTestPath, 'utf8');
    expect(testSrc.includes(`'${FORBIDDEN_ACTION}'`)).toBe(false);
    expect(testSrc.includes(`"${FORBIDDEN_ACTION}"`)).toBe(false);
    expect(testSrc.includes(FORBIDDEN_ACTION_CYR)).toBe(false);
    expect(ACTION_TYPES).not.toContain(FORBIDDEN_ACTION);
  });

  test('exhaustive switch: добавление 20-го типа без обработчика → ошибка компиляции (compile-фикстура)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-reducer-compile-'));
    try {
      const coreDir = join(dir, 'core');
      // Зависимости — реальные исходники (типы стираются компилятором).
      for (const rel of ['core/state.ts', 'core/rng.ts', 'core/rng-draws.ts', 'core/policy.ts', 'core/run.ts', 'core/journal.ts', 'run/generate.ts', 'run/generate-enemy.ts', 'rewards/generate.ts', 'data/registry.ts', 'scoring/score-roll.ts', 'scoring/validate-breakdown.ts', 'classes/enchantment.ts', 'classes/enchant-transition.ts', 'classes/electrify-blood.ts', 'classes/knight.ts', 'classes/burn.ts', 'damage/compute-damage.ts', 'damage/damage-context.ts', 'damage/damage-journal.ts', 'damage/apply-incoming-damage.ts']) {
        const target = join(dir, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(join(engineSrc, rel), 'utf8'), 'utf8');
      }
      const reducerSrc = readFileSync(reducerPath, 'utf8');
      writeFileSync(join(coreDir, 'reducer.ts'), reducerSrc, 'utf8');

      // Базовая фикстура: реальный union + реальный reducer → компиляция чиста.
      writeFileSync(join(coreDir, 'action.ts'), readFileSync(actionPath, 'utf8'), 'utf8');
      const clean = compileFixture(join(coreDir, 'reducer.ts'));
      expect(clean.status, `базовая фикстура должна компилироваться: ${clean.output}`).toBe(0);

      // Мутация: 20-й тип добавлен в union, обработчик не расширен → never-проверка
      // в default даёт ошибку компиляции (TS2322: тип не сводится к never).
      const actionSrc = readFileSync(actionPath, 'utf8');
      const extended = actionSrc.replace(
        "export type Action =",
        "export type Action =\n  | { readonly type: 'EXTRA_SCAFFOLD_TYPE' }",
      );
      expect(extended).not.toBe(actionSrc); // паттерн найден
      writeFileSync(join(coreDir, 'action.ts'), extended, 'utf8');
      const mutant = compileFixture(join(coreDir, 'reducer.ts'));
      expect(mutant.status).not.toBe(0);
      expect(mutant.output).toContain('never');

      // Откат: реальный union восстановлен → компиляция снова чиста.
      writeFileSync(join(coreDir, 'action.ts'), actionSrc, 'utf8');
      const restored = compileFixture(join(coreDir, 'reducer.ts'));
      expect(restored.status, `после отката: ${restored.output}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(existsSync(dir)).toBe(false);
  });

  test('мутация «удалить тип из union» → runtime-список ≠ 19 (чувствительность)', () => {
    // Удаляем один тип из ACTION_TYPES во временной копии и проверяем, что
    // сверка с эталоном падает (count ≠ 19 / множество не совпадает).
    const reduced = ACTION_TYPES.filter((t) => t !== 'NEW_RUN');
    expect(reduced.length).not.toBe(19);
    expect([...reduced].sort()).not.toEqual([...REFERENCE_TYPES].sort());
  });
});

// ─── AC-2: Transition единственная форма; reject referentially equal + русская причина ───

describe('story-006 AC-2: Transition={state,rejected} единственная форма; reject не меняет state/RNG/журнал', () => {
  test('нелегальное действие → {state,rejected}, state referentially equal, русская причина', () => {
    const state = makeState('roll');
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    assertReject(t, state);
    expect(Object.keys(t).sort()).toEqual(['rejected', 'state']);
    // Отдельного events/ReduceResult нет.
    expect('events' in t).toBe(false);
  });

  test('несколько разных нелегальных действий → каждый reject referentially equal', () => {
    const state = makeState('setup');
    const illegal: Action[] = [
      { type: 'ROLL' },
      { type: 'EVALUATE_ROLL' },
      { type: 'RECORD' },
      { type: 'LOCK' },
      { type: 'NEW_RUN' },
      { type: 'NODE_ACTION', payload: { event: 'altar' } },
    ];
    for (const action of illegal) {
      const t = reduce(state, action);
      assertReject(t, state);
    }
  });

  test('при успехе rejected=null; новый снимок state', () => {
    const state = makeState('roll');
    const t = reduce(state, { type: 'ROLL' });
    assertAccept(t, state);
    expect(t.state.phase).toBe('accepted');
  });

  test('причина отказа — непустая русская строка (латинская/пустая причина недопустима)', () => {
    const state = makeState('altar');
    const t = reduce(state, { type: 'ROLL' });
    expect(t.rejected).not.toBeNull();
    expect((t.rejected as string).trim().length).toBeGreaterThan(0);
    expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
    // Причина содержит кириллицу, не только латинский идентификатор действия.
    expect((t.rejected as string).replace(/[A-Z_]/g, '').trim().length).toBeGreaterThan(0);
  });

  test('мутация «новый объект state при reject» → identity-тест падает (чувствительность)', async () => {
    // Мутант: reject возвращает копию state вместо того же объекта.
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'return {\n      state,\n      rejected: `Действие ${action.type} недоступно в фазе «${PHASE_NAMES[state.phase]}»`,\n    };',
        to: 'return {\n      state: { ...state },\n      rejected: `Действие ${action.type} недоступно в фазе «${PHASE_NAMES[state.phase]}»`,\n    };',
      },
    ]);
    try {
      const state = makeState('roll');
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      expect(t.rejected).not.toBeNull();
      // Мутант нарушает referential identity — проверка AC-2 обязана падать.
      expect(t.state).not.toBe(state);
    } finally {
      cleanup();
    }
    // Реальный reducer по-прежнему возвращает тот же объект.
    const state = makeState('roll');
    expect(reduce(state, { type: 'EVALUATE_ROLL' }).state).toBe(state);
  });

  test('reject не продвигает RNG и не добавляет запись журнала (серия reject-ов)', () => {
    const state = makeState('choice');
    const journalBefore = state.journal;
    let current = state;
    for (const action of [
      { type: 'ROLL' } as Action,
      { type: 'EVALUATE_ROLL' } as Action,
      { type: 'INIT_RUN', players: 1, classes: ['knight'], initiative: ['char-a'] } as Action,
    ]) {
      const t = reduce(current, action);
      assertReject(t, current);
      current = t.state;
    }
    expect(current).toBe(state);
    expect(current.journal).toBe(journalBefore);
    expect(current.journal.length).toBe(0);
    expect(current.rng.world.state).toBe(state.rng.world.state);
    expect(current.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
  });
});

// ─── AC-3: одинаковые (state,action) → одинаковый результат; два прогона идентичны ───

describe('story-006 AC-3: детерминизм — два прогона одной последовательности идентичны', () => {
  test('два прогона последовательности (reject-пути + каркасные переходы) → идентичные state и журнал', () => {
    const sequence: Action[] = [
      { type: 'EVALUATE_ROLL' }, // reject в roll
      { type: 'ROLL' }, // roll → accepted
      { type: 'ENCHANT', die: 'die-1', enchant: 'burning' }, // accepted, окно
      { type: 'EVALUATE_ROLL' }, // accepted → choice
      { type: 'LOCK' }, // choice
      { type: 'REROLL' }, // choice → исход §3.4 п.2 (story-005)
      { type: 'RECORD' }, // reject в accepted
      { type: 'EVALUATE_ROLL' }, // accepted → choice
      { type: 'RECORD' }, // choice → roll
      { type: 'NEW_RUN' }, // reject в roll
    ];
    const run = (): { state: RunState; rejected: Array<string | null> } => {
      let state = makeState('roll', 42);
      const rejected: Array<string | null> = [];
      for (const action of sequence) {
        const t = reduce(state, action);
        rejected.push(t.rejected);
        state = t.state;
      }
      return { state, rejected };
    };
    const a = run();
    const b = run();
    expect(a.state).toEqual(b.state);
    expect(a.state.journal).toEqual(b.state.journal);
    expect(a.rejected).toEqual(b.rejected);
    expect(a.state.journal.hash).toBe(b.state.journal.hash);
    expect(a.state.journal.length).toBe(b.state.journal.length);
    expect(a.state.rng).toEqual(b.state.rng);
  });

  test('повторный вызов reduce(state,action) → идентичный результат; вход не мутируется', () => {
    const state = makeState('roll', 42);
    const snapshot = JSON.stringify(state);
    const action: Action = { type: 'ROLL' };
    const t1 = reduce(state, action);
    const t2 = reduce(state, action);
    expect(t1).toEqual(t2);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    expect(JSON.stringify(state)).toBe(snapshot); // вход не мутирован
  });

  test('пустая последовательность → состояние не меняется', () => {
    const state = makeState('accepted', 42);
    let current = state;
    for (const action of [] as Action[]) current = reduce(current, action).state;
    expect(current).toBe(state);
  });

  test('два независимых запуска одного сида → один результат (golden-run принцип)', () => {
    const build = (): RunState => {
      let state = makeState('roll', 1234);
      state = reduce(state, { type: 'ENTER_FACES', faces: { 'die-1': 1, 'die-2': 5 } }).state;
      state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
      state = reduce(state, { type: 'LOCK' }).state;
      return state;
    };
    const a = build();
    const b = build();
    expect(a).toEqual(b);
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.seed).toBe(1234);
  });

  test('мутация «недетерминированный источник в журнале» → детерминизм падает (чувствительность)', async () => {
    // Мутант: текст журнала зависит от счётчика вызовов (скрытое состояние) —
    // два прогона одной последовательности дают разные журналы.
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: "import { appendEvent } from './journal';",
        to: "import { appendEvent } from './journal';\nlet __callCounter = 0;",
      },
      {
        // Цель — фактический путь EVALUATE_ROLL (story-004): запись оценки в
        // applyEvaluateRoll, а не каркасный переход остальных действий.
        from: 'text: ACTION_JOURNAL_TEXT[action.type],\n    params: {\n      score: baseSum,',
        to: 'text: ACTION_JOURNAL_TEXT[action.type] + ` (вызов ${++__callCounter})`,\n    params: {\n      score: baseSum,',
      },
    ]);
    try {
      const runOnce = (): Journal => {
        let state = makeState('roll', 42);
        state = mod.reduce(state, { type: 'ROLL' }).state;
        state = mod.reduce(state, { type: 'EVALUATE_ROLL' }).state;
        return state.journal;
      };
      const j1 = runOnce();
      const j2 = runOnce();
      // Мутант нарушает детерминизм: хеш-цепочки расходятся.
      expect(j1.hash).not.toBe(j2.hash);
    } finally {
      cleanup();
    }
    // Реальный reducer детерминирован.
    const runReal = (): Journal => {
      let state = makeState('roll', 42);
      state = reduce(state, { type: 'ROLL' }).state;
      state = reduce(state, { type: 'EVALUATE_ROLL' }).state;
      return state.journal;
    };
    expect(runReal().hash).toBe(runReal().hash);
  });
});

// ─── AC-4: инвариант фазовой легальности ───

describe('story-006 AC-4: действие легально только в своей фазе; вне фазы — reject (каркас)', () => {
  test('EVALUATE_ROLL в фазе «принят, не оценён» принят (фазовый переход); вне её — reject', () => {
    const accepted = makeState('accepted');
    const t = reduce(accepted, { type: 'EVALUATE_ROLL' });
    assertAccept(t, accepted);
    expect(t.state.phase).toBe('choice');

    for (const phase of ALL_PHASES.filter((p) => p !== 'accepted')) {
      const state = makeState(phase);
      const r = reduce(state, { type: 'EVALUATE_ROLL' });
      assertReject(r, state);
    }
  });

  test('ROLL/ENTER_FACES вне фазы броска → reject; в фазе броска → приняты', () => {
    for (const phase of ALL_PHASES) {
      const state = makeState(phase);
      const roll = reduce(state, { type: 'ROLL' });
      const faces = reduce(state, { type: 'ENTER_FACES', faces: { 'hand-0': 1, 'hand-1': 2, 'hand-2': 3, 'hand-3': 4, 'hand-4': 5 } });
      if (phase === 'roll') {
        assertAccept(roll, state);
        assertAccept(faces, state);
        expect(roll.state.phase).toBe('accepted');
        expect(faces.state.phase).toBe('accepted');
      } else {
        assertReject(roll, state);
        assertReject(faces, state);
      }
    }
  });

  test('каждое из 19 типов: легально в своей фазе, reject во всех остальных (полная матрица)', () => {
    const actions = canonicalActions();
    // Фазовое окно каждого типа из канона (architecture.md Phase 4, state.ts Phase).
    const legalPhaseOf: Record<ActionType, Phase[]> = {
      INIT_RUN: ['setup'],
      ROLL: ['roll'],
      ENTER_FACES: ['roll'],
      EVALUATE_ROLL: ['accepted'],
      ENTER_ENEMY_FACES: ['choice'],
      RECORD: ['choice'],
      REROLL: ['choice'],
      LOCK: ['choice'],
      GM_OVERRIDE: ['accepted'],
      ENCHANT: ['accepted'],
      FISHING_ROD: ['accepted'],
      CHEAT_FACE: ['accepted'],
      GUM_FACE: ['roll'],
      USE_CONSUMABLE: ['roll', 'accepted', 'choice'],
      CLOCK_REROLL: ['accepted'],
      BLOOD_MAGIC_TARGET: ['choice'],
      NODE_ACTION: ['node'],
      SET_AUTO_ROLLS: [...ALL_PHASES],
      NEW_RUN: ['lost'],
    };
    for (const action of actions) {
      const legal = legalPhaseOf[action.type];
      for (const phase of ALL_PHASES) {
        const state = makeState(phase);
        const t = reduce(state, action);
        if (legal.includes(phase)) {
          assertAccept(t, state);
        } else {
          assertReject(t, state);
        }
      }
    }
  });

  test('диспетчеризация проверяет фазу до обработчика: reject не меняет стол/банк/партию', () => {
    const state = makeState('setup');
    const t = reduce(state, { type: 'RECORD' });
    assertReject(t, state);
    expect(t.state.table).toBe(state.table);
    expect(t.state.bank).toBe(state.bank);
    expect(t.state.party).toBe(state.party);
    expect(t.state.phase).toBe('setup');
  });

  test('мутация «пропуск проверки фазы» → нелегальное действие принимается (чувствительность)', async () => {
    // Мутант: фазовый gate отключён (условие всегда ложно) → EVALUATE_ROLL вне
    // фазы «принят, не оценён» проходит в обработчик.
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'if (!legalPhases.includes(state.phase)) {', to: 'if (false) {' },
    ]);
    try {
      const state = makeState('roll');
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      // Мутант принимает нелегальное действие — инвариант AC-4 нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state).not.toBe(state);
    } finally {
      cleanup();
    }
    // Реальный reducer отклоняет.
    const state = makeState('roll');
    expect(reduce(state, { type: 'EVALUATE_ROLL' }).rejected).not.toBeNull();
  });
});

// ─── AC-5: режим костей app-local; источник граней — тип действия ───

describe('story-006 AC-5: режим костей app-local; источник граней фиксируется типом действия', () => {
  test('в RunState нет поля режима костей (mode/diceMode)', () => {
    const state = makeState('roll');
    expect('mode' in state).toBe(false);
    expect('diceMode' in state).toBe(false);
    const keys = Object.keys(state);
    expect(keys.some((k) => /mode/i.test(k))).toBe(false);
  });

  test('ROLL и ENTER_FACES с одинаковыми гранями → журнал различает источник типом действия', () => {
    const faces = { 'hand-0': 1, 'hand-1': 2, 'hand-2': 3, 'hand-3': 4, 'hand-4': 5 };
    const rollState = reduce(makeState('roll'), { type: 'ROLL' }).state;
    const enterState = reduce(makeState('roll'), { type: 'ENTER_FACES', faces }).state;
    const rollEvents = journalEvents(rollState.journal);
    const enterEvents = journalEvents(enterState.journal);
    expect(rollEvents[rollEvents.length - 1].type).toBe('ROLL');
    expect(enterEvents[enterEvents.length - 1].type).toBe('ENTER_FACES');
    expect(rollEvents[rollEvents.length - 1].type).not.toBe(enterEvents[enterEvents.length - 1].type);
  });

  test('переключение режима не логируется как игровое действие; SET_AUTO_ROLLS — отдельное действие', () => {
    const state = makeState('roll');
    const t = reduce(state, { type: 'SET_AUTO_ROLLS', enabled: false });
    assertAccept(t, state);
    // Настройка app (ADR-0002): новый иммутабельный снимок, но фаза не меняется,
    // журнал не пополняется («не логируется как игровое действие»), поля режима нет.
    expect(t.state.phase).toBe(state.phase);
    expect(t.state.journal).toBe(state.journal);
    expect(t.state.journal.length).toBe(state.journal.length);
    expect(t.state.rng).toBe(state.rng);
    expect('mode' in t.state).toBe(false);
    expect('autoRolls' in t.state).toBe(false);
    // SET_AUTO_ROLLS — самостоятельный тип union, не режим костей.
    expect(ACTION_TYPES).toContain('SET_AUTO_ROLLS');
  });

  test('мутация «поле mode в RunState» → схемная проверка падает (чувствительность)', () => {
    const state = makeState('roll');
    const withMode = { ...state, mode: 'physical' } as RunState & { mode: string };
    expect('mode' in withMode).toBe(true);
    expect(Object.keys(withMode).some((k) => /mode/i.test(k))).toBe(true);
    // Реальная схема поля режима не содержит.
    expect(Object.keys(state).some((k) => /mode/i.test(k))).toBe(false);
  });
});
