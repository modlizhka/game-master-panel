import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { replay } from '../../../src/engine/src/core/replay';
import type { RunRecord } from '../../../src/engine/src/core/replay';
import { appendEvent } from '../../../src/engine/src/core/journal';
import type { Journal } from '../../../src/engine/src/core/journal';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  DieInstance,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType, ItemId } from '../../../src/engine/src/data/registry';
import { scanSource } from './support/engine-isolation-scanner';
import { collectGameValues, scanSource as scanHardcode } from './support/registry-hardcode-guard';

// Story-004 (foundation-replay): обработчик NEW_RUN — полный сброс забега
// (RULES §5.4) и replay от начального состояния (ADR-0010/0002, ревизия
// 2026-11-20). QA-кейсы story (QL-STORY-READY 2026-11-23, AC-1..3). Все проверки
// детерминированы (фикстуры seed=42/1337, без Math.random/таймеров/DOM); мутации —
// во временных копиях os.tmpdir с откатом (rmSync, try/finally).
//
// Gate NEW_RUN — фаза 'lost' (LEGAL_PHASES): канонически 'lost' = «полегла вся
// партия» (state.ts Phase doc, §5.4). hp-предикат смерти (hp≤0) и переход в 'lost'
// — §3.7 шаг 5, DEFERRED Core turn-machine; явный hp-предикат в обработчике не
// добавляется (матрица policy_scaffold legalActions≡reduce требует синхронности
// с фазовым gate policy.ts). Частичная гибель/живые — боевые фазы → reject.
//
// AC-2: полностью принятая запись replay() с NEW_RUN в середине недостижима из
// blank-state в Foundation-каркасе (переход в 'lost' — DEFERRED Core). Покрытие:
// (a) прямая reduce-цепочка от defeat-фикстуры [INIT_RUN{A},…,NEW_RUN,INIT_RUN'{B},…]
// — оба забега, upgrades=0 не переносятся, map/rng второго от B; (b) replay()
// независимого сегмента [INIT_RUN'{B},…] от blank ≡ состояние после сброса+INIT_RUN'
// (включая журнал) — «replay от начального состояния воспроизводит сброс» (ADR-0010);
// (c) регресс: replay() полной записи останавливается на NEW_RUN (reject,
// divergedAt, прежнее состояние). Прецедент — replay-003 AC-4 (roll-фикстура).
//
// Контракт журнала — segment (решение 2026-12-14, утверждено пользователем):
// принятый NEW_RUN начинает НОВУЮ пустую хеш-цепочку (journal := blank.state.journal),
// граница нового забега — INIT_RUN; прежняя цепочка не переносится, событие сброса
// не аппендится. Replay записи нового забега от blank воспроизводит live-журнал
// точно (serializeRun несёт только actionLog нового забега).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

/** Сид первого забега фикстур (QA: seed=42). */
const SEED_A = 42;
/** Сид второго забега после сброса (независимость map/rng от A). */
const SEED_B = 1337;

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Потоки RNG из сида (createRngStreams нормализует >>>0 внутри, ADR-0006). */
function streams(seed: number) {
  const r = createRngStreams(seed);
  if (!r.ok) throw new Error(r.reason);
  return r.streams;
}

/** Позиционные CharacterId партии (контракт engine-core 005/006). */
function partyIds(players: number): string[] {
  return Array.from({ length: players }, (_, i) => `char-${String.fromCharCode(97 + i)}`);
}

/** Валидный INIT_RUN (E24): players/classes/seed/initiative — перестановка партии. */
function initAction(players: number, classes: Array<'knight' | 'mage'>, seed: number, initiative: string[]): Action {
  return { type: 'INIT_RUN', players, classes, seed, initiative };
}

/** INIT_RUN с произвольным (в т.ч. невалидным) payload — для негативных кейсов. */
function rawInit(payload: Record<string, unknown>): Action {
  return { type: 'INIT_RUN', ...payload } as unknown as Action;
}

/** Экземпляр кубика стола (обычный д6 без эффектов). */
function die(id: string, face: number): DieInstance {
  return {
    id, face, type: 'normal', owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false,
  };
}

