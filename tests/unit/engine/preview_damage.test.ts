import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type {
  Bank,
  Breakdown,
  CharacterState,
  DieInstance,
  EnemyState,
  RunState,
} from '../../../src/engine/src/core/state';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type { DamageInstanceResult } from '../../../src/engine/src/damage/compute-damage';
import { buildDamageContext, previewDamage } from '../../../src/engine/src/damage/damage-context';
import { desertVisibility } from '../../../src/engine/src/scoring/visibility';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-008 (damage-order): превью записи — buildDamageContext/previewDamage. Канон
// design/RULES.md §4 (превью=факт, детерминированная часть) и §8.4 (Пустыня E22/Q9);
// ADR-0007 (ревизия 2026-11-20: ОДНА buildDamageContext для превью и факта; splitDraw —
// сырая грань д6 из reducer, undefined в превью; previewDamage не мутирует RunState/RNG),
// ADR-0006 (раскол — мировой RNG; превью не потребляет RNG), ADR-0008 (числа из Registry).
// Тест-кейсы — QA story-008 (AC-1..5). Детерминированные фикстуры, без DOM/таймеров/
// Math.random; мутации — во временных копиях в os.tmpdir с откатом (rmSync), как в
// compute_damage_core/incoming_damage. Факт RECORD (splitDraw из reducer) — turn-machine-007;
// здесь факт моделируется computeDamage(buildDamageContext(state) + splitDraw).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const modulePath = join(engineSrc, 'damage', 'damage-context.ts');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/damage/damage-context.ts';

// ─── Детерминированные фикстуры (числа адресуются реестром, ADR-0008) ───

const SEED = 20261124;
const CHAR_A = 'char-a';
const CHAR_B = 'char-b';

/** Ситуативный ×2 кубика-множителя (§4 E4, §12) — damage_multipliers.situational_die_multiplier. */
const SITUATIONAL_DIE_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier;
/** Множитель раскола Обсидианового (грань×6) из реестра (ADR-0008). */
const SPLIT_MULT = registry.constants.obsidian_split_multiplier;
/** Начальное HP персонажа из реестра (constants.max_character_hp). */
const BASE_HP = registry.constants.max_character_hp;
/** Зачётные грани §1 (наименьшая — единицы, наибольшая — пятёрки). */
const FACES = Object.keys(registry.tables.single_face_scores).map(Number).sort((a, b) => a - b);
const ONE = FACES[0];
const FIVE = FACES[FACES.length - 1];

const SET_ONES = registry.tables.combo_scores.set[ONE];
const FIVE_SCORE = registry.tables.single_face_scores[FIVE];

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: RunState['upgrades'] = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Персонаж с разумными умолчаниями; inventory задаёт Крестик/Пиво. */
function makeCharacter(
  id: string,
  inventory: readonly CharacterState['inventory'][number][] = [],
): CharacterState {
  return { id, class: 'knight', level: 0, hp: BASE_HP, calculatedHp: BASE_HP, debuffs: [], inventory };
}

/** Кубик стола (DieInstance) с заданными id/гранью/типом/владельцем; прочие поля нейтральные. */
function tableDie(
  id: string,
  face: number,
  type: DieInstance['type'],
  owner: string = CHAR_A,
  flooded = false,
): DieInstance {
  return {
    id, face, type, owner, enchant: null, enchantOwner: null,
    iceCounter: 0, flooded, temporary: false,
  };
}

/** Враг с разумными умолчаниями; HP этажа из реестра enemy_slots. */
function makeEnemy(
  monster: EnemyState['monster'] = 'goblin',
  variant: EnemyState['variant'] = null,
): EnemyState {
  const hp = registry.tables.enemy_slots[1].fight1.hp;
  return { monster, variant, hp, maxHp: hp, diceCount: 1 };
}

/** Канонический пример §4 `1,1,1,5,2`: Сет единиц (d0,d1,d2) + обособленная пятёрка (d3). */
function canonBreakdown(): Breakdown {
  return [
    { kind: 'combo', combo: 'set', dice: ['d0', 'd1', 'd2'], score: SET_ONES },
    { kind: 'single', face: FIVE, die: 'd3', score: FIVE_SCORE },
  ];
}

