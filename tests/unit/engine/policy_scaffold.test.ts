import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { ACTION_TYPES } from '../../../src/engine/src/core/action';
import type { ActionType } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  DieInstance,
  LocationId,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import type { ItemId } from '../../../src/engine/src/data/registry';
import { legalActions, rollPolicy, suggestions } from '../../../src/engine/src/core/policy';
import type { RollPolicy, Suggestion } from '../../../src/engine/src/core/policy';

// Story-007 (foundation-engine-core): каркас policy — rollPolicy(state)/
// legalActions(state)/suggestions(state). Источник — architecture.md Phase 4,
// ADR-0002 (ревизия 2026-11-16: rollPolicy принимает ВЕСЬ RunState), канон
// design/RULES.md (§1 атомарный ввод, §3.1 состав броска, §8.4 локации, §12
// Каменный/затопление). Все проверки детерминированы (фикстуры seed=42, без
// Math.random/таймеров/DOM); мутации — во временных копиях в os.tmpdir с откатом
// (rmSync). Поведенческое наполнение обязательств §3.3/исходов REROLL/предложений
// Удочки E23/Часов E8 — DEFERRED Core turn-machine; здесь контракт и чистота.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const policyPath = join(engineSrc, 'core', 'policy.ts');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const thisTestPath = join(repoRoot, 'tests', 'unit', 'engine', 'policy_scaffold.test.ts');

const ALL_PHASES: readonly Phase[] = ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'];

/**
 * Запрещённое действие точки выбора (R1): удалено из игры, не входит в union и
 * никогда не возвращается policy. Токены собираются из частей, чтобы сам тест
 * не содержал запрещённый токен как quoted-литерал/слово (самопроверка ниже).
 */
const FORBIDDEN_ACTION = ['PA', 'SS'].join('');
const FORBIDDEN_ACTION_CYR = ['П', 'А', 'С'].join('');

// ─── Детерминированные фикстуры ───

/** Начальное состояние с заданным сидом и фазой (без INIT_RUN handler — он в replay). */
function makeState(phase: Phase, seed = 42): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (значения по умолчанию — обычный д6 без эффектов). */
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

/** Персонаж партии с заданным инвентарём (артефакты/расходники — реестр items). */
function character(id: string, cls: 'knight' | 'mage', inventory: readonly ItemId[]): CharacterState {
  return { id, class: cls, level: 0, hp: 100, calculatedHp: 100, debuffs: [], inventory };
}

/** Состояние боя в заданной локации (§8.4); заряды «раз за бой» не израсходованы. */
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
 * Богатая фикстура RunState: партия/активный персонаж/бой/стол заполнены, чтобы
 * policy читал ВЕСЬ контекст (phase/table/battle/active), а не только стол.
 * Переопределения меняют ровно одно поле для парных проверок AC-3.
 */
function fixture(overrides: Partial<RunState> = {}): RunState {
  const base = makeState('roll');
  return {
    ...base,
    active: 'char-a',
    initiative: ['char-a', 'char-b'],
    party: [
      character('char-a', 'knight', ['numerator', 'clock']),
      character('char-b', 'mage', ['pencil']),
    ],
    battle: battle('glade'),
    table: [die('d1', 1), die('d2', 2), die('d3', 3), die('d4', 4), die('d5', 5)],
    ...overrides,
  };
}

// ─── Проверочные помощники ───

/** Скан на запрещённое действие (R1): целое слово, оба написания. */
function scanForbidden(source: string): boolean {
  return new RegExp(`\\b${FORBIDDEN_ACTION}\\b|${FORBIDDEN_ACTION_CYR}`).test(source);
}

/**
 * Чистота rollPolicy (AC-1): state deep-equal до/после, оба RNG-потока не
 * продвинуты, повторный вызов с тем же state даёт тот же RollPolicy.
 */
