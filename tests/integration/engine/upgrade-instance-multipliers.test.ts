// Story-002 (combo-upgrades, Integration): поэкземплярные множители §7 в computeDamage —
// группа/одиночные. Канон design/RULES.md §7 (семь независимых шкал 0–5; 1→×2, 2→×3,
// 3→×4, 4→×5, 5→×10; уровень 0 = ×1; [ДОПУЩЕНИЕ]: «Единицы/Пятёрки» — шкалы ОДИНОЧНЫХ
// зачётных граней, Сет/Каре/Роял из 1/5 идут своим ГРУППОВЫМ шкалам), §4 (база =
// Σ (очки экземпляра × множитель СВОЕГО экземпляра; соседние экземпляры и прочие
// мгновенные эффекты шкалу не получают; Рыцарь E6 меняется только через базу слагаемого
// — полной суммы разбивки с прокачкой, story-006/ADR-0007); edge GDD
// design/gdd/combo-upgrades.md: сет/каре/роял не разбиваются ради прокачки — тип задан
// канонической разбивкой scoreRoll. ADR-0008: таблица §7 — единый Registry
// (tables.upgrade_multipliers), второй копии в damage нет (AC-4).
//
// Задача 1 story (проверка маппинга «тип экземпляра → шкала»): scaleOf (compute-damage.ts:334–337)
// и instanceBase (:343–347) читаны — маппинг КОРРЕКТЕН (комбинация → своя шкала;
// одиночная 1 → ones, одиночная 5 → fives), правок кода НЕ потребовалось; фиксация
// эмпирическая — табличные AC-1/AC-2 ниже + мутационная чувствительность.
//
// Оракул — ручное перемножение §7 из registry.tables.upgrade_multipliers (уровень 0 → ×1),
// НЕ из registry.upgrades, который читает реализация: каналы сверяются отдельной проверкой
// (дрейф копии ловит registry_tables_sync CI). Разбивка строится scoreRoll (dice-scoring
// Complete), прогон — computeDamage с ctx.upgrades (damage-order-003 контракт).
// Мутации — во временных копиях os.tmpdir с откатом (rmSync); конвенция
// compute_damage_core / damage_journal. Все проверки детерминированы (без
// Math.random/таймеров/DOM).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Breakdown, BreakdownEntry, Face, RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType } from '../../../src/engine/src/data/registry';
import { scoreRoll } from '../../../src/engine/src/scoring/score-roll';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import type {
  DamageContext,
  EnemyContext,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { collectGameValues, scanSource } from '../../unit/engine/support/registry-hardcode-guard';

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const damageDir = join(engineSrc, 'damage');
const damageContextPath = join(engineSrc, 'damage', 'damage-context.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

// ─── Data-driven фикстуры (ADR-0008: числа реестра/оракла, не игровые литералы кода) ───

/** Номиналы зачётных одиночных граней §1 (грани — фикстура теста). */
const ONES_FACE = 1;
const FIVES_FACE = 5;

/** Семь шкал §7 — ключи реестра (перечень, не литерал). */
const SCALES = Object.keys(registry.upgrades) as ComboType[];

/** Максимальный уровень §7 — максимальный ключ таблицы реестра (не литерал). */
const MAX_LEVEL = Math.max(...Object.keys(registry.tables.upgrade_multipliers).map(Number));

/** Все уровни 0..MAX (диапазон тестовой таблицы выведен из реестра). */
const LEVELS: readonly number[] = Array.from({ length: MAX_LEVEL + 1 }, (_, i) => i);

/** Все 7 шкал на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = Object.fromEntries(
  SCALES.map((scale) => [scale, 0]),
) as UpgradeLevels;

/** Все 7 шкал на пределе §7. */
const MAX_UPGRADES: UpgradeLevels = Object.fromEntries(
  SCALES.map((scale) => [scale, MAX_LEVEL]),
) as UpgradeLevels;

/** Пустые группы множителей E4 (прокачка — единственное отклонение от базы ×1). */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвемости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

/** Уровни §7: только целевые шкалы, остальные 0. */
function withUpgrades(overrides: Partial<Record<ComboType, number>>): UpgradeLevels {
  return { ...ZERO_UPGRADES, ...overrides };
}

/** Все шкалы, кроме target, на пределе (для проверки «чужая шкала не касается»). */
function otherScalesMax(target: ComboType): UpgradeLevels {
  const out = { ...MAX_UPGRADES, [target]: 0 } as Record<ComboType, number>;
  return out as UpgradeLevels;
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

// ─── Ручной оракул §7 (перемножение из registry.tables.upgrade_multipliers) ───

/** Множитель уровня: 0 → ×1 (базовое состояние §7), иначе таблица реестра §7. */
function oracleMult(level: number): number {
  return level === 0 ? 1 : registry.tables.upgrade_multipliers[level];
}

/** Шкала экземпляра по §7 [ДОПУЩЕНИЕ]: группа — своя; одиночная 1/5 — ones/fives. */
function scaleOfOracle(entry: BreakdownEntry): ComboType {
  if (entry.kind === 'combo') return entry.combo;
  return entry.face === ONES_FACE ? 'ones' : 'fives';
}

/** Ожидаемая база экземпляра = очки × множитель СВОЕГО экземпляра (§4/§7). */
function oracleBase(entry: BreakdownEntry, upgrades: UpgradeLevels): number {
  return entry.score * oracleMult(upgrades[scaleOfOracle(entry)]);
}
// ─── AC-1: таблица тип×уровень — множитель только своего экземпляра ───

/**
 * Фикстура на каждую из 7 шкал §7: грани броска → каноническая разбивка scoreRoll.
 * где возможно — соседний экземпляр чужой шкалы (проверка неизменности вклада).
 */
const TYPE_FIXTURES: ReadonlyArray<{ scale: ComboType; faces: readonly Face[] }> = [
  { scale: 'set', faces: [1, 1, 1, 2, 5] },            // Сет единиц 100 + одиночная 5
  { scale: 'quad', faces: [2, 2, 2, 2, 5] },           // Каре двоек 40 + одиночная 5
  { scale: 'royal', faces: [3, 3, 3, 3, 3] },          // Роял троек 300 (рука полна)
  { scale: 'small_straight', faces: [1, 2, 3, 4, 5] }, // Малый стрит 125 (шаг 1, без одиночных)
  { scale: 'big_straight', faces: [2, 3, 4, 5, 6] },   // Большой стрит 250
  { scale: 'ones', faces: [1, 2, 2, 4, 5] },           // одиночная 1 (10) + соседняя 5
  { scale: 'fives', faces: [1, 5, 5, 3, 4] },          // две одиночные 5 (5) + соседняя 1
];

describe('AC-1: табличный тест 7 типов × уровни 0–5 (разбивка scoreRoll → computeDamage)', () => {
  test('сверка каналов реестра: registry.upgrades[scale] = [×1, ...tables.upgrade_multipliers] для всех 7 шкал', () => {
    expect(SCALES).toHaveLength(7);
    const expected: readonly number[] = [1, ...LEVELS.slice(1).map((l) => registry.tables.upgrade_multipliers[l])];
    for (const scale of SCALES) {
      expect(registry.upgrades[scale]).toEqual(expected);
    }
  });

  for (const fixture of TYPE_FIXTURES) {
    test(`${fixture.scale}: вклад своего экземпляра = база × §7; соседи byte-identical; итог = сумма`, () => {
      const breakdown = scoreRoll(fixture.faces).breakdown;
      const targetIndex = breakdown.findIndex((e) => scaleOfOracle(e) === fixture.scale);
      expect(targetIndex).toBeGreaterThanOrEqual(0);
      const baseline = computeDamage(makeCtx({ breakdown }));
      expect(baseline.instances).toHaveLength(breakdown.length);

      for (const level of LEVELS) {
        const upgrades = withUpgrades({ [fixture.scale]: level });
        const r = computeDamage(makeCtx({ breakdown, upgrades }));
        expect(r.instances).toHaveLength(breakdown.length);
        breakdown.forEach((entry, i) => {
          const inst = r.instances[i];
          expect(inst.origin).toBe('record');
          const want = oracleBase(entry, upgrades);
          expect(inst.base).toBe(want);
          expect(inst.amount).toBe(want); // без модификаторов E4 запись = база (§4)
          if (scaleOfOracle(entry) !== fixture.scale) {
            // Соседний экземпляр ЧУЖОЙ шкалы не изменился против прогона без прокачки
            // (однопородные с целевым экземпляры умножаются своей шкалой — оракул выше).
            expect(JSON.stringify(inst)).toBe(JSON.stringify(baseline.instances[i]));
          }
        });
        // Итог = сумма вкладов (без общего множителя забега).
        expect(r.total).toBe(r.instances.reduce((s, i) => s + i.amount, 0));

        // Целевой экземпляр не зависит от остальных шести шкал: все прочие на пределе.
        const mixed = { ...otherScalesMax(fixture.scale), [fixture.scale]: level } as UpgradeLevels;
        const r2 = computeDamage(makeCtx({ breakdown, upgrades: mixed }));
        expect(JSON.stringify(r2.instances[targetIndex])).toBe(JSON.stringify(r.instances[targetIndex]));
      }
    });
  }
});

// ─── AC-2: сет/каре из 1/5 — групповая шкала, одиночные — ones/fives ───

/** Очки канонических экземпляров из реестра (§1). */
const SET_ONES = registry.tables.combo_scores.set[1];      // Сет единиц = 100
const SET_FIVES = registry.tables.combo_scores.set[5];     // Сет пятёрок = 50
const SET_TWOS = registry.tables.combo_scores.set[2];      // Сет двоек = 20
const QUAD_ONES = registry.tables.combo_scores.quad[1];    // Каре единиц = 200
const QUAD_FIVES = registry.tables.combo_scores.quad[5];   // Каре пятёрок = 100
const ROYAL_ONES = registry.tables.combo_scores.royal[1];  // Роял единиц = 1000
const SINGLE_ONE = registry.tables.single_face_scores[1];  // Одиночная 1 = 10
const SINGLE_FIVE = registry.tables.single_face_scores[5]; // Одиночная 5 = 5
/** Множители §7 (из таблицы реестра): уровни 1/2/3. */
const X2 = registry.tables.upgrade_multipliers[1];
const X3 = registry.tables.upgrade_multipliers[2];
const X4 = registry.tables.upgrade_multipliers[3];

describe('AC-2: группа из единиц/пятёрок — своя шкала; одиночные зачётные — ones/fives', () => {
  test('сет из единиц [1,1,1,3,4]: set=3 → ×4; ones=5 сет не касается', () => {
    const breakdown = scoreRoll([1, 1, 1, 3, 4]).breakdown;
    expect(breakdown).toHaveLength(1); // только сет, одиночных 1 в разбивке нет
    const rSet = computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ set: 3, ones: 1 }) }));
    expect(rSet.instances[0].amount).toBe(SET_ONES * X4); // ×4 по set, НЕ ×2 по ones
    const rOnes = computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ ones: MAX_LEVEL }) }));
    expect(rOnes.instances[0].amount).toBe(SET_ONES); // шкала ones — без влияния
  });

  test('сет из единиц + одиночная 5 [1,1,1,2,5]: шкалы независимы (set ×4, fives ×2, ones не касается)', () => {
    const breakdown = scoreRoll([1, 1, 1, 2, 5]).breakdown;
    const r = computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ set: 3, fives: 1, ones: MAX_LEVEL }) }));
    expect(r.instances.map((i) => i.amount)).toEqual([SET_ONES * X4, SINGLE_FIVE * X2]);
    expect(r.total).toBe(SET_ONES * X4 + SINGLE_FIVE * X2);
  });

  test('каре из единиц [1,1,1,1,3]: quad=1 → ×2; ones=5 не касается', () => {
    const breakdown = scoreRoll([1, 1, 1, 1, 3]).breakdown;
    expect(breakdown[0]).toMatchObject({ kind: 'combo', combo: 'quad' });
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ ones: MAX_LEVEL }) })).instances[0].amount)
      .toBe(QUAD_ONES);
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ quad: 1, ones: MAX_LEVEL }) })).instances[0].amount)
      .toBe(QUAD_ONES * X2);
  });

  test('каре из пятёрок [5,5,5,5,3]: quad=2 → ×3; fives=5 не касается', () => {
    const breakdown = scoreRoll([5, 5, 5, 5, 3]).breakdown;
    expect(breakdown[0]).toMatchObject({ kind: 'combo', combo: 'quad' });
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ fives: MAX_LEVEL }) })).instances[0].amount)
      .toBe(QUAD_FIVES);
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ quad: 2, fives: MAX_LEVEL }) })).instances[0].amount)
      .toBe(QUAD_FIVES * X3);
  });

  test('роял из единиц [1,1,1,1,1]: royal=1 → ×2; ones=5 не касается', () => {
    const breakdown = scoreRoll([1, 1, 1, 1, 1]).breakdown;
    expect(breakdown[0]).toMatchObject({ kind: 'combo', combo: 'royal' });
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ ones: MAX_LEVEL }) })).instances[0].amount)
      .toBe(ROYAL_ONES);
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ royal: 1, ones: MAX_LEVEL }) })).instances[0].amount)
      .toBe(ROYAL_ONES * X2);
  });

  test('сет из пятёрок [5,5,5,3,4]: set=2 → ×3; fives=5 не касается', () => {
    const breakdown = scoreRoll([5, 5, 5, 3, 4]).breakdown;
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ fives: MAX_LEVEL }) })).instances[0].amount)
      .toBe(SET_FIVES);
    expect(computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ set: 2, fives: MAX_LEVEL }) })).instances[0].amount)
      .toBe(SET_FIVES * X3);
  });

  test('смешанная разбивка [2,2,2,1,5]: сет×2, одиночная 1×2, одиночная 5×3 — каждый по своей шкале', () => {
    const breakdown = scoreRoll([2, 2, 2, 1, 5]).breakdown;
    expect(breakdown.map((e) => scaleOfOracle(e))).toEqual(['set', 'ones', 'fives']);
    const r = computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ set: 1, ones: 1, fives: 2 }) }));
    expect(r.instances.map((i) => i.amount)).toEqual([SET_TWOS * X2, SINGLE_ONE * X2, SINGLE_FIVE * X3]);
    expect(r.total).toBe(SET_TWOS * X2 + SINGLE_ONE * X2 + SINGLE_FIVE * X3);
  });
});

