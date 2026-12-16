import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { serializeRun } from '../../../src/engine/src/core/replay';
import type { RunRecord } from '../../../src/engine/src/core/replay';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { scanSource } from './support/engine-isolation-scanner';

// Story-001 (foundation-replay): формат RunRecord и валидация записи serializeRun.
// Источник — ADR-0010 (ревизия 2026-11-20), ADR-0006 (нормализация сида >>>0),
// control-manifest Foundation, канон design/RULES.md. Все проверки детерминированы
// (фикстуры, без Math.random/таймеров/DOM); мутации выполняются во временных копиях
// в os.tmpdir и откатываются (rmSync), in-memory мутации записи — без файлов.
//
// Обработчик INIT_RUN (story-002) ещё не реализован: каркасный reduce не
// материализует state.seed. Фикстуры состояния строятся напрямую (конвенция
// reducer_contract.test.ts makeState), а проигрывание до story-003 — прямой
// reduce-цепочкой (AC-1).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const replayPath = join(engineSrc, 'core', 'replay.ts');

// ─── Детерминированные фикстуры ───

/** Потоки RNG из сида (createRngStreams нормализует >>>0 внутри, ADR-0006). */
function streams(seed: number) {
  const r = createRngStreams(seed);
  if (!r.ok) throw new Error(r.reason);
  return r.streams;
}

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/**
 * Состояние с заданным сидом/фазой. Сид материализуется напрямую — это работа
 * обработчика INIT_RUN (story-002); до его реализации фикстура воспроизводит
 * результат (seed + rng из сида), как makeState в reducer_contract.test.ts.
 */
function makeState(seed: number, phase: Phase = 'altar'): RunState {
  return { ...blankState(), seed, rng: streams(seed), phase };
}

/** Канонический INIT_RUN с материализованным сидом (ADR-0010). */
function initAction(seed: number): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['p1'] };
}

/** INIT_RUN с произвольным (в т.ч. невалидным) seed — для негативных кейсов AC-2. */
function initActionRaw(seed: unknown): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['p1'] } as unknown as Action;
}

/** INIT_RUN без поля seed (optional в union; app обязан материализовать до логирования). */
function initActionNoSeed(): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], initiative: ['p1'] };
}

/** QA-лог AC-1: INIT_RUN + ROLL + ENTER_FACES(полные грани) + GM_OVERRIDE(разбивка) + EVALUATE_ROLL. */
function qaLog(seed = 42): Action[] {
  return [
    initAction(seed),
    { type: 'ROLL' },
    { type: 'ENTER_FACES', faces: { 'die-1': 1, 'die-2': 5, 'die-3': 3 } },
    {
      type: 'GM_OVERRIDE',
      breakdown: [
        { kind: 'combo', combo: 'set', dice: ['die-1', 'die-2', 'die-3'], score: 100 },
        { kind: 'single', face: 5, die: 'die-2', score: 10 },
      ],
    },
    { type: 'EVALUATE_ROLL' },
  ];
}

/** Прямая reduce-цепочка (проигрывание до story-003 replay(record)). */
function playChain(start: RunState, actions: Action[]): RunState {
  let s = start;
  for (const a of actions) s = reduce(s, a).state;
  return s;
}

/** Рекурсивная заморозка (deep-frozen входы AC-1/AC-3). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
  }
  return obj;
}

/** Отказ serializeRun — throw Error с непустой русской причиной (AC-2). */
function expectRussianThrow(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  if (!(caught instanceof Error)) throw new Error('serializeRun не выбросил Error');
  expect(caught.message.length).toBeGreaterThan(0);
  expect(caught.message).toMatch(/[а-яА-ЯёЁ]/);
}

