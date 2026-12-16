import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { ComboBreakdownEntry, DieInstance, SingleBreakdownEntry } from '../../../src/engine/src/core/state';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { nextInt } from '../../../src/engine/src/core/rng-draws';
import { registry } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  DamageInstanceResult,
  EnemyContext,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-005 (damage-order): Стеклянный/Обсидиановый — ситуативные множители, стаки, раскол.
// Канон design/RULES.md §4 (E4: ×2 к СВОЕЙ комбинации мгновенно, стаки ×2×2; пример
// 1,1,1,5,2 → мгновенно 200 банк 205, два Стеклянных → 400 банк 405; урон→банк→разрушение),
// §12 (Обсидиановый: мгновенный эффект, стрит 125/250, single не срабатывает, раскол 1/6
// грань×obsidian_split_multiplier отдельным экземпляром, кубик выводится). ADR-0007
// (splitDraw — сырая грань д6 из reducer, undefined в превью; computeDamage решает раскол),
// ADR-0006 (раскол — мировой RNG), ADR-0008 (числа из Registry). Тест-кейсы — QA story-005
// (AC-1..5). Детерминированные фикстуры, без DOM/таймеров/Math.random; мутации — во
// временных копиях в os.tmpdir с откатом (rmSync), как в compute_damage_core/multiplier_groups.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const moduleReportPath = 'src/engine/src/damage/compute-damage.ts';
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

// ─── Детерминированные фикстуры ───

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Пустые generic-группы (Пиво/кубики адресуются полями контекста, не этими списками). */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

/** Ситуативный ×2 кубика-множителя (§4 E4, §12) — damage_multipliers.situational_die_multiplier. */
const SITUATIONAL_DIE_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier;
/** Крестик ×2 по нежити (§4/§10) — damage_multipliers.cross_multiplier. */
const CROSS_MULTIPLIER = registry.tables.damage_multipliers.cross_multiplier;
/** Уязвимость ×2 к совпавшей стихии (§4/§8.3) — damage_multipliers.vulnerability_multiplier. */
const VULNERABILITY_MULTIPLIER = registry.tables.damage_multipliers.vulnerability_multiplier;
/** Множитель раскола Обсидианового (грань×6) из реестра (ADR-0008). */
const SPLIT_MULT = registry.constants.obsidian_split_multiplier;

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

