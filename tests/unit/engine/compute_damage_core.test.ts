import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Breakdown, ComboBreakdownEntry, SingleBreakdownEntry } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType, DamageType } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  DamageResult,
  EnemyContext,
  InstantEffect,
  InstantSource,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-001 (damage-order): computeDamage — каркас конвейера §4, база по экземплярам,
// типы data-driven. Канон design/RULES.md §4 (порядок/таблица типов/контроль этаж3 порог150)
// и §7 (шкалы); GDD design/gdd/damage-order.md; ADR-0007 (единственный расчёт, база по
// экземплярам, ровно один тип, splitDraw из reducer), ADR-0008 (числа из Registry),
// ADR-0002 (чистота/детерминизм). Тест-кейсы — QA story-001 (AC-1..5). Все проверки
// детерминированы (фикстуры, без Math.random/таймеров/DOM); мутации — во временных копиях
// в os.tmpdir с откатом (rmSync), как в score_roll. Детализация групп/Крестика/фильтра/
// ситуативных/Рыцаря — stories 002–006; здесь каркас, база, типы и порядок.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/damage/compute-damage.ts';

// ─── Детерминированные фикстуры ───

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Пустые группы множителей (каркас конвейера без модификаторов). */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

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

/** Пылающий + Призрачный, этаж 3 (контроль канона: порог 150, иммунитет огонь, уязвимость холод). */
const BURNING_GHOST_F3: EnemyContext = {
  floor: 3, isUndead: false, immuneTo: 'fire', vulnerableTo: 'cold',
  hasGhostFilter: true, crossActive: false,
};

/** Ожидаемый тип источника по таблице §4 (независимая фикстура для сверки). */
const SOURCE_TYPE: Readonly<Record<InstantSource, DamageType | null>> = {
  knight: 'physical', burning: 'fire', frozen: 'cold', electrified: 'physical',
  blood: null, ice: 'cold', magma: 'fire', obsidian: 'physical', dart: 'physical',
};

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage };

/**
 * Загружает мутант compute-damage.ts: единственная runtime-зависимость — registry
 * (импорты core/state — только типы, стираются). Спецификатор registry переписывается
 * на стёртую копию рядом. Мутация обязана найтись в исходнике (иначе тест ошибки, не
 * ложная чувствительность). Откат — rmSync временного каталога.
 */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-compute-damage-mutant-'));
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в score_roll).
    const mod = (await import(pathToFileURL(file).href)) as ComputeDamageModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: база по экземплярам (не по просуммированному банку) ───

describe('story-001 AC-1: база = Σ (очки экземпляра × множитель прокачки своего экземпляра)', () => {
  test('Breakdown [Сет единиц 100, пятёрка 5], все уровни 0 → база 105 (Σ очков экземпляров)', () => {
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), single(5, 'd3')];
    const r = computeDamage(makeCtx({ breakdown }));
    expect(r.total).toBe(105);
    expect(r.instances.map((i) => i.amount)).toEqual([100, 5]);
    expect(r.instances.map((i) => i.base)).toEqual([100, 5]);
    // Сумма без прокачки = канонической базе банка (Σ очков экземпляров).
    const bankSum = breakdown.reduce((s, e) => s + e.score, 0);
    expect(r.total).toBe(bankSum);
  });

  test('пустой Breakdown → 0 (нет экземпляров — нет урона)', () => {
    const r = computeDamage(makeCtx({ breakdown: [] }));
    expect(r.total).toBe(0);
    expect(r.instances).toEqual([]);
  });

  test('база поэкземплярная, не по просуммированному банку: [Сет 100, Каре 100] Сет ур1 → 300, не 400', () => {
    // Если бы база бралась из просуммированного банка (200) и множитель применялся ко
    // всему, результат был бы 400. Канон: только вклад Сета удваивается → 200 + 100 = 300.
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    const r = computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, set: 1 } }));
    expect(r.instances.map((i) => i.amount)).toEqual([200, 100]);
    expect(r.total).toBe(300);
    expect(r.total).not.toBe(400);
  });

  test('чистота: ctx не мутируется; повторный вызов идентичен; результат сериализуем', () => {
    const ctx = makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2']), single(5, 'd3')],
      upgrades: { ...ZERO_UPGRADES, set: 1 },
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: BURNING_GHOST_F3,
    });
    const snapshot = JSON.stringify(ctx);
    const a = computeDamage(ctx);
    const b = computeDamage(ctx);
    expect(JSON.stringify(ctx)).toBe(snapshot); // вход не мутирован
    expect(a).toEqual(b); // детерминизм
    expect(JSON.parse(JSON.stringify(a))).toEqual(a); // сериализуемость
  });
});

