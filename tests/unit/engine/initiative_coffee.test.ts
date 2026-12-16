import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { endTurnChain, reduce } from '../../../src/engine/src/core/reducer';
import type { EndTurnChainOptions } from '../../../src/engine/src/core/reducer';
import { importRun, replay, serializeRun } from '../../../src/engine/src/core/replay';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterId,
  CharacterState,
  ClassId,
  Face,
  LocationId,
  MonsterId,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { advanceTurn, enterTurn } from '../../../src/engine/src/turn/turn-start';
import { registry } from '../../../src/engine/src/data/registry';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';

// Story-011 (turn-machine): инициатива §3.8 — пропуск мёртвых (R7), раунд,
// Кофе (E17). Канон design/RULES.md: §3.7 шаг 7 («ход переходит следующему
// живому персонажу по инициативе»), §3.8 («ходят по кругу; мёртвые персонажи
// пропускаются»; «раунд = каждый живой персонаж сходил по одному разу»;
// [УТОЧНЕНО] E17: «дополнительный ход от Кофе начинается сразу же после
// текущего хода; враг между текущим и дополнительным ходом не ходит. Кофе
// стакается: несколько Кофе дают несколько дополнительных ходов подряд»),
// §3.8 E24 (порядок: игроки → классы → сид → инициатива; игра начинается с
// Алтаря), §5 (гибель одного выбивает из инициативы, забег продолжается),
// §5.4 (полная гибель — 'lost', обнуление только NEW_RUN), §9.2 (Алтарь).
// Requirements: TR-turn-machine-013, TR-turn-machine-014. ADR-0002 (чистые
// детерминированные переходы), ADR-0006 (случайность — только seeded-потоки:
// инициатива и очередь Кофе — данные состояния, не скрытый RNG).
//
// Границы скоупа (Out of Scope истории 011):
// - endTurnChain §3.7 ЦЕЛИКОМ (шаги 1–6: Поджигание/атака/Шипы/E5/дом/смерть
//   партии/награда) — story-009; здесь шагом 7 проверяется только источник
//   очередности. Второй реализации шага 7 не добавлено: канальный путь —
//   endTurnChain, примитив хода — turn/turn-start.advanceTurn (AC-4), и их
//   согласованность проверяется напрямую.
// - INIT_RUN как конфигурация партии/маршрута (E24, generateRun, валидация
//   payload) — Foundation replay-002; здесь — порядок E24 и поведенческое
//   исполнение инициативы (круг/раунд) от сконфигурированного состояния.
// - наполнение coffeeQueue (USE_CONSUMABLE coffee) и гейт «Кофе не воскрешает»
//   — Feature consumables: в Core USE_CONSUMABLE — каркасный переход, очередь
//   заполняет Feature. Здесь проверяются потребление очереди шагом 7/примитивом
//   (E17), сериализуемость/replay и то, чтоhp ≤ 0 не поднимается.
//
// Все проверки детерминированы (сиды, фикстуры hp, ручной канал attackFaces;
// без Math.random/таймеров/DOM). Мутации — во временных копиях os.tmpdir с
// откатом (rmSync, try/finally), конвенция record/lock/burn_tick/end_turn_chain.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerRel = 'core/reducer.ts';
const turnStartRel = 'turn/turn-start.ts';

// ─── Data-driven числа фикстур (ADR-0008: реестр, не литералы) ───

const HP = registry.constants.max_character_hp;

/** Домен граней д6 (keys tables.combo_scores.set — та же конвенция, что reducer). */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const MIN_FACE = D6_FACES[0] as Face;

/** Позиционные CharacterId фикстур (контракт engine-core 005/006). */
const TRIO: readonly CharacterId[] = ['char-a', 'char-b', 'char-c'];
const QUARTET: readonly CharacterId[] = ['char-a', 'char-b', 'char-c', 'char-d'];

const EMPTY_OPTS: EndTurnChainOptions = {};

/**
 * Ручной канал шага 2 (контракт story-010 ENTER_ENEMY_FACES): одна минимальная
 * грань → урон 1 завершившему ход, мировые потоки не двигаются. Счёт атак врага
 * становится наблюдаемым без случайности (E17: «враг между ходами не ходит»).
 */
const ONE_HIT: EndTurnChainOptions = { attackFaces: { 'e-0': MIN_FACE } };

/** Гарантированно смертный урон шага 2 (Q12 без клампинга: hp уходит в минус). */
const LETHAL: EndTurnChainOptions = { ...ONE_HIT, attackModifiers: HP * 10 };

// ─── Фикстуры ───

/** Blank-state текущей версии (фаза 'setup') + seeded-потоки. */
function blank(seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams };
}

/** Состояние середины хода (фаза 'roll') — вход шага 7 / advanceTurn. */
function midTurn(seed = 42): RunState {
  return { ...blank(seed), phase: 'roll' };
}

function character(id: CharacterId, hp: number, cls: ClassId = 'knight'): CharacterState {
  return { id, class: cls, level: 0, hp, calculatedHp: HP, debuffs: [], inventory: [] };
}

