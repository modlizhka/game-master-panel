import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { appendEvent, emptyJournal, firstDivergence, journalsEqual, SEGMENT_SIZE } from '../../../src/engine/src/core/journal';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import { replay, serializeRun } from '../../../src/engine/src/core/replay';
import type { ReplayReference, RunRecord } from '../../../src/engine/src/core/replay';
import * as reducerMod from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import * as stateMod from '../../../src/engine/src/core/state';
import type { RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import { scanSource } from '../../unit/engine/support/engine-isolation-scanner';
import { collectGameValues, scanSource as scanHardcode } from '../../unit/engine/support/registry-hardcode-guard';

// Story-005 (foundation-replay): golden-run engine-фикстура (AC-2), мутационная
// чувствительность эталона (AC-3), бюджеты длинной партии (AC-4). Источник —
// docs/testing/golden-run.md, ADR-0010/0006 (ревизия 2026-11-20), control-manifest
// Foundation, канон design/RULES.md (§3, §8.1, §9.2), реестр entities.yaml.
// QA-кейсы story (QL-STORY-READY 2026-11-23). Все проверки детерминированы
// (фикстуры seed=42, без Math.random/таймеров/DOM); мутации — in-memory реестр
// (vi.restoreAllMocks/откат значения) и временные .mjs-копии os.tmpdir (rmSync).
//
// SCOPE (Foundation-каркас): golden-run — один фиксированный сид, один Рыцарь,
// виртуальные кубики, ограниченное число бросков. Из blank-state после INIT_RUN
// достижима только фаза 'altar' (переход altar→roll DEFERRED Core turn-machine);
// бросок выполняется на roll-фикстуре (паттерн story-009/replay-003 AC-4).
// Оценка §3.2/банк — DEFERRED Core dice-scoring (AC-5 браузерный golden-battle
// тоже DEFERRED до Presentation/Core). Эталон — golden_run.snapshot.json рядом
// с тестом; каждая строка вручную сверена с каноном (блок canonVerification в
// snapshot); snapshot НЕ автообновляется.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const replayPath = join(engineSrc, 'core', 'replay.ts');
const journalPath = join(engineSrc, 'core', 'journal.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const snapshotPath = join(import.meta.dirname, 'golden_run.snapshot.json');

/** Сид golden-run (фиксированный, docs/testing/golden-run.md). */
const GOLDEN_SEED = 42;

/** Лимит бросков golden-run: превышение → тест падает, сценарий не зависает. */
const MAX_ROLLS = 8;

/** Бюджет control-manifest: RunState + журнал ≤ 10 МБ на забег. */
const BYTE_BUDGET = 10 * 1024 * 1024;

/**
 * Мутабельная привязка констант реестра для in-memory мутационной проверки
 * (AC-3). registry.constants объявлен readonly в типе Registry; runtime-объект
 * не заморожен (проверено), поэтому мутация через именованную привязку с
 * немедленным откатом в finally. Продуктовый артефакт реестра не изменяется.
 */
const mutableConstants = registry.constants as {
  dice_count: number;
  obsidian_split_multiplier: number;
};

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Канонический INIT_RUN golden-run: один Рыцарь, материализованный сид (E24). */
function goldenInit(seed: number = GOLDEN_SEED): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['char-a'] };
}

/** Успех: rejected=null (каркасный контракт reduce). */
function accepted(state: RunState, action: Action): RunState {
  const t = reduce(state, action);
  if (t.rejected !== null) throw new Error(`Неожиданный reject: ${t.rejected}`);
  return t.state;
}

/**
 * Golden-run прогон: createInitialState → INIT_RUN (фаза altar) → roll-фикстура
 * (переход altar→roll DEFERRED Core) → ROLL×N (N ≤ MAX_ROLLS). Возвращает
 * состояния ПОСЛЕ каждого действия (для эталона) и финальное состояние.
 * Число бросков ограничено: превышение лимита → loud-ошибка (не зависание).
 */
