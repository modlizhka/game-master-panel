import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { advanceTurn, enterTurn, refillHand } from '../../../src/engine/src/turn/turn-start';
import type { TurnStartResult } from '../../../src/engine/src/turn/turn-start';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { reduce } from '../../../src/engine/src/core/reducer';
import { createInitialState, isScoringFace, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { BattleState, CharacterState, DieInstance, LocationId, Phase, RunState } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-003 (turn-machine): начало хода §3.1 — оркестрация turn/turn-start:
// шаг 1 эффект локации (контракт Feature run.locationEffects: locationEffect
// {rawDamage}; урон через applyIncomingDamage, величина — мировой RNG до входа,
// ADR-0006) → R7 (гибель активного: выбывание из инициативы §5, ход следующему
// живому §3.8, свой ход не продолжается; все мертвы → 'lost' §5.4) → шаг 2
// восполнение руки E1 (выведенные слоты → обычные кубики владельца хода в
// начале хода ЛЮБОГО игрока; до этого рука усечена — rollPolicy/scoreRoll по
// фактическому числу) → шаг 3 выбор костей (rollPolicy: пустой/сброшенный стол
// → рука dice_count, иначе незачётные; Каменный/затопленные не входят).
//
// Канон: design/RULES.md §3.1/§3.8/§5 (R7)/§8.4; ADR-0002 (детерминизм, чистота),
// ADR-0006 (мировой RNG эффектов локации; ENTER_FACES не двигает потоки).
// Out of scope: эффекты локаций/д6 (Feature run), tаяние/раскол/затопление
// (Feature dice-types), цепочка конца хода (story-009), инициатива/пропуск
// мёртвых (story-011), Каменный (story-002).
//
// Все проверки детерминированы (фикстуры, seed=42, без Math.random/таймеров/DOM);
// мутации — временные копии в os.tmpdir с откатом (rmSync, try/finally), конвенция
// story-001 (obligations.test.ts).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const turnStartPath = join(engineSrc, 'turn', 'turn-start.ts');

const CHAR_HP = registry.constants.max_character_hp;
const DICE_COUNT = registry.constants.dice_count;
const D6_BOUND = Object.keys(registry.tables.combo_scores.set).length;

// ─── Детерминированные фикстуры (конвенция story-001) ───

/** Начальное состояние с заданным сидом и фазой. */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 без эффектов, если не переопределён). */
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

/** Персонаж партии: hp по умолчанию полный (реестр), инвентарь — по требованию. */
function character(
  id: string,
  cls: 'knight' | 'mage',
  hp: number = CHAR_HP,
  inventory: readonly ItemId[] = [],
): CharacterState {
  return { id, class: cls, level: 0, hp, calculatedHp: CHAR_HP, debuffs: [], inventory };
}

/** Состояние боя в заданной локации (§8.4). */
function battle(location: LocationId): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/**
 * Состояние начала хода (§3.1, фаза 'roll'): партия a/b/c (полное HP по
 * умолчанию), инициатива [a,b,c], активный char-a, бой Вулкан, стол — аргумент.
 */
function turnFixture(table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  const base = makeState('roll', overrides.seed ?? 42);
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b', 'char-c'],
    party: [character('char-a', 'knight'), character('char-b', 'mage'), character('char-c', 'knight')],
    battle: battle('volcano'),
    table,
    ...overrides,
  };
}

// Столы: выведенный слот в table-представлении — ОТСУТСТВИЕ кости на неполном
// столе середины цепочки (полный стол — DICE_COUNT слот-занимающих костей).
/** TRUNC: 4 кости (Ледяная растаяла/выведена) — слот пуст до восполнения E1. */
const TRUNC = [
  die('g1', 1, { owner: 'char-b' }),
  die('g2', 3, { owner: 'char-b' }),
  die('g3', 4, { owner: 'char-c' }),
  die('g4', 6, { owner: 'char-b' }),
];
/** FLOOD: полная пятерка, одна затоплена Болотом (§8.4: слот не занят, вывод E1). */
const FLOOD = [
  die('f1', 1),
  die('f2', 3),
  die('f3', 4),
  die('f4', 5),
  die('fl', 2, { flooded: true, type: 'ice', owner: 'char-c' }),
];
/** MIX: Каменный (слот занят, не бросается E2) + живые + затопленная — не хватает одного. */
const MIX = [
  die('st', 3, { type: 'stone' }),
  die('m1', 1),
  die('m2', 3),
  die('m3', 6),
  die('fl', 4, { flooded: true }),
];

