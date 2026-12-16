import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { firstDivergence, journalsEqual } from '../../../src/engine/src/core/journal';
import * as journalMod from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import { replay, serializeRun } from '../../../src/engine/src/core/replay';
import type { ReplayReference, RunRecord } from '../../../src/engine/src/core/replay';
import * as reducerMod from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import * as stateMod from '../../../src/engine/src/core/state';
import type { RunState } from '../../../src/engine/src/core/state';
import { scanSource } from './support/engine-isolation-scanner';

// Story-003 (foundation-replay): replay(record, reference?) — детерминированное
// проигрывание, инкрементальное сравнение, отказ версии. Источник — ADR-0010
// (ревизия 2026-11-20), ADR-0006, control-manifest Foundation, канон design/RULES.md.
// QA-кейсы story (QL-STORY-READY 2026-11-23, REP-003 AC-1..3). Все проверки
// детерминированы (фикстуры seed=42, без Math.random/таймеров/DOM); мутации — во
// временных копиях os.tmpdir с откатом (rmSync, try/finally).
//
// SCOPE: replay от createInitialState(record.version) + последовательный reduce;
// удерживаемых состояний ≤2 (prev/current), массив снимков НЕ материализуется;
// инкрементальное сравнение с reference (хеш-цепочка журнала O(1) + ветви RunState),
// без полной сериализации на шаг. AC-4 (равенство режимов) — отдельный интеграционный
// файл replay_modes.test.ts. Behavioral-партия altar→roll→броски DEFERRED Core
// turn-machine: из blank-state достижимы INIT_RUN/SET_AUTO_ROLLS (фаза altar).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const replayPath = join(engineSrc, 'core', 'replay.ts');

/** Сид фикстур story (QA: seed=42). */
const SEED = 42;

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Канонический INIT_RUN с материализованным сидом (позиционные CharacterId). */
function initAction(seed: number = SEED): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['char-a'] };
}

/** Запись из одного INIT_RUN (валидна: первый action INIT_RUN с сидом). */
function initRecord(seed: number = SEED): RunRecord {
  const afterInit = reduce(blankState(), initAction(seed)).state;
  return serializeRun(afterInit, [initAction(seed)]);
}

/** Прямая reduce-цепочка от blank-state (эталон для сверки final). */
function playChain(actions: readonly Action[]): RunState {
  let s = blankState();
  for (const a of actions) {
    const t = reduce(s, a);
    if (t.rejected !== null) throw new Error(`Неожиданный reject в прямой цепочке: ${t.rejected}`);
    s = t.state;
  }
  return s;
}

/** Эталонный прогон: массив состояний ПОСЛЕ каждого действия (golden-харнес). */
function referenceOf(actions: readonly Action[]): ReplayReference {
  const states: RunState[] = [];
  let s = blankState();
  for (const a of actions) {
    const t = reduce(s, a);
    if (t.rejected !== null) throw new Error(`Неожиданный reject в эталоне: ${t.rejected}`);
    s = t.state;
    states.push(s);
  }
  return { states };
}

/** Длинная валидная запись: INIT_RUN + N×SET_AUTO_ROLLS (достижимо из blank-state). */
function longRecord(n: number): RunRecord {
  const actions: Action[] = [initAction()];
  for (let i = 0; i < n; i++) actions.push({ type: 'SET_AUTO_ROLLS', enabled: i % 2 === 0 });
  const afterInit = reduce(blankState(), initAction()).state;
  return serializeRun(afterInit, actions);
}

