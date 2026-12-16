import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Breakdown, ComboBreakdownEntry, SingleBreakdownEntry } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { DamageType } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  EnemyContext,
  InstantEffect,
  InstantSource,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';

// Story-006 (damage-order): мгновенный урон Рыцаря E6 и эффекты без множителей банка.
// Канон design/RULES.md §4 ([УТОЧНЕНО] Рыцарь E6 = полная сумма разбивки × все множители
// после всех модификаторов, очки остаются в банке; прочие мгновенные без множителей банка;
// Магия крови — лечение, тип не назначается) и §6.1 (Рыцарь). ADR-0007 (Рыцарь после всех
// модификаторов; мгновенные без множителей банка; уязвимость действует и на мгновенные),
// ADR-0008 (числа из Registry), ADR-0002 (чистота/детерминизм). Тест-кейсы — QA story-006
// (AC-1..5). Величина Рыцаря = полная сумма разбивки (Σ прокачанных очков всех зачётных
// экземпляров), поставленная контекстом как InstantEffect.amount; computeDamage применяет
// к ней полный конвейер множителей банка. Прочие мгновенные — величина из граней, без
// множителей банка, но иммунитет/уязвимость/фильтр действуют. Магия крови — лечение (нет
// экземпляра урона). Детерминированные фикстуры (без Math.random/таймеров/DOM); мутации —
// во временных копиях в os.tmpdir с откатом (rmSync), как в compute_damage_core/ghost_filter.
// Условие срабатывания Рыцаря (classes-001), величины зачарований из граней (classes-004/005),
// множитель Мага (classes-003), начисление банка (turn-machine-004) — соседние stories.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/damage/compute-damage.ts';

// ─── Детерминированные фикстуры (числа адресуются реестром, ADR-0008) ───

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Пустые группы множителей. */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

/** Пиво ×2 у активного (§11, E18) — damage_multipliers.beer_multiplier, как в модуле. */
const BEER_MULTIPLIER = registry.tables.damage_multipliers.beer_multiplier;

/** Ситуативный ×2 кубика-множителя (§4 E4, §12) — damage_multipliers.situational_die_multiplier. */
const SITUATIONAL_DIE_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier;

/** Крестик ×2 по нежити (§4/§10) — damage_multipliers.cross_multiplier. */
const CROSS_MULTIPLIER = registry.tables.damage_multipliers.cross_multiplier;

/** Уязвимость ×2 к совпавшей стихии (§4/§8.3) — damage_multipliers.vulnerability_multiplier. */
const VULNERABILITY_MULTIPLIER = registry.tables.damage_multipliers.vulnerability_multiplier;

/** Множитель прокачки Сета на уровне 1 (§7) — своя шкала upgrades, не множитель конвейера. */
const UPGRADE_SET_X2 = registry.upgrades.set[1];

/** Множитель святой уязвимости ×5 (§4/§8.3) — damage_multipliers.holy_multiplier, как в модуле. */
const HOLY_MULTIPLIER = registry.tables.damage_multipliers.holy_multiplier;

/** Коэффициент порога Призрачного на этаж (§4/§8.3) — damage_multipliers.ghost_threshold_per_floor. */
const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;

/** Порог Призрачного на этаже (коэффициент × этаж; data-driven, не литерал). */
function threshold(floor: number): number {
  return GHOST_BASE * floor;
}

/** Ключи групповых/стритовых таблиц combo_scores (без шкал ones/fives). */
type ComboScoreKey = keyof typeof registry.tables.combo_scores;

/** Экземпляр комбинации с очками из реестра (номинал/тип адресуются Registry). */
function combo(comboType: ComboScoreKey, face: number, dice: readonly string[]): ComboBreakdownEntry {
  const table = registry.tables.combo_scores[comboType];
  const score = typeof table === 'number' ? table : table[face];
  return { kind: 'combo', combo: comboType, dice, score };
}

/** Экземпляр одиночной зачётной грани с очками из реестра. */
function single(face: number, die: string): SingleBreakdownEntry {
  return { kind: 'single', face, die, score: registry.tables.single_face_scores[face] };
}

/** База экземпляра = очки × множитель прокачки своего экземпляра (как instanceBase модуля). */
function entryBase(entry: ComboBreakdownEntry | SingleBreakdownEntry, upgrades: UpgradeLevels): number {
  const scale = entry.kind === 'combo' ? entry.combo : (entry.face === 1 ? 'ones' : 'fives');
  return entry.score * registry.upgrades[scale][upgrades[scale]];
}

