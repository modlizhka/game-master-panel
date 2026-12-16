import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { endTurnChain, reduce } from '../../../src/engine/src/core/reducer';
import type { EndTurnChainOptions, Transition } from '../../../src/engine/src/core/reducer';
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
import type { ItemId } from '../../../src/engine/src/data/registry';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { registry } from '../../../src/engine/src/data/registry';
import type { EnemyDieId } from '../../../src/engine/src/core/action';

// Story-009 (turn-machine): Конец хода §3.7 — атомарная цепочка семи шагов
// (RULES.md §3.7/§3.8 [УТОЧНЕНО]: R6 пропуск атаки мёртвым врагом при живых
// Шипах, R7 мёртвые пропускаются и выбывают из инициативы, E5 самоурон нежити
// = dealt атаки (физический, стакуется с Шипами), лечение Проклятого дома
// только при HP>0, проверка партии/врага на шагах 5/6, награда однократно,
// E17 Кофе: дополнительный ход сразу, враг между ходами не ходит, стакается;
// Q8 Болото — после шага 7; R8: ВТОРОГО тика Поджигания в цепочке нет).
// ADR-0002 (один reduce, наблюдаемого промежуточного состояния нет — TR-ux-021),
// ADR-0006 (атака врага — МИРОВОЙ поток; поток игрока цепочкой не двигается),
// ADR-0007 (applyIncomingDamage/undeadSelfDamage — каналы damage-order-007).
//
// Границы скоупа: ENTER_ENEMY_FACES — story-010 (контракт attackFaces здесь);
// величины Feature run (модификаторы/Шипы/дом/Болото) — контракт-параметры;
// содержимое награды §9.1 — Feature rewards (цепочка фиксирует однократность
// событием battle-reward и завершением боя: battle → null).
//
// Мутации — во временных копиях os.tmpdir с откатом (rmSync, try/finally),
// конвенция record/lock/burn_tick; все проверки детерминированы (сиды,
// без Math.random/таймеров/DOM).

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
/** Лечение Проклятого дома фикстуры (Feature run: 10% maxHp — здесь контрактом). */
const HEAL = 10;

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
  location: LocationId,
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

/** Конструктор конца хода: бой/локацию/партию/кофе задаёт вызывающий. */
function endState(
  battleState: BattleState | null,
  party: readonly CharacterState[],
  overrides: Partial<RunState> = {},
  seed = 42,
): RunState {
  return {
    ...makeState('choice', seed),
    active: 'char-a',
    initiative: party.map((c) => c.id),
    party,
    battle: battleState,
    floor: 1,
    table: [die('d0', 1), die('d1', 3), die('d2', 4), die('d3', 6), die('d4', 6)],
    ...overrides,
  };
}

const TWO_ALIVE = [character('char-a'), character('char-b')];

// ─── Оракулы/хелперы журнала ───

function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (const seg of j.segments) out.push(...seg);
  out.push(...j.tail);
  return out;
}

function typeIndexes(j: Journal, types: readonly string[]): number[] {
  const events = journalEvents(j);
  return types.map((t) => events.findIndex((e) => e.type === t));
}

function countOfType(j: Journal, type: string): number {
  return journalEvents(j).filter((e) => e.type === type).length;
}

/** Оракул auto-атаки: ровно n граней д6 из МИРОВОГО потока + конечный поток. */
function oracleAttack(stream: RngState, n: number): { sum: number; stream: RngState } {
  let s = stream;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const draw = nextInt(s, D6_BOUND);
    s = draw.stream;
    sum += draw.value + D6_BASE;
  }
  return { sum, stream: s };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

const EMPTY_OPTS: EndTurnChainOptions = {};

// ─── Мутационная загрузка reducer с endTurnChain (конвенция record.test) ───

interface ChainModule {
  endTurnChain: (state: RunState, options?: EndTurnChainOptions) => {
    state: RunState;
    attacked: boolean;
    battleEnded: boolean;
    lost: boolean;
    extraTurn: boolean;
  };
}

