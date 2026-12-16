import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { legalActions, rollPolicy } from '../../../src/engine/src/core/policy';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, CharacterState, DieInstance, LocationId, Phase, RunState } from '../../../src/engine/src/core/state';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-004 (turn-machine): EVALUATE_ROLL — суб-порядок §3.2 и начисление банка.
// Канон design/RULES.md §3.2 (окно Мага → оценка/банк → Рыцарь → сгорание →
// обязательство), §3.3 (обязательства, цикл R3), §3.5 (сгорание — здесь только
// предшественник, обработчик turn-machine-008), §4 E4 (Стеклянный/Обсидиановый:
// урон → банк → разрушение; пример `1,1,1,5,2` один Стеклянный → мгновенно 200,
// банк 205; две 1 — Стеклянные → мгновенно 400 (100×2×2), банк 405), §4/§6.1 E6
// (Рыцарь: полная сумма разбивки × множители, очки остаются в банке), §6.3 R8
// (тик Поджигания после каждого броска), §12 (раскол 1/6 грань×6, кубик выводится;
// одиночная зачётная грань — не комбинация, не срабатывает).
// ADR-0002 (ревизия 2026-11-20: EVALUATE_ROLL закрывает окно и выполняет суб-порядок
// атомарно, TR-ux-021 — промежуточных снимков нет), ADR-0007 (суб-порядок мгновенных
// и RNG: раскол — мировой поток, world двигается только при срабатывании).
//
// Суб-порядок наблюдаем по ФИНАЛЬНОМУ состоянию и порядку записей журнала (один
// reduce — промежуточных состояний не существует). Все проверки детерминированы
// (seed-фикстуры, без Math.random/таймеров/DOM); мутации — во временных копиях в
// os.tmpdir с откатом (rmSync, try/finally), конвенция story-005.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

// Домен граней д6 — реестр (keys tables.combo_scores.set, ADR-0008): тот же
// источник, что D6_* в reducer; splitDraw = nextInt(world, bound) + base.
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];

const SET_ONES = registry.tables.combo_scores.set[1]; // 100 (Сет единиц §1)
const SET_TWOS = registry.tables.combo_scores.set[2]; // 20 (Сет двоек — очки без зачётных граней)
const ONE = registry.tables.single_face_scores[1]; // 10
const FIVE = registry.tables.single_face_scores[5]; // 5
const SITUATIONAL_DIE_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier; // каноническое ×2 (E4, §4/§12)
const SPLIT_MULT = registry.constants.obsidian_split_multiplier; // грань×6 при расколе
const ENEMY_HP = 1000; // запас HP врага-фикстуры (отрицательные HP допустимы Q12)

// ─── Детерминированные фикстуры (конвенция story-001/005) ───

/** Начальное состояние с заданным сидом и фазой. */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 активного персонажа, если не переопределён). */
function die(id: string, face: number, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id,
    face,
    type: 'normal',
    owner: 'char-a',
    enchant: null,
    enchantOwner: null,
    iceCounter: 0,
    flooded: false,
    temporary: false,
    ...overrides,
  };
}

/** Персонаж партии с заданным классом/уровнем/инвентарём. */
function character(id: string, cls: 'knight' | 'mage', level = 0, inventory: readonly ItemId[] = []): CharacterState {
  return { id, class: cls, level, hp: 100, calculatedHp: 100, debuffs: [], inventory };
}

/** Состояние боя Полянки (нейтральный враг без иммунитета/фильтра). */
function battle(location: LocationId = 'glade'): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: ENEMY_HP, maxHp: ENEMY_HP, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Фикстура окна «принят, не оценён» (§3.2): активный Маг char-a (без мгновенного
 * Рыцаря), Маг char-b — владелец зачарований; банк пуст, если не переопределён.
 */
function accepted(table: readonly DieInstance[], seed = 42, overrides: Partial<RunState> = {}): RunState {
  const base = makeState('accepted', seed);
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b'],
    party: [character('char-a', 'mage'), character('char-b', 'mage')],
    battle: battle(),
    bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] },
    table,
    ...overrides,
  };
}

/** Та же фикстура, но активный Рыцарь char-a (первый личный бросок в бою). */
function acceptedKnight(table: readonly DieInstance[], seed = 42, overrides: Partial<RunState> = {}): RunState {
  return accepted(table, seed, {
    party: [character('char-a', 'knight'), character('char-b', 'mage')],
    ...overrides,
  });
}

// ─── Оракулы ───

/** Все события журнала в порядке следования. */
function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (const seg of j.segments) out.push(...seg);
  out.push(...j.tail);
  return out;
}

