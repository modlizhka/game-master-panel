import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { generateEnemy } from '../../../src/engine/src/run/generate-enemy';
import type { EnemySlot } from '../../../src/engine/src/run/generate-enemy';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { derive, SPLIT_WORLD, step } from '../../../src/engine/src/core/rng';
import type { RngState } from '../../../src/engine/src/core/rng';
import type { EnemyState, EnemyVariantId, LocationId, MonsterId } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { Registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-001 (run-floors-enemies): seeded-генерация содержимого боевого узла —
// монстр / разновидность / локация + итоговые maxHp/diceCount (RULES.md §8.2–§8.4;
// ADR-0009 Accepted 2026-12-09, стадия A, шаги A1–A2; ADR-0006 мировой поток;
// ADR-0008 вариант A — пулы и числа только из реестра).
//
// Канон проверок:
// - AC-1 выборы только из канонических списков §8.2–§8.4, независимы;
// - AC-2 HP/атака = tables.enemy_slots[floor][slot], нежить = tables.monsters.undead;
// - AC-3 разновидности: Бронированный ×2, Избитый ÷ этаж (дробное без округления),
//   прочие maxHp не меняют (фаза боя — story-005);
// - AC-4 один (seed, позиция) → один враг; порядок просмотра поток не двигает;
// - AC-5 перечни адресуются реестром (generation.pools.*), в engine/run литеральных
//   списков нет, CI-сверка registry_tables_sync проходит.
//
// Все проверки детерминированы (фикстуры, без Math.random/таймеров/DOM). Мутации
// продуктового исходника выполняются во временных копиях os.tmpdir с откатом
// (rmSync) и ассертом отсутствия остатков; закоммиченные файлы не изменяются.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const generateEnemyPath = join(engineSrc, 'run', 'generate-enemy.ts');

/** Позиции боевых узлов канона: этажи из ключей enemy_slots, слоты — его поля. */
const FLOORS: readonly number[] = Object.keys(registry.tables.enemy_slots).map(Number).sort((a, b) => a - b);
/** Слоты боевого узла §8.2 — ключи строки enemy_slots (из реестра, не литерал). */
const SLOTS: readonly EnemySlot[] = Object.keys(registry.tables.enemy_slots[1]).sort() as EnemySlot[];
const SEEDS: readonly number[] = Array.from({ length: 60 }, (_, index) => index + 1);

/** Мировой поток сида (ADR-0006: derive(seed, SPLIT_WORLD) — как в generateRun). */
function worldOf(seed: number): RngState {
  const worldSeed = derive(seed, SPLIT_WORLD);
  return { seed: worldSeed, state: worldSeed };
}

/** Типы записей пулов артефакта (writable-клон для фикстур). */
interface PoolRow {
  id: string;
  [key: string]: unknown;
}

/**
 * Writable-представление Registry для фикстур: продуктивный тип глубокий
 * readonly (ADR-0008), правки допустимы только во временной копии реестра.
 */
type MutableRegistry = {
  constants: Record<string, number>;
  tables: { enemy_slots: Record<number, Record<string, { hp: number; dice: number }>> };
  generation: {
    pools: { monsters: PoolRow[]; enemy_variants: PoolRow[]; locations: PoolRow[] };
    tables: { enemy_variant_modifiers: PoolRow[] };
  };
};

/** Клон реестра в writable-представлении (readonly снимается приведением). */
function cloneRegistry(): MutableRegistry {
  return structuredClone(registry) as unknown as MutableRegistry;
}

/** Опции фикстурного реестра (ADR-0009: инъекция reg вместо модульного импорта). */
interface FixtureOptions {
  /** Оставить в пуле только эти id (порядок канона сохраняется). */
  readonly onlyMonsters?: readonly string[];
  readonly onlyVariants?: readonly string[];
  readonly onlyLocations?: readonly string[];
  /** Обнулить пул — проверка guard непустого пула (ADR-0009 §2). */
  readonly emptyPool?: 'monsters' | 'enemy_variants' | 'locations';
  /** Правка hp0 одной ячейки enemy_slots (канал §8.2, проверка чувствительности). */
  readonly slotHp?: readonly [number, EnemySlot, number];
  /** Правка constants.dice_count — НЕ должна влиять на генерацию (проверка канала). */
  readonly diceCount?: number;
}

/** Детерминированный клон реестра с точечной правкой (входной Registry не мутируется). */
function regFixture(options: FixtureOptions = {}): Registry {
  const clone = cloneRegistry();
  const pools = clone.generation.pools;
  const filter = (name: 'monsters' | 'enemy_variants' | 'locations', ids?: readonly string[]) => {
    if (ids) pools[name] = pools[name].filter((row) => ids.includes(row.id)) as PoolRow[];
  };
  filter('monsters', options.onlyMonsters);
  filter('enemy_variants', options.onlyVariants);
  filter('locations', options.onlyLocations);
  if (options.emptyPool) pools[options.emptyPool] = [];
  if (options.slotHp) {
    const [floor, slot, hp] = options.slotHp;
    clone.tables.enemy_slots[floor][slot].hp = hp;
  }
  if (options.diceCount !== undefined) clone.constants.dice_count = options.diceCount;
  return clone as unknown as Registry;
}

/** id пулов реестра (источник канонического списка — только реестр). */
function poolIds(reg: Registry, group: keyof Registry['generation']['pools']): string[] {
  return reg.generation.pools[group].map((row) => row.id as string);
}

/**
 * Независимая вторая реализация ADR-0006 `nextInt` (rejection sampling поверх шага
 * PRNG): ординарный оракул порядка и числа розыгрышей стадии A2. Считает и шаги
 * mulberry32, чтобы «ровно N draws» проверялось по значению потока.
 */
function oracleDraw(
  stream: RngState,
  bound: number,
  steps: { count: number },
): { value: number; stream: RngState } {
  const range = 4294967296;
  const limit = Math.floor(range / bound) * bound;
  let state = stream.state;
  let x: number;
  do {
    const r = step(state);
    state = r.state;
    x = Math.floor(r.value * range);
    steps.count += 1;
  } while (x >= limit);
  return { value: x % bound, stream: { seed: stream.seed, state } };
}

describe('generateEnemy: AC-1 выборы только из канона §8.2–§8.4', () => {
  test('все выборы принадлежат пулам реестра; каждый элемент пула достижим', () => {
    const monsters = new Set(poolIds(registry, 'monsters'));
    const variants = new Set(poolIds(registry, 'enemy_variants'));
    const locations = new Set(poolIds(registry, 'locations'));
    expect([...monsters].sort()).toEqual(['brute', 'cobra', 'draugr', 'giant_rat', 'goblin', 'homunculus']);
    expect([...locations].sort()).toEqual(['cursed_house', 'desert', 'glade', 'iceberg', 'swamp', 'volcano']);
    expect(variants.size).toBe(6);

    const seen = { monsters: new Set<string>(), variants: new Set<string>(), locations: new Set<string>() };
    for (const seed of SEEDS) {
      const world = worldOf(seed);
      for (const floor of FLOORS) {
        for (const slot of SLOTS) {
          const { content } = generateEnemy(world, floor, slot, registry);
          expect(monsters.has(content.monster), `монстр ${content.monster}`).toBe(true);
          expect(variants.has(content.variant), `разновидность ${content.variant}`).toBe(true);
          expect(locations.has(content.location), `локация ${content.location}`).toBe(true);
          seen.monsters.add(content.monster);
          seen.variants.add(content.variant);
          seen.locations.add(content.location);
        }
      }
    }
    // Обход сидов/позиций покрывает ВСЕ элементы каждого пула.
    expect(seen.monsters).toEqual(monsters);
    expect(seen.variants).toEqual(variants);
    expect(seen.locations).toEqual(locations);
  });

  test('выборы независимы: укорочение пула локаций не меняет монстра/разновидность', () => {
    const world = worldOf(7);
    const base = generateEnemy(world, 3, 'fight2', registry);
    const shortLocations = regFixture({ onlyLocations: poolIds(registry, 'locations').slice(0, 2) });
    const short = generateEnemy(world, 3, 'fight2', shortLocations);
    expect(short.content.monster).toBe(base.content.monster);
    expect(short.content.variant).toBe(base.content.variant);
    // Третий розыгрыш использует размер своего пула — локация обязана быть из него.
    expect(poolIds(shortLocations, 'locations')).toContain(short.content.location);
    // Третий розыгрыш идёт по РАЗМЕРУ своего пула: совпадение с оракулом
    // (bound = 2 для локаций) доказывает и bound, и неизменность префикса.
    const steps = { count: 0 };
    const d1 = oracleDraw(world, 6, steps);
    const d2 = oracleDraw(d1.stream, 6, steps);
    const d3 = oracleDraw(d2.stream, 2, steps);
    expect(short.world).toEqual(d3.stream);
    expect(steps.count).toBeGreaterThan(0);
    // Значение третьего розыгрыша — остаток по размеру УКОРОЧЕННОГО пула.
    expect(d3.value).toBe(poolIds(shortLocations, 'locations').indexOf(short.content.location));
  });

  test('разновидность есть всегда (ADR-0009 §1 [ДОПУЩЕНИЕ]): variant не null', () => {
    for (const seed of SEEDS.slice(0, 10)) {
      const world = worldOf(seed);
      for (const floor of FLOORS) {
        for (const slot of SLOTS) {
          const { enemy, content } = generateEnemy(world, floor, slot, registry);
          expect(typeof content.variant).toBe('string');
          expect(enemy.variant).not.toBeNull();
        }
      }
    }
  });
});

describe('generateEnemy: AC-2 таблица §8.2 (HP/атака) и признак нежити', () => {
  // Пущевидной фикстурой фиксируем разновидность БЕЗ hp-модификатора, чтобы
  // табличные значения читались в чистом виде (канал §8.2, не §8.3).
  const NO_HP_EFFECT = ['burning_variant', 'frozen_variant', 'spiky_variant', 'ghost_variant'];

  test('hp/maxHp/diceCount = enemy_slots[floor][slot] для всех 15 позиций', () => {
    const reg = regFixture({ onlyVariants: NO_HP_EFFECT });
    for (const floor of FLOORS) {
      for (const slot of SLOTS) {
        const row = registry.tables.enemy_slots[floor][slot];
        const { content, enemy } = generateEnemy(worldOf(11), floor, slot, reg);
        expect(content.maxHp, `этаж ${floor} ${slot} hp`).toBe(row.hp);
        expect(enemy.hp, `этаж ${floor} ${slot} hp снимка`).toBe(row.hp);
        expect(content.diceCount, `этаж ${floor} ${slot} dice`).toBe(row.dice);
        expect(enemy.maxHp).toBe(row.hp);
      }
    }
    // Канонический срез §8.2 целиком (1: 100/1д6 … 5: 1000/6д6) — из реестра.
    expect(registry.tables.enemy_slots[1].fight1).toEqual({ hp: 100, dice: 1 });
    expect(registry.tables.enemy_slots[5].fight2.hp).toBe(750);
    expect(registry.tables.enemy_slots[5].boss).toEqual({ hp: 1000, dice: 6 });
  });

  test('атака хранится числом кубиков, не суммой граней (§8.2/E3)', () => {
    const reg = regFixture({ onlyVariants: NO_HP_EFFECT });
    const maxDice = Math.max(...FLOORS.map((floor) => registry.tables.enemy_slots[floor].boss.dice));
    for (const floor of FLOORS) {
      const row = registry.tables.enemy_slots[floor].boss;
      const { content } = generateEnemy(worldOf(3), floor, 'boss', reg);
      expect(content.diceCount).toBe(row.dice);
      expect(content.diceCount).toBeLessThanOrEqual(maxDice);
    }
  });

  test('нежить — Гомункул/Драугр по реестру (§8.3 [ДОПУЩЕНИЕ])', () => {
    const undead = registry.generation.pools.monsters.filter((m) => m.undead).map((m) => m.id);
    expect(undead).toEqual(expect.arrayContaining(['homunculus', 'draugr']));
    expect(undead).toHaveLength(2);
  });
});

describe('generateEnemy: AC-3 эффекты разновидностей §8.3 на генерируемых параметрах', () => {
  /** Фикстура с одной разновидностью: выбор детерминирован на всех позициях. */
  const forced = (variantId: string): Registry => regFixture({ onlyVariants: [variantId] });

  test('Бронированный — maxHp ×2 (множитель из реестра, не из кода)', () => {
    const reg = forced('armored_variant');
    const factor = registry.generation.tables.enemy_variant_modifiers
      .find((m) => m.id === 'armored_variant')?.hp_multiply;
    expect(factor).toBe(2);
    for (const floor of FLOORS) {
      for (const slot of SLOTS) {
        const row = registry.tables.enemy_slots[floor][slot];
        const { content } = generateEnemy(worldOf(5), floor, slot, reg);
        expect(content.maxHp, `armored ${floor}/${slot}`).toBe(row.hp * 2);
        expect(content.variant).toBe('armored_variant');
      }
    }
    // Пример канона из story AC-3: 1 этаж, босс 200 ×2 = 400.
    expect(generateEnemy(worldOf(5), 1, 'boss', reg).content.maxHp).toBe(400);
  });

  test('Избитый — maxHp ÷ НОМЕР ЭТАЖА; целые случаи канона', () => {
    const reg = forced('bruised_variant');
    const cases: ReadonlyArray<[number, EnemySlot, number]> = [
      [3, 'fight1', 300 / 3],
      [4, 'fight1', 400 / 4],
      [3, 'fight2', 450 / 3],
      [5, 'fight2', 750 / 5],
      [2, 'boss', 400 / 2],
    ];
    for (const [floor, slot, expected] of cases) {
      expect(generateEnemy(worldOf(9), floor, slot, reg).content.maxHp, `bruised ${floor}/${slot}`)
        .toBe(expected);
    }
  });

  test('дробные HP хранятся как есть: округления нет (OPEN_QUESTIONS п.2 отклонено)', () => {
    // Делитель — этаж 3, hp0 = 100 (фикстура enemy_slots) → 33.(3).
    const reg = regFixture({ onlyVariants: ['bruised_variant'], slotHp: [3, 'fight1', 100] });
    const maxHp = generateEnemy(worldOf(2), 3, 'fight1', reg).content.maxHp;
    expect(maxHp).toBe(100 / 3);
    expect(Number.isInteger(maxHp)).toBe(false);
    expect(maxHp).not.toBe(Math.ceil(100 / 3));
    expect(maxHp).not.toBe(Math.round(100 / 3));
  });

  test('прочие разновидности maxHp не меняют; diceCount неизменен (§8.3 — боевая фаза)', () => {
    for (const variantId of ['burning_variant', 'frozen_variant', 'spiky_variant', 'ghost_variant']) {
      const reg = forced(variantId);
      const row = registry.tables.enemy_slots[4].fight2;
      const { content } = generateEnemy(worldOf(4), 4, 'fight2', reg);
      expect(content.variant).toBe(variantId);
      expect(content.maxHp, `${variantId} не трогает HP`).toBe(row.hp);
      expect(content.diceCount, `${variantId} не трогает атаку`).toBe(row.dice);
    }
    // Фазы применения — из реестра (story-005 читает их, а не код).
    const phases = Object.fromEntries(
      registry.generation.pools.enemy_variants.map((v) => [v.id, v.phase]),
    );
    expect(phases).toEqual({
      burning_variant: 'elemental_bonus',
      frozen_variant: 'elemental_bonus',
      spiky_variant: 'retaliation',
      armored_variant: 'hp',
      ghost_variant: 'damage_filter',
      bruised_variant: 'hp',
    });
  });

  test('hp = maxHp у снятого врага; location — в контенте узла (ADR-0009 §1/§4)', () => {
    const { enemy, content } = generateEnemy(worldOf(6), 2, 'fight1', registry);
    expect(enemy.hp).toBe(content.maxHp);
    expect(enemy).not.toHaveProperty('location');
    expect(content).toHaveProperty('location');
    expect(Object.keys(enemy).sort()).toEqual(['diceCount', 'hp', 'maxHp', 'monster', 'variant']);
  });
});

describe('generateEnemy: AC-4 детерминизм и чистота', () => {
  test('тот же (seed, позиция) → идентичный враг в двух прогонах', () => {
    const first = generateEnemy(worldOf(42), 3, 'fight2', registry);
    const second = generateEnemy(worldOf(42), 3, 'fight2', registry);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test('разные сиды дают разные выборы (поток реально потребляется)', () => {
    const a = generateEnemy(worldOf(1), 1, 'fight1', registry).content;
    const b = generateEnemy(worldOf(2), 1, 'fight1', registry).content;
    expect(b).not.toEqual(a);
  });

  test('полный проход забега воспроизводится; порядок «просмотра» выборки не двигает', () => {
    const walk = (seed: number) => {
      let world = worldOf(seed);
      const out: Array<{ floor: number; slot: EnemySlot; content: string }> = [];
      for (const floor of FLOORS) {
        for (const slot of SLOTS) {
          const stepResult = generateEnemy(world, floor, slot, registry);
          // «Просмотр» других узлов: сериализация/сравнение — генерации нет.
          const viewed = JSON.parse(JSON.stringify(stepResult.content));
          expect(viewed).toEqual(stepResult.content);
          world = stepResult.world;
          out.push({ floor, slot, content: JSON.stringify(stepResult.content) });
        }
      }
      return { out, world };
    };
    const runA = walk(1234);
    const runB = walk(1234);
    expect(runB.out).toEqual(runA.out);
    expect(runB.world).toEqual(runA.world);
    // Один проход consumes 3 розыгрыша на узел: состояние потока ≠ исходного.
    expect(runA.world.state).not.toBe(worldOf(1234).state);
    expect(runA.out).toHaveLength(FLOORS.length * SLOTS.length);
  });

  test('вход не мутируется; поток бросков игрока не затронут (ADR-0006)', () => {
    const world = worldOf(77);
    const snapshot = { ...world };
    const playerRolls = { seed: derive(77, 0x85ebca6b), state: derive(77, 0x85ebca6b) };
    const playerSnapshot = { ...playerRolls };
    const result = generateEnemy(world, 5, 'boss', registry);
    expect(world).toEqual(snapshot);
    expect(playerRolls).toEqual(playerSnapshot);
    expect(result.world).not.toBe(world);
    expect(result.world.seed).toBe(world.seed);
  });

  test('оракул ADR-0009 A2: ровно три nextInt в порядке монстр→разновидность→локация', () => {
    const monsters = registry.generation.pools.monsters;
    const variants = registry.generation.pools.enemy_variants;
    const locations = registry.generation.pools.locations;
    for (const seed of [17, 18, 19]) {
      const world = worldOf(seed);
      const actual = generateEnemy(world, 4, 'fight1', registry);
      const steps = { count: 0 };
      const d1 = oracleDraw(world, monsters.length, steps);
      const d2 = oracleDraw(d1.stream, variants.length, steps);
      const d3 = oracleDraw(d2.stream, locations.length, steps);
      expect(actual.content.monster, 'монстр — первый розыгрыш').toBe(monsters[d1.value].id);
      expect(actual.content.variant, 'разновидность — второй розыгрыш').toBe(variants[d2.value].id);
      expect(actual.content.location, 'локация — третий розыгрыш').toBe(locations[d3.value].id);
      expect(actual.world, 'поток после трёх розыгрышей').toEqual(d3.stream);
      // Bound=6 rejection sampling не отбрасывает ни одного значения (2^32 % 6 ≠ 0,
      // но limit кратен bound и близок к 2^32) — считаем фактические шаги оракула.
      expect(steps.count).toBe(3);
    }
  });
});

describe('generateEnemy: guard непустого пула и позиции узла (ADR-0009 §2)', () => {
  test.each([
    ['monsters', 'generation.pools.monsters'],
    ['enemy_variants', 'generation.pools.enemy_variants'],
    ['locations', 'generation.pools.locations'],
  ] as const)('пустой пул %s → отказ ДО розыгрыша, nextInt(bound=0) не вызывается', (pool, name) => {
    const reg = regFixture({ emptyPool: pool });
    const world = worldOf(21);
    let message = '';
    try {
      generateEnemy(world, 2, 'fight1', reg);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message, 'русская причина отказа').toMatch(/^Пустой пул реестра/);
    expect(message).toContain(name);
    // Контракт nextInt (bound ≥ 1) не нарушен: его сообщения нет.
    expect(message).not.toMatch(/bound nextInt/);
    expect(world).toEqual(worldOf(21));
  });

  test('этаж вне enemy_slots §8.2 → отказ без розыгрышей', () => {
    const world = worldOf(22);
    const stranger = FLOORS.length + 1;
    expect(() => generateEnemy(world, stranger, 'fight1', registry))
      .toThrow(new RegExp(`^Этаж ${stranger} вне таблицы enemy_slots`));
    expect(world).toEqual(worldOf(22));
  });

  test('пул из одного элемента: bound=1 легален, выбор фиксирован', () => {
    const reg = regFixture({ onlyMonsters: ['goblin'], onlyVariants: ['armored_variant'], onlyLocations: ['glade'] });
    for (const seed of [31, 32, 33]) {
      const { content } = generateEnemy(worldOf(seed), 3, 'fight2', reg);
      expect(content.monster).toBe('goblin');
      expect(content.variant).toBe('armored_variant');
      expect(content.location).toBe('glade');
      expect(content.maxHp).toBe(registry.tables.enemy_slots[3].fight2.hp * 2);
    }
  });
});

describe('generateEnemy: AC-5 реестровый канал и границы модуля', () => {
  const source = readFileSync(generateEnemyPath, 'utf8');
  // Проверяется КОД: документация модуля ссылается на канон русскими именами и
  // номерами разделов, это не литеральные списки значений (AC-5 о данных).
  const code = source.replace(/\/\/.*$/gm, '').replace(/\/\*[\S\s]*?\*\//g, '');

  test('списки адресуются реестром: литеральных id в engine/run нет', () => {
    const ids = [
      ...poolIds(registry, 'monsters'),
      ...poolIds(registry, 'enemy_variants'),
      ...poolIds(registry, 'locations'),
    ];
    for (const id of ids) {
      expect(code, `id '${id}' зашит в модуль`).not.toContain(`'${id}'`);
    }
    // Русские канонические имена тоже не дублируются в генераторе узлов.
    for (const name of ['Гомункул', 'Драугр', 'Пылающий', 'Бронированный', 'Вулкан', 'Полянка']) {
      expect(code, `имя '${name}' зашито в модуль`).not.toContain(name);
    }
    // Числа §8.2/§8.3 в коде генерации отсутствуют (только обращения к Registry).
    for (const literal of ['100', '150', '200', '400', '750', '1000']) {
      expect(code, `число ${literal} в коде`).not.toContain(literal);
    }
    // Порядок §8.2–§8.4 задан позициями массивов реестра, а не списком в коде.
    expect(code).not.toMatch(/\b(?:homunculus|draugr|volcano|desert)\b/);
  });

  test('сканеры изоляции (ADR-0001) и хардкода (ADR-0008) чисты', () => {
    expect(scanIsolation(source, 'run/generate-enemy.ts')).toEqual([]);
    const gameValues = collectGameValues(join(repoRoot, 'design', 'registry', 'entities.yaml'));
    expect(scanSource(source, 'src/engine/src/run/generate-enemy.ts', gameValues)).toEqual([]);
  });

  test('product-граф: генерация подключена только к INIT_RUN (ADR-0009 Key Interfaces п.1, миграция story-002)', () => {
    // Инверсия pre-migration гарда story-001: после story-002 (run-floors-enemies)
    // импорт генерации в продуктивном графе РАЗРЕШЁН, но только на канале
    // обработчика INIT_RUN (ADR-0010 C1 — отдельного канала генерации/мутации вне
    // reduce нет; «один узел не расходуется дважды» и «просмотр не генерирует»
    // следуют из единственности прохода):
    //   generateRun / стадия A   — только src/engine/src/core/reducer.ts;
    //   generate-enemy (шаг A2)  — только src/engine/src/run/generate.ts (тот же
    //                              проход стадии A, один вызов на боевой узел).
    // Разрешённый импорт/вызов вне этого allowlist (app, store, UI, другой Feature)
    // — падение теста. Строки комментариев (шапки модулей цитируют ADR и пути)
    // хитами не считаются; test-файлы — легальная фикстура (не сканируются).
    const stageAPath = join(engineSrc, 'run', 'generate.ts');
    const reducerProductPath = join(engineSrc, 'core', 'reducer.ts');
    /** Только код: комментарии (`//`, внутриблок `*`, `/*`) исключены из поиска. */
    const codeOf = (file: string): string[] =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line));
    const stageAHits: string[] = [];
    const enemyImportHits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.ts$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name)) {
          const code = codeOf(full).join('\n');
          if (full !== stageAPath && /generateRun\s*\(/.test(code)) stageAHits.push(full);
          if (full !== generateEnemyPath && /generate-enemy|generateEnemy/.test(code)) enemyImportHits.push(full);
        }
      }
    };
    walk(engineSrc);
    expect(stageAHits, 'generateRun вызывается вне обработчика INIT_RUN').toEqual([reducerProductPath]);
    expect(enemyImportHits, 'наполнение боевого узла импортировано вне стадии A').toEqual([stageAPath]);
    // Единственный call-site стадии A в продуктивном графе — ветка INIT_RUN.
    expect(codeOf(reducerProductPath).filter((line) => /generateRun\s*\(/.test(line))).toHaveLength(1);
  });

  test('сериализуемость результата (ADR-0010): JSON round-trip без потерь', () => {
    const reg = regFixture({ onlyVariants: ['bruised_variant'], slotHp: [2, 'fight1', 100] });
    const generated = generateEnemy(worldOf(55), 2, 'fight1', reg);
    const roundTrip = JSON.parse(JSON.stringify(generated)) as typeof generated;
    expect(roundTrip).toEqual(generated);
    expect(Number.isFinite(roundTrip.content.maxHp)).toBe(true);
    expect(Object.keys(generated.content).sort()).toEqual(['diceCount', 'location', 'maxHp', 'monster', 'variant']);
  });

  test('типы: id пулов совместимы с замкнутыми union схемы без приведения', () => {
    // Присваивания ниже — проверка на уровне компиляции (tsc -p tests): если пул
    // реестра разойдётся с MonsterId/LocationId из core/state.ts, typecheck падает.
    const monsterIds: readonly MonsterId[] = registry.generation.pools.monsters.map((m) => m.id);
    const locationIds: readonly LocationId[] = registry.generation.pools.locations.map((l) => l.id);
    const variantIds: readonly EnemyVariantId[] = registry.generation.pools.enemy_variants.map((v) => v.id);
    expect(monsterIds).toHaveLength(6);
    expect(locationIds).toHaveLength(6);
    expect(variantIds).toHaveLength(6);

    // Runtime: снятые значения берутся из тех же массивов (индекс — позиция).
    const { content } = generateEnemy(worldOf(1), 1, 'fight1', registry);
    expect(monsterIds).toContain(content.monster);
    expect(locationIds).toContain(content.location);
    expect(variantIds).toContain(content.variant);
  });
});

