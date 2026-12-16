import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { ComboBreakdownEntry, SingleBreakdownEntry } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  EnemyContext,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';

// Story-002 (damage-order): порядок групп множителей E4 и Пиво у использовавшего (E18).
// Канон design/RULES.md §4 (пассивные→временные→ситуативные; Пиво только у активного;
// Стеклянный/Обсидиановый ×2 к СВОЕЙ комбинации, стаки ×2×2; пример 1,1,1,5,2 →
// мгновенно 200, банк 205; два Стеклянных → 400, банк 405), §11 (E18: Пиво не стакается),
// §12 (single — не комбинация). ADR-0007 (группы E4, перестановка различима), ADR-0008
// (числа из Registry: ×2 Пива/кубиков адресуется tables.damage_multipliers —
// beer_multiplier / situational_die_multiplier, как в story-001).
// Тест-кейсы — QA story-002 (AC-1..4). Детерминированные фикстуры, без RNG/таймеров/DOM;
// мутации — во временных копиях в os.tmpdir с откатом (rmSync), как в compute_damage_core.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');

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

/** Пиво ×2 (§11, E18) — поле реестра damage_multipliers.beer_multiplier, как в модуле. */
const BEER_MULTIPLIER = registry.tables.damage_multipliers.beer_multiplier;

/**
 * Ситуативный ×2 кубика-множителя (§4 E4, §12) — поле реестра
 * damage_multipliers.situational_die_multiplier.
 */
const SITUATIONAL_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier;

/** Множитель прокачки Сета на уровне 1 (§7) — своя шкала upgrades, не множитель конвейера. */
const UPGRADE_SET_X2 = registry.upgrades.set[1];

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

/** Канонический пример §4: `1,1,1,5,2` — Сет единиц (d0,d1,d2) + обособленная пятёрка (d3). */
function canonBreakdown(): readonly (ComboBreakdownEntry | SingleBreakdownEntry)[] {
  return [combo('set', 1, ['d0', 'd1', 'd2']), single(5, 'd3')];
}

const SET_ONES = registry.tables.combo_scores.set[1]; // 100
const FIVE = registry.tables.single_face_scores[5]; // 5

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage };

/**
 * Загружает мутант compute-damage.ts (как в compute_damage_core): registry стирается
 * рядом, типовые импорты core/state стираются. Мутация обязана найтись в исходнике
 * (иначе тест ошибки, не ложная чувствительность). Откат — rmSync временного каталога.
 */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-multiplier-groups-mutant-'));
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
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: порядок групп E4 различим (пассивные → временные → ситуативные) ───