// ─── Помощники проверок ───

/** Типы событий журнала состояния (сегменты + tail, порядок каноничен). */
function eventTypes(state: RunState): string[] {
  return [...state.journal.segments.flat(), ...state.journal.tail].map((e) => e.type);
}

/** События журнала состояния (тексты — русские, ADR-0001). */
function eventsOf(state: RunState): readonly { type: string; text: string }[] {
  return [...state.journal.segments.flat(), ...state.journal.tail];
}

/** Русская строка? (ADR-0001: журнальные тексты формирует engine по-русски). */
function assertRussian(text: string): void {
  expect(text.trim().length).toBeGreaterThan(0);
  expect(/[а-яё]/.test(text)).toBe(true);
}

/** Кость стола по id (отсутствие — провал проверки с понятным сообщением). */
function dieOf(state: RunState, id: string): DieInstance {
  const found = state.table.find((d) => d.id === id);
  if (found === undefined) throw new Error(`Кубик ${id} не найден на столе`);
  return found;
}

describe('AC-1: эффект локации на шаге 1 §3.1 (через applyIncomingDamage, мировой RNG)', () => {
  test('д6 Вулкана из мирового потока → урон активному: hp уменьшается на dealt, потоки не тронуты оркестрацией', () => {
    const s0 = turnFixture(TRUNC);
    // Контракт Feature run.locationEffects: сырой д6 извлекается из МИРОВОГО
    // потока ДО оркестрации (ADR-0006); enterTurn принимает величину.
    const draw = nextInt(s0.rng.world, D6_BOUND);
    const raw = draw.value + 1;
    const withDraw: RunState = { ...s0, rng: { ...s0.rng, world: draw.stream } };
    const res = enterTurn(withDraw, { locationEffect: { rawDamage: raw } });
    expect(res.dealt).toBe(raw);
    const victim = res.state.party.find((c) => c.id === 'char-a');
    expect(victim?.hp).toBe(CHAR_HP - raw);
    // enterTurn сам случайность НЕ извлекает: rng структурно тот же, playerRolls не двигается.
    expect(res.state.rng).toBe(withDraw.rng);
    expect(res.state.rng.world.state).toBe(draw.stream.state);
    expect(res.state.rng.playerRolls.state).toBe(s0.rng.playerRolls.state);
    const events = eventsOf(res.state);
    expect(events[0]?.type).toBe('LOCATION_DAMAGE');
    assertRussian(events[0]?.text ?? '');
    expect(eventTypes(res.state)).toContain('HAND_REFILL');
    // Урон огнём по персонажу кубики не плавит (§8.4): исходные кости стола не изменены.
    expect(res.state.table.slice(0, TRUNC.length)).toEqual(TRUNC);
  });

  test('Айсберг (холод) — тот же путь: урон применяет applyIncomingDamage (Кетамин ÷2 — dealt)', () => {
    const s = turnFixture(TRUNC, {
      battle: battle('iceberg'),
      party: [
        character('char-a', 'knight', CHAR_HP, ['ketamine']),
        character('char-b', 'mage'),
        character('char-c', 'knight'),
      ],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 6 } });
    expect(res.dealt).toBe(3); // ÷2 Кетамина — контракт damage-order-007, не своя арифметика
    const victim = res.state.party.find((c) => c.id === 'char-a');
    expect(victim?.hp).toBe(CHAR_HP - 3);
  });

  test('эффекта нет (null/отсутствует) — урона и события LOCATION_DAMAGE нет; восполнение и выбор сохраняются', () => {
    const nullEffect = enterTurn(turnFixture(TRUNC), { locationEffect: null });
    expect(nullEffect.dealt).toBe(0);
    expect(eventTypes(nullEffect.state)).not.toContain('LOCATION_DAMAGE');
    expect(nullEffect.refilled).toEqual(['refill-4']);
    const s = turnFixture(TRUNC);
    const noOptions = enterTurn(s);
    expect(noOptions.dealt).toBe(0);
    expect(noOptions.state.party).toBe(s.party); // партия не тронута (структурное разделение)
  });
});

