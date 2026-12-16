import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { reduce } from '../../../src/engine/src/core/reducer';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  Bank,
  BattleState,
  Breakdown,
  ComboBreakdownEntry,
  CharacterState,
  DieInstance,
  LocationId,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';

// Story-006 (turn-machine): LOCK — закреплённый банк, лимит E14, Карандаш.
// Канон: design/RULES.md §3.4 п.3 («ЗАКРЕПИТЬ — закрепляет текущий банк, делает
// текущий банк несгораемым; если при любых обстоятельствах происходит сгорание,
// закреплённый урон всё равно наносится врагу» (R5)) + [УТОЧНЕНО] E14 («базовый
// лимит — 1 закрепление за бой; Карандаш даёт ещё одно (итого 2); повторное
// закрепление ОБНОВЛЯЕТ закреплённую часть: фиксируется текущий банк целиком —
// накидал 100, закрепил, накидал ещё 100 → повторное фиксирует 200; ничего не
// прибавляется, никаких сумм и множителей»), §3.5 (сгорание обнуляет обе части
// банка — реализация story-008), ADR-0002 (чистый детерминированный reducer:
// reject — тот же объект state, RNG/журнал не тронуты), ADR-0008 (лимит
// data-driven: registry.constants.base_lock_limit, не хардкод).
//
// Границы скоупа по story: фактическое сгорание закрепа (урон = locked,
// обнуление обеих частей §3.5) — turn-machine-008, здесь R5 проверяется на
// уровне схемы (Bank.locked/Bank.lockedBreakdown выделены из current/breakdown);
// обнуление закреплённого при ЗАПИСИ — turn-machine-007; сброс BattleCharges при
// начале нового боя и выдача Карандаша — Feature run/artifacts, здесь
// проверяется, что reducer читает именно Боевые заряды (state.battle.charges).
//
// Все проверки детерминированы (seed-фикстуры, без Math.random/таймеров/DOM);
// мутации — во временных копиях в os.tmpdir с откатом (rmSync, try/finally).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');

/** Русская причина отказа по лимиту E14 (проверяется и в мутационных тестах). */
const LIMIT_REASON = 'Лимит закреплений исчерпан';

// ─── Детерминированные фикстуры (конвенция story-001/005) ───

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

/** Персонаж партии с заданным инвентарём (§5: личные предметы, §10 артефакты). */
function character(id: string, cls: 'knight' | 'mage', inventory: readonly ItemId[]): CharacterState {
  return { id, class: cls, level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory };
}