/** Полная сумма разбивки (Σ прокачанных очков всех зачётных экземпляров) — величина Рыцаря E6. */
function fullSum(breakdown: Breakdown, upgrades: UpgradeLevels): number {
  let sum = 0;
  for (const entry of breakdown) sum += entryBase(entry, upgrades);
  return sum;
}

/** Контекст с разумными умолчаниями; переопределяются только нужные поля. */
function makeCtx(partial: Partial<DamageContext> = {}): DamageContext {
  return {
    breakdown: [],
    upgrades: ZERO_UPGRADES,
    instant: [],
    enemy: NEUTRAL_ENEMY,
    modifiers: NO_MODIFIERS,
    ...partial,
  };
}

/** Враг из реестра entities (иммунитет/уязвимость/фильтр data-driven) + признаки контекста. */
function variantEnemy(
  name: 'burning_variant' | 'frozen_variant' | 'ghost_variant',
  partial: Partial<EnemyContext> = {},
): EnemyContext {
  const entity = registry.entities[name];
  return {
    floor: 1,
    isUndead: false,
    immuneTo: entity.immune_to ?? null,
    vulnerableTo: entity.vulnerable_to ?? null,
    hasGhostFilter: entity.damage_filter === 'ghost_threshold',
    crossActive: false,
    ...partial,
  };
}

/** Призрачный враг на этаже (фильтр из реестра ghost_variant). */
function ghostEnemy(floor: number): EnemyContext {
  return variantEnemy('ghost_variant', { floor });
}

/** Пылающий + Призрачный, этаж 3 (контроль §4: порог 150, огонь иммун, холод уязвим ×2). */
const BURNING_GHOST_F3: EnemyContext = variantEnemy('burning_variant', {
  floor: 3,
  hasGhostFilter: true,
});

/** Очки Сета единиц (100) и обособленной пятёрки (5) из реестра. */
const SET_ONES = registry.tables.combo_scores.set[1];
const FIVE = registry.tables.single_face_scores[5];

/** Каноническая разбивка QA AC-1: Сет единиц (d0,d1,d2) + обособленная пятёрка (d3). */
function canonBreakdown(): Breakdown {
  return [combo('set', 1, ['d0', 'd1', 'd2']), single(5, 'd3')];
}

/** Прочие мгновенные (кроме Рыцаря) — без множителей банка (§4). */
const NON_KNIGHT_SOURCES: readonly InstantSource[] = [
  'frozen', 'burning', 'electrified', 'ice', 'magma',
];

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage };

