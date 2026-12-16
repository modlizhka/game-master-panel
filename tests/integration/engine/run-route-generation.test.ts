import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { endTurnChain, reduce } from '../../../src/engine/src/core/reducer';
import { importRun, replay, serializeRun } from '../../../src/engine/src/core/replay';
import type { RunRecord } from '../../../src/engine/src/core/replay';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  GeneratedMap,
  MapNode,
  RunSkeleton,
  RunState,
} from '../../../src/engine/src/core/state';
import { derive, SPLIT_WORLD } from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { isTerminalBossNode, routeNodes, routeSuccessor, terminalNode } from '../../../src/engine/src/core/run';
import { registry } from '../../../src/engine/src/data/registry';
import type { Registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource } from '../../unit/engine/support/registry-hardcode-guard';
import { scanSource as scanIsolation } from '../../unit/engine/support/engine-isolation-scanner';

// Story-002 (run-floors-enemies): наполнение generateRun — скрытое содержимое
// узлов, порядок розыгрышей стадии A, успех после босса этажа 5 (RULES.md §8.1–§8.4,
// §9.4; ADR-0009 §1/§2 Accepted 2026-12-09; ADR-0010 C1 + версионный гейт; ADR-0002
// чистый reduce; ADR-0006 мировой поток; ADR-0008 числа/пулы только из реестра).
//
// Покрытие QA-кейсов story:
// - AC-1 скрытое содержимое (враг §8.2–§8.4 + заготовка сундука null; тип ивента
//   §9.4 + offer null; Алтарь/Костёр без врага; Босс — слот boss), revealed=false;
// - AC-2 каркас §8.1 — 5 этажей × 6 узлов в канонической последовательности;
// - AC-3 единственный легальный преемник узла — следующий по обходу (пропуск и
//   возврат в порядке §8.1 не представимы);
// - AC-4 успех = завершение боя ТОЛЬКО в терминальном узле (Босс этажа 5): флаг
//   `RunState.runComplete` шагом 6 endTurnChain + запись журнала; гибель на этом
//   же боссе — поражение (шаг 5), не успех;
// - AC-5 один seed → один контент; чтения скрытых узлов в произвольном порядке не
//   двигают RNG и не перегенерируют map;
// - AC-6 v1-запись отклоняется версионным гейтом (русская причина, 0 reduce), v2 —
//   serialize/import/replay и JSON round-trip без потерь.
//
// Оракул — НЕЗАВИСИМОЕ воспроизведение таблицы розыгрышей A1–A4 (ADR-0009 §2):
// derive(seed, SPLIT_WORLD) и nextInt по размерам упорядоченных пулов, обход —
// этажи 1→5, узлы слева направо. Списки ниже — ручная сверка с каноном (§8.1,
// §9.4 = порядок строк таблицы маппинга ADR-0009 §6), а НЕ импорт из генератора:
// иначе перестановка обхода не была бы поймана.
//
// Все проверки детерминированы (сиды 42/43, без Math.random/таймеров/DOM). Мутации
// продуктового исходника выполняются во временных копиях os.tmpdir с откатом
// (rmSync); закоммиченные файлы не изменяются.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const stageAPath = join(engineSrc, 'run', 'generate.ts');
const coreRunPath = join(engineSrc, 'core', 'run.ts');

/** Каркас §8.1 (design/RULES.md §8.1/§9.2: первый узел 1 этажа — Алтарь). */
const FLOOR_FIRST: readonly string[] = ['altar', 'battle', 'event', 'battle', 'campfire', 'boss'];
const FLOOR_COMMON: readonly string[] = ['event', 'battle', 'event', 'battle', 'campfire', 'boss'];

/** Пул A3 — порядок строк §9.4 / таблицы маппинга ADR-0009 §6. */
const EVENT_POOL: readonly string[] = ['shop', 'treasury', 'oracle', 'vagrant', 'market', 'camp'];

const SEED = 42;
const OTHER_SEED = 43;

/** Номера этажей — ключи реестра enemy_slots (ADR-0008), не литерал теста. */
const FLOORS: readonly number[] = Object.keys(registry.tables.enemy_slots).map(Number);

// ─── Фикстуры ───

function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

function initAction(seed: number = SEED): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['char-a'] };
}

/** Состояние после принятого INIT_RUN — единственный канал генерации (ADR-0010 C1). */
function started(seed: number = SEED): RunState {
  const t = reduce(blankState(), initAction(seed));
  if (t.rejected !== null) throw new Error(`Неожиданный reject: ${t.rejected}`);
  return t.state;
}