// ─── AC-2: поэкземплярная прокачка (только к своему экземпляру) ───

describe('story-001 AC-2: множитель прокачки применяется только к очкам своего экземпляра', () => {
  test('[Сет 100, Каре 100], Сет ур1 (×2), Каре 0 → Сет 200, Каре 100 (не изменился), сумма 300', () => {
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    const r = computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, set: 1 } }));
    expect(r.instances[0].amount).toBe(200);
    expect(r.instances[1].amount).toBe(100);
    expect(r.total).toBe(300);
  });

  test('прокачка Каре не меняет вклад Сета: [Сет 100, Каре 100] Каре ур1 → Сет 100, Каре 200', () => {
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    const r = computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, quad: 1 } }));
    expect(r.instances[0].amount).toBe(100);
    expect(r.instances[1].amount).toBe(200);
    expect(r.total).toBe(300);
  });

  test('одиночная единица — шкала ones, не set: [Сет единиц 100, одиночная 1] ones ур1 → Сет 100, одиночная 20', () => {
    // §7 [ДОПУЩЕНИЕ]: одиночные грани используют собственные шкалы; Сет единиц — шкала set.
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), single(1, 'd3')];
    const r = computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, ones: 1 } }));
    expect(r.instances[0].amount).toBe(100); // Сет не затронут прокачкой ones
    expect(r.instances[1].amount).toBe(registry.tables.single_face_scores[1] * registry.upgrades.ones[1]);
  });

  test('Сет единиц — шкала set (§7): set ур1 удваивает Сет, но не одиночную единицу', () => {
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), single(1, 'd3')];
    const r = computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, set: 1 } }));
    expect(r.instances[0].amount).toBe(registry.tables.combo_scores.set[1] * registry.upgrades.set[1]);
    expect(r.instances[1].amount).toBe(registry.tables.single_face_scores[1]); // ones ур0 = ×1
  });

  test('одиночная пятёрка — шкала fives: fives ур1 → пятёрка ×2, Сет пятерок не затронут', () => {
    const breakdown: Breakdown = [combo('set', 5, ['d0', 'd1', 'd2']), single(5, 'd3')];
    const r = computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, fives: 1 } }));
    expect(r.instances[0].amount).toBe(registry.tables.combo_scores.set[5]);
    expect(r.instances[1].amount).toBe(registry.tables.single_face_scores[5] * registry.upgrades.fives[1]);
  });

  test('все уровни прокачки адресуются registry.upgrades (0..5); уровень 0 = ×1', () => {
    for (const scale of Object.keys(registry.upgrades) as ComboType[]) {
      const entry: Breakdown = scale === 'ones' || scale === 'fives'
        ? [single(scale === 'ones' ? 1 : 5, 'd0')]
        : [combo(scale, 1, ['d0', 'd1', 'd2', 'd3', 'd4'])];
      const baseScore = entry[0].score;
      for (let level = 0; level < registry.upgrades[scale].length; level += 1) {
        const r = computeDamage(makeCtx({ breakdown: entry, upgrades: { ...ZERO_UPGRADES, [scale]: level } }));
        expect(r.instances[0].amount, `${scale} ур${level}`).toBe(baseScore * registry.upgrades[scale][level]);
      }
    }
  });
});

// ─── AC-3: типы урона (закрытый перечень, таблица §4) ───

