import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  appendEvent,
  canonicalEventJson,
  emptyJournal,
  eventHash,
  firstDivergence,
  INITIAL_HASH,
  journalsEqual,
  SEGMENT_SIZE,
} from '../../../src/engine/src/core/journal';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { Breakdown, ComboBreakdownEntry, Phase, RunState, SingleBreakdownEntry } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  DamageResult,
  EnemyContext,
  InstantSource,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import {
  burnDamageEvents,
  burnEvents,
  emptyBurnEvent,
  enemyAttackEvent,
  recordDamageEvents,
  thornsEvent,
  undeadSelfDamageEvent,
} from '../../../src/engine/src/damage/damage-journal';
import { collectGameValues, scanSource as scanHardcode } from '../../unit/engine/support/registry-hardcode-guard';
import { scanSource as scanIsolation } from '../../unit/engine/support/engine-isolation-scanner';

// Story-009 (damage-order): журнал урона — раздельные события и обнулённые с причиной.
// Канон design/RULES.md §4 (иммунитет/фильтр Призрачного — причины обнуления) и §3.7
// (атака врага/Шипы/самоурон нежити E5); GDD design/gdd/damage-order.md (нулевые события
// журналируются); ADR-0001 (русские строки формирует engine), ADR-0002 (журнал — часть
// RunState, reject не логируется), ADR-0007 (поэкземплярные итоги/причины computeDamage),
// ADR-0010 (структурно-разделяемый журнал, append O(чанк), хеш-цепочка). Тест-кейсы — QA
// story-009 (AC-1..5). SCOPE: здесь формирование событий (damage/damage-journal.ts) +
// потребление структурного журнала (core/journal.ts); оркестрация RECORD/сгорание/конец
// хода — turn-machine-007/008/009 (вне скоупа). Все проверки детерминированы (фикстуры,
// без Math.random/таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом (rmSync).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const modulePath = join(engineSrc, 'damage', 'damage-journal.ts');
const journalPath = join(engineSrc, 'core', 'journal.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/damage/damage-journal.ts';

// ─── Детерминированные фикстуры (числа адресуются реестром, ADR-0008) ───

/** Коэффициент порога Призрачного на этаж (§4/§8.3) — damage_multipliers.ghost_threshold_per_floor. */
const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Пустые группы множителей. */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

/** Ключи групповых/стритовых таблиц combo_scores (без шкал ones/fives). */
type ComboScoreKey = keyof typeof registry.tables.combo_scores;

/** Экземпляр комбинации с очками из реестра (номинал/тип адресуются Registry). */
function combo(comboType: ComboScoreKey, face: number, dice: readonly string[]): ComboBreakdownEntry {
  const table = registry.tables.combo_scores[comboType];
  const score = typeof table === 'number' ? table : table[face];
  return { kind: 'combo', combo: comboType, dice, score };
}

/** Экземпляр одиночной зачётной грани с очками из реестра. */
function single(face: number, die: string): SingleBreakdownEntry {
  return { kind: 'single', face, die, score: registry.tables.single_face_scores[face] };
}

/** Каре единиц (очки 200) — база урона ЗАПИСИ в QA-кейсе AC-1. */
function quadOnes(): ComboBreakdownEntry {
  return combo('quad', 1, ['d0', 'd1', 'd2', 'd3']);
}

/** Сет единиц (очки 100) — экземпляр НИЖЕ порога этажа 3 (150) для QA AC-2. */
function setOnes(): ComboBreakdownEntry {
  return combo('set', 1, ['d0', 'd1', 'd2']);
}

/** Контекст с разумными умолчаниями; переопределяются только нужные поля. */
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

/** Враг из реестра entities (иммунитет/уязвимость/фильтр data-driven) + признаки контекста. */
function variantEnemy(
  name: 'burning_variant' | 'frozen_variant' | 'ghost_variant',
  partial: Partial<EnemyContext> = {},
): EnemyContext {
  const entity = registry.entities[name];
  return {
    floor: 1,
    isUndead: false,
    immuneTo: entity.immune_to ?? null,
    vulnerableTo: entity.vulnerable_to ?? null,
    hasGhostFilter: entity.damage_filter === 'ghost_threshold',
    crossActive: false,
    ...partial,
  };
}

/** Призрачный враг на этаже (фильтр из реестра ghost_variant). */
function ghostEnemy(floor: number): EnemyContext {
  return variantEnemy('ghost_variant', { floor });
}

/** Начальное состояние с заданным сидом и фазой (конвенция reducer-тестов). */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Глубокая заморозка входа для проверки отсутствия мутации. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Строит журнал последовательными appendEvent (чистый путь движка). */
function buildJournal(events: readonly GameEvent[]): Journal {
  let j = emptyJournal();
  for (const e of events) j = appendEvent(j, e);
  return j;
}

/** Собирает все события журнала в порядке следования (для сверки содержимого). */
function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (const s of j.segments) for (const e of s) out.push(e);
  for (const e of j.tail) out.push(e);
  return out;
}