/** Сид первого INIT_RUN через дискриминант union (проверяемое сужение, без cast). */
function seedOfFirst(actions: Action[]): number | undefined {
  const first = actions[0];
  if (first.type !== 'INIT_RUN') throw new Error('первый action не INIT_RUN');
  return first.seed;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReplayModule = { serializeRun: typeof serializeRun };

/**
 * Загружает мутант replay.ts. story-003 (replay) добавил runtime-импорты
 * (reducer/state/journal/mode-equality) — стираем их и транзитивные зависимости
 * в .mjs-копии рядом, спецификаторы переписываем на них (конвенция
 * reducer_rng_gate/init_run; прецедент story-002 deviation 2). Мутация обязана
 * найтись в исходнике. Ассерты тестов не меняются.
 */
async function loadReplayMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReplayModule; cleanup: () => void; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-replay-mutant-'));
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
      ['reducer', 'core/reducer.ts'],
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
    ] as const;
    for (const [name, rel] of deps) {
      const depSrc = readFileSync(join(engineSrc, rel), 'utf8');
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(depSrc, { mode: 'strip' }), 'utf8');
    }
    let src = readFileSync(replayPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!src.includes(from)) throw new Error(`Мутация не найдена в replay.ts: ${from}`);
      src = src.replace(from, to);
    }
    const rewrite = (text: string): string =>
      text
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
        .replaceAll("from './reducer'", "from './reducer.mjs'")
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
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
    src = rewrite(src);
    for (const [name] of deps) {
      if (name === 'registry' || name === 'journal' || name === 'rng' || name === 'action') continue;
      const depFile = join(dir, `${name}.mjs`);
      writeFileSync(depFile, rewrite(readFileSync(depFile, 'utf8')), 'utf8');
    }
    const file = join(dir, 'replay-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as ReplayModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }), dir };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: формат RunRecord, порядок, JSON round-trip ───

describe('story-001 AC-1: RunRecord {version,seed,actions}; порядок и JSON round-trip без потерь', () => {
  test('валидная запись → RunRecord{version=state.version, seed=state.seed=actions[0].seed}; actions поэлементно в том же порядке', () => {
    // Сконфигурированный RunState: reduce(blank, INIT_RUN) → фаза altar; сид
    // материализуется фикстурой (обработчик INIT_RUN — story-002).
    const afterInit = reduce(blankState(), initAction(42)).state;
    const state: RunState = { ...afterInit, seed: 42, rng: streams(42) };
    const actions = deepFreeze(qaLog(42));

    const record = serializeRun(state, actions);

    expect(record.version).toBe(state.version);
    expect(record.seed).toBe(state.seed);
    expect(record.seed).toBe(42);
    expect(record.seed).toBe(seedOfFirst(actions));
    // Форма RunRecord — ровно {version, seed, actions} (ADR-0010).
    expect(Object.keys(record).sort()).toEqual(['actions', 'seed', 'version']);
    // Поэлементное deep-equal в том же порядке.
    expect(record.actions.length).toBe(actions.length);
    for (let i = 0; i < actions.length; i += 1) {
      expect(record.actions[i]).toEqual(actions[i]);
    }
    // record.actions — новый массив (не ссылка на вход).
    expect(record.actions).not.toBe(actions);
  });

  test('JSON round-trip (stringify→parse) без потерь полей/порядка; проигрывание record2 === прямая reduce-цепочка', () => {
    const state = makeState(42);
    const actions = qaLog(42);
    const record = serializeRun(state, actions);

    const json = JSON.stringify(record);
    const record2 = JSON.parse(json) as RunRecord;
    expect(record2).toEqual(record);
    expect(JSON.stringify(record2)).toBe(json);
    // В payload нет undefined/NaN (JSON-unsafe): round-trip без потерь это доказывает.
    expect(json).not.toContain('NaN');
    expect(json).not.toContain('undefined');

    // Проигрывание до story-003 — прямая reduce-цепочка от blank-state.
    const start = blankState();
    const direct = playChain(start, actions);
    const fromRecord = playChain(start, record2.actions);
    expect(fromRecord).toEqual(direct);
    expect(fromRecord.journal.hash).toBe(direct.journal.hash);
    expect(fromRecord.journal.length).toBe(direct.journal.length);
    expect(fromRecord.rng).toEqual(direct.rng);
    expect(fromRecord.table).toEqual(direct.table);
    expect(fromRecord.bank).toEqual(direct.bank);
    expect(fromRecord.party).toEqual(direct.party);
    expect(fromRecord.phase).toBe(direct.phase);
  });

  test('запись из одного INIT_RUN допустима; вложенные payload (грани/разбивка) сохраняются', () => {
    const state = makeState(42);
    const single = [initAction(42)];
    const record = serializeRun(state, single);
    expect(record.actions.length).toBe(1);
    expect(record.actions[0]).toEqual(single[0]);
    expect(record.seed).toBe(42);

    // Вложенные payload ENTER_FACES/GM_OVERRIDE без потерь полей.
    const full = serializeRun(state, qaLog(42));
    const round = JSON.parse(JSON.stringify(full)) as RunRecord;
    expect(round.actions[2]).toEqual(full.actions[2]); // ENTER_FACES faces
    expect(round.actions[3]).toEqual(full.actions[3]); // GM_OVERRIDE breakdown
  });

  test('мутация record.actions (push/замена/reverse) не затрагивает входной лог', () => {
    const state = makeState(42);
    const actions = qaLog(42);
    const before = JSON.stringify(actions);
    const len = actions.length;
    const record = serializeRun(state, actions);

    record.actions.push({ type: 'ROLL' });
    record.actions[0] = { type: 'NEW_RUN' };
    record.actions.reverse();

    expect(JSON.stringify(actions)).toBe(before);
    expect(actions.length).toBe(len);
    expect(actions[0]).toEqual(initAction(42));
  });

  test('порядок observable: ROLL↔EVALUATE_ROLL — некоммутирующие действия, журнал при проигрывании расходится', () => {
    // Фикстура фазы roll (makeState-конвенция): ROLL и EVALUATE_ROLL приняты
    // каркасным reduce, их перестановка наблюдаемо меняет журнал.
    const start = makeState(42, 'roll');
    const actions: Action[] = [initAction(42), { type: 'ROLL' }, { type: 'EVALUATE_ROLL' }];
    const record = serializeRun(start, actions);

    const direct = playChain(start, actions);
    const swapped: Action[] = [initAction(42), { type: 'EVALUATE_ROLL' }, { type: 'ROLL' }];
    const swappedFinal = playChain(start, swapped);

    // Некоммутирующие: журнал (хеш-цепочка + длина) расходится.
    expect(direct.journal.hash).not.toBe(swappedFinal.journal.hash);
    expect(direct.journal.length).not.toBe(swappedFinal.journal.length);
    // Перестановка в записи ломает порядок/round-trip AC-1.
    const recSwapped: RunRecord = { ...record, actions: swapped };
    expect(recSwapped.actions).not.toEqual(record.actions);
    expect(JSON.stringify(recSwapped)).not.toBe(JSON.stringify(record));
  });
});

// ─── AC-2: валидация записи, русская причина (throw Error) ───

describe('story-001 AC-2: валидация INIT_RUN/сида; отказ — throw Error с русской причиной', () => {
  test('пустой массив actions → отказ (русская причина)', () => {
    expectRussianThrow(() => serializeRun(makeState(42), []));
  });

  test('первый action не INIT_RUN (ROLL первым) → отказ', () => {
    const actions: Action[] = [{ type: 'ROLL' }, initAction(42)];
    expectRussianThrow(() => serializeRun(makeState(42), actions));
  });

  test('INIT_RUN без seed / seed не число / нецелое → отказ (параметризовано)', () => {
    const state = makeState(42);
    const invalid: Action[] = [
      initActionNoSeed(),          // без seed (undefined)
      initActionRaw('42'),         // строка
      initActionRaw(4.5),          // нецелое
      initActionRaw(NaN),          // NaN
    ];
    for (const first of invalid) {
      expectRussianThrow(() => serializeRun(state, [first]));
    }
  });

  test('расхождение сверки: state.seed=42 при actions[0].seed=43 → отказ (строгое равенство)', () => {
    expectRussianThrow(() => serializeRun(makeState(42), [initAction(43)]));
  });

  test('целый сид вне [0,2^32) нормализуется >>>0 в state.seed, но сырой в логе → строгая сверка отклоняет', () => {
    // ADR-0006: state.seed = raw>>>0; лог хранит сырой raw → расхождение → отказ.
    for (const raw of [2 ** 32, -1]) {
      const normalized = raw >>> 0;
      const state: RunState = { ...blankState(), seed: normalized, rng: streams(raw), phase: 'altar' };
      expect(state.seed).not.toBe(raw);
      expectRussianThrow(() => serializeRun(state, [initActionRaw(raw)]));
    }
  });

  test('положительный контроль: seed=0 и seed=2^32−1 валидны; record.seed совпадает с actions[0].seed', () => {
    for (const seed of [0, 2 ** 32 - 1]) {
      const state = makeState(seed);
      const record = serializeRun(state, [initAction(seed)]);
      expect(record.seed).toBe(seed);
      expect(record.seed).toBe(seedOfFirst(record.actions));
      expect(record.version).toBe(state.version);
    }
  });

  test('валидная запись проходит; отказ не возвращает RunRecord (throw, не error-поле)', () => {
    const state = makeState(42);
    const record = serializeRun(state, qaLog(42));
    expect(record).toEqual({ version: state.version, seed: 42, actions: qaLog(42) });
    // Канал отказа — именно throw (сигнатура ADR без error-поля).
    expect(() => serializeRun(state, [])).toThrow(Error);
  });
});

// ─── AC-3: чистота и детерминизм ───

describe('story-001 AC-3: serializeRun чистая — детерминизм, без мутаций/часов/DOM/Storage', () => {
  test('два вызова с идентичными deep-frozen входами → deep-equal и JSON-идентичны; входы не изменены; шпионы не вызваны', () => {
    const state = deepFreeze(makeState(42));
    const actions = deepFreeze(qaLog(42));
    const stateJson = JSON.stringify(state);
    const actionsJson = JSON.stringify(actions);

    const randomSpy = vi.spyOn(Math, 'random');
    const dateNowSpy = vi.spyOn(Date, 'now');
    const perfSpy = vi.spyOn(performance, 'now');
    // Шпион new Date(): подмена конструктора счётчиком (восстанавливается в finally).
    const RealDate = globalThis.Date;
    let newDateCalls = 0;
    const DateSpy = class extends RealDate {
      constructor(...args: ConstructorParameters<DateConstructor>) {
        super(...args);
        newDateCalls += 1;
      }
    } as unknown as DateConstructor;
    globalThis.Date = DateSpy;

    try {
      const r1 = serializeRun(state, actions);
      const r2 = serializeRun(state, actions);
      expect(r1).toEqual(r2);
      expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
      // frozen-входы не вызывают throw (функция не пишет); структура не изменена.
      expect(JSON.stringify(state)).toBe(stateJson);
      expect(JSON.stringify(actions)).toBe(actionsJson);
      // Недетерминированные источники не использованы.
      expect(randomSpy).not.toHaveBeenCalled();
      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
      expect(newDateCalls).toBe(0);
    } finally {
      globalThis.Date = RealDate;
      vi.restoreAllMocks();
    }
  });

  test('результат зависит только от входов: вызовы между другими reduce идентичны', () => {
    const state = makeState(42);
    const actions = qaLog(42);
    const r1 = serializeRun(state, actions);
    // Посторонний переход (не трога входы serializeRun).
    reduce(makeState(7, 'roll'), { type: 'ROLL' });
    const r2 = serializeRun(state, actions);
    expect(r1).toEqual(r2);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });

  test('структурный скан replay.ts: 0 нарушений изоляции; импорты только относительные type-импорты (нет DOM/Storage/React)', () => {
    const src = readFileSync(replayPath, 'utf8');
    expect(scanSource(src, 'core/replay.ts')).toEqual([]);
    // Все import-спецификаторы относительные (engine допускает только их, ADR-0001).
    const specs = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      expect(spec.startsWith('./') || spec.startsWith('../')).toBe(true);
    }
    // Нет платформенных глобалов в коде (DOM/Storage).
    expect(src).not.toMatch(/\b(localStorage|sessionStorage|document|window)\b/);
  });
});