/** Кубик стола (DieInstance) с заданными id/гранью/типом; прочие поля — нейтральные. */
function tableDie(id: string, face: number, type: DieInstance['type']): DieInstance {
  return {
    id, face, type, owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false,
  };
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

/** Канонический пример §4: `1,1,1,5,2` — Сет единиц (d0,d1,d2) + обособленная пятёрка (d3). */
function canonBreakdown(): readonly (ComboBreakdownEntry | SingleBreakdownEntry)[] {
  return [combo('set', 1, ['d0', 'd1', 'd2']), single(5, 'd3')];
}

const SET_ONES = registry.tables.combo_scores.set[1]; // 100
const FIVE = registry.tables.single_face_scores[5]; // 5
const SMALL_STRAIGHT = registry.tables.combo_scores.small_straight; // 125
const BIG_STRAIGHT = registry.tables.combo_scores.big_straight; // 250

/** Призрачный враг на этаже (порог коэффициент×этаж), уязвим к holy (ghost_variant). */
function ghostEnemy(floor: number): EnemyContext {
  return { ...NEUTRAL_ENEMY, floor, hasGhostFilter: true, vulnerableTo: 'holy' };
}

/** Ситуативные экземпляры (кубик-множитель породил мгновенный урон своей комбинации). */
function situationalInstances(r: { instances: readonly DamageInstanceResult[] }): DamageInstanceResult[] {
  return r.instances.filter((i) => i.situationalDie !== undefined && i.splitsDie !== true);
}
/** Экземпляры раскола Обсидианового (splitsDie). */
function splitInstances(r: { instances: readonly DamageInstanceResult[] }): DamageInstanceResult[] {
  return r.instances.filter((i) => i.splitsDie === true);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage };

/**
 * Загружает мутант compute-damage.ts (как в compute_damage_core/multiplier_groups):
 * registry стирается рядом, типовые импорты core/state стираются. Мутация обязана найтись
 * в исходнике (иначе тест ошибки, не ложная чувствительность). Откат — rmSync.
 */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-situational-dice-mutant-'));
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

// ─── AC-1: ситуативный ×2 к своей комбинации мгновенно; стаки ×2×2; канон 1,1,1,5,2 ───

describe('story-005 AC-1: Стеклянный/Обсидиановый ×2 к СВОЕЙ комбинации мгновенно; стаки ×2×2', () => {
  test('канон §4: 1,1,1,5,2 один Стеклянный на единице → мгновенно 200, банк 205 (пятёрка обособленная)', () => {
    const r = computeDamage(makeCtx({
      breakdown: canonBreakdown(),
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'glass')],
    }));
    // Банк (запись): Сет ×2 = 200, пятёрка обособленная 5 → банк 205.
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record.map((i) => i.amount)).toEqual([SET_ONES * SITUATIONAL_DIE_MULTIPLIER, FIVE]); // [200, 5]
    expect(record.reduce((s, i) => s + i.amount, 0)).toBe(205); // банк 205
    // Мгновенный урон Стеклянного — отдельный экземпляр 200 (100×2), не часть банка.
    const sit = situationalInstances(r);
    expect(sit.length).toBe(1);
    expect(sit[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER); // мгновенно 200
    expect(sit[0].situationalDie).toBe('d0');
    expect(sit[0].origin).toBe('instant');
    expect(sit[0].breaksDie).toBe(true);
    // Пятёрка обособленная не удваивается и не создаёт мгновенного экземпляра.
    expect(sit.some((i) => i.situationalDie === 'd3')).toBe(false);
  });

  test('канон §4: две 1 — Стеклянные в Сете → мгновенно 400 (100×2×2), банк 405', () => {
    const r = computeDamage(makeCtx({
      breakdown: canonBreakdown(),
      multiplierDice: ['d0', 'd1'],
      tableDice: [tableDie('d0', 1, 'glass'), tableDie('d1', 1, 'glass')],
    }));
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record.map((i) => i.amount)).toEqual([SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER, FIVE]); // [400, 5]
    expect(record.reduce((s, i) => s + i.amount, 0)).toBe(405); // банк 405
    // Два кубика → два мгновенных экземпляра по 400 (стаки ×2×2 к своей комбинации).
    const sit = situationalInstances(r);
    expect(sit.length).toBe(2);
    expect(sit.map((i) => i.amount)).toEqual([SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER, SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER]);
    expect(sit.map((i) => i.situationalDie)).toEqual(['d0', 'd1']);
  });

  test('Стеклянный на обособленной пятёрке (single) → множителя нет, мгновенного нет, банк 105', () => {
    const r = computeDamage(makeCtx({
      breakdown: canonBreakdown(),
      multiplierDice: ['d3'],
      tableDice: [tableDie('d3', 5, 'glass')],
    }));
    expect(situationalInstances(r).length).toBe(0); // single — не комбинация (§1/§12)
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record.map((i) => i.amount)).toEqual([SET_ONES, FIVE]); // [100, 5]
    expect(record.reduce((s, i) => s + i.amount, 0)).toBe(105);
  });

  test('Обсидиановый в Сете единиц → мгновенный физический экземпляр ×2; стаки с другим кубиком', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0', 'd1'],
      tableDice: [tableDie('d0', 1, 'obsidian'), tableDie('d1', 1, 'glass')],
    }));
    const sit = situationalInstances(r);
    expect(sit.length).toBe(2);
    expect(sit.every((i) => i.type === 'physical')).toBe(true);
    expect(sit.every((i) => i.amount === SET_ONES * SITUATIONAL_DIE_MULTIPLIER * SITUATIONAL_DIE_MULTIPLIER)).toBe(true); // 400
    expect(sit.find((i) => i.situationalDie === 'd0')?.source).toBe('obsidian');
  });

  test('контекст не мутируется; повторный вызов идентичен; результат сериализуем', () => {
    const ctx = makeCtx({
      breakdown: canonBreakdown(),
      multiplierDice: ['d0', 'd1'],
      tableDice: [tableDie('d0', 1, 'glass'), tableDie('d1', 1, 'obsidian')],
      splitDraw: 1,
    });
    const snapshot = JSON.stringify(ctx);
    const first = computeDamage(ctx);
    const second = computeDamage(ctx);
    expect(JSON.stringify(ctx)).toBe(snapshot);
    expect(second).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

// ─── AC-2: порядок E4 урон→банк→разрушение (признак); стрит 125/250; single не срабатывает ───

describe('story-005 AC-2: E4 урон комбинации → банк → разрушение (признак); стрит; single не срабатывает', () => {
  test('Стеклянный в Сете: урон комбинации (мгновенно) и банк присутствуют; признак разрушения breaksDie', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'glass')],
    }));
    // Урон комбинации (запись) и мгновенный урон — оба вычислены; банк = сумма записи.
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER); // 200 (банк)
    const sit = situationalInstances(r);
    expect(sit[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER); // 200 мгновенно
    // Признак разрушения — только ПОСЛЕ урона/банка (reducer применяет); здесь величина+признак.
    expect(sit[0].breaksDie).toBe(true);
    expect(sit[0].situationalDie).toBe('d0');
    // computeDamage не удаляет кубик и не меняет банк: ctx.breakdown/tableDice нетронуты.
    expect(r.instances.some((i) => i.splitsDie === true)).toBe(false); // Стеклянный не раскалывается
  });

  test('малый стрит с Обсидиановым → мгновенно величина стрита 125 ×2 = 250', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('small_straight', 0, ['d0', 'd1', 'd2', 'd3', 'd4'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'obsidian')],
    }));
    const sit = situationalInstances(r);
    expect(sit.length).toBe(1);
    expect(sit[0].base).toBe(SMALL_STRAIGHT * SITUATIONAL_DIE_MULTIPLIER); // 125×2 = 250
    expect(sit[0].amount).toBe(SMALL_STRAIGHT * SITUATIONAL_DIE_MULTIPLIER);
  });

  test('большой стрит с Обсидиановым → мгновенно величина стрита 250 ×2 = 500', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('big_straight', 0, ['d0', 'd1', 'd2', 'd3', 'd4'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 2, 'obsidian')],
    }));
    const sit = situationalInstances(r);
    expect(sit[0].base).toBe(BIG_STRAIGHT * SITUATIONAL_DIE_MULTIPLIER); // 250×2 = 500
    expect(sit[0].amount).toBe(BIG_STRAIGHT * SITUATIONAL_DIE_MULTIPLIER);
  });

  test('одиночная зачётная грань с Обсидиановым (single) → не срабатывает (не комбинация §1)', () => {
    const r = computeDamage(makeCtx({
      breakdown: [single(1, 'd0'), single(5, 'd1')],
      multiplierDice: ['d0', 'd1'],
      tableDice: [tableDie('d0', 1, 'obsidian'), tableDie('d1', 5, 'obsidian')],
      splitDraw: 1,
    }));
    expect(situationalInstances(r).length).toBe(0);
    expect(splitInstances(r).length).toBe(0); // раскол только при срабатывании комбинации
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record.map((i) => i.amount)).toEqual([registry.tables.single_face_scores[1], FIVE]);
  });
});