// ─── AC-3: мгновенные эффекты не получают шкалы §7; Рыцарь — только база слагаемого ───

describe('AC-3: величины мгновенных неизменны при upgrades все 0 против всех 5', () => {
  /** Величины поставляет контекст (классы/грани, story-006) — фикстура теста. */
  const FROZEN = 30;
  const BURNING = 12;
  const ELECTRIFIED = 8;
  const BLOOD = 20;
  const ICE = 6;
  const MAGMA = 9;

  /**
   * Контекст с полным набором мгновенных; amount Рыцаря = полная сумма разбивки
   * с прокачкой своих экземпляров (контракт story-006: поставляется контекстом,
   * Σ oracleBase).
   */
  function ctxWithInstants(upgrades: UpgradeLevels): DamageContext {
    const breakdown = scoreRoll([1, 1, 1, 2, 5]).breakdown; // сет(1) 100 + одиночная 5
    const knightAmount = breakdown.reduce((s, e) => s + oracleBase(e, upgrades), 0);
    return makeCtx({
      breakdown,
      upgrades,
      instant: [
        { source: 'knight', amount: knightAmount },
        { source: 'frozen', amount: FROZEN },
        { source: 'burning', amount: BURNING },
        { source: 'electrified', amount: ELECTRIFIED },
        { source: 'blood', amount: BLOOD },
        { source: 'ice', amount: ICE },
        { source: 'magma', amount: MAGMA },
      ],
    });
  }

  test('Оледенение/Поджигание/Электризация/Ледяной/Магмовый идентичны; Магия крови — не урон; Рыцарь — только сумма баз', () => {
    const zero = computeDamage(ctxWithInstants(ZERO_UPGRADES));
    const max = computeDamage(ctxWithInstants(MAX_UPGRADES));
    const instants = (r: typeof zero): Record<string, number | undefined> =>
      Object.fromEntries(r.instances.filter((i) => i.origin === 'instant').map((i) => [i.source, i.amount]));
    const z = instants(zero);
    const m = instants(max);

    // Прочие мгновенные — величины из граней, шкалы §7 к ним не применяются (§4).
    expect(m.frozen).toBe(FROZEN);
    expect(m.burning).toBe(BURNING);
    expect(m.electrified).toBe(ELECTRIFIED);
    expect(m.ice).toBe(ICE);
    expect(m.magma).toBe(MAGMA);
    expect(m.frozen).toBe(z.frozen);
    expect(m.burning).toBe(z.burning);
    expect(m.electrified).toBe(z.electrified);
    expect(m.ice).toBe(z.ice);
    expect(m.magma).toBe(z.magma);
    // Магия крови — лечение: экземпляр урона по врагу не создаётся.
    expect(z.blood).toBeUndefined();
    expect(m.blood).toBeUndefined();

    // Запись умножена по §7: сет ×10, одиночная 5 ×10.
    expect(max.instances.filter((i) => i.origin === 'record').map((i) => i.amount))
      .toEqual([SET_ONES * 10, SINGLE_FIVE * 10]);

    // Рыцарь E6: меняется ТОЛЬКО через базу слагаемого — полную сумму разбивки с
    // прокачкой (105 → 1050); дополнительного множителя конвейер к нему не применяет
    // (модификаторы E4 пусты → amount = base).
    const recordBaseSum = (r: typeof zero) =>
      r.instances.filter((i) => i.origin === 'record').reduce((s, i) => s + i.base, 0);
    expect(z.knight).toBe(SET_ONES + SINGLE_FIVE);
    expect(m.knight).toBe(SET_ONES * 10 + SINGLE_FIVE * 10);
    expect(z.knight).toBe(recordBaseSum(zero));
    expect(m.knight).toBe(recordBaseSum(max));
    const knightMax = max.instances.find((i) => i.origin === 'instant' && i.source === 'knight');
    expect(knightMax?.amount).toBe(knightMax?.base);

    // Итог = сумма всех экземпляров (запись + мгновенные).
    expect(max.total).toBe(max.instances.reduce((s, i) => s + i.amount, 0));
    expect(zero.total).toBe(zero.instances.reduce((s, i) => s + i.amount, 0));
  });
});