async function loadChainMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ChainModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-chain-mutant-'));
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
    const incomingFile = join(dir, 'apply-incoming-damage.mjs');
    writeFileSync(
      incomingFile,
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
        .replaceAll("from '../core/policy'", "from './policy.mjs'")
        .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(depFile, depSrc, 'utf8');
    }
    const file = join(dir, 'chain-reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор мутанта выбирается в runtime (os.tmpdir) — статический
    // импорт невозможен; намеренная загрузка модуля-мутанта (конвенция story-003).
    const mod = (await import(pathToFileURL(file).href)) as ChainModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: семь шагов атомарно, без перестановки, без второго тика ───

describe('story-009 AC-1: цепочка §3.7 — фиксированный порядок в одном reduce', () => {
  test('полный порядок различим: атака → Шипы → самоурон E5 → лечение дома → инициатива', () => {
    // Проклятый дом, Драугр (нежить) жив, у char-a Крестик; Шипы и лечение —
    // контракт-параметры Feature run. Порядок событий журнала — точная трасса
    // шагов 2→3→3(E5)→4→7; проверка смерти НЕ после каждого события (5/6 не
    // срабатывают: партия жива, враг после самоурона жив).
    const st = endState(battle('cursed_house', 'draugr'), [character('char-a', ['cross']), character('char-b')]);
    const oracle = oracleAttack(st.rng.world, 2);
    const res = endTurnChain(st, { thornsRaw: THORNS, locationHeal: HEAL });
    const idx = typeIndexes(res.state.journal, [
      'enemy-attack', 'thorns', 'undead-self-damage', 'house-heal', 'TURN_PASS',
    ]);
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect(idx[0]!).toBeLessThan(idx[1]!);
    expect(idx[1]!).toBeLessThan(idx[2]!);
    expect(idx[2]!).toBeLessThan(idx[3]!);
    expect(idx[3]!).toBeLessThan(idx[4]!);
    // Единица порядка не потеряна: между атакой и TURN_PASS нет RUN_LOST/reward.
    expect(countOfType(res.state.journal, 'RUN_LOST')).toBe(0);
    expect(countOfType(res.state.journal, 'battle-reward')).toBe(0);
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(0);
    // Величины: E5 = dealt атаки (raw без модификаторов персонажа — draugr не
    // получает повторных множителей), лечение при HP>0, ход — char-b (§3.8).
    const battleState = res.state.battle!;
    expect(battleState.enemy.hp).toBe(HP * 3 - oracle.sum + HEAL);
    expect(res.state.party[0]!.hp).toBe(HP - oracle.sum - THORNS);
    expect(res.state.active).toBe('char-b');
    expect(res.state.phase).toBe('roll');
    expect(res.attacked).toBe(true);
    expect(res.battleEnded).toBe(false);
    expect(res.lost).toBe(false);
  });

  test('цепочка атомарна в хвосте RECORD: один reduce, все шаги наблюдаемы в одном состоянии', () => {
    // QA AC-1: конец хода не переставляется и не раскладывается на переходы.
    const table = [die('h1', 1), die('h2', 1), die('h3', 1), die('h4', 2), die('h5', 3)];
    const st = endState(battle('glade'), TWO_ALIVE, {
      table,
      bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] },
    });
    const t: Transition = reduce(st, { type: 'RECORD' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('roll');
    const idx = typeIndexes(t.state.journal, ['RECORD', 'enemy-attack', 'TURN_PASS']);
    expect(idx[0]).toBeGreaterThanOrEqual(0);
    expect(idx[1]!).toBeGreaterThan(idx[0]!); // шаг 2 после записи — в том же reduce
    expect(idx[2]!).toBeGreaterThan(idx[1]!); // шаг 7 в конце
    expect(t.state.active).toBe('char-b');
    expect(t.state.bank).toEqual({ current: 0, locked: 0, lockedBreakdown: null, breakdown: [] });
  });

  test('шаг 1 не тикает: горющая кость на столе не наносит врагу второго урона (R8)', () => {
    const burning = die('h3', 4, { enchant: 'burning', enchantOwner: 'char-a' });
    const st = endState(battle('glade'), TWO_ALIVE, {
      table: [die('h1', 1), die('h2', 1), burning, die('h4', 2), die('h5', 3)],
    });
    const res = endTurnChain(st);
    expect(res.state.battle!.enemy.hp).toBe(HP * 3); // ни банки, ни тика: враг цел
    expect(countOfType(res.state.journal, 'damage-burn')).toBe(0);
  });

  test('детерминизм и чистота: одинаковый вход → идентичный выход/хеш; вход заморожен', () => {
    const st = deepFreeze(endState(battle('cursed_house', 'draugr'), [character('char-a', ['cross']), character('char-b')]));
    const snapshot = JSON.stringify(st);
    const a = endTurnChain(st, EMPTY_OPTS);
    const b = endTurnChain(st, EMPTY_OPTS);
    expect(JSON.stringify(a.state)).toBe(JSON.stringify(b.state));
    expect(a.state.journal.hash).toBe(b.state.journal.hash);
    expect(JSON.stringify(st)).toBe(snapshot);
    // Разные сиды → разные мировой-RNG-исходы атаки (сид — часть сценария).
    const other = endState(battle('cursed_house', 'draugr'), [character('char-a', ['cross']), character('char-b')], {}, 7);
    const c = endTurnChain(other, EMPTY_OPTS);
    expect(a.state.party[0]!.hp).not.toBe(c.state.party[0]!.hp);
  });

  test('auto-атака потребляет РОВНО diceCount извлечений мирового потока; playerRolls — та же ссылка', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3, 3), TWO_ALIVE);
    const oracle = oracleAttack(st.rng.world, 3);
    const res = endTurnChain(st);
    expect(res.state.rng.world).toEqual(oracle.stream);
    expect(res.state.rng.playerRolls).toBe(st.rng.playerRolls);
    expect(res.state.party[0]!.hp).toBe(HP - oracle.sum);
    expect(res.state.battle!.enemy.hp).toBe(HP * 3); // гоблин не нежить: E5 нет
  });

  test('ручной канал attackFaces (контракт story-010): грани суммируются с модификаторами, RNG не тронут', () => {
    const st = endState(battle('glade'), TWO_ALIVE);
    const faces: Readonly<Record<EnemyDieId, Face>> = { 'e-1': 2, 'e-2': 5, 'e-3': 3 };
    const res = endTurnChain(st, { attackFaces: faces, attackModifiers: 1 });
    expect(res.state.rng.world).toBe(st.rng.world); // auto-rolls off — извлечений нет
    expect(res.state.rng.playerRolls).toBe(st.rng.playerRolls);
    expect(res.state.party[0]!.hp).toBe(HP - (2 + 5 + 3 + 1));
  });
});