// ─── AC-3: раскол Обсидианового 1/6 по сиду; урон грань×6; кубик выводится; два draw ───

describe('story-005 AC-3: раскол Обсидианового splitDraw===1 → грань×6 отдельным экземпляром, кубик выводится', () => {
  test('splitDraw=1, грань кубика 4 → урон раскола 4×6=24 отдельным physical-экземпляром, splitsDie', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      splitDraw: 1,
    }));
    const splits = splitInstances(r);
    expect(splits.length).toBe(1);
    expect(splits[0].base).toBe(4 * SPLIT_MULT); // 24
    expect(splits[0].amount).toBe(4 * SPLIT_MULT);
    expect(splits[0].type).toBe('physical');
    expect(splits[0].splitsDie).toBe(true);
    expect(splits[0].situationalDie).toBe('d0');
    // Мгновенный урон комбинации тоже присутствует (отдельный экземпляр), раскол — ещё один.
    const sit = situationalInstances(r);
    expect(sit.length).toBe(1);
    expect(sit[0].amount).toBe(registry.tables.combo_scores.set[4] * SITUATIONAL_DIE_MULTIPLIER); // 40×2=80
  });

  test('splitDraw=2..6 → раскола нет, кубик остаётся (splitsDie отсутствует); мгновенный урон есть', () => {
    for (const draw of [2, 3, 4, 5, 6]) {
      const r = computeDamage(makeCtx({
        breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
        multiplierDice: ['d0'],
        tableDice: [tableDie('d0', 4, 'obsidian')],
        splitDraw: draw,
      }));
      expect(splitInstances(r).length, `splitDraw=${draw}`).toBe(0);
      const sit = situationalInstances(r);
      expect(sit.length).toBe(1);
      expect(sit[0].breaksDie).toBe(true); // ломается от комбинации, но не раскалывается
      expect(sit[0].splitsDie).toBeUndefined();
    }
  });

  test('два Обсидиановых — два draw: каждый сработавший кубик проверяется своей гранью раскола', () => {
    // Два Обсидиановых в Сете; splitDraw — одна сырая грань на срабатывание. При draw=1
    // раскалываются оба (каждый — отдельный экземпляр раскола грань×6); при draw≠1 — ни один.
    const breakdown = [combo('set', 1, ['d0', 'd1', 'd2'])];
    const tableDice = [tableDie('d0', 2, 'obsidian'), tableDie('d1', 3, 'obsidian')];
    const split = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0', 'd1'], tableDice, splitDraw: 1 }));
    const splits = splitInstances(split);
    expect(splits.length).toBe(2); // два срабатывания → два раскола
    expect(splits.map((i) => i.base)).toEqual([2 * SPLIT_MULT, 3 * SPLIT_MULT]); // грани 2 и 3 ×6
    expect(splits.map((i) => i.situationalDie)).toEqual(['d0', 'd1']);
    const noSplit = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0', 'd1'], tableDice, splitDraw: 4 }));
    expect(splitInstances(noSplit).length).toBe(0);
    expect(situationalInstances(noSplit).length).toBe(2); // мгновенный урон обоих есть
  });

  test('раскол детерминирован по сиду: мировой RNG (nextInt(world,6)+1) воспроизводим; один сид → один итог', () => {
    // Сид 3: первый draw мирового потока = 1 (раскол); сид 1: первый draw = 4 (нет раскола).
    const streams3 = createRngStreams(3);
    const streams1 = createRngStreams(1);
    expect(streams3.ok && streams1.ok).toBe(true);
    if (!streams3.ok || !streams1.ok) return;
    const draw3 = nextInt(streams3.streams.world, registry.constants.dice_count + 1).value + 1; // д6
    const draw1 = nextInt(streams1.streams.world, registry.constants.dice_count + 1).value + 1;
    expect(draw3).toBe(1);
    expect(draw1).not.toBe(1);
    const breakdown = [combo('set', 4, ['d0', 'd1', 'd2'])];
    const tableDice = [tableDie('d0', 4, 'obsidian')];
    const r3 = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'], tableDice, splitDraw: draw3 }));
    const r1 = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'], tableDice, splitDraw: draw1 }));
    expect(splitInstances(r3).length).toBe(1); // сид 3 → раскол
    expect(splitInstances(r1).length).toBe(0); // сид 1 → нет
    // Повтор того же сида → идентичный результат (детерминизм).
    const r3again = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'], tableDice, splitDraw: draw3 }));
    expect(r3again).toEqual(r3);
  });

  test('раскол — отдельный экземпляр урона (не подмешан в мгновенный урон комбинации/банк)', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      splitDraw: 1,
    }));
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record[0].amount).toBe(registry.tables.combo_scores.set[4] * SITUATIONAL_DIE_MULTIPLIER); // банк 80, без раскола
    const sit = situationalInstances(r);
    expect(sit[0].amount).toBe(registry.tables.combo_scores.set[4] * SITUATIONAL_DIE_MULTIPLIER); // мгновенно 80, без раскола
    const splits = splitInstances(r);
    expect(splits[0].amount).toBe(4 * SPLIT_MULT); // раскол 24 — отдельный экземпляр
    expect(r.total).toBe(record[0].amount + sit[0].amount + splits[0].amount);
  });
});