// ─── AC-4: единый источник §7; второй копии таблицы в damage нет ───

/** Строки исходника без комментариев (комментарийная строка: `//`, `*`, `/*`). */
function withoutComments(source: string): string[] {
  return source.split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .map((line) => line.replace(/\s*\/\/.*$/, ''));
}

/** Подсчёт вхождений подстроки в наборе строк. */
function countIn(lines: readonly string[], needle: string): number {
  return lines.reduce((n, line) => n + line.split(needle).length - 1, 0);
}

describe('AC-4: таблица §7 — единый канал реестра, второй копии в damage нет', () => {
  const source = readFileSync(computeDamagePath, 'utf8');

  test('instanceBase читает registry.upgrades ровно один раз (единственная точка применения §7)', () => {
    expect(countIn(withoutComments(source), 'registry.upgrades')).toBe(1);
  });

  test('второй копии таблицы в damage нет: ни tables.upgrade_multipliers, ни литерального массива §7', () => {
    const damageSources = [
      readFileSync(join(damageDir, 'compute-damage.ts'), 'utf8'),
      readFileSync(join(damageDir, 'damage-context.ts'), 'utf8'),
      readFileSync(join(damageDir, 'damage-journal.ts'), 'utf8'),
    ];
    for (const src of damageSources) {
      const code = withoutComments(src);
      expect(countIn(code, 'upgrade_multipliers')).toBe(0);
      expect(/\[\s*1\s*,\s*2\s*,\s*3\s*,\s*4\s*,\s*5\s*,\s*10\s*\]/.test(code.join('\n'))).toBe(false);
    }
  });

  test('hardcode guard: в src/engine/src/damage нет игровых литералов (включая §7)', () => {
    // Отчётные пути — от корня репозитория (форма allowlist как в scanProductSources),
    // иначе освобождённые алгоритмические записи не совпадут и скан даст ложняк.
    const gameValues = collectGameValues(yamlPath);
    for (const name of ['compute-damage.ts', 'damage-context.ts', 'damage-journal.ts']) {
      const file = join(damageDir, name);
      const violations = scanSource(readFileSync(file, 'utf8'), `src/engine/src/damage/${name}`, gameValues);
      expect(violations, name).toEqual([]);
    }
  });

  test('контекст идёт из RunState: buildDamageContext кладёт state.upgrades; формы типов совпадают', () => {
    expect(withoutComments(readFileSync(damageContextPath, 'utf8')).some((l) => l.includes('upgrades: state.upgrades'))).toBe(true);
    const fromRunState: RunState['upgrades'] = ZERO_UPGRADES;
    const intoCtx: DamageContext['upgrades'] = fromRunState;
    expect(Object.keys(intoCtx)).toHaveLength(7);
    expect(intoCtx.set).toBe(0);
  });

  test('чувствительность скана: внедрённая second-копия §7 в instanceBase детектируется', () => {
    const mutated = source.replace(
      '  const scale = scaleOf(entry);',
      '  const scale = scaleOf(entry);\n  const duplicateTable: readonly number[] = [1, 2, 3, 4, 5, 10];',
    );
    expect(mutated).not.toBe(source); // якорь найден (без ложной чувствительности)
    expect(/\[\s*1\s*,\s*2\s*,\s*3\s*,\s*4\s*,\s*5\s*,\s*10\s*\]/.test(withoutComments(mutated).join('\n'))).toBe(true);
    expect(countIn(withoutComments(mutated), 'registry.upgrades')).toBe(1);
    // Канал tables.upgrade_multipliers как дубль — тоже ловится.
    const altMutated = source.replace(
      '  const scale = scaleOf(entry);',
      '  const scale = scaleOf(entry);\n  const duplicateMult = registry.tables.upgrade_multipliers;',
    );
    expect(countIn(withoutComments(altMutated), 'upgrade_multipliers')).toBe(1);
  });
});