describe('story-001 AC-3: ровно один тип из damage_types; соответствие источников — таблица §4', () => {
  test('источники → physical/fire/cold по §4; ровно один тип на экземпляр; blood не создаёт урон', () => {
    const sources: InstantSource[] = ['knight', 'burning', 'frozen', 'electrified', 'obsidian', 'ice', 'magma', 'dart', 'blood'];
    const instant: InstantEffect[] = sources.map((source) => ({ source, amount: 10 }));
    const r = computeDamage(makeCtx({ instant }));
    // blood — лечение, урон по врагу не создаёт (экземпляра нет).
    expect(r.instances.length).toBe(sources.length - 1);
    for (const inst of r.instances) {
      expect(inst.source).not.toBe('record'); // только instant-эффекты в этом контексте
      if (inst.source !== 'record') expect(inst.type).toBe(SOURCE_TYPE[inst.source]);
      expect(registry.damageTypes).toContain(inst.type); // ровно один тип из закрытого перечня
    }
    expect(r.instances.some((i) => i.source === 'blood')).toBe(false);
  });

  test('таблично: каждый источник §4 имеет канонический тип (смешанных нет)', () => {
    const table: ReadonlyArray<[InstantSource, DamageType]> = [
      ['knight', 'physical'], ['electrified', 'physical'], ['obsidian', 'physical'], ['dart', 'physical'],
      ['burning', 'fire'], ['magma', 'fire'],
      ['frozen', 'cold'], ['ice', 'cold'],
    ];
    for (const [source, expectedType] of table) {
      const r = computeDamage(makeCtx({ instant: [{ source, amount: 10 }] }));
      expect(r.instances.length).toBe(1);
      expect(r.instances[0].type, source).toBe(expectedType);
    }
  });

  test('урон ЗАПИСИ (банк) — физический; тип экземпляра из закрытого перечня', () => {
    const r = computeDamage(makeCtx({ breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])] }));
    expect(r.instances[0].type).toBe('physical');
    expect(registry.damageTypes).toContain(r.instances[0].type);
  });

  test('Стеклянный — множитель, не источник типа: тип наследуется от комбинации (нет glass-источника)', () => {
    // Стеклянный не вводит отдельный тип/источник урона; он ситуативный множитель к своей
    // комбинации (story-005). Здесь: комбинация остаётся physical, glass не создаёт экземпляр.
    const r = computeDamage(makeCtx({ breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])] }));
    expect(r.instances.every((i) => i.type === 'physical')).toBe(true);
    expect(r.instances.some((i) => (i.source as string) === 'glass')).toBe(false);
  });

  test('святой тип возникает только от Крестика по нежити (не от источника instant)', () => {
    // Ни один instant-источник не даёт holy сам по себе; holy — только шаг Крестика (§4).
    const sources: InstantSource[] = ['knight', 'burning', 'frozen', 'electrified', 'obsidian', 'ice', 'magma', 'dart'];
    const r = computeDamage(makeCtx({ instant: sources.map((source) => ({ source, amount: 10 })) }));
    expect(r.instances.every((i) => i.type !== 'holy')).toBe(true);
    // Крестик по нежити в свой ход → holy.
    const cross = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      enemy: { ...NEUTRAL_ENEMY, isUndead: true, crossActive: true },
    }));
    expect(cross.instances[0].type).toBe('holy');
  });
});

// ─── AC-4: порядок шагов §4 (табличный тест каждого шага + контроль канона) ───