// ─── AC-2: мёртвый враг (R6): атака пропущена, Шипы есть, лечения нет, конец боя ───

describe('story-009 AC-2: HP врага ≤ 0 — пропуск шага 2 не отменяет/не сдвигает шаги', () => {
  test('нет атаки, Шипы нанесены, лечение пропущено, награда однократно, стол очищен (E2)', () => {
    const stone = die('k-stone', 3, { type: 'stone', enchant: 'burning' });
    const st = endState(battle('cursed_house', 'draugr', null, -5), [character('char-a', ['cross']), character('char-b')], {
      table: [die('h1', 1), stone],
    });
    const res = endTurnChain(st, { thornsRaw: THORNS, locationHeal: HEAL });
    expect(countOfType(st.journal, 'enemy-attack')).toBe(0);
    expect(res.state.journal.length - st.journal.length).toBeGreaterThan(0);
    expect(typeIndexes(res.state.journal, ['enemy-attack'])[0]).toBe(-1);
    expect(countOfType(res.state.journal, 'thorns')).toBe(1);
    expect(countOfType(res.state.journal, 'undead-self-damage')).toBe(0); // dealt нет
    expect(countOfType(res.state.journal, 'house-heal')).toBe(0); // HP≤0 — шаг 4 пропущен
    expect(countOfType(res.state.journal, 'battle-reward')).toBe(1); // однократно
    expect(res.state.battle).toBeNull();
    expect(res.state.table).toEqual([]); // Каменный снят: конец боя очищает ПОЛНОСТЬЮ
    expect(res.state.party[0]!.hp).toBe(HP - THORNS); // Шипы по живому телу правила не ждут
    expect(res.state.phase).toBe('roll');
    expect(res.attacked).toBe(false);
    expect(res.battleEnded).toBe(true);
    // Повторный вход после завершения боя: второй награды/событий конца хода нет.
    const again = endTurnChain(res.state, { thornsRaw: THORNS, locationHeal: HEAL });
    expect(countOfType(again.state.journal, 'battle-reward')).toBe(1);
    expect(countOfType(again.state.journal, 'thorns')).toBe(1);
    expect(again.state.party[0]!.hp).toBe(HP - THORNS);
    expect(again.state.table).toBe(res.state.table);
  });

  test('шаг 4 различим: живой враг-нежить в доме лечится; вне дома — нет', () => {
    // Партия без Крестика: E5 нет — дельта HP врага = +лечение (дом) / 0 (полянка).
    const house = endState(battle('cursed_house', 'draugr'), TWO_ALIVE);
    const healed = endTurnChain(house, { locationHeal: HEAL });
    const oracle = oracleAttack(house.rng.world, 2);
    expect(countOfType(healed.state.journal, 'house-heal')).toBe(1);
    expect(healed.state.battle!.enemy.hp).toBe(HP * 3 + HEAL);
    expect(healed.state.party[0]!.hp).toBe(HP - oracle.sum); // атака живого врага — шаг 2
    const glade = endState(battle('glade', 'draugr'), TWO_ALIVE);
    const plain = endTurnChain(glade, { locationHeal: HEAL });
    expect(countOfType(plain.state.journal, 'house-heal')).toBe(0); // локация не дом
    expect(plain.state.battle!.enemy.hp).toBe(HP * 3);
  });

  test('нежить в доме, но неживой персонаж-цель не важна: лечение только по HP врага > 0', () => {
    // Враг выживает после атаки/E5 (hp 100 > 0), лечение применяется ровно один раз.
    const st = endState(battle('cursed_house', 'draugr', null, HP), [character('char-a', ['cross'])]);
    const res = endTurnChain(st, { locationHeal: HEAL });
    expect(countOfType(res.state.journal, 'house-heal')).toBe(1);
    expect(countOfType(res.state.journal, 'battle-reward')).toBe(0);
    expect(res.state.battle).not.toBeNull();
  });
});

// ─── AC-3: самоурон нежити E5 (dealt, физический, стакается с Шипами) ───