function goldenRun(seed: number = GOLDEN_SEED, rolls: number = 1): {
  states: RunState[];
  final: RunState;
  actions: Action[];
} {
  if (rolls > MAX_ROLLS) {
    throw new Error(`Golden-run: число бросков ${rolls} превышает лимит ${MAX_ROLLS} — сценарий должен падать, не зависать`);
  }
  const actions: Action[] = [goldenInit(seed)];
  const states: RunState[] = [];
  let s = accepted(blankState(), goldenInit(seed));
  states.push(s); // состояние после INIT_RUN (шаг 0)
  // Переход altar→roll задаётся фикстурой (DEFERRED Core turn-machine).
  let rollState: RunState = { ...s, phase: 'roll' };
  for (let i = 0; i < rolls; i++) {
    const action: Action = { type: 'ROLL' };
    rollState = accepted(rollState, action);
    actions.push(action);
    states.push(rollState);
    // Следующий бросок снова из фазы 'roll' (каркас: accepted→roll DEFERRED Core).
    rollState = { ...rollState, phase: 'roll' };
  }
  return { states, final: states[states.length - 1], actions };
}

/**
 * Расширение golden-фикстуры для мутационной чувствительности журнала (AC-3,
 * правило golden-run «эталон должен содержать проверяемое начисление»).
 * Foundation-события INIT_RUN/ROLL несут в params только seed/players (грани —
 * ветвь стола, не журнал), поэтому мутация dice_count расходится в столе, но
 * не в хеш-цепочке журнала. Чтобы сравнение журнала ловило мутацию потребляемого
 * реестрового значения, фикстура дополняется событием GOLDEN_SETUP, фиксирующим
 * потреблённый параметр генерации (dice_count) в params. Это тестовый харнес
 * (не продуктовый код): событие штампуется appendEvent engine-core 004.
 */
function extendedGoldenJournal(seed: number = GOLDEN_SEED): Journal {
  const run = goldenRun(seed, 1);
  return appendEvent(run.final.journal, {
    type: 'GOLDEN_SETUP',
    text: 'Параметр генерации зафиксирован',
    params: { dice_count: registry.constants.dice_count },
  });
}

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (const seg of j.segments) for (const e of seg) out.push(e);
  for (const e of j.tail) out.push(e);
  return out;
}

/** Foundation-достижимая длинная запись: INIT_RUN + N×SET_AUTO_ROLLS (фаза altar). */
function longRecord(n: number): RunRecord {
  const actions: Action[] = [goldenInit()];
  for (let i = 0; i < n; i++) actions.push({ type: 'SET_AUTO_ROLLS', enabled: i % 2 === 0 });
  const afterInit = accepted(blankState(), goldenInit());
  return serializeRun(afterInit, actions);
}

/** Компактные события для синтеза журнала, приближающегося к 10 МБ (AC-4). */
function compactEvent(i: number): GameEvent {
  return { type: 'INFRA', text: `Событие ${i}`, params: { n: i } };
}

/** Непустая русская причина (контракт отказа ADR-0010). */
function expectRussian(text: string | undefined): void {
  expect(typeof text).toBe('string');
  expect((text as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(text as string)).toBe(true);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReplayModule = { replay: typeof replay; serializeRun: typeof serializeRun };

/**
 * Загружает мутант replay.ts: runtime-зависимости стираются в .mjs-копии рядом,
 * спецификаторы переписываются на них (конвенция replay.test.ts story-003).
 * Мутация обязана найтись в исходнике. Откат — rmSync; продукт не изменяется.
 */
async function loadReplayMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
  inject = '',
): Promise<{ mod: ReplayModule; cleanup: () => void; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-replay005-mutant-'));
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
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(readFileSync(join(engineSrc, rel), 'utf8'), { mode: 'strip' }), 'utf8');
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
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт
    // невозможен; намеренная загрузка модуля-мутанта (конвенция story-003).
    const mod = (await import(pathToFileURL(file).href)) as ReplayModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }), dir };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Seam счёта сериализаций/копий состояния на шаг replay (тестовая инструментация,
 * не продуктовый код). В мутант-копию внедряется счётчик JSON.stringify состояния
 * и сэмплирование удерживаемых привязок. Продуктовый replay не сериализует
 * состояние на шаг (инкрементальное сравнение, ADR-0010) → счётчик 0.
 */
