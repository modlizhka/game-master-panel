import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { ComboBreakdownEntry, EnemyState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType } from '../../../src/engine/src/data/registry';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  EnemyContext,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-004 (damage-order): фильтр Призрачного — порог к каждому экземпляру. Канон
// design/RULES.md §4 ([УТОЧНЕНО]: фильтр к каждому экземпляру отдельно — запись/Рыцарь/
// закреплённое сгорание; после уязвимости; контроль этаж 3 порог 150) и §8.3
// (ghost_threshold = 50×этаж; Бронированный/Избитый — изменение HP, не множитель урона).
// ADR-0007 (порог коэффициент×этаж к каждому экземпляру, после уязвимости, не к атакам
// врага), ADR-0008 (коэффициент data-driven из registry.tables.damage_multipliers),
// ADR-0002 (чистота/детерминизм). Тест-кейсы — QA story-004 (AC-1..5). Проверки
// детерминированы (фикстуры, без Math.random/таймеров/DOM); мутации — во временных копиях
// в os.tmpdir с откатом (rmSync), как в compute_damage_core/cross_immunity_vulnerability.
// applyIncomingDamage (story-007) здесь — контрактная фикстура без фильтра Призрачного;
// её детализация (Кетамин/самоурон/клампинг) — story-007, не этот тест.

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

/** Пустые группы множителей (фильтр — не множитель банка). */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

/** Уязвимость ×2 к совпавшей стихии (§4/§8.3) — damage_multipliers.vulnerability_multiplier. */
const VULNERABILITY_MULTIPLIER = registry.tables.damage_multipliers.vulnerability_multiplier;

/**
 * HP Бронированного ×2 (§8.3) — тестовая фикстура генерации врага: это HP, не множитель
 * конвейера §4, отдельного поля в закрытом наборе damage_multipliers не заведено.
 */
const ARMORED_HP_X2 = 2;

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

/** Сет единиц (очки 100) — база урона ЗАПИСИ physical в QA-кейсах. */
function setOnes(): ComboBreakdownEntry {
  return combo('set', 1, ['d0', 'd1', 'd2']);
}

/** Сет троек (очки 30) — экземпляр НИЖЕ порога этажа 3 (150). */
function setThrees(): ComboBreakdownEntry {
  return combo('set', 3, ['d3', 'd4', 'd5']);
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
  hasGhostFilter: true, // фильтр Призрачного добавлен к Пылающему для контроля порога 150
});

/** HP врага этажа из реестра enemy_slots (обычный/Бронированный/Избитый — только HP). */
function slotHp(floor: number, slot: 'fight1' | 'fight2' | 'boss'): number {
  return registry.tables.enemy_slots[floor][slot].hp;
}

/**
 * Враг с HP разновидности (§8.3): Бронированный ×2 / Избитый ÷ этаж — изменение HP при
 * генерации (Feature run), НЕ множитель входящего урона. EnemyContext у всех трёх один
 * (нейтральный, без фильтра): computeDamage не читает HP/разновидность HP.
 */
function hpVariantEnemy(variant: 'normal' | 'armored' | 'battered', floor: number): {
  enemy: EnemyState;
  context: EnemyContext;
} {
  const baseHp = slotHp(floor, 'fight1');
  const maxHp = variant === 'armored' ? baseHp * ARMORED_HP_X2
    : variant === 'battered' ? baseHp / floor
      : baseHp;
  return {
    enemy: { monster: 'goblin', variant: variant === 'normal' ? null : variant, hp: maxHp, maxHp, diceCount: 1 },
    context: { ...NEUTRAL_ENEMY, floor },
  };
}

/**
 * Контрактная фикстура applyIncomingDamage (story-007): атака врага по персонажу идёт
 * мимо computeDamage/фильтра Призрачного. Здесь только контракт «фильтр не применяется»
 * (raw проходит как есть); Кетамин ÷2/самоурон E5/без клампинга детализирует story-007.
 * Сигнатура и возврат {state, dealt} — ADR-0007; internal (не публичный канал для app).
 */