describe('story-009 AC-3: E5 — нежить получает ровно dealt атаки', () => {
  test('Крестик + Драугр: враг теряет ровно dealt; персонаж теряет dealt+Шипы (стака, оба события)', () => {
    const st = endState(battle('glade', 'draugr'), [character('char-a', ['cross']), character('char-b')]);
    const oracle = oracleAttack(st.rng.world, 2);
    const res = endTurnChain(st, { thornsRaw: THORNS });
    expect(countOfType(res.state.journal, 'undead-self-damage')).toBe(1);
    expect(countOfType(res.state.journal, 'thorns')).toBe(1);
    const selfEvent = journalEvents(res.state.journal).find((e) => e.type === 'undead-self-damage');
    expect(selfEvent?.params?.amount).toBe(oracle.sum); // величина = dealt атаки
    expect(res.state.battle!.enemy.hp).toBe(HP * 3 - oracle.sum);
    expect(res.state.party[0]!.hp).toBe(HP - oracle.sum - THORNS); // Шипы отдельно
  });

  test('Кетамин: E5 = dealt ПОСЛЕ Кетамина (модификатор персонажа не удваивается врагу)', () => {
    const st = endState(battle('glade', 'draugr'), [character('char-a', ['cross', 'ketamine']), character('char-b')]);
    const oracle = oracleAttack(st.rng.world, 2);
    const KETAMINE_DIVISOR = registry.tables.damage_multipliers.ketamine_divisor;
    const res = endTurnChain(st, EMPTY_OPTS);
    expect(res.state.party[0]!.hp).toBe(HP - oracle.sum / KETAMINE_DIVISOR); // персонажу raw÷2
    expect(res.state.battle!.enemy.hp).toBe(HP * 3 - oracle.sum / KETAMINE_DIVISOR); // себе — тот же dealt
  });

  test('не-нежить: самоурона нет даже с Крестиком; нежить без Крестика: тоже нет', () => {
    const goblin = endTurnChain(
      endState(battle('glade', 'goblin'), [character('char-a', ['cross']), character('char-b')]),
      EMPTY_OPTS,
    );
    expect(countOfType(goblin.state.journal, 'undead-self-damage')).toBe(0);
    expect(goblin.state.battle!.enemy.hp).toBe(HP * 3);
    const noCross = endTurnChain(
      endState(battle('glade', 'draugr'), TWO_ALIVE),
      EMPTY_OPTS,
    );
    expect(countOfType(noCross.state.journal, 'undead-self-damage')).toBe(0);
    expect(noCross.state.battle!.enemy.hp).toBe(HP * 3);
  });

  test('самоурон не делает атаки святой и не повторяет конвейер computeDamage (ADR-0007)', () => {
    // Фикстура: Крестик-персонаж получает обычную не-святую атаку (dealt=raw);
    // HP-дельта врага — РОВНО dealt (никаких ×2/уязвимостей из §4 к самоурону).
    const st = endState(battle('glade', 'draugr', 'vulnerable_physical', HP * 3), [character('char-a', ['cross'])]);
    const oracle = oracleAttack(st.rng.world, 2);
    const res = endTurnChain(st, EMPTY_OPTS);
    expect(oracle.sum).toBeGreaterThanOrEqual(2);
    expect(st.battle!.enemy.hp - res.state.battle!.enemy.hp).toBe(oracle.sum);
    // Источник величин — dealt из applyIncomingDamage, не второй расчёт:
    expect(journalEvents(res.state.journal).filter((e) => e.type === 'damage-record')).toHaveLength(0);
  });

  test('шаг 3 при мёртвом враге: самоурона нет (dealt атаки не было), Шипы есть — AC-2 трасса', () => {
    const st = endState(battle('glade', 'draugr', null, 0), [character('char-a', ['cross'])]);
    const res = endTurnChain(st, { thornsRaw: THORNS });
    expect(countOfType(res.state.journal, 'undead-self-damage')).toBe(0);
    expect(countOfType(res.state.journal, 'thorns')).toBe(1);
  });
});

// ─── AC-4: смерть партии (шаг 5) и смерть врага (шаг 6) ───