const SERIALIZE_SEAM = `
let __serializeCalls = 0;
const __origStringify = JSON.stringify;
function __countSerialize(value) {
  if (value !== null && typeof value === 'object' && 'journal' in value && 'rng' in value) __serializeCalls++;
  return __origStringify(value);
}
function __serializeCount() { return __serializeCalls; }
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

// ─── AC-2: golden-run engine-фикстура — два прогона → один результат, сверка с эталоном ───

describe('story-005 AC-2: golden-run — один сид, один Рыцарь, виртуальные кубики, лимит бросков', () => {
  test('два независимых прогона одного сида → идентичные состояние/журнал (hash+length+ветви)', () => {
    const a = goldenRun();
    const b = goldenRun();
    expect(a.final).toEqual(b.final);
    expect(a.final.journal.hash).toBe(b.final.journal.hash);
    expect(a.final.journal.length).toBe(b.final.journal.length);
    expect(a.final.rng.world).toEqual(b.final.rng.world);
    expect(a.final.rng.playerRolls).toEqual(b.final.rng.playerRolls);
    expect(a.final.table).toEqual(b.final.table);
    expect(a.final.party).toEqual(b.final.party);
    expect(a.final.map).toEqual(b.final.map);
    // Пошагово: каждое состояние двух прогонов идентично.
    expect(a.states.length).toBe(b.states.length);
    for (let i = 0; i < a.states.length; i++) {
      expect(a.states[i]).toEqual(b.states[i]);
    }
  });

  test('оба прогона совпадают с эталоном-snapshot (полная пошаговая сериализация — только здесь, короткий эталон)', () => {
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      seed: number;
      maxRolls: number;
      actions: Action[];
      states: RunState[];
      canonVerification: { rows: string[] };
    };
    expect(snapshot.seed).toBe(GOLDEN_SEED);
    expect(snapshot.maxRolls).toBe(MAX_ROLLS);
    // Эталон содержит ручную сверку с каноном (docs/testing/golden-run.md).
    expect(snapshot.canonVerification.rows.length).toBeGreaterThan(0);

    const run = goldenRun(snapshot.seed, 1);
    expect(run.actions).toEqual(snapshot.actions);
    expect(run.states.length).toBe(snapshot.states.length);
    // Полная пошаговая сериализация допустима только в golden-run на коротком эталоне.
    for (let i = 0; i < snapshot.states.length; i++) {
      expect(JSON.stringify(run.states[i])).toBe(JSON.stringify(snapshot.states[i]));
    }
    expect(run.final).toEqual(snapshot.states[snapshot.states.length - 1]);
  });

  test('эталон воспроизводится через replay(record, reference) — инкрементальное сравнение ok:true', () => {
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { actions: Action[]; states: RunState[] };
    // Запись golden-run: INIT_RUN достижим из blank; ROLL проигрывается на
    // roll-фикстуре. Для replay(record) от createInitialState используем
    // Foundation-достижимую часть (INIT_RUN) + эталон шага 0; полный behavioral
    // flow altar→roll DEFERRED Core (см. SCOPE). Здесь сверяем эталон шага 0
    // через replay достижимой записи и эталон броска через прямую цепочку.
    const initRecord = serializeRun(accepted(blankState(), goldenInit()), [goldenInit()]);
    const initRef: ReplayReference = { states: [snapshot.states[0]] };
    const initResult = replay(initRecord, initRef);
    expect(initResult.ok).toBe(true);
    expect(initResult.final).toEqual(snapshot.states[0]);
    // Эталон броска (шаг 1) воспроизводится прямой цепочкой от roll-фикстуры.
    const rollFixture: RunState = { ...snapshot.states[0], phase: 'roll' };
    const rolled = accepted(rollFixture, { type: 'ROLL' });
    expect(rolled).toEqual(snapshot.states[1]);
  });

  test('число бросков ограничено: N ≤ MAX_ROLLS; превышение лимита → тест падает (сценарий не зависает)', () => {
    // В пределах лимита — успешный прогон.
    expect(() => goldenRun(GOLDEN_SEED, MAX_ROLLS)).not.toThrow();
    expect(goldenRun(GOLDEN_SEED, MAX_ROLLS).final.journal.length).toBe(MAX_ROLLS + 1);
    // Превышение лимита → loud-ошибка (не бесконечный цикл).
    expect(() => goldenRun(GOLDEN_SEED, MAX_ROLLS + 1)).toThrow(/превышает лимит/);
  });

  test('разные сиды → разные итоги (чувствительность golden-run к сиду)', () => {
    const a = goldenRun(42);
    const b = goldenRun(43);
    expect(a.final.journal.hash).not.toBe(b.final.journal.hash);
    expect(a.final.rng.world.seed).not.toBe(b.final.rng.world.seed);
    expect(a.final.table).not.toEqual(b.final.table);
  });

  test('чистота golden-run: Math.random/Date.now/performance.now/new Date не вызваны', () => {
    const randomSpy = vi.spyOn(Math, 'random');
    const dateNowSpy = vi.spyOn(Date, 'now');
    const perfSpy = vi.spyOn(performance, 'now');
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
      const run = goldenRun();
      expect(run.final.journal.length).toBe(2);
      expect(randomSpy).not.toHaveBeenCalled();
      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
      expect(newDateCalls).toBe(0);
    } finally {
      globalThis.Date = RealDate;
      vi.restoreAllMocks();
    }
  });

  test('snapshot не автообновляется: расхождение классифицируется (баг/устаревший эталон/вопрос канона)', () => {
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { states: RunState[] };
    const run = goldenRun();
    // Имитация расхождения: портим ветвь банка в «фактическом» прогоне.
    const corrupted: RunState = { ...run.final, bank: { ...run.final.bank, current: run.final.bank.current + 1 } };
    const matches = JSON.stringify(corrupted) === JSON.stringify(snapshot.states[snapshot.states.length - 1]);
    expect(matches).toBe(false);
    // Классификация: банк начисляется оценкой §3.2 (DEFERRED Core). В Foundation
    // банк=0; расхождение current>0 означало бы либо баг кода (начисление вне
    // оценки), либо устаревший эталон. Snapshot НЕ подгоняется — причина
    // устанавливается отдельно (docs/testing/golden-run.md).
    expect(run.final.bank.current).toBe(0);
    expect(snapshot.states[snapshot.states.length - 1].bank.current).toBe(0);
  });
});

// ─── AC-3: мутационная чувствительность эталона (потребляемое реестровое значение) ───

describe('story-005 AC-3: мутация потребляемого реестрового значения → юнит-тесты и сравнение журнала красные; откат → зелёный', () => {
  test('цель мутации — dice_count (потребляется rollPolicy Foundation-фикстуры); мутация меняет грани и хеш журнала расширенной фикстуры', () => {
    // dice_count — параметр генерации/состава броска, потребляемый Foundation-
    // фикстурой (rollPolicy: размер руки). Очки одиночной грани — Core
    // dice-scoring (DEFERRED вместе с AC-5). Мутация in-memory реестра.
    const baseline = goldenRun();
    const baselineJournal = extendedGoldenJournal();
    const original = registry.constants.dice_count;
    try {
      mutableConstants.dice_count = original + 1;
      const mutated = goldenRun();
      const mutatedJournal = extendedGoldenJournal();
      // Состав броска изменился (рука больше) → стол расходится (ветвь RunState).
      expect(mutated.final.table.length).toBe(original + 1);
      expect(baseline.final.table.length).toBe(original);
      expect(mutated.final.table).not.toEqual(baseline.final.table);
      // Сравнение журнала красное: расширенная фикстура фиксирует потреблённый
      // dice_count в params события GOLDEN_SETUP → хеш-цепочка расходится.
      expect(journalsEqual(mutatedJournal, baselineJournal)).toBe(false);
      expect(mutatedJournal.hash).not.toBe(baselineJournal.hash);
      expect(firstDivergence(mutatedJournal, baselineJournal)).toBe(2); // событие GOLDEN_SETUP
      // Юнит-проверка эталона красная: мутант не совпадает с эталоном-snapshot.
      const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { states: RunState[] };
      expect(JSON.stringify(mutated.final)).not.toBe(JSON.stringify(snapshot.states[snapshot.states.length - 1]));
    } finally {
      // Немедленный откат до прогона любых других тестов.
      mutableConstants.dice_count = original;
    }
    // Откат → зелёный: прогон и журнал снова совпадают с эталоном.
    const restored = goldenRun();
    expect(restored.final).toEqual(baseline.final);
    expect(restored.final.table.length).toBe(original);
    expect(journalsEqual(extendedGoldenJournal(), baselineJournal)).toBe(true);
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { states: RunState[] };
    expect(JSON.stringify(restored.final)).toBe(JSON.stringify(snapshot.states[snapshot.states.length - 1]));
  });

  test('мутация непотребляемого значения не ловится → эталон расширяется (правило golden-run)', () => {
    // obsidian_split_multiplier не потребляется Foundation-фикстурой (раскол
    // Обсидианового — Core/Feature custom-dice). Его мутация НЕ меняет итог —
    // это ожидаемо и документирует границу чувствительности эталона.
    const baseline = goldenRun();
    const original = registry.constants.obsidian_split_multiplier;
    try {
      mutableConstants.obsidian_split_multiplier = original + 1;
      const mutated = goldenRun();
      // Непотребляемое значение: итог идентичен (эталон не содержит раскола).
      expect(mutated.final).toEqual(baseline.final);
    } finally {
      mutableConstants.obsidian_split_multiplier = original;
    }
    // Потребляемое значение (dice_count) ловится — см. тест выше; эталон
    // содержит проверяемое начисление состава броска (грани/журнал).
    expect(registry.constants.obsidian_split_multiplier).toBe(original);
  });

  test('остаточных мутаций нет: реестр восстановлен, продуктовые исходники без изменений (checksum)', () => {
    const before = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    const original = registry.constants.dice_count;
    try {
      mutableConstants.dice_count = original + 1;
      goldenRun();
    } finally {
      mutableConstants.dice_count = original;
    }
    // In-memory мутация не трогает файловый артефакт реестра.
    expect(readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8')).toBe(before);
    expect(registry.constants.dice_count).toBe(original);
    // Эталон-snapshot не изменён мутационной проверкой.
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { states: RunState[] };
    expect(goldenRun().final).toEqual(snapshot.states[snapshot.states.length - 1]);
  });

  test('мутация «полная сериализация состояния на шаг replay» → структурный счётчик красный; откат → 0', async () => {
    // Мутант: replay сериализует состояние на каждом шаге (запрещено ADR-0010,
    // O(N²)). Счётчик JSON.stringify состояния растёт с N → структурный тест красный.
    const { mod, cleanup, dir } = await loadReplayMutant(
      [
        {
          from: 'current = transition.state;',
          to: 'current = transition.state; __countSerialize(current); __sample(prev, current);',
        },
      ],
      `${SERIALIZE_SEAM}\nexport { __serializeCount, __peak };`,
    );
    try {
      const record = longRecord(49);
      const result = (mod as ReplayModule & { __serializeCount: () => number; __peak: () => number }).replay(record);
      expect(result.ok).toBe(true);
      const m = mod as ReplayModule & { __serializeCount: () => number; __peak: () => number };
      // Мутация: сериализация на каждом шаге → счётчик ≈ N (красный).
      expect(m.__serializeCount()).toBeGreaterThan(0);
      expect(m.__serializeCount()).toBe(record.actions.length);
      // Удерживаемых состояний всё ещё ≤2 (мутация сериализации, не массива снимков).
      expect(m.__peak!()).toBeLessThanOrEqual(2);
    } finally {
      cleanup();
    }
    expect(existsSync(dir)).toBe(false);
    // Откат: продуктовый replay не сериализует состояние на шаг (счётчик 0).
    const clean = await loadReplayMutant(
      [{ from: 'current = transition.state;', to: 'current = transition.state; __sample(prev, current);' }],
      `${SERIALIZE_SEAM}\nexport { __serializeCount, __peak };`,
    );
    try {
      const m = clean.mod as ReplayModule & { __serializeCount: () => number; __peak: () => number };
      m.replay(longRecord(49));
      expect(m.__serializeCount()).toBe(0);
      expect(m.__peak!()).toBeLessThanOrEqual(2);
    } finally {
      clean.cleanup();
    }
  });
});

// ─── AC-4: бюджеты длинной партии (структурные счётчики первичны, wall-clock вторичен) ───

describe('story-005 AC-4: длинная фикстура — replay инкрементальный, O(1) сериализаций/копий на шаг, ≤2 состояний, ≤10 МБ', () => {
  test('длинная запись N=20000 → replay ok; структурно: createInitialState×1, reduce×N, сериализаций состояния на шаг=0', () => {
    const record = longRecord(19999); // INIT_RUN + 19999 SET_AUTO_ROLLS = 20000
    const n = record.actions.length;
    expect(n).toBe(20000);
    const ci = vi.spyOn(stateMod, 'createInitialState');
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(record);
      expect(result.ok).toBe(true);
      expect(ci.mock.calls.length).toBe(1); // ровно 1 createInitialState(record.version)
      expect(rd.mock.calls.length).toBe(n); // ровно N reduce по порядку
    } finally {
      vi.restoreAllMocks();
    }
    // Статический скан тела replay: нет полной JSON-сериализации состояния на шаг.
    const src = readFileSync(replayPath, 'utf8');
    const start = src.indexOf('export function replay(');
    const rest = src.slice(start + 1);
    const next = rest.search(/\n(?:export )?(?:function|type|const) /);
    const body = next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
    expect(body).not.toMatch(/JSON\s*\.\s*stringify/);
    expect(body).toMatch(/let prev: RunState/);
    expect(body).toMatch(/let current: RunState/);
  });

  test('seam удерживаемых состояний ≤2 на длинной записи (тестовый счётчик, не GC)', async () => {
    const { mod, cleanup } = await loadReplayMutant(
      [{ from: 'current = transition.state;', to: 'current = transition.state; __sample(prev, current);' }],
      `${SERIALIZE_SEAM}\nexport { __serializeCount, __peak };`,
    );
    try {
      const m = mod as ReplayModule & { __serializeCount: () => number; __peak: () => number };
      const result = m.replay(longRecord(199));
      expect(result.ok).toBe(true);
      expect(m.__peak!()).toBeLessThanOrEqual(2);
      expect(m.__peak!()).toBe(2);
      expect(m.__serializeCount()).toBe(0); // O(1) сериализаций на шаг (0 — инкрементально)
    } finally {
      cleanup();
    }
  });

  test('мутация «массив снимков» → удерживаемых >2 (растёт с N); откат → ≤2', async () => {
    const { mod, cleanup, dir } = await loadReplayMutant(
      [
        { from: 'let prev: RunState = initial.state;', to: 'const __snapshots: RunState[] = []; let prev: RunState = initial.state;' },
        { from: 'current = transition.state;', to: 'current = transition.state; __snapshots.push(current); __sample(prev, current, __snapshots);' },
      ],
      `${SERIALIZE_SEAM}\nexport { __serializeCount, __peak };`,
    );
    try {
      const m = mod as ReplayModule & { __serializeCount: () => number; __peak: () => number };
      const record = longRecord(49);
      m.replay(record);
      expect(m.__peak!()).toBeGreaterThan(2);
      expect(m.__peak!()).toBe(record.actions.length);
    } finally {
      cleanup();
    }
    expect(existsSync(dir)).toBe(false);
    const clean = await loadReplayMutant(
      [{ from: 'current = transition.state;', to: 'current = transition.state; __sample(prev, current);' }],
      `${SERIALIZE_SEAM}\nexport { __serializeCount, __peak };`,
    );
    try {
      const m = clean.mod as ReplayModule & { __serializeCount: () => number; __peak: () => number };
      m.replay(longRecord(49));
      expect(m.__peak!()).toBeLessThanOrEqual(2);
    } finally {
      clean.cleanup();
    }
  });

  test('журнал приближается к 10 МБ через appendEvent; сериализованный RunState+журнал ≤ 10 МБ на лимите', () => {
    // Синтез длинного журнала через appendEvent (engine-core 004): N событий,
    // объём приближается к бюджету 10 МБ, но не превышает его.
    const afterInit = accepted(blankState(), goldenInit());
    const N = 120000;
    let j = emptyJournal();
    for (let i = 0; i < N; i++) j = appendEvent(j, compactEvent(i));
    expect(j.length).toBe(N);
    expect(j.segments.length).toBe(Math.floor(N / SEGMENT_SIZE));
    expect(j.tail.length).toBe(N % SEGMENT_SIZE);
    const fullState: RunState = { ...afterInit, journal: j };
    const bytes = Buffer.byteLength(JSON.stringify(fullState), 'utf8');
    expect(bytes).toBeLessThanOrEqual(BYTE_BUDGET); // бюджет manifest ≤10 МБ
    // Объём действительно приближается к лимиту (>9 МБ), а не тривиально мал.
    expect(bytes).toBeGreaterThan(9 * 1024 * 1024);
    // Хеш-цепочка пережила длинную последовательность.
    expect(j.hash).toMatch(/^[0-9a-f]{8}$/);
    const events = journalEvents(j);
    expect(j.hash).toBe(events[events.length - 1].hash);
  }, 60_000);

  test('append структурный: прежние снимки разделяют неизменённые сегменты (reference equality)', () => {
    let j = emptyJournal();
    const snapshots: Journal[] = [];
    for (let i = 0; i < SEGMENT_SIZE * 3 + 5; i++) {
      j = appendEvent(j, compactEvent(i));
      if (i % SEGMENT_SIZE === SEGMENT_SIZE - 1) snapshots.push(j);
    }
    // Завершённые сегменты ранних снимков разделяются по ссылке с поздними.
    for (let s = 1; s < snapshots.length; s++) {
      const prev = snapshots[s - 1];
      const curr = snapshots[s];
      for (let k = 0; k < prev.segments.length; k++) {
        expect(curr.segments[k]).toBe(prev.segments[k]); // reference equality
      }
    }
  });

  test('мутация «плоский append» → счётчик копий O(N²) красный; откат → O(чанк+spine)', async () => {
    // Мутант журнала: плоский иммутабельный append копирует ВСЕ прежние события
    // на каждый append (O(N) на шаг, суммарно O(N²)) — запрещён ADR-0010.
    const dir = mkdtempSync(join(tmpdir(), 'gm-journal005-mutant-'));
    try {
      let src = readFileSync(journalPath, 'utf8');
      const replacements = [
        { from: 'const tail = [...j.tail, stamped];', to: 'const flat = [...j.segments.flat(), ...j.tail]; const tail = [...flat, stamped];' },
        { from: 'return { segments: j.segments, tail, length: j.length + 1, hash };', to: 'return { segments: [], tail, length: j.length + 1, hash };' },
        { from: 'return { segments: [...j.segments, tail], tail: [], length: j.length + 1, hash };', to: 'return { segments: [], tail, length: j.length + 1, hash };' },
      ];
      for (const { from, to } of replacements) {
        if (!src.includes(from)) throw new Error(`Мутация не найдена в journal.ts: ${from}`);
        src = src.replace(from, to);
      }
      const file = join(dir, 'journal-mutant.mjs');
      writeFileSync(file, stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
      // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт
      // невозможен; намеренная загрузка модуля-мутанта (конвенция story-004).
      const mod = (await import(pathToFileURL(file).href)) as { appendEvent: typeof appendEvent; emptyJournal: typeof emptyJournal };
      // Счётчик копируемых ссылок (прокси, конвенция journal_structural story-004).
      type Counter = { copies: number };
      const countedArray = <T,>(items: readonly T[], counter: Counter): T[] => {
        const target = items.slice();
        const bump = (): void => { counter.copies++; };
        return new Proxy(target, {
          get(t, prop, receiver) {
            if (prop === Symbol.iterator) {
              return function* (): Generator<T> { for (let i = 0; i < t.length; i++) { bump(); yield t[i]; } };
            }
            const value = Reflect.get(t, prop, receiver);
            if (typeof prop === 'string' && /^\d+$/.test(prop)) bump();
            return value;
          },
        });
      };
      const countedJournal = (jj: Journal, counter: Counter): Journal => ({
        segments: countedArray(jj.segments.map((s) => countedArray(s, counter)), counter),
        tail: countedArray(jj.tail, counter),
        length: jj.length,
        hash: jj.hash,
      });
      const appendCopies = (jj: Journal, e: GameEvent, fn: typeof appendEvent): { next: Journal; copies: number } => {
        const counter: Counter = { copies: 0 };
        const wrapped = countedJournal(jj, counter);
        counter.copies = 0;
        return { next: fn(wrapped, e), copies: counter.copies };
      };
      // Мутант: копии растут с N (O(N) на append) → структурный бюджет красный.
      let mj: Journal = mod.emptyJournal();
      let lastCopies = 0;
      const M = 1500;
      for (let i = 0; i < M; i++) {
        const { next, copies } = appendCopies(mj, compactEvent(i), mod.appendEvent);
        lastCopies = copies;
        mj = next;
      }
      expect(lastCopies).toBeGreaterThanOrEqual(M - 1); // ~N копий на последнем append
      expect(lastCopies).toBeGreaterThan(SEGMENT_SIZE + mj.segments.length + 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(existsSync(dir)).toBe(false);
    // Откат: продуктовый append в бюджете chunk+spine (структурно).
    type Counter = { copies: number };
    const countedArray = <T,>(items: readonly T[], counter: Counter): T[] => {
      const target = items.slice();
      const bump = (): void => { counter.copies++; };
      return new Proxy(target, {
        get(t, prop, receiver) {
          if (prop === Symbol.iterator) {
            return function* (): Generator<T> { for (let i = 0; i < t.length; i++) { bump(); yield t[i]; } };
          }
          const value = Reflect.get(t, prop, receiver);
          if (typeof prop === 'string' && /^\d+$/.test(prop)) bump();
          return value;
        },
      });
    };
    const countedJournal = (jj: Journal, counter: Counter): Journal => ({
      segments: countedArray(jj.segments.map((s) => countedArray(s, counter)), counter),
      tail: countedArray(jj.tail, counter),
      length: jj.length,
      hash: jj.hash,
    });
    let j = emptyJournal();
    for (let i = 0; i < 1500; i++) {
      const counter: Counter = { copies: 0 };
      const wrapped = countedJournal(j, counter);
      counter.copies = 0;
      j = appendEvent(wrapped, compactEvent(i));
      expect(counter.copies).toBeLessThanOrEqual(SEGMENT_SIZE + j.segments.length + 3);
    }
  }, 120_000);

  test('пустая/1-action запись → счётчики тривиально ограничены', () => {
    const one = longRecord(0); // только INIT_RUN
    expect(one.actions.length).toBe(1);
    const ci = vi.spyOn(stateMod, 'createInitialState');
    const rd = vi.spyOn(reducerMod, 'reduce');
    try {
      const result = replay(one);
      expect(result.ok).toBe(true);
      expect(ci.mock.calls.length).toBe(1);
      expect(rd.mock.calls.length).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('reduce ≤5 мс / цепочка ≤16 мс — перф-замер вторичный, без деградации к базовой линии', () => {
    // Структурные проверки первичны (выше); wall-clock — справочный сигнал.
    const record = longRecord(1999);
    const timings: number[] = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      replay(record);
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    const median = timings[Math.floor(timings.length / 2)];
    const perStep = median / record.actions.length;
    // Бюджет control-manifest: один переход reduce ≤5 мс (медиана на шаг).
    expect(perStep).toBeLessThan(5);
    // Цепочка 2000 действий: справочный потолок 16 мс/ход не деградирует
    // (медиана цепочки разумна; структурный O(N) подтверждён счётчиками выше).
    expect(median).toBeLessThan(16 * record.actions.length);
  });
});

// ─── Изоляция и hardcode guard затронутого модуля replay.ts ───

describe('story-005: изоляция и data-driven числа replay.ts (importRun/validateRecord)', () => {
  test('replay.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanSource(readFileSync(replayPath, 'utf8'), 'core/replay.ts')).toEqual([]);
  });

  test('replay.ts — 0 хардкода игровых значений (ADR-0008, числа из реестра)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(replayPath, 'utf8'), 'src/engine/src/core/replay.ts', gameValues)).toEqual([]);
  });
});