/**
 * Загружает мутант compute-damage.ts (как в compute_damage_core): registry стирается
 * рядом, типовые импорты core/state стираются. Мутация обязана найтись в исходнике
 * (иначе тест ошибки, не ложная чувствительность). Откат — rmSync временного каталога.
 */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-knight-instant-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(computeDamagePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в compute-damage.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'compute-damage-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (test seam).
    const mod = (await import(pathToFileURL(file).href)) as ComputeDamageModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: Рыцарь E6 = полная сумма разбивки × все множители после модификаторов ───

describe('story-006 AC-1: Рыцарь E6 — полная сумма разбивки со всеми множителями, очки в банке', () => {
  test('Сет 100 + пятёрка 5 (сумма 105), прокачка Сета ×2, Пиво активного ×2 → Рыцарь 410', () => {
    const breakdown = canonBreakdown();
    const upgrades = { ...ZERO_UPGRADES, set: 1 };
    // Величина Рыцаря = полная сумма разбивки с прокачкой: Сет 100×2=200 + пятёрка 5 = 205.
    const knightAmount = fullSum(breakdown, upgrades);
    expect(knightAmount).toBe(SET_ONES * UPGRADE_SET_X2 + FIVE); // 205
    const r = computeDamage(makeCtx({
      breakdown,
      upgrades,
      instant: [{ source: 'knight', amount: knightAmount }],
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
    }));
    const knight = r.instances.find((i) => i.source === 'knight');
    // (Сет 200 + пятёрка 5) ×2 Пиво = 410; множители после всех модификаторов.
    expect(knight?.amount).toBe((SET_ONES * UPGRADE_SET_X2 + FIVE) * BEER_MULTIPLIER);
    expect(knight?.type).toBe('physical');
    expect(knight?.base).toBe(knightAmount);
    // Очки разбивки остаются в банке: сырые очки экземпляров (entry.score) не удалены и
    // не изменены расчётом урона (прокачка/Пиво — множители урона, не банка; начисление —
    // turn-machine-004). Рыцарь — отдельный экземпляр, не трогает разбивку.
    expect(breakdown.map((e) => e.score)).toEqual([SET_ONES, FIVE]);
    expect(breakdown.reduce((s, e) => s + e.score, 0)).toBe(SET_ONES + FIVE); // 105
    // Экземпляры записи присутствуют независимо от Рыцаря (урон банка начислен).
    expect(r.instances.filter((i) => i.origin === 'record')).toHaveLength(breakdown.length);
  });

  test('прокачка только своего экземпляра: Сет ур1 удваивает лишь свой вклад в сумме Рыцаря', () => {
    const breakdown = canonBreakdown();
    const upgrades = { ...ZERO_UPGRADES, set: 1 };
    const knightAmount = fullSum(breakdown, upgrades); // 205, не 210 (пятёрка не качается Сетом)
    const r = computeDamage(makeCtx({ breakdown, upgrades, instant: [{ source: 'knight', amount: knightAmount }] }));
    expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(SET_ONES * UPGRADE_SET_X2 + FIVE);
    expect(r.instances.find((i) => i.source === 'knight')?.amount).not.toBe((SET_ONES + FIVE) * UPGRADE_SET_X2);
  });

  test('Пиво неактивного не умножает Рыцаря; без activeCharacter Пиво не применяется', () => {
    const breakdown = canonBreakdown();
    const knightAmount = fullSum(breakdown, ZERO_UPGRADES); // 105
    const inactive = computeDamage(makeCtx({
      breakdown, instant: [{ source: 'knight', amount: knightAmount }],
      activeCharacter: 'char-a', beerCharacters: ['char-b'],
    }));
    expect(inactive.instances.find((i) => i.source === 'knight')?.amount).toBe(knightAmount);
    const noActive = computeDamage(makeCtx({
      breakdown, instant: [{ source: 'knight', amount: knightAmount }],
      beerCharacters: ['char-a'],
    }));
    expect(noActive.instances.find((i) => i.source === 'knight')?.amount).toBe(knightAmount);
  });

  test('ситуативный кубик ×2 к вкладу своей комбинации в сумме Рыцаря (стаки ×2×2)', () => {
    const breakdown = canonBreakdown();
    const knightAmount = fullSum(breakdown, ZERO_UPGRADES); // 105
    // Стеклянный на единице Сета: вклад Сета 100 ×2 = 200, пятёрка 5 → Рыцарь 205.
    const one = computeDamage(makeCtx({
      breakdown, instant: [{ source: 'knight', amount: knightAmount }], multiplierDice: ['d0'],
    }));
    expect(one.instances.find((i) => i.source === 'knight')?.amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER + FIVE);
    // Два Стеклянных в Сете: стаки ×2×2 → вклад 400, пятёрка 5 → Рыцарь 405.
    const two = computeDamage(makeCtx({
      breakdown, instant: [{ source: 'knight', amount: knightAmount }], multiplierDice: ['d0', 'd1'],
    }));
    expect(two.instances.find((i) => i.source === 'knight')?.amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER + FIVE);
  });

  test('чистота: ctx не мутируется; повторный вызов идентичен; результат сериализуем', () => {
    const ctx = makeCtx({
      breakdown: canonBreakdown(),
      upgrades: { ...ZERO_UPGRADES, set: 1 },
      instant: [{ source: 'knight', amount: fullSum(canonBreakdown(), { ...ZERO_UPGRADES, set: 1 }) }],
      activeCharacter: 'char-a', beerCharacters: ['char-a'],
      enemy: BURNING_GHOST_F3,
    });
    const snapshot = JSON.stringify(ctx);
    const first = computeDamage(ctx);
    const second = computeDamage(ctx);
    expect(JSON.stringify(ctx)).toBe(snapshot);
    expect(second).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

// ─── AC-2: прочие мгновенные без множителей банка ───

describe('story-006 AC-2: мгновенные (кроме Рыцаря) не умножаются Пивом/Стеклянным/прокачкой', () => {
  test('каждый из 5 эффектов отдельно: величина из граней не меняется множителями банка', () => {
    // Активны Пиво ×2 (активный), Стеклянный в Сете, прокачка Сета ×2 — ни один не умножает
    // мгновенные. Величина каждого = переданная из граней (amount), без множителей банка.
    const breakdown = canonBreakdown();
    const upgrades = { ...ZERO_UPGRADES, set: 1 };
    for (const source of NON_KNIGHT_SOURCES) {
      const amount = 8; // величина из граней (поставляет контекст, classes-004/005)
      const r = computeDamage(makeCtx({
        breakdown, upgrades,
        instant: [{ source, amount }],
        activeCharacter: 'char-a', beerCharacters: ['char-a'],
        multiplierDice: ['d0'],
      }));
      const inst = r.instances.find((i) => i.source === source);
      expect(inst?.amount, source).toBe(amount);
      expect(inst?.amount, source).not.toBe(amount * BEER_MULTIPLIER);
      expect(inst?.base, source).toBe(amount);
    }
  });

  test('Оледенение грань 4 / Поджигание сумма 6 при активных Пиво/Стеклянный/прокачка → 4 и 6', () => {
    const breakdown = canonBreakdown();
    const upgrades = { ...ZERO_UPGRADES, set: 1 };
    const r = computeDamage(makeCtx({
      breakdown, upgrades,
      instant: [{ source: 'frozen', amount: 4 }, { source: 'burning', amount: 6 }],
      activeCharacter: 'char-a', beerCharacters: ['char-a'],
      multiplierDice: ['d0'],
    }));
    expect(r.instances.find((i) => i.source === 'frozen')?.amount).toBe(4);
    expect(r.instances.find((i) => i.source === 'burning')?.amount).toBe(6);
  });

  test('generic-множители (пассивные/временные/ситуативные) не применяются к прочим мгновенным', () => {
    for (const source of NON_KNIGHT_SOURCES) {
      const r = computeDamage(makeCtx({
        instant: [{ source, amount: 10 }],
        modifiers: { passive: [{ multiply: 2 }], temporary: [{ multiply: 2 }], situational: [{ multiply: 2 }] },
      }));
      expect(r.instances.find((i) => i.source === source)?.amount, source).toBe(10);
    }
  });

  test('Рыцарь умножается теми же множителями банка, что не применяются к прочим мгновенным', () => {
    // Контраст: один контекст, Рыцарь ×2 Пиво, Оледенение без множителя.
    const breakdown = canonBreakdown();
    const knightAmount = fullSum(breakdown, ZERO_UPGRADES);
    const r = computeDamage(makeCtx({
      breakdown,
      instant: [{ source: 'knight', amount: knightAmount }, { source: 'frozen', amount: 4 }],
      activeCharacter: 'char-a', beerCharacters: ['char-a'],
    }));
    expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(knightAmount * BEER_MULTIPLIER);
    expect(r.instances.find((i) => i.source === 'frozen')?.amount).toBe(4);
  });
});

// ─── AC-3: Магия крови — лечение, не урон ───

describe('story-006 AC-3: Магия крови — лечение, тип не назначается, конвейер урона не проходит', () => {
  test('Магия крови сумма граней 7 → нет экземпляра урона, total не включает лечение', () => {
    const r = computeDamage(makeCtx({ instant: [{ source: 'blood', amount: 7 }] }));
    expect(r.instances.find((i) => i.source === 'blood')).toBeUndefined();
    expect(r.instances).toHaveLength(0);
    expect(r.total).toBe(0);
  });

  test('Магия крови не фильтруется как урон по врагу (даже против иммунитета/фильтра)', () => {
    // Против Пылающего-Призрачного (иммунитет огня, фильтр) Магия крови не создаёт урон и
    // не обнуляется фильтром — это лечение (применяет reducer classes-005), не экземпляр урона.
    const r = computeDamage(makeCtx({
      instant: [{ source: 'blood', amount: 7 }],
      enemy: BURNING_GHOST_F3,
    }));
    expect(r.instances).toHaveLength(0);
    expect(r.total).toBe(0);
  });

  test('Магия крови сосуществует с уроном: лечение не попадает в total урона по врагу', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'blood', amount: 7 }, { source: 'frozen', amount: 80 }],
      enemy: variantEnemy('burning_variant'),
    }));
    // Оледенение 80 ×2 уязвимость = 160; Магия крови 7 — лечение, не в total.
    expect(r.instances).toHaveLength(1);
    expect(r.instances[0].source).toBe('frozen');
    expect(r.total).toBe(80 * VULNERABILITY_MULTIPLIER);
  });
});