/** Последнее событие журнала. */
function lastEvent(j: Journal): GameEvent {
  const events = journalEvents(j);
  const last = events[events.length - 1];
  if (last === undefined) throw new Error('Журнал пуст');
  return last;
}

/** Непустая русская причина отказа. */
function assertRussianReason(reason: string | null): string {
  expect(reason, 'причина отказа должна быть непустой строкой').not.toBeNull();
  const text = reason as string;
  expect(text.trim().length).toBeGreaterThan(0);
  expect(/[а-яё]/.test(text), `русская причина: ${text}`).toBe(true);
  return text;
}

/** Оракул раскола: splitDraw = nextInt(world, bound) + base и новый мировой поток. */
function oracleSplit(state: RunState): { splitDraw: number; world: RunState['rng']['world'] } {
  const draw = nextInt(state.rng.world, D6_BOUND);
  return { splitDraw: draw.value + D6_BASE, world: draw.stream };
}

/** Первый сид из диапазона, дающий раскол (splitDraw === минимальная грань) либо наоборот. */
function seedWithSplit(wantSplit: boolean): number {
  for (let seed = 1; seed < 200; seed += 1) {
    const probe = accepted([], seed);
    const { splitDraw } = oracleSplit(probe);
    if ((splitDraw === D6_BASE) === wantSplit) return seed;
  }
  throw new Error('Не найден детерминированный сид раскола');
}

/** Канонический стол §4: 1,1,1,5,2 — Сет единиц (d0,d1,d2) + обособленная пятёрка (d3). */
function canonTable(overrides: Readonly<Record<string, Partial<DieInstance>>> = {}): DieInstance[] {
  return [
    die('d0', 1, overrides.d0),
    die('d1', 1, overrides.d1),
    die('d2', 1, overrides.d2),
    die('d3', 5, overrides.d3),
    die('d4', 2, overrides.d4),
  ];
}

// ─── AC-1: суб-порядок §3.2 фиксирован; вне фазы 'accepted' — reject ───

describe('story-004 AC-1: EVALUATE_ROLL легален только в accepted; суб-порядок §3.2 в журнале', () => {
  test('вне фазы accepted EVALUATE_ROLL отклонён: русская причина, тот же объект state, RNG/журнал/банк не тронуты', () => {
    for (const phase of ALL_PHASES.filter((p) => p !== 'accepted')) {
      const state = accepted(canonTable(), 42, { phase });
      const t = reduce(state, { type: 'EVALUATE_ROLL' });
      assertRussianReason(t.rejected);
      expect(t.rejected as string).toContain('EVALUATE_ROLL');
      expect(t.state, phase).toBe(state);
      expect(t.state.rng).toBe(state.rng);
      expect(t.state.journal).toBe(state.journal);
      expect(t.state.bank).toBe(state.bank);
      expect(t.state.table).toBe(state.table);
      expect(t.state.battle).toBe(state.battle);
    }
  });

  test('порядок записей журнала: оценка → Стеклянный → E4 банк/разрушение → Рыцарь → тик → обязательство', () => {
    // Стеклянный в Сете + активный Рыцарь (первый бросок) + горящая кость Мага char-b.
    const table = [
      ...canonTable({ d0: { type: 'glass' } }),
      die('hot', 3, { enchant: 'burning', enchantOwner: 'char-b', owner: 'char-b' }),
    ];
    const t = reduce(acceptedKnight(table), { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    const events = journalEvents(t.state.journal);
    // Одна оценка (а), один мгновенный Стеклянный (в), одно E4-событие (в),
    // один Рыцарь (г), один тик (д), одна классификация (е) — в этом порядке.
    expect(events.map((e) => [e.type, e.params?.source ?? e.params?.outcome ?? ''])).toEqual([
      ['EVALUATE_ROLL', ''],
      ['damage-instant', 'record'], // Стеклянный (source record + situationalDie, damage-order-009)
      ['EVALUATE_ROLL', ''], // E4: банк обновлён, кубик выведен
      ['damage-instant', 'knight'],
      ['damage-instant', 'burning'],
      ['EVALUATE_ROLL', 'choice'], // 2 незачётных (2 и 3) без Дубля → точка выбора
    ]);
    // HP врага: Стеклянный 200 + Рыцарь 205 + тик 3 = 408 мгновенного урона.
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - (SET_ONES * SITUATIONAL_DIE_MULTIPLIER + (SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE) + 3));
    // Банк 205 (Сет ×2 + пятёрка): очки Рыцаря остались в банке.
    expect(t.state.bank.current).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
    expect(t.state.phase).toBe('choice');
  });

  test('окно Мага уже закрыто: отсутствие ENCHANT = пропуск, второго Оледенения при оценке нет', () => {
    const state = accepted([die('d0', 1), die('d1', 5), die('d2', 2)]);
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    // Никаких мгновенных зачарований не наложено → событий урона нет вовсе.
    expect(journalEvents(t.state.journal).filter((e) => e.type === 'damage-instant')).toEqual([]);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP);
    expect(t.state.bank.current).toBe(ONE + FIVE);
  });
});