describe('story-009 AC-4: проверки смерти только на шагах 5/6', () => {
  test('все мертвы → фаза lost, шагов 6/7 нет (награда не выдаётся), NEW_RUN легален', () => {
    // char-a жив (hp 1) и умирает от Шипов; char-b уже мёртв на входе.
    const st = endState(battle('glade', 'draugr', null, HP * 3), [
      character('char-a', ['cross'], 1),
      character('char-b', [], -3),
    ]);
    const res = endTurnChain(st, { thornsRaw: THORNS });
    expect(res.lost).toBe(true);
    expect(res.state.phase).toBe('lost');
    expect(countOfType(res.state.journal, 'RUN_LOST')).toBe(1);
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(1); // только новый труп (char-a)
    expect(countOfType(res.state.journal, 'battle-reward')).toBe(0); // шаг 5 завершает цепочку
    expect(countOfType(res.state.journal, 'TURN_PASS')).toBe(0);
    expect(res.state.battle).not.toBeNull(); // гибель партии не «завершает бой» нагрядо-каналом
    expect(res.state.initiative).toEqual([]);
    const next = reduce(res.state, { type: 'NEW_RUN' });
    expect(next.rejected).toBeNull(); // забег обнуляется только NEW_RUN (§5.4)
    expect(next.state.phase).toBe('setup');
  });

  test('смерть одного выбивает из инициативы (R7), забег продолжается', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3), [
      character('char-a', [], 1),
      character('char-b'),
      character('char-c'),
    ]);
    // Атака goblin 2д6 ≥ 2 > hp 1 — char-a гарантированно умирает.
    const res = endTurnChain(st, EMPTY_OPTS);
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(1);
    expect(journalEvents(res.state.journal).find((e) => e.type === 'CHARACTER_DEATH')?.params?.character).toBe('char-a');
    expect(res.state.initiative).toEqual(['char-b', 'char-c']); // мёртвый выбывал
    expect(res.state.active).toBe('char-b');
    expect(res.state.phase).toBe('roll');
    expect(countOfType(res.state.journal, 'RUN_LOST')).toBe(0);
  });

  test('раунд пропускает уже мёртвых (R7): не-активный труп вне инициативы, ход через него', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3), [
      character('char-a'),
      character('char-b', [], -1), // мёртв ДО цепочки (свежий труп не журналируется)
      character('char-c'),
    ], { initiative: ['char-a', 'char-b', 'char-c'] });
    const res = endTurnChain(st, EMPTY_OPTS);
    expect(res.state.active).toBe('char-c'); // char-b пропущен
    expect(res.state.initiative).toEqual(['char-a', 'char-c']);
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(0); // событие — только новым смертям
    expect(countOfType(res.state.journal, 'TURN_PASS')).toBe(1);
  });

  test('враг умирает от самоурона E5: лечение шага 4 пропущено (hp≤0), конец боя на шаге 6 однократно', () => {
    const st = endState(battle('cursed_house', 'draugr', null, 2), [character('char-a', ['cross']), character('char-b')]);
    const res = endTurnChain(st, { locationHeal: HEAL });
    expect(res.battleEnded).toBe(true);
    expect(res.state.battle).toBeNull();
    expect(res.state.table).toEqual([]);
    expect(countOfType(res.state.journal, 'house-heal')).toBe(0); // проверка не раньше шага 4
    expect(countOfType(res.state.journal, 'battle-reward')).toBe(1);
    expect(res.state.phase).toBe('roll');
    expect(res.state.active).toBe('char-b'); // шаг 7 всё равно выполнен после шага 6
  });

  test('есть живой персонаж — партия не погибла; нулевой dealt при нулевой атаке не рушит трассу', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3, 1), [character('char-a')]);
    const res = endTurnChain(st, { attackFaces: { 'e-1': 1 } }); // dealt=1, hp 100 жив
    expect(res.state.phase).toBe('roll');
    expect(countOfType(res.state.journal, 'CHARACTER_DEATH')).toBe(0);
    expect(res.state.party[0]!.hp).toBe(HP - 1);
  });
});

// ─── AC-5: инициатива (E17 Кофе), Болото после шага 7, каналы граней ───