// ─── AC-5: тип определяется канонической разбивкой scoreRoll, не переобозначается ───

describe('AC-5: тип экземпляра из разбивки scoring; сет не дробится на одиночные ради шкалы', () => {
  test('бросок [1,1,1,3,4] → ровно один экземпляр combo set; одиночных единиц разбивка не содержит', () => {
    const scored = scoreRoll([1, 1, 1, 3, 4]);
    expect(scored.breakdown).toEqual([
      {
        kind: 'combo',
        combo: 'set',
        dice: ['die-0', 'die-1', 'die-2'],
        score: SET_ONES,
      },
    ]);
    expect(scored.breakdown.some((e) => e.kind === 'single')).toBe(false);
    // computeDamage верит разбивке: один record-экземпляр шкалы set.
    const r = computeDamage(makeCtx({ breakdown: scored.breakdown, upgrades: withUpgrades({ set: 1 }) }));
    expect(r.instances).toHaveLength(1);
    expect(r.instances[0].base).toBe(SET_ONES * X2);
  });

  test('ones=5 при set=0 не меняет сет из единиц (переобозвать его одиночными нельзя)', () => {
    const breakdown = scoreRoll([1, 1, 1, 3, 4]).breakdown;
    const r = computeDamage(makeCtx({ breakdown, upgrades: withUpgrades({ ones: MAX_LEVEL }) }));
    expect(r.instances[0].amount).toBe(SET_ONES); // ×1, не ×10
  });

  test('четыре единицы [1,1,1,1,3] — каре, а не «сет + одиночная 1»; разбивка детерминирована', () => {
    const first = scoreRoll([1, 1, 1, 1, 3]);
    const second = scoreRoll([1, 1, 1, 1, 3]);
    expect(first).toEqual(second); // повторный вызов — идентичная классификация
    expect(first.breakdown).toHaveLength(1);
    expect(first.breakdown[0]).toMatchObject({ kind: 'combo', combo: 'quad', score: QUAD_ONES });
    // Прокачка ones не «пересобирает» сет в одиночные: без quad вклад = база.
    const r = computeDamage(makeCtx({ breakdown: first.breakdown, upgrades: withUpgrades({ ones: MAX_LEVEL }) }));
    expect(r.instances[0].base).toBe(QUAD_ONES);
  });

  test('мутация «вход не меняется»: computeDamage не мутирует ctx/разбивку при применениях §7', () => {
    const ctx = makeCtx({ breakdown: scoreRoll([1, 1, 1, 2, 5]).breakdown, upgrades: withUpgrades({ set: 2, fives: 1 }) });
    const snapshot = JSON.stringify(ctx);
    const a = computeDamage(ctx);
    const b = computeDamage(ctx);
    expect(JSON.stringify(ctx)).toBe(snapshot);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b)); // чистая (state, ctx) → один результат
  });
});