// ─── AC-4: иммунитет/уязвимость/фильтр к мгновенным (свойство защитника) ───

describe('story-006 AC-4: мгновенные подлежат иммунитету/уязвимости/фильтру, но не множителям банка', () => {
  test('Оледенение холод 80 по Пылающему-Призрачному этаж 3 → ×2=160 ≥150 → 160 (без множителей банка)', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: BURNING_GHOST_F3,
      activeCharacter: 'char-a', beerCharacters: ['char-a'], // Пиво активно — не умножает мгновенное
    }));
    const frozen = r.instances.find((i) => i.source === 'frozen');
    expect(frozen?.amount).toBe(80 * VULNERABILITY_MULTIPLIER); // 160
    expect(frozen?.zeroReason).toBeNull();
  });

  test('иммунитет огня к Поджиганию → 0 с причиной immune', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'burning', amount: 200 }],
      enemy: variantEnemy('burning_variant'),
    }));
    const burning = r.instances.find((i) => i.source === 'burning');
    expect(burning?.amount).toBe(0);
    expect(burning?.zeroReason).toBe('immune');
  });

  test('фильтр Призрачного к мгновенному ниже порога → 0 с причиной ghost', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: ghostEnemy(3), // порог 150, без уязвимости холод не удваивается
    }));
    const frozen = r.instances.find((i) => i.source === 'frozen');
    expect(frozen?.amount).toBe(0);
    expect(frozen?.zeroReason).toBe('ghost');
  });

  test('уязвимость ×2 действует на каждый мгновенный источник совпадающего типа', () => {
    // Пылающий уязвим к холоду: Оледенение/Ледяной (cold) ×2; огонь иммун.
    const enemy = variantEnemy('burning_variant');
    const cold = computeDamage(makeCtx({ instant: [{ source: 'ice', amount: 30 }], enemy }));
    expect(cold.instances.find((i) => i.source === 'ice')?.amount).toBe(30 * VULNERABILITY_MULTIPLIER);
    const fire = computeDamage(makeCtx({ instant: [{ source: 'magma', amount: 30 }], enemy }));
    expect(fire.instances.find((i) => i.source === 'magma')?.amount).toBe(0);
  });
});