// ─── Инструментация счётчика копируемых ссылок (структурный бюджет AC-4) ───
// Конвенция journal_structural.test.ts: прокси считает копии ссылок на события/сегменты;
// плоский append копирует O(N) ссылок на каждый append → структурный тест падает.

type CopyCounter = { copies: number };

function countedArray<T>(items: readonly T[], counter: CopyCounter): T[] {
  const target = items.slice();
  const bump = (): void => { counter.copies++; };
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === Symbol.iterator) {
        return function* (): Generator<T> {
          for (let i = 0; i < t.length; i++) {
            bump();
            yield t[i];
          }
        };
      }
      if (prop === 'slice') {
        return (...args: unknown[]): T[] => {
          for (let i = 0; i < t.length; i++) bump();
          return (t.slice as (...a: unknown[]) => T[])(...args);
        };
      }
      const value = Reflect.get(t, prop, receiver);
      if (typeof prop === 'string' && /^\d+$/.test(prop)) bump();
      return value;
    },
  });
}

function countedJournal(j: Journal, counter: CopyCounter): Journal {
  return {
    segments: countedArray(j.segments.map((s) => countedArray(s, counter)), counter),
    tail: countedArray(j.tail, counter),
    length: j.length,
    hash: j.hash,
  };
}

function appendCopies(
  j: Journal,
  e: GameEvent,
  appendFn: (journal: Journal, event: GameEvent) => Journal = appendEvent,
): { next: Journal; copies: number } {
  const counter: CopyCounter = { copies: 0 };
  const wrapped = countedJournal(j, counter);
  counter.copies = 0;
  const next = appendFn(wrapped, e);
  return { next, copies: counter.copies };
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type DamageJournalModule = {
  recordDamageEvents: typeof recordDamageEvents;
  burnDamageEvents: typeof burnDamageEvents;
  burnEvents: typeof burnEvents;
  emptyBurnEvent: typeof emptyBurnEvent;
  undeadSelfDamageEvent: typeof undeadSelfDamageEvent;
  enemyAttackEvent: typeof enemyAttackEvent;
  thornsEvent: typeof thornsEvent;
};
type JournalModule = { appendEvent: typeof appendEvent; emptyJournal: typeof emptyJournal };
type ReducerModule = { reduce: typeof reduce };

/**
 * Мутант damage-journal.ts: единственная runtime-зависимость — registry (импорты
 * compute-damage/core/journal/core/state — только типы, стираются). Мутация обязана
 * найтись в исходнике (иначе тест ошибки, не ложная чувствительность). Откат — rmSync.
 */
async function loadDamageJournalMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: DamageJournalModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-damage-journal-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(modulePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в damage-journal.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'damage-journal-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (конвенция compute_damage_core).
    const mod = (await import(pathToFileURL(file).href)) as DamageJournalModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Мутант core/journal.ts (без runtime-зависимостей) — для проверки плоского append. */
async function loadJournalMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: JournalModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-damage-journal-structural-mutant-'));
  try {
    let mutated = readFileSync(journalPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в journal.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'journal-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as JournalModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Зависимости мутанта reducer (конвенция desert_visibility.test.ts). */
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

function rewriteReducerSpecifiers(text: string): string {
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

/** Мутант reducer.ts — для проверки «логировать reject» (AC-5). */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-damage-journal-reducer-mutant-'));
  try {
    for (const [name, rel] of REDUCER_MUTANT_DEPS) {
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(readFileSync(join(engineSrc, rel), 'utf8'), { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = rewriteReducerSpecifiers(mutated);
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
      const f = join(dir, `${name}.mjs`);
      writeFileSync(f, rewriteReducerSpecifiers(readFileSync(f, 'utf8')), 'utf8');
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

// ─── AC-1: каждое событие раздельно, русские строки (не одна сумма) ───

describe('story-009 AC-1: поэкземплярные события раздельно (запись/мгновенные/атака/Шипы), русские строки', () => {
  test('ход: запись 200, Рыцарь 100, Поджигание 6, атака 30, Шипы 12 → 5 отдельных записей, не сумма 348', () => {
    const result = computeDamage(makeCtx({
      breakdown: [quadOnes()],
      instant: [{ source: 'knight', amount: 100 }, { source: 'burning', amount: 6 }],
    }));
    const events: GameEvent[] = [
      ...recordDamageEvents(result, NEUTRAL_ENEMY),
      enemyAttackEvent('char-a', 30),
      thornsEvent('char-a', 12),
    ];
    expect(events.length).toBe(5);
    const journal = buildJournal(events);
    expect(journal.length).toBe(5);
    const texts = journalEvents(journal).map((e) => e.text);
    // Каждая величина — в своей записи; суммарной записи 348 нет.
    expect(texts.some((t) => t.includes('200'))).toBe(true);
    expect(texts.some((t) => t.includes('Рыцарь') && t.includes('100'))).toBe(true);
    expect(texts.some((t) => t.includes('Поджигание') && t.includes('6'))).toBe(true);
    expect(texts.some((t) => t.includes('Атака врага') && t.includes('30'))).toBe(true);
    expect(texts.some((t) => t.includes('Шипы') && t.includes('12'))).toBe(true);
    expect(texts.some((t) => t.includes('348'))).toBe(false);
    for (const t of texts) expect(/[а-яё]/i.test(t)).toBe(true);
  });

  test('два экземпляра разбивки (Каре 200 + пятёрка 5) → 2 записи, не одна сумма 205', () => {
    const breakdown: Breakdown = [quadOnes(), single(5, 'd4')];
    const result = computeDamage(makeCtx({ breakdown }));
    const events = recordDamageEvents(result, NEUTRAL_ENEMY);
    expect(events.length).toBe(2);
    expect(events.map((e) => e.params?.amount)).toEqual([200, 5]);
    expect(events.some((e) => e.text.includes('205'))).toBe(false);
  });

  test('мгновенные источники имеют собственные русские метки (Оледенение/Электризация/Ледяной/Магмовый/Обсидиановый/Дротик)', () => {
    const labels: ReadonlyArray<readonly [InstantSource, string]> = [
      ['frozen', 'Оледенение'], ['electrified', 'Электризация'], ['ice', 'Ледяной'],
      ['magma', 'Магмовый'], ['obsidian', 'Обсидиановый'], ['dart', 'Дротик'],
    ];
    for (const [source, label] of labels) {
      const result = computeDamage(makeCtx({ instant: [{ source, amount: 30 }] }));
      const events = recordDamageEvents(result, NEUTRAL_ENEMY);
      expect(events.length).toBe(1);
      expect(events[0].text).toContain(label);
      expect(events[0].params?.source).toBe(source);
      expect(/[а-яё]/i.test(events[0].text)).toBe(true);
    }
  });

  test('события пригодны к appendEvent (params string/number/boolean, текст русский)', () => {
    const result = computeDamage(makeCtx({ breakdown: [setOnes()], instant: [{ source: 'knight', amount: 100 }] }));
    const events = [
      ...recordDamageEvents(result, NEUTRAL_ENEMY),
      enemyAttackEvent('char-a', 30),
      thornsEvent('char-a', 12),
      undeadSelfDamageEvent(30),
      emptyBurnEvent(),
    ];
    let j = emptyJournal();
    for (const e of events) j = appendEvent(j, e); // validateEvent не бросает
    expect(j.length).toBe(events.length);
  });
});

// ─── AC-2: обнулённые иммунитетом/фильтром сохраняются с русской причиной ───

describe('story-009 AC-2: обнулённые события — отдельная запись с русской причиной (тип/порог/величина)', () => {
  test('огонь 200 по Пылающему (иммунитет) → «Урон обнулён: иммунитет к огню», событие не исчезает', () => {
    const enemy = variantEnemy('burning_variant');
    const result = computeDamage(makeCtx({ instant: [{ source: 'burning', amount: 200 }], enemy }));
    expect(result.instances[0].zeroReason).toBe('immune');
    const events = recordDamageEvents(result, enemy);
    expect(events.length).toBe(1);
    expect(events[0].text).toBe('Урон обнулён: иммунитет к огню');
    expect(events[0].params?.amount).toBe(0);
    expect(events[0].params?.zeroReason).toBe('immune');
    expect(/[а-яё]/i.test(events[0].text)).toBe(true);
  });

  test('урон 100 по Призрачному этаж 3 (порог 150) → «Урон обнулён: порог Призрачного 150, величина 100»', () => {
    const enemy = ghostEnemy(3);
    const result = computeDamage(makeCtx({ breakdown: [setOnes()], enemy }));
    expect(result.instances[0].zeroReason).toBe('ghost');
    const events = recordDamageEvents(result, enemy);
    expect(events.length).toBe(1);
    expect(events[0].text).toBe('Урон обнулён: порог Призрачного 150, величина 100');
    expect(events[0].params?.threshold).toBe(GHOST_BASE * 3);
    expect(events[0].params?.amount).toBe(0);
    expect(GHOST_BASE * 3).toBe(150); // контроль порога из реестра
  });

  test('обнулённый и прошедший экземпляры одного хода → обе записи (обнулённый не исчезает)', () => {
    const enemy = ghostEnemy(3);
    // Сет единиц 100 < 150 → ghost; Каре единиц 200 ≥ 150 → проходит.
    const result = computeDamage(makeCtx({ breakdown: [setOnes(), quadOnes()], enemy }));
    const events = recordDamageEvents(result, enemy);
    expect(events.length).toBe(2);
    expect(events[0].params?.zeroReason).toBe('ghost');
    expect(events[1].params?.zeroReason).toBeUndefined();
    expect(events[1].params?.amount).toBe(200);
  });

  test('иммунитет к каждому типу закрытого перечня — русский дательный падеж (огню/холоду/физическому/святому)', () => {
    // physical: запись по врагу с иммунностью к physical.
    const phys = computeDamage(makeCtx({ breakdown: [setOnes()], enemy: { ...NEUTRAL_ENEMY, immuneTo: 'physical' } }));
    expect(recordDamageEvents(phys, { ...NEUTRAL_ENEMY, immuneTo: 'physical' })[0].text).toBe('Урон обнулён: иммунитет к физическому');
    // cold: Оледенение по Замороженному.
    const coldEnemy = variantEnemy('frozen_variant');
    const cold = computeDamage(makeCtx({ instant: [{ source: 'frozen', amount: 30 }], enemy: coldEnemy }));
    expect(recordDamageEvents(cold, coldEnemy)[0].text).toBe('Урон обнулён: иммунитет к холоду');
    // holy: Крестик по нежити делает запись святой, иммунитет к holy обнуляет.
    const holyEnemy: EnemyContext = { ...NEUTRAL_ENEMY, isUndead: true, crossActive: true, immuneTo: 'holy' };
    const holy = computeDamage(makeCtx({ breakdown: [setOnes()], enemy: holyEnemy }));
    expect(holy.instances[0].type).toBe('holy');
    expect(recordDamageEvents(holy, holyEnemy)[0].text).toBe('Урон обнулён: иммунитет к святому');
  });

  test('порог Призрачного data-driven по этажу: этаж 1 → 50, этаж 5 → 250 в строке причины', () => {
    for (const floor of [1, 5]) {
      const enemy = ghostEnemy(floor);
      const result = computeDamage(makeCtx({ breakdown: [single(5, 'd0')], enemy }));
      const events = recordDamageEvents(result, enemy);
      expect(events[0].text).toBe(`Урон обнулён: порог Призрачного ${GHOST_BASE * floor}, величина 5`);
    }
  });
});

// ─── AC-3: нулевые события журналируются (не исчезают бесследно) ───

describe('story-009 AC-3: нулевые события — сгорание locked=0 и самоурон dealt=0 присутствуют', () => {
  test('сгорание с пустой закреплённой частью → «Сгорание: закреплённая часть пуста, урон 0»', () => {
    const empty = computeDamage(makeCtx());
    const events = burnEvents(0, empty, NEUTRAL_ENEMY);
    expect(events.length).toBe(1);
    expect(events[0].text).toBe('Сгорание: закреплённая часть пуста, урон 0');
    expect(events[0].params?.amount).toBe(0);
    const journal = buildJournal(events);
    expect(journal.length).toBe(1);
    expect(journalEvents(journal)[0].text).toContain('урон 0');
  });

  test('самоурон нежити величиной 0 → «Самоурон нежити: 0» (не пропускается)', () => {
    const e = undeadSelfDamageEvent(0);
    expect(e.text).toBe('Самоурон нежити: 0');
    expect(e.params?.amount).toBe(0);
    const journal = buildJournal([e]);
    expect(journal.length).toBe(1);
  });

  test('сгорание с закреплённой частью > 0 → поэкземплярные записи «Сгорание: закреплённый урон …»', () => {
    const enemy = NEUTRAL_ENEMY;
    const result = computeDamage(makeCtx({ breakdown: [setOnes()], enemy }));
    const events = burnEvents(100, result, enemy);
    expect(events.length).toBe(1);
    expect(events[0].text).toBe('Сгорание: закреплённый урон 100 (физический)');
    expect(events[0].type).toBe('damage-burn');
    // Обнулённое закреплённое сгорание сохраняет причину (фильтр Призрачного).
    const ghost = ghostEnemy(3);
    const filtered = computeDamage(makeCtx({ breakdown: [setOnes()], enemy: ghost }));
    const burnFiltered = burnDamageEvents(filtered, ghost);
    expect(burnFiltered[0].text).toBe('Урон обнулён: порог Призрачного 150, величина 100');
  });

  test('нулевые атака врага/Шипы также журналируются (dealt 0 не исчезает)', () => {
    const events = [enemyAttackEvent('char-a', 0), thornsEvent('char-a', 0)];
    const journal = buildJournal(events);
    expect(journal.length).toBe(2);
    for (const e of journalEvents(journal)) {
      expect(e.params?.amount).toBe(0);
      expect(/[а-яё]/i.test(e.text)).toBe(true);
    }
  });
});

// ─── AC-4: структурный журнал (append O(чанк), хеш-цепочка, replay) ───

describe('story-009 AC-4: структурно-разделяемый журнал — length растёт, hash детерминирован, replay идентичен', () => {
  /** Детерминированная серия событий урона (самоурон с растущей величиной). */
  function damageSeries(count: number): GameEvent[] {
    const out: GameEvent[] = [];
    for (let i = 0; i < count; i++) out.push(undeadSelfDamageEvent(i));
    return out;
  }

  test('серия из 300 событий → length растёт на каждом append, форма сегменты+tail, hash = звено последнего', () => {
    const events = damageSeries(300);
    let j = emptyJournal();
    expect(j.hash).toBe(INITIAL_HASH);
    for (let i = 0; i < events.length; i++) {
      j = appendEvent(j, events[i]);
      expect(j.length).toBe(i + 1);
    }
    expect(j.segments.length).toBe(Math.floor(300 / SEGMENT_SIZE));
    expect(j.tail.length).toBe(300 % SEGMENT_SIZE);
    const all = journalEvents(j);
    expect(j.hash).toBe(all[all.length - 1].hash);
    expect(j.hash).toMatch(/^[0-9a-f]{8}$/);
  });

  test('хеш-цепочка инкрементальна: hash = H(prevHash, event) по всей серии (детерминирована)', () => {
    const events = damageSeries(64);
    const j = buildJournal(events);
    let h = INITIAL_HASH;
    for (const e of events) h = eventHash(h, e);
    expect(j.hash).toBe(h);
  });

  test('replay той же последовательности → идентичный журнал (хеш совпадает, firstDivergence null)', () => {
    const events = damageSeries(128);
    const a = buildJournal(events);
    const b = buildJournal(events);
    expect(journalsEqual(a, b)).toBe(true);
    expect(a.hash).toBe(b.hash);
    expect(firstDivergence(a, b)).toBeNull();
    const ea = journalEvents(a);
    const eb = journalEvents(b);
    for (let i = 0; i < ea.length; i++) {
      expect(ea[i].hash).toBe(eb[i].hash);
      expect(canonicalEventJson(ea[i])).toBe(canonicalEventJson(eb[i]));
    }
  });

  test('разная последовательность → различный корневой хеш (чувствительность цепочки)', () => {
    const a = buildJournal(damageSeries(32));
    const events = damageSeries(32);
    events[10] = undeadSelfDamageEvent(999);
    const b = buildJournal(events);
    expect(journalsEqual(a, b)).toBe(false);
    expect(firstDivergence(a, b)).toBe(10);
  });

  test('per-append копирует ≤ chunk+spine ссылок (структурный бюджет, не wall-clock)', () => {
    const events = damageSeries(600);
    let j = emptyJournal();
    for (let i = 0; i < events.length; i++) {
      const { next, copies } = appendCopies(j, events[i]);
      expect(copies).toBeLessThanOrEqual(SEGMENT_SIZE + j.segments.length + 3);
      j = next;
    }
    expect(j.length).toBe(600);
  });

  test('damage-journal.ts только формирует события: не вызывает appendEvent и не делает плоский append', () => {
    const source = readFileSync(modulePath, 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toContain('appendEvent');
    expect(code).not.toMatch(/\[\s*\.\.\.\s*j(?:ournal)?\s*,/);
  });
});

// ─── AC-5: reject не добавляет запись журнала (length/hash неизменны) ───

describe('story-009 AC-5: reject до appendEvent — журнал не растёт, причина русская', () => {
  test('нелегальное действие (ROLL в фазе choice) → rejected русская причина, journal.length/hash неизменны', () => {
    const state = makeState('choice');
    const before = state.journal;
    const t = reduce(state, { type: 'ROLL' });
    expect(t.rejected).not.toBeNull();
    expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
    expect(t.state).toBe(state);
    expect(t.state.journal).toBe(before);
    expect(t.state.journal.length).toBe(before.length);
    expect(t.state.journal.hash).toBe(before.hash);
    expect(journalsEqual(t.state.journal, before)).toBe(true);
  });

  test('несколько reject подряд → журнал не растёт (length/hash те же)', () => {
    let state = makeState('choice');
    const L = state.journal.length;
    const H = state.journal.hash;
    for (const action of [{ type: 'ROLL' }, { type: 'EVALUATE_ROLL' }, { type: 'ENTER_FACES', faces: {} }] as const) {
      const t = reduce(state, action);
      expect(t.rejected).not.toBeNull();
      state = t.state;
      expect(state.journal.length).toBe(L);
      expect(state.journal.hash).toBe(H);
    }
  });

  test('принятое действие (RECORD в choice) → журнал растёт на 1 (контраст с reject)', () => {
    const state = makeState('choice');
    const t = reduce(state, { type: 'RECORD' });
    expect(t.rejected).toBeNull();
    expect(t.state.journal.length).toBe(state.journal.length + 1);
    expect(t.state.journal.hash).not.toBe(state.journal.hash);
  });
});

// ─── Чистота/иммутабельность и guard (hardcode/isolation/data-driven) ───

describe('story-009: чистое формирование — без мутации входа, повторный вызов идентичен; модуль чист по guard', () => {
  test('глубокая заморозка входа: формирование не мутирует DamageResult/EnemyContext, повтор идентичен', () => {
    const enemy = deepFreeze(ghostEnemy(3));
    const result = deepFreeze(computeDamage(makeCtx({ breakdown: [setOnes(), quadOnes()], enemy })));
    const a = recordDamageEvents(result, enemy);
    const b = recordDamageEvents(result, enemy);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(burnEvents(0, deepFreeze(computeDamage(makeCtx())), enemy))).toBe(JSON.stringify(burnEvents(0, computeDamage(makeCtx()), enemy)));
  });

  test('статический скан: damage-journal.ts чист от игровых литералов (hardcode guard)', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(modulePath, 'utf8');
    expect(scanHardcode(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('изоляция engine: без запрещённых импортов/обращений (RNG/часы/DOM/сеть)', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(scanIsolation(source, moduleReportPath)).toEqual([]);
  });

  test('порог Призрачного адресуется реестром (registry.tables.damage_multipliers), не литералом', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(source).toContain('registry.tables.damage_multipliers.ghost_threshold_per_floor');
    expect(source).not.toContain('registry.formulas.ghost_threshold');
    expect(GHOST_BASE).toBe(50);
  });
});

// ─── Мутационная чувствительность (QA story-009; os.tmpdir с откатом) ───

describe('story-009: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «английская строка причины» → appendEvent отвергает (ADR-0001), русский тест падает', async () => {
    const { mod, cleanup } = await loadDamageJournalMutant([
      {
        from: 'return `Урон обнулён: иммунитет к ${TYPE_DATIVE[inst.type]}`;',
        to: 'return `Damage zeroed: immunity to ${inst.type}`;',
      },
    ]);
    try {
      const enemy = variantEnemy('burning_variant');
      const result = computeDamage(makeCtx({ instant: [{ source: 'burning', amount: 200 }], enemy }));
      const e = mod.recordDamageEvents(result, enemy)[0];
      expect(/[а-яё]/i.test(e.text)).toBe(false);
      // validateEvent журнала требует русскую строку → мутант не журналируется.
      expect(() => appendEvent(emptyJournal(), e)).toThrow();
      expect(() => expect(/[а-яё]/i.test(e.text)).toBe(true)).toThrow();
    } finally {
      cleanup();
    }
    const enemy = variantEnemy('burning_variant');
    const result = computeDamage(makeCtx({ instant: [{ source: 'burning', amount: 200 }], enemy }));
    expect(recordDamageEvents(result, enemy)[0].text).toBe('Урон обнулён: иммунитет к огню');
  });

  test('мутация «нулевое сгорание пропускается» → тест AC-3 падает', async () => {
    const { mod, cleanup } = await loadDamageJournalMutant([
      { from: 'if (locked === 0) return [emptyBurnEvent()];', to: 'if (locked === 0) return [];' },
    ]);
    try {
      const events = mod.burnEvents(0, computeDamage(makeCtx()), NEUTRAL_ENEMY);
      expect(events.length).not.toBe(1);
      expect(() => expect(events.length).toBe(1)).toThrow();
    } finally {
      cleanup();
    }
    expect(burnEvents(0, computeDamage(makeCtx()), NEUTRAL_ENEMY).length).toBe(1);
  });

  test('мутация «обнулённые не журналируются» → тест AC-2 падает', async () => {
    const { mod, cleanup } = await loadDamageJournalMutant([
      {
        from: "for (const inst of result.instances) out.push(instanceEvent(inst, enemy, 'record'));",
        to: "for (const inst of result.instances) { if (inst.zeroReason === null) out.push(instanceEvent(inst, enemy, 'record')); }",
      },
    ]);
    try {
      const enemy = ghostEnemy(3);
      const result = computeDamage(makeCtx({ breakdown: [setOnes(), quadOnes()], enemy }));
      const events = mod.recordDamageEvents(result, enemy);
      expect(events.length).not.toBe(2); // обнулённый исчез
      expect(() => expect(events.length).toBe(2)).toThrow();
    } finally {
      cleanup();
    }
    const enemy = ghostEnemy(3);
    const result = computeDamage(makeCtx({ breakdown: [setOnes(), quadOnes()], enemy }));
    expect(recordDamageEvents(result, enemy).length).toBe(2);
  });

  test('мутация «одна суммарная запись вместо поэкземплярных» → тест AC-1 падает', async () => {
    const { mod, cleanup } = await loadDamageJournalMutant([
      {
        from: "  const out: GameEvent[] = [];\n  for (const inst of result.instances) out.push(instanceEvent(inst, enemy, 'record'));\n  return out;",
        to: '  return [{ type: \'damage-record\', text: `Запись: урон ${result.total} (физический)`, params: { amount: result.total } }];',
      },
    ]);
    try {
      const result = computeDamage(makeCtx({ breakdown: [quadOnes(), single(5, 'd4')] }));
      const events = mod.recordDamageEvents(result, NEUTRAL_ENEMY);
      expect(events.length).not.toBe(2); // одна сумма 205 вместо 200/5
      expect(events[0].params?.amount).toBe(205);
      expect(() => expect(events.length).toBe(2)).toThrow();
    } finally {
      cleanup();
    }
    const result = computeDamage(makeCtx({ breakdown: [quadOnes(), single(5, 'd4')] }));
    expect(recordDamageEvents(result, NEUTRAL_ENEMY).map((e) => e.params?.amount)).toEqual([200, 5]);
  });

  test('мутация «плоский [...journal,e]» → счётчик копий O(N) на append → структурный бюджет падает; откат', async () => {
    const { mod, cleanup } = await loadJournalMutant([
      {
        from: 'const tail = [...j.tail, stamped];',
        to: 'const flat = [...j.segments.flat(), ...j.tail]; const tail = [...flat, stamped];',
      },
      {
        from: 'return { segments: j.segments, tail, length: j.length + 1, hash };',
        to: 'return { segments: [], tail, length: j.length + 1, hash };',
      },
      {
        from: 'return { segments: [...j.segments, tail], tail: [], length: j.length + 1, hash };',
        to: 'return { segments: [], tail, length: j.length + 1, hash };',
      },
    ]);
    try {
      const events: GameEvent[] = [];
      for (let i = 0; i < 600; i++) events.push(undeadSelfDamageEvent(i));
      let j: Journal = mod.emptyJournal();
      let lastCopies = 0;
      for (const e of events) {
        const { next, copies } = appendCopies(j, e, mod.appendEvent);
        lastCopies = copies;
        j = next;
      }
      // деградация доказана: ~N копий на последнем append, не ≤ chunk+spine.
      const budget = SEGMENT_SIZE + j.segments.length + 3;
      expect(lastCopies).toBeGreaterThan(budget);
      expect(lastCopies).toBeGreaterThanOrEqual(events.length - 1);
      expect(() => expect(lastCopies).toBeLessThanOrEqual(budget)).toThrow();
    } finally {
      cleanup();
    }
    // откат: продуктовый append снова в бюджете chunk+spine.
    let j = emptyJournal();
    for (let i = 0; i < 600; i++) {
      const { next, copies } = appendCopies(j, undeadSelfDamageEvent(i));
      expect(copies).toBeLessThanOrEqual(SEGMENT_SIZE + j.segments.length + 3);
      j = next;
    }
  });

  test('мутация «логировать reject» → журнал растёт на reject → тест AC-5 падает; после отката модуль чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const original = readFileSync(modulePath, 'utf8');
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '  if (!legalPhases.includes(state.phase)) {\n    return {\n      state,\n      rejected: `Действие ${action.type} недоступно в фазе «${PHASE_NAMES[state.phase]}»`,\n    };\n  }',
        to: '  if (!legalPhases.includes(state.phase)) {\n    const reason = `Действие ${action.type} недоступно в фазе «${PHASE_NAMES[state.phase]}»`;\n    return {\n      state: { ...state, journal: appendEvent(state.journal, { type: \'REJECT\', text: reason }) },\n      rejected: reason,\n    };\n  }',
      },
    ]);
    try {
      const state = makeState('choice');
      const L = state.journal.length;
      const H = state.journal.hash;
      const t = mod.reduce(state, { type: 'ROLL' });
      expect(t.rejected).not.toBeNull();
      expect(t.state.journal.length).not.toBe(L); // мутант логирует reject
      expect(t.state.journal.hash).not.toBe(H);
      expect(() => expect(t.state.journal.length).toBe(L)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState('choice');
    const t = reduce(state, { type: 'ROLL' });
    expect(t.state.journal.length).toBe(state.journal.length);
    expect(t.state.journal.hash).toBe(state.journal.hash);
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanHardcode(original, moduleReportPath, gameValues)).toEqual([]);
  });
});