describe('story-001 AC-4: фиксированный порядок база→пассивные→временные→ситуативные→Крестик→иммунитет→уязвимость→фильтр', () => {
  test('контроль канона: этаж 3 порог 150, холод 80 по Пылающему → 160; огонь 200 → иммунитет → 0', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }, { source: 'burning', amount: 200 }],
      enemy: BURNING_GHOST_F3,
    }));
    const cold = r.instances.find((i) => i.source === 'frozen');
    const fire = r.instances.find((i) => i.source === 'burning');
    expect(cold?.amount).toBe(160); // 80×2=160 ≥ 150 → проходит фильтр
    expect(cold?.zeroReason).toBeNull();
    expect(fire?.amount).toBe(0); // иммунитет обнуляет
    expect(fire?.zeroReason).toBe('immune');
  });

  test('база: очки экземпляра × прокачка своего (шаг до групп)', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      upgrades: { ...ZERO_UPGRADES, set: 1 },
    }));
    expect(r.instances[0].base).toBe(registry.tables.combo_scores.set[1] * registry.upgrades.set[1]);
  });

  test('пассивные/временные/ситуативные группы применяются к записи в порядке E4', () => {
    // add/multiply делают порядок различимым: ((100+10)×2)×2 = 440 (пассив add10, врем ×2, сит ×2).
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      modifiers: { passive: [{ add: 10 }], temporary: [{ multiply: 2 }], situational: [{ multiply: 2 }] },
    }));
    expect(r.instances[0].amount).toBe(((100 + 10) * 2) * 2);
  });

  test('Крестик: ×2 по нежити в свой ход → holy; против не-нежити не удваивает', () => {
    const undead = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      enemy: { ...NEUTRAL_ENEMY, isUndead: true, crossActive: true },
    }));
    expect(undead.instances[0].amount).toBe(200);
    expect(undead.instances[0].type).toBe('holy');
    const notUndead = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      enemy: { ...NEUTRAL_ENEMY, isUndead: false, crossActive: true },
    }));
    expect(notUndead.instances[0].amount).toBe(100);
    expect(notUndead.instances[0].type).toBe('physical');
  });

  test('иммунитет обнуляет экземпляр совпадающего типа (между Крестиком и уязвимостью)', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'burning', amount: 200 }],
      enemy: { ...NEUTRAL_ENEMY, immuneTo: 'fire' },
    }));
    expect(r.instances[0].amount).toBe(0);
    expect(r.instances[0].zeroReason).toBe('immune');
  });

  test('уязвимость ×2 к стихии / ×5 к святому, ДО фильтра (включая мгновенные)', () => {
    const cold = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: { ...NEUTRAL_ENEMY, vulnerableTo: 'cold' },
    }));
    expect(cold.instances[0].amount).toBe(160);
    // holy ×5 против Призрачной нежити (Крестик ×2 → holy → уязвимость ×5).
    const holy = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      enemy: { ...NEUTRAL_ENEMY, isUndead: true, crossActive: true, vulnerableTo: 'holy', hasGhostFilter: true, floor: 1 },
    }));
    expect(holy.instances[0].amount).toBe(100 * 2 * 5); // 1000
    expect(holy.instances[0].type).toBe('holy');
  });

  test('фильтр Призрачного к каждому экземпляру отдельно: ниже порога → 0, равный/выше → проходит', () => {
    // этаж 3, порог 150. Экземпляры 100 / 150 / 200 (через instant physical dart).
    const r = computeDamage(makeCtx({
      instant: [{ source: 'dart', amount: 100 }, { source: 'dart', amount: 150 }, { source: 'dart', amount: 200 }],
      enemy: { ...NEUTRAL_ENEMY, hasGhostFilter: true, floor: 3 },
    }));
    expect(r.instances.map((i) => i.amount)).toEqual([0, 150, 200]);
    expect(r.instances[0].zeroReason).toBe('ghost');
  });

  test('перестановка уязвимость/фильтр различима: канон (уязвимость до фильтра) 80→160 проходит; после фильтра дал бы 0', () => {
    // Канонический порядок: 80×2=160 ≥150 → 160. Если фильтр до уязвимости: 80<150→0.
    const canonical = computeDamage(makeCtx({ instant: [{ source: 'frozen', amount: 80 }], enemy: BURNING_GHOST_F3 }));
    expect(canonical.instances[0].amount).toBe(160);
    expect(canonical.instances[0].amount).not.toBe(0);
  });

  test('splitDraw принят в контракте (undefined в превью); не влияет на детерминированный расчёт', () => {
    const base = makeCtx({ breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])] });
    const withSplit = computeDamage({ ...base, splitDraw: 3 });
    const withoutSplit = computeDamage(base);
    expect(withSplit).toEqual(withoutSplit); // раскол — story-005, здесь поле контракта
  });
});

// ─── AC-5: data-driven (hardcode guard модуля чист; числа из реестра) ───