/** Состояние боя: локация + израсходованные заряды закреплений (E14). */
function battle(location: LocationId, locksUsed = 0): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location,
    charges: { locksUsed, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/** Сет единиц стола c1..c3 (§1: 1→100) — разбивка банка 100. */
const BREAKDOWN_100: Breakdown = [{ kind: 'combo', combo: 'set', dice: ['c1', 'c2', 'c3'], score: 100 }];

/** Каре единиц (§1: 1→200) — разбивка банка 200 (пример канона E14). */
const BREAKDOWN_200: Breakdown = [{ kind: 'combo', combo: 'quad', dice: ['c1', 'c2', 'c3', 'c4'], score: 200 }];

/** LK: `1,1,1,2,4` — две незачётные РАЗНЫХ граней без Дубля → точка выбора §3.4. */
const LK: readonly DieInstance[] = [die('c1', 1), die('c2', 1), die('c3', 1), die('c4', 2), die('c5', 4)];
/** T3: три незачётных без Дубля → обязательный переброс, точки выбора нет (§3.3). */
const T3: readonly DieInstance[] = [die('t1', 1), die('t2', 2), die('t3', 3), die('t4', 4)];
/** T0: все кости зачётные → «Перебросить все» (R3/§3.6), точки выбора нет. */
const T0: readonly DieInstance[] = [die('s1', 1), die('s2', 5), die('s3', 1)];
/** DBL: Дубль незачётных (E1) → «Перебросить все», точки выбора нет. */
const DBL: readonly DieInstance[] = [die('d1', 1), die('d2', 2), die('d3', 2), die('d4', 5)];

interface FixtureOptions {
  readonly table?: readonly DieInstance[];
  readonly bank?: Partial<Bank>;
  readonly inventoryA?: readonly ItemId[];
  readonly inventoryB?: readonly ItemId[];
  readonly locksUsed?: number;
  readonly location?: LocationId;
  /** null — боя нет (каркасные состояния вне боя, зарядов закреплений нет). */
  readonly battle?: BattleState | null;
  /** Ожидаемая точка выбора в фикстуре: false — стол с обязательством §3.3. */
  readonly choicePoint?: boolean;
  readonly phase?: Phase;
  readonly seed?: number;
  readonly upgrades?: Partial<RunState['upgrades']>;
}

/**
 * Фикстура хода (§3.4): общий банк 100 с разбивкой (§2), стол — аргумент,
 * Карандаш/заряды — опции. Точка выбора сверяется с оракулом rollPolicy, чтобы
 * фикстура не расходилась с единым источником классификации: choicePoint=true
 * (по умолчанию) — 1–2 незачётные без Дубля, false — стол с обязательством.
 */
function fixture(opts: FixtureOptions = {}): RunState {
  const seed = opts.seed ?? 42;
  const base = makeState(opts.phase ?? 'choice', seed);
  const table = opts.table ?? LK;
  const bank: Bank = {
    current: 100,
    locked: 0,
    lockedBreakdown: null,
    breakdown: BREAKDOWN_100,
    ...opts.bank,
  };
  const state: RunState = {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b'],
    party: [
      character('char-a', 'knight', opts.inventoryA ?? []),
      character('char-b', 'mage', opts.inventoryB ?? []),
    ],
    battle: opts.battle === undefined ? battle(opts.location ?? 'glade', opts.locksUsed ?? 0) : opts.battle,
    bank,
    table,
    upgrades: { ...base.upgrades, ...opts.upgrades },
  };
  // Фикстура обязана быть тем, что заявляет: точка выбора (§3.4) либо стол с
  // обязательством (§3.3) — иначе проверки LOCK теряют смысл.
  if (state.phase === 'choice' && opts.battle !== null) {
    expect(rollPolicy(state).choicePoint).toBe(opts.choicePoint ?? true);
  }
  return state;
}

/** Иной банк того же хода (серия бросков наросла: current/разбивка меняются). */
function withBank(state: RunState, current: number, breakdown: Breakdown): RunState {
  return { ...state, bank: { ...state.bank, current, breakdown } };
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
  expect(reason).not.toBeNull();
  expect(reason).not.toBe('');
  expect(/[а-яё]/.test(reason as string)).toBe(true);
  return reason as string;
}

// ─── AC-1: LOCK закрепляет текущий банк, не создаёт бросок и не завершает ход ───

describe('story-006 AC-1: LOCK закрепляет текущий банк (§3.4 п.3) без броска и конца хода', () => {
  test('снимок: locked = current, lockedBreakdown = разбивка банка, current/breakdown сохранены', () => {
    const state = fixture();
    const t = reduce(state, { type: 'LOCK' });
    expect(t.rejected).toBeNull();
    expect(t.state.bank.locked).toBe(100);
    expect(t.state.bank.lockedBreakdown).toEqual(BREAKDOWN_100);
    // Текущая часть и её разбивка НЕ изменяются закреплением (§2).
    expect(t.state.bank.current).toBe(100);
    expect(t.state.bank.breakdown).toBe(state.bank.breakdown);
    expect(t.state.bank).not.toBe(state.bank);
  });

  test('lockedBreakdown — глубокая копия: массив, записи и наборы костей не разделяются; сериализуемо', () => {
    const state = fixture();
    const t = reduce(state, { type: 'LOCK' });
    const snapshot = t.state.bank.lockedBreakdown as Breakdown;
    expect(snapshot).not.toBe(state.bank.breakdown);
    expect(snapshot[0]).not.toBe(state.bank.breakdown[0]);
    // Наборы костей экземпляров скопированы (глубина снимка, а не поверхностный массив).
    expect((snapshot[0] as ComboBreakdownEntry).dice).not.toBe((state.bank.breakdown[0] as ComboBreakdownEntry).dice);
    expect((snapshot[0] as ComboBreakdownEntry).dice).toEqual(['c1', 'c2', 'c3']);
    expect(snapshot).toEqual(state.bank.breakdown);
    // Сериализуемость схемы (ADR-0002): снимок проходит JSON round-trip.
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(BREAKDOWN_100);
  });

  test('LOCK не создаёт бросок и не завершает ход: фаза, активный, стол, партия, RNG сохранены', () => {
    const state = fixture();
    const t = reduce(state, { type: 'LOCK' });
    expect(t.state.phase).toBe('choice');
    expect(t.state.active).toBe('char-a');
    expect(t.state.initiative).toBe(state.initiative);
    expect(t.state.party).toBe(state.party);
    // Броска нет: стол тот же по ссылке, грани не менялись.
    expect(t.state.table).toBe(state.table);
    expect(t.state.table.map((d) => d.face)).toEqual([1, 1, 1, 2, 4]);
    // RNG не продвинут (случайность действию не нужна, ADR-0006).
    expect(t.state.rng).toBe(state.rng);
    expect(t.state.rng.world).toBe(state.rng.world);
    expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
  });

  test('журнал: appended русская запись «Закрепление банка» с locked/locksUsed', () => {
    const state = fixture();
    const before = journalEvents(state.journal);
    const t = reduce(state, { type: 'LOCK' });
    const after = journalEvents(t.state.journal);
    expect(after.length).toBe(before.length + 1);
    expect(after.slice(0, before.length)).toEqual(before);
    const event = lastEvent(t.state.journal);
    expect(event.type).toBe('LOCK');
    expect(event.text).toBe('Закрепление банка');
    expect(/[а-яё]/.test(event.text)).toBe(true);
    expect(event.params).toEqual({ locked: 100, locksUsed: 1 });
  });

  test('вне точки выбора отклоняется: фаза (не choice) и обязательства §3.3 — тот же объект state', () => {
    // Фаза: LEGAL_PHASES gate (до обработчика).
    const rollPhase = fixture({ phase: 'roll' });
    const badPhase = reduce(rollPhase, { type: 'LOCK' });
    assertRussianReason(badPhase.rejected);
    expect(badPhase.state).toBe(rollPhase);
    // Обязательства: 3 незачётных / все зачётные / Дубль — точка выбора не наступала.
    for (const table of [T3, T0, DBL]) {
      const state = fixture({ table, choicePoint: false });
      const t = reduce(state, { type: 'LOCK' });
      const reason = assertRussianReason(t.rejected);
      expect(reason).toContain('точке выбора');
      expect(t.state).toBe(state);
      expect(t.state.bank).toBe(state.bank);
      expect(t.state.journal).toBe(state.journal);
      expect(t.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
    }
  });

  test('чистота reducer: вход не мутирован, повторный вызов даёт идентичный результат', () => {
    const state = fixture();
    const snapshot = JSON.stringify(state);
    const bankRef = state.bank;
    const battleRef = state.battle;
    const t1 = reduce(state, { type: 'LOCK' });
    const t2 = reduce(state, { type: 'LOCK' });
    expect(t1.state).toEqual(t2.state);
    expect(t1.state.journal.hash).toBe(t2.state.journal.hash);
    expect(t1.rejected).toBe(t2.rejected);
    expect(JSON.stringify(state)).toBe(snapshot);
    expect(state.bank).toBe(bankRef);
    expect(state.battle).toBe(battleRef);
    expect(state.bank.locked).toBe(0);
    expect(state.bank.lockedBreakdown).toBeNull();
  });
});

// ─── AC-3: повторное закрепление ОБНОВЛЯЕТ снимок, ничего не прибавляя ───

describe('story-006 AC-3: повторный LOCK фиксирует текущий банк целиком (100 → 200, не 300)', () => {
  test('пример канона E14: current 100 → LOCK (locked 100) → current 200 → LOCK (locked 200)', () => {
    const first = reduce(fixture({ inventoryA: ['pencil'] }), { type: 'LOCK' });
    expect(first.rejected).toBeNull();
    expect(first.state.bank.locked).toBe(100);
    // Банка нарос ещё на 100 — повторное закрепление обновляет снимок ЦЕЛИКОМ.
    const grown = withBank(first.state, 200, BREAKDOWN_200);
    const second = reduce(grown, { type: 'LOCK' });
    expect(second.rejected).toBeNull();
    expect(second.state.bank.locked).toBe(200);
    expect(second.state.bank.locked).not.toBe(300);
    expect(second.state.bank.locked).toBe(second.state.bank.current);
    // Снимок разбивки — тоже обновлён (разбивка нового банка, не конкатенация).
    expect(second.state.bank.lockedBreakdown).toEqual(BREAKDOWN_200);
    expect(second.state.bank.lockedBreakdown).not.toBe(first.state.bank.lockedBreakdown);
    expect(second.state.battle?.charges.locksUsed).toBe(2);
  });

  test('закрепляется только текущий банк: множители §4/§7 не применяются', () => {
    // Прокачка шкалы «сет» на максимум (upgrade_multipliers[5] = 10) не влияет:
    // LOCK не считает урон — locked это ровно current.
    const state = fixture({ upgrades: { set: 5, ones: 5, fives: 5, quad: 5, royal: 5, small_straight: 5, big_straight: 5 } });
    const t = reduce(state, { type: 'LOCK' });
    expect(t.rejected).toBeNull();
    expect(t.state.bank.locked).toBe(100);
    expect(t.state.bank.locked).toBe(state.bank.current);
    expect(t.state.bank.lockedBreakdown).toEqual(BREAKDOWN_100);
  });
});

// ─── AC-2: лимит E14 (base_lock_limit + Карандаш) ───

describe('story-006 AC-2: лимит закреплений E14 — base_lock_limit из реестра + Карандаш', () => {
  test('без Карандаша принимается ровно base_lock_limit, следующий LOCK отклонён', () => {
    const base = registry.constants.base_lock_limit;
    let state = fixture();
    for (let i = 0; i < base; i++) {
      const t = reduce(state, { type: 'LOCK' });
      expect(t.rejected, `закрепление №${i + 1} в пределах лимита ${base}`).toBeNull();
      state = t.state;
    }
    expect(state.battle?.charges.locksUsed).toBe(base);
    const over = reduce(state, { type: 'LOCK' });
    const reason = assertRussianReason(over.rejected);
    expect(reason).toContain(LIMIT_REASON);
    expect(over.state).toBe(state);
  });

  test('Карандаш у активного даёт ещё один слот: base+1 приняты, base+2 отклонён', () => {
    const limit = registry.constants.base_lock_limit + 1;
    let state = fixture({ inventoryA: ['pencil'] });
    for (let i = 0; i < limit; i++) {
      const t = reduce(state, { type: 'LOCK' });
      expect(t.rejected, `закрепление №${i + 1} при лимите ${limit} (Карандаш)`).toBeNull();
      state = t.state;
    }
    expect(state.battle?.charges.locksUsed).toBe(limit);
    const over = reduce(state, { type: 'LOCK' });
    expect(assertRussianReason(over.rejected)).toContain(LIMIT_REASON);
    expect(over.state).toBe(state);
  });

  test('Карандаш НЕ у активного персонажа слота не даёт (§10: артефакт владельца)', () => {
    const base = registry.constants.base_lock_limit;
    const first = reduce(fixture({ inventoryB: ['pencil'] }), { type: 'LOCK' });
    expect(first.rejected).toBeNull();
    const second = reduce(first.state, { type: 'LOCK' });
    expect(assertRussianReason(second.rejected)).toContain(LIMIT_REASON);
    expect(second.state).toBe(first.state);
    expect(second.state.battle?.charges.locksUsed).toBe(base);
  });

  test('отказ сверх лимита не меняет банк, заряды, журнал и RNG (reject-контракт ADR-0002)', () => {
    const state = fixture();
    const locked = reduce(state, { type: 'LOCK' }).state;
    const over = reduce(locked, { type: 'LOCK' });
    expect(over.state).toBe(locked);
    expect(over.state.bank).toBe(locked.bank);
    expect(over.state.bank.locked).toBe(100);
    expect(over.state.journal).toBe(locked.journal);
    expect(over.state.rng).toBe(locked.rng);
    // Лимит в причине — из реестра (data-driven, ADR-0008).
    expect(over.rejected).toContain(String(registry.constants.base_lock_limit));
  });
});

// ─── AC-4/AC-5: R5 на уровне схемы и боевые заряды ───

describe('story-006 AC-4/AC-5: выделенность закреплённой части (R5) и боевые заряды (E14)', () => {
  test('R5 на уровне схемы: обнуление current/breakdown не трогает locked/lockedBreakdown', () => {
    // Фактическое сгорание (§3.5: урон = закреплённая часть, обнуление обеих
    // частей) — turn-machine-008. Здесь — инвариант схемы: закреплённое
    // выделено из текущего, обнуление текущего закреплённое не стирает.
    const locked = reduce(fixture(), { type: 'LOCK' }).state;
    const afterBurn: RunState = {
      ...locked,
      bank: { ...locked.bank, current: 0, breakdown: [] },
    };
    expect(afterBurn.bank.locked).toBe(100);
    expect(afterBurn.bank.lockedBreakdown).toEqual(BREAKDOWN_100);
    // Исходный снимок не затронут (иммутабельность, ADR-0002).
    expect(locked.bank.current).toBe(100);
    expect(locked.bank.breakdown).toBe(BREAKDOWN_100);
    // И наоборот: обнуление закреплённого (ЗАПИСЬ — story-007) не трогает текущий банк.
    const afterRecord: RunState = {
      ...locked,
      bank: { ...locked.bank, locked: 0, lockedBreakdown: null },
    };
    expect(afterRecord.bank.current).toBe(100);
    expect(afterRecord.bank.breakdown).toBe(BREAKDOWN_100);
  });

  test('заряды боевые: LOCK читает state.battle.charges, новый бой со сброшенным счётчиком доступен снова', () => {
    const exhausted = reduce(reduce(fixture(), { type: 'LOCK' }).state, { type: 'LOCK' });
    expect(assertRussianReason(exhausted.rejected)).toContain(LIMIT_REASON);
    // Начало нового боя (сброс BattleCharges — Feature run) того же персонажа:
    // счётчик в новом объекте боя, закрепление снова доступно.
    const freshBattle: RunState = { ...exhausted.state, battle: battle('volcano') };
    const again = reduce(freshBattle, { type: 'LOCK' });
    expect(again.rejected).toBeNull();
    expect(again.state.battle?.charges.locksUsed).toBe(1);
    expect(again.state.bank.locked).toBe(100);
    // Прочие заряды боя не затронуты (снимок charges).
    expect(again.state.battle?.charges.clockRerollUsed).toBe(false);
    expect(again.state.battle?.charges.fishingRodUsed).toBe(false);
    expect(again.state.battle?.charges.cheatFaceUsed).toBe(false);
    expect(again.state.battle?.enemy).toBe(freshBattle.battle?.enemy);
    expect(again.state.battle).not.toBe(freshBattle.battle);
  });

  test('вне боя (battle null) LOCK закрепляет банк, не создавая состояние боя', () => {
    const state = fixture({ battle: null });
    const t = reduce(state, { type: 'LOCK' });
    expect(t.rejected).toBeNull();
    expect(t.state.battle).toBeNull();
    expect(t.state.bank.locked).toBe(100);
    expect(t.state.bank.lockedBreakdown).toEqual(BREAKDOWN_100);
    expect(lastEvent(t.state.journal).params).toEqual({ locked: 100 });
  });
});

// ─── Мутационная инфраструктура (os.tmpdir, откат; конвенция story-005) ───

type ReducerModule = { reduce: typeof reduce };

/** Загружает мутант reducer.ts: зависимости — .mjs-копии; мутация обязана найтись. */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-lock-reducer-'));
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
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    // Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Два LOCK с Карандашом: первый при 100, второй при наросшем банке 200. */
function twoLocks(mod: ReducerModule): { locked: number | null; rejected: string | null } {
  const first = mod.reduce(fixture({ inventoryA: ['pencil'] }), { type: 'LOCK' });
  if (first.rejected !== null) return { locked: null, rejected: first.rejected };
  const second = mod.reduce(withBank(first.state, 200, BREAKDOWN_200), { type: 'LOCK' });
  return { locked: second.state.bank.locked, rejected: second.rejected };
}

/** Сколько LOCK подряд принимает reducer (инвентарь активного — опция). */
function acceptedLocks(mod: ReducerModule, inventory: readonly ItemId[]): number {
  let state = fixture({ inventoryA: inventory });
  let accepted = 0;
  for (let i = 0; i < 5; i++) {
    const t = mod.reduce(state, { type: 'LOCK' });
    if (t.rejected !== null) break;
    state = t.state;
    accepted += 1;
  }
  return accepted;
}

// ─── Мутационные проверки чувствительности (QA Test Cases, edge cases) ───

describe('story-006 QA: мутации обязаны делать соответствующую проверку красной (основной код зелёный)', () => {
  test('мутация «повторный LOCK прибавляет к закреплённому» → AC-3 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'const bank: Bank = { ...state.bank, locked: current, lockedBreakdown: snapshotBreakdown(breakdown) };',
        to: 'const bank: Bank = { ...state.bank, locked: current + state.bank.locked, lockedBreakdown: snapshotBreakdown(breakdown) };',
      },
    ]);
    try {
      const mutant = twoLocks(mod);
      // Мутант накопил 300 вместо канонических 200 (E14 запрещает прибавление).
      expect(mutant.rejected).toBeNull();
      expect(mutant.locked).toBe(300);
    } finally {
      cleanup();
    }
    expect(twoLocks({ reduce }).locked).toBe(200);
  });

  test('мутация «закрепление делится ссылкой на разбивку (не снимок)» → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'const bank: Bank = { ...state.bank, locked: current, lockedBreakdown: snapshotBreakdown(breakdown) };',
        to: 'const bank: Bank = { ...state.bank, locked: current, lockedBreakdown: breakdown };',
      },
    ]);
    try {
      const state = fixture();
      const t = mod.reduce(state, { type: 'LOCK' });
      // Мутант сохраняет ту же ссылку: снимок не отделён от живой разбивки.
      expect(t.state.bank.lockedBreakdown).toBe(state.bank.breakdown);
    } finally {
      cleanup();
    }
    const state = fixture();
    const real = reduce(state, { type: 'LOCK' });
    expect(real.state.bank.lockedBreakdown).not.toBe(state.bank.breakdown);
    expect(real.state.bank.lockedBreakdown).toEqual(state.bank.breakdown);
  });

  test('мутация «лимит игнорируется (off-by-one)» → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'if (used !== null && used >= limit) {', to: 'if (used !== null && used > limit) {' },
    ]);
    try {
      // Мутант принимает на одно закрепление больше лимита (E14 нарушен).
      expect(acceptedLocks(mod, [])).toBe(registry.constants.base_lock_limit + 1);
    } finally {
      cleanup();
    }
    expect(acceptedLocks({ reduce }, [])).toBe(registry.constants.base_lock_limit);
  });

  test('мутация «Карандаш не даёт слот» → AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'if (rollPolicy(state).artifacts.includes(PENCIL_ITEM)) limit += PENCIL_EXTRA_LOCKS;',
        to: 'if (rollPolicy(state).artifacts.includes(PENCIL_ITEM)) limit += 0;',
      },
    ]);
    try {
      // Мутант игнорирует артефакт: с Карандашем остаётся базовый лимит (E14 нарушен).
      expect(acceptedLocks(mod, ['pencil'])).toBe(registry.constants.base_lock_limit);
    } finally {
      cleanup();
    }
    expect(acceptedLocks({ reduce }, ['pencil'])).toBe(registry.constants.base_lock_limit + 1);
  });

  test('мутация «LOCK двигает RNG» → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'return { state: { ...state, bank, battle: nextBattle, journal }, rejected: null };',
        to: 'return { state: { ...state, bank, battle: nextBattle, journal, rng: { world: state.rng.world, playerRolls: nextInt(state.rng.playerRolls, D6_BOUND).stream } }, rejected: null };',
      },
    ]);
    try {
      const state = fixture();
      const t = mod.reduce(state, { type: 'LOCK' });
      // Мутант израсходовал бросок: LOCK не создание броска (§3.4 п.3).
      expect(t.state.rng.playerRolls.state).not.toBe(state.rng.playerRolls.state);
    } finally {
      cleanup();
    }
    const state = fixture();
    const real = reduce(state, { type: 'LOCK' });
    expect(real.state.rng).toBe(state.rng);
    expect(real.state.rng.playerRolls.state).toBe(state.rng.playerRolls.state);
  });

  test('мутация «LOCK завершает ход (меняет фазу)» → AC-1 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: 'return { state: { ...state, bank, battle: nextBattle, journal }, rejected: null };',
        to: "return { state: { ...state, phase: 'roll', bank, battle: nextBattle, journal }, rejected: null };",
      },
    ]);
    try {
      const t = mod.reduce(fixture(), { type: 'LOCK' });
      // Мутант сменил фазу — ход «завершён» закреплением, канон нарушен.
      expect(t.state.phase).toBe('roll');
    } finally {
      cleanup();
    }
    const real = reduce(fixture(), { type: 'LOCK' });
    expect(real.state.phase).toBe('choice');
    expect(real.state.active).toBe('char-a');
  });

  test('мутация «лимит зашит в обход реестра» → data-driven проверка AC-2 падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      { from: 'let limit = registry.constants.base_lock_limit;', to: 'let limit = 2;' },
    ]);
    try {
      // Мутант расходится с реестром: принимает больше, чем base_lock_limit.
      expect(acceptedLocks(mod, [])).toBe(2);
      expect(acceptedLocks(mod, [])).not.toBe(registry.constants.base_lock_limit);
    } finally {
      cleanup();
    }
    expect(acceptedLocks({ reduce }, [])).toBe(registry.constants.base_lock_limit);
    // Числа в продукте берутся из реестра (ADR-0008): base_lock_limit читается.
    expect(readFileSync(reducerPath, 'utf8')).toContain('registry.constants.base_lock_limit');
  });

  test('мутация «reject сверх лимита возвращает копию state» → referential-equal падает; откат чист', async () => {
    const { mod, cleanup } = await loadReducerMutant([
      {
        from: '      state,\n      rejected: `Лимит закреплений исчерпан',
        to: '      state: { ...state },\n      rejected: `Лимит закреплений исчерпан',
      },
    ]);
    try {
      const state = reduce(fixture(), { type: 'LOCK' }).state;
      const over = mod.reduce(state, { type: 'LOCK' });
      // Мутант вернул новый объект при отказе — контракт reject нарушен.
      expect(over.rejected).not.toBeNull();
      expect(over.state).not.toBe(state);
    } finally {
      cleanup();
    }
    const state = reduce(fixture(), { type: 'LOCK' }).state;
    const real = reduce(state, { type: 'LOCK' });
    expect(assertRussianReason(real.rejected)).toContain(LIMIT_REASON);
    expect(real.state).toBe(state);
  });
});