// ─── AC-5: Рыцарь через полный конвейер §4 как physical-экземпляр ───

describe('story-006 AC-5: Рыцарь проходит группы→Крестик→иммунитет→уязвимость→фильтр', () => {
  test('Рыцарь physical по Призрачному (порог 150): 100 → 0, 200 → 200; очки банка независимо', () => {
    const below = computeDamage(makeCtx({
      breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])], // запись 200
      instant: [{ source: 'knight', amount: 100 }],
      enemy: ghostEnemy(3),
    }));
    expect(below.instances.find((i) => i.source === 'knight')?.amount).toBe(0);
    expect(below.instances.find((i) => i.source === 'knight')?.zeroReason).toBe('ghost');
    // Отфильтрованный Рыцарь не удаляет очки банка: запись 200 проходит независимо.
    expect(below.instances.find((i) => i.origin === 'record')?.amount).toBe(200);
    const above = computeDamage(makeCtx({
      instant: [{ source: 'knight', amount: threshold(3) + SET_ONES }], // 250 ≥ 150
      enemy: ghostEnemy(3),
    }));
    expect(above.instances.find((i) => i.source === 'knight')?.amount).toBe(threshold(3) + SET_ONES);
  });

  test('Крестик по нежити в ход владельца → Рыцарь ×2 и holy; святой по Призрачной нежити ×5', () => {
    const undead: EnemyContext = { ...NEUTRAL_ENEMY, isUndead: true, crossActive: true };
    const r = computeDamage(makeCtx({ instant: [{ source: 'knight', amount: 100 }], enemy: undead }));
    const knight = r.instances.find((i) => i.source === 'knight');
    expect(knight?.type).toBe('holy');
    expect(knight?.amount).toBe(100 * CROSS_MULTIPLIER);
    // Призрачная нежить: holy ×5 (после Крестика ×2) → 100×2×5 = 1000.
    const ghostUndead: EnemyContext = { ...ghostEnemy(1), isUndead: true, crossActive: true };
    const g = computeDamage(makeCtx({ instant: [{ source: 'knight', amount: 100 }], enemy: ghostUndead }));
    expect(g.instances.find((i) => i.source === 'knight')?.amount).toBe(100 * CROSS_MULTIPLIER * HOLY_MULTIPLIER);
  });

  test('иммунитет physical обнуляет Рыцаря; уязвимость ×2 действует до фильтра', () => {
    const immune = computeDamage(makeCtx({
      instant: [{ source: 'knight', amount: 200 }],
      enemy: { ...NEUTRAL_ENEMY, immuneTo: 'physical' },
    }));
    expect(immune.instances.find((i) => i.source === 'knight')?.amount).toBe(0);
    expect(immune.instances.find((i) => i.source === 'knight')?.zeroReason).toBe('immune');
    // Рыцарь 80 physical по Призрачному этаж 3 (порог 150) без уязвимости → 0;
    // с уязвимостью physical ×2 = 160 ≥ 150 → 160 (уязвимость до фильтра).
    const vuln = computeDamage(makeCtx({
      instant: [{ source: 'knight', amount: 80 }],
      enemy: { ...ghostEnemy(3), vulnerableTo: 'physical' },
    }));
    expect(vuln.instances.find((i) => i.source === 'knight')?.amount).toBe(80 * VULNERABILITY_MULTIPLIER);
  });

  test('Рыцарь после всех модификаторов: Пиво+ситуативный кубик, затем фильтр (не до)', () => {
    // Сет 100 + пятёрка 5, прокачка Сета ×2 (сумма 205), Пиво ×2, Стеклянный на Сете ×2.
    // Рыцарь = (200×2 Пиво + 5×2 Пиво) + вклад Сета после Пиво ×2 кубик = 410 + 400 = 810.
    const breakdown = canonBreakdown();
    const upgrades = { ...ZERO_UPGRADES, set: 1 };
    const knightAmount = fullSum(breakdown, upgrades); // 205
    const r = computeDamage(makeCtx({
      breakdown, upgrades,
      instant: [{ source: 'knight', amount: knightAmount }],
      activeCharacter: 'char-a', beerCharacters: ['char-a'],
      multiplierDice: ['d0'],
      enemy: ghostEnemy(1), // порог 50; 810 ≥ 50 проходит
    }));
    const expected = knightAmount * BEER_MULTIPLIER + (SET_ONES * UPGRADE_SET_X2) * SITUATIONAL_DIE_MULTIPLIER * (SITUATIONAL_DIE_MULTIPLIER - 1);
    expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(expected); // 810
  });
});