function battleState(
  location: LocationId = 'glade',
  monster: MonsterId = 'goblin',
  enemyHp = HP * 3,
  diceCount = 1,
): BattleState {
  return {
    enemy: { monster, variant: null, hp: enemyHp, maxHp: enemyHp, diceCount },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

interface FixtureOptions {
  readonly ids?: readonly CharacterId[];
  readonly initiative?: readonly CharacterId[];
  readonly active?: CharacterId;
  readonly dead?: readonly CharacterId[];
  readonly coffeeQueue?: readonly CharacterId[];
  readonly battle?: BattleState | null;
  readonly seed?: number;
}

/**
 * Вход конца хода: партия с живыми/мёртвыми (hp ≤ 0 — Q12), инициатива,
 * активный, очередь Кофе (E17). Бой — по запросу (нужен для подсчёта атак
 * врага между ходами).
 */
function fixture(options: FixtureOptions = {}): RunState {
  const ids = options.ids ?? TRIO;
  const dead = new Set<CharacterId>(options.dead ?? []);
  const party = ids.map((id) => character(id, dead.has(id) ? -1 : HP));
  return {
    ...midTurn(options.seed),
    active: options.active ?? (ids[0] as CharacterId),
    initiative: [...(options.initiative ?? ids)],
    party,
    coffeeQueue: [...(options.coffeeQueue ?? [])],
    battle: options.battle === undefined ? null : options.battle,
    floor: 1,
  };
}

// ─── Оракулы ───

function journalEvents(journal: Journal): readonly GameEvent[] {
  const out: GameEvent[] = [];
  for (const segment of journal.segments) out.push(...segment);
  out.push(...journal.tail);
  return out;
}

function countOfType(journal: Journal, type: string): number {
  return journalEvents(journal).filter((e) => e.type === type).length;
}

/** Типы событий журнала состояния (входы фикстур — пустой журнал). */
function eventTypes(state: RunState): readonly string[] {
  return journalEvents(state.journal).map((e) => e.type);
}

const hpOf = (state: RunState, id: CharacterId): number =>
  state.party.find((c) => c.id === id)?.hp ?? NaN;

/**
 * Прогон цепочки конца хода §3.7 (шаг 7 — источник очередности): наблюдаемые
 * активные, очереди и состояния по числу завершённых ходов.
 */
function chainSequence(
  state: RunState,
  turns: number,
  options: EndTurnChainOptions = EMPTY_OPTS,
): { actives: CharacterId[]; queues: CharacterId[][]; states: RunState[] } {
  let current = state;
  const actives: CharacterId[] = [];
  const queues: CharacterId[][] = [];
  const states: RunState[] = [];
  for (let i = 0; i < turns; i++) {
    current = endTurnChain(current, options).state;
    actives.push(current.active);
    queues.push([...current.coffeeQueue]);
    states.push(current);
  }
  return { actives, queues, states };
}

/** Раунд §3.8: каждый живой персонаж сходил ровно по одному разу за раунд. */
function assertRounds(observed: readonly CharacterId[], alive: readonly CharacterId[]): void {
  expect(observed.length % alive.length, 'число ходов кратно числу живых').toBe(0);
  const expected = [...alive].sort();
  for (let i = 0; i < observed.length; i += alive.length) {
    const round = observed.slice(i, i + alive.length);
    expect(new Set(round).size, 'в раунде нет повторных ходов').toBe(alive.length);
    expect([...round].sort()).toEqual(expected);
  }
}

/** Канонический JSON-круг (RunState — сериализуемая схема, ADR-0010). */
function jsonRoundtrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

// ─── Мутационная загрузка (граф относительных импортов собирается из исходников) ───

interface Mutation {
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

interface Mutant<T> {
  readonly mod: T;
  readonly cleanup: () => void;
}

type ReducerModule = {
  endTurnChain: typeof endTurnChain;
  reduce: typeof reduce;
};

type TurnStartModule = {
  advanceTurn: typeof advanceTurn;
};

const flatName = (rel: string): string => `${rel.replace(/\.ts$/, '').replace(/\//g, '__')}.mjs`;

/**
 * Копирует модуль `entryRel` со всем транзитивным графом относительных импортов
 * в os.tmpdir, применяет мутации, исполняет strip-типов и динамически импортирует
 * сборку (конвенция story-003/009). Список зависимостей вычисляется из самих
 * исходников — харнесс не зависит от состава damage-модулей (соседняя миграция
 * адресации множителей не ломает фиксированный перечень файлов).
 */
async function loadMutant<T>(entryRel: string, mutations: readonly Mutation[]): Promise<Mutant<T>> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-initiative-coffee-'));
  const pending: string[] = [entryRel];
  const written = new Set<string>();
  try {
    while (pending.length > 0) {
      const rel = pending.shift() as string;
      if (written.has(rel)) continue;
      written.add(rel);
      let source = readFileSync(join(engineSrc, rel), 'utf8');
      for (const mutation of mutations) {
        if (mutation.file !== rel) continue;
        if (!source.includes(mutation.from)) {
          throw new Error(`Мутация не найдена в ${rel}: ${mutation.from.trim()}`);
        }
        source = source.replace(mutation.from, mutation.to);
      }
      source = source.replace(/from '(\.\.?\/[^']+)'/g, (_match, spec: string) => {
        // Спецификаторы engine — без расширения (чистый TS, ADR-0001).
        const dep = `${normalize(join(dirname(rel), spec)).replace(/\\/g, '/')}.ts`;
        pending.push(dep);
        return `from './${flatName(dep)}'`;
      });
      writeFileSync(join(dir, `${flatName(rel)}.mjs`), stripTypeScriptTypes(source, { mode: 'strip' }), 'utf8');
    }
    const file = join(dir, `${flatName(entryRel)}.mjs`);
    // Спецификатор Known-at-author-time НЕ является: путь собирается в runtime
    // (os.tmpdir), статический импорт невозможен — намеренная загрузка мутанта.
    const mod = (await import(pathToFileURL(file).href)) as T;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: инициатива §3.8 — круг, пропуск мёртвых (R7), раунд ───

describe('story-011 AC-1: инициатива — круг по initiative, мёртвые пропущены (R7), раунд = каждый живой по разу', () => {
  interface RoundCase {
    readonly name: string;
    readonly initiative: readonly CharacterId[];
    readonly dead: readonly CharacterId[];
    readonly turns: number;
    readonly active?: CharacterId;
  }

  const CASES: readonly RoundCase[] = [
    { name: 'три живых × 2 раунда', initiative: TRIO, dead: [], turns: 6 },
    { name: 'средний мёртв — круг a↔c', initiative: TRIO, dead: ['char-b'], turns: 6 },
    { name: 'двое мертвы из четверых', initiative: QUARTET, dead: ['char-b', 'char-c'], turns: 6 },
    { name: 'один живой из трёх — свои ходы подряд', initiative: TRIO, dead: ['char-b', 'char-c'], turns: 4 },
    { name: 'мёртвый первый в инициативе (активный — второй)', initiative: TRIO, dead: ['char-a'], active: 'char-b', turns: 4 },
  ];

  for (const testCase of CASES) {
    test(`${testCase.name}: шаг 7 §3.7`, () => {
      const st = fixture({
        ids: testCase.initiative,
        initiative: testCase.initiative,
        dead: testCase.dead,
        active: testCase.active,
      });
      const alive = testCase.initiative.filter((id) => !testCase.dead.includes(id));
      const { actives, states } = chainSequence(st, testCase.turns);

      // Раунд = каждый живой ровно по разу; мёртвый не ходит ни на одном ходу.
      assertRounds(actives, alive);
      for (const deadId of testCase.dead) expect(actives).not.toContain(deadId);

      // R7 §5: мёртвые выбиты из инициативы, забег продолжается.
      for (const after of states) {
        expect(after.initiative).toEqual(alive);
        expect(after.phase).not.toBe('lost');
        expect(countOfType(after.journal, 'RUN_LOST')).toBe(0);
        expect(after.party).toHaveLength(st.party.length);
      }

      // Продвижение хода не трогает ничего, кроме активного/журнала/очистки R7:
      // hp партии, стол, банк, сид и потоки неизменны (атаки врага нет).
      const last = states[states.length - 1] as RunState;
      expect(last.party.map((c) => c.hp)).toEqual(st.party.map((c) => c.hp));
      expect(last.table).toBe(st.table);
      expect(last.bank).toBe(st.bank);
      expect(last.seed).toBe(st.seed);
      expect(last.rng).toBe(st.rng);
      expect(last.coffeeQueue).toEqual([]);
    });
  }

  test('гибель активного на шаге 2 (атака врага): выбивание из инициативы, ход следующему живому, забег не обнулён', () => {
    const st = fixture({ initiative: TRIO, dead: ['char-b'], battle: battleState() });
    const res = endTurnChain(st, LETHAL);

    expect(res.attacked).toBe(true);
    expect(res.lost).toBe(false);
    expect(res.state.phase).toBe('roll');
    expect(res.state.active).toBe('char-c'); // char-a погиб шагом 2, char-b мёртв ранее — оба пропущены
    expect(res.state.initiative).toEqual(['char-c']);
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(1);
    expect(countOfType(res.state.journal, 'RUN_LOST')).toBe(0);
    expect(res.state.party.map((c) => c.id)).toEqual([...TRIO]); // гибель одного забег не очищает (§5)
    expect(hpOf(res.state, 'char-a')).toBeLessThanOrEqual(0);
    expect(hpOf(res.state, 'char-c')).toBe(HP);

    // Единственный живой ведёт раунды сам; его гибель — полная гибель партии.
    const second = endTurnChain(res.state, LETHAL);
    expect(second.lost).toBe(true);
    expect(second.state.phase).toBe('lost');
    expect(countOfType(second.state.journal, 'RUN_LOST')).toBe(1);
    expect(second.state.party.map((c) => c.id)).toEqual([...TRIO]);
  });

  test('полная гибель партии — фаза lost, шагов 6/7 нет (§5.4; обнуление — только NEW_RUN)', () => {
    const st = fixture({ initiative: TRIO, dead: TRIO, battle: null });
    const res = endTurnChain(st, EMPTY_OPTS);
    expect(res.lost).toBe(true);
    expect(res.state.phase).toBe('lost');
    expect(countOfType(res.state.journal, 'TURN_PASS')).toBe(0);
    expect(countOfType(res.state.journal, 'COFFEE_TURN')).toBe(0);
    expect(res.state.active).toBe('char-a'); // продвижения нет
    expect(res.state.party).toHaveLength(TRIO.length);
  });

  test('enterTurn шаг 1: гибель активного от эффекта локации — R7, свой ход не продолжается', () => {
    const st = fixture({ initiative: TRIO, dead: ['char-b'], battle: battleState('volcano') });
    const res = enterTurn(st, { locationEffect: { rawDamage: HP * 10 } });
    expect(res.died).toBe('char-a');
    expect(res.advanced).toBe(true);
    expect(res.lost).toBe(false);
    expect(res.state.active).toBe('char-c'); // char-b (hp ≤ 0) пропущен (§3.8)
    expect(res.state.initiative).not.toContain('char-a'); // погибший удалён (§5)
    expect(res.state.phase).not.toBe('lost'); // забег продолжается
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(1);
  });
});

// ─── AC-2: Кофе E17 — доп. ход сразу, враг между ходами не ходит, стакается ───

describe('story-011 AC-2: Кофе E17 — дополнительный ход того же персонажа сразу, стакается очередью FIFO', () => {
  test('три Кофе: три подрядных хода char-a, ровно одна атака врага на цепочку, затем следующий живой', () => {
    const st = fixture({ initiative: TRIO, battle: battleState(), coffeeQueue: ['char-a', 'char-a', 'char-a'] });
    const res = chainSequence(st, 4, ONE_HIT);

    expect(res.actives).toEqual(['char-a', 'char-a', 'char-a', 'char-b']);
    expect(res.queues).toEqual([['char-a', 'char-a'], ['char-a'], [], []]);
    for (const after of res.states) expect(after.initiative).toEqual([...TRIO]); // круг не вращается, пока очередь непуста

    // Ровно одна атака шага 2 на завершённый ход: между текущим и дополнительным
    // ходом враг не ходит (и не «пропускается» — наказание за ход всегда одно).
    res.states.forEach((after, index) => {
      expect(countOfType(after.journal, 'enemy-attack'), `атак врага после хода ${index + 1}`).toBe(index + 1);
      expect(countOfType(after.journal, 'COFFEE_TURN')).toBe(Math.min(index + 1, 3));
    });
    expect(countOfType((res.states[2] as RunState).journal, 'TURN_PASS')).toBe(0);
    expect(countOfType((res.states[3] as RunState).journal, 'TURN_PASS')).toBe(1);

    // Враг бьёт только того, чей ход завершился: доп. ходы — того же персонажа.
    const targets = journalEvents((res.states[3] as RunState).journal)
      .filter((e) => e.type === 'enemy-attack')
      .map((e) => e.params?.target);
    expect(targets).toEqual(['char-a', 'char-a', 'char-a', 'char-a']);
  });

  test('стакается ×N: N записей → N подрядных ходов, порядок — FIFO (голова раньше хвоста)', () => {
    const st = fixture({ initiative: TRIO, battle: battleState(), coffeeQueue: ['char-b', 'char-a', 'char-b'] });
    const res = chainSequence(st, 4, ONE_HIT);
    // [b,a,b] → b, a, b (по головам очереди), затем инициатива от завершившего ход b → c.
    expect(res.actives).toEqual(['char-b', 'char-a', 'char-b', 'char-c']);
    expect(res.queues).toEqual([['char-a', 'char-b'], ['char-b'], [], []]);
    expect(journalEvents((res.states[0] as RunState).journal)
      .filter((e) => e.type === 'COFFEE_TURN')
      .map((e) => e.params?.character)).toEqual(['char-b']);
    expect(journalEvents((res.states[2] as RunState).journal)
      .filter((e) => e.type === 'COFFEE_TURN')
      .map((e) => e.params?.character)).toEqual(['char-b', 'char-a', 'char-b']);
  });

  test('лишних событий между Кофе нет: TURN_PASS/CHARACTER_DEATH/награда не эмитируются, бой продолжается', () => {
    const st = fixture({ initiative: TRIO, battle: battleState(), coffeeQueue: ['char-a', 'char-a'] });
    const after = endTurnChain(endTurnChain(st, ONE_HIT).state, ONE_HIT).state;
    expect(after.active).toBe('char-a');
    expect(countOfType(after.journal, 'TURN_PASS')).toBe(0);
    expect(countOfType(after.journal, 'CHARACTER_DEATH')).toBe(0);
    expect(countOfType(after.journal, 'RUN_LOST')).toBe(0);
    expect(countOfType(after.journal, 'battle-reward')).toBe(0);
    expect(after.battle).not.toBeNull();
    expect(hpOf(after, 'char-b')).toBe(HP); // враг бил только завершившего ход
    expect(hpOf(after, 'char-c')).toBe(HP);
  });
});

// ─── AC-3: E24 — игроки → классы → сид → инициатива → Алтарь ───

describe('story-011 AC-3: E24 — порядок инициализации и старт с Алтаря', () => {
  function initRun(
    players: number,
    classes: readonly ClassId[],
    seed: number,
    initiative: readonly CharacterId[],
  ): Action {
    return { type: 'INIT_RUN', players, classes, seed, initiative };
  }

  test('INIT_RUN: партия (игроки) → классы позиционно → сид → инициатива → фаза altar, активный первый в инициативе', () => {
    const t = reduce(blank(), initRun(3, ['knight', 'mage', 'knight'], 42, ['char-c', 'char-a', 'char-b']));
    expect(t.rejected).toBeNull();
    const s = t.state;
    expect(s.party.map((c) => c.id)).toEqual(['char-a', 'char-b', 'char-c']); // 1) игроки
    expect(s.party.map((c) => c.class)).toEqual(['knight', 'mage', 'knight']); // 2) классы
    expect(s.seed).toBe(42); // 3) сид (given) материализован
    expect(s.initiative).toEqual(['char-c', 'char-a', 'char-b']); // 4) инициатива — точная перестановка
    expect(s.active).toBe('char-c');
    expect(s.phase).toBe('altar'); // 5) игра начинается с Алтаря (§9.2)
    expect(countOfType(s.journal, 'INIT_RUN')).toBe(1);
    expect(s.floor).toBe(1);
    expect(s.node.trim().length).toBeGreaterThan(0);
  });

  test('инициатива E24 исполняется по кругу: c → a → b → c (раунд = каждый живой раз)', () => {
    const s = reduce(blank(), initRun(3, ['mage', 'knight', 'mage'], 42, ['char-c', 'char-a', 'char-b'])).state;
    const { actives, states } = chainSequence(s, 6);
    expect(actives).toEqual(['char-a', 'char-b', 'char-c', 'char-a', 'char-b', 'char-c']);
    assertRounds(actives, ['char-a', 'char-b', 'char-c']);
    for (const after of states) expect(after.initiative).toEqual(['char-c', 'char-a', 'char-b']);
  });

  test('заданный сид воспроизводит ту же партию/инициативу/маршрут; другой сид — иной мировой поток', () => {
    const action = initRun(3, ['knight', 'mage', 'knight'], 42, ['char-b', 'char-c', 'char-a']);
    const a = reduce(blank(7), action).state;
    const b = reduce(blank(9), action).state;
    expect(jsonRoundtrip(b)).toEqual(jsonRoundtrip(a)); // всё определяется сидом действия, не состоянием входа
    const other = reduce(blank(7), initRun(3, ['knight', 'mage', 'knight'], 43, ['char-b', 'char-c', 'char-a'])).state;
    expect(other.initiative).toEqual(a.initiative); // инициатива задана явно — от сида не зависит
    expect(other.party).toEqual(a.party);
    // Каркас маршрута §8.1 каноничен (узлы/kind/этажи) — от сида не зависит;
    // seeded-различие после миграции run-002 — в КОНТЕНТЕ узлов (стадия A:
    // враг/тип ивента), а не только в позиции мирового потока (ADR-0009 §2).
    expect(other.map.floors.map((f) => f.map((n) => [n.id, n.kind, n.floor, n.revealed])))
      .toEqual(a.map.floors.map((f) => f.map((n) => [n.id, n.kind, n.floor, n.revealed])));
    expect(JSON.stringify(other.map)).not.toBe(JSON.stringify(a.map));
    expect(other.rng.world).not.toEqual(a.rng.world);
    expect(other.seed).toBe(43);
  });

  test('чистота: INIT_RUN не мутирует вход (deep-frozen blank-state), повторный вызов даёт равный результат', () => {
    const before = deepFreeze(blank());
    const t1 = reduce(before, initRun(2, ['knight', 'knight'], 42, ['char-b', 'char-a']));
    const t2 = reduce(before, initRun(2, ['knight', 'knight'], 42, ['char-b', 'char-a']));
    expect(t1.state).not.toBe(before);
    expect(jsonRoundtrip(t2.state)).toEqual(jsonRoundtrip(t1.state));
    expect(t2.state.journal.hash).toBe(t1.state.journal.hash);
  });
});

// ─── AC-4: продвижение хода с учётом очереди Кофе ───

describe('story-011 AC-4: advanceTurn/шаг 7 — сначала доп. ходы Кофе, затем следующий живой, мёртвые пропущены', () => {
  interface QueueCase {
    readonly name: string;
    readonly coffeeQueue: readonly CharacterId[];
    readonly dead?: readonly CharacterId[];
    readonly expectActive: CharacterId;
    readonly expectQueue: readonly CharacterId[];
    readonly expectEvent: 'COFFEE_TURN' | 'TURN_PASS';
  }

  const CASES: readonly QueueCase[] = [
    { name: 'пустая очередь — следующий живой', coffeeQueue: [], expectActive: 'char-b', expectQueue: [], expectEvent: 'TURN_PASS' },
    { name: 'один Кофе — доп. ход того же персонажа', coffeeQueue: ['char-a'], expectActive: 'char-a', expectQueue: [], expectEvent: 'COFFEE_TURN' },
    { name: 'два Кофе — потреблена первая запись, хвост ждать следующего хода', coffeeQueue: ['char-a', 'char-a'], expectActive: 'char-a', expectQueue: ['char-a'], expectEvent: 'COFFEE_TURN' },
    { name: 'голова мертва — следующий живой записи, мертвец не воскрешён', coffeeQueue: ['char-b', 'char-a'], dead: ['char-b'], expectActive: 'char-a', expectQueue: [], expectEvent: 'COFFEE_TURN' },
    { name: 'вся очередь мертва — записи выбывают, ход по кругу', coffeeQueue: ['char-b', 'char-b'], dead: ['char-b'], expectActive: 'char-c', expectQueue: [], expectEvent: 'TURN_PASS' },
    { name: 'мёртвый следующий по инициативе пропущен', coffeeQueue: [], dead: ['char-b'], expectActive: 'char-c', expectQueue: [], expectEvent: 'TURN_PASS' },
    { name: 'мёртвый и живой вперемешку, живой в хвосте', coffeeQueue: ['char-b', 'char-c', 'char-b'], dead: ['char-b'], expectActive: 'char-c', expectQueue: ['char-b'], expectEvent: 'COFFEE_TURN' },
  ];

  for (const testCase of CASES) {
    test(`advanceTurn: ${testCase.name}`, () => {
      const st = fixture({ initiative: TRIO, dead: testCase.dead, coffeeQueue: testCase.coffeeQueue });
      const t = advanceTurn(st);
      expect(t.active).toBe(testCase.expectActive);
      expect([...t.coffeeQueue]).toEqual([...testCase.expectQueue]);
      expect(eventTypes(t)).toEqual([testCase.expectEvent]);
      expect(t.phase).toBe(st.phase); // фаза/стол/партия/бой — не ветвь продвижения
      expect(t.table).toBe(st.table);
      expect(t.party).toBe(st.party);
      expect(t.battle).toBe(st.battle);
    });

    test(`примитив и шаг 7 согласованы (нет расхождения двух путей): ${testCase.name}`, () => {
      const st = fixture({
        initiative: TRIO,
        dead: testCase.dead,
        coffeeQueue: testCase.coffeeQueue,
        battle: battleState(),
      });
      const chain = endTurnChain(st, ONE_HIT).state;
      const primitive = advanceTurn(st);
      expect(primitive.active).toBe(chain.active);
      expect([...primitive.coffeeQueue]).toEqual([...chain.coffeeQueue]);
    });
  }

  test('advanceTurn: единственный живой, активный вне порядка, живых нет', () => {
    const alone = fixture({ initiative: TRIO, dead: ['char-b', 'char-c'] });
    expect(advanceTurn(alone)).toBe(alone); // следующий живой — сам активный, смены нет

    const orphan = fixture({ initiative: TRIO, active: 'ghost' });
    expect(advanceTurn(orphan).active).toBe('char-a'); // активный вне порядка — обход с начала

    const wiped = fixture({ initiative: TRIO, dead: TRIO });
    expect(advanceTurn(wiped)).toBe(wiped); // живых нет — решение о гибели за вызывающим (enterTurn/story-009)
  });

  test('цепочка: гибель активного шагом 2 аннулирует его очередь Кофе, ход следующему живому, затем полная гибель — lost', () => {
    const st = fixture({ initiative: TRIO, dead: ['char-b'], coffeeQueue: ['char-a', 'char-a'], battle: battleState() });
    const first = endTurnChain(st, LETHAL); // char-a гибнет шагом 2 — его доп. ходы не выдаются
    expect(first.extraTurn).toBe(false);
    expect(first.state.active).toBe('char-c');
    expect(first.state.coffeeQueue).toEqual([]); // R7: записи мертвеца выбыли
    expect(first.state.initiative).toEqual(['char-c']);
    expect(countOfType(first.state.journal, 'COFFEE_TURN')).toBe(0);

    const second = endTurnChain(first.state, LETHAL);
    expect(second.lost).toBe(true);
    expect(second.state.phase).toBe('lost');
  });
});

// ─── AC-5: детерминизм, сериализуемость очереди, отсутствие воскрешения ───

describe('story-011 AC-5: сериализуемость/replay очереди Кофе, детерминизм инициативы, мёртвый не воскрешается', () => {
  test('coffeeQueue сериализуема: JSON-круг состояния сохраняет очередь и воспроизводит ту же последовательность ходов', () => {
    const st = fixture({
      initiative: TRIO,
      dead: ['char-b'],
      coffeeQueue: ['char-a', 'char-b', 'char-a'],
      battle: battleState(),
    });
    const restored = jsonRoundtrip(st);
    expect(restored.coffeeQueue).toEqual(['char-a', 'char-b', 'char-a']);

    const original = chainSequence(st, 4, ONE_HIT);
    const replayed = chainSequence(restored, 4, ONE_HIT);
    expect(replayed.actives).toEqual(original.actives);
    expect(replayed.queues).toEqual(original.queues);
    expect(replayed.states[3]?.journal.hash).toBe(original.states[3]?.journal.hash);
    expect(jsonRoundtrip(replayed.states[3])).toEqual(jsonRoundtrip(original.states[3]));
    // Живая голова очереди после мёртвого соседа: b (hp ≤ 0) хода не получает.
    expect(original.actives).toEqual(['char-a', 'char-a', 'char-c', 'char-a']);
  });

  test('replay журнала E24: сериализованная запись воспроизводит инициативу и порядок ходов', () => {
    const action: Action = {
      type: 'INIT_RUN',
      players: 3,
      classes: ['knight', 'mage', 'knight'],
      seed: 42,
      initiative: ['char-c', 'char-a', 'char-b'],
    };
    const direct = reduce(blank(), action);
    expect(direct.rejected).toBeNull();
    const record = serializeRun(direct.state, [action]);
    const imported = importRun(JSON.stringify(record));
    const first = replay(imported);
    const second = replay(imported);

    expect(first.ok).toBe(true);
    expect(first.error).toBeUndefined();
    expect(first.final.initiative).toEqual(['char-c', 'char-a', 'char-b']);
    expect(first.final.active).toBe('char-c');
    expect(first.final.phase).toBe('altar');
    expect(jsonRoundtrip(first.final)).toEqual(jsonRoundtrip(direct.state));
    expect(jsonRoundtrip(second.final)).toEqual(jsonRoundtrip(first.final));
    // Восстановленная по запису инициатива ведёт тот же круг.
    expect(chainSequence(first.final, 3).actives).toEqual(['char-a', 'char-b', 'char-c']);
  });

  test('мёртвый в очереди хода не получает и hp не восстанавливает; USE_CONSUMABLE кофе мёртвому hp не поднимает', () => {
    const st = fixture({ initiative: TRIO, dead: ['char-b'], coffeeQueue: ['char-b', 'char-b'], battle: battleState() });
    const { actives, states } = chainSequence(st, 3, ONE_HIT);
    expect(actives).toEqual(['char-c', 'char-a', 'char-c']);
    expect(states[0]?.coffeeQueue).toEqual([]); // записи мертвеца выбыли (R7)
    for (const after of states) {
      expect(actives).not.toContain('char-b');
      expect(hpOf(after, 'char-b')).toBe(-1); // hp ≤ 0 сохранён — воскрешения нет
    }

    const target = states[0] as RunState;
    const consumed = reduce(target, { type: 'USE_CONSUMABLE', item: 'coffee', target: 'char-b' });
    expect(consumed.rejected).toBeNull(); // каркасный переход Core; гейт цели — Feature consumables
    expect(hpOf(consumed.state, 'char-b')).toBe(-1); // расходник hp мёртвого не меняет
    expect(consumed.state.coffeeQueue).toEqual([]); // наполнение очереди — Feature consumables
    expect(consumed.state.active).toBe(target.active);
  });

  test('чистота и детерминизм: одинаковый вход → равный выход/хеш; вход (deep-frozen) не мутирован', () => {
    const st = deepFreeze(fixture({
      initiative: TRIO,
      dead: ['char-c'],
      coffeeQueue: ['char-a', 'char-a'],
      battle: battleState(),
    }));
    const snapshot = jsonRoundtrip(st);
    const a = endTurnChain(st, ONE_HIT);
    const b = endTurnChain(st, ONE_HIT);
    expect(jsonRoundtrip(b.state)).toEqual(jsonRoundtrip(a.state));
    expect(b.state.journal.hash).toBe(a.state.journal.hash);
    expect(b.extraTurn).toBe(a.extraTurn);
    expect(jsonRoundtrip(st)).toEqual(snapshot);

    const primitiveA = advanceTurn(st);
    const primitiveB = advanceTurn(st);
    expect(jsonRoundtrip(primitiveB)).toEqual(jsonRoundtrip(primitiveA));
    expect(primitiveB.journal.hash).toBe(primitiveA.journal.hash);
  });
});

// ─── Мутации: соответствующие проверки обязаны быть красными ───

describe('story-011: мутации ломают инициативу/раунд/Кофе (откат чист)', () => {
  test('мутация «мёртвый ходит» (живость игнорирует hp) → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<ReducerModule>(reducerRel, [
      {
        file: reducerRel,
        from: '  return character !== undefined && character.hp > 0;',
        to: '  return character !== undefined; // МУТАНТ: hp ≤ 0 считается живым',
      },
    ]);
    try {
      const st = fixture({ initiative: TRIO, dead: ['char-b'] });
      const res = mod.endTurnChain(st, EMPTY_OPTS);
      expect(res.state.active).toBe('char-b'); // ход получен мертвецом — §3.8/R7 нарушен
      expect(res.state.initiative).toEqual([...TRIO]); // и мертвец остался в порядке
    } finally {
      cleanup();
    }
    const clean = endTurnChain(fixture({ initiative: TRIO, dead: ['char-b'] }), EMPTY_OPTS).state;
    expect(clean.active).toBe('char-c');
    expect(clean.initiative).toEqual(['char-a', 'char-c']);
  });

  test('мутация «враг атакует между ходами Кофе» → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<ReducerModule>(reducerRel, [
      {
        file: reducerRel,
        from: '      extraTurn = true;',
        to: `      event({
        type: 'enemy-attack',
        text: 'МУТАНТ: атака врага между текущим и дополнительным ходом',
        params: { target: ended, amount: 0 },
      }); // E17 нарушен
      extraTurn = true;`,
      },
    ]);
    try {
      const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a'], battle: battleState() });
      const res = mod.endTurnChain(st, ONE_HIT);
      expect(res.state.active).toBe('char-a');
      expect(countOfType(res.state.journal, 'enemy-attack')).toBe(2); // две атаки на один завершённый ход
    } finally {
      cleanup();
    }
    const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a'], battle: battleState() });
    const clean = endTurnChain(st, ONE_HIT).state;
    expect(clean.active).toBe('char-a');
    expect(countOfType(clean.journal, 'enemy-attack')).toBe(1);
  });

  test('мутация «смерть одного очищает забег» → AC-1 (забег продолжается) падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<ReducerModule>(reducerRel, [
      {
        file: reducerRel,
        from: '  if (current.party.length > 0 && !current.party.some((c) => c.hp > 0)) {',
        to: '  if (current.party.some((c) => c.hp <= 0)) { // МУТАНТ: гибель одного = поражение',
      },
    ]);
    try {
      const st = fixture({ initiative: TRIO, dead: ['char-b'] });
      const res = mod.endTurnChain(st, EMPTY_OPTS);
      expect(res.state.phase).toBe('lost'); // один труп обнулил забег — §5 нарушен
      expect(res.state.active).toBe('char-a'); // шага 7 нет
      expect(countOfType(res.state.journal, 'RUN_LOST')).toBe(1);
    } finally {
      cleanup();
    }
    const clean = endTurnChain(fixture({ initiative: TRIO, dead: ['char-b'] }), EMPTY_OPTS).state;
    expect(clean.phase).toBe('roll');
    expect(clean.active).toBe('char-c');
  });

  test('мутация «Кофе не стакается» (очередь очищается после первой записи) → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<ReducerModule>(reducerRel, [
      { file: reducerRel, from: 'coffeeQueue: queue.slice(take + 1)', to: 'coffeeQueue: []' },
    ]);
    try {
      const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a', 'char-a'], battle: battleState() });
      const first = mod.endTurnChain(st, ONE_HIT);
      const second = mod.endTurnChain(first.state, ONE_HIT);
      expect(first.state.active).toBe('char-a');
      expect(first.state.coffeeQueue).toEqual([]); // остаток очереди потерян
      expect(second.state.active).toBe('char-b'); // второй доп. ход заменён продвижением
    } finally {
      cleanup();
    }
    const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a', 'char-a'], battle: battleState() });
    const clean = chainSequence(st, 2, ONE_HIT);
    expect(clean.actives).toEqual(['char-a', 'char-a']);
    expect(clean.queues[1]).toEqual(['char-a']);
  });

  test('мутация «шаг 7 игнорирует coffeeQueue» → AC-4 (цепочка) падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<ReducerModule>(reducerRel, [
      {
        file: reducerRel,
        from: '  const queue = current.coffeeQueue;',
        to: '  const queue: readonly CharacterId[] = []; // МУТАНТ: очередь не читается',
      },
    ]);
    try {
      const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a'], battle: battleState() });
      const res = mod.endTurnChain(st, ONE_HIT);
      expect(res.extraTurn).toBe(false);
      expect(res.state.active).toBe('char-b'); // доп. ход потерян — круг вращается
      expect([...res.state.coffeeQueue]).toEqual(['char-a', 'char-a']);
      expect(countOfType(res.state.journal, 'COFFEE_TURN')).toBe(0);
    } finally {
      cleanup();
    }
    const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a'], battle: battleState() });
    const clean = endTurnChain(st, ONE_HIT);
    expect(clean.extraTurn).toBe(true);
    expect(clean.state.active).toBe('char-a');
    expect([...clean.state.coffeeQueue]).toEqual(['char-a']);
    expect(countOfType(clean.state.journal, 'COFFEE_TURN')).toBe(1);
  });

  test('мутация «игра не с Алтаря» (фаза INIT_RUN) → AC-3 падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<ReducerModule>(reducerRel, [
      { file: reducerRel, from: "          phase: 'altar',", to: "          phase: 'node', // МУТАНТ: не Алтарь (§9.2)" },
    ]);
    try {
      const t = mod.reduce(blank(), {
        type: 'INIT_RUN',
        players: 2,
        classes: ['knight', 'mage'],
        seed: 42,
        initiative: ['char-b', 'char-a'],
      });
      expect(t.state.phase).toBe('node');
    } finally {
      cleanup();
    }
    const clean = reduce(blank(), {
      type: 'INIT_RUN',
      players: 2,
      classes: ['knight', 'mage'],
      seed: 42,
      initiative: ['char-b', 'char-a'],
    }).state;
    expect(clean.phase).toBe('altar');
  });

  test('мутация «advanceTurn игнорирует coffeeQueue» → AC-4 (примитив) падает; откат чист', async () => {
    const { mod, cleanup } = await loadMutant<TurnStartModule>(turnStartRel, [
      {
        file: turnStartRel,
        from: '  const queue = current.coffeeQueue;',
        to: '  const queue: readonly CharacterId[] = []; // МУТАНТ: очередь не читается',
      },
    ]);
    try {
      const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a'] });
      const t = mod.advanceTurn(st);
      expect(t.active).toBe('char-b'); // доп. ход потерян, инициатива вращается
      expect([...t.coffeeQueue]).toEqual(['char-a', 'char-a']);
      expect(eventTypes(t)).toEqual(['TURN_PASS']);
    } finally {
      cleanup();
    }
    const clean = advanceTurn(fixture({ initiative: TRIO, coffeeQueue: ['char-a', 'char-a'] }));
    expect(clean.active).toBe('char-a');
    expect([...clean.coffeeQueue]).toEqual(['char-a']);
    expect(eventTypes(clean)).toEqual(['COFFEE_TURN']);
  });
});