function applyIncomingDamageContract(
  hp: number,
  raw: number,
  attacker: EnemyContext,
): { hp: number; dealt: number } {
  // Фильтр Призрачного к атакам врага по персонажу НЕ применяется (attacker не читается):
  // даже Призрачный атакующий (hasGhostFilter) наносит raw персонажу без порога.
  void attacker;
  return { hp: hp - raw, dealt: raw };
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage };

/**
 * Загружает мутант compute-damage.ts (как в compute_damage_core/cross_immunity_vulnerability):
 * registry стирается рядом, типовые импорты core/state стираются. Мутация обязана найтись
 * в исходнике (иначе тест ошибки, не ложная чувствительность). Откат — rmSync.
 */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-ghost-filter-mutant-'));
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

// ─── AC-1: порог к каждому экземпляру (ниже → 0; равный/выше → проходит; независимо) ───

describe('story-004 AC-1: порог коэффициент×этаж к каждому экземпляру; ниже → 0, равный/выше проходит', () => {
  test('Призрачный этаж 3 (порог 150): экземпляры 100/150/200 → 0/150/200 независимо', () => {
    const r = computeDamage(makeCtx({
      instant: [
        { source: 'dart', amount: 100 },
        { source: 'dart', amount: 150 },
        { source: 'dart', amount: 200 },
      ],
      enemy: ghostEnemy(3),
    }));
    expect(r.instances.map((i) => i.amount)).toEqual([0, 150, 200]);
    expect(r.instances.map((i) => i.zeroReason)).toEqual(['ghost', null, null]);
    expect(r.total).toBe(350);
  });

  test('граница ровно порог проходит; порог − 1 фильтруется (этаж 3)', () => {
    const r = computeDamage(makeCtx({
      instant: [
        { source: 'dart', amount: threshold(3) - 1 },
        { source: 'dart', amount: threshold(3) },
      ],
      enemy: ghostEnemy(3),
    }));
    expect(r.instances[0].amount).toBe(0);
    expect(r.instances[0].zeroReason).toBe('ghost');
    expect(r.instances[1].amount).toBe(threshold(3));
    expect(r.instances[1].zeroReason).toBeNull();
  });

  test('порог зависит от этажа: этаж 1 → 50, этаж 5 → 250 (data-driven коэффициент×этаж)', () => {
    for (const floor of [1, 5]) {
      const r = computeDamage(makeCtx({
        instant: [
          { source: 'dart', amount: threshold(floor) - 1 },
          { source: 'dart', amount: threshold(floor) },
        ],
        enemy: ghostEnemy(floor),
      }));
      expect(r.instances[0].amount, `этаж ${floor}: порог−1 фильтруется`).toBe(0);
      expect(r.instances[1].amount, `этаж ${floor}: ровно порог проходит`).toBe(threshold(floor));
    }
    // Контроль привязан к реестру, не литералу: коэффициент×3 = 150.
    expect(threshold(3)).toBe(150);
  });

  test('фильтр к КАЖДОМУ экземпляру записи: два экземпляра, один ниже порога, другой выше', () => {
    // Сет троек (30 < 150) → 0; Сет единиц (100) + прокачка ×2 = 200 ≥ 150 → проходит.
    const r = computeDamage(makeCtx({
      breakdown: [setThrees(), setOnes()],
      upgrades: { ...ZERO_UPGRADES, set: 1 },
      enemy: ghostEnemy(3),
    }));
    expect(r.instances.map((i) => i.amount)).toEqual([0, 200]);
    expect(r.instances[0].zeroReason).toBe('ghost');
    expect(r.instances[1].zeroReason).toBeNull();
    expect(r.instances.every((i) => i.origin === 'record')).toBe(true);
  });

  test('без фильтра (не-Призрачный) экземпляр ниже порога проходит; причина null', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'dart', amount: 100 }],
      enemy: { ...NEUTRAL_ENEMY, floor: 3 },
    }));
    expect(r.instances[0].amount).toBe(100);
    expect(r.instances[0].zeroReason).toBeNull();
  });

  test('чистота: ctx не мутируется, повторный вызов идентичен, результат сериализуем', () => {
    const ctx = makeCtx({
      instant: [{ source: 'dart', amount: 100 }, { source: 'dart', amount: 200 }],
      enemy: ghostEnemy(3),
    });
    const snapshot = JSON.stringify(ctx);
    const first = computeDamage(ctx);
    const second = computeDamage(ctx);
    expect(JSON.stringify(ctx)).toBe(snapshot); // вход не мутирован
    expect(second).toEqual(first); // детерминизм
    expect(JSON.parse(JSON.stringify(first))).toEqual(first); // сериализуемость
  });
});

