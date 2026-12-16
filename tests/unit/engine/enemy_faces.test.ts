import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { endTurnChain, reduce } from '../../../src/engine/src/core/reducer';
import type { Transition } from '../../../src/engine/src/core/reducer';
import { equalModuloMode } from '../../../src/engine/src/core/mode-equality';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  DieInstance,
  EnemyVariantId,
  Face,
  LocationId,
  MonsterId,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import type { EnemyDieId } from '../../../src/engine/src/core/action';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-010 (turn-machine): ENTER_ENEMY_FACES — ручной ввод граней врага (E3, R6).
// Канон: design/RULES.md §3.7/§8.3 (E3: урон = сумма граней Nд6, «Автоматические
// броски» переключает только источник; R6: HP≤0 — враг не атакует; Шипы —
// отдельный ответный канал; фильтр Призрачного к атакам врага не применяется);
// ADR-0002 ревизия 2026-11-20 (атомарный полный состав; при автобросках
// ENTER_ENEMY_FACES отклоняется; режим app-local — НЕ поле RunState, gate по
// контексту окна 'choice' + живой враг + состав; enemyDiceHistory из фактических
// граней независимо от источника); ADR-0006 (ENTER_ENEMY_FACES не двигает
// потоки; равенство режимов equalModuloMode).
//
// Разрешение «уточнить» из Implementation Notes: флаг auto-rolls в state писать
// запрещено замороженным контрактом story-006 (reducer_contract: после
// SET_AUTO_ROLLS journal/rng те же ссылки, полей режима нет) и ADR-0002
// («Режим не входит в RunState») —Gate выбора в авто-режиме обеспечивается
// фазовым окном: после RECORD/сгорания цепочка уже разыграла атаку мировым RNG,
// ENTER_ENEMY_FACES вне 'choice' → фазовый reject (русская причина).
//
// Мутации — во временных копиях os.tmpdir с откатом (rmSync, try/finally),
// конвенция end_turn_chain/record; всё детерминировано (сиды, без
// Math.random/таймеров/DOM).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');

// ─── Data-driven числа фикстур (ADR-0008: реестр, не литералы) ───

const HP = registry.constants.max_character_hp;
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];
/** Ответный урон Шипастого фикстуры (Feature run: д6×этаж — здесь контрактом). */
const THORNS = 6;

// ─── Фикстуры ───

function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

function die(id: string, face: number, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id, face: face as Face, type: 'normal', owner: 'char-a', enchant: null,
    enchantOwner: null, iceCounter: 0, flooded: false, temporary: false, ...overrides,
  };
}

function character(id: string, inventory: readonly ItemId[] = [], hp = HP): CharacterState {
  return { id, class: 'mage', level: 0, hp, calculatedHp: HP, debuffs: [], inventory };
}