/** Рекурсивная заморозка (deep-frozen входы — проверка отсутствия мутаций). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(obj);
  }
  return obj;
}

/** Непустая русская причина (контракт отказа ADR-0010). */
function expectRussian(text: string | undefined): void {
  expect(typeof text).toBe('string');
  expect((text as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(text as string)).toBe(true);
}

// ─── Seam счёта удерживаемых состояний (тестовый счётчик, не GC) ───

/**
 * Извлекает тело функции replay из исходника (от сигнатуры до следующего
 * top-level объявления). Используется статическим сканом и мутантом «массив
 * снимков»: продуктовый код не содержит тестовой инструментации.
 */
function replayBody(src: string): string {
  const start = src.indexOf('export function replay(');
  if (start < 0) throw new Error('replay не найден в исходнике');
  const rest = src.slice(start + 1);
  const next = rest.search(/\n(?:export )?(?:function|type|const) /);
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
}

/**
 * Seam счёта удерживаемых состояний (QA AC-1: тестовый счётчик, не GC/
 * FinalizationRegistry). В мутант-копию replay внедряется сэмплирование РЕАЛЬНО
 * удерживаемых привязок (prev/current + массив снимков, если есть): после каждого
 * шага считается число уникальных удерживаемых состояний. Продуктовый replay
 * удерживает ≤2 (prev/current); мутация «массив снимков» накапливает все N →
 * счётчик растёт с N (структурный тест красный).
 */
const RETENTION_SEAM = `
let __peakLive = 0;
function __sample(...states) {
  const held = new Set();
  for (const s of states) {
    if (Array.isArray(s)) { for (const x of s) held.add(x); }
    else if (s !== undefined && s !== null) held.add(s);
  }
  if (held.size > __peakLive) __peakLive = held.size;
}
function __peak() { return __peakLive; }
`;

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReplayModule = {
  replay: typeof replay;
  serializeRun: typeof serializeRun;
  __peak?: () => number;
};

/**
 * Загружает мутант replay.ts: runtime-зависимости (reducer/state/journal/
 * mode-equality + транзитивные) стираются в .mjs-копии рядом, спецификаторы
 * переписываются на них (конвенция reducer_rng_gate/init_run; прецедент story-002
 * deviation 2). Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadReplayMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
  inject = '',
): Promise<{ mod: ReplayModule; cleanup: () => void; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-replay003-mutant-'));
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
    if (inject.length > 0) src = `${src}\n${inject}\n`;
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
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (конвенция
    // reducer_contract/init_run). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReplayModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }), dir };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: последовательный reduce, O(1) снимков ───

describe('story-003 AC-1: replay — последовательный reduce от createInitialState, удерживаемых ≤2', () => {
  test('валидная запись N=50 → createInitialState×1(record.version), reduce×N по порядку, ok:true, final=прямая цепочка', () => {
    const record = longRecord(49); // INIT_RUN + 49 SET_AUTO_ROLLS = 50 actions
    const n = record.actions.length;
    expect(n).toBe(50);
    const ci = vi.spyOn(stateMod, 'createInitialState');
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(record);
      expect(result.ok).toBe(true);
      expect(result.divergedAt).toBeUndefined();
      expect(result.error).toBeUndefined();
      // Ровно 1 вызов createInitialState с record.version (+ blank-заполнитель не вызывается при успехе).
      expect(ci.mock.calls.length).toBe(1);
      expect(ci.mock.calls[0][0]).toBe(record.version);
      // Ровно N вызовов reduce по порядку действий.
      expect(rd.mock.calls.length).toBe(n);
      for (let i = 0; i < n; i++) {
        expect(rd.mock.calls[i][1]).toEqual(record.actions[i]);
      }
      // final совпадает с прямой reduce-цепочкой.
      expect(result.final).toEqual(playChain(record.actions));
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('N=1 ([INIT_RUN]) → createInitialState×1, reduce×1, final=прямая цепочка', () => {
    const record = initRecord();
    const ci = vi.spyOn(stateMod, 'createInitialState');
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(record);
      expect(result.ok).toBe(true);
      expect(ci.mock.calls.length).toBe(1);
      expect(rd.mock.calls.length).toBe(1);
      expect(result.final).toEqual(playChain(record.actions));
      expect(result.final.phase).toBe('altar');
      expect(result.final.journal.length).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('seam удерживаемых состояний ≤2 (тестовый счётчик): продуктовый replay не накапливает массив снимков', async () => {
    // Инжектируем сэмплирование удерживаемых привязок (prev/current) после каждого
    // шага в мутант-копию продуктового replay (логика не меняется): пик live ≤2.
    const { mod, cleanup } = await loadReplayMutant(
      [{ from: 'current = transition.state;', to: 'current = transition.state; __sample(prev, current);' }],
      `${RETENTION_SEAM}\nexport { __peak };`,
    );
    try {
      const record = longRecord(49);
      const result = mod.replay(record);
      expect(result.ok).toBe(true);
      // prev/current — единственные удерживаемые; пик live ≤2.
      expect(mod.__peak!()).toBeLessThanOrEqual(2);
      expect(mod.__peak!()).toBe(2);
    } finally {
      cleanup();
    }
  });

  test('мутация «массив снимков» → seam удерживаемых растёт с N (структурный тест красный); откат → ≤2', async () => {
    // Мутант накапливает ВСЕ состояния в массив (O(N²) памяти, запрещён ADR-0010).
    const { mod, cleanup, dir } = await loadReplayMutant(
      [
        { from: 'let prev: RunState = initial.state;', to: 'const __snapshots: RunState[] = []; let prev: RunState = initial.state;' },
        { from: 'current = transition.state;', to: 'current = transition.state; __snapshots.push(current); __sample(prev, current, __snapshots);' },
      ],
      `${RETENTION_SEAM}\nexport { __peak };`,
    );
    try {
      const record = longRecord(49);
      mod.replay(record);
      // Мутация: удерживаемых >2 (растёт с N) → структурный тест AC-1 красный.
      expect(mod.__peak!()).toBeGreaterThan(2);
      expect(mod.__peak!()).toBe(record.actions.length);
    } finally {
      cleanup();
    }
    expect(existsSync(dir)).toBe(false);
    // Откат: продуктовый replay снова удерживает ≤2 (зелёный).
    const clean = await loadReplayMutant(
      [{ from: 'current = transition.state;', to: 'current = transition.state; __sample(prev, current);' }],
      `${RETENTION_SEAM}\nexport { __peak };`,
    );
    try {
      clean.mod.replay(longRecord(49));
      expect(clean.mod.__peak!()).toBeLessThanOrEqual(2);
    } finally {
      clean.cleanup();
    }
  });

  test('статический скан тела replay: нет массива снимков (push состояний) и нет полной JSON-сериализации на шаг', () => {
    const src = readFileSync(replayPath, 'utf8');
    const body = replayBody(src);
    // Нет накопления массива состояний (push/spread-массив снимков).
    expect(body).not.toMatch(/\.push\s*\(\s*(?:current|prev|transition\.state|initial\.state)/);
    expect(body).not.toMatch(/snapshots|states\s*\.push|allStates|history\s*\.push/);
    // Нет полной сериализации состояния на шаг (JSON.stringify(state)).
    expect(body).not.toMatch(/JSON\s*\.\s*stringify/);
    // Удерживаемые prev/current объявлены как let (≤2), не массив.
    expect(body).toMatch(/let prev: RunState/);
    expect(body).toMatch(/let current: RunState/);
  });

  test('инкрементальное сравнение: журнал сверяется O(1) journalsEqual (хеш+длина), без поэлементного обхода на идентичном эталоне', () => {
    // Идентичный эталон: journalsEqual (корневой hash+length) даёт true за O(1);
    // firstDivergence (поэлементный обход) НЕ вызывается — расхождения нет.
    const record = longRecord(20);
    const reference = referenceOf(record.actions);
    const fd = vi.spyOn(journalMod, 'firstDivergence');
    try {
      const result = replay(record, reference);
      expect(result.ok).toBe(true);
      expect(fd).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// ─── AC-2: несовместимая версия не проигрывается ───

describe('story-003 AC-2: несовместимая версия → отказ с русской причиной, 0 вызовов reduce', () => {
  test.each([
    ['current+1', RUN_STATE_VERSION + 1],
    ['неизвестная 999', 999],
    ['current-1', RUN_STATE_VERSION - 1],
  ])('version=%s → {ok:false, русская причина}, reduce×0, молчаливого проигрывания нет', (_label, version) => {
    const record: RunRecord = { ...initRecord(), version };
    const ci = vi.spyOn(stateMod, 'createInitialState');
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(record);
      expect(result.ok).toBe(false);
      expectRussian(result.error);
      expect(result.divergedAt).toBeUndefined();
      // Проверка версии ДО проигрывания: createInitialState(record.version) — первый
      // вызов; reduce×0 (действия не проигрываются). Второй вызов createInitialState —
      // blank-заполнитель обязательного поля final текущей версии (не проигрывание).
      expect(ci.mock.calls[0][0]).toBe(version);
      expect(rd.mock.calls.length).toBe(0);
      // final — blank-заполнитель текущей версии, НЕ проигрывание записи.
      expect(result.final.journal.length).toBe(0);
      expect(result.final.phase).toBe('setup');
      expect(result.final.version).toBe(RUN_STATE_VERSION);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('version===current → ok:true (положительный контроль)', () => {
    const record = initRecord();
    expect(record.version).toBe(RUN_STATE_VERSION);
    const result = replay(record);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.final).toEqual(playChain(record.actions));
  });

  test('мутация «играть любую версию» (skip проверки) → молчаливое проигрывание (тест красный); откат → отказ reduce×0', async () => {
    // Мутант: проверка версии отключена — createInitialState(record.version) всегда
    // подменяется текущей версией (молчаливое проигрывание, запрещено ADR-0010).
    const { mod, cleanup, dir } = await loadReplayMutant([
      { from: 'const initial = createInitialState(record.version);', to: 'const initial = createInitialState(RUN_STATE_VERSION);' },
    ]);
    try {
      const record: RunRecord = { ...initRecord(), version: 999 };
      const result = mod.replay(record);
      // Мутация: несовместимая версия проиграна молча → ok:true и журнал пополнен
      // (INIT_RUN принят) — AC-2 был бы красным. reduce мутанта — отдельный экземпляр
      // модуля, поэтому доказательство — результат самого мутанта (ok/journal), не шпион.
      expect(result.ok).toBe(true);
      expect(result.final.journal.length).toBeGreaterThan(0);
      expect(result.final.phase).toBe('altar');
    } finally {
      cleanup();
    }
    expect(existsSync(dir)).toBe(false);
    // Откат: продуктовый replay снова отказывает (reduce×0). Запись строится ДО
    // шпиона (фикстура initRecord сама вызывает reduce — не считать её вызовом replay).
    const rollbackRecord: RunRecord = { ...initRecord(), version: 999 };
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(rollbackRecord);
      expect(result.ok).toBe(false);
      expectRussian(result.error);
      expect(rd.mock.calls.length).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// ─── AC-3: детерминизм, reject-и, divergedAt ───

describe('story-003 AC-3: детерминизм, reject при проигрывании, divergedAt по эталону', () => {
  test('два прогона одной записи → идентичный final (journal.hash+length, rng.world/playerRolls, HP/стол/банк)', () => {
    const record = initRecord();
    const a = replay(record);
    const b = replay(record);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.final.journal.hash).toBe(b.final.journal.hash);
    expect(a.final.journal.length).toBe(b.final.journal.length);
    expect(a.final.rng.world).toEqual(b.final.rng.world);
    expect(a.final.rng.playerRolls).toEqual(b.final.rng.playerRolls);
    expect(a.final.party).toEqual(b.final.party); // HP
    expect(a.final.table).toEqual(b.final.table); // стол
    expect(a.final.bank).toEqual(b.final.bank); // банк
    expect(a.final).toEqual(b.final);
  });

  test('reject на шаге k → {ok:false, divergedAt:k, русская причина}; reject не в журнале, RNG не продвинут', () => {
    // Запись с нелегальным action на индексе k=1: ROLL в фазе altar (недостижим).
    const record: RunRecord = { ...initRecord(), actions: [initAction(), { type: 'ROLL' }] };
    const before = playChain([initAction()]); // состояние до шага k
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(record);
      expect(result.ok).toBe(false);
      expect(result.divergedAt).toBe(1);
      expectRussian(result.error);
      // reject не попал в журнал: длина/хеш как до шага k.
      expect(result.final.journal.length).toBe(before.journal.length);
      expect(result.final.journal.hash).toBe(before.journal.hash);
      // RNG на шаге k не продвинут; final структурно равен состоянию до шага k
      // (reject возвращает тот же объект внутри цепочки replay; before построен
      // отдельной цепочкой, поэтому сверка структурная, не ссылочная).
      expect(result.final.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
      expect(result.final.rng.world.state).toBe(before.rng.world.state);
      expect(result.final).toEqual(before);
      // Проигрывание остановлено: reduce вызван k+1 раз (шаги 0..k), не N.
      expect(rd.mock.calls.length).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('два reject подряд → фиксируется первый (divergedAt=k первого)', () => {
    // ROLL (reject в altar) затем EVALUATE_ROLL (тоже reject) — первый на индексе 1.
    const record: RunRecord = {
      ...initRecord(),
      actions: [initAction(), { type: 'ROLL' }, { type: 'EVALUATE_ROLL' }],
    };
    const result = replay(record);
    expect(result.ok).toBe(false);
    expect(result.divergedAt).toBe(1);
    expect(result.final.journal.length).toBe(1); // только INIT_RUN
  });

  test('reference идентичный → ok:true, divergedAt отсутствует', () => {
    const record = longRecord(10);
    const reference = referenceOf(record.actions);
    const result = replay(record, reference);
    expect(result.ok).toBe(true);
    expect(result.divergedAt).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.final).toEqual(playChain(record.actions));
  });

  test('reference расхождение на индексе 0 (битый INIT_RUN) → divergedAt=0', () => {
    const record = initRecord(); // seed 42
    // Эталон с другим сидом → расхождение на первом действии.
    const reference = referenceOf([initAction(43)]);
    const result = replay(record, reference);
    expect(result.ok).toBe(false);
    expect(result.divergedAt).toBe(0);
    expectRussian(result.error);
    // Локализация firstDivergence подтверждает расхождение журнала на событии 0.
    expect(firstDivergence(result.final.journal, reference.states[0].journal)).toBe(0);
  });

  test('reference расхождение на последнем индексе → divergedAt=N-1', () => {
    const actions: Action[] = [initAction(), { type: 'SET_AUTO_ROLLS', enabled: true }, { type: 'SET_AUTO_ROLLS', enabled: false }];
    const afterInit = reduce(blankState(), initAction()).state;
    const record = serializeRun(afterInit, actions);
    const reference = referenceOf(actions);
    // Портим последнее эталонное состояние (ветвь банка) → расхождение на последнем шаге.
    const last = reference.states[reference.states.length - 1];
    const corrupted: RunState = { ...last, gold: last.gold + 1 };
    const badRef: ReplayReference = { states: [...reference.states.slice(0, -1), corrupted] };
    const result = replay(record, badRef);
    expect(result.ok).toBe(false);
    expect(result.divergedAt).toBe(actions.length - 1);
    expectRussian(result.error);
  });

  test('без reference divergedAt отсутствует при успешном проигрывании', () => {
    const result = replay(longRecord(15));
    expect(result.ok).toBe(true);
    expect(result.divergedAt).toBeUndefined();
  });

  test('инкрементальное сравнение: журнал сверяется O(1) journalsEqual; расхождение журнала локализует firstDivergence', () => {
    const record = initRecord();
    const reference = referenceOf([initAction(43)]);
    const result = replay(record, reference);
    expect(result.ok).toBe(false);
    // Журналы расходятся (разный сид → разные params события INIT_RUN).
    expect(journalsEqual(result.final.journal, reference.states[0].journal)).toBe(false);
    expect(firstDivergence(result.final.journal, reference.states[0].journal)).toBe(0);
  });

  test('чистота: deep-frozen запись не мутируется; повторный вызов идентичен; шпионы Math.random/Date.now не вызваны', () => {
    const record = deepFreeze(longRecord(10));
    const before = JSON.stringify(record);
    const randomSpy = vi.spyOn(Math, 'random');
    const dateNowSpy = vi.spyOn(Date, 'now');
    const perfSpy = vi.spyOn(performance, 'now');
    try {
      const a = replay(record);
      const b = replay(record);
      expect(a.final).toEqual(b.final);
      expect(JSON.stringify(record)).toBe(before);
      expect(randomSpy).not.toHaveBeenCalled();
      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('структурный скан replay.ts: 0 нарушений изоляции; импорты только относительные (нет DOM/Storage/React)', () => {
    const src = readFileSync(replayPath, 'utf8');
    expect(scanSource(src, 'core/replay.ts')).toEqual([]);
    const specs = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      expect(spec.startsWith('./') || spec.startsWith('../')).toBe(true);
    }
    expect(src).not.toMatch(/\b(localStorage|sessionStorage|document|window)\b/);
  });
});