describe('AC-2: восполнение руки E1 (§3.1 п.2) — обычный кубик владельца хода в начале хода ЛЮБОГО игрока', () => {
  test('выведенный слот (таяние — кость отсутствует на неполном столе) восполняется обычным д6 владельца хода', () => {
    const res = enterTurn(turnFixture(TRUNC));
    expect(res.refilled).toEqual(['refill-4']);
    const added = dieOf(res.state, 'refill-4');
    expect(added.type).toBe('normal');
    expect(added.owner).toBe('char-a'); // владелец хода (не владелец выведенной кости)
    expect(added.enchant).toBeNull();
    expect(added.flooded).toBe(false);
    expect(added.temporary).toBe(false);
    expect(isScoringFace(added.face)).toBe(false); // незачётная грань: кость подлежит броску, банк не получает очков
    expect(res.state.table.length).toBe(TRUNC.length + 1);
  });

  test('восполнение в начале хода ЛЮБОГО игрока: активный char-b — обычный кубик принадлежит char-b', () => {
    const s = turnFixture(TRUNC, { active: 'char-b' });
    const res = enterTurn(s);
    expect(res.refilled).toEqual(['refill-4']);
    expect(dieOf(res.state, 'refill-4').owner).toBe('char-b');
    expect(dieOf(res.state, 'refill-4').face).toBeLessThanOrEqual(D6_BOUND);
  });

  test('до восполнения рука усечена: rollPolicy и scoreRoll по фактическому числу костей (E1)', () => {
    const s = turnFixture(TRUNC);
    // До начала хода: стол из 4 костей → обязательство и покрытие по факту,
    // стрит невозможен (<5 кубиков — RULES §1 E1).
    const before = rollPolicy(s);
    expect(before.requiredDice).toEqual(['g2', 'g3', 'g4']);
    const cut = scoreRoll(TRUNC.map((d) => d.face));
    expect(cut.breakdown.some((b) => b.kind === 'combo')).toBe(false);
    // После начала хода: слот восполнен, кость входит в выбор броска.
    const res = enterTurn(s);
    expect(res.policy.requiredDice).toEqual(['g2', 'g3', 'g4', 'refill-4']);
    // Пять фактических костей стрит уже допускают (попадание в 1..5).
    const full = scoreRoll([1, 2, 3, 4, 5]);
    expect(full.breakdown.some((b) => b.kind === 'combo' && b.combo === 'small_straight')).toBe(true);
  });

  test('затопление Болотом — выведенный слот: восполнение обычным; затопленный экземпляр остаётся и не бросается', () => {
    const res = enterTurn(turnFixture(FLOOD));
    expect(res.refilled).toEqual(['refill-5']);
    const fl = dieOf(res.state, 'fl');
    expect(fl.flooded).toBe(true); // Удочка — единственный возврат (§8.4); восполнение его не снимает
    expect(dieOf(res.state, 'refill-5').type).toBe('normal');
    expect(res.policy.requiredDice).not.toContain('fl');
    expect(res.policy.requiredDice).toContain('refill-5');
  });

  test('Каменный слот занимает и не бросается: нехватка считается с ним, состав — без него (E2)', () => {
    const res = enterTurn(turnFixture(MIX));
    expect(res.refilled).toEqual(['refill-5']); // st занят, fl выведен → не хватает ровно одной
    expect(res.policy.requiredDice).not.toContain('st');
    expect(res.policy.requiredDice).not.toContain('fl');
    expect(res.policy.requiredDice).toEqual(['m2', 'm3', 'refill-5']);
  });

  test('пустой стол и сброшенный (только Каменный) — восполнения нет: полная рука hand-N materialизуется броском', () => {
    const empty = enterTurn(turnFixture([]));
    expect(empty.refilled).toEqual([]);
    expect(empty.state.table).toEqual([]);
    const stoneOnly = enterTurn(turnFixture([die('st', 2, { type: 'stone' })]));
    expect(stoneOnly.refilled).toEqual([]);
    expect(stoneOnly.state.table.length).toBe(1); // слот/грань Каменного сохранены (§12)
  });

  test('refillHand — чистая функция: вход не мутирован, rng не тронут, повторная рука полна (идемпотентность)', () => {
    const s = turnFixture(TRUNC);
    const before = structuredClone(s);
    const once = refillHand(s);
    expect(s).toEqual(before);
    expect(once.state.rng).toBe(s.rng);
    const twice = refillHand(once.state);
    expect(twice.refilled).toEqual([]);
    expect(twice.state.table.length).toBe(DICE_COUNT);
  });

  test('восполнение детерминировано и не двигает RNG: повторный вызов — равный результат, тот же rng', () => {
    const s = turnFixture(FLOOD);
    const a = refillHand(s);
    const b = refillHand(s);
    expect(a).toEqual(b);
    expect(a.state.journal).toBe(s.journal); // refillHand — без журнала (событие пишет оркестратор)
    expect(a.state.rng).toBe(s.rng);
  });
});