// ─── AC-2: начисление банка по выбранной разбивке, экземпляры раздельно ───

describe('story-004 AC-2: банк начисляется по выбранной разбивке; экземпляры раздельно; пересчёта нет', () => {
  test('канон 1,1,1,5,5 авто 110: current += 110, breakdown — Сет и две пятёрки раздельно', () => {
    const table = [die('d0', 1), die('d1', 1), die('d2', 1), die('d3', 5), die('d4', 5)];
    const t = reduce(accepted(table), { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.bank.current).toBe(SET_ONES + FIVE + FIVE); // 110 (пример §1)
    // Экземпляры раздельно (TR-dice-scoring-003): Сет + 2 одиночные пятёрки, не свёртка.
    expect(t.state.bank.breakdown).toEqual([
      { kind: 'combo', combo: 'set', dice: ['d0', 'd1', 'd2'], score: SET_ONES },
      { kind: 'single', face: 5, die: 'd3', score: FIVE },
      { kind: 'single', face: 5, die: 'd4', score: FIVE },
    ]);
    expect(t.state.bank.breakdown.reduce((sum, e) => sum + e.score, 0)).toBe(t.state.bank.current);
    // Все кости зачётные → обязательный переброс всей руки (§3.3), RECORD/LOCK закрыты.
    expect(t.state.phase).toBe('choice');
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'obligation', obligation: 'reroll-all' });
  });

  test('оверрайд «все одиночные» 40 вместо авто 110: начисление по выбранной разбивке, оверрайд потреблён', () => {
    const table = [die('d0', 1), die('d1', 1), die('d2', 1), die('d3', 5), die('d4', 5)];
    const state = accepted(table);
    const override = reduce(state, {
      type: 'GM_OVERRIDE',
      breakdown: table.map((d) => ({ kind: 'single', face: d.face, die: d.id, score: d.face === 1 ? ONE : FIVE })),
    });
    expect(override.rejected).toBeNull();
    expect(override.state.bank.current).toBe(0); // до оценки банк не начислен
    const t = reduce(override.state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.bank.current).toBe(ONE * 3 + FIVE * 2); // 40, не 110 (без пересчёта задним числом)
    expect(t.state.bank.breakdown.length).toBe(5); // пять одиночных экземпляров раздельно
    expect(t.state.bank.breakdown.every((e) => e.kind === 'single')).toBe(true);
    expect(t.state.overrideBreakdown).toBeNull(); // оверрайд потреблён окном оценки
    expect(lastEvent(t.state.journal).params?.outcome).toBe('obligation');
    const evaluation = journalEvents(t.state.journal).find((e) => e.type === 'EVALUATE_ROLL');
    expect(evaluation?.params).toMatchObject({ score: ONE * 3 + FIVE * 2, override: true });
  });

  test('банк серии пополняется: прежние экземпляры не переписываются, сумма накапливается', () => {
    const table = [die('d0', 1), die('d1', 5), die('d2', 2), die('d3', 4)];
    const state = accepted(table, 42, {
      bank: {
        current: 100,
        locked: 40,
        lockedBreakdown: null,
        breakdown: [{ kind: 'single', face: 1, die: 'prev', score: 100 }],
      },
    });
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.state.bank.current).toBe(100 + ONE + FIVE);
    expect(t.state.bank.breakdown[0]).toEqual({ kind: 'single', face: 1, die: 'prev', score: 100 });
    expect(t.state.bank.breakdown.length).toBe(3); // прежний + два новых экземпляра
    expect(t.state.bank.locked).toBe(40); // закрепление оценка не создаёт и не снимает
  });

  test('оценка по фактическим граням после замены: инвалидированный оверрайд → авто новых граней', () => {
    const table = [die('d0', 1), die('d1', 1), die('d2', 1), die('d3', 5), die('d4', 5)];
    const state = accepted(table);
    const overridden = reduce(state, {
      type: 'GM_OVERRIDE',
      breakdown: table.map((d) => ({ kind: 'single', face: d.face, die: d.id, score: d.face === 1 ? ONE : FIVE })),
    }).state;
    // Замена грани пятёрки на единицу инвалидирует оверрайд (story-003): 1,1,1,5,1 → Каре единиц 200 + 5.
    const replaced = reduce(overridden, { type: 'CHEAT_FACE', die: 'd4', face: 1 }).state;
    expect(replaced.overrideBreakdown).toBeNull();
    const t = reduce(replaced, { type: 'EVALUATE_ROLL' });
    expect(t.state.table.map(({ face }) => face)).toEqual([1, 1, 1, 5, 1]);
    expect(t.state.bank.current).toBe(registry.tables.combo_scores.quad[1] + FIVE); // 205 по фактическим граням
    expect(t.state.bank.current).not.toBe(ONE * 3 + FIVE * 2); // оверрайд задним числом не применён
  });
});