describe('story-002 AC-1: фиксированный порядок пассивные→временные→ситуативные; перестановка различима', () => {
  test('канонический порядок на контексте с пассивным add, Пивом и кубиком: ((100+10)×2)×2 = 440', () => {
    // Пассивный аддитивный бонус + Пиво активного (временная ×2) + Стеклянный в Сете
    // (ситуативная ×2). Канон: (100+10)=110 → ×2 Пиво=220 → ×2 кубик=440.
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      modifiers: { passive: [{ add: 10 }], temporary: [], situational: [] },
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
      multiplierDice: ['d0'],
    }));
    expect(r.instances[0].amount).toBe((SET_ONES + 10) * BEER_MULTIPLIER * SITUATIONAL_MULTIPLIER);
    expect(r.instances[0].amount).toBe(440);
    // Перестановка (ситуативные до пассивных) дала бы (100×2+10)×2 = 420 ≠ 440.
    expect(r.instances[0].amount).not.toBe((SET_ONES * SITUATIONAL_MULTIPLIER + 10) * BEER_MULTIPLIER);
  });

  test('пиво применяется во временной группе ДО ситуативной: (100×2 Пиво)×2 кубик = 400', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
      multiplierDice: ['d0'],
    }));
    expect(r.instances[0].amount).toBe(SET_ONES * BEER_MULTIPLIER * SITUATIONAL_MULTIPLIER);
  });

  test('краевые случаи: только пассивные / только временные (Пиво) / только ситуативные (кубик)', () => {
    const breakdown = [combo('set', 1, ['d0', 'd1', 'd2'])];
    const passiveOnly = computeDamage(makeCtx({
      breakdown, modifiers: { passive: [{ add: 10 }], temporary: [], situational: [] },
    }));
    expect(passiveOnly.instances[0].amount).toBe(SET_ONES + 10);
    const temporaryOnly = computeDamage(makeCtx({
      breakdown, activeCharacter: 'char-a', beerCharacters: ['char-a'],
    }));
    expect(temporaryOnly.instances[0].amount).toBe(SET_ONES * BEER_MULTIPLIER);
    const situationalOnly = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'] }));
    expect(situationalOnly.instances[0].amount).toBe(SET_ONES * SITUATIONAL_MULTIPLIER);
  });

  test('generic-группы сохраняют порядок story-001: ((100+10)×2)×2 = 440 без Пива/кубиков', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      modifiers: { passive: [{ add: 10 }], temporary: [{ multiply: BEER_MULTIPLIER }], situational: [{ multiply: SITUATIONAL_MULTIPLIER }] },
    }));
    expect(r.instances[0].amount).toBe(((SET_ONES + 10) * BEER_MULTIPLIER) * SITUATIONAL_MULTIPLIER);
  });

  test('контекст не мутируется; повторный вызов даёт идентичный результат', () => {
    const ctx = makeCtx({
      breakdown: canonBreakdown(),
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
      multiplierDice: ['d0', 'd1'],
    });
    const snapshot = JSON.stringify(ctx);
    const first = computeDamage(ctx);
    const second = computeDamage(ctx);
    expect(JSON.stringify(ctx)).toBe(snapshot);
    expect(second).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

// ─── AC-2: Пиво у использовавшего (E18), не у всех; не стакается ───

describe('story-002 AC-2: Пиво ×2 только у активного/использовавшего при записи общего банка', () => {
  test('партия 2 персонажа: Пиво у char-a (активный) → ×2; Пиво у char-b (неактивный) → ×1', () => {
    const breakdown = [combo('set', 1, ['d0', 'd1', 'd2'])];
    const activeBeer = computeDamage(makeCtx({
      breakdown, activeCharacter: 'char-a', beerCharacters: ['char-a', 'char-b'],
    }));
    expect(activeBeer.instances[0].amount).toBe(SET_ONES * BEER_MULTIPLIER);
    const inactiveBeer = computeDamage(makeCtx({
      breakdown, activeCharacter: 'char-a', beerCharacters: ['char-b'],
    }));
    expect(inactiveBeer.instances[0].amount).toBe(SET_ONES);
    expect(inactiveBeer.total).toBe(SET_ONES);
  });

  test('Пиво не стакается: повторная запись активного в beerCharacters не даёт ×4', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      activeCharacter: 'char-a',
      beerCharacters: ['char-a', 'char-a'],
    }));
    expect(r.instances[0].amount).toBe(SET_ONES * BEER_MULTIPLIER);
    expect(r.instances[0].amount).not.toBe(SET_ONES * BEER_MULTIPLIER * BEER_MULTIPLIER);
  });

  test('без activeCharacter Пиво не применяется; Пиво не умножает мгновенные эффекты', () => {
    const noActive = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      beerCharacters: ['char-a'],
    }));
    expect(noActive.instances[0].amount).toBe(SET_ONES);
    const withInstant = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      instant: [{ source: 'dart', amount: 10 }],
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
    }));
    const dart = withInstant.instances.find((i) => i.source === 'dart');
    expect(dart?.amount).toBe(10); // мгновенные не умножаются множителями банка (§4)
  });

  test('Пиво усиливает каждый экземпляр записи (временная группа), не только комбинацию с кубиком', () => {
    const r = computeDamage(makeCtx({
      breakdown: canonBreakdown(),
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
    }));
    expect(r.instances.map((i) => i.amount)).toEqual([SET_ONES * BEER_MULTIPLIER, FIVE * BEER_MULTIPLIER]);
    expect(r.total).toBe((SET_ONES + FIVE) * BEER_MULTIPLIER); // 210
  });
});

// ─── AC-3: ситуативный кубик ×2 только к СВОЕЙ комбинации; single — не комбинация ───