/** Бой фикстуры «уже выигран»: враг повергнут (hp ≤ 0) → §3.7 шаг 2 пропущен (R6). */
function finishedBattle(node: MapNode): BattleState {
  if (node.kind !== 'battle' && node.kind !== 'boss') {
    throw new Error('Фикстура боя строится только на боевом узле (§8.1)');
  }
  const enemy = node.content.enemy;
  return {
    enemy: { monster: enemy.monster, variant: enemy.variant, hp: 0, maxHp: enemy.maxHp, diceCount: enemy.diceCount },
    // Локация боя — из контента узла (ADR-0009 §4), не из второго источника.
    location: enemy.location,
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/** Терминальный узел маршрута фикстуры (Босс последнего этажа §8.1). */
function terminalId(state: RunState): string {
  const last = terminalNode(state.map);
  if (last === null) throw new Error('Фикстура: маршрут без терминального узла (§8.1)');
  return last.id;
}

/** Забег «стоим на узле nodeId, бой выигран» (продвижение маршрута — story-003/004). */
function battleEndFixture(state: RunState, nodeId: string): RunState {
  const node = routeNodes(state.map).find((n) => n.id === nodeId);
  if (node === undefined) throw new Error(`Узел ${nodeId} вне маршрута §8.1`);
  return { ...state, node: node.id, floor: node.floor, phase: 'choice', battle: finishedBattle(node) };
}

/** Типы узлов плоским порядком обхода §8.1. */
function flatKinds(map: GeneratedMap): string[] {
  return map.floors.flatMap((floor) => floor.map((node) => node.kind));
}

/** Все события журнала в порядке следования (segments + tail). */
function journalTypes(state: RunState): string[] {
  const out: string[] = [];
  for (const segment of state.journal.segments) for (const event of segment) out.push(event.type);
  for (const event of state.journal.tail) out.push(event.type);
  return out;
}

// ─── Оракул таблицы розыгрышей A1–A4 (ADR-0009 §2) ───

type ExpectedNode = {
  readonly id: string;
  readonly kind: string;
  readonly enemy?: {
    readonly monster: string;
    readonly variant: string;
    readonly location: string;
    readonly maxHp: number;
    readonly diceCount: number;
  };
  readonly event?: string;
  // Стадия B1 (ADR-0009 §2): опции алтаря, разыгранные после обхода A в том же
  // мировом потоке; undefined — узел не алтарь.
  readonly options?: readonly (string | null)[];
};

/** Упорядоченные пулы категорий алтаря по реестру items (B1: artifact→consumable→die). */
function altarCategoryPools(): readonly (readonly string[])[] {
  return (['artifact', 'consumable', 'die'] as const).map((category) =>
    (Object.entries(registry.items) as readonly [string, { category: string }][])
      .filter(([, def]) => def.category === category)
      .map(([id]) => id),
  );
}

/**
 * Оракул A→B1: стадия A (oracleStageA), затем обход §8.1 и три nextInt на
 * алтарь (ADR-0009 §2/B1: индекс опции = категория; пустой пул → null без
 * розыгрыша). Независимая реализация — общий код с fillRunContent только в
 * структуре протокола, не в вызове.
 */
function oracleRun(seed: number): { readonly floors: readonly (readonly ExpectedNode[])[]; readonly world: RngState } {
  const stageA = oracleStageA(seed);
  let world = stageA.world;
  const pools = altarCategoryPools();
  const floors = stageA.floors.map((floor) =>
    floor.map((node): ExpectedNode => {
      if (node.kind !== 'altar') {
        return node;
      }
      const options = pools.map((pool) => {
        if (pool.length === 0) {
          return null;
        }
        const draw = nextInt(world, pool.length);
        world = draw.stream;
        return pool[draw.value];
      });
      return { ...node, options };
    }),
  );
  return { floors, world };
}

/**
 * Независимое воспроизведение стадии A: боевой узел — три nextInt (монстр →
 * разновидность → локация), ивент-узел — один nextInt по пулу §9.4, Алтарь/Костёр —
 * ноль розыгрышей. maxHp/diceCount — вывод из таблиц реестра (розыгрышей нет):
 * hp0 = enemy_slots[floor][slot].hp, × hp_multiply и ÷ номер этажа при
 * hp_divide_by_floor (§8.3, ADR-0009 §2).
 */
function oracleStageA(seed: number): { readonly floors: readonly (readonly ExpectedNode[])[]; readonly world: RngState } {
  const worldSeed = derive(seed, SPLIT_WORLD);
  let world: RngState = { seed: worldSeed, state: worldSeed };
  const pools = registry.generation.pools;
  const floors = FLOORS.map((floor, floorIndex) => {
    const kinds = floorIndex === 0 ? FLOOR_FIRST : FLOOR_COMMON;
    let battlesSeen = 0;
    return kinds.map((kind, nodeIndex): ExpectedNode => {
      const id = `node-${String(floor)}-${String(nodeIndex)}`;
      if (kind === 'battle' || kind === 'boss') {
        const monsterDraw = nextInt(world, pools.monsters.length);
        world = monsterDraw.stream;
        const variantDraw = nextInt(world, pools.enemy_variants.length);
        world = variantDraw.stream;
        const locationDraw = nextInt(world, pools.locations.length);
        world = locationDraw.stream;
        const variant = pools.enemy_variants[variantDraw.value].id;
        const slot = kind === 'boss' ? 'boss' : battlesSeen === 0 ? 'fight1' : 'fight2';
        if (kind === 'battle') battlesSeen += 1;
        const row = registry.tables.enemy_slots[floor][slot];
        const modifier = registry.generation.tables.enemy_variant_modifiers.find((e) => e.id === variant);
        const multiplied = row.hp * (modifier?.hp_multiply ?? 1);
        const maxHp = modifier !== undefined && modifier.hp_divide_by_floor ? multiplied / floor : multiplied;
        return {
          id,
          kind,
          enemy: {
            monster: pools.monsters[monsterDraw.value].id,
            variant,
            location: pools.locations[locationDraw.value].id,
            maxHp,
            diceCount: row.dice,
          },
        };
      }
      if (kind === 'event') {
        const draw = nextInt(world, EVENT_POOL.length);
        world = draw.stream;
        return { id, kind, event: EVENT_POOL[draw.value] };
      }
      return { id, kind };
    });
  });
  return { floors, world };
}

/** Сверка маршрута состояния с оракулом A1–A4 (контент + позиция мирового потока). */
function expectMatchesOracle(map: GeneratedMap, expected: readonly (readonly ExpectedNode[])[]): void {
  expect(map.floors.length).toBe(expected.length);
  for (let f = 0; f < expected.length; f += 1) {
    expect(map.floors[f].map((n) => n.kind)).toEqual([...expected[f].map((n) => n.kind)]);
    for (let n = 0; n < expected[f].length; n += 1) {
      const node = map.floors[f][n];
      const exp = expected[f][n];
      expect(node.id).toBe(exp.id);
      if (exp.enemy !== undefined) {
        if (node.kind !== 'battle' && node.kind !== 'boss') throw new Error(`Ожидался боевой узел ${exp.id}`);
        expect(node.content.enemy).toEqual(exp.enemy);
      }
      if (exp.event !== undefined) {
        if (node.kind !== 'event') throw new Error(`Ожидался ивент-узел ${exp.id}`);
        expect(node.content.event.event).toBe(exp.event);
      }
      // B1 проверяется только на финальной карте (скелет-касты мутантов без content).
      if (exp.options !== undefined && node.kind === 'altar') {
        expect(node.content.altar.options).toEqual(exp.options);
      }
    }
  }
}

/** Инвариант схемы AC-1: у КАЖДОГО узла есть сериализуемый обязательный `content`. */
function assertNodeContent(map: GeneratedMap): void {
  const nodes = map.floors.flatMap((floor) => [...floor]);
  expect(nodes.length).toBeGreaterThan(0);
  for (const node of nodes) {
    expect(Object.hasOwn(node, 'content'), `узел ${node.id} без content`).toBe(true);
    expect(node.content, `content узла ${node.id}`).toBeTypeOf('object');
    // Скелет стадии A (pending-маркер награды) в RunState.map не попадает (§1).
    expect(JSON.stringify(node.content)).not.toContain('pending');
  }
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type StageAModule = {
  generateRun: (seed: number, reg: Registry) => { skeleton: RunSkeleton; world: RngState };
  pendingGeneratedMap: (skeleton: RunSkeleton) => GeneratedMap;
};

const MUTANT_DEPS = [
  ['rng', 'core/rng.ts'],
  ['journal', 'core/journal.ts'],
  ['registry', 'data/registry.ts'],
  ['state', 'core/state.ts'],
  ['rng-draws', 'core/rng-draws.ts'],
  ['core-run', 'core/run.ts'],
  ['generate-enemy', 'run/generate-enemy.ts'],
  ['run-generate', 'run/generate.ts'],
] as const;

const MUTANT_REWRITES = [
  ["from './rng'", "from './rng.mjs'"],
  ["from './journal'", "from './journal.mjs'"],
  ["from './state'", "from './state.mjs'"],
  ["from './rng-draws'", "from './rng-draws.mjs'"],
  ["from './run'", "from './core-run.mjs'"],
  ["from '../core/rng'", "from './rng.mjs'"],
  ["from '../core/state'", "from './state.mjs'"],
  ["from '../core/rng-draws'", "from './rng-draws.mjs'"],
  ["from '../core/run'", "from './core-run.mjs'"],
  ["from './generate-enemy'", "from './generate-enemy.mjs'"],
  ["from '../data/registry'", "from './registry.mjs'"],
] as const;

/**
 * Загружает копию продуктового модуля стадии A (run/generate.ts или core/run.ts)
 * с транзитивными зависимостями во временном каталоге; мутация применяется к
 * целевому файлу ДО стирания типов, поэтому якоря — из TypeScript-исходника.
 * Мутация обязана найтись в исходнике. Откат — rmSync; продукт не изменяется.
 */
async function loadStageAMutant(
  target: 'run/generate.ts' | 'core/run.ts',
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: StageAModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-run002-mutant-'));
  try {
    for (const [name, rel] of MUTANT_DEPS) {
      let source = readFileSync(join(engineSrc, rel), 'utf8');
      for (const { from, to } of replacements) {
        if (rel !== target) continue;
        if (!source.includes(from)) throw new Error(`Мутация не найдена в ${target}: ${from}`);
        source = source.replace(from, to);
      }
      for (const [from, to] of MUTANT_REWRITES) source = source.replaceAll(from, to);
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(source, { mode: 'strip' }), 'utf8');
    }
    const entry = target === 'run/generate.ts' ? 'run-generate' : 'core-run';
    const file = join(dir, `${entry}.mjs`);
    // Исключение ts-no-dynamic-import: спецификатор выбирается во время исполнения
    // (временный каталог мутанта), статический импорт невозможен (конвенция
    // golden_run/init_run харнессов).
    const mod = (await import(pathToFileURL(file).href)) as StageAModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Только код: строки комментариев (шапки цитируют канон/ADR и старые имена) в
 * статических проверках продукта не участвуют — иначе упоминание удалённого
 * pre-roll в шапке считалось бы вызовом. */
function codeOnly(source: string): string {
  return source
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join('\n');
}

/** Ассертируемый предикат «проверка падает» (мутант обязан делать её красной). */
function isRed(assertion: () => void): boolean {
  try {
    assertion();
    return false;
  } catch {
    return true;
  }
}

// ─── AC-1/AC-2: скрытое содержимое узлов + каркас §8.1 ───

describe('story-002 AC-1/AC-2: содержимое узлов в MapNode, каркас §8.1, скрытость', () => {
  test('каркас §8.1: 5 этажей × 6 узлов канонической последовательности, ids по позиции, узлы скрыты', () => {
    const state = started(SEED);
    const kindsPerFloor = state.map.floors.map((floor) => floor.map((n) => n.kind));
    expect(kindsPerFloor.length).toBe(FLOORS.length);
    expect(kindsPerFloor[0]).toEqual(FLOOR_FIRST);
    for (let f = 1; f < kindsPerFloor.length; f += 1) {
      expect(kindsPerFloor[f]).toEqual(FLOOR_COMMON);
    }
    for (let f = 0; f < kindsPerFloor.length; f += 1) {
      expect(state.map.floors[f].map((n) => n.floor)).toEqual(Array(FLOOR_FIRST.length).fill(FLOORS[f]));
      expect(state.map.floors[f].map((n) => n.id)).toEqual(state.map.floors[f].map((_, i) => `node-${String(FLOORS[f])}-${String(i)}`));
    }
    const nodes = routeNodes(state.map);
    expect(nodes.length).toBe(FLOORS.length * FLOOR_FIRST.length);
    for (const node of nodes) {
      // Поле видимости карты ≠ наличие данных (§8.1, ADR-0009 §1).
      expect(node.revealed).toBe(false);
    }
    // Позиция забега — первый узел (Алтарь §9.2), фаза 'altar', успех не достигнут.
    expect(nodes[0].kind).toBe('altar');
    expect(state.node).toBe(nodes[0].id);
    expect(state.phase).toBe('altar');
    expect(state.version).toBe(RUN_STATE_VERSION);
    expect(state.runComplete).toBe(false);
  });

  test('AC-1: боевой узел — враг §8.2–§8.4 + сундук-null; ивент — вид §9.4 + offer-null; Алтарь/Костёр без врага', () => {
    const state = started(SEED);
    assertNodeContent(state.map);
    const pools = registry.generation.pools;
    const monsterIds = pools.monsters.map((m) => m.id);
    const variantIds = pools.enemy_variants.map((v) => v.id);
    const locationIds = pools.locations.map((l) => l.id);
    let battles = 0;
    let events = 0;
    for (const node of routeNodes(state.map)) {
      if (node.kind === 'battle' || node.kind === 'boss') {
        battles += 1;
        const enemy = node.content.enemy;
        expect(monsterIds).toContain(enemy.monster);
        expect(variantIds).toContain(enemy.variant);
        expect(locationIds).toContain(enemy.location);
        expect(enemy.maxHp > 0 && Number.isFinite(enemy.maxHp)).toBe(true);
        expect(enemy.diceCount > 0 && Number.isInteger(enemy.diceCount)).toBe(true);
        // Награда узла — заготовка до стадии B (rewards-001): сериализуемо null.
        expect(node.content.chest).toBeNull();
        expect(Object.hasOwn(node.content, 'chest')).toBe(true);
      } else if (node.kind === 'event') {
        events += 1;
        expect(EVENT_POOL).toContain(node.content.event.event);
        expect(node.content.event.offer).toBeNull();
        expect(Object.hasOwn(node.content.event, 'offer')).toBe(true);
      } else if (node.kind === 'altar') {
        // Стадия B1 (ADR-0009 §2, RULES §9.2): опции разыграны; индекс = категория.
        const pools = altarCategoryPools();
        expect(pools[0]).toContain(node.content.altar.options[0]);
        expect(pools[1]).toContain(node.content.altar.options[1]);
        expect(pools[2]).toContain(node.content.altar.options[2]);
      } else {
        expect(node.content.campfire).toBe(true);
      }
    }
    expect(battles).toBe(FLOORS.length * 3); // Бой×2 + Босс на каждый этаж
    expect(events).toBe(flatKinds(state.map).filter((k) => k === 'event').length);
    expect(events).toBe(FLOORS.length * 2 - 1); // 1 + 2×(этажи−1)
  });

  test('AC-1: слоты §8.1 — fight1/fight2/boss, атака и базовый HP из enemy_slots', () => {
    const state = started(SEED);
    for (let f = 0; f < state.map.floors.length; f += 1) {
      const floor = FLOORS[f];
      const rows = registry.tables.enemy_slots[floor];
      const battlesOnFloor = state.map.floors[f].filter((n) => n.kind === 'battle');
      const bossOnFloor = state.map.floors[f].filter((n) => n.kind === 'boss');
      expect(battlesOnFloor.length).toBe(2);
      expect(bossOnFloor.length).toBe(1);
      expect(battlesOnFloor[0].content.enemy.diceCount).toBe(rows.fight1.dice);
      expect(battlesOnFloor[1].content.enemy.diceCount).toBe(rows.fight2.dice);
      expect(bossOnFloor[0].content.enemy.diceCount).toBe(rows.boss.dice);
      // hp0 ряда §8.2 с модификатором разновидности §8.3 (дробное без округления).
      const variant = registry.generation.tables.enemy_variant_modifiers.find(
        (e) => e.id === bossOnFloor[0].content.enemy.variant,
      );
      const expectedBossHp = variant === undefined
        ? rows.boss.hp
        : variant.hp_divide_by_floor
          ? (rows.boss.hp * variant.hp_multiply) / floor
          : rows.boss.hp * variant.hp_multiply;
      expect(bossOnFloor[0].content.enemy.maxHp).toBe(expectedBossHp);
    }
  });
});

// ─── AC-5: сид-воспроизводимость и оракул порядка розыгрышей A1–A4 ───

describe('story-002 AC-5: один seed → один контент; порядок draw A1–A4 зафиксирован', () => {
  test('контент и итог мирового потока = независимое воспроизведение таблицы A1–A4', () => {
    const state = started(SEED);
    const expected = oracleRun(SEED);
    expectMatchesOracle(state.map, expected.floors);
    // Позиция мирового потока после стадий A+B1 совпадает с оракулом: ни
    // лишнего розыгрыша (pre-roll каркаса удалён), ни недостающего (A2/A3/B1).
    expect(state.rng.world).toEqual(expected.world);
    expect(state.rng.world.seed).toBe(derive(SEED, SPLIT_WORLD));
    // Поток бросков игрока генерацией не тронут (ADR-0006).
    expect(state.rng.playerRolls.state).toBe(state.rng.playerRolls.seed);
  });

  test('два прогона одного сида → идентичные map, мировой поток и хеш-цепочка журнала', () => {
    const a = started(SEED);
    const b = started(SEED);
    expect(a.map).toEqual(b.map);
    expect(JSON.stringify(a.map)).toBe(JSON.stringify(b.map));
    expect(a.rng.world).toEqual(b.rng.world);
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.node).toBe(b.node);
  });

  test('другой сид — тот же каркас §8.1, иной контент и иной мировой поток', () => {
    const a = started(SEED);
    const b = started(OTHER_SEED);
    expect(flatKinds(b.map)).toEqual(flatKinds(a.map));
    expect(a.rng.world.state).not.toBe(b.rng.world.state);
    expect(JSON.stringify(b.map)).not.toBe(JSON.stringify(a.map));
    expectMatchesOracle(b.map, oracleRun(OTHER_SEED).floors);
  });

  test('чтения скрытых узлов в произвольном порядке не двигают RNG и не перегенерируют map', () => {
    const state = started(SEED);
    const mapBefore = state.map;
    const worldBefore = state.rng.world;
    const hashBefore = state.journal.hash;
    const nodes = routeNodes(state.map);
    // «Перемешанный» порядок просмотров: обратный обход + доступ по кратности.
    const order = nodes.map((_, i) => nodes[nodes.length - 1 - i]);
    for (const node of order) {
      if (node.kind === 'battle' || node.kind === 'boss') void node.content.enemy.monster;
      else if (node.kind === 'event') void node.content.event.event;
      else if (node.kind === 'altar') void node.content.altar.options.length;
      else void node.content.campfire;
      // Повторный просмотр того же узла — те же ссылки/данные (нет перегенерации).
      expect(state.map).toBe(mapBefore);
    }
    expect(state.rng.world).toBe(worldBefore);
    expect(state.journal.hash).toBe(hashBefore);
    // Прогон с другим порядком чтений совпадает побитово (AC-5 edge).
    expect(JSON.stringify(started(SEED).map)).toBe(JSON.stringify(mapBefore));
  });
});

// ─── AC-3: единственный канонический преемник узла ───

describe('story-002 AC-3: порядок маршрута — только следующий канонический узел', () => {
  test('routeSuccessor даёт ровно следующий узел обхода §8.1; после последнего — null', () => {
    const state = started(SEED);
    const order = routeNodes(state.map);
    expect(order.length).toBe(FLOORS.length * FLOOR_FIRST.length);
    expect(new Set(order.map((n) => n.id)).size).toBe(order.length);
    for (let i = 0; i < order.length; i += 1) {
      const next = routeSuccessor(state.map, order[i].id);
      if (i === order.length - 1) {
        expect(next).toBeNull();
        continue;
      }
      // Тот же объект состояния — продвижение не перегенерирует узел.
      expect(next).toBe(order[i + 1]);
      // Пропуск: «следующий через один» преемником не является.
      if (i < order.length - 2) expect(routeSuccessor(state.map, order[i].id)?.id).not.toBe(order[i + 2].id);
    }
    // Возврат: у предшественника преемник — текущий узел, обратно не идёт.
    expect(routeSuccessor(state.map, order[0].id)?.id).toBe(order[1].id);
    expect(routeSuccessor(state.map, order[1].id)?.id).toBe(order[2].id);
    // Межэтажный переход: последний узел этажа → первый узел следующего этажа.
    for (let f = 0; f < state.map.floors.length - 1; f += 1) {
      const floor = state.map.floors[f];
      expect(routeSuccessor(state.map, floor[floor.length - 1].id)).toBe(state.map.floors[f + 1][0]);
    }
    // Узел вне маршрута (пропуск/несуществующий) преемника не имеет.
    expect(routeSuccessor(state.map, 'node-9-9')).toBeNull();
    expect(terminalNode(state.map)?.id).toBe(order[order.length - 1].id);
  });
});

// ─── AC-4: успех только после босса этажа 5 ───

describe('story-002 AC-4: успех после босса 5 этажа наблюдаем (флаг runComplete)', () => {
  test('шаг 6 endTurnChain в терминальном узле: runComplete=true + запись журнала, RNG/map не тронуты', () => {
    const state = started(SEED);
    const last = terminalNode(state.map);
    expect(last).not.toBeNull();
    expect(last?.kind).toBe('boss');
    expect(last?.floor).toBe(FLOORS[FLOORS.length - 1]);
    expect(isTerminalBossNode(state)).toBe(false); // позиция — Алтарь этажа 1
    const chain = endTurnChain(battleEndFixture(state, terminalId(state)));
    expect(chain.battleEnded).toBe(true);
    expect(chain.lost).toBe(false);
    expect(chain.state.runComplete).toBe(true);
    // Успех наблюдем и в журнале (хеш-цепочка расходится с прогоном без успеха).
    expect(journalTypes(chain.state)).toContain('run-complete');
    expect(chain.state.journal.hash).not.toBe(state.journal.hash);
    // Карта/мир не изменены: успех — флаговая ветка, не перегенерация (AC-1/AC-5).
    expect(chain.state.map).toBe(state.map);
    expect(chain.state.rng.world).toBe(state.rng.world);
  });

  test('завершение боя до последнего босса успеха не даёт (исчерпывающе по маршруту)', () => {
    const state = started(SEED);
    const lastId = terminalId(state);
    let checkedBattles = 0;
    for (const node of routeNodes(state.map)) {
      if (node.id === lastId) continue;
      expect(isTerminalBossNode({ ...state, node: node.id }), `узел ${node.id} не терминальный`).toBe(false);
      if (node.kind !== 'battle' && node.kind !== 'boss') continue;
      checkedBattles += 1;
      const chain = endTurnChain(battleEndFixture(state, node.id));
      expect(chain.battleEnded, `бой в ${node.id} завершён`).toBe(true);
      expect(chain.state.runComplete, `успех до последнего босса (${node.id})`).toBe(false);
      expect(journalTypes(chain.state)).not.toContain('run-complete');
    }
    expect(checkedBattles).toBe(FLOORS.length * 3 - 1); // все бои, кроме терминального
    expect(isTerminalBossNode({ ...state, node: lastId })).toBe(true);
  });

  test('гибель партии на боссе 5 — поражение шагом 5 (§5.4), не успех', () => {
    const state = started(SEED);
    const dead: RunState = {
      ...battleEndFixture(state, terminalId(state)),
      party: state.party.map((c) => ({ ...c, hp: 0 })),
    };
    const chain = endTurnChain(dead);
    expect(chain.lost).toBe(true);
    expect(chain.state.phase).toBe('lost');
    expect(chain.state.runComplete).toBe(false);
    expect(journalTypes(chain.state)).not.toContain('run-complete');
  });

  test('NEW_RUN сбрасывает терминальный флаг (контур v2, ADR-0010)', () => {
    const state = started(SEED);
    const won: RunState = {
      ...endTurnChain(battleEndFixture(state, terminalId(state))).state,
      phase: 'lost',
    };
    expect(won.runComplete).toBe(true);
    const t = reduce(won, { type: 'NEW_RUN' });
    expect(t.rejected).toBeNull();
    expect(t.state.runComplete).toBe(false);
    expect(t.state.map).toEqual(blankState().map);
  });
});

// ─── AC-6: версионный гейт v1 и сериализуемость v2 ───

describe('story-002 AC-6: RUN_STATE_VERSION 2, отказ v1, round-trip v2', () => {
  test('миграция схемы: версия 2; v1-запись отклоняется версионным гейтом (0 reduce)', () => {
    expect(RUN_STATE_VERSION).toBe(2);
    expect(blankState().version).toBe(RUN_STATE_VERSION);
    // Версионный гейт createInitialState (ADR-0010): v1 не создаётся.
    const v1 = createInitialState(1);
    expect(v1.ok).toBe(false);
    if (v1.ok) throw new Error('v1 должен отклоняться');
    expect(v1.reason.length).toBeGreaterThan(0);
    expect(/[а-яё]/.test(v1.reason)).toBe(true);

    // Replay v1-записи: отказ ДО проигрывания, русская причина, reduce не вызван
    // (журнал финала пуст — ни одного принятого действия, в т.ч. INIT_RUN).
    const record = { version: 1, seed: SEED, actions: [initAction(SEED)] } as RunRecord;
    const result = replay(record);
    expect(result.ok).toBe(false);
    expect((result.error ?? '').length).toBeGreaterThan(0);
    expect(/[а-яё]/.test(result.error ?? '')).toBe(true);
    expect(result.final.journal.length).toBe(0);
    expect(result.final.version).toBe(RUN_STATE_VERSION);
    // Контент не достраивается: v1-запись не играется ни в каком виде.
    expect(result.final.map.floors).toEqual([]);
  });

  test('v2: serializeRun → importRun → replay даёт тот же map с контентом (без потерь)', () => {
    const state = started(SEED);
    const record = serializeRun(state, [initAction(SEED)]);
    expect(record.version).toBe(RUN_STATE_VERSION);
    const reimported = importRun(JSON.stringify(record));
    expect(reimported).toEqual(record);
    const played = replay(reimported);
    expect(played.ok).toBe(true);
    expect(played.final).toEqual(state);
    expect(JSON.stringify(played.final.map)).toBe(JSON.stringify(state.map));
  });

  test('JSON round-trip карты: content сохраняется, undefined/Date/функций нет', () => {
    const state = started(SEED);
    const roundTrip = JSON.parse(JSON.stringify(state.map)) as GeneratedMap;
    expect(roundTrip).toEqual(state.map);
    assertNodeContent(state.map);
    const raw = JSON.parse(JSON.stringify(state.map)) as { floors: Array<Array<Record<string, unknown>>> };
    for (const floor of raw.floors) {
      for (const node of floor) {
        expect(typeof node.id).toBe('string');
        expect(typeof node.floor).toBe('number');
        expect(typeof node.revealed).toBe('boolean');
        expect(node.content).toBeTypeOf('object');
      }
    }
  });

  test('INIT_RUN не мутирует вход: два reduce от одного blank-state равны, вход не изменён', () => {
    const blank = blankState();
    const snapshot = JSON.stringify(blank);
    const first = reduce(blank, initAction(SEED)).state;
    const second = reduce(blank, initAction(OTHER_SEED)).state;
    expect(JSON.stringify(blank)).toBe(snapshot);
    expect(first.map).not.toBe(second.map);
    expect(JSON.stringify(reduce(blankState(), initAction(SEED)).state.map)).toBe(JSON.stringify(first.map));
  });
});

// ─── Чистота стадии A и guardrail бюджета (ADR-0001/0008, control-manifest) ───

describe('story-002: чистота стадии A и бюджет INIT_RUN', () => {
  test('run/generate.ts и core/run.ts — 0 нарушений изоляции (ADR-0001) и хардкода (ADR-0008)', () => {
    const stageASrc = readFileSync(stageAPath, 'utf8');
    const coreRunSrc = readFileSync(coreRunPath, 'utf8');
    expect(scanIsolation(stageASrc, 'run/generate.ts')).toEqual([]);
    expect(scanIsolation(coreRunSrc, 'core/run.ts')).toEqual([]);
    const gameValues = collectGameValues(join(repoRoot, 'design', 'registry', 'entities.yaml'));
    expect(scanSource(stageASrc, 'src/engine/src/run/generate.ts', gameValues)).toEqual([]);
    expect(scanSource(coreRunSrc, 'src/engine/src/core/run.ts', gameValues)).toEqual([]);
    // Стадия A не знает про награды: импорта engine/rewards нет (ADR-0009 §5).
    expect(codeOnly(stageASrc)).not.toMatch(/rewards\/generate|fillRunContent/);
    // Предыстория: pre-roll каркаса (`nextInt(world, dice_count)`) удалён чистым
    // cut-over — в коде генерации ни обращения к потоку д6, ни константы (ADR-0009 §2).
    expect(codeOnly(coreRunSrc)).not.toMatch(/nextInt|dice_count/);
    expect(codeOnly(stageASrc)).not.toMatch(/dice_count/);
  });

  test('INIT_RUN ≤ 5 мс (guardrail control-manifest: 5 этажей × 6 узлов)', () => {
    const timings: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now();
      started(SEED + i);
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    expect(timings[Math.floor(timings.length / 2)]).toBeLessThan(5);
  });
});

// ─── Мутационная чувствительность протокола и схемы ───

describe('story-002: мутации протокола A1–A4 и обязательности content красные', () => {
  test('мутация «pre-roll возвращён» (лишний розыгрыш на боевой узел) → оракул красный', async () => {
    const baseline = oracleStageA(SEED);
    const full = oracleRun(SEED);
    const real = started(SEED);
    expectMatchesOracle(real.map, baseline.floors);
    const { mod, cleanup } = await loadStageAMutant('run/generate.ts', [
      {
        from: '        const slot = enemySlotFor(kinds, nodeIndex, kind);',
        to: "        world = drawIndex(world, reg.generation.pools.monsters, 'pre-roll').stream;\n        const slot = enemySlotFor(kinds, nodeIndex, kind);",
      },
    ]);
    try {
      const mutated = mod.generateRun(SEED, registry);
      const mutatedMap = mutated.skeleton as unknown as GeneratedMap;
      expect(mutated.world.state).not.toBe(real.rng.world.state);
      expect(isRed(() => expect(mutated.world).toEqual(baseline.world))).toBe(true);
      expect(isRed(() => expectMatchesOracle(mutatedMap, baseline.floors))).toBe(true);
    } finally {
      cleanup();
    }
    // Откат: продукт снова совпадает с оракулом (мутация жила только в tmp-копии).
    expect(started(SEED).rng.world).toEqual(full.world);
  });

  test('мутация «перестановка обхода узлов» (сортировка kinds вместо §8.1) → оракул красный', async () => {
    const baseline = oracleStageA(SEED);
    const full = oracleRun(SEED);
    const real = started(SEED);
    const { mod, cleanup } = await loadStageAMutant('run/generate.ts', [
      {
        from: '    return kinds.map((kind, nodeIndex): SkeletonNode => {',
        to: '    return [...kinds].sort().map((kind, nodeIndex): SkeletonNode => {',
      },
    ]);
    try {
      const mutated = mod.generateRun(SEED, registry);
      const mutatedMap = mutated.skeleton as unknown as GeneratedMap;
      // Число розыгрышей на этаж то же, но ПРИСВАИВАНИЕ значений узлам иное:
      // ловится именно оракул содержимого, а не позиция потока (все пулы §8.2–§8.4
      // размера 6 → bound одинаков). Порядок обхода — контракт, а не побочный эффект.
      expect(mutated.world.state).toBe(baseline.world.state);
      expect(mutated.skeleton.floors[0].map((n) => n.kind)).not.toEqual(FLOOR_FIRST);
      expect(isRed(() => expectMatchesOracle(mutatedMap, baseline.floors))).toBe(true);
    } finally {
      cleanup();
    }
    expect(started(SEED).rng.world).toEqual(full.world);
  });

  test('мутация «A3 без розыгрыша» (тип ивента фиксирован) → контент и событий красный', async () => {
    const baseline = oracleStageA(SEED);
    const full = oracleRun(SEED);
    const { mod, cleanup } = await loadStageAMutant('run/generate.ts', [
      {
        from: "        const draw = drawIndex(world, GENERATED_EVENT_KINDS, 'GENERATED_EVENT_KINDS (§9.4)');",
        to: '        const draw = { value: 0, stream: world };',
      },
    ]);
    try {
      const mutated = mod.generateRun(SEED, registry);
      const events = mutated.skeleton.floors.flatMap((f) => [...f]).filter((n) => n.kind === 'event');
      expect(events.length).toBeGreaterThan(0);
      // Все ивенты сколлапсированы в первый вид пула → последовательность нарушена.
      expect(events.every((n) => n.kind === 'event' && n.content.event === EVENT_POOL[0])).toBe(true);
      expect(mutated.world.state).not.toBe(baseline.world.state);
      expect(isRed(() => expectMatchesOracle(mutated.skeleton as unknown as GeneratedMap, baseline.floors))).toBe(true);
    } finally {
      cleanup();
    }
    expectMatchesOracle(started(SEED).map, full.floors);
  });

  test('мутация «content необязателен» (боевой узел без контента) → структурный ассерт AC-1 красный', async () => {
    const skeleton = {
      floors: [[{
        id: 'node-1-1',
        floor: 1,
        revealed: false,
        kind: 'battle',
        content: { enemy: { monster: 'cobra', variant: 'spiky_variant', location: 'swamp', maxHp: 300, diceCount: 3 } },
      }]],
    } as unknown as RunSkeleton;
    const real = await loadStageAMutant('core/run.ts', []);
    try {
      const produced = real.mod.pendingGeneratedMap(skeleton);
      expect(produced.floors[0][0].kind).toBe('battle');
      expect(isRed(() => assertNodeContent(produced))).toBe(false); // продукт зелёный
    } finally {
      real.cleanup();
    }
    const mutated = await loadStageAMutant('core/run.ts', [
      {
        from: "      return { ...base, kind: 'battle', content: { enemy: node.content.enemy, chest: null } };",
        to: "      return { ...base, kind: 'battle' };",
      },
    ]);
    try {
      const dropped = mutated.mod.pendingGeneratedMap(skeleton);
      expect(Object.hasOwn(dropped.floors[0][0], 'content')).toBe(false);
      expect(isRed(() => assertNodeContent(dropped))).toBe(true);
    } finally {
      mutated.cleanup();
    }
    // Откат: продукт по-прежнему эмитит обязательный content.
    assertNodeContent(started(SEED).map);
  });
});