// ─── AC-3: мгновенные E4 (Стеклянный/Обсидиановый/раскол), E6 (Рыцарь), R8 (тик) ───

describe('story-004 AC-3: Стеклянный/Обсидиановый — урон → банк → разрушение/раскол (E4)', () => {
  test('канон §4: 1,1,1,5,2 один Стеклянный на единице → мгновенно 200, банк 205, кость разрушена', () => {
    const state = accepted(canonTable({ d0: { type: 'glass' } }));
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    // Мгновенный урон Стеклянного 200 (100×2); урон ЗАПИСИ здесь врагу не наносится.
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - SET_ONES * SITUATIONAL_DIE_MULTIPLIER);
    // Банк 205: Сет ×2 (200) + обособленная пятёрка (5), экземпляры раздельно.
    expect(t.state.bank.current).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
    expect(t.state.bank.breakdown).toEqual([
      { kind: 'combo', combo: 'set', dice: ['d0', 'd1', 'd2'], score: SET_ONES * SITUATIONAL_DIE_MULTIPLIER },
      { kind: 'single', face: 5, die: 'd3', score: FIVE },
    ]);
    // Разрушение ПОСЛЕ урона и банка: Стеклянный выведен, остальные кости на месте.
    expect(t.state.table.map((d) => d.id)).toEqual(['d1', 'd2', 'd3', 'd4']);
    expect(t.state.table.find((d) => d.id === 'd0')).toBeUndefined();
    // world не тронут (Обсидианового нет — раскола нет), playerRolls не тронут.
    expect(t.state.rng).toBe(state.rng);
    // E4-событие фиксирует обновление банка и вывод кубика.
    const e4 = journalEvents(t.state.journal).find((e) => e.text.includes('E4'));
    expect(e4?.params).toMatchObject({ bankBonus: SET_ONES, destroyed: 1, split: 0 });
  });

  test('канон §4: две 1 — Стеклянные → два мгновенных экземпляра по 400 (100×2×2), банк 405, обе разрушены', () => {
    const t = reduce(accepted(canonTable({ d0: { type: 'glass' }, d1: { type: 'glass' } })), { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    // Стаки ×2×2 к своей комбинации: каждый кубик — отдельный экземпляр 400 (damage-order-005).
    const glass = journalEvents(t.state.journal).filter((e) => e.type === 'damage-instant');
    expect(glass.map((e) => e.params?.amount)).toEqual([SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER, SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER]);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - 2 * SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER);
    expect(t.state.bank.current).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER + FIVE); // банк 405
    expect(t.state.bank.breakdown[0]).toMatchObject({ score: SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER });
    expect(t.state.table.map((d) => d.id)).toEqual(['d2', 'd3', 'd4']);
  });

  test('Стеклянный на обособленной зачётной грани (single) → не срабатывает: урона нет, кость остаётся, банк 105', () => {
    const state = accepted(canonTable({ d3: { type: 'glass' } }));
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP); // single — не комбинация (§12/E4)
    expect(t.state.bank.current).toBe(SET_ONES + FIVE);
    expect(t.state.table.map((d) => d.id)).toEqual(['d0', 'd1', 'd2', 'd3', 'd4']);
    expect(journalEvents(t.state.journal).filter((e) => e.type === 'damage-instant')).toEqual([]);
    expect(t.state.rng).toBe(state.rng);
  });

  test('Обсидиановый без раскола: мгновенно 200, банк 205, кубик ОСТАЁТСЯ; world продвинут ровно на 1 draw', () => {
    const state = accepted(canonTable({ d0: { type: 'obsidian' } }), seedWithSplit(false));
    const { splitDraw, world } = oracleSplit(state);
    expect(splitDraw).not.toBe(D6_BASE); // предпосылка: раскола нет
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - SET_ONES * SITUATIONAL_DIE_MULTIPLIER);
    expect(t.state.bank.current).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
    // Нерасколовшийся Обсидиановый остаётся на столе (раскол — единственный вывод).
    expect(t.state.table.map((d) => d.id)).toEqual(['d0', 'd1', 'd2', 'd3', 'd4']);
    expect(t.state.table[0]).toBe(state.table[0]);
    // Ровно один draw мирового потока (детерминирован оракулом), playerRolls не тронут.
    expect(t.state.rng.world).toEqual(world);
    expect(t.state.rng.playerRolls).toBe(state.rng.playerRolls);
    expect(journalEvents(t.state.journal).filter((e) => e.params?.splitsDie === true)).toEqual([]);
  });

  test('Обсидиановый с расколом (splitDraw===1): +грань×6 отдельным экземпляром, кубик выводится, world на 1 draw', () => {
    const state = accepted(canonTable({ d0: { type: 'obsidian' } }), seedWithSplit(true));
    const { splitDraw, world } = oracleSplit(state);
    expect(splitDraw).toBe(D6_BASE); // предпосылка: раскол по сиду
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    // Комбинация 200 + раскол грань(1)×6 = 6, двумя отдельными экземплярами.
    const events = journalEvents(t.state.journal).filter((e) => e.type === 'damage-instant');
    expect(events.map((e) => [e.params?.amount, e.params?.splitsDie === true])).toEqual([
      [SET_ONES * SITUATIONAL_DIE_MULTIPLIER, false],
      [SPLIT_MULT, true],
    ]);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - (SET_ONES * SITUATIONAL_DIE_MULTIPLIER + SPLIT_MULT));
    expect(t.state.bank.current).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
    expect(t.state.table.map((d) => d.id)).toEqual(['d1', 'd2', 'd3', 'd4']); // кубик выведен
    expect(t.state.rng.world).toEqual(world); // ровно один draw, не два
    const e4 = journalEvents(t.state.journal).find((e) => e.text.includes('E4'));
    expect(e4?.params).toMatchObject({ destroyed: 1, split: 1 });
  });

  test('разные сиды раскола дают разные исходы; детерминизм повторного прогона', () => {
    const split = accepted(canonTable({ d0: { type: 'obsidian' } }), seedWithSplit(true));
    const keep = accepted(canonTable({ d0: { type: 'obsidian' } }), seedWithSplit(false));
    const a = reduce(split, { type: 'EVALUATE_ROLL' });
    const b = reduce(keep, { type: 'EVALUATE_ROLL' });
    expect(a.state.table.length).not.toBe(b.state.table.length);
    expect(a.state.battle?.enemy.hp).not.toBe(b.state.battle?.enemy.hp);
    const again = reduce(split, { type: 'EVALUATE_ROLL' });
    expect(again.state).toEqual(a.state);
    expect(again.state.journal.hash).toBe(a.state.journal.hash);
  });
});