/** Состояние боя (§8.4); заряды «раз за бой» не израсходованы. */
function battle(): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location: 'glade',
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [3, 4],
    knightFirstRoll: {},
  };
}

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): Array<{ type: string; text: string }> {
  const out: Array<{ type: string; text: string }> = [];
  for (const seg of j.segments) for (const e of seg) out.push({ type: e.type, text: e.text });
  for (const e of j.tail) out.push({ type: e.type, text: e.text });
  return out;
}

/** Рекурсивная заморозка (deep-frozen входы — проверка отсутствия мутаций). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
  }
  return obj;
}

/** Прокачка >0 по всем 7 шкалам реестра (§7) —fixture «прогресс есть что терять». */
function nonzeroUpgrades(): Record<ComboType, number> {
  const out = {} as Record<ComboType, number>;
  for (const combo of Object.keys(registry.upgrades) as ComboType[]) out[combo] = 3;
  return out;
}

/**
 * Сконфигурированный забег через реальный INIT_RUN (партия/map/rng детерминированы
 * сидом), обогащённый прогрессом: gold/прокачка/инвентарь/банк/стол/бой/этаж.
 * Основа defeat- и partial-фикстур (QA: фикстуры конструируются напрямую).
 */
function progressedRun(seed: number, players: number): RunState {
  const classes = Array.from({ length: players }, (_, i) => (i % 2 === 0 ? 'knight' : 'mage') as 'knight' | 'mage');
  const base = reduce(blankState(), initAction(players, classes, seed, partyIds(players))).state;
  const party: CharacterState[] = base.party.map((c) => ({
    ...c, level: 2, inventory: ['armor', 'donut'] as ItemId[],
  }));
  return {
    ...base,
    party,
    gold: 120,
    upgrades: nonzeroUpgrades(),
    floor: 2,
    node: base.map.floors[1][1].id,
    bank: { current: 40, locked: 10, lockedBreakdown: null, breakdown: [] },
    table: [die('d1', 1), die('d2', 2)],
    battle: battle(),
    seenArtifacts: ['armor'],
    coffeeQueue: [partyIds(players)[players - 1]],
    floorFlags: { beerUsed: true },
    journal: appendEvent(base.journal, { type: 'ROLL', text: 'Бросок костей (виртуальный)' }),
  };
}

/**
 * Поражение (§5.4): все персонажи мертвы (hp≤0, включая границу 0), фаза 'lost'.
 * Переход в 'lost' выполняет Core turn-machine (§3.7 шаг 5, DEFERRED); фикстура
 * конструируется напрямую — каноническое состояние экрана поражения.
 */
function defeatFixture(seed: number = SEED_A): RunState {
  const run = progressedRun(seed, 2);
  const party = run.party.map((c, i) => ({ ...c, hp: i === 0 ? 0 : -5 }));
  return deepFreeze({ ...run, party, phase: 'lost' as Phase });
}

/**
 * Частичная гибель (AC-3): из 2 персонажей один мёртв (hp≤0), один жив; бой не
 * завершён (фаза 'choice'). Не поражение — NEW_RUN нелегален.
 */
function partialDeathFixture(): RunState {
  const run = progressedRun(SEED_A, 2);
  const party = run.party.map((c, i) => (i === 0 ? { ...c, hp: -3 } : c));
  return deepFreeze({ ...run, party, phase: 'choice' as Phase });
}

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал не тронуты. */
function assertReject(t: Transition, before: RunState): void {
  expect(Object.keys(t).sort()).toEqual(['rejected', 'state']);
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before); // referentially equal (ADR-0002)
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.rng.world.state).toBe(before.rng.world.state);
  expect(t.state.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
  expect(t.state.journal.length).toBe(before.journal.length);
  expect(t.state.journal.hash).toBe(before.journal.hash);
}

/** Успех: rejected=null, новый снимок state; форма Transition ровно {state,rejected}. */
function assertAccept(t: Transition, before: RunState): void {
  expect(Object.keys(t).sort()).toEqual(['rejected', 'state']);
  expect(t.rejected).toBeNull();
  expect(t.state).not.toBe(before);
}