describe('AC-3: выбор костей для броска (§3.1 п.3 — rollPolicy, единый источник)', () => {
  test('стол пуст → вся рука dice_count (hand-N), восполнения не происходит', () => {
    const res = enterTurn(turnFixture([]));
    expect(res.policy.requiredDice).toEqual(['hand-0', 'hand-1', 'hand-2', 'hand-3', 'hand-4']);
    expect(res.policy.requiredDice.length).toBe(DICE_COUNT);
    expect(res.refilled).toEqual([]);
  });

  test('стол непуст → только незачётные; зачётные/Каменный/затопленный не бросаются', () => {
    const res = enterTurn(turnFixture(MIX));
    for (const id of res.policy.requiredDice) {
      const d = dieOf(res.state, id);
      expect(isScoringFace(d.face)).toBe(false);
      expect(d.type === 'stone' || d.flooded).toBe(false);
    }
    expect(res.policy.requiredDice).toContain('m2');
    expect(res.policy.requiredDice).toContain('refill-5');
    expect(res.policy.requiredDice).not.toContain('m1'); // зачётная грань 1
  });

  test('policy шага 3 — ровно rollPolicy финального состояния (второй классификации нет)', () => {
    const res = enterTurn(turnFixture(TRUNC));
    expect(res.policy).toEqual(rollPolicy(res.state));
  });
});