// ─── Границы: примитив не исполняет шаги 2–6 цепочки, случайность не читает ───

describe('story-011: границы advanceTurn и детерминизм инициативы', () => {
  test('advanceTurn не трогает бой/награды/фазу/RNG (шаги 2–6 — ответственность цепочки)', () => {
    const st = fixture({ initiative: TRIO, battle: battleState('glade', 'goblin', 1), coffeeQueue: ['char-a'] });
    const t = advanceTurn(st);
    expect(t.battle).toBe(st.battle); // смерть врага/награда §9.1 — шаг 6 цепочки, не примитива
    expect(t.phase).toBe(st.phase);
    expect(t.rng).toBe(st.rng); // случайность не извлекается
    expect(eventTypes(t)).toEqual(['COFFEE_TURN']);
  });

  test('шаг 7 не двигает мировые потоки при ручном канале граней; авто-канал — детерминирован сидом', () => {
    const st = fixture({ initiative: TRIO, battle: battleState() });
    const manual = endTurnChain(st, ONE_HIT).state;
    expect(manual.rng.world).toBe(st.rng.world);
    const autoA = endTurnChain(st, EMPTY_OPTS).state;
    const autoB = endTurnChain(st, EMPTY_OPTS).state;
    expect(autoA.rng.world).not.toBe(st.rng.world); // auto-rolls потребляют мировой поток
    expect(autoA.rng.world).toEqual(autoB.rng.world); // один и тот же сид → один и тот же расход
    expect(autoA.active).toBe(autoB.active);
  });

  test('advanceTurn и enterTurn не вводят новых сущностей: очередь — только CharacterId из партии', () => {
    const st = fixture({ initiative: TRIO, coffeeQueue: ['char-a'] });
    const partyIds = st.party.map((c) => c.id);
    const t = advanceTurn(st);
    for (const id of [...t.coffeeQueue, t.active]) expect(partyIds).toContain(id);
    const res = enterTurn(st);
    for (const id of [...res.state.coffeeQueue, res.state.active]) expect(partyIds).toContain(id);
  });
});