describe('story-009 AC-5: Кофе E17 — доп. ход сразу, враг между ходами не ходит, стакается', () => {
  test('два Кофе подряд: цепочка не продвигает инициативу, ровно одна атака врага на цепочку', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3), TWO_ALIVE, {
      coffeeQueue: ['char-a', 'char-a'],
    });
    const c1 = endTurnChain(st, EMPTY_OPTS);
    expect(c1.extraTurn).toBe(true);
    expect(c1.state.active).toBe('char-a'); // доп. ход того же персонажа
    expect(c1.state.coffeeQueue).toEqual(['char-a']);
    expect(countOfType(c1.state.journal, 'COFFEE_TURN')).toBe(1);
    expect(countOfType(c1.state.journal, 'enemy-attack')).toBe(1); // враг НЕ ходил дважды
    expect(countOfType(c1.state.journal, 'TURN_PASS')).toBe(0); // инициатива не сдвинута
    const c2 = endTurnChain(c1.state, EMPTY_OPTS);
    expect(c2.state.active).toBe('char-a'); // второй доп. ход (стака)
    expect(c2.state.coffeeQueue).toEqual([]);
    expect(countOfType(c2.state.journal, 'enemy-attack')).toBe(2); // по одной атаки на ход
    expect(countOfType(c2.state.journal, 'TURN_PASS')).toBe(0);
    const c3 = endTurnChain(c2.state, EMPTY_OPTS); // обычный конец 3-го хода
    expect(c3.state.active).toBe('char-b'); // очередь пуста — продвижение §3.8
    expect(countOfType(c3.state.journal, 'TURN_PASS')).toBe(1);
    expect(countOfType(c3.state.journal, 'enemy-attack')).toBe(3);
  });

  test('мёртвый в очереди Кофе пропускается (R7), следующий живой из очереди получает ход', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3), [character('char-a'), character('char-b', [], -1)], {
      coffeeQueue: ['char-b', 'char-a'],
      initiative: ['char-a', 'char-b'],
    });
    const res = endTurnChain(st, EMPTY_OPTS);
    expect(res.state.active).toBe('char-a'); // char-b мёртв — выброшен, дальше по очереди char-a
    expect(res.state.coffeeQueue).toEqual([]);
    expect(countOfType(res.state.journal, 'COFFEE_TURN')).toBe(1);
    expect(res.state.initiative).toEqual(['char-a']);
  });

  test('Болото: затопление первого нестандартного — СТРОГО после шага 7 (цепочка не завершена на 7)', () => {
    const custom = die('h2', 5, { type: 'glass' });
    const st = endState(battle('swamp', 'goblin', null, HP * 3), TWO_ALIVE, {
      table: [die('h1', 1), custom, die('h3', 2), die('h4', 3), die('h5', 4)],
    });
    const res = endTurnChain(st, { swampFloodDie: 'h2' });
    const floodIdx = typeIndexes(res.state.journal, ['swamp-flood'])[0];
    const passIdx = typeIndexes(res.state.journal, ['TURN_PASS'])[0];
    expect(floodIdx).toBeGreaterThanOrEqual(0);
    expect(passIdx).toBeGreaterThanOrEqual(0);
    expect(floodIdx).toBeGreaterThan(passIdx); // Q8: после шага 7
    expect(res.state.table.find((d) => d.id === 'h2')?.flooded).toBe(true);
    expect(res.state.table.find((d) => d.id === 'h1')?.flooded).toBe(false); // ровно один
    expect(res.state.phase).toBe('roll');
  });

  test('затопление уже залитого кубика — no-op без второго события (≤1 за бой — Feature-граница)', () => {
    const st = endState(battle('swamp', 'goblin', null, HP * 3), TWO_ALIVE, {
      table: [die('h2', 5, { type: 'glass', flooded: true })],
    });
    const res = endTurnChain(st, { swampFloodDie: 'h2' });
    expect(countOfType(res.state.journal, 'swamp-flood')).toBe(0);
    expect(res.state.table).toBe(st.table);
  });

  test('хвост RECORD замкнут цепочкой: сгорание (§3.5) тоже исполняет конец хода §3.7 в одном reduce', () => {
    // Стол без единой зачётной грани → предшественник; повторный EVALUATE_ROLL
    // исполняет §3.5 и хвост: атака живого врага + переход хода (008 → 009).
    const st = endState(battle('glade', 'goblin', null, HP * 3), TWO_ALIVE, {
      phase: 'accepted',
      table: [die('d0', 2), die('d1', 3), die('d2', 4), die('d3', 6), die('d4', 6)],
      bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] },
    });
    const pre = reduce(st, { type: 'EVALUATE_ROLL' });
    expect(pre.state.phase).toBe('accepted'); // предшественник — цепочки НЕТ
    expect(countOfType(pre.state.journal, 'enemy-attack')).toBe(0);
    const burn = reduce(pre.state, { type: 'EVALUATE_ROLL' });
    expect(burn.rejected).toBeNull();
    expect(burn.state.phase).toBe('roll');
    expect(burn.state.active).toBe('char-b'); // шаг 7 цепочки
    expect(countOfType(burn.state.journal, 'enemy-attack')).toBe(1); // шаг 2 цепочки
    // Стол сгорание не сбрасывает (R2) — цепочка Болото не трогала без параметра.
    expect(burn.state.table).toBe(pre.state.table);
  });

  test('REROLL в предшественник/точку выбора цепочку НЕ запускает (конец хода только по завершении)', () => {
    const st = endState(battle('glade', 'goblin', null, HP * 3), TWO_ALIVE, {
      table: [die('c1', 1), die('c2', 5), die('c3', 2), die('c4', 3), die('c5', 4)],
    });
    const reroll = reduce(st, { type: 'REROLL' });
    expect(reroll.rejected).toBeNull(); // перебор незачётных — ход НЕ завершён
    expect(countOfType(reroll.state.journal, 'enemy-attack')).toBe(0);
    expect(reroll.state.active).toBe('char-a');
  });
});

// ─── Мутационная чувствительность (QA edge cases AC-1/2/3/4/5) ───