describe('story-004 AC-3: Рыцарь E6 — полная сумма разбивки × множители, очки остаются в банке', () => {
  test('первый личный бросок: мгновенный урон 105 (Сет 100 + пятёрка 5), банк 105 сохранён, флаг израсходован', () => {
    const state = acceptedKnight(canonTable());
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    const knight = journalEvents(t.state.journal).find((e) => e.params?.source === 'knight');
    expect(knight?.params?.amount).toBe(SET_ONES + FIVE); // 105 после всех модификаторов
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - (SET_ONES + FIVE));
    // Очки остаются в банке (E6/§6.1): банк не снят мгновенным уроном.
    expect(t.state.bank.current).toBe(SET_ONES + FIVE);
    expect(t.state.bank.breakdown.length).toBe(2);
    expect(t.state.battle?.knightFirstRoll['char-a']).toBe(false); // markKnightFirstRoll
  });

  test('Рыцарь после Стеклянного: урон 200 + Рыцарь 205 (ситуативный вклад Сета), банк 205', () => {
    const t = reduce(acceptedKnight(canonTable({ d0: { type: 'glass' } })), { type: 'EVALUATE_ROLL' });
    const knight = journalEvents(t.state.journal).find((e) => e.params?.source === 'knight');
    // Полная сумма разбивки с ситуативными множителями: Сет 100×2 + пятёрка 5 = 205.
    expect(knight?.params?.amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - (SET_ONES * SITUATIONAL_DIE_MULTIPLIER + (SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE)));
    expect(t.state.bank.current).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
  });

  test('не первый личный бросок (флаг израсходован) → мгновенного Рыцаря нет; повторная отметка не меняет Record', () => {
    const state = acceptedKnight(canonTable(), 42, {
      battle: { ...battle(), knightFirstRoll: { 'char-a': false } },
    });
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(journalEvents(t.state.journal).filter((e) => e.params?.source === 'knight')).toEqual([]);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP);
    expect(t.state.bank.current).toBe(SET_ONES + FIVE); // банк начислен независимо от Рыцаря
    expect(t.state.battle?.knightFirstRoll).toBe(state.battle?.knightFirstRoll);
  });

  test('Маг вместо Рыцаря: мгновенного урона класса нет, флаг Рыцаря не создаётся', () => {
    const t = reduce(accepted(canonTable()), { type: 'EVALUATE_ROLL' });
    expect(journalEvents(t.state.journal).filter((e) => e.params?.source === 'knight')).toEqual([]);
    expect(t.state.battle?.knightFirstRoll).toEqual({});
  });
});