function assertRollPolicyPure(state: RunState): RollPolicy {
  const before = structuredClone(state);
  const policy = rollPolicy(state);
  expect(state).toEqual(before); // не мутирован (включая вложенные объекты)
  expect(state.rng.world.state).toBe(before.rng.world.state);
  expect(state.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
  expect(state.rng.world.seed).toBe(before.rng.world.seed);
  expect(state.rng.playerRolls.seed).toBe(before.rng.playerRolls.seed);
  expect(rollPolicy(state)).toEqual(policy); // повторный вызов — тот же результат
  return policy;
}

/** Форма RollPolicy: контекст всего RunState + упорядоченный набор покрытия. */
function assertRollPolicyShape(policy: RollPolicy): void {
  expect(ALL_PHASES).toContain(policy.phase);
  expect(policy.active).toBeTypeOf('string');
  expect(Array.isArray(policy.requiredDice)).toBe(true);
  expect(Array.isArray(policy.artifacts)).toBe(true);
  expect(policy.location === null || typeof policy.location === 'string').toBe(true);
}

/** legalActions ⊆ замкнутого union (19), без дублей и без запрещённого (R1). */
function assertLegalSubset(legal: readonly ActionType[]): void {
  expect(Array.isArray(legal)).toBe(true);
  expect(new Set(legal).size).toBe(legal.length); // без дублей
  for (const type of legal) {
    expect(ACTION_TYPES).toContain(type);
    expect(type).not.toBe(FORBIDDEN_ACTION);
    expect(scanForbidden(type)).toBe(false);
  }
}

/** suggestions — Suggestion[]; action каждого предложения ∈ union, без R1. */
function assertSuggestionsShape(list: readonly Suggestion[]): void {
  expect(Array.isArray(list)).toBe(true);
  for (const s of list) {
    expect(ACTION_TYPES).toContain(s.action);
    expect(s.reason).toBeTypeOf('string');
    expect(scanForbidden(s.action)).toBe(false);
  }
}

/**
 * Независимый оракул состава (AC-4): пересчитывает требуемый набор напрямую из
 * реестра (single_face_scores), НЕ через isScoringFace/rollPolicy — вторая
 * реализация для сверки, не копия первой. Каркасное правило §3.1: фаза 'roll';
 * пустой стол → рука dice_count; иначе незачётные без Каменного/затопленных.
 */
function oracleRequiredDice(state: RunState): string[] {
  if (state.phase !== 'roll') return [];
  if (state.table.length === 0) {
    return Array.from({ length: registry.constants.dice_count }, (_, i) => `hand-${i}`);
  }
  const out: string[] = [];
  for (const d of state.table) {
    if (d.type === 'stone' || d.flooded) continue;
    if (registry.tables.single_face_scores[d.face] === undefined) out.push(d.id);
  }
  return out;
}

/**
 * Скан reducer на вторую реализацию классификации набора (AC-4): обращения к
 * зачётности/граням в продуктовом коде (isScoringFace/single_face_scores/.face).
 * Комментарии/строки маскируются стиранием типов и удалением комментариев.
 * Потребление выхода rollPolicy (ключ requiredDice) — легитимный gate story-008,
 * НЕ вторая классификация: reducer сверяет ввод с единым источником, не вычисляя
 * состав сам. Реальный reducer классификации не содержит.
 */
function hasSecondClassification(source: string): boolean {
  const js = stripTypeScriptTypes(source, { mode: 'strip' });
  const code = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  return /isScoringFace|single_face_scores|\.face\b/.test(code);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type PolicyModule = {
  rollPolicy: typeof rollPolicy;
  legalActions: typeof legalActions;
  suggestions: typeof suggestions;
};

/**
 * Загружает мутант policy.ts: зависимости (action/state/rng/journal/registry)
 * стираются в .mjs рядом, спецификаторы импортов мутанта и state переписываются
 * на них (state импортирует rng/journal/registry значениями). Мутация обязана
 * найтись в исходнике (иначе тест ошибки, не ложная чувствительность).
 */
async function loadPolicyMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: PolicyModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-policy-mutant-'));
  try {
    const deps = [
      ['action', 'core/action.ts'],
      ['state', 'core/state.ts'],
      ['rng', 'core/rng.ts'],
      ['journal', 'core/journal.ts'],
      ['registry', 'data/registry.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(policyPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в policy.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from './action'", "from './action.mjs'")
      .replaceAll("from './state'", "from './state.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'policy-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в
    // reducer_contract/runstate_schema). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as PolicyModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: rollPolicy принимает весь RunState; чистая, не мутирует, не двигает RNG ───

describe('story-007 AC-1: rollPolicy(state:RunState) — весь контекст, чистота, RNG не продвигается', () => {
  test('фикстуры варьируют phase/table/battle(артефакты,локация)/active: state deep-equal, rng идентичен', () => {
    const fixtures: RunState[] = [
      fixture(), // roll, непустой стол, бой glade, active char-a (Нумератор/Часы)
      fixture({ phase: 'accepted' }),
      fixture({ phase: 'choice' }),
      fixture({ phase: 'setup' }),
      fixture({ table: [] }), // пустой стол → вся рука
      fixture({ battle: null }), // боя нет
      fixture({ battle: battle('desert') }), // Пустыня
      fixture({ active: 'char-b' }), // другой активный (Карандаш)
      fixture({ party: [character('char-a', 'mage', ['pencil']), character('char-b', 'knight', [])] }),
    ];
    for (const state of fixtures) {
      const policy = assertRollPolicyPure(state);
      assertRollPolicyShape(policy);
    }
  });

  test('результат — RollPolicy с контекстом всего RunState (phase/active/location/artifacts), не только стол', () => {
    const state = fixture({ battle: battle('desert') });
    const policy = rollPolicy(state);
    expect(policy.phase).toBe(state.phase);
    expect(policy.active).toBe(state.active);
    expect(policy.location).toBe('desert');
    expect(policy.artifacts).toEqual(['numerator', 'clock']); // артефакты активного из inventory
    // Контекст читается из battle/active, а не только из table.
    expect(policy.location).toBe(state.battle?.location ?? null);
  });

  test('повторный вызов с тем же state → тот же RollPolicy; разные сиды не влияют на состав', () => {
    const a = fixture();
    const b = { ...fixture(), seed: 7, rng: (() => { const s = createRngStreams(7); if (!s.ok) throw new Error(s.reason); return s.streams; })() };
    expect(rollPolicy(a)).toEqual(rollPolicy(a));
    // Состав — функция phase/table/battle/active, не RNG: разные потоки, тот же набор.
    expect(rollPolicy(a).requiredDice).toEqual(rollPolicy(b).requiredDice);
  });

  test('мутация «продвижение RNG в policy» → чистота падает (чувствительность)', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      {
        from: 'const requiredDice: DieId[] = [];',
        to: 'const requiredDice: DieId[] = []; state.rng.world.state = (state.rng.world.state + 1) >>> 0;',
      },
    ]);
    try {
      const state = fixture();
      const before = structuredClone(state);
      mod.rollPolicy(state);
      // Мутант продвинул мировой поток — инвариант AC-1 нарушен (state изменён).
      expect(state).not.toEqual(before);
      expect(state.rng.world.state).not.toBe(before.rng.world.state);
    } finally {
      cleanup();
    }
    // Реальный rollPolicy RNG не двигает.
    const state = fixture();
    assertRollPolicyPure(state);
  });
});

// ─── AC-2: legalActions/suggestions ⊆ union 19; запрещённое действие никогда ───

describe('story-007 AC-2: legalActions/suggestions вычисляются движком; подмножество union; R1 никогда', () => {
  test('legalActions во всех фазах ⊆ ACTION_TYPES (19), без дублей и без запрещённого', () => {
    for (const phase of ALL_PHASES) {
      const legal = legalActions(fixture({ phase }));
      assertLegalSubset(legal);
    }
  });

  test('все 19 типов union достижимы как значения legalActions (объединение по фазам и состояниям)', () => {
    const seen = new Set<ActionType>();
    for (const phase of ALL_PHASES) {
      for (const t of legalActions(fixture({ phase }))) seen.add(t);
      // INIT_RUN достижим только из blank-state (партия пуста, ADR-0010).
      for (const t of legalActions(makeState(phase))) seen.add(t);
    }
    expect([...seen].sort()).toEqual([...ACTION_TYPES].sort());
  });

  test('INIT_RUN легален только из blank-state (setup + пустая партия); повторный запуск нелегален', () => {
    // blank-state: setup, партия пуста → INIT_RUN легален и принят reducer.
    const blank = makeState('setup');
    expect(legalActions(blank)).toContain('INIT_RUN');
    expect(reduce(blank, { type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: 42, initiative: ['char-a', 'char-b'] }).rejected).toBeNull();
    // Сконфигурированный забег (партия непуста) → INIT_RUN нелегален и отклонён.
    const configured = fixture({ phase: 'setup' });
    expect(legalActions(configured)).not.toContain('INIT_RUN');
    expect(reduce(configured, { type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: 42, initiative: ['char-a', 'char-b'] }).rejected).not.toBeNull();
    // Вне фазы setup INIT_RUN нелегален даже из blank-state.
    for (const phase of ALL_PHASES.filter((p) => p !== 'setup')) {
      expect(legalActions(makeState(phase))).not.toContain('INIT_RUN');
    }
  });

  test('suggestions — Suggestion[]; каркас пуст (наполнение Удочки E23/Часов E8 — DEFERRED Core)', () => {
    for (const phase of ALL_PHASES) {
      const list = suggestions(fixture({ phase }));
      assertSuggestionsShape(list);
      expect(list).toEqual([]); // предлагать нечего — пустой массив, не запрещённое действие
    }
  });

  test('запрещённое действие (R1) отсутствует в коде policy.ts и в возвращаемых наборах', () => {
    expect(scanForbidden(readFileSync(policyPath, 'utf8'))).toBe(false);
    const testSrc = readFileSync(thisTestPath, 'utf8');
    expect(testSrc.includes(`'${FORBIDDEN_ACTION}'`)).toBe(false);
    expect(testSrc.includes(`"${FORBIDDEN_ACTION}"`)).toBe(false);
    expect(testSrc.includes(FORBIDDEN_ACTION_CYR)).toBe(false);
    for (const phase of ALL_PHASES) {
      expect(legalActions(fixture({ phase }))).not.toContain(FORBIDDEN_ACTION);
    }
  });

  test('мутация «вернуть запрещённое действие» → подмножество/R1 падает (чувствительность)', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      { from: 'return legal;', to: `return [...legal, '${FORBIDDEN_ACTION}'];` },
    ]);
    try {
      const legal = mod.legalActions(fixture({ phase: 'choice' }));
      // Мутант вернул запрещённое действие — инвариант AC-2 нарушен.
      expect(legal).toContain(FORBIDDEN_ACTION);
      expect(() => assertLegalSubset(legal)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный legalActions запрещённое не возвращает.
    expect(legalActions(fixture({ phase: 'choice' }))).not.toContain(FORBIDDEN_ACTION);
  });
});

// ─── AC-3: каркас фазово-зависим; читает phase/table/battle/active; чистота ───

describe('story-007 AC-3: изменение phase/table/battle/active меняет выход на каркасном уровне', () => {
  test('EVALUATE_ROLL легален только в фазе «принят, не оценён» (accepted)', () => {
    for (const phase of ALL_PHASES) {
      const legal = legalActions(fixture({ phase }));
      if (phase === 'accepted') expect(legal).toContain('EVALUATE_ROLL');
      else expect(legal).not.toContain('EVALUATE_ROLL');
    }
  });

  test('пары фикстур, отличающиеся одним полем, дают разный выход (phase/table/battle/active)', () => {
    // phase: roll → accepted меняет и состав, и легальность.
    const byPhaseA = fixture({ phase: 'roll' });
    const byPhaseB = fixture({ phase: 'accepted' });
    expect(rollPolicy(byPhaseA)).not.toEqual(rollPolicy(byPhaseB));
    expect(legalActions(byPhaseA)).not.toEqual(legalActions(byPhaseB));

    // table: пустой → непустой меняет состав покрытия.
    const emptyTable = fixture({ table: [] });
    const fullTable = fixture();
    expect(rollPolicy(emptyTable).requiredDice).not.toEqual(rollPolicy(fullTable).requiredDice);

    // battle.локация: glade → desert меняет контекст RollPolicy.
    const glade = fixture({ battle: battle('glade') });
    const desert = fixture({ battle: battle('desert') });
    expect(rollPolicy(glade)).not.toEqual(rollPolicy(desert));

    // battle: null → бой меняет локацию в контексте.
    const noBattle = fixture({ battle: null });
    expect(rollPolicy(noBattle).location).toBeNull();
    expect(rollPolicy(glade).location).not.toBeNull();

    // battle.артефакты (через active.inventory): смена артефактов меняет контекст.
    const withNumerator = fixture();
    const withPencil = fixture({ party: [character('char-a', 'knight', ['pencil']), character('char-b', 'mage', [])] });
    expect(rollPolicy(withNumerator).artifacts).not.toEqual(rollPolicy(withPencil).artifacts);

    // active: char-a → char-b меняет активного и его артефакты.
    const activeA = fixture({ active: 'char-a' });
    const activeB = fixture({ active: 'char-b' });
    expect(rollPolicy(activeA)).not.toEqual(rollPolicy(activeB));
  });

  test('чистота legalActions/suggestions: state не мутируется, повторный вызов идентичен', () => {
    for (const phase of ALL_PHASES) {
      const state = fixture({ phase });
      const before = structuredClone(state);
      const legal = legalActions(state);
      const sugg = suggestions(state);
      expect(state).toEqual(before);
      expect(legalActions(state)).toEqual(legal);
      expect(suggestions(state)).toEqual(sugg);
    }
  });

  test('мутация «игнорировать phase» → фазовая зависимость падает (чувствительность)', async () => {
    const { mod, cleanup } = await loadPolicyMutant([
      { from: "if (state.phase === 'roll') {", to: 'if (true) {' },
    ]);
    try {
      // В фазе accepted реальный состав пуст; мутант игнорирует фазу и считает
      // незачётные кости стола — инвариант AC-3 нарушен.
      const state = fixture({ phase: 'accepted' });
      expect(rollPolicy(state).requiredDice).toEqual([]);
      expect(mod.rollPolicy(state).requiredDice.length).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
    const state = fixture({ phase: 'accepted' });
    expect(rollPolicy(state).requiredDice).toEqual([]);
  });
});

// ─── AC-4: покрытие ENTER_FACES = выход rollPolicy; единый источник, нет второй реализации ───

describe('story-007 AC-4: requiredDice — единый источник покрытия ENTER_FACES; reducer не классифицирует', () => {
  test('состав rollPolicy совпадает с независимым оракулом на фикстурах (пустой стол/незачётные/Каменный/затопление)', () => {
    const fixtures: RunState[] = [
      fixture({ table: [] }), // пустой стол → вся рука dice_count
      fixture(), // 1,2,3,4,5 → незачётные 2,3,4
      fixture({ table: [die('d1', 1), die('d2', 5)] }), // все зачётные → каркасно пусто
      fixture({ table: [die('d1', 2), die('s', 3, { type: 'stone' }), die('d3', 4)] }), // Каменный исключён
      fixture({ table: [die('d1', 2), die('f', 3, { flooded: true }), die('d3', 4)] }), // затопленный исключён
      fixture({ phase: 'accepted' }), // вне фазы броска → пусто
      fixture({ phase: 'choice', table: [] }),
    ];
    for (const state of fixtures) {
      expect(rollPolicy(state).requiredDice).toEqual(oracleRequiredDice(state));
    }
  });

  test('пустой стол → рука размера dice_count; Каменный и затопленный никогда в покрытии', () => {
    const empty = rollPolicy(fixture({ table: [] }));
    expect(empty.requiredDice.length).toBe(registry.constants.dice_count);
    const withStone = fixture({ table: [die('s1', 2, { type: 'stone' }), die('d2', 3), die('f1', 4, { flooded: true })] });
    const policy = rollPolicy(withStone);
    expect(policy.requiredDice).toEqual(['d2']);
    expect(policy.requiredDice).not.toContain('s1');
    expect(policy.requiredDice).not.toContain('f1');
  });

  test('в reducer нет второй реализации классификации набора (единый источник — rollPolicy)', () => {
    // Gate покрытия ENTER_FACES подключает story-008 поверх rollPolicy; здесь
    // инвариант: reducer не содержит собственной классификации зачётности/состава.
    expect(hasSecondClassification(readFileSync(reducerPath, 'utf8'))).toBe(false);
    // rollPolicy экспортирует требуемый набор — единственный источник состава.
    const policySrc = readFileSync(policyPath, 'utf8');
    expect(policySrc).toContain('requiredDice');
    expect(policySrc).toContain('export function rollPolicy');
  });

  test('legalActions синхронен gate reducer (матрица фаза × тип × blank/сконфигурированный)', () => {
    // Каркасные окна POLICY_LEGAL_PHASES совпадают с LEGAL_PHASES reducer, а
    // state-gate INIT_RUN (пустая партия) — с validateInitRun (story-002 replay):
    // для канонического действия каждого типа легальность идентична reduce.
    const canonical: Record<ActionType, (state: RunState) => Parameters<typeof reduce>[1]> = {
      INIT_RUN: () => ({ type: 'INIT_RUN', players: 2, classes: ['knight', 'mage'], seed: 42, initiative: ['char-a', 'char-b'] }),
      ROLL: () => ({ type: 'ROLL' }),
      // Полный набор покрытия из rollPolicy(state) — gate story-008 принимает
      // ENTER_FACES только при точном совпадении с обязательным набором.
      ENTER_FACES: (state) => ({ type: 'ENTER_FACES', faces: Object.fromEntries(rollPolicy(state).requiredDice.map((id) => [id, 1])) }),
      EVALUATE_ROLL: () => ({ type: 'EVALUATE_ROLL' }),
      // Story-010 (turn-machine): ENTER_ENEMY_FACES имеет payload-гейт полного
      // состава (enemy.diceCount) — каноническое действие строится из battle
      // состояния (sync matrix legalActions ≡ reduce); battle=null — состава
      // нет, vacuous-приём каркасного окна (контракт 006).
      ENTER_ENEMY_FACES: (state) => ({
        type: 'ENTER_ENEMY_FACES',
        faces: state.battle === null
          ? { e1: 3 }
          : Object.fromEntries(Array.from({ length: state.battle.enemy.diceCount }, (_, i) => [`e-${i + 1}`, 3])),
      }),
      RECORD: () => ({ type: 'RECORD' }),
      REROLL: () => ({ type: 'REROLL' }),
      LOCK: () => ({ type: 'LOCK' }),
      GM_OVERRIDE: () => ({ type: 'GM_OVERRIDE', breakdown: [] }),
      ENCHANT: () => ({ type: 'ENCHANT', die: 'd1', enchant: 'burning' }),
      FISHING_ROD: () => ({ type: 'FISHING_ROD', target: 'd1', source: { index: 0 } }),
      CHEAT_FACE: () => ({ type: 'CHEAT_FACE', die: 'd1', face: 5 }),
      GUM_FACE: () => ({ type: 'GUM_FACE', die: 'd1', face: 1 }),
      USE_CONSUMABLE: () => ({ type: 'USE_CONSUMABLE', item: 'donut', target: 'char-a' }),
      CLOCK_REROLL: () => ({ type: 'CLOCK_REROLL' }),
      BLOOD_MAGIC_TARGET: () => ({ type: 'BLOOD_MAGIC_TARGET', target: 'char-a' }),
      NODE_ACTION: () => ({ type: 'NODE_ACTION', payload: { event: 'shop', params: {} } }),
      SET_AUTO_ROLLS: () => ({ type: 'SET_AUTO_ROLLS', enabled: false }),
      NEW_RUN: () => ({ type: 'NEW_RUN' }),
    };
    for (const type of ACTION_TYPES) {
      for (const phase of ALL_PHASES) {
        // Два варианта состояния: blank-state (партия пуста) и сконфигурированный
        // забег — покрывают state-gate INIT_RUN в обе стороны.
        for (const state of [makeState(phase), fixture({ phase })]) {
          const inLegal = legalActions(state).includes(type);
          const acceptedByReducer = reduce(state, canonical[type](state)).rejected === null;
          expect(inLegal, `${type} в фазе ${phase}, партия ${state.party.length}`).toBe(acceptedByReducer);
        }
      }
    }
  });

  test('мутация «вторая реализация в reducer, расходящаяся с rollPolicy» → скан консистентности падает', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-policy-reducer-mutant-'));
    try {
      const reducerSrc = readFileSync(reducerPath, 'utf8');
      expect(hasSecondClassification(reducerSrc)).toBe(false);
      // Мутант: reducer добавляет собственную классификацию граней (расходится
      // с rollPolicy) — скан второй реализации обязан сработать.
      const divergent = `${reducerSrc}\nfunction classifyFaces(table) { return table.filter((d) => d.face % 2 === 0).map((d) => d.id); }\n`;
      const mutantPath = join(dir, 'reducer-mutant.ts');
      writeFileSync(mutantPath, divergent, 'utf8');
      expect(hasSecondClassification(readFileSync(mutantPath, 'utf8'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(existsSync(dir)).toBe(false);
    // Реальный reducer по-прежнему без второй реализации.
    expect(hasSecondClassification(readFileSync(reducerPath, 'utf8'))).toBe(false);
  });
});