describe('story-002 AC-3: множитель кубика только при фактическом участии в учтённой комбинации', () => {
  test('канон §4: 1,1,1,5,2 Стеклянный на единице → Сет ×2 = 200, пятёрка обособленная 5, банк 205', () => {
    const r = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0'] }));
    expect(r.instances[0].amount).toBe(SET_ONES * SITUATIONAL_MULTIPLIER); // мгновенно 200 (оркестрация — story-005)
    expect(r.instances[1].amount).toBe(FIVE); // 5 — обособленная зачётная грань без удвоения
    expect(r.total).toBe(205); // банк 205
  });

  test('Стеклянный на обособленной пятёрке (single) множителя не даёт: банк 105', () => {
    const r = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d3'] }));
    expect(r.instances.map((i) => i.amount)).toEqual([SET_ONES, FIVE]);
    expect(r.total).toBe(SET_ONES + FIVE); // 105: single — не комбинация (§1/§12)
  });

  test('Стеклянный на единице и на пятёрке: удвоен только Сет, пятёрка не удваивается → 205', () => {
    const r = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0', 'd3'] }));
    expect(r.instances.map((i) => i.amount)).toEqual([SET_ONES * SITUATIONAL_MULTIPLIER, FIVE]);
    expect(r.total).toBe(205);
  });

  test('кубик не в комбинации и не зачётный (нет в разбивке) → множителя нет', () => {
    const r = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d9'] }));
    expect(r.total).toBe(SET_ONES + FIVE); // 105
  });

  test('кубик в одной комбинации не усиливает соседнюю: Каре пятёрок без кубика не меняется', () => {
    const breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    const r = computeDamage(makeCtx({ breakdown, multiplierDice: ['d0'] }));
    expect(r.instances[0].amount).toBe(SET_ONES * SITUATIONAL_MULTIPLIER);
    expect(r.instances[1].amount).toBe(registry.tables.combo_scores.quad[5]); // 100, без ×2
  });
});

// ─── AC-4: стаки двух кубиков ×2×2 к своей комбинации ───

describe('story-002 AC-4: оба кубика-множителя в одной комбинации → ×2×2; соседняя не меняется', () => {
  test('канон §4: две 1 — Стеклянные в Сете единиц → 400 мгновенно, банк 405', () => {
    const r = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0', 'd1'] }));
    expect(r.instances[0].amount).toBe(SET_ONES * SITUATIONAL_MULTIPLIER * SITUATIONAL_MULTIPLIER); // 400 = 100×2×2
    expect(r.instances[1].amount).toBe(FIVE); // соседняя обособленная грань не изменилась
    expect(r.total).toBe(405); // банк 405
  });

  test('один кубик в комбинации, второй вне → только ×2 (не ×2×2)', () => {
    const r = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0', 'd9'] }));
    expect(r.instances[0].amount).toBe(SET_ONES * SITUATIONAL_MULTIPLIER);
    expect(r.total).toBe(205);
  });

  test('поэкземплярность story-001 сохраняется: прокачка Сета ×2 и кубик ×2 не меняют Каре', () => {
    const breakdown = [combo('set', 1, ['d0', 'd1', 'd2']), combo('quad', 5, ['d3', 'd4', 'd5', 'd6'])];
    const r = computeDamage(makeCtx({
      breakdown,
      upgrades: { ...ZERO_UPGRADES, set: 1 },
      multiplierDice: ['d0', 'd1'],
    }));
    expect(r.instances[0].amount).toBe(SET_ONES * UPGRADE_SET_X2 * SITUATIONAL_MULTIPLIER * SITUATIONAL_MULTIPLIER); // 100×2(прокачка)×2×2(кубики) = 800
    expect(r.instances[1].amount).toBe(registry.tables.combo_scores.quad[5]); // 100, не изменилось
    expect(r.total).toBe(800 + registry.tables.combo_scores.quad[5]);
  });

  test('стаки с Пивом: 100 ×2 Пиво ×2×2 кубики = 800; порядок групп сохранён', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
      multiplierDice: ['d0', 'd1'],
    }));
    expect(r.instances[0].amount).toBe(SET_ONES * BEER_MULTIPLIER * SITUATIONAL_MULTIPLIER * SITUATIONAL_MULTIPLIER);
  });
});

// ─── Мутационная чувствительность (QA story-002; os.tmpdir с откатом) ───