/** Стол канонического примера: d0 — кубик-множитель (тип задаётся), прочие обычные. */
function canonTable(multiplierType: DieInstance['type'] = 'normal'): readonly DieInstance[] {
  return [
    tableDie('d0', ONE, multiplierType),
    tableDie('d1', ONE, 'normal'),
    tableDie('d2', ONE, 'normal'),
    tableDie('d3', FIVE, 'normal'),
    tableDie('d4', FACES[1], 'normal'),
  ];
}

/** Банк с разбивкой по экземплярам (current = Σ очков, без множителей). */
function makeBank(breakdown: Breakdown): Bank {
  let current = 0;
  for (const entry of breakdown) current += entry.score;
  return { current, locked: 0, lockedBreakdown: null, breakdown };
}

interface StateOverrides {
  bank?: Bank;
  table?: readonly DieInstance[];
  party?: readonly CharacterState[];
  enemy?: EnemyState | null;
  location?: NonNullable<RunState['battle']>['location'];
  floor?: number;
  upgrades?: RunState['upgrades'];
  overrideBreakdown?: Breakdown | null;
  desertRevealed?: boolean;
  phase?: RunState['phase'];
}

/** Полная детерминированная фикстура RunState поверх blank-state текущей версии. */
function makeState(overrides: StateOverrides = {}): RunState {
  const blank = createInitialState(RUN_STATE_VERSION);
  if (!blank.ok) throw new Error(blank.reason);
  const rng = createRngStreams(SEED);
  if (!rng.ok) throw new Error(rng.reason);
  const breakdown = overrides.bank?.breakdown ?? canonBreakdown();
  const enemy = overrides.enemy === undefined ? makeEnemy() : overrides.enemy;
  const base: RunState = {
    ...blank.state,
    seed: SEED,
    rng: rng.streams,
    phase: overrides.phase ?? 'choice',
    active: CHAR_A,
    initiative: [CHAR_A, CHAR_B],
    party: overrides.party ?? [makeCharacter(CHAR_A), makeCharacter(CHAR_B)],
    table: overrides.table ?? canonTable(),
    bank: overrides.bank ?? makeBank(breakdown),
    upgrades: overrides.upgrades ?? ZERO_UPGRADES,
    floor: overrides.floor ?? 1,
    node: 'f1-battle-1',
    battle: enemy === null ? null : {
      enemy,
      location: overrides.location ?? 'glade',
      charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
      enemyDiceHistory: [ONE, FIVE],
      knightFirstRoll: {},
    },
  };
  let state = base;
  if (overrides.overrideBreakdown !== undefined) {
    state = { ...state, overrideBreakdown: overrides.overrideBreakdown };
  }
  if (overrides.desertRevealed !== undefined) {
    state = { ...state, desertRevealed: overrides.desertRevealed };
  }
  return state;
}