describe('story-001 AC-5: числа адресуются реестром; игровых литералов в модуле нет', () => {
  test('статический скан: compute-damage.ts чист от игровых литералов (1/2/5/50/150 и пр.)', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(scanSource(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('изоляция engine: compute-damage.ts без запрещённых импортов/обращений (RNG/часы/DOM)', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(scanIsolation(source, moduleReportPath)).toEqual([]);
  });

  test('шкалы — registry.upgrades, типы — registry.damageTypes, множители §4 — damage_multipliers', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(source).toContain('registry.upgrades');
    expect(source).toContain('registry.damageTypes');
    expect(source).toContain('registry.tables.damage_multipliers');
    // Ложные каналы аудита 2026-11-26 (F1a/F1b/F1c) множители §4 больше не адресуют.
    expect(source).not.toContain('registry.tables.upgrade_multipliers');
    expect(source).not.toContain('registry.constants.dice_count');
    expect(source).not.toContain('registry.formulas.ghost_threshold');
  });

  test('порог Призрачного data-driven: коэффициент из damage_multipliers × этаж (не зашитое 150)', () => {
    // этаж 1 → порог 50; этаж 3 → 150; этаж 5 → 250. Коэффициент из реестра, не литерал.
    const base = registry.tables.damage_multipliers.ghost_threshold_per_floor;
    for (const floor of [1, 3, 5]) {
      const r = computeDamage(makeCtx({
        instant: [{ source: 'dart', amount: base * floor }],
        enemy: { ...NEUTRAL_ENEMY, hasGhostFilter: true, floor },
      }));
      expect(r.instances[0].amount, `этаж ${floor}: ровно порог проходит`).toBe(base * floor);
    }
  });

  test('закрытый перечень типов совпадает с registry.damageTypes (physical/fire/cold/holy)', () => {
    expect([...registry.damageTypes].sort()).toEqual(['cold', 'fire', 'holy', 'physical']);
  });
});

// ─── Мутационная чувствительность (QA story-001; os.tmpdir с откатом) ───

describe('story-001: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «база по просуммированному банку с множителем на всё» → поэкземплярный тест падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  for (const entry of ctx.breakdown) {\n    const base = instanceBase(entry, ctx.upgrades);',
        to: '  const bankTotal = ctx.breakdown.reduce((s, e) => s + e.score, 0);\n  const bankMult = registry.upgrades.set[ctx.upgrades.set];\n  for (const entry of ctx.breakdown) {\n    const base = bankTotal * bankMult;',
      },
    ]);
    try {
      const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
      const r = mod.computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, set: 1 } }));
      // Мутант: каждый экземпляр = банк(200)×2 = 400 → сумма 800, не 300.
      expect(r.total).not.toBe(300);
      expect(r.instances[0].amount).not.toBe(200);
      expect(() => expect(r.total).toBe(300)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: поэкземплярная база 300.
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    expect(computeDamage(makeCtx({ breakdown, upgrades: { ...ZERO_UPGRADES, set: 1 } })).total).toBe(300);
  });

  test('мутация «множитель на весь банк (константный ×2 всем)» → непрокачанный сосед меняется, тест падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  return entry.score * registry.upgrades[scale][level];',
        to: '  return entry.score * Object.values(registry.tables.upgrade_multipliers)[0];',
      },
    ]);
    try {
      // Мутант: КАЖДЫЙ экземпляр ×2 независимо от своей прокачки. При всех уровнях 0
      // канон даёт [100, 100]; мутант даёт [200, 200] — непрокачанный сосед усилен.
      const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
      const r = mod.computeDamage(makeCtx({ breakdown, upgrades: ZERO_UPGRADES }));
      expect(r.instances.map((i) => i.amount)).not.toEqual([100, 100]);
      expect(() => expect(r.instances.map((i) => i.amount)).toEqual([100, 100])).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: при всех уровнях 0 оба экземпляра без удвоения.
    const breakdown: Breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    const r = computeDamage(makeCtx({ breakdown, upgrades: ZERO_UPGRADES }));
    expect(r.instances.map((i) => i.amount)).toEqual([100, 100]);
  });

  test('мутация «Поджигание physical» → тип fire нарушен, тест падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "    case 'burning':\n    case 'magma':\n      return 'fire';",
        to: "    case 'burning':\n      return 'physical';\n    case 'magma':\n      return 'fire';",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({ instant: [{ source: 'burning', amount: 10 }] }));
      expect(r.instances[0].type).not.toBe('fire');
      expect(() => expect(r.instances[0].type).toBe('fire')).toThrow();
      // Иммунитет к огню больше не обнуляет Поджигание (тип стал physical).
      const immune = mod.computeDamage(makeCtx({
        instant: [{ source: 'burning', amount: 200 }],
        enemy: { ...NEUTRAL_ENEMY, immuneTo: 'fire' },
      }));
      expect(immune.instances[0].amount).not.toBe(0);
    } finally {
      cleanup();
    }
    expect(computeDamage(makeCtx({ instant: [{ source: 'burning', amount: 10 }] })).instances[0].type).toBe('fire');
  });

  test('мутация порядка «фильтр до уязвимости» → контроль канона 160 падает (становится 0)', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  w = applyVulnerability(w, ctx.enemy);\n  w = applyGhostFilter(w, ctx.enemy);',
        to: '  w = applyGhostFilter(w, ctx.enemy);\n  w = applyVulnerability(w, ctx.enemy);',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({ instant: [{ source: 'frozen', amount: 80 }], enemy: BURNING_GHOST_F3 }));
      // Мутант: фильтр сначала (80<150→0), затем уязвимость (0×2=0) → 0, не 160.
      expect(r.instances[0].amount).not.toBe(160);
      expect(() => expect(r.instances[0].amount).toBe(160)).toThrow();
    } finally {
      cleanup();
    }
    expect(computeDamage(makeCtx({ instant: [{ source: 'frozen', amount: 80 }], enemy: BURNING_GHOST_F3 })).instances[0].amount).toBe(160);
  });

  test('мутация «зашить порог 150» → hardcode guard падает; после отката модуль чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const original = readFileSync(computeDamagePath, 'utf8');
    const { source, cleanup } = await loadComputeDamageMutant([
      {
        from: '  const threshold = GHOST_BASE * enemy.floor;',
        to: '  const threshold = 150;',
      },
    ]);
    try {
      const violations = scanSource(source, moduleReportPath, gameValues);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.value === 150 && v.kind === 'hardcoded-game-value')).toBe(true);
    } finally {
      cleanup();
    }
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanSource(original, moduleReportPath, gameValues)).toEqual([]);
  });
});