// ─── AC-4: тип и фильтры (Обсидиановый physical; Стеклянный наследует; иммунитет/уязвимость/фильтр) ───

describe('story-005 AC-4: Обсидиановый physical; Стеклянный наследует тип; иммунитет/уязвимость/фильтр', () => {
  test('Обсидиановый (комбинация и раскол) — physical по Призрачному: порог фильтрует независимо', () => {
    // Этаж 3, порог 150. Сет четвёрок 40×2=80 < 150 → фильтр обнуляет мгновенный; раскол 4×6=24 < 150 → 0.
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      splitDraw: 1,
      enemy: ghostEnemy(3),
    }));
    const sit = situationalInstances(r);
    expect(sit[0].type).toBe('physical');
    expect(sit[0].amount).toBe(0);
    expect(sit[0].zeroReason).toBe('ghost');
    const splits = splitInstances(r);
    expect(splits[0].type).toBe('physical');
    expect(splits[0].amount).toBe(0);
    expect(splits[0].zeroReason).toBe('ghost');
  });

  test('Обсидиановый physical подлежит иммунитету (immune_to physical → 0, причина immune)', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'obsidian')],
      splitDraw: 1,
      enemy: { ...NEUTRAL_ENEMY, immuneTo: 'physical' },
    }));
    const sit = situationalInstances(r);
    expect(sit[0].amount).toBe(0);
    expect(sit[0].zeroReason).toBe('immune');
    const splits = splitInstances(r);
    expect(splits[0].amount).toBe(0);
    expect(splits[0].zeroReason).toBe('immune');
  });

  test('Стеклянный наследует тип комбинации (physical); Крестик по нежити делает ситуативный holy', () => {
    // Без Крестика — physical (наследует тип записи).
    const plain = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'glass')],
    }));
    expect(situationalInstances(plain)[0].type).toBe('physical');
    // Крестик по нежити в свой ход → ситуативный экземпляр holy (×2), как запись.
    const cross = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'glass')],
      enemy: { ...NEUTRAL_ENEMY, isUndead: true, crossActive: true },
    }));
    const sit = situationalInstances(cross);
    expect(sit[0].type).toBe('holy');
    expect(sit[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER * CROSS_MULTIPLIER); // 100×2(кубик)×2(Крестик)=400
  });

  test('уязвимость применяется к ситуативному/расколу до фильтра (×2 physical по уязвимому)', () => {
    // Этаж 3, порог 150; уязвимость к physical. Сет 40×2=80 → ×2=160 ≥150 → проходит.
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      enemy: { ...ghostEnemy(3), vulnerableTo: 'physical' },
    }));
    const sit = situationalInstances(r);
    expect(sit[0].amount).toBe(registry.tables.combo_scores.set[4] * SITUATIONAL_DIE_MULTIPLIER * VULNERABILITY_MULTIPLIER); // 160
    expect(sit[0].zeroReason).toBeNull();
  });

  test('отфильтрованный Призрачным урон не переносится на другую комбинацию', () => {
    // Две комбинации: Сет единиц (с Обсидиановым, 100×2=200 ≥150 проходит) и Каре двоек
    // (без кубика, 40 < 150 фильтруется). Фильтр поэкземплярный: сосед не усиливается/не переносится.
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 2, ['d3', 'd4', 'd5', 'd6'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 1, 'obsidian')],
      enemy: ghostEnemy(3),
    }));
    const sit = situationalInstances(r);
    expect(sit.length).toBe(1); // только Сет с кубиком
    expect(sit[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER); // 200 проходит
    const record = r.instances.filter((i) => i.origin === 'record');
    expect(record[1].amount).toBe(0); // Каре 40 < 150 → фильтр
    expect(record[1].zeroReason).toBe('ghost');
    // Мгновенный урон Обсидианового не «перетекает» в отфильтрованное Каре.
    expect(sit[0].situationalDie).toBe('d0');
  });
});