/** upgrades=0 по всем 7 шкалам реестра (§7, TR-combo-007: уровни не переносятся). */
function expectZeroUpgrades(state: RunState): void {
  const combos = Object.keys(registry.upgrades) as ComboType[];
  expect(combos.length).toBe(7);
  expect(Object.keys(state.upgrades).sort()).toEqual([...combos].sort());
  for (const combo of combos) expect(state.upgrades[combo], `шкала ${combo}`).toBe(0);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };

/**
 * Загружает мутант reducer.ts: зависимости стираются в .mjs рядом, спецификаторы
 * импортов мутанта переписываются на них (конвенция reducer_contract/init_run).
 * Мутация обязана найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-newrun-mutant-'));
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (конвенция
    // reducer_contract/init_run). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }), dir };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: gate поражения и полное обнуление ───

describe('story-004 AC-1: NEW_RUN в поражении → полный сброс ≡ createInitialState (включая пустой журнал)', () => {
  test('поражение (все мертвы, hp≤0 включая 0) → NEW_RUN принят; state deep-equal blank-state (включая журнал)', () => {
    const defeat = defeatFixture();
    const t = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(t, defeat);
    expect(t.state).toEqual(blankState());
    expect(t.state.phase).toBe('setup');
    expect(t.state.version).toBe(RUN_STATE_VERSION);
  });

  test('принятый NEW_RUN → upgrades=0 по всем 7 шкалам §7, gold=0, map/battle пусты, прогресс/инвентарь обнулены', () => {
    const defeat = defeatFixture();
    // До сброса прогресс есть: прокачка >0, gold>0, инвентарь/этаж/бой заполнены.
    expect(defeat.gold).toBeGreaterThan(0);
    for (const combo of Object.keys(registry.upgrades) as ComboType[]) {
      expect(defeat.upgrades[combo]).toBeGreaterThan(0);
    }
    const t = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(t, defeat);
    expectZeroUpgrades(t.state);
    expect(t.state.gold).toBe(0);
    expect(t.state.map.floors).toEqual([]);
    expect(t.state.battle).toBeNull();
    expect(t.state.party).toEqual([]);
    expect(t.state.table).toEqual([]);
    expect(t.state.floor).toBe(0);
    expect(t.state.node).toBe('');
    expect(t.state.seenArtifacts).toEqual([]);
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
    expect(t.state.initiative).toEqual([]);
    expect(t.state.active).toBe('');
    expect(t.state.coffeeQueue).toEqual([]);
    expect(t.state.floorFlags).toEqual({ beerUsed: false });
  });

  test('принятый NEW_RUN → сид/rng сброшены в blank-значения (материализация — только INIT_RUN)', () => {
    const defeat = defeatFixture();
    const blank = blankState();
    const t = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(t, defeat);
    expect(t.state.seed).toBe(blank.seed);
    expect(t.state.rng).toEqual(blank.rng);
    expect(t.state.rng.world.state).toBe(blank.rng.world.state);
    expect(t.state.rng.playerRolls.state).toBe(blank.rng.playerRolls.state);
  });

  test('принятый NEW_RUN → журнал — новая пустая цепочка (segment, 2026-12-14): прежние записи не переносятся, события сброса нет', () => {
    const defeat = defeatFixture();
    expect(journalEvents(defeat.journal).length).toBe(2); // INIT_RUN + ROLL фикстуры
    const t = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(t, defeat);
    // Цепочка нового забега пуста до INIT_RUN; хеш-корень — стартовый хеш пустого журнала.
    expect(t.state.journal).toEqual(blankState().journal);
    expect(journalEvents(t.state.journal)).toEqual([]);
    expect(t.state.journal.length).toBe(0);
  });

  test('жив хотя бы один / середина боя (боевые фазы) → reject с русской причиной, state toBe вход', () => {
    const run = progressedRun(SEED_A, 2); // оба живы, бой идёт
    for (const phase of ['altar', 'roll', 'accepted', 'choice', 'node'] as Phase[]) {
      const state = deepFreeze({ ...run, phase });
      const t = reduce(state, { type: 'NEW_RUN' });
      assertReject(t, state);
    }
  });

  test('NEW_RUN дважды → второй отказ (после сброса фаза setup, не поражение); state toBe', () => {
    const defeat = defeatFixture();
    const first = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(first, defeat);
    const second = reduce(first.state, { type: 'NEW_RUN' });
    assertReject(second, first.state);
    expect(second.state.journal.length).toBe(first.state.journal.length);
  });

  test('чистота: deep-frozen вход не мутируется; повторный вызов идентичен; Math.random/Date.now/performance.now не вызваны', () => {
    const defeat = defeatFixture();
    const before = JSON.stringify(defeat);
    const randomSpy = vi.spyOn(Math, 'random');
    const dateNowSpy = vi.spyOn(Date, 'now');
    const perfSpy = vi.spyOn(performance, 'now');
    try {
      const a = reduce(defeat, { type: 'NEW_RUN' });
      const b = reduce(defeat, { type: 'NEW_RUN' });
      expect(a.state).toEqual(b.state);
      expect(JSON.stringify(defeat)).toBe(before);
      expect(randomSpy).not.toHaveBeenCalled();
      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('мутация «сброс заменён сохранением прогресса» → AC-1 обнуление падает (чувствительность)', async () => {
    // Мутант: вместо blank-state возвращается прежний state (прогресс не сброшен).
    const { mod, cleanup, dir } = await loadReducerMutant([
      { from: 'return { state: blank.state, rejected: null };', to: 'return { state, rejected: null };' },
    ]);
    try {
      const defeat = defeatFixture();
      const t = mod.reduce(defeat, { type: 'NEW_RUN' });
      expect(t.rejected).toBeNull();
      // Мутант сохраняет прокачку/gold — проверка обнуления обязана падать.
      expect(t.state.gold).toBe(defeat.gold);
      for (const combo of Object.keys(registry.upgrades) as ComboType[]) {
        expect(t.state.upgrades[combo]).toBeGreaterThan(0);
      }
    } finally {
      cleanup();
    }
    expect(existsSync(dir)).toBe(false);
    // Реальный reducer обнуляет.
    expectZeroUpgrades(reduce(defeatFixture(), { type: 'NEW_RUN' }).state);
  });

  test('мутация «журнал перенесён из прежнего забега» → проверка пустой цепочки падает (чувствительность)', async () => {
    // Мутант: вместо новой пустой цепочки переносит журнал прежнего забега (carry).
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'return { state: blank.state, rejected: null };', to: 'return { state: { ...blank.state, journal: state.journal }, rejected: null };' },
    ]);
    try {
      const defeat = defeatFixture();
      const t = mod.reduce(defeat, { type: 'NEW_RUN' });
      expect(t.rejected).toBeNull();
      // Мутант перенёс прежнюю цепочку — длина 2 вместо 0.
      expect(t.state.journal.length).toBe(defeat.journal.length);
    } finally {
      cleanup();
    }
    // Реальный reducer: новая пустая цепочка до INIT_RUN (segment).
    const t = reduce(defeatFixture(), { type: 'NEW_RUN' });
    expect(t.state.journal.length).toBe(0);
  });
});

// ─── AC-2: повторная конфигурация и replay обоих забегов ───

describe('story-004 AC-2: после NEW_RUN забег конфигурируется INIT_RUN; replay от начального состояния воспроизводит сброс', () => {
  test('прямая цепочка [INIT_RUN{A},…,NEW_RUN,INIT_RUN{B}] → оба забега; upgrades=0 не переносятся (TR-combo-007)', () => {
    const defeat = defeatFixture(SEED_A); // первый забег: сид A, прокачка >0
    const reset = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(reset, defeat);
    expectZeroUpgrades(reset.state); // уровни первого забега не перенесены
    const initB = initAction(1, ['mage'], SEED_B, ['char-a']); // иной players во втором забеге
    const second = reduce(reset.state, initB);
    assertAccept(second, reset.state);
    expect(second.state.seed).toBe(SEED_B);
    expect(second.state.phase).toBe('altar');
    expect(second.state.party.length).toBe(1);
    expect(second.state.party[0].class).toBe('mage');
    expectZeroUpgrades(second.state); // INIT_RUN не восстанавливает уровни
    // Журнал — только сегмент нового забега: INIT_RUN{B} (segment, 2026-12-14).
    const events = journalEvents(second.state.journal);
    expect(events.map((e) => e.type)).toEqual(['INIT_RUN']);
  });

  test('map/rng второго забега derive от B, независимы от A (сброс ≡ blank, включая журнал)', () => {
    const defeat = defeatFixture(SEED_A);
    const reset = reduce(defeat, { type: 'NEW_RUN' });
    const initB = initAction(1, ['mage'], SEED_B, ['char-a']);
    const second = reduce(reset.state, initB).state;
    // Эталон: второй забег из чистого blank-state — все ветви равны (segment: журнал тоже).
    const directSecond = reduce(blankState(), initB).state;
    expect(second).toEqual(directSecond);
    // RNG второго забега не наследует поток первого (сид A ≠ B).
    const firstA = reduce(blankState(), initAction(2, ['knight', 'mage'], SEED_A, partyIds(2))).state;
    expect(second.rng.world.state).not.toBe(firstA.rng.world.state);
    expect(second.rng.playerRolls.state).not.toBe(firstA.rng.playerRolls.state);
  });

  test('A===B допустим: сброс всё равно полный (прокачка/gold обнулены до повторного INIT_RUN)', () => {
    const defeat = defeatFixture(SEED_A);
    const reset = reduce(defeat, { type: 'NEW_RUN' });
    assertAccept(reset, defeat);
    expectZeroUpgrades(reset.state);
    expect(reset.state.gold).toBe(0);
    const initSame = initAction(2, ['knight', 'mage'], SEED_A, partyIds(2));
    const second = reduce(reset.state, initSame);
    assertAccept(second, reset.state);
    expect(second.state.seed).toBe(SEED_A);
    expectZeroUpgrades(second.state);
    expect(second.state.gold).toBe(0);
  });

  test('невалидный INIT_RUN после сброса → reject с русской причиной, blank-state сохранён (state toBe)', () => {
    const reset = reduce(defeatFixture(), { type: 'NEW_RUN' }).state;
    const invalid = rawInit({ players: 1, classes: ['mage'], seed: 1.5, initiative: ['char-a'] });
    const t = reduce(reset, invalid);
    assertReject(t, reset);
    expect(t.state.party).toEqual([]);
    expect(t.state.phase).toBe('setup');
  });

  test('replay независимого сегмента [INIT_RUN{B},…] от blank ≡ состояние после сброса+INIT_RUN (включая журнал)', () => {
    // ADR-0010: replay от начального состояния воспроизводит сброс — второй забег
    // из записи неотличим от прямого blank→INIT_RUN{B} (segment: журнал нового
    // забега строится с нуля, прежняя цепочка через NEW_RUN не переносится).
    const defeat = defeatFixture(SEED_A);
    const reset = reduce(defeat, { type: 'NEW_RUN' }).state;
    const initB = initAction(1, ['mage'], SEED_B, ['char-a']);
    const tail: Action[] = [initB, { type: 'SET_AUTO_ROLLS', enabled: false }];
    let direct = reset;
    for (const action of tail) direct = reduce(direct, action).state;
    const record: RunRecord = { version: RUN_STATE_VERSION, seed: SEED_B, actions: tail };
    const result = replay(deepFreeze(record));
    expect(result.ok).toBe(true);
    expect(result.final).toEqual(direct);
  });

  test('регресс: replay полной записи [INIT_RUN{A},…,NEW_RUN] из blank останавливается на NEW_RUN (переход в lost — DEFERRED Core)', () => {
    // Из blank-state принятые Foundation-действия достигают только setup→altar;
    // NEW_RUN в середине полностью принятой записи недостижим (Core turn-machine
    // вводит 'lost'). Контракт replay: reject → {ok:false, divergedAt:k, причина},
    // прежнее состояние сохранено, проигрывание остановлено.
    const initA = initAction(2, ['knight', 'mage'], SEED_A, partyIds(2));
    const actions: Action[] = [initA, { type: 'SET_AUTO_ROLLS', enabled: true }, { type: 'NEW_RUN' }];
    const record: RunRecord = { version: RUN_STATE_VERSION, seed: SEED_A, actions };
    const result = replay(deepFreeze(record));
    expect(result.ok).toBe(false);
    expect(result.divergedAt).toBe(2);
    expect(result.error).toBeTypeOf('string');
    expect(/[а-яё]/i.test(result.error as string)).toBe(true);
    // Прежнее состояние: два принятых действия; журнал несёт только INIT_RUN —
    // SET_AUTO_ROLLS настройка app, не журналируется (контракт reducer).
    let before = blankState();
    for (const action of actions.slice(0, 2)) before = reduce(before, action).state;
    expect(result.final).toEqual(before);
    expect(result.final.journal.length).toBe(1);
    expect(result.final.phase).toBe('altar');
  });
});

// ─── AC-3: гибель одного не разрешает NEW_RUN ───

describe('story-004 AC-3: частичная гибель → NEW_RUN reject; забег не сброшен; схема пропуска мёртвых', () => {
  test('гибель одного из 2 (1 жив) → NEW_RUN отклонён (русская причина, state toBe вход)', () => {
    const partial = partialDeathFixture();
    const t = reduce(partial, { type: 'NEW_RUN' });
    assertReject(t, partial);
  });

  test('частичная гибель → забег не сброшен: прогресс/map/прокачка целы (те же ссылки)', () => {
    const partial = partialDeathFixture();
    const t = reduce(partial, { type: 'NEW_RUN' });
    assertReject(t, partial);
    expect(t.state.gold).toBe(partial.gold);
    expect(t.state.map).toBe(partial.map);
    expect(t.state.upgrades).toBe(partial.upgrades);
    expect(t.state.party).toBe(partial.party);
    expect(t.state.floor).toBe(partial.floor);
    expect(t.state.battle).toBe(partial.battle);
  });

  test('схема пропуска: мёртвый исключён из очереди инициативы, живой продолжает (полное поведение — Core turn-machine)', () => {
    const partial = partialDeathFixture();
    const t = reduce(partial, { type: 'NEW_RUN' });
    assertReject(t, partial);
    // Схема: очередь живых = инициатива без мёртвых (hp≤0). Очередь не тронута
    // reject-ом; фактическое исключение мёртвого при переходе хода — Core (§3.7 шаг 7).
    const aliveQueue = t.state.initiative.filter((id) => {
      const c = t.state.party.find((p) => p.id === id);
      return c !== undefined && c.hp > 0;
    });
    expect(aliveQueue).not.toContain('char-a'); // мёртв (hp=-3)
    expect(aliveQueue).toContain('char-b'); // жив, продолжает
    expect(t.state.initiative).toBe(partial.initiative);
  });

  test('гибель предпоследнего (из 3 мертвы 2, 1 жив) → ещё не поражение: NEW_RUN reject', () => {
    const run = progressedRun(SEED_A, 3);
    const party = run.party.map((c, i) => (i < 2 ? { ...c, hp: 0 } : c));
    const state = deepFreeze({ ...run, party, phase: 'choice' as Phase });
    const t = reduce(state, { type: 'NEW_RUN' });
    assertReject(t, state);
    expect(t.state.party.filter((c) => c.hp > 0).length).toBe(1);
  });

  test('мутация «окно NEW_RUN расширено на боевую фазу» → частичная гибель принимается (чувствительность)', async () => {
    // Мутант: LEGAL_PHASES NEW_RUN включает 'choice' → gate частичной гибели сломан.
    const { mod, cleanup } = await loadReducerMutant([
      { from: "NEW_RUN: ['lost'],", to: "NEW_RUN: ['lost', 'choice']," },
    ]);
    try {
      const partial = partialDeathFixture();
      const t = mod.reduce(partial, { type: 'NEW_RUN' });
      // Мутант принимает NEW_RUN при живом персонаже — инвариант AC-3 нарушен.
      expect(t.rejected).toBeNull();
      expect(t.state).not.toBe(partial);
    } finally {
      cleanup();
    }
    // Реальный reducer отклоняет.
    expect(reduce(partialDeathFixture(), { type: 'NEW_RUN' }).rejected).not.toBeNull();
  });
});

// ─── Изоляция и hardcode guard затронутого модуля ───

describe('story-004: изоляция и data-driven числа reducer.ts', () => {
  test('reducer.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanSource(readFileSync(reducerPath, 'utf8'), 'core/reducer.ts')).toEqual([]);
  });

  test('reducer.ts — 0 хардкода игровых значений (ADR-0008, числа из реестра)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(reducerPath, 'utf8'), 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
  });
});