describe('generateEnemy: мутационная чувствительность протокола A2 (откат чист)', () => {
  interface EnemyModule {
    generateEnemy(world: RngState, floor: number, slot: EnemySlot, reg: Registry): GeneratedEnemyShape;
  }
  interface GeneratedEnemyShape {
    content: { monster: string; variant: string; location: string; maxHp: number; diceCount: number };
    enemy: EnemyState;
    world: RngState;
  }

  /** Копии продуктивных модулей в os.tmpdir с правкой исходника (чистый cut-over). */
  async function loadMutant(
    name: string,
    replacements: ReadonlyArray<[string, string]>,
  ): Promise<{ mod: EnemyModule; dir: string }> {
    const dir = mkdtempSync(join(tmpdir(), `gm-enemy-mut-${name}-`));
    try {
      for (const [target, rel] of [
        ['rng', 'core/rng.ts'],
        ['rng-draws', 'core/rng-draws.ts'],
      ] as const) {
        const dep = readFileSync(join(engineSrc, rel), 'utf8')
          .replaceAll("from './rng'", "from './rng.mjs'");
        writeFileSync(join(dir, `${target}.mjs`), stripTypeScriptTypes(dep, { mode: 'strip' }), 'utf8');
      }
      let src = readFileSync(generateEnemyPath, 'utf8');
      for (const [from, to] of replacements) {
        if (!src.includes(from)) throw new Error(`Мутация не найдена в generate-enemy.ts: ${from}`);
        src = src.replace(from, to);
      }
      const mutated = src.replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'");
      const file = join(dir, 'generate-enemy.mjs');
      writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
      // Намеренная динамическая загрузка мутанта из временного каталога
      // (конвенция init_run/reducer_contract): статический спецификатор невозможен.
      const mod = (await import(pathToFileURL(file).href)) as EnemyModule;
      return { mod, dir };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  const withMutant = async (
    name: string,
    replacements: ReadonlyArray<[string, string]>,
    check: (mod: EnemyModule) => void,
  ): Promise<void> => {
    const { mod, dir } = await loadMutant(name, replacements);
    try {
      check(mod);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir), `временный каталог ${name} удалён`).toBe(false);
    }
  };

  const world = worldOf(42);
  const baseline = generateEnemy(world, 3, 'fight1', registry);
  const sourceText = readFileSync(generateEnemyPath, 'utf8');

  test('перестановка порядка розыгрышей (локация раньше разновидности) → оракул падает', async () => {
    await withMutant(
      'order',
      [
        [
          "const locationDraw = drawIndex(variantDraw.stream, locations, 'generation.pools.locations');",
          "const variantDraw = drawIndex(locationDraw.stream, locations, 'generation.pools.locations');",
        ],
        [
          "const variantDraw = drawIndex(monsterDraw.stream, variants, 'generation.pools.enemy_variants');",
          "const locationDraw = drawIndex(monsterDraw.stream, variants, 'generation.pools.enemy_variants');",
        ],
      ],
      (mod) => {
        const mutant = mod.generateEnemy(world, 3, 'fight1', registry);
        // Тот же префикс (монстр), но второй/третий розыгрыши переставлены:
        // выборки и состояние потока расходятся с контрактом ADR-0009 A2.
        expect(mutant.content.monster).toBe(baseline.content.monster);
        expect(mutant.world).not.toEqual(baseline.world);
      },
    );
  });

  test('Лишний розыгрыш на узел (pre-roll поверх A2) → «ровно 3 draws» падает', async () => {
    await withMutant(
      'extra-draw',
      [
        [
          "const monsterDraw = drawIndex(world, monsters, 'generation.pools.monsters');",
          "const monsterDraw = drawIndex(nextInt(world, reg.constants.dice_count).stream, monsters, 'generation.pools.monsters');",
        ],
      ],
      (mod) => {
        expect(mod.generateEnemy(world, 3, 'fight1', registry).world).not.toEqual(baseline.world);
      },
    );
  });

  test('Снятие guard непустого пула → нарушается контракт nextInt (bound=0)', async () => {
    await withMutant(
      'no-guard',
      [['if (pool.length === 0) {', 'if (pool.length < 0) {']],
      (mod) => {
        const reg = regFixture({ emptyPool: 'monsters' });
        let message = '';
        try {
          mod.generateEnemy(world, 2, 'fight1', reg);
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        // Причина — системное сообщение nextInt, а не русская причина guard'а.
        expect(message).toMatch(/bound nextInt/);
        expect(message).not.toMatch(/^Пустой пул реестра/);
      },
    );
  });

  test('Округление Избитого (Math.ceil) → дробные HP падают', async () => {
    await withMutant(
      'ceil',
      [
        [
          'return modifier.hp_divide_by_floor ? multiplied / floor : multiplied;',
          'return modifier.hp_divide_by_floor ? Math.ceil(multiplied / floor) : multiplied;',
        ],
      ],
      (mod) => {
        const reg = regFixture({ onlyVariants: ['bruised_variant'], slotHp: [3, 'fight1', 100] });
        const mutant = mod.generateEnemy(worldOf(2), 3, 'fight1', reg);
        expect(mutant.content.maxHp).toBe(Math.ceil(100 / 3));
        expect(mutant.content.maxHp).not.toBe(100 / 3);
      },
    );
  });

  test('Атака из constants.dice_count вместо enemy_slots → сверка §8.2 падает', async () => {
    await withMutant(
      'dice-channel',
      [['diceCount: slotRow.dice,', 'diceCount: reg.constants.dice_count,']],
      (mod) => {
        const reg = regFixture({ onlyVariants: ['burning_variant'] });
        const mutant = mod.generateEnemy(worldOf(11), 1, 'fight1', reg);
        expect(mutant.content.diceCount).toBe(registry.constants.dice_count);
        expect(mutant.content.diceCount).not.toBe(registry.tables.enemy_slots[1].fight1.dice);
      },
    );
  });

  test('Множитель Бронированного из кода, а не из реестра → правка таблицы не чувствительна', async () => {
    await withMutant(
      'hardcoded-multiplier',
      [['const multiplied = baseHp * modifier.hp_multiply;', 'const multiplied = baseHp * 2;']],
      (mod) => {
        const reg = regFixture({ onlyVariants: ['armored_variant'] });
        (reg as unknown as MutableRegistry).generation.tables.enemy_variant_modifiers[0].hp_multiply = 3;
        const mutant = mod.generateEnemy(worldOf(5), 1, 'boss', reg);
        // Реестр говорит ×3 (600), мутант упорно даёт ×2 (400) — фикстура падает.
        expect(mutant.content.maxHp).toBe(400);
        expect(mutant.content.maxHp).not.toBe(registry.tables.enemy_slots[1].boss.hp * 3);
      },
    );
  });

  test('эталонный модуль после мутаций не изменён (откат чист)', () => {
    expect(readFileSync(generateEnemyPath, 'utf8')).toBe(sourceText);
    expect(generateEnemy(world, 3, 'fight1', registry)).toEqual(baseline);
  });
});