// ─── AC-5: превью без раскола (splitDraw undefined); детерминированная часть; RNG не потреблён ───

describe('story-005 AC-5: превью splitDraw undefined → детерминированный урон показан, раскол не включён, RNG не потреблён', () => {
  test('splitDraw undefined → раскола нет; мгновенный урон комбинации показан; кубик не выводится расколом', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      // splitDraw отсутствует (превью)
    }));
    expect(splitInstances(r).length).toBe(0);
    const sit = situationalInstances(r);
    expect(sit.length).toBe(1);
    expect(sit[0].amount).toBe(registry.tables.combo_scores.set[4] * SITUATIONAL_DIE_MULTIPLIER); // 80 детерминированно
    expect(sit[0].splitsDie).toBeUndefined();
  });

  test('превью=факт по детерминированной части: без splitDraw и с splitDraw≠1 запись/мгновенный идентичны', () => {
    const breakdown = [combo('set', 4, ['d0', 'd1', 'd2'])];
    const tableDice = [tableDie('d0', 4, 'obsidian')];
    const preview = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'], tableDice }));
    const factNoSplit = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'], tableDice, splitDraw: 5 }));
    // Детерминированная часть (запись + мгновенный урон комбинации, без раскола) идентична.
    expect(preview.instances.filter((i) => i.splitsDie !== true))
      .toEqual(factNoSplit.instances.filter((i) => i.splitsDie !== true));
    expect(preview.total).toBe(factNoSplit.total);
  });

  test('превью не потребляет RNG: computeDamage чист (ctx/RNG не меняются); раскол только по готовому splitDraw', () => {
    const streams = createRngStreams(3);
    expect(streams.ok).toBe(true);
    if (!streams.ok) return;
    const worldBefore = JSON.stringify(streams.streams.world);
    const ctx = makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      // splitDraw undefined — превью; модуль не должен сам извлекать грань
    });
    const ctxSnapshot = JSON.stringify(ctx);
    const r = computeDamage(ctx);
    expect(splitInstances(r).length).toBe(0); // раскол не показан без splitDraw
    expect(JSON.stringify(ctx)).toBe(ctxSnapshot); // ctx не мутирован
    expect(JSON.stringify(streams.streams.world)).toBe(worldBefore); // RNG не потреблён
    // Повторный вызов идентичен (нет скрытого состояния/потребления).
    expect(computeDamage(ctx)).toEqual(r);
  });

  test('нерасколовшийся Обсидиановый остаётся на столе: splitsDie нет, breaksDie от комбинации есть', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'],
      tableDice: [tableDie('d0', 4, 'obsidian')],
      splitDraw: 6,
    }));
    const sit = situationalInstances(r);
    expect(sit[0].splitsDie).toBeUndefined(); // не расколот
    expect(sit[0].breaksDie).toBe(true); // ломается от комбинации (E4), но раскола нет
    expect(splitInstances(r).length).toBe(0);
  });
});