describe('story-002: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «перестановка групп» (ситуативные до пассивных/временных) → канонический 440 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  v = applyModifiers(v, ctx.modifiers.passive);\n'
          + '  v = applyModifiers(v, ctx.modifiers.temporary);\n'
          + '  // Пиво (E18): ×2 только если activeCharacter сам использовал (у неактивного — не\n'
          + '  // усиливает запись общего банка); булева проверка — не стакается (2 Пива ≠ ×4,\n'
          + '  // дебаф «В говно» — Feature consumables). Множитель — beer_multiplier реестра (§11).\n'
          + '  if (ctx.activeCharacter !== undefined && ctx.beerCharacters?.includes(ctx.activeCharacter) === true) {\n'
          + '    v *= BEER_MULTIPLIER;\n'
          + '  }\n'
          + '  v = applyModifiers(v, ctx.modifiers.situational);\n'
          + '  v = applySituationalDice(v, ctx, entry);',
        to: '  v = applySituationalDice(v, ctx, entry);\n'
          + '  v = applyModifiers(v, ctx.modifiers.situational);\n'
          + '  if (ctx.activeCharacter !== undefined && ctx.beerCharacters?.includes(ctx.activeCharacter) === true) {\n'
          + '    v *= BEER_MULTIPLIER;\n'
          + '  }\n'
          + '  v = applyModifiers(v, ctx.modifiers.temporary);\n'
          + '  v = applyModifiers(v, ctx.modifiers.passive);',
      },
    ]);
    try {
      const ctx = makeCtx({
        breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
        modifiers: { passive: [{ add: 10 }], temporary: [], situational: [] },
        activeCharacter: 'char-a',
        beerCharacters: ['char-a'],
        multiplierDice: ['d0'],
      });
      const r = mod.computeDamage(ctx);
      // Мутант: (100×2 кубик ×2 Пиво)+10 = 410 ≠ канонический 440.
      expect(r.instances[0].amount).not.toBe(440);
      expect(() => expect(r.instances[0].amount).toBe(440)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль после отката: канонический порядок воспроизводится.
    const real = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      modifiers: { passive: [{ add: 10 }], temporary: [], situational: [] },
      activeCharacter: 'char-a',
      beerCharacters: ['char-a'],
      multiplierDice: ['d0'],
    }));
    expect(real.instances[0].amount).toBe(440);
  });

  test('мутация «Пиво у всех» (без проверки активного) → Пиво неактивного усиливает, тест падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  if (ctx.activeCharacter !== undefined && ctx.beerCharacters?.includes(ctx.activeCharacter) === true) {\n'
          + '    v *= BEER_MULTIPLIER;\n'
          + '  }',
        to: '  if ((ctx.beerCharacters?.length ?? 0) > 0) {\n'
          + '    v *= BEER_MULTIPLIER;\n'
          + '  }',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
        activeCharacter: 'char-a',
        beerCharacters: ['char-b'], // Пиво только у неактивного
      }));
      expect(r.instances[0].amount).not.toBe(SET_ONES);
      expect(() => expect(r.instances[0].amount).toBe(SET_ONES)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({
      breakdown: [combo('set', 1, ['d0', 'd1', 'd2'])],
      activeCharacter: 'char-a',
      beerCharacters: ['char-b'],
    }));
    expect(real.instances[0].amount).toBe(SET_ONES);
  });

  test('мутация «множитель на весь банк» (×2 каждому экземпляру при любом кубике) → банк 205 падает', async () => {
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
      const r = mod.computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0'] }));
      // Мутант: пятёрка тоже ×2 → 200+10=210 ≠ канонический 205; single удваивается.
      expect(r.total).not.toBe(205);
      expect(() => expect(r.total).toBe(205)).toThrow();
      expect(() => expect(r.instances[1].amount).toBe(FIVE)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0'] }));
    expect(real.total).toBe(205);
    expect(real.instances[1].amount).toBe(FIVE);
  });

  test('мутация «стаки не применяются» (не более одного ×2 на комбинацию) → 400/405 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  for (const die of entry.dice) {\n'
          + '    if (ctx.multiplierDice.includes(die)) v *= SITUATIONAL_DIE_MULTIPLIER;\n'
          + '  }',
        to: '  if (entry.dice.some((die) => ctx.multiplierDice?.includes(die))) v *= SITUATIONAL_DIE_MULTIPLIER;',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0', 'd1'] }));
      // Мутант: один ×2 вместо ×2×2 → 200+5=205 ≠ канонический 405.
      expect(r.instances[0].amount).not.toBe(400);
      expect(() => expect(r.instances[0].amount).toBe(400)).toThrow();
      expect(() => expect(r.total).toBe(405)).toThrow();
    } finally {
      cleanup();
    }
    const real = computeDamage(makeCtx({ breakdown: canonBreakdown(), multiplierDice: ['d0', 'd1'] }));
    expect(real.instances[0].amount).toBe(400);
    expect(real.total).toBe(405);
  });
});