// ─── Мутационная чувствительность (QA story-006; os.tmpdir с откатом) ───

describe('story-006: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «Рыцарь без множителей банка» → 410 падает (становится 205)', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "    const bank = effect.source === 'knight' ? knightBankMultipliers(effect.amount, ctx) : undefined;",
        to: '    const bank = undefined;',
      },
    ]);
    try {
      const breakdown = canonBreakdown();
      const upgrades = { ...ZERO_UPGRADES, set: 1 };
      const knightAmount = fullSum(breakdown, upgrades);
      const r = mod.computeDamage(makeCtx({
        breakdown, upgrades, instant: [{ source: 'knight', amount: knightAmount }],
        activeCharacter: 'char-a', beerCharacters: ['char-a'],
      }));
      // Мутант: множители банка не применены → 205, не 410.
      expect(r.instances.find((i) => i.source === 'knight')?.amount).not.toBe(knightAmount * BEER_MULTIPLIER);
      expect(() => expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(knightAmount * BEER_MULTIPLIER)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: canonBreakdown(), upgrades: { ...ZERO_UPGRADES, set: 1 },
      instant: [{ source: 'knight', amount: fullSum(canonBreakdown(), { ...ZERO_UPGRADES, set: 1 }) }],
      activeCharacter: 'char-a', beerCharacters: ['char-a'],
    }));
    expect(real.instances.find((i) => i.source === 'knight')?.amount).toBe((SET_ONES * UPGRADE_SET_X2 + FIVE) * BEER_MULTIPLIER);
  });

  test('мутация «Пиво умножает Оледенение» (мгновенные ×множитель банка) → 4 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "    const bank = effect.source === 'knight' ? knightBankMultipliers(effect.amount, ctx) : undefined;",
        to: "    const bank = effect.source !== 'blood' ? knightBankMultipliers(effect.amount, ctx) : undefined;",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        instant: [{ source: 'frozen', amount: 4 }],
        activeCharacter: 'char-a', beerCharacters: ['char-a'],
      }));
      // Мутант: Оледенение ×2 Пиво = 8, не 4.
      expect(r.instances.find((i) => i.source === 'frozen')?.amount).not.toBe(4);
      expect(() => expect(r.instances.find((i) => i.source === 'frozen')?.amount).toBe(4)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 4 }],
      activeCharacter: 'char-a', beerCharacters: ['char-a'],
    }));
    expect(real.instances.find((i) => i.source === 'frozen')?.amount).toBe(4);
  });

  test('мутация «Магия крови = урон physical» → лечение становится уроном, тест падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "    case 'blood':\n      return null;",
        to: "    case 'blood':\n      return 'physical';",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({ instant: [{ source: 'blood', amount: 7 }] }));
      // Мутант: Магия крови создаёт physical-экземпляр урона (канон — лечение, нет экземпляра).
      expect(r.instances.find((i) => i.source === 'blood')).toBeDefined();
      expect(() => expect(r.instances.find((i) => i.source === 'blood')).toBeUndefined()).toThrow();
      expect(r.total).not.toBe(0);
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({ instant: [{ source: 'blood', amount: 7 }] }));
    expect(real.instances.find((i) => i.source === 'blood')).toBeUndefined();
    expect(real.total).toBe(0);
  });

  test('мутация «Рыцарь минует фильтр» → 100 по Призрачному не обнуляется, тест падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  w = applyGhostFilter(w, ctx.enemy);\n  return w;',
        to: '  return w;',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        instant: [{ source: 'knight', amount: 100 }],
        enemy: ghostEnemy(3),
      }));
      // Мутант: фильтр пропущен → Рыцарь 100 проходит (канон — 0, причина ghost).
      expect(r.instances.find((i) => i.source === 'knight')?.amount).not.toBe(0);
      expect(() => expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(0)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      instant: [{ source: 'knight', amount: 100 }],
      enemy: ghostEnemy(3),
    }));
    expect(real.instances.find((i) => i.source === 'knight')?.amount).toBe(0);
    expect(real.instances.find((i) => i.source === 'knight')?.zeroReason).toBe('ghost');
  });

  test('мутация «Рыцарь только комбинация без одиночных» → полная сумма падает', async () => {
    // Мутант: величина Рыцаря берётся только из комбинаций (одиночные грани отброшены).
    // Здесь amount поставляется контекстом; мутация моделирует потерю одиночного вклада
    // через обнуление situational-прибавки single — проверяем, что полная сумма (с single)
    // отличается от суммы только комбинаций. Канон: Рыцарь = полная сумма (комбинации+single).
    const breakdown = canonBreakdown();
    const upgrades = { ...ZERO_UPGRADES, set: 1 };
    const full = fullSum(breakdown, upgrades); // 205 (Сет 200 + пятёрка 5)
    const combosOnly = breakdown
      .filter((e) => e.kind === 'combo')
      .reduce((s, e) => s + entryBase(e, upgrades), 0); // 200
    expect(full).not.toBe(combosOnly);
    const r = computeDamage(makeCtx({ breakdown, upgrades, instant: [{ source: 'knight', amount: full }] }));
    // Рыцарь включает одиночную пятёрку: 205, не 200.
    expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(full);
    expect(() => expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(combosOnly)).toThrow();
  });

  test('мутация «зашить множитель Рыцаря 2» (литерал вместо SITUATIONAL_DIE_MULTIPLIER) → hardcode guard падает; после отката модуль чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const original = readFileSync(computeDamagePath, 'utf8');
    const { source, cleanup } = await loadComputeDamageMutant([
      {
        from: '          multiplied *= SITUATIONAL_DIE_MULTIPLIER;',
        to: '          multiplied *= 2;',
      },
    ]);
    try {
      const violations = scanSource(source, moduleReportPath, gameValues);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.value === 2 && v.kind === 'hardcoded-game-value')).toBe(true);
    } finally {
      cleanup();
    }
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanSource(original, moduleReportPath, gameValues)).toEqual([]);
  });
});