// ─── Data-driven / изоляция (ADR-0008/0001): модуль чист от игровых литералов и запрещённых API ───

describe('story-005: числа адресуются реестром; изоляция engine (без RNG/часов/DOM)', () => {
  test('hardcode guard: compute-damage.ts чист от игровых литералов (раскол ×6 из реестра)', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(scanSource(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('изоляция: compute-damage.ts без Math.random/Date.now/запрещённых импортов', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(scanIsolation(source, moduleReportPath)).toEqual([]);
  });

  test('раскол адресует registry.constants.obsidian_split_multiplier; стриты — combo_scores', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(source).toContain('registry.constants.obsidian_split_multiplier');
    expect(SMALL_STRAIGHT).toBe(registry.tables.combo_scores.small_straight);
    expect(BIG_STRAIGHT).toBe(registry.tables.combo_scores.big_straight);
    expect(SPLIT_MULT).toBe(registry.constants.obsidian_split_multiplier);
  });
});

// ─── Мутационная чувствительность (QA story-005; os.tmpdir с откатом) ───

describe('story-005: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «множитель на весь банк» (×2 каждому экземпляру записи) → банк 205 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "  if (entry.kind !== 'combo' || ctx.multiplierDice === undefined) return value;\n"
          + '  let v = value;\n'
          + '  for (const die of entry.dice) {\n'
          + '    if (ctx.multiplierDice.includes(die)) v *= SITUATIONAL_DIE_MULTIPLIER;\n'
          + '  }\n'
          + '  return v;',
        to: '  if (ctx.multiplierDice === undefined || ctx.multiplierDice.length === 0) return value;\n'
          + '  return value * SITUATIONAL_DIE_MULTIPLIER;',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: canonBreakdown(), multiplierDice: ['d0'], tableDice: [tableDie('d0', 1, 'glass')],
      }));
      const record = r.instances.filter((i) => i.origin === 'record');
      // Мутант: пятёрка тоже ×2 → банк 210 ≠ канонический 205.
      const bank = record.reduce((s, i) => s + i.amount, 0);
      expect(bank).not.toBe(205);
      expect(() => expect(bank).toBe(205)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: canonBreakdown(), multiplierDice: ['d0'], tableDice: [tableDie('d0', 1, 'glass')],
    }));
    const bank = real.instances.filter((i) => i.origin === 'record').reduce((s, i) => s + i.amount, 0);
    expect(bank).toBe(205);
  });

  test('мутация «разрушение до урона» (признак breaksDie без урона комбинации) → E4 порядок падает', async () => {
    // Мутант: ситуативный экземпляр помечен разрушенным, но величина урона обнулена
    // (кубик «ломается» до нанесения урона) — канон требует урон→банк→разрушение.
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '      const w = runPipeline(situational, comboType, ctx, null);\n'
          + '      out.push({\n'
          + "        origin: 'instant',\n"
          + "        source: die.type === 'obsidian' ? 'obsidian' : 'record',\n"
          + '        type: w.type,\n'
          + '        base: situational,\n'
          + '        amount: w.value,',
        to: '      const w = runPipeline(situational, comboType, ctx, null);\n'
          + '      out.push({\n'
          + "        origin: 'instant',\n"
          + "        source: die.type === 'obsidian' ? 'obsidian' : 'record',\n"
          + '        type: w.type,\n'
          + '        base: situational,\n'
          + '        amount: 0,',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
        multiplierDice: ['d0'], tableDice: [tableDie('d0', 1, 'glass')],
      }));
      const sit = situationalInstances(r);
      // Мутант: разрушение есть (breaksDie), но урон 0 — порядок E4 нарушен.
      expect(sit[0].breaksDie).toBe(true);
      expect(sit[0].amount).not.toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER);
      expect(() => expect(sit[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'], tableDice: [tableDie('d0', 1, 'glass')],
    }));
    expect(situationalInstances(real)[0].amount).toBe(SET_ONES * SITUATIONAL_DIE_MULTIPLIER);
  });

  test('мутация «раскол не по сиду» (раскол при любом splitDraw) → splitDraw≠1 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "      if (die.type === 'obsidian' && ctx.splitDraw === SPLIT_FACE) {",
        to: "      if (die.type === 'obsidian') {",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
        multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')], splitDraw: 5,
      }));
      // Мутант: раскол при draw=5 (не по сиду) → есть экземпляр раскола, канон — нет.
      expect(splitInstances(r).length).not.toBe(0);
      expect(() => expect(splitInstances(r).length).toBe(0)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')], splitDraw: 5,
    }));
    expect(splitInstances(real).length).toBe(0);
  });

  test('мутация «Обсидиановый holy» (тип раскола holy вместо physical) → тип/иммунитет падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "        const sw = runPipeline(splitAmount, 'physical', ctx, null);",
        to: "        const sw = runPipeline(splitAmount, 'holy', ctx, null);",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
        multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')], splitDraw: 1,
      }));
      const splits = splitInstances(r);
      expect(splits[0].type).not.toBe('physical');
      expect(() => expect(splits[0].type).toBe('physical')).toThrow();
      // Иммунитет к physical больше не обнуляет раскол (тип стал holy).
      const immune = mod.computeDamage(makeCtx({
        breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
        multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')], splitDraw: 1,
        enemy: { ...NEUTRAL_ENEMY, immuneTo: 'physical' },
      }));
      expect(splitInstances(immune)[0].amount).not.toBe(0);
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')], splitDraw: 1,
      enemy: { ...NEUTRAL_ENEMY, immuneTo: 'physical' },
    }));
    expect(splitInstances(real)[0].type).toBe('physical');
    expect(splitInstances(real)[0].amount).toBe(0);
  });

  test('мутация «превью потребляет RNG» (раскол без splitDraw) → превью без RNG падает', async () => {
    // Мутант: раскол показывается даже при splitDraw undefined (превью «потребляет» раскол).
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "      if (die.type === 'obsidian' && ctx.splitDraw === SPLIT_FACE) {",
        to: "      if (die.type === 'obsidian' && (ctx.splitDraw === SPLIT_FACE || ctx.splitDraw === undefined)) {",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
        multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')],
        // splitDraw undefined — превью
      }));
      // Мутант: раскол в превью → есть экземпляр раскола, канон — нет (RNG не потреблён).
      expect(splitInstances(r).length).not.toBe(0);
      expect(() => expect(splitInstances(r).length).toBe(0)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: [combo('set', 4, ['d0', 'd1', 'd2'])],
      multiplierDice: ['d0'], tableDice: [tableDie('d0', 4, 'obsidian')],
    }));
    expect(splitInstances(real).length).toBe(0);
  });
});