describe('AC-4: гибель активного от эффекта локации на шаге 1 (R7: §5/§3.8)', () => {
  test('смерть: удаление из инициативы, свой ход не продолжен, переход следующему живому, забег не очищен', () => {
    const s = turnFixture(TRUNC, {
      party: [character('char-a', 'knight', 5), character('char-b', 'mage'), character('char-c', 'knight')],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 10 } });
    expect(res.dealt).toBe(10);
    expect(res.died).toBe('char-a');
    expect(res.state.initiative).toEqual(['char-b', 'char-c']); // выбывание из инициативы (§5)
    expect(res.state.active).toBe('char-b');                    // следующий живой (§3.8)
    expect(res.advanced).toBe(true);
    expect(res.lost).toBe(false);
    expect(res.state.phase).toBe('roll'); // забег не очищен смертью одного (§5)
    expect(res.state.party.length).toBe(3);
    // Ход НЕ продолжен погибшим: восполнение и выбор — уже нового владельца хода.
    expect(res.policy.active).toBe('char-b');
    expect(dieOf(res.state, 'refill-4').owner).toBe('char-b');
    expect(eventTypes(res.state)).toEqual(['LOCATION_DAMAGE', 'CHARACTER_DEATH', 'TURN_PASS', 'HAND_REFILL']);
  });

  test('смерть при hp ровно 0 — гибель (hp≤0, Q12): ход уходит следующему живому', () => {
    const s = turnFixture(TRUNC, {
      party: [character('char-a', 'knight', 5), character('char-b', 'mage'), character('char-c', 'knight')],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 5 } });
    expect(res.died).toBe('char-a');
    expect(res.state.active).toBe('char-b');
  });

  test('пропуск уже мёртвых кандидатов: следующий после погибшего мёртв — ход следующему живому (§3.8)', () => {
    const s = turnFixture(TRUNC, {
      party: [character('char-a', 'knight', 5), character('char-b', 'mage', 0), character('char-c', 'knight')],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 10 } });
    expect(res.died).toBe('char-a');
    expect(res.state.active).toBe('char-c'); // char-b (hp 0) пропущен
  });

  test('гибель последнего в инициативе — круг к первому живому', () => {
    const s = turnFixture(TRUNC, {
      active: 'char-c',
      party: [character('char-a', 'knight'), character('char-b', 'mage'), character('char-c', 'knight', 4)],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 9 } });
    expect(res.died).toBe('char-c');
    expect(res.state.active).toBe('char-a');
    expect(res.state.initiative).toEqual(['char-a', 'char-b']);
  });

  test('все мертвы → фаза lost (шаги 2–3 пропущены; партия/стол доживы до NEW_RUN, §5.4)', () => {
    const s = turnFixture(TRUNC, {
      initiative: ['char-a', 'char-b'],
      party: [character('char-a', 'knight', 3), character('char-b', 'mage', 0)],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 10 } });
    expect(res.lost).toBe(true);
    expect(res.died).toBe('char-a');
    expect(res.state.phase).toBe('lost');
    expect(res.state.initiative).toEqual(['char-b']); // погибший удалён и при полной гибели
    expect(res.refilled).toEqual([]);
    expect(res.state.table).toEqual(TRUNC);           // стол не тронут (шаг 2 пропущен)
    expect(res.policy.requiredDice).toEqual([]);      // фаза вне roll/choice — состава нет
    expect(eventTypes(res.state)).toEqual(['LOCATION_DAMAGE', 'CHARACTER_DEATH', 'RUN_LOST']);
    expect(res.state.party.length).toBe(2);           // обнуление забега — NEW_RUN, не здесь
  });

  test('смерть от локации НЕ трогает банк/RNG-потоки/врага (только ветки hp/инициативы/журнала)', () => {
    const s = turnFixture(TRUNC, {
      bank: { current: 100, locked: 20, lockedBreakdown: null, breakdown: [] },
      party: [character('char-a', 'knight', 5), character('char-b', 'mage'), character('char-c', 'knight')],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 10 } });
    expect(res.state.bank).toEqual(s.bank);
    expect(res.state.rng).toBe(s.rng);
    expect(res.state.battle).toBe(s.battle);
  });
});