// ─── Мутационная чувствительность (os.tmpdir, откат rmSync) ───

type ComputeDamageModule = { computeDamage: typeof computeDamage };

/**
 * Мутант compute-damage.ts (конвенция compute_damage_core): единственная runtime-зависимость —
 * registry (импорты core/state — только типы, стираются). Мутация обязана найтись в исходнике
 * (иначе — ошибка теста, не ложная чувствительность). Откат — rmSync временного каталога.
 */
async function loadComputeDamageMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ComputeDamageModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-combo002-mutant-'));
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
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as ComputeDamageModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

describe('мутации §7-маппинга во временных копиях → нужные проверки падают; откат восстановлен', () => {
  test('мутация «сет наследует шкалу ones» (scaleOf) → AC-2 падает: сет ×2 вместо ×4', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: `  if (entry.kind === 'combo') return entry.combo;`,
        to: `  if (entry.kind === 'combo') return entry.combo === 'set' ? 'ones' : entry.combo;`,
      },
    ]);
    try {
      const ctx = makeCtx({
        breakdown: scoreRoll([1, 1, 1, 3, 4]).breakdown,
        upgrades: withUpgrades({ set: 3, ones: 1 }),
      });
      expect(computeDamage(ctx).instances[0].amount).toBe(SET_ONES * X4); // канон
      expect(mod.computeDamage(ctx).instances[0].amount).toBe(SET_ONES * X2); // мутант: ones ×2
      expect(mod.computeDamage(ctx).instances[0].amount).not.toBe(SET_ONES * X4);
    } finally {
      cleanup();
    }
    // Откат: рабочий файл не изменён, канон снова ×4.
    const ctx = makeCtx({
      breakdown: scoreRoll([1, 1, 1, 3, 4]).breakdown,
      upgrades: withUpgrades({ set: 3, ones: 1 }),
    });
    expect(computeDamage(ctx).instances[0].amount).toBe(SET_ONES * X4);
  });

  test('мутация «множитель set применяется к мгновенным» → AC-3 падает: frozen 300 вместо 30', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      {
        from: `    const base = mageEnchant ? effect.amount * (effect.mageMultiplier ?? registry.tables.mage_multiplier[0]) : effect.amount;`,
        to: `    const base = (mageEnchant ? effect.amount * (effect.mageMultiplier ?? registry.tables.mage_multiplier[0]) : effect.amount) * registry.upgrades.set[ctx.upgrades.set];`,
      },
    ]);
    try {
      const breakdown = scoreRoll([1, 1, 1, 2, 5]).breakdown;
      const ctx = makeCtx({
        breakdown,
        upgrades: MAX_UPGRADES,
        instant: [
          { source: 'frozen', amount: 30 },
          { source: 'ice', amount: 6 },
        ],
      });
      const canon = computeDamage(ctx);
      const mutant = mod.computeDamage(ctx);
      const bySource = (r: typeof canon, s: string) => r.instances.find((i) => i.source === s)?.amount;
      expect(bySource(canon, 'frozen')).toBe(30);
      expect(bySource(canon, 'ice')).toBe(6);
      expect(bySource(mutant, 'frozen')).toBe(30 * 10); // ×upgrades.set[MAX]=10 — канал протек
      expect(bySource(mutant, 'ice')).toBe(6 * 10);
    } finally {
      cleanup();
    }
    expect(computeDamage(makeCtx({
      breakdown: scoreRoll([1, 1, 1, 2, 5]).breakdown,
      upgrades: MAX_UPGRADES,
      instant: [{ source: 'frozen', amount: 30 }],
    })).instances.find((i) => i.source === 'frozen')?.amount).toBe(30);
  });

  test('мутация «двойной канал §7» (множитель применён дважды) → AC-1 оракул падает; скан AC-4 ловит канал', async () => {
    const { mod, source, cleanup } = await loadComputeDamageMutant([
      {
        from: `  return entry.score * registry.upgrades[scale][level];`,
        to: `  return entry.score * registry.upgrades[scale][level] * (level === 0 ? 1 : registry.tables.upgrade_multipliers[level]);`,
      },
    ]);
    try {
      // Статически: второй канал появления upgrade_multipliers — нарушение AC-4.
      expect(countIn(withoutComments(source), 'upgrade_multipliers')).toBe(1);
      const ctx = makeCtx({
        breakdown: scoreRoll([1, 1, 1, 2, 5]).breakdown,
        upgrades: withUpgrades({ set: 2 }),
      });
      const canon = computeDamage(ctx);
      const mutant = mod.computeDamage(ctx);
      expect(canon.instances[0].base).toBe(SET_ONES * X3);            // ×3 один раз
      expect(mutant.instances[0].base).toBe(SET_ONES * X3 * X3);      // ×9 — двойное применение
      expect(mutant.total).not.toBe(canon.total);
    } finally {
      cleanup();
    }
    expect(countIn(withoutComments(readFileSync(computeDamagePath, 'utf8')), 'upgrade_multipliers')).toBe(0);
  });

  test('мутация «общий множитель на весь банк» (всегда шкала set) → соседний экземпляр меняется, AC-1 падает', async () => {
    const { mod, cleanup } = await loadComputeDamageMutant([
      { from: `  const level = upgrades[scale];`, to: `  const level = upgrades.set;` },
    ]);
    try {
      const ctx = makeCtx({
        breakdown: scoreRoll([1, 1, 1, 2, 5]).breakdown,
        upgrades: withUpgrades({ set: 3, fives: 0 }),
      });
      const canon = computeDamage(ctx);
      const mutant = mod.computeDamage(ctx);
      expect(canon.instances[1].base).toBe(SINGLE_FIVE);       // сосед без своей прокачки
      expect(mutant.instances[1].base).toBe(SINGLE_FIVE * X4); // мутант тянет всех за сетом
      expect(mutant.total).not.toBe(canon.total);
    } finally {
      cleanup();
    }
    const ctx = makeCtx({
      breakdown: scoreRoll([1, 1, 1, 2, 5]).breakdown,
      upgrades: withUpgrades({ set: 3, fives: 0 }),
    });
    expect(computeDamage(ctx).instances[1].base).toBe(SINGLE_FIVE);
  });
});