// ─── AC-4: мутационная чувствительность (с откатом) ───

describe('story-001 AC-4: мутационная чувствительность с откатом; рабочее дерево без изменений', () => {
  test('(a) отключение валидации INIT_RUN/сида → тест отказа AC-2 красный; после отката зелёный', async () => {
    const { mod, cleanup, dir } = await loadReplayMutant([
      { from: 'if (actions.length === 0) {', to: 'if (false) {' },
      { from: "if (first.type !== 'INIT_RUN') {", to: 'if (false) {' },
      { from: "if (typeof seed !== 'number' || !Number.isInteger(seed)) {", to: 'if (false) {' },
      { from: 'if (state.seed !== seed) {', to: 'if (false) {' },
    ]);
    try {
      const state = makeState(42);
      const rollFirst: Action[] = [{ type: 'ROLL' }, initAction(42)];
      const mismatch: Action[] = [initAction(43)];

      // Реальный модуль отклоняет (AC-2 зелёный).
      expectRussianThrow(() => serializeRun(state, rollFirst));
      expectRussianThrow(() => serializeRun(state, mismatch));

      // Мутант: валидация отключена → запись принимается (AC-2 был бы красным).
      expect(() => mod.serializeRun(state, rollFirst)).not.toThrow();
      const rec = mod.serializeRun(state, mismatch);
      expect(rec.seed).toBe(42); // сверка отключена → расхождение не ловится
      expect(rec.actions[0]).toEqual(initAction(43));
    } finally {
      cleanup();
    }
    // Откат подтверждён: временный каталог удалён, реальный модуль снова отклоняет.
    expect(existsSync(dir)).toBe(false);
    expectRussianThrow(() => serializeRun(makeState(42), [initAction(43)]));
    expectRussianThrow(() => serializeRun(makeState(42), [{ type: 'ROLL' }, initAction(42)]));
  });

  test('(b) перестановка некоммутирующих ROLL↔EVALUATE_ROLL в записи → тест порядка AC-1 красный; после отката зелёный', () => {
    const start = makeState(42, 'roll');
    const actions: Action[] = [initAction(42), { type: 'ROLL' }, { type: 'EVALUATE_ROLL' }];
    const record = serializeRun(start, actions);

    // Мутация записи (in-memory, без файлов): меняем местами ROLL и EVALUATE_ROLL.
    const iRoll = record.actions.findIndex((a) => a.type === 'ROLL');
    const iEval = record.actions.findIndex((a) => a.type === 'EVALUATE_ROLL');
    expect(iRoll).toBeGreaterThanOrEqual(0);
    expect(iEval).toBeGreaterThanOrEqual(0);
    const mutated: RunRecord = { ...record, actions: [...record.actions] };
    const tmp = mutated.actions[iRoll];
    mutated.actions[iRoll] = mutated.actions[iEval];
    mutated.actions[iEval] = tmp;

    // Тест порядка AC-1 под мутацией — красный (порядок/round-trip нарушены).
    expect(mutated.actions).not.toEqual(actions);
    expect(JSON.stringify(mutated)).not.toBe(JSON.stringify(record));
    // Проигрывание мутированной записи расходится с прямой цепочкой (журнал).
    const direct = playChain(start, actions);
    const mutatedFinal = playChain(start, mutated.actions);
    expect(mutatedFinal.journal.hash).not.toBe(direct.journal.hash);

    // Откат: исходная запись снова проходит тест порядка (зелёный).
    expect(record.actions).toEqual(actions);
    expect(JSON.stringify(record)).toBe(JSON.stringify(serializeRun(start, actions)));
    expect(playChain(start, record.actions).journal.hash).toBe(direct.journal.hash);
  });
});