describe('AC-5: детерминизм и replay начала хода (ADR-0002/0006)', () => {
  test('enterTurn чист: вход не мутирован, rng структурно тот же, повторный вызов равен (хеш журнала совпадает)', () => {
    const s0 = turnFixture(TRUNC);
    const draw = nextInt(s0.rng.world, D6_BOUND);
    const raw = draw.value + 1;
    const s: RunState = { ...s0, rng: { ...s0.rng, world: draw.stream } };
    const before = structuredClone(s);
    const first = enterTurn(s, { locationEffect: { rawDamage: raw } });
    expect(s).toEqual(before); // иммутабельность
    const second = enterTurn(s, { locationEffect: { rawDamage: raw } });
    expect(second).toEqual(first);
    expect(second.state.journal.hash).toBe(first.state.journal.hash);
    expect(first.state.rng).toBe(s.rng); // модуль не извлекает случайность
  });

  test('два прогона цепочки начала хода с одним сидом идентичны (мировой д6 → урон → E1 → выбор)', () => {
    function run(seed: number): TurnStartResult {
      const s0 = turnFixture(TRUNC, { seed });
      const draw = nextInt(s0.rng.world, D6_BOUND);
      const raw = draw.value + 1;
      const s: RunState = { ...s0, rng: { ...s0.rng, world: draw.stream } };
      return enterTurn(s, { locationEffect: { rawDamage: raw } });
    }
    const a = run(42);
    const b = run(42);
    expect(b.state).toEqual(a.state);
    expect(b.state.journal.hash).toBe(a.state.journal.hash);
    expect(b.policy).toEqual(a.policy);
    expect(b.dealt).toBe(a.dealt);
  });

  test('replay двух последовательных начал хода (ход 1 → ENTER_FACES → ход 2): равные финальные снимки', () => {
    function replayTwoTurns(seed: number): RunState {
      let s = turnFixture(TRUNC, { seed });
      const d1 = nextInt(s.rng.world, D6_BOUND);
      s = { ...s, rng: { ...s.rng, world: d1.stream } };
      const r1 = enterTurn(s, { locationEffect: { rawDamage: d1.value + 1 } });
      const faces = Object.fromEntries(r1.policy.requiredDice.map((id) => [id, 3]));
      const rolled = reduce(r1.state, { type: 'ENTER_FACES', faces });
      expect(rolled.rejected).toBeNull();
      const passed = advanceTurn({ ...rolled.state, phase: 'roll' });
      const d2 = nextInt(passed.rng.world, D6_BOUND);
      const withDraw: RunState = { ...passed, rng: { ...passed.rng, world: d2.stream } };
      const r2 = enterTurn(withDraw, { locationEffect: { rawDamage: d2.value + 1 } });
      return r2.state;
    }
    const a = replayTwoTurns(42);
    const b = replayTwoTurns(42);
    expect(b).toEqual(a);
    expect(b.journal.hash).toBe(a.journal.hash);
    // Разные сиды — разные мировые д6-последовательности (скрытая случайность мутацию ловится).
    const c = replayTwoTurns(43);
    expect(c.rng.world.state).not.toBe(a.rng.world.state);
  });

  test('ENTER_FACES по выбранному составу не двигает ни один RNG-поток; фаза → accepted', () => {
    const res = enterTurn(turnFixture(TRUNC));
    const faces = Object.fromEntries(res.policy.requiredDice.map((id) => [id, 3]));
    const rolled = reduce(res.state, { type: 'ENTER_FACES', faces });
    expect(rolled.rejected).toBeNull();
    expect(rolled.state.phase).toBe('accepted');
    expect(rolled.state.rng.world.state).toBe(res.state.rng.world.state);
    expect(rolled.state.rng.playerRolls.state).toBe(res.state.rng.playerRolls.state);
    expect(dieOf(rolled.state, 'refill-4').face).toBe(3); // восполненная кость покрыта вводом
  });

  test('порядок шагов 1→2→3 в журнале: урон до восполнения, восполнение до состава броска', () => {
    const s = turnFixture(TRUNC, {
      party: [character('char-a', 'knight', 5), character('char-b', 'mage'), character('char-c', 'knight')],
    });
    const res = enterTurn(s, { locationEffect: { rawDamage: 4 } }); // char-a выживает (hp 1)
    const types = eventTypes(res.state);
    expect(types).toEqual(['LOCATION_DAMAGE', 'HAND_REFILL']);
    expect(types.indexOf('LOCATION_DAMAGE')).toBeLessThan(types.indexOf('HAND_REFILL'));
    // Шаг 3 — по состоянию после шага 2: состав включает восполненную кость.
    expect(res.policy.requiredDice).toContain('refill-4');
  });
});

describe('advanceTurn — продвижение хода §3.8 (примитив R7 и цепочки хода)', () => {
  test('пропуск мёртвого в инициативе, событие TURN_PASS, фаза/стол не изменены', () => {
    const s = turnFixture(TRUNC, {
      party: [character('char-a', 'knight'), character('char-b', 'mage', 0), character('char-c', 'knight')],
    });
    const t = advanceTurn(s);
    expect(t.active).toBe('char-c'); // char-b мёртв — пропущен (§3.8)
    expect(t.phase).toBe('roll');
    expect(t.table).toBe(s.table);
    expect(eventTypes(t)).toEqual(['TURN_PASS']);
  });

  test('без живых и единственный живой — состояние referentially без изменений (смена не требуется)', () => {
    const dead = turnFixture([], {
      initiative: ['char-a', 'char-b'],
      party: [character('char-a', 'knight', 0), character('char-b', 'mage', -3)],
    });
    expect(advanceTurn(dead)).toBe(dead);
    const alone = turnFixture([], {
      party: [character('char-a', 'knight'), character('char-b', 'mage', 0)],
    });
    expect(advanceTurn(alone)).toBe(alone); // следующий живой — сам активный (круг замкнулся)
  });

  test('активный вне инициативы — обход с начала порядка (защитный контракт)', () => {
    const s = turnFixture([], {
      active: 'ghost',
      initiative: ['char-a', 'char-b', 'char-c'],
    });
    const t = advanceTurn(s);
    expect(t.active).toBe('char-a');
  });
});

// ─── Мутационная инфраструктура (откат через os.tmpdir, конвенция story-001) ───