// ─── AC-2: запись/Рыцарь/сгорание независимо; отфильтрованный не обнуляет другие ───

describe('story-004 AC-2: запись/Рыцарь/закреплённое сгорание фильтруются независимо', () => {
  test('запись 200 проходит, Рыцарь 100 → 0, сгорание 160 проходит (Призрачный этаж 3)', () => {
    // Рыцарь E6 — мгновенный physical-экземпляр (величину поставляет контекст, story-006).
    // Закреплённое сгорание (lockedBreakdown) — physical-экземпляр записи того же типа.
    const r = computeDamage(makeCtx({
      breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])], // запись 200
      instant: [{ source: 'knight', amount: 100 }], // Рыцарь 100
      enemy: ghostEnemy(3),
    }));
    const record = r.instances.find((i) => i.origin === 'record');
    const knight = r.instances.find((i) => i.source === 'knight');
    expect(record?.amount).toBe(200);
    expect(record?.zeroReason).toBeNull();
    expect(knight?.amount).toBe(0);
    expect(knight?.zeroReason).toBe('ghost');

    // Закреплённое сгорание 160 — отдельный вызов (событие сгорания, turn-machine-008):
    // тот же physical-экземпляр записи, фильтр к нему независимо.
    const burning = computeDamage(makeCtx({
      breakdown: [{ kind: 'combo', combo: 'set', dice: ['d0', 'd1', 'd2'], score: 160 }],
      enemy: ghostEnemy(3),
    }));
    expect(burning.instances[0].amount).toBe(160);
    expect(burning.instances[0].zeroReason).toBeNull();
  });

  test('отфильтрованный Рыцарь не обнуляет запись/сгорание того же хода', () => {
    const r = computeDamage(makeCtx({
      breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])], // запись 200
      instant: [{ source: 'knight', amount: 100 }], // Рыцарь 100 → 0
      enemy: ghostEnemy(3),
    }));
    // Рыцарь обнулён, но запись проходит и сумма содержит её (действие не отменено).
    expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(0);
    expect(r.instances.find((i) => i.origin === 'record')?.amount).toBe(200);
    expect(r.total).toBe(200);
  });

  test('все экземпляры ниже порога → все 0 с причиной ghost; экземпляры сохраняются', () => {
    const r = computeDamage(makeCtx({
      breakdown: [setThrees()], // 30 < 150
      instant: [{ source: 'knight', amount: 100 }, { source: 'dart', amount: 50 }],
      enemy: ghostEnemy(3),
    }));
    expect(r.instances.map((i) => i.amount)).toEqual([0, 0, 0]);
    expect(r.instances.every((i) => i.zeroReason === 'ghost')).toBe(true);
    expect(r.total).toBe(0);
    // Обнулённые экземпляры сохранены (не удалены) — журнал story-009; очистка банка
    // при записи/сгорании следует канону независимо от фильтрации (turn-machine).
    expect(r.instances).toHaveLength(3);
  });
});

// ─── AC-3: фильтр после уязвимости (проверяется величина после ×2/×5) ───