function battle(
  location: LocationId = 'glade',
  monster: MonsterId = 'goblin',
  variant: EnemyVariantId | null = null,
  enemyHp = HP * 3,
  diceCount = 2,
): BattleState {
  return {
    enemy: { monster, variant, hp: enemyHp, maxHp: enemyHp, diceCount },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Состояние точки выбора незавершённого хода: стол [1,5,2] — одна незачётная
 * грань без Дубля → обязательство «точка выбора», RECORD легален (§3.3);
 * банк нулевой (урон записи 0 — атака цепочки идёт чистым каналом story-010).
 */
function facesState(
  battleState: BattleState | null,
  phase: Phase = 'choice',
  seed = 42,
  party: readonly CharacterState[] = [character('char-a'), character('char-b')],
): RunState {
  return {
    ...makeState(phase, seed),
    active: 'char-a',
    initiative: party.map((c) => c.id),
    party,
    battle: battleState,
    floor: 1,
    table: [die('t1', 1), die('t2', 5), die('t3', 2)],
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

// ─── Оракулы/хелперы ───

function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (const seg of j.segments) out.push(...seg);
  out.push(...j.tail);
  return out;
}

function countOfType(j: Journal, type: string): number {
  return journalEvents(j).filter((e) => e.type === type).length;
}

function eventsOfType(j: Journal, type: string): GameEvent[] {
  return journalEvents(j).filter((e) => e.type === type);
}

/** Оракул auto-граней: nextInt(world,6)+base × n и конечный поток (шаг 2). */
function oracleFaces(stream: RngState, n: number): { faces: Face[]; sum: number; stream: RngState } {
  let world = stream;
  const faces: Face[] = [];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const draw = nextInt(world, D6_BOUND);
    world = draw.stream;
    const face = (draw.value + D6_BASE) as Face;
    faces.push(face);
    sum += face;
  }
  return { faces, sum, stream: world };
}

/** Русская причина reject + referential-unchanged контракт (ADR-0002). */
function assertReject(t: Transition, before: RunState): string {
  expect(t.rejected).not.toBeNull();
  const reason = t.rejected as string;
  expect(reason.length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(reason)).toBe(true);
  expect(t.state).toBe(before);
  expect(t.state.rng.world).toBe(before.rng.world);
  expect(t.state.rng.playerRolls).toBe(before.rng.playerRolls);
  expect(t.state.journal).toBe(before.journal);
  return reason;
}

// ─── Мутационная инфраструктура (конвенция loadChainMutant, story-009) ───

type FacesModule = {
  reduce: typeof reduce;
  endTurnChain: typeof endTurnChain;
};

async function loadFacesMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: FacesModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-faces-mutant-'));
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
      ['enchant-transition', 'classes/enchant-transition.ts'],
      ['electrify-blood', 'classes/electrify-blood.ts'],
      ['knight', 'classes/knight.ts'],
      ['burn', 'classes/burn.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
      ['damage-context', 'damage/damage-context.ts'],
      ['damage-journal', 'damage/damage-journal.ts'],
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
      .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
      .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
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
    writeFileSync(
      join(dir, 'apply-incoming-damage.mjs'),
      stripTypeScriptTypes(
        readFileSync(join(engineSrc, 'damage/apply-incoming-damage.ts'), 'utf8')
          .replaceAll("from '../core/state'", "from './state.mjs'")
          .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
          .replaceAll("from '../core/run'", "from './run.mjs'")
          .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
          .replaceAll("from '../core/rng'", "from './rng.mjs'")
          .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
          .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
          .replaceAll("from '../data/registry'", "from './registry.mjs'"),
        { mode: 'strip' },
      ),
      'utf8',
    );
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal']) {
      const depFile = join(dir, `${name}.mjs`);
      const depSrc = readFileSync(depFile, 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './action'", "from './action.mjs'")
        .replaceAll("from './state'", "from './state.mjs'")
        .replaceAll("from './policy'", "from './policy.mjs'")
        .replaceAll("from '../core/state'", "from './state.mjs'")
        .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
        .replaceAll("from '../core/run'", "from './run.mjs'")
        .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
        .replaceAll("from '../core/rng'", "from './rng.mjs'")
        .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from '../core/policy'", "from './core/policy.mjs'")
        .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(depFile, depSrc, 'utf8');
    }
    const file = join(dir, 'faces-reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор мутанта выбирается в runtime (os.tmpdir) — статический
    // импорт невозможен; намеренная загрузка модуля-мутанта (конвенция 003/009).
    const mod = (await import(pathToFileURL(file).href)) as FacesModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

const FULL: Readonly<Record<EnemyDieId, Face>> = { 'e-1': 3, 'e-2': 4 }; // Σ = 7
const SUM_FULL = 3 + 4;

// ─── AC-1: ручной ввод при авто-бросках выключенных — атомарный полный состав ───

describe('story-010 AC-1: ENTER_ENEMY_FACES принимает полный состав, gate частичного/избыточного', () => {
  test('полный состав принят: pending в battle, фаза/потоки не тронуты, журнал +1', () => {
    const st = deepFreeze(facesState(battle()));
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    expect(t.rejected).toBeNull();
    expect(t.state).not.toBe(st); // новый иммутабельный снимок (AC-4 контракта 006)
    expect(t.state.phase).toBe('choice'); // окно незавершённого хода, внефазового перехода нет
    // Граней-источник явный: потоки теми же ссылками (ADR-0006 — действие не двигает RNG).
    expect(t.state.rng.world).toBe(st.rng.world);
    expect(t.state.rng.playerRolls).toBe(st.rng.playerRolls);
    expect(t.state.battle?.pendingEnemyFaces).toEqual(FULL);
    const entry = eventsOfType(t.state.journal, 'ENTER_ENEMY_FACES').at(-1);
    expect(entry?.text).toBe('Ввод граней врага');
    expect(entry?.params).toMatchObject({ dice: 2 });
    // Вход не мутирован (deepFreeze + pending — новая ветка battle).
    expect(st.battle?.pendingEnemyFaces).toBeUndefined();
  });

  test('RECORD потребляет pending: урон = Σ граней, история из фактических граней, RNG не двигается', () => {
    const st = facesState(battle());
    const entered = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const t = reduce(entered.state, { type: 'RECORD' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('roll');
    // Шаги 2 цепочки граниты введёнными гранями (не мировым RNG): мир той же ссылкой.
    expect(t.state.rng.world).toBe(entered.state.rng.world);
    expect(t.state.rng.playerRolls).toBe(entered.state.rng.playerRolls);
    expect(t.state.party[0]!.hp).toBe(HP - SUM_FULL);
    expect(t.state.battle?.enemyDiceHistory).toEqual([3, 4]);
    expect(t.state.battle?.pendingEnemyFaces).toBeUndefined(); // потребление однократно
    const attack = eventsOfType(t.state.journal, 'enemy-attack').at(-1);
    expect(attack?.params).toMatchObject({ target: 'char-a', amount: SUM_FULL });
  });

  test('неполный состав (1 из 2) → reject с русской причиной, state referentially equal', () => {
    const st = facesState(battle());
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: { 'e-1': 3 } });
    const reason = assertReject(t, st);
    expect(reason).toContain('полный состав');
  });

  test('избыточный состав (3 из 2) → reject, state не изменён', () => {
    const st = facesState(battle());
    const t = reduce(st, {
      type: 'ENTER_ENEMY_FACES',
      faces: { 'e-1': 3, 'e-2': 4, 'e-3': 6 },
    });
    const reason = assertReject(t, st);
    expect(reason).toContain('полный состав');
    expect(st.battle?.pendingEnemyFaces).toBeUndefined();
  });

  test('грань вне домена д6 → reject (состав должен быть кубиками д6 врага)', () => {
    const st = facesState(battle());
    const outOfDomain = D6_FACES[D6_FACES.length - 1] + D6_BASE; // за закрытым множеством граней
    expect(D6_FACES.includes(outOfDomain)).toBe(false);
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: { 'e-1': outOfDomain, 'e-2': 4 } });
    const reason = assertReject(t, st);
    expect(reason).toContain('д6');
  });

  test('повторный полный ввод замещает pending (атомарность состава, не накопление)', () => {
    const st = facesState(battle());
    const first = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const second = reduce(first.state, {
      type: 'ENTER_ENEMY_FACES',
      faces: { 'e-1': 6, 'e-2': 1 },
    });
    expect(second.rejected).toBeNull();
    expect(second.state.battle?.pendingEnemyFaces).toEqual({ 'e-1': 6, 'e-2': 1 });
    const t = reduce(second.state, { type: 'RECORD' });
    expect(t.state.party[0]!.hp).toBe(HP - 7); // 6+1, след первого ввода не двойной
    expect(countOfType(t.state.journal, 'enemy-attack')).toBe(1);
  });

  test('вне боя ввод принимается как настройка окна без канала (матрица контракта 006)', () => {
    const st = facesState(null);
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    expect(t.rejected).toBeNull();
    expect(t.state).not.toBe(st);
    expect(t.state.battle).toBeNull();
    expect(t.state.rng).toBe(st.rng); // compose-объект rng: потоки не тронуты
    expect(countOfType(t.state.journal, 'ENTER_ENEMY_FACES')).toBe(1);
  });

  test('чистота: повторный reduce той же пары даёт равный выход; вход deepFreeze не мутирован', () => {
    const st = deepFreeze(facesState(battle()));
    const a = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const b = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    expect(a.state).toEqual(b.state);
    expect(a.state.journal.hash).toBe(b.state.journal.hash);
  });
});

// ─── AC-2: автоброски — мировой RNG; ручной вне окна отклоняется; равенство режимов ───

describe('story-010 AC-2: авто-канал мировым RNG, reject ручного вне окна, равенство режимов', () => {
  test('без pending: RECORD катает атаку мировым RNG (nextInt×diceCount), история = выкат', () => {
    const st = facesState(battle());
    const oracle = oracleFaces(st.rng.world, 2);
    const t = reduce(st, { type: 'RECORD' });
    expect(t.rejected).toBeNull();
    expect(t.state.party[0]!.hp).toBe(HP - oracle.sum);
    expect(t.state.rng.world).not.toBe(st.rng.world); // шаг 2 потребляет мир (ADR-0006)
    expect(t.state.rng.playerRolls).toBe(st.rng.playerRolls); // поток игрока не тронут
    expect(t.state.battle?.enemyDiceHistory).toEqual(oracle.faces);
  });

  test('авто-режим: после конца хода ENTER_ENEMY_FACES вне окна — reject (атака уже разыграна RNG)', () => {
    const st = facesState(battle());
    const ended = reduce(st, { type: 'RECORD' }); // auto-rolls on: цепочка катнула мировой RNG
    expect(ended.state.phase).toBe('roll');
    const late = reduce(ended.state, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const reason = assertReject(late, ended.state);
    expect(reason).toContain('ENTER_ENEMY_FACES'); // фазовая причина ADR-0002 (окно — choice)
    expect(reason).toContain('недоступно');
  });

  test('ручной ввод вне точки выбора (roll/accepted) — reject по фазовому gate', () => {
    for (const phase of ['roll', 'accepted'] as const) {
      const st = facesState(battle(), phase);
      const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
      assertReject(t, st);
    }
  });

  test('равенство режимов equalModuloMode: те же фактические грани → тот же итог, источник не важен', () => {
    // Авто: мир w0 катает F=w0-грани, итоговый мир w1. Ручной: тот же состав F при
    // мире, уже стоящем на w1 (ENTER_ENEMY_FACES потоки не двигает) → итоговые
    // состояния совпадают modulo mode-записи ENTER_ENEMY_FACES (источник граней).
    const st = facesState(battle());
    const oracle = oracleFaces(st.rng.world, 2);
    const auto = reduce(st, { type: 'RECORD' }).state;
    const manualStart: RunState = { ...st, rng: { world: oracle.stream, playerRolls: st.rng.playerRolls } };
    const entered = reduce(manualStart, { type: 'ENTER_ENEMY_FACES', faces: Object.fromEntries(
      oracle.faces.map((face, i) => [`e-${i + 1}`, face] as const),
    ) });
    const manual = reduce(entered.state, { type: 'RECORD' }).state;
    expect(auto.party[0]!.hp).toBe(manual.party[0]!.hp);
    expect(auto.battle?.enemyDiceHistory).toEqual(manual.battle?.enemyDiceHistory);
    expect(equalModuloMode(auto, manual)).toBe(true);
    // Тот же компаратор отрицает РАЗНЫЕ фактические грани (источник не легитимизирует итог).
    const wrong = reduce(
      reduce(manualStart, { type: 'ENTER_ENEMY_FACES', faces: { 'e-1': 1, 'e-2': 1 } }).state,
      { type: 'RECORD' },
    ).state;
    expect(equalModuloMode(auto, wrong)).toBe(false);
  });
});

// ─── AC-3: урон = Σ граней + модификаторы; Шипы — отдельный канал ───

describe('story-010 AC-3: величина атаки и отдельные Шипы', () => {
  test('модификаторы нежити/разновидности складываются с суммой граней (Проклятый дом ×2 = +Σ)', () => {
    // Feature-величины — контракт-параметры цепочки (attackModifiers): ×2 весь удар
    // нежити в доме = модификатор, равный сумме базовых граней (удвоение не только
    // базовых — вся величина удара).
    const st = facesState(battle('cursed_house', 'draugr'));
    const entered = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const res = endTurnChain(entered.state, {
      attackFaces: entered.state.battle!.pendingEnemyFaces!,
      attackModifiers: SUM_FULL,
    });
    expect(res.state.party[0]!.hp).toBe(HP - 2 * SUM_FULL);
    expect(res.state.battle?.enemyDiceHistory).toEqual([3, 4]); // история — базовые д6 атаки
    expect(eventsOfType(res.state.journal, 'enemy-attack').at(-1)?.params)
      .toMatchObject({ amount: 2 * SUM_FULL });
  });

  test('Шипы — отдельный ответный урон: не часть броска атаки и не входят в историю', () => {
    const st = facesState(battle('glade', 'goblin', 'spiky'));
    const entered = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const res = endTurnChain(entered.state, {
      attackFaces: entered.state.battle!.pendingEnemyFaces!,
      thornsRaw: THORNS,
    });
    const attackEvents = eventsOfType(res.state.journal, 'enemy-attack');
    const thornEvents = eventsOfType(res.state.journal, 'thorns');
    expect(attackEvents.length).toBe(1);
    expect(thornEvents.length).toBe(1);
    expect(attackEvents[0]!.params).toMatchObject({ amount: SUM_FULL }); // Σ 3+4, Шипы не в атаке
    expect(thornEvents[0]!.params).toMatchObject({ amount: THORNS });
    expect(res.state.party[0]!.hp).toBe(HP - SUM_FULL - THORNS);
    expect(res.state.battle?.enemyDiceHistory).toEqual([3, 4]); // состав атаки = diceCount, шипы — вне
    // Gate покрытия ручного ввода не требует граней Шипов: состав 2 = diceCount принят.
    expect(entered.rejected).toBeNull();
  });
});

// ─── AC-4: enemyDiceHistory из фактических граней обоих источников, очистка при начале боя ───

describe('story-010 AC-4: история врага — фактические грани, замена, отсутствие течи между боями', () => {
  test('ручной источник: история = введённые грани, а не то, что выкатил бы мировой RNG', () => {
    const st = facesState(battle());
    const oracle = oracleFaces(st.rng.world, 2);
    const manualFaces: Record<EnemyDieId, Face> = { 'e-1': 1, 'e-2': 2 };
    expect(oracle.faces).not.toEqual([1, 2]); // фикстура обязана различать источники
    const res = endTurnChain(st, { attackFaces: manualFaces });
    expect(res.state.battle?.enemyDiceHistory).toEqual([1, 2]);
    expect(res.state.battle?.enemyDiceHistory).not.toEqual(oracle.faces);
  });

  test('второй ход врага ЗАМЕЩАЕТ историю (последний завершённый ход, глубина 1)', () => {
    const st = facesState(battle());
    const first = endTurnChain(st, { attackFaces: { 'e-1': 2, 'e-2': 2 } });
    expect(first.state.battle?.enemyDiceHistory).toEqual([2, 2]);
    const second = endTurnChain(first.state, { attackFaces: { 'e-1': 5, 'e-2': 6 } });
    expect(second.state.battle?.enemyDiceHistory).toEqual([5, 6]);
  });

  test('завершение боя уносит pending/историю: новый бой начинается с чистой истории', () => {
    // Draugr (нежить) HP 1 + Крестик у активного: E5-самоурон = dealt атаки (7) —
    // враг умирает, шаг 6 завершает бой (applyBattleEnd), battle → null вместе с
    // историей/pending (течь ввода между боями структурно невозможна).
    const st = facesState(
      battle('cursed_house', 'draugr', null, 1),
      'choice',
      42,
      [character('char-a', ['cross']), character('char-b')],
    );
    const entered = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const t = reduce(entered.state, { type: 'RECORD' });
    expect(t.state.battle).toBeNull(); // бой завершён (шаг 6)
    expect(JSON.stringify(t.state)).not.toContain('pendingEnemyFaces'); // канал не переживает бой
    // Начало нового боя — новый BattleState: история/ввод не перетекают из прошлого боя.
    const fresh = battle();
    expect(fresh.enemyDiceHistory).toEqual([]);
    expect(fresh.pendingEnemyFaces).toBeUndefined();
    const next = facesState(fresh);
    const nextRecord = reduce(next, { type: 'RECORD' });
    expect(nextRecord.state.battle?.enemyDiceHistory).toEqual(oracleFaces(next.rng.world, 2).faces);
  });
});

// ─── AC-5: мёртвый враг (R6) и фильтр Призрачного не к атакам ───

describe('story-010 AC-5: HP≤0 — атаки нет, ввод не требуется; Призрачный не фильтрует атаку врага', () => {
  test('мёртвый враг: ENTER_ENEMY_FACES отклоняется (ввод не требуется), state referentially equal', () => {
    const st = facesState(battle('glade', 'goblin', null, 0));
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const reason = assertReject(t, st);
    expect(reason).toContain('повергнут');
  });

  test('отрицательное HP (Q12) — тот же reject R6', () => {
    const st = facesState(battle('glade', 'goblin', null, -3));
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    assertReject(t, st);
  });

  test('мёртвый враг в цепочке: шаг 2 пропущен (нет атаки/истории), Шипы нанесены (R6)', () => {
    const st = facesState(battle('glade', 'goblin', 'spiky', -1));
    const res = endTurnChain(st, { attackFaces: FULL, thornsRaw: THORNS });
    expect(res.attacked).toBe(false);
    expect(countOfType(res.state.journal, 'enemy-attack')).toBe(0);
    expect(countOfType(res.state.journal, 'thorns')).toBe(1);
    expect(res.state.party[0]!.hp).toBe(HP - THORNS);
    expect(res.state.battle).toBeNull(); // шаг 6: мёртвый враг → бой завершён, история уходит с ним
  });

  test('Призрачный враг бьёт полной суммой: порог «меньше 50×этаж» — фильтр УРОНА ПО врагу, не атаки', () => {
    const st = facesState(battle('glade', 'homunculus', 'ghost'));
    const entered = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const t = reduce(entered.state, { type: 'RECORD' });
    expect(t.state.party[0]!.hp).toBe(HP - SUM_FULL); // 7 < 50×1 — урон НЕ обнулён фильтром
    expect(eventsOfType(t.state.journal, 'enemy-attack').at(-1)?.params)
      .toMatchObject({ amount: SUM_FULL });
  });
});

// ─── Мутации (чувствительность; откат обязателен) ───

describe('story-010 мутации: частичный принят / история из RNG при ручном / источник меняет итог', () => {
  test('мутация «принять частичный состав» → AC-1 неполный/избыточный красные; откат чист', async () => {
    const { mod, cleanup } = await loadFacesMutant([
      { from: '  if (ids.length !== battle.enemy.diceCount) {', to: '  if (false) {' },
    ]);
    try {
      const st = facesState(battle());
      expect(mod.reduce(st, { type: 'ENTER_ENEMY_FACES', faces: { 'e-1': 3 } }).rejected).toBeNull();
      expect(mod.reduce(st, {
        type: 'ENTER_ENEMY_FACES',
        faces: { 'e-1': 3, 'e-2': 4, 'e-3': 1 },
      }).rejected).toBeNull();
    } finally {
      cleanup();
    }
    const st = facesState(battle());
    expect(reduce(st, { type: 'ENTER_ENEMY_FACES', faces: { 'e-1': 3 } }).rejected).not.toBeNull();
  });

  test('мутация «история только из RNG» → AC-4 ручного источника красная; откат чист', async () => {
    const { mod, cleanup } = await loadFacesMutant([
      { from: '    if (historyBattle !== null) {', to: '    if (historyBattle !== null && autoRolls) {' },
    ]);
    try {
      const st = facesState(battle());
      const res = mod.endTurnChain(st, { attackFaces: FULL });
      expect(res.state.battle?.enemyDiceHistory).toEqual([]); // фактические грани потеряны
    } finally {
      cleanup();
    }
    const st = facesState(battle());
    expect(endTurnChain(st, { attackFaces: FULL }).state.battle?.enemyDiceHistory).toEqual([3, 4]);
  });

  test('мутация «итог не зависит от фактических граней» → равенство/величина AC-2/AC-3 красные; откат чист', async () => {
    const { mod, cleanup } = await loadFacesMutant([
      { from: '      raw += sumEnemyFaces(options.attackFaces);', to: '      raw += D6_BASE * rolledFaces.length;' },
    ]);
    try {
      const st = facesState(battle());
      const res = mod.endTurnChain(st, { attackFaces: FULL });
      // Граней 3+4, мутант считает 1+1: урон не по фактическому составу (E3 нарушен).
      expect(res.state.party[0]!.hp).toBe(HP - 2 * D6_BASE);
    } finally {
      cleanup();
    }
    const st = facesState(battle());
    expect(endTurnChain(st, { attackFaces: FULL }).state.party[0]!.hp).toBe(HP - SUM_FULL);
  });

  test('мутация «pending не подаётся в цепочку» → AC-1 урон красным (атака RNG вместо ввода); откат чист', async () => {
    const { mod, cleanup } = await loadFacesMutant([
      {
        from: '  return { state: endTurnChain(chainState, pendingFaces === null ? {} : { attackFaces: pendingFaces }).state, rejected: null };',
        to: '  return { state: endTurnChain(chainState, {}).state, rejected: null };',
      },
    ]);
    try {
      const st = facesState(battle());
      const entered = mod.reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
      const t = mod.reduce(entered.state, { type: 'RECORD' });
      // Мутант игнорирует ручной канал: атака катается мировым RNG, поток двигается.
      expect(t.state.rng.world).not.toBe(entered.state.rng.world);
      expect(t.state.party[0]!.hp).not.toBe(HP - SUM_FULL);
    } finally {
      cleanup();
    }
    const st = facesState(battle());
    const entered = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    const t = reduce(entered.state, { type: 'RECORD' });
    expect(t.state.party[0]!.hp).toBe(HP - SUM_FULL);
    expect(t.state.rng.world).toBe(entered.state.rng.world);
  });
});

// ─── Границы реализации (скан reducer-кода story-010) ───

describe('story-010 границы: чистота канала ENTER_ENEMY_FACES', () => {
  const reducerSrc = readFileSync(reducerPath, 'utf8');

  function extract(name: string): string {
    const start = reducerSrc.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`${name} не найден в reducer.ts`);
    const end = reducerSrc.indexOf('\n}', start);
    return reducerSrc.slice(start, end);
  }

  test('applyEnemyFaces/enemyFacesRejection: без времени/глобального RNG, без nextInt', () => {
    for (const name of ['applyEnemyFaces', 'enemyFacesRejection'] as const) {
      const body = extract(name);
      expect(body).not.toMatch(/Math\.random|Date\.now|performance\.now|new Date/);
      expect(body).not.toContain('nextInt');
    }
  });

  test('поле режима в схеме отсутствует: pending — данные ввода, не режим (ADR-0002)', () => {
    const st = facesState(battle());
    const t = reduce(st, { type: 'ENTER_ENEMY_FACES', faces: FULL });
    expect(Object.keys(t.state).some((k) => /mode/i.test(k))).toBe(false);
    expect('autoRolls' in t.state).toBe(false);
    expect(Object.keys(t.state).some((k) => /autoRoll/i.test(k))).toBe(false);
  });
});