/** Глубокая заморозка состояния для проверки отсутствия мутации входа. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Экземпляры раскола Обсидианового (splitsDie) — случайное событие, не в превью. */
function splitInstances(r: { instances: readonly DamageInstanceResult[] }): DamageInstanceResult[] {
  return r.instances.filter((i) => i.splitsDie === true);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type DamageContextModule = {
  buildDamageContext: typeof buildDamageContext;
  previewDamage: typeof previewDamage;
};

/**
 * Загружает мутант damage-context.ts. Runtime-зависимости модуля — registry и
 * compute-damage; обе стираются рядом, спецификаторы переписываются. Мутация обязана
 * найтись в исходнике (иначе тест ошибки, не ложная чувствительность). Откат — rmSync.
 */
async function loadContextMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: DamageContextModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-preview-damage-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let computeSrc = readFileSync(computeDamagePath, 'utf8');
    computeSrc = computeSrc.replaceAll("from '../data/registry'", "from './registry.mjs'");
    writeFileSync(join(dir, 'compute-damage.mjs'), stripTypeScriptTypes(computeSrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(modulePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в damage-context.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from '../data/registry'", "from './registry.mjs'")
      .replaceAll("from './compute-damage'", "from './compute-damage.mjs'");
    const file = join(dir, 'damage-context-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в incoming_damage).
    const mod = (await import(pathToFileURL(file).href)) as DamageContextModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: единая сборка контекста; превью = computeDamage(buildDamageContext(state)) ───

describe('story-008 AC-1: единый buildDamageContext; превью = факт (детерминированная часть)', () => {
  test('previewDamage(state) идентичен computeDamage(buildDamageContext(state)) без splitDraw', () => {
    const state = makeState();
    expect(previewDamage(state)).toEqual(computeDamage(buildDamageContext(state)));
  });

  test('превью = факт при неизменном состоянии: канон §4 со Стеклянным (банк 205 + мгновенно 200)', () => {
    const state = makeState({ table: canonTable('glass') });
    const preview = previewDamage(state);
    const fact = computeDamage(buildDamageContext(state)); // факт RECORD без раскола (splitDraw undefined)
    expect(preview).toEqual(fact);
    // Канон §4: запись — Сет ×2 = 200 + обособленная пятёрка 5 (банк 205);
    // ситуативный Стеклянный — отдельный мгновенный экземпляр 100×2 = 200. Итого 405.
    const record = preview.instances.filter((i) => i.origin === 'record' && i.situationalDie === undefined);
    expect(record.reduce((s, i) => s + i.amount, 0)).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE_SCORE);
    expect(preview.total).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE_SCORE + SET_ONES * SITUATIONAL_DIE_MULTIPLIER);
    const situational = preview.instances.filter((i) => i.situationalDie !== undefined);
    expect(situational).toHaveLength(1);
    expect(situational[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER);
    expect(situational[0].breaksDie).toBe(true);
  });

  test('сборка контекста: breakdown/upgrades/enemy/modifiers/таргетинг из состояния', () => {
    const upgrades: RunState['upgrades'] = { ...ZERO_UPGRADES, set: 1, fives: 2 };
    const state = makeState({
      upgrades,
      floor: 3,
      enemy: makeEnemy('homunculus', 'burning_variant'),
      party: [makeCharacter(CHAR_A, ['cross']), makeCharacter(CHAR_B)],
    });
    const ctx = buildDamageContext(state);
    expect(ctx.breakdown).toBe(state.bank.breakdown); // разбивка банка по экземплярам
    expect(ctx.instant).toEqual([]); // величины мгновенных — владеющие stories (см. шапку модуля)
    expect(ctx.enemy).toEqual({
      floor: state.floor,
      isUndead: true, // homunculus — нежить (§8.3)
      immuneTo: registry.entities.burning_variant.immune_to,
      vulnerableTo: registry.entities.burning_variant.vulnerable_to,
      hasGhostFilter: false,
      crossActive: true, // Крестик у активного в его ход
    });
    expect(ctx.modifiers).toEqual({ passive: [], temporary: [], situational: [] });
    expect(ctx.activeCharacter).toBe(CHAR_A);
    expect(ctx.tableDice).toBe(state.table);
  });

  test('выбранная разбивка оверрайда используется превью и фактом без пересчёта задним числом', () => {
    // Оверрайд «все одиночные» канонического набора: три единицы + пятёрка (без Сета).
    const override: Breakdown = [
      { kind: 'single', face: ONE, die: 'd0', score: registry.tables.single_face_scores[ONE] },
      { kind: 'single', face: ONE, die: 'd1', score: registry.tables.single_face_scores[ONE] },
      { kind: 'single', face: ONE, die: 'd2', score: registry.tables.single_face_scores[ONE] },
      { kind: 'single', face: FIVE, die: 'd3', score: FIVE_SCORE },
    ];
    const state = makeState({ overrideBreakdown: override });
    const ctx = buildDamageContext(state);
    expect(ctx.breakdown).toBe(override); // выбранная разбивка, не авто банка
    const preview = previewDamage(state);
    expect(preview).toEqual(computeDamage(buildDamageContext(state)));
    const onesScore = registry.tables.single_face_scores[ONE];
    expect(preview.total).toBe(onesScore * 3 + FIVE_SCORE); // 3×10 + 5, без Сета
    // Факт с той же выбранной разбивкой идентичен превью.
    expect(computeDamage({ ...buildDamageContext(state) })).toEqual(preview);
  });

  test('без оверрайда (null/отсутствие поля) — разбивка банка; затопленный кубик не множитель', () => {
    const nullOverride = makeState({ overrideBreakdown: null });
    expect(buildDamageContext(nullOverride).breakdown).toBe(nullOverride.bank.breakdown);
    const noField = makeState();
    expect(buildDamageContext(noField).breakdown).toBe(noField.bank.breakdown);
    // Кубики-множители — только активного игрока и не затопленные (§8.4 Болото).
    const table = [
      ...canonTable('glass'),
      tableDie('d5', ONE, 'obsidian', CHAR_B), // чужой кубик — не множитель записи активного
      tableDie('d6', ONE, 'glass', CHAR_A, true), // затопленный — не бросается/не множит
    ];
    const state = makeState({ table });
    const ctx = buildDamageContext(state);
    expect(ctx.multiplierDice).toEqual(['d0']);
    expect(ctx.tableDice).toBe(table); // стол целиком для story-005 (тип/грань)
  });

  test('Крестик неактивного персонажа запись не удваивает; Призрачный — фильтр из реестра', () => {
    const crossInactive = makeState({
      enemy: makeEnemy('draugr'),
      party: [makeCharacter(CHAR_A), makeCharacter(CHAR_B, ['cross'])],
    });
    expect(buildDamageContext(crossInactive).enemy.crossActive).toBe(false);
    const ghost = makeState({ enemy: makeEnemy('goblin', 'ghost_variant'), floor: 3 });
    const ctx = buildDamageContext(ghost);
    expect(ctx.enemy.hasGhostFilter).toBe(true);
    expect(ctx.enemy.vulnerableTo).toBe(registry.entities.ghost_variant.vulnerable_to);
    // Фильтр действует в превью: Сет 100 < 50×3 → обнулён с причиной ghost.
    const preview = previewDamage(ghost);
    const setInstance = preview.instances.find((i) => i.origin === 'record' && i.base === SET_ONES);
    expect(setInstance?.zeroReason).toBe('ghost');
    expect(setInstance?.amount).toBe(0);
  });

  test('мутация «вторая сборка контекста для превью» (игнорирует оверрайд) → тест идентичности падает', async () => {
    const { mod, cleanup } = await loadContextMutant([
      {
        from: 'const breakdown: Breakdown = state.overrideBreakdown ?? state.bank.breakdown;',
        to: 'const breakdown: Breakdown = state.bank.breakdown;',
      },
    ]);
    try {
      const override: Breakdown = [
        { kind: 'single', face: FIVE, die: 'd3', score: FIVE_SCORE },
      ];
      const state = makeState({ overrideBreakdown: override });
      const mutantPreview = mod.previewDamage(state);
      const honestFact = computeDamage(buildDamageContext(state));
      expect(mutantPreview).not.toEqual(honestFact);
      expect(() => expect(mutantPreview).toEqual(honestFact)).toThrow();
    } finally {
      cleanup();
    }
    // Немутантная сборка по-прежнему использует выбранную разбивку.
    const state = makeState({ overrideBreakdown: [{ kind: 'single', face: FIVE, die: 'd3', score: FIVE_SCORE }] });
    expect(previewDamage(state)).toEqual(computeDamage(buildDamageContext(state)));
  });
});

// ─── AC-2: без мутации RunState/RNG; превью не потребляет RNG ───

describe('story-008 AC-2: превью не мутирует RunState (включая оба потока RNG)', () => {
  test('state после previewDamage глубокой идентичен исходному (rng.world/playerRolls, HP, банк, инвентарь)', () => {
    const state = makeState({
      table: canonTable('obsidian'),
      party: [makeCharacter(CHAR_A, ['cross', 'ketamine']), makeCharacter(CHAR_B)],
    });
    const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
    previewDamage(state);
    expect(state).toEqual(snapshot);
    expect(state.rng.world).toEqual(snapshot.rng.world);
    expect(state.rng.playerRolls).toEqual(snapshot.rng.playerRolls);
  });

  test('многократный вызов: state не меняется, результат повторяем; замороженный state не бросает', () => {
    const state = makeState({ table: canonTable('glass') });
    const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
    const first = previewDamage(state);
    const second = previewDamage(state);
    const third = previewDamage(state);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(state).toEqual(snapshot);
    const frozen = deepFreeze(makeState({ table: canonTable('obsidian') }));
    expect(() => previewDamage(frozen)).not.toThrow();
    expect(previewDamage(frozen)).toEqual(previewDamage(makeState({ table: canonTable('obsidian') })));
  });

  test('buildDamageContext не мутирует state и не потребляет RNG (ссылки банка/шкал/стола сохраняются)', () => {
    const state = makeState();
    const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
    const ctx = buildDamageContext(state);
    expect(state).toEqual(snapshot);
    expect(ctx.breakdown).toBe(state.bank.breakdown);
    expect(ctx.upgrades).toBe(state.upgrades);
    expect(ctx.tableDice).toBe(state.table);
  });

  test('мутация «превью мутирует state» → тест глубокой идентичности падает', async () => {
    const { mod, cleanup } = await loadContextMutant([
      {
        from: 'export function previewDamage(state: RunState): DamageResult {\n  return computeDamage(buildDamageContext(state));',
        to: 'export function previewDamage(state: RunState): DamageResult {\n  (state.bank as { current: number }).current = 0;\n  return computeDamage(buildDamageContext(state));',
      },
    ]);
    try {
      const state = makeState();
      const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
      mod.previewDamage(state);
      expect(state).not.toEqual(snapshot);
      expect(() => expect(state).toEqual(snapshot)).toThrow();
    } finally {
      cleanup();
    }
  });

  test('мутация «превью двигает RNG» → тест равенства потоков падает', async () => {
    const { mod, cleanup } = await loadContextMutant([
      {
        from: 'export function previewDamage(state: RunState): DamageResult {\n  return computeDamage(buildDamageContext(state));',
        to: 'export function previewDamage(state: RunState): DamageResult {\n  (state.rng.world as { state: number }).state = (state.rng.world.state + 1) >>> 0;\n  return computeDamage(buildDamageContext(state));',
      },
    ]);
    try {
      const state = makeState({ table: canonTable('obsidian') });
      const worldBefore = state.rng.world.state;
      const playerBefore = state.rng.playerRolls.state;
      mod.previewDamage(state);
      expect(state.rng.world.state).not.toBe(worldBefore);
      expect(state.rng.playerRolls.state).toBe(playerBefore); // двигался только мировой
      expect(() => expect(state.rng.world.state).toBe(worldBefore)).toThrow();
    } finally {
      cleanup();
    }
    // Немутантное превью оба потока не трогает.
    const state = makeState({ table: canonTable('obsidian') });
    const worldBefore = state.rng.world.state;
    const playerBefore = state.rng.playerRolls.state;
    previewDamage(state);
    expect(state.rng.world.state).toBe(worldBefore);
    expect(state.rng.playerRolls.state).toBe(playerBefore);
  });
});

// ─── AC-3: splitDraw undefined в превью; раскол — случайное событие reducer ───

describe('story-008 AC-3: превью без случайного раскола; различие только splitDraw', () => {
  test('Обсидиановый в комбинации: превью — детерминированная часть; факт splitDraw=1 — раскол грань×6', () => {
    const state = makeState({ table: canonTable('obsidian') });
    const ctx = buildDamageContext(state);
    expect(ctx.splitDraw).toBeUndefined(); // превью не задаёт раскол
    const preview = previewDamage(state);
    expect(splitInstances(preview)).toHaveLength(0); // случайный раскол не показывается
    // Детерминированная часть: запись (банк 205) + ситуативный Обсидиановый 200 (breaksDie, без раскола).
    const situational = preview.instances.filter((i) => i.situationalDie !== undefined);
    expect(situational).toHaveLength(1);
    expect(situational[0].source).toBe('obsidian');
    expect(situational[0].breaksDie).toBe(true);
    expect(situational[0].splitsDie).toBeUndefined();

    // Факт: reducer извлёк сырую грань д6 раскола (мировой RNG) и передал splitDraw=1.
    const fact = computeDamage({ ...buildDamageContext(state), splitDraw: ONE });
    const splits = splitInstances(fact);
    expect(splits).toHaveLength(1);
    expect(splits[0].amount).toBe(ONE * SPLIT_MULT); // грань×obsidian_split_multiplier
    expect(splits[0].splitsDie).toBe(true);
    // Детерминированная часть факта идентична превью (раскол — единственное различие).
    const factDeterministic = {
      instances: fact.instances.filter((i) => i.splitsDie !== true),
      total: fact.total - splits.reduce((sum, i) => sum + i.amount, 0),
    };
    expect(factDeterministic).toEqual(preview);
    // RNG не потреблён ни превью, ни сборкой контекста.
    const snapshot = JSON.parse(JSON.stringify(state)) as RunState;
    previewDamage(state);
    buildDamageContext(state);
    expect(state).toEqual(snapshot);
  });

  test('нерасколовшийся Обсидиановый (splitDraw≠1): факт без раскола идентичен превью', () => {
    const state = makeState({ table: canonTable('obsidian') });
    const preview = previewDamage(state);
    const fact = computeDamage({ ...buildDamageContext(state), splitDraw: FACES[1] });
    expect(splitInstances(fact)).toHaveLength(0);
    expect(fact).toEqual(preview);
  });

  test('мутация «превью включает раскол» → тест отсутствия раскола падает', async () => {
    const { mod, cleanup } = await loadContextMutant([
      {
        from: 'return computeDamage(buildDamageContext(state));',
        to: 'return computeDamage({ ...buildDamageContext(state), splitDraw: 1 });',
      },
    ]);
    try {
      const state = makeState({ table: canonTable('obsidian') });
      const mutantPreview = mod.previewDamage(state);
      expect(splitInstances(mutantPreview)).toHaveLength(1); // раскол показан — нарушение
      expect(() => expect(splitInstances(mutantPreview)).toHaveLength(0)).toThrow();
    } finally {
      cleanup();
    }
    expect(splitInstances(previewDamage(makeState({ table: canonTable('obsidian') })))).toHaveLength(0);
  });
});

// ─── AC-4: Пустыня — расчёт тот же, видимость другая (предикат dice-scoring-004) ───

describe('story-008 AC-4: Пустыня — previewDamage вычисляет всегда; скрытие — desertVisibility', () => {
  test('расчёт в Пустыне до раскрытия идентичен Полянке; предикат скрывает превью/закреплённое', () => {
    const glade = makeState({ location: 'glade' });
    const desert = makeState({ location: 'desert' });
    expect(previewDamage(desert)).toEqual(previewDamage(glade)); // расчёт тот же
    const visibility = desertVisibility(desert);
    expect(visibility.previewVisible).toBe(false); // превью скрыто до раскрытия (Q9)
    expect(visibility.lockedVisible).toBe(false); // закреплённая часть не видна (E22)
    expect(visibility.locksRemainingVisible).toBe(true); // остаток закреплений виден (E22)
    expect(visibility.enemyAttackFacesVisible).toBe(false); // грани атаки врага скрыты (E22)
    expect(visibility.enemyHpVisible).toBe(true); // фактический HP врага виден всегда
    // Расчёт не мутирует state и в Пустыне (RNG/флаг раскрытия не тронуты).
    const snapshot = JSON.parse(JSON.stringify(desert)) as RunState;
    previewDamage(desert);
    expect(desert).toEqual(snapshot);
  });

  test('раскрытие при ЗАПИСИ/сгорании (desertRevealed=true): превью видимо, расчёт не меняется', () => {
    const hidden = makeState({ location: 'desert' });
    const revealed = makeState({ location: 'desert', desertRevealed: true });
    expect(previewDamage(revealed)).toEqual(previewDamage(hidden));
    const visibility = desertVisibility(revealed);
    expect(visibility.previewVisible).toBe(true);
    expect(visibility.lockedVisible).toBe(true);
    // E22: грани атаки врага скрыты и после раскрытия броска игрока.
    expect(visibility.enemyAttackFacesVisible).toBe(false);
    // Вне Пустыни флаг раскрытия на видимость не влияет.
    expect(desertVisibility(makeState({ location: 'glade' })).previewVisible).toBe(true);
  });

  test('мутация «Пустыня меняет расчёт превью» → тест идентичности glade падает', async () => {
    const { mod, cleanup } = await loadContextMutant([
      {
        from: 'export function previewDamage(state: RunState): DamageResult {\n  return computeDamage(buildDamageContext(state));',
        to: 'export function previewDamage(state: RunState): DamageResult {\n  const result = computeDamage(buildDamageContext(state));\n  if (state.battle?.location === \'desert\') return { ...result, total: result.total * 2 };\n  return result;',
      },
    ]);
    try {
      const desert = makeState({ location: 'desert' });
      const glade = makeState({ location: 'glade' });
      const mutantPreview = mod.previewDamage(desert);
      expect(mutantPreview).not.toEqual(mod.previewDamage(glade));
      expect(() => expect(mutantPreview).toEqual(mod.previewDamage(glade))).toThrow();
    } finally {
      cleanup();
    }
    expect(previewDamage(makeState({ location: 'desert' })))
      .toEqual(previewDamage(makeState({ location: 'glade' })));
  });
});

// ─── AC-5: единственный расчёт (нет второй формулы превью) ───

describe('story-008 AC-5: previewDamage и computeDamage — один расчёт', () => {
  test('одинаковый контекст без splitDraw → идентичные результаты (разные наборы состояния)', () => {
    const states: RunState[] = [
      makeState(),
      makeState({ table: canonTable('glass') }),
      makeState({ table: canonTable('obsidian') }),
      makeState({ enemy: makeEnemy('homunculus', 'ghost_variant'), floor: 3 }),
      makeState({ upgrades: { ...ZERO_UPGRADES, set: 2, ones: 1 } }),
      makeState({ enemy: null }), // без боя — нейтральный враг, расчёт банка тот же
    ];
    for (const state of states) {
      expect(previewDamage(state)).toEqual(computeDamage(buildDamageContext(state)));
    }
  });

  test('мутация «отдельная формула превью» → тест идентичности падает', async () => {
    const { mod, cleanup } = await loadContextMutant([
      {
        from: 'return computeDamage(buildDamageContext(state));',
        to: 'const r = computeDamage(buildDamageContext(state)); return { ...r, total: r.total * 2 };',
      },
    ]);
    try {
      const state = makeState();
      const mutantPreview = mod.previewDamage(state);
      const honest = computeDamage(buildDamageContext(state));
      expect(mutantPreview).not.toEqual(honest);
      expect(() => expect(mutantPreview).toEqual(honest)).toThrow();
    } finally {
      cleanup();
    }
    expect(previewDamage(makeState())).toEqual(computeDamage(buildDamageContext(makeState())));
  });
});

// ─── Границы engine: hardcode guard и изоляция (ADR-0001/0008) ───

describe('story-008: damage-context.ts чист по hardcode guard и изоляции engine', () => {
  test('hardcode guard: игровых числовых литералов в damage-context.ts нет', () => {
    const source = readFileSync(modulePath, 'utf8');
    const violations = scanSource(source, moduleReportPath, collectGameValues(yamlPath));
    expect(violations).toEqual([]);
  });

  test('изоляция engine: недетерминированных обращений и запрещённых импортов нет', () => {
    const source = readFileSync(modulePath, 'utf8');
    const violations = scanIsolation(source, moduleReportPath);
    expect(violations).toEqual([]);
  });
});