describe('story-004 AC-3: фильтр проверяет величину ПОСЛЕ уязвимости (×2/×5)', () => {
  test('Призрачный-Пылающий этаж 3: холод 80 → ×2=160 ≥ 150 → 160 (проходит)', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: BURNING_GHOST_F3,
    }));
    expect(r.instances[0].amount).toBe(80 * VULNERABILITY_MULTIPLIER);
    expect(r.instances[0].amount).toBe(160);
    expect(r.instances[0].zeroReason).toBeNull();
  });

  test('без уязвимости (Призрачный не-Пылающий) холод 80 < 150 → 0', () => {
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: ghostEnemy(3), // vulnerable_to holy, не cold → ×2 нет
    }));
    expect(r.instances[0].amount).toBe(0);
    expect(r.instances[0].zeroReason).toBe('ghost');
  });

  test('иммунитет обнуляет ДО фильтра: причина immune не перетирается ghost (guard)', () => {
    // Огонь 100 по Пылающему-Призрачному этаж 3: иммунитет (fire) обнуляет первым;
    // фильтр ниже порога не должен перетереть причину immune на ghost.
    const r = computeDamage(makeCtx({
      instant: [{ source: 'burning', amount: 100 }],
      enemy: BURNING_GHOST_F3,
    }));
    expect(r.instances[0].amount).toBe(0);
    expect(r.instances[0].zeroReason).toBe('immune');
  });
});

// ─── AC-4: Бронированный/Избитый — изменение HP, не скрытый множитель урона ───

describe('story-004 AC-4: Бронированный/Избитый меняют HP, не входящий урон (нет скрытого множителя)', () => {
  test('обычный HP300 / Бронированный HP600 / Избитый HP100 (этаж 3): урон 200 идентичен', () => {
    const normal = hpVariantEnemy('normal', 3);
    const armored = hpVariantEnemy('armored', 3);
    const battered = hpVariantEnemy('battered', 3);
    // HP различается (×2 / ÷этаж при генерации), контекст расчёта — одинаковый.
    expect(normal.enemy.maxHp).toBe(300);
    expect(armored.enemy.maxHp).toBe(600);
    expect(battered.enemy.maxHp).toBe(100);
    expect(armored.context).toEqual(normal.context);
    expect(battered.context).toEqual(normal.context);

    const damage = 200;
    const results = [normal, armored, battered].map((v) => computeDamage(makeCtx({
      breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])], // 200
      enemy: v.context,
    })));
    // Результат урона идентичен (200 проходит одинаково); различается только HP врага.
    expect(results[0].instances[0].amount).toBe(damage);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  test('фильтр Призрачного одинаков для разновидностей HP: урон 100 → 0 у всех (этаж 3)', () => {
    // Призрачный + Бронированный/Избитый: HP меняется, фильтр к урону — тот же порог.
    const contexts = (['normal', 'armored', 'battered'] as const).map((v) => ({
      ...hpVariantEnemy(v, 3).context,
      hasGhostFilter: true,
    }));
    const results = contexts.map((context) => computeDamage(makeCtx({
      instant: [{ source: 'dart', amount: 100 }], // 100 < 150
      enemy: context,
    })));
    expect(results.every((r) => r.instances[0].amount === 0)).toBe(true);
    expect(results.every((r) => r.instances[0].zeroReason === 'ghost')).toBe(true);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });
});

// ─── AC-5: фильтр не к атакам врага по персонажу (applyIncomingDamage, story-007) ───

describe('story-004 AC-5: фильтр Призрачного не применяется к атакам врага по персонажу', () => {
  test('Призрачный враг атакует персонажа (урон 30): 30 наносится, фильтр не применяется', () => {
    const attacker = ghostEnemy(3); // hasGhostFilter true, порог 150
    const result = applyIncomingDamageContract(100, 30, attacker);
    // 30 < 150, но фильтр к атаке врага не применяется → dealt 30, HP 70.
    expect(result.dealt).toBe(30);
    expect(result.hp).toBe(70);
  });

  test('контракт: applyIncomingDamage не зовёт computeDamage/фильтр (raw проходит как есть)', () => {
    // even Призрачный атакующий с большим порогом не фильтрует raw по персонажу.
    const attacker = ghostEnemy(5); // порог 250
    const result = applyIncomingDamageContract(100, 30, attacker);
    expect(result.dealt).toBe(30); // не 0 (фильтр не применён)
    expect(result.hp).toBe(70);
  });

  test('структурно: фильтр Призрачного только в computeDamage (урон по врагу), не во входящем уроне', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    // applyGhostFilter вызывается только в runPipeline (конвейер урона по врагу).
    expect(source).toContain('w = applyGhostFilter(w, ctx.enemy);');
    // Входящий урон (applyIncomingDamage, story-007) НЕ определён в этом модуле. Проверяем
    // КОД без комментариев (упоминание в doc-комментарии о неприменимости фильтра — не
    // определение): блок-комментарии и строки-комментарии удаляются перед поиском.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/applyIncomingDamage/);
  });
});