type TurnStartModule = {
  enterTurn: typeof enterTurn;
  refillHand: typeof refillHand;
  advanceTurn: typeof advanceTurn;
};

/** Загружает мутант turn-start.ts: зависимости — .mjs-копии в tmp, замены обязаны найтись. */
async function loadTurnStartMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: TurnStartModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-turn-start-mutant-'));
  try {
    const deps: readonly [string, string][] = [
      ['journal', 'core/journal.ts'],
      ['rng', 'core/rng.ts'],
      ['state', 'core/state.ts'],
      ['action', 'core/action.ts'],
      ['policy', 'core/policy.ts'],
      ['registry', 'data/registry.ts'],
      ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
    ];
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from './action'", "from './action.mjs'")
        .replaceAll("from './state'", "from './state.mjs'")
        .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../core/state'", "from './state.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(turnStartPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в turn-start.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from '../core/journal'", "from './journal.mjs'")
      .replaceAll("from '../core/policy'", "from './policy.mjs'")
      .replaceAll("from '../core/state'", "from './state.mjs'")
      .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'turn-start-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    // Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as TurnStartModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

describe('Мутационная чувствительность (AC: мутация → тест падает)', () => {
  test('порядок 1↔3 (шаг 3 выбран до шага 2): мутант возвращает состав до восполнения — покрытие теряет refill-кость', async () => {
    const { mod, cleanup } = await loadTurnStartMutant([
      { from: 'const policy = rollPolicy(current);', to: 'const policy = rollPolicy(state);' },
    ]);
    try {
      const s = turnFixture(TRUNC);
      const clean = enterTurn(s);
      expect(clean.policy.requiredDice).toEqual(['g2', 'g3', 'g4', 'refill-4']);
      const mutant = mod.enterTurn(s);
      // Мутант классифицирует состояние ДО шага 2 (и до шага 1/R7): состав без
      // восполненной кости — gate ENTER_FACES разошёлся бы со столом.
      expect(mutant.policy.requiredDice).not.toContain('refill-4');
      expect(mutant.policy.requiredDice).toEqual(['g2', 'g3', 'g4']);
    } finally {
      cleanup();
    }
  });

  test('мёртвый продолжает свой ход (порог hp<0 вместо ≤0): мутант не запускает R7 при hp=0', async () => {
    const { mod, cleanup } = await loadTurnStartMutant([
      { from: 'activeCharacter.hp <= 0', to: 'activeCharacter.hp < 0' },
    ]);
    try {
      const s = turnFixture(TRUNC, {
        party: [character('char-a', 'knight', 5), character('char-b', 'mage'), character('char-c', 'knight')],
      });
      const clean = enterTurn(s, { locationEffect: { rawDamage: 5 } });
      expect(clean.died).toBe('char-a');
      expect(clean.state.active).toBe('char-b');
      const mutant = mod.enterTurn(s, { locationEffect: { rawDamage: 5 } });
      // Мутант оставляет труп владельцем хода (hp=0 — мёртв, Q12) и не выбивает из инициативы.
      expect(mutant.died).toBeNull();
      expect(mutant.state.active).toBe('char-a');
      expect(mutant.state.initiative).toContain('char-a');
    } finally {
      cleanup();
    }
  });

  test('восполнение не при начале хода (refillHand отключён): мутант оставляет усечённый стол без HAND_REFILL', async () => {
    const { mod, cleanup } = await loadTurnStartMutant([
      { from: 'if (live.length === 0) return { state, refilled: [] };', to: 'if (live.length >= 0) return { state, refilled: [] };' },
    ]);
    try {
      const s = turnFixture(TRUNC);
      const clean = enterTurn(s);
      expect(clean.refilled).toEqual(['refill-4']);
      expect(eventTypes(clean.state)).toContain('HAND_REFILL');
      const mutant = mod.enterTurn(s);
      // Мутант никогда не восполняет: рука остаётся усечённой в начале хода.
      expect(mutant.refilled).toEqual([]);
      expect(mutant.state.table.length).toBe(TRUNC.length);
      expect(eventTypes(mutant.state)).not.toContain('HAND_REFILL');
      expect(mutant.policy.requiredDice).not.toContain('refill-4');
    } finally {
      cleanup();
    }
  });
});