describe('story-004 AC-3: тик Поджигания R8 после Рыцаря; без горящих костей тика нет', () => {
  const TABLE = [
    die('d0', 1),
    die('d1', 5),
    die('hot', 3, { enchant: 'burning', enchantOwner: 'char-b', owner: 'char-b' }),
    die('d3', 4),
    die('d4', 6),
  ];

  test('горящая кость: мгновенный огонь = грань (3) × множитель Мага владельца (×1), зачарование сохранено', () => {
    const t = reduce(accepted(TABLE), { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    const burn = journalEvents(t.state.journal).filter((e) => e.params?.source === 'burning');
    expect(burn.length).toBe(1); // ровно один тик за бросок (R8)
    expect(burn[0]?.params?.amount).toBe(3);
    expect(burn[0]?.params?.damageType).toBe('fire');
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - 3);
    // Поджигание НЕ снимается тиком (до переброса, §6.3/R8).
    expect(t.state.table.find((d) => d.id === 'hot')?.enchant).toBe('burning');
    expect(t.state.bank.current).toBe(ONE + FIVE); // тик не влияет на банк
  });

  test('без горящих костей: тика нет, HP врага не меняется, событий burning в журнале нет', () => {
    const table = TABLE.map((d) => (d.id === 'hot' ? { ...d, enchant: null, enchantOwner: null } : d));
    const state = accepted(table);
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP);
    expect(t.state.battle).toBe(state.battle); // ни урона, ни отметки Рыцаря (Маг) — бой не тронут
    expect(journalEvents(t.state.journal).filter((e) => e.params?.source === 'burning')).toEqual([]);
  });
});

// ─── AC-4: сгорание-предшественник и классификация обязательства ───

describe('story-004 AC-4: 0 зачётных → предшественник сгорания; иначе — обязательство rollPolicy', () => {
  test('канон 2,3,4,6,6: 0 зачётных → outcome burnout, фаза accepted (окно Часов E8), банк НЕ обнулён', () => {
    const table = [die('d0', 2), die('d1', 3), die('d2', 4), die('d3', 6), die('d4', 6)];
    const state = accepted(table, 42, {
      bank: { current: 100, locked: 20, lockedBreakdown: null, breakdown: [] },
    });
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('accepted'); // предшественник §3.5 (обработчик — turn-machine-008)
    // Обнуление/урон закрепом/конец хода — story-008: здесь банк жив.
    expect(t.state.bank.current).toBe(100);
    expect(t.state.bank.locked).toBe(20);
    expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP);
    const ev = lastEvent(t.state.journal);
    expect(ev.text).toContain('сгорание');
    expect(ev.params).toMatchObject({ outcome: 'burnout', scoring: 0 });
    expect(t.state.table).toBe(state.table); // стол не сброшен (R2)
    expect(t.state.rng).toBe(state.rng);
  });

  test('Сет двоек (очки 20 без зачётных граней): банк пополнен, но зачётных 0 → сгорание-предшественник', () => {
    const table = [die('d0', 2), die('d1', 2), die('d2', 2), die('d3', 3), die('d4', 4)];
    const t = reduce(accepted(table), { type: 'EVALUATE_ROLL' });
    expect(t.state.bank.current).toBe(SET_TWOS); // очки комбинации начислены
    expect(t.state.phase).toBe('accepted'); // зачётная грань — свойство 1/5 (§1)
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'burnout', scoring: 0 });
  });

  test('0 незачётных → обязательство reroll-all: фаза choice, RECORD/LOCK закрыты, цикл замыкается броском (R3)', () => {
    const table = [die('d0', 1), die('d1', 5), die('d2', 1), die('d3', 5), die('d4', 1)];
    const state = accepted(table);
    const t = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(t.rejected).toBeNull();
    expect(t.state.phase).toBe('choice');
    expect(rollPolicy(t.state).obligation).toBe('reroll-all');
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'obligation', obligation: 'reroll-all' });
    // RECORD/LOCK закрыты гейтом обязательства (единый предикат с legalActions).
    expect(legalActions(t.state)).toContain('REROLL');
    expect(legalActions(t.state)).not.toContain('RECORD');
    expect(legalActions(t.state)).not.toContain('LOCK');
    const record = reduce(t.state, { type: 'RECORD' });
    assertRussianReason(record.rejected);
    expect(record.state).toBe(t.state);
    const lock = reduce(t.state, { type: 'LOCK' });
    assertRussianReason(lock.rejected);
    // Цикл R3 замыкается именно броском: REROLL выполняет переброс всей руки.
    const rerolled = reduce(t.state, { type: 'REROLL' });
    expect(rerolled.rejected).toBeNull();
    expect(rerolled.state.rng.playerRolls).not.toBe(t.state.rng.playerRolls);
    expect(rerolled.state.bank.current).toBe(t.state.bank.current); // банк серии сохраняется
  });

  test('3–4 незачётных → reroll-unscoring: запись запрещена, переброс незачётных легален', () => {
    const table = [die('d0', 1), die('d1', 2), die('d2', 3), die('d3', 4), die('d4', 6)];
    const t = reduce(accepted(table), { type: 'EVALUATE_ROLL' });
    expect(t.state.phase).toBe('choice');
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'obligation', obligation: 'reroll-unscoring' });
    expect(t.state.bank.current).toBe(ONE);
    assertRussianReason(reduce(t.state, { type: 'RECORD' }).rejected);
    expect(legalActions(t.state)).toContain('REROLL');
    expect(legalActions(t.state)).not.toContain('LOCK');
  });

  test('1–2 незачётных без Дубля → точка выбора: RECORD/REROLL/LOCK легальны', () => {
    const table = [die('d0', 1), die('d1', 1), die('d2', 5), die('d3', 2), die('d4', 4)];
    const t = reduce(accepted(table), { type: 'EVALUATE_ROLL' });
    expect(t.state.phase).toBe('choice');
    expect(lastEvent(t.state.journal).params).toMatchObject({ outcome: 'choice', obligation: 'choice' });
    const legal = legalActions(t.state);
    for (const type of ['RECORD', 'REROLL', 'LOCK'] as const) expect(legal).toContain(type);
    expect(t.state.bank.current).toBe(ONE + ONE + FIVE);
  });
});