describe('story-009: мутации обязаны делать соответствующие проверки красными (откат чист)', () => {
  test('мутация «перестановка шагов 3 (Шипы↔E5)» → порядок AC-1 падает; откат чист', async () => {
    const THORNS_BLOCK = `  if (current.battle !== null && inParty && options.thornsRaw !== undefined) {
    const thorned = applyIncomingDamage(current, ended, options.thornsRaw);
    current = thorned.state;
    event(thornsEvent(ended, thorned.dealt));
  }`;
    const SELF_BLOCK = `  if (attacked) {
    const self = undeadSelfDamage(current, ended, attackDealt);
    const battle = current.battle;
    if (self !== null && battle !== null) {
      current = {
        ...current,
        battle: { ...battle, enemy: { ...battle.enemy, hp: battle.enemy.hp - self.amount } },
      };
      event(undeadSelfDamageEvent(self.amount));
    }
  }`;
    const { mod, cleanup } = await loadChainMutant([
      { from: `${THORNS_BLOCK}\n${SELF_BLOCK}`, to: `${SELF_BLOCK}\n${THORNS_BLOCK}` },
    ]);
    try {
      const st = endState(battle('glade', 'draugr'), [character('char-a', ['cross']), character('char-b')]);
      const res = mod.endTurnChain(st, { thornsRaw: THORNS });
      const idx = typeIndexes(res.state.journal, ['enemy-attack', 'thorns', 'undead-self-damage', 'TURN_PASS']);
      expect(idx.every((i) => i >= 0)).toBe(true);
      expect(idx[1]!).toBeGreaterThan(idx[2]!); // мутант: E5 раньше Шипов — порядок сломан
    } finally {
      cleanup();
    }
    const st = endState(battle('glade', 'draugr'), [character('char-a', ['cross']), character('char-b')]);
    const clean = endTurnChain(st, { thornsRaw: THORNS });
    const idx = typeIndexes(clean.state.journal, ['thorns', 'undead-self-damage']);
    expect(idx[0]!).toBeLessThan(idx[1]!); // канон: Шипы → E5
  });

  test('мутация «второй тик Поджигания в цепочке» → AC-1 (R8) падает; откат чист', async () => {
    const { mod, cleanup } = await loadChainMutant([
      {
        from: '  let attacked = false;',
        to: `  // МУТАНТ: устаревший §3.7 шаг 1 — тик Поджигания в конце хода (запрещён R8).
  {
    const b0 = current.battle;
    const burnTotal = current.table.reduce((s, d) => (d.enchant === 'burning' ? s + d.face : s), 0);
    if (b0 !== null && burnTotal > 0) {
      current = { ...current, battle: { ...b0, enemy: { ...b0.enemy, hp: b0.enemy.hp - burnTotal } } };
    }
  }
  let attacked = false;`,
      },
    ]);
    try {
      const burning = die('h3', 4, { enchant: 'burning', enchantOwner: 'char-a' });
      const st = endState(battle('glade'), TWO_ALIVE, {
        table: [die('h1', 1), die('h2', 1), burning, die('h4', 2), die('h5', 3)],
      });
      const res = mod.endTurnChain(st, EMPTY_OPTS);
      expect(res.state.battle!.enemy.hp).toBe(HP * 3 - 4); // мутант тикает горюшей гранью
    } finally {
      cleanup();
    }
    const burning = die('h3', 4, { enchant: 'burning', enchantOwner: 'char-a' });
    const st = endState(battle('glade'), TWO_ALIVE, {
      table: [die('h1', 1), die('h2', 1), burning, die('h4', 2), die('h5', 3)],
    });
    expect(endTurnChain(st, EMPTY_OPTS).state.battle!.enemy.hp).toBe(HP * 3);
  });

  test('мутация «награда дважды (бой не завершён)» → AC-2/AC-4 однократность падает; откат чист', async () => {
    const { mod, cleanup } = await loadChainMutant([
      {
        from: '      current = applyBattleEnd(current);',
        to: '      current = { ...current }; // МУТАНТ: бой не завершён — следующий вход повторит награду',
      },
    ]);
    try {
      const st = endState(battle('glade', 'goblin', null, -1), TWO_ALIVE);
      const first = mod.endTurnChain(st, EMPTY_OPTS);
      expect(countOfType(first.state.journal, 'battle-reward')).toBe(1);
      const second = mod.endTurnChain(first.state, EMPTY_OPTS);
      expect(countOfType(second.state.journal, 'battle-reward')).toBe(2); // мутант уязвим
    } finally {
      cleanup();
    }
    const st = endState(battle('glade', 'goblin', null, -1), TWO_ALIVE);
    const first = endTurnChain(st, EMPTY_OPTS);
    const second = endTurnChain(first.state, EMPTY_OPTS);
    expect(countOfType(second.state.journal, 'battle-reward')).toBe(1); // канон: однократно
  });

  test('мутация «Кофе: враг ходит между ходами» → AC-5 падает; откат чист', async () => {
    const { mod, cleanup } = await loadChainMutant([
      {
        from: '      extraTurn = true;',
        to: `      event(enemyAttackEvent(ended, attackDealt)); // МУТАНТ: лишний ход врага перед доп. ходом
      extraTurn = true;`,
      },
    ]);
    try {
      const st = endState(battle('glade', 'goblin', null, HP * 3), TWO_ALIVE, {
        coffeeQueue: ['char-a'],
      });
      const res = mod.endTurnChain(st, EMPTY_OPTS);
      expect(countOfType(res.state.journal, 'enemy-attack')).toBe(2); // мутант нарушает E17
    } finally {
      cleanup();
    }
    const st = endState(battle('glade', 'goblin', null, HP * 3), TWO_ALIVE, {
      coffeeQueue: ['char-a'],
    });
    expect(countOfType(endTurnChain(st, EMPTY_OPTS).state.journal, 'enemy-attack')).toBe(1);
  });

  test('мутация «проверка смерти после каждого события» → AC-4/AC-3 трасса падает; откат чист', async () => {
    const { mod, cleanup } = await loadChainMutant([
      {
        from: '  // Шаг 4: Проклятый старый дом — лечение нежити только при HP > 0.',
        to: `  // МУТАНТ: конец боя раньше шага 6 (проверка смерти после шага 3).
  if (current.battle !== null && current.battle.enemy.hp <= 0) {
    current = applyBattleEnd(current);
  }
  // Шаг 4: Проклятый старый дом — лечение нежити только при HP > 0.`,
      },
    ]);
    try {
      const st = endState(battle('cursed_house', 'draugr', null, 2), [character('char-a', ['cross']), character('char-b')]);
      const res = mod.endTurnChain(st, { locationHeal: HEAL });
      expect(countOfType(res.state.journal, 'battle-reward')).toBe(0); // мутант потерял шаг 6
    } finally {
      cleanup();
    }
    const st = endState(battle('cursed_house', 'draugr', null, 2), [character('char-a', ['cross']), character('char-b')]);
    expect(countOfType(endTurnChain(st, { locationHeal: HEAL }).state.journal, 'battle-reward')).toBe(1);
  });

  test('мутация «Болото до шага 7» → AC-5 порядок падает; откат чист', async () => {
    const { mod, cleanup } = await loadChainMutant([
      {
        from: '  let extraTurn = false;',
        to: `  // МУТАНТ: затопление ДО инициативы (Q8 требует после шага 7).
  if (options.swampFloodDie !== undefined) {
    const early = current.table.find((d) => d.id === options.swampFloodDie && !d.flooded);
    if (early !== undefined) {
      event({ type: 'swamp-flood', text: 'Болото: первый нестандартный кубик затапливается до шага 7 (мутант)', params: { die: early.id } });
    }
  }
  let extraTurn = false;`,
      },
    ]);
    try {
      const custom = die('h2', 5, { type: 'glass' });
      const st = endState(battle('swamp', 'goblin', null, HP * 3), TWO_ALIVE, {
        table: [die('h1', 1), custom, die('h3', 2), die('h4', 3), die('h5', 4)],
      });
      const res = mod.endTurnChain(st, { swampFloodDie: 'h2' });
      const floodIdx = typeIndexes(res.state.journal, ['swamp-flood'])[0];
      const passIdx = typeIndexes(res.state.journal, ['TURN_PASS'])[0];
      expect(floodIdx).toBeLessThan(passIdx); // мутант: до шага 7
    } finally {
      cleanup();
    }
    const custom = die('h2', 5, { type: 'glass' });
    const st = endState(battle('swamp', 'goblin', null, HP * 3), TWO_ALIVE, {
      table: [die('h1', 1), custom, die('h3', 2), die('h4', 3), die('h5', 4)],
    });
    const clean = endTurnChain(st, { swampFloodDie: 'h2' });
    expect(typeIndexes(clean.state.journal, ['swamp-flood'])[0]).toBeGreaterThan(
      typeIndexes(clean.state.journal, ['TURN_PASS'])[0],
    );
  });
});