// ─── Data-driven и изоляция (ADR-0008/0001; hardcode guard и engine_isolation чистые) ───

describe('story-004: порог адресуется реестром; модуль чист по hardcode guard и изоляции engine', () => {
  test('статический скан: compute-damage.ts чист от игровых литералов (порог 50/150 не зашит)', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(scanSource(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('изоляция engine: compute-damage.ts без запрещённых импортов/обращений (RNG/часы/DOM)', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(scanIsolation(source, moduleReportPath)).toEqual([]);
  });

  test('порог data-driven: коэффициент damage_multipliers.ghost_threshold_per_floor × этаж (не литерал)', () => {
    const source = readFileSync(computeDamagePath, 'utf8');
    expect(source).toContain('registry.tables.damage_multipliers.ghost_threshold_per_floor');
    expect(source).not.toContain('registry.formulas.ghost_threshold');
    expect(source).toContain('GHOST_BASE * enemy.floor');
    expect(GHOST_BASE).toBe(50);
    expect(GHOST_BASE * 3).toBe(150);
  });
});

// ─── Мутационная чувствительность (QA story-004; os.tmpdir с откатом) ───

describe('story-004: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «фильтр к сумме» (порог по total вместо экземпляров) → поэкземплярный тест падает', async () => {
    // Мутант: фильтр применяется к просуммированному итогу ВМЕСТО каждого экземпляра
    // (поэкземплярный шаг отключён, порог проверяется по total).
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  w = applyGhostFilter(w, ctx.enemy);',
        to: '  // мутация: поэкземплярный фильтр отключён (фильтр к сумме ниже)',
      },
      {
        from: '  let total = 0;\n  for (const instance of instances) total += instance.amount;\n  return { instances, total };',
        to: '  let total = 0;\n  for (const instance of instances) total += instance.amount;\n  const filtered = ctx.enemy.hasGhostFilter && total < GHOST_BASE * ctx.enemy.floor ? 0 : total;\n  return { instances, total: filtered };',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        instant: [{ source: 'dart', amount: 100 }, { source: 'dart', amount: 200 }],
        enemy: ghostEnemy(3),
      }));
      // Канон: 100→0, 200→200, total 200. Мутант: экземпляры не фильтруются (100 остаётся),
      // сумма 300 ≥ 150 проходит → total 300. Поэкземплярный инвариант нарушен.
      expect(r.instances[0].amount).not.toBe(0);
      expect(() => expect(r.instances[0].amount).toBe(0)).toThrow();
      expect(r.total).not.toBe(200);
    } finally {
      cleanup();
    }
    // Реальный модуль: фильтр к каждому экземпляру → 100→0, total 200.
    const r = computeDamage(makeCtx({
      instant: [{ source: 'dart', amount: 100 }, { source: 'dart', amount: 200 }],
      enemy: ghostEnemy(3),
    }));
    expect(r.instances[0].amount).toBe(0);
    expect(r.total).toBe(200);
  });

  test('мутация «фильтр до уязвимости» → контроль 160 падает (становится 0)', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  w = applyVulnerability(w, ctx.enemy);\n  w = applyGhostFilter(w, ctx.enemy);',
        to: '  w = applyGhostFilter(w, ctx.enemy);\n  w = applyVulnerability(w, ctx.enemy);',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        instant: [{ source: 'frozen', amount: 80 }],
        enemy: BURNING_GHOST_F3,
      }));
      // Мутант: фильтр сначала (80<150→0), затем уязвимость (0×2=0) → 0, не 160.
      expect(r.instances[0].amount).not.toBe(160);
      expect(() => expect(r.instances[0].amount).toBe(160)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: уязвимость до фильтра → 80×2=160 ≥150 → 160.
    const r = computeDamage(makeCtx({
      instant: [{ source: 'frozen', amount: 80 }],
      enemy: BURNING_GHOST_F3,
    }));
    expect(r.instances[0].amount).toBe(160);
  });

  test('мутация «Бронированный ÷2 урона» (скрытый множитель HP-разновидности) → тест идентичности падает', async () => {
    // Мутант: computeDamage добавляет множитель от разновидности HP (Бронированный ÷2).
    // EnemyContext не несёт HP-разновидность, поэтому мутация вводит скрытый делитель
    // на весь урон по врагу (имитация «Бронированный уменьшает входящий урон»).
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: "  const w = runPipeline(base, 'physical', ctx, entry);",
        to: "  const w = runPipeline(base / VULNERABILITY_MULTIPLIER, 'physical', ctx, entry);",
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])], // 200
        enemy: hpVariantEnemy('armored', 3).context,
      }));
      // Мутант: урон 200÷2=100 вместо 200 → результат НЕ идентичен обычному врагу.
      expect(r.instances[0].amount).not.toBe(200);
      expect(() => expect(r.instances[0].amount).toBe(200)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: Бронированный не меняет урон → 200 (идентично обычному).
    const r = computeDamage(makeCtx({
      breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])],
      enemy: hpVariantEnemy('armored', 3).context,
    }));
    expect(r.instances[0].amount).toBe(200);
  });

  test('мутация «один фильтр на все события» (обнуление всех при любом ниже порога) → тест независимости падает', async () => {
    // Мутант: если ХОТЯ БЫ ОДИН экземпляр ниже порога, обнуляются ВСЕ (один фильтр на ход).
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: '  let total = 0;\n  for (const instance of instances) total += instance.amount;\n  return { instances, total };',
        to: '  const anyBelow = ctx.enemy.hasGhostFilter && instances.some((i) => i.base < GHOST_BASE * ctx.enemy.floor);\n  const out = anyBelow ? instances.map((i) => ({ ...i, amount: 0, zeroReason: \'ghost\' as const })) : instances;\n  let total = 0;\n  for (const instance of out) total += instance.amount;\n  return { instances: out, total };',
      },
    ]);
    try {
      const r = mod.computeDamage(makeCtx({
        breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])], // запись 200 ≥ 150
        instant: [{ source: 'knight', amount: 100 }], // Рыцарь 100 < 150
        enemy: ghostEnemy(3),
      }));
      // Мутант: Рыцарь ниже порога → запись 200 тоже обнулена (один фильтр на все).
      const record = r.instances.find((i) => i.origin === 'record');
      expect(record?.amount).not.toBe(200);
      expect(() => expect(record?.amount).toBe(200)).toThrow();
    } finally {
      cleanup();
    }
    // Реальный модуль: фильтр к каждому экземпляру → запись 200 проходит, Рыцарь 100→0.
    const r = computeDamage(makeCtx({
      breakdown: [combo('quad', 1, ['d0', 'd1', 'd2', 'd3'])],
      instant: [{ source: 'knight', amount: 100 }],
      enemy: ghostEnemy(3),
    }));
    expect(r.instances.find((i) => i.origin === 'record')?.amount).toBe(200);
    expect(r.instances.find((i) => i.source === 'knight')?.amount).toBe(0);
  });

  test('мутация «зашить порог 150» (литерал вместо коэффициент×этаж) → hardcode guard падает; после отката модуль чист', async () => {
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
    } finally {
      cleanup();
    }
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanSource(original, moduleReportPath, gameValues)).toEqual([]);
  });
});