// ─── AC-5: атомарность и детерминизм/replay ───

describe('story-004 AC-5: один reduce без промежуточных снимков; детерминизм и неизменность входа', () => {
  test('одинаковый (state, EVALUATE_ROLL) → идентичный state/журнал; вход не мутирован', () => {
    const table = [
      ...canonTable({ d0: { type: 'obsidian' } }),
      die('hot', 3, { enchant: 'burning', enchantOwner: 'char-b', owner: 'char-b' }),
    ];
    const state = acceptedKnight(table, seedWithSplit(true));
    const snapshot = JSON.stringify(state);
    const tableRefs = state.table.map((d) => d);
    const bankRef = state.bank;
    const a = reduce(state, { type: 'EVALUATE_ROLL' });
    const b = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(a.state).toEqual(b.state);
    expect(a.state.journal.hash).toBe(b.state.journal.hash);
    expect(a.rejected).toBe(b.rejected);
    expect(JSON.stringify(state)).toBe(snapshot); // вход не мутирован
    expect(state.table.map((d) => d)).toEqual(tableRefs);
    expect(state.bank).toBe(bankRef);
    // Результат — единственный финальный снимок (TR-ux-021): сериализуем.
    expect(JSON.parse(JSON.stringify(a.state))).toEqual(a.state);
  });

  test('replay последовательности ROLL → EVALUATE_ROLL → REROLL → EVALUATE_ROLL воспроизводим', () => {
    const run = (): RunState => {
      let state = accepted([], 42, { phase: 'roll' });
      const actions: Action[] = [{ type: 'ROLL' }, { type: 'EVALUATE_ROLL' }];
      for (const action of actions) {
        const t = reduce(state, action);
        expect(t.rejected).toBeNull();
        state = t.state;
      }
      if (state.phase === 'choice') {
        const rerolled = reduce(state, { type: 'REROLL' });
        expect(rerolled.rejected).toBeNull();
        state = rerolled.state;
        if (state.phase === 'accepted') {
          const evaluated = reduce(state, { type: 'EVALUATE_ROLL' });
          expect(evaluated.rejected).toBeNull();
          state = evaluated.state;
        }
      }
      return state;
    };
    const a = run();
    const b = run();
    expect(a).toEqual(b);
    expect(a.journal.hash).toBe(b.journal.hash);
  });
});

// ─── Мутационная инфраструктура (os.tmpdir, откат; конвенция story-005) ───

type ReducerModule = { reduce: typeof reduce };