// ─── Изоляция модуля цепочки (ADR-0001/0008, границы импорта) ───

describe('story-009: изоляция и границы endTurnChain', () => {
  const chainSource = () => {
    const src = readFileSync(reducerPath, 'utf8');
    const start = src.indexOf('export function endTurnChain(');
    const end = src.indexOf('/**\n * Обработчик CLOCK_REROLL');
    if (start < 0 || end < 0) throw new Error('endTurnChain не найден в reducer.ts');
    return src.slice(start, end);
  };

  test('цепочка не читает время/глобальный RNG/сети; playerRolls не двигается', () => {
    const body = chainSource();
    expect(body).not.toMatch(/Math\.random|Date\.now|performance\.now|new Date/);
    // Единственная точка извлечения случайности — мировой поток шага 2;
    // playerRolls в rng-ветке передаётся ТОЛЬКО по ссылке (ADR-0006).
    expect(body.split('nextInt(').length - 1).toBe(1);
    expect(body).toContain('playerRolls: applied.state.rng.playerRolls');
    expect(body).not.toMatch(/playerRolls: (?!applied\.state\.rng\.playerRolls)[A-Za-z_]+/);
  });

  test('шаги 5/6 — единственные проверки смерти; боевые события шагов 2–4 их не дублируют', () => {
    const body = chainSource();
    const lostChecks = (body.match(/phase: 'lost'/g) ?? []).length;
    expect(lostChecks).toBe(1);
    const rewardChecks = (body.match(/type: 'battle-reward'/g) ?? []).length;
    expect(rewardChecks).toBe(1);
  });
});