/** Загружает мутант reducer.ts: зависимости — .mjs-копии; мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-evaluate-roll-reducer-'));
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
    const rewrite = (text: string): string => text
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
      .replaceAll("from '../core/policy'", "from './policy.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    mutated = rewrite(mutated);
    for (const [name] of deps) {
      if (name === 'action' || name === 'journal' || name === 'registry' || name === 'rng') continue;
      const depFile = join(dir, `${name}.mjs`);
      writeFileSync(depFile, rewrite(readFileSync(depFile, 'utf8')), 'utf8');
    }
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── Мутационные проверки чувствительности (QA Test Evidence, edge cases) ───

describe('story-004 QA: мутации обязаны делать соответствующую проверку красной (основной код зелёный)', () => {
  test('мутация «Рыцарь до Стеклянного» → порядок суб-порядка в журнале падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'for (const event of recordDamageEvents({ instances: situational, total: situationalTotal }, baseCtx.enemy))',
        to: 'for (const event of recordDamageEvents({ instances: knightInstance === undefined ? [] : [knightInstance], total: knightTotal }, baseCtx.enemy))',
      },
    ]);
    try {
      const state = acceptedKnight(canonTable({ d0: { type: 'glass' } }));
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      // Мутант журналирует Рыцаря в слоте Стеклянного: порядок §3.2 нарушен.
      const first = journalEvents(t.state.journal).find((e) => e.type === 'damage-instant');
      expect(first?.params?.source).toBe('knight');
    } finally {
      cleanup();
    }
    const state = acceptedKnight(canonTable({ d0: { type: 'glass' } }));
    const real = reduce(state, { type: 'EVALUATE_ROLL' });
    const first = journalEvents(real.state.journal).find((e) => e.type === 'damage-instant');
    expect(first?.params?.source).toBe('record'); // Стеклянный до Рыцаря (§3.2/ADR-0007)
    expect(first?.params?.situationalDie).toBe('d0');
  });

  test('мутация «банк без экземпляров (свёртка)» → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'breakdown: [...state.bank.breakdown, ...bankEntries],',
        to: 'breakdown: state.bank.breakdown,',
      },
    ]);
    try {
      const state = accepted(canonTable());
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      // Мутант начислил сумму, но не сохранил экземпляры раздельно (TR-dice-scoring-003).
      expect(t.state.bank.current).toBe(SET_ONES + FIVE);
      expect(t.state.bank.breakdown).toEqual([]);
    } finally {
      cleanup();
    }
    const real = reduce(accepted(canonTable()), { type: 'EVALUATE_ROLL' });
    expect(real.state.bank.breakdown.length).toBe(2);
    expect(real.state.bank.breakdown.reduce((sum, e) => sum + e.score, 0)).toBe(real.state.bank.current);
  });

  test('мутация «Рыцарь снимает очки с банка» → AC-3/E6 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'current: state.bank.current + bankedSum,',
        to: 'current: state.bank.current + bankedSum - knightAmount,',
      },
    ]);
    try {
      const state = acceptedKnight(canonTable());
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      // Мутант снял мгновенный урон Рыцаря с банка — §6.1/E6 нарушен.
      expect(t.state.bank.current).toBe(0);
    } finally {
      cleanup();
    }
    const real = reduce(acceptedKnight(canonTable()), { type: 'EVALUATE_ROLL' });
    expect(real.state.bank.current).toBe(SET_ONES + FIVE); // очки остаются в банке
    expect(real.state.battle?.enemy.hp).toBe(ENEMY_HP - (SET_ONES + FIVE));
  });

  test('мутация «раскол без срабатывания двигает world» → AC-3/ADR-0006 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'if (obsidianTriggered) {', to: 'if (D6_BOUND > 0) {' },
    ]);
    try {
      const state = accepted(canonTable({ d0: { type: 'glass' } }));
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      // Мутант потребляет мировой поток без Обсидианового (world обязан стоять).
      expect(t.state.rng.world).not.toBe(state.rng.world);
    } finally {
      cleanup();
    }
    const state = accepted(canonTable({ d0: { type: 'glass' } }));
    const real = reduce(state, { type: 'EVALUATE_ROLL' });
    expect(real.state.rng).toBe(state.rng); // без срабатывания world не тронут
    expect(real.state.rng.world).toBe(state.rng.world);
  });

  test('мутация «тик при отсутствии горящих костей» → AC-3/R8 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'const burn = tickBurn(table, state.party, factCtx);',
        to: 'const burn = { instances: [], total: 7 };',
      },
    ]);
    try {
      const state = accepted(canonTable());
      const t = mod.reduce(state, { type: 'EVALUATE_ROLL' });
      // Мутант наносит урон Поджигания без горящих костей — R8/§6.3 нарушен.
      expect(t.state.battle?.enemy.hp).toBe(ENEMY_HP - 7);
    } finally {
      cleanup();
    }
    const real = reduce(accepted(canonTable()), { type: 'EVALUATE_ROLL' });
    expect(real.state.battle?.enemy.hp).toBe(ENEMY_HP); // горящих нет — тика нет
    expect(journalEvents(real.state.journal).filter((e) => e.params?.source === 'burning')).toEqual([]);
  });
});
