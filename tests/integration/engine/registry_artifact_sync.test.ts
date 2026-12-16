import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { registry } from '../../../src/engine/src/data/registry';
import type {
  ComboType,
  DamageType,
  EntityName,
  EntityRef,
  FormulaName,
  FormulaRef,
  ItemDef,
  ItemId,
  Registry,
} from '../../../src/engine/src/data/registry';
import { assertArtifactInSync } from './support/registry-drift';

// Story-002 (foundation-registry): типизированный Registry — артефакт, коммит
// и CI-сверка дрейфа с entities.yaml (ADR-0008, ревизия 2026-11-20).
// QA-кейсы story: AC-1 типизированный доступ/закрытые unions, AC-2 drift-сверка
// артефакт↔yaml с мутационной чувствительностью в обе стороны, AC-3 значения
// артефакта = записи yaml, AC-4 артефакт не gitignore + канон-сверка tables
// (registry_tables_sync.test.ts) — отдельный слой, НЕ дублируется здесь.
// Кросс-граничная интеграция: генератор (plain node .mjs) ↔ engine-артефакт ↔
// тестовая инфраструктура (yaml@2 — dev-зависимость вне engine).
// Все мутации yaml/артефакта — во временных копиях (os.tmpdir) с полным откатом;
// закоммиченные файлы тестами не изменяются.

const repoRoot = resolve(import.meta.dirname, '../../..');
const generatorPath = join(repoRoot, 'tools', 'gen-registry.mjs');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const artifactPath = join(repoRoot, 'src', 'engine', 'src', 'data', 'registry.ts');
const tablesSyncPath = join(repoRoot, 'tests', 'unit', 'engine', 'registry_tables_sync.test.ts');
const yamlText = readFileSync(yamlPath, 'utf8');
const yamlDoc = parse(yamlText) as Record<string, unknown>;
const artifactText = readFileSync(artifactPath, 'utf8');

const tmpRoot = mkdtempSync(join(tmpdir(), 'registry-artifact-sync-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/** Запись entities.yaml (служебные поля + данные секции). Индексная подпись
 * writable: мутации допустимы только на временных копиях yaml (os.tmpdir). */
interface YamlRecord {
  readonly name: string;
  readonly status: string;
  [key: string]: unknown;
}

/** Секция yaml как список записей; отсутствие секции — loud-ошибка. */
function records(section: string): YamlRecord[] {
  const list = yamlDoc[section];
  if (!Array.isArray(list)) throw new Error(`entities.yaml: секция '${section}' отсутствует`);
  return list as YamlRecord[];
}

/** Active-записи секции (deprecated в артефакт не эмитируются). */
function active(section: string): YamlRecord[] {
  return records(section).filter((entry) => entry.status === 'active');
}

/** Запись tables по имени. */
function tableEntry(name: string): YamlRecord {
  const entry = records('tables').find((e) => e.name === name);
  if (!entry) throw new Error(`entities.yaml: tables.${name} отсутствует`);
  return entry;
}

/** values записи tables (данные yaml, не канон). */
function tableValues(name: string): Record<string, unknown> {
  return tableEntry(name).values as Record<string, unknown>;
}

/** Запуск генератора (plain node .mjs) с аргументами. */
function runGenerator(args: readonly string[]): { status: number | null; stderr: string } {
  const result = spawnSync(process.execPath, [generatorPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stderr: result.stderr ?? '' };
}

/** Временный каталог кейса (полностью удаляется в afterAll). */
function caseDir(): string {
  return mkdtempSync(join(tmpRoot, 'case-'));
}

/** Генерация на мутированной копии yaml (parse→mutate→stringify во временный файл). */
function generateFromDoc(
  dir: string,
  mutate: (doc: Record<string, unknown>) => void,
): { yamlCopy: string; out: string; status: number | null; stderr: string } {
  const doc = parse(yamlText) as Record<string, unknown>;
  mutate(doc);
  const yamlCopy = join(dir, 'entities.yaml');
  writeFileSync(yamlCopy, stringify(doc), 'utf8');
  const out = join(dir, 'registry.ts');
  const run = runGenerator(['--yaml', yamlCopy, '--out', out]);
  return { yamlCopy, out, status: run.status, stderr: run.stderr };
}

/** Мутация константы dice_count в копии yaml (5→6) — данные изменены. */
function mutateDiceCount(doc: Record<string, unknown>): void {
  const constants = doc.constants as YamlRecord[];
  const entry = constants.find((e) => e.name === 'dice_count');
  if (!entry) throw new Error('entities.yaml: constants.dice_count отсутствует');
  if (entry.value !== 5) throw new Error('entities.yaml: constants.dice_count.value ожидается 5');
  entry.value = 6;
}

describe('AC-1: типизированный Registry по Key Interfaces ADR-0008', () => {
  test('все 7 секций типизированы; constants — числа; damageTypes — readonly tuple в порядке yaml', () => {
    const r: Registry = registry;
    const sections: ReadonlyArray<keyof Registry> = [
      'constants', 'damageTypes', 'entities', 'formulas', 'generation', 'items', 'tables', 'upgrades',
    ];
    expect(Object.keys(r).sort()).toEqual([...sections].sort());

    const diceCount: number = r.constants.dice_count;
    const lockLimit: number = r.constants.base_lock_limit;
    const splitMultiplier: number = r.constants.obsidian_split_multiplier;
    const partyMax: number = r.constants.party_max;
    const startHp: number = r.constants.max_character_hp;
    expect([diceCount, lockLimit, splitMultiplier, partyMax, startHp].every(Number.isInteger)).toBe(true);

    const tuple: readonly ['physical', 'fire', 'cold', 'holy'] = r.damageTypes;
    expect(tuple).toEqual(['physical', 'fire', 'cold', 'holy']);
    const damageTypesEntry = records('entities').find((e) => e.name === 'damage_types');
    const attributes = damageTypesEntry?.attributes;
    if (attributes === null || typeof attributes !== 'object' || !('types' in attributes)) {
      throw new Error('entities.yaml: damage_types.attributes.types отсутствует');
    }
    const yamlTypes = attributes.types as readonly string[];
    expect(tuple).toEqual(yamlTypes); // порядок — из yaml, не алфавитный
    const physical: DamageType = tuple[0];
    expect(physical).toBe('physical');

    const armor: ItemDef = r.items.armor;
    expect(armor.category).toBe('artifact');
    const ghost: EntityRef = r.entities.ghost_variant;
    expect(ghost.damage_filter).toBe('ghost_threshold');
    const threshold: FormulaRef = r.formulas.ghost_threshold;
    expect(threshold.variables).toContain('floor');
    const setScale: readonly number[] = r.upgrades.set;
    expect(setScale[0]).toBe(1);

    const faceScore: number = r.tables.single_face_scores[1];
    const comboSet: Readonly<Record<number, number>> = r.tables.combo_scores.set;
    const upgradeMult: number = r.tables.upgrade_multipliers[5];
    const slotHp: number = r.tables.enemy_slots[1].fight1.hp;
    expect(faceScore).toBe(10);
    expect(comboSet[1]).toBe(100);
    expect(upgradeMult).toBe(10);
    expect(slotHp).toBe(100);
  });

  test('закрытые unions: невалидный ключ/индекс → ошибка компиляции (@ts-expect-error)', () => {
    // @ts-expect-error ItemId закрыт: произвольный ключ не входит в union
    registry.items.nonexistent_item;
    // @ts-expect-error ComboType закрыт: произвольная шкала не входит в union
    registry.upgrades.nonexistent_scale;
    // @ts-expect-error EntityName закрыт: произвольная разновидность не входит в union
    registry.entities.nonexistent_variant;
    // @ts-expect-error FormulaName закрыт: произвольная формула не входит в union
    registry.formulas.nonexistent_formula;
    // @ts-expect-error deprecated character_max_hp не эмитируется — FormulaName закрыт
    registry.formulas.character_max_hp;
    // @ts-expect-error constants — точный тип: неизвестная константа не входит в ключи
    registry.constants.nonexistent_constant;
    // @ts-expect-error damageTypes — readonly tuple длины 4: индекс 4 вне границ
    registry.damageTypes[4];
  });

  test('dependencies @gm/engine пусты (артефакт не тянет runtime-зависимостей)', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'src', 'engine', 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
  });
});

describe('AC-2: CI-сверка дрейфа артефакт↔yaml (мутационная чувствительность в обе стороны)', () => {
  test('чистый репозиторий → артефакт побайтово равен свежей генерации', () => {
    expect(existsSync(artifactPath)).toBe(true);
    assertArtifactInSync({ yamlPath, artifactPath });
  });

  test('правка значения yaml без регенерации (dice_count 5→6) → сверка падает с причиной', () => {
    const dir = caseDir();
    const mutated = generateFromDoc(dir, mutateDiceCount);
    expect(mutated.status).toBe(0);
    expect(() => assertArtifactInSync({ yamlPath: mutated.yamlCopy, artifactPath }))
      .toThrow(/registry drift/);
    expect(() => assertArtifactInSync({ yamlPath: mutated.yamlCopy, artifactPath }))
      .toThrow(/dice_count/); // причина называет расходящееся значение
  });

  test('ручная правка числа в копии артефакта → сверка со свежей генерацией падает', () => {
    const dir = caseDir();
    const artifactCopy = join(dir, 'registry.ts');
    const mutatedText = artifactText.replace('dice_count: 5,', 'dice_count: 6,');
    expect(mutatedText).not.toBe(artifactText); // мутация действительно применилась
    writeFileSync(artifactCopy, mutatedText, 'utf8');
    expect(() => assertArtifactInSync({ yamlPath, artifactPath: artifactCopy }))
      .toThrow(/registry drift/);
  });

  test('откат мутаций → сверка снова проходит; закоммиченные файлы не изменены', () => {
    const yamlCase = caseDir();
    const mutated = generateFromDoc(yamlCase, mutateDiceCount);
    expect(mutated.status).toBe(0);
    expect(() => assertArtifactInSync({ yamlPath: mutated.yamlCopy, artifactPath }))
      .toThrow(/registry drift/);

    const artifactCase = caseDir();
    const artifactCopy = join(artifactCase, 'registry.ts');
    writeFileSync(artifactCopy, artifactText.replace('dice_count: 5,', 'dice_count: 6,'), 'utf8');
    expect(() => assertArtifactInSync({ yamlPath, artifactPath: artifactCopy }))
      .toThrow(/registry drift/);

    // Откат: временные копии удалены; репозиторные yaml/артефакт не тронуты.
    rmSync(yamlCase, { recursive: true, force: true });
    rmSync(artifactCase, { recursive: true, force: true });
    expect(readFileSync(yamlPath, 'utf8')).toBe(yamlText);
    expect(readFileSync(artifactPath, 'utf8')).toBe(artifactText);
    assertArtifactInSync({ yamlPath, artifactPath });
  });

  test('только пробелы/порядок ключей yaml без изменения данных → вывод идентичен, дрейфа нет', () => {
    const dir = caseDir();
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(yamlDoc).reverse()) {
      const value = yamlDoc[key];
      reordered[key] = Array.isArray(value) ? [...value].reverse() : value;
    }
    const yamlCopy = join(dir, 'entities.yaml');
    writeFileSync(yamlCopy, `# drift-проверка: только порядок/пробелы, данные не изменены\n\n${stringify(reordered)}\n`, 'utf8');
    const out = join(dir, 'registry.ts');
    const run = runGenerator(['--yaml', yamlCopy, '--out', out]);
    expect(run.status).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(artifactText); // детерминизм story-001
    assertArtifactInSync({ yamlPath: yamlCopy, artifactPath });
  });

  test('добавление записи в yaml без регенерации → сверка падает', () => {
    const dir = caseDir();
    const mutated = generateFromDoc(dir, (doc) => {
      const constants = doc.constants as Array<Record<string, unknown>>;
      constants.push({ name: 'drift_probe', status: 'active', value: 1 });
    });
    expect(mutated.status).toBe(0);
    expect(() => assertArtifactInSync({ yamlPath: mutated.yamlCopy, artifactPath }))
      .toThrow(/registry drift/);
    expect(() => assertArtifactInSync({ yamlPath: mutated.yamlCopy, artifactPath }))
      .toThrow(/drift_probe/);
  });

  test('удаление артефакта → сверка падает loudly', () => {
    const dir = caseDir();
    const missingPath = join(dir, 'missing', 'registry.ts');
    expect(existsSync(missingPath)).toBe(false);
    expect(() => assertArtifactInSync({ yamlPath, artifactPath: missingPath }))
      .toThrow(/registry drift/);
    expect(() => assertArtifactInSync({ yamlPath, artifactPath: missingPath }))
      .toThrow(/артефакт не читается/);
  });
});

describe('AC-3: значения артефакта = записи entities.yaml (сверка данных, не канона)', () => {
  test('constants = active-записи yaml: dice_count=5, party_max=4, max_character_hp=100, base_lock_limit=1, obsidian_split_multiplier=6', () => {
    const fromYaml: Record<string, number> = {};
    for (const entry of active('constants')) fromYaml[entry.name] = entry.value as number;
    expect(registry.constants).toEqual(fromYaml);
    expect(registry.constants).toEqual({
      dice_count: 5,
      party_max: 4,
      max_character_hp: 100, // начальное HP (§5, Q12), не потолок
      base_lock_limit: 1,
      obsidian_split_multiplier: 6,
    });
  });

  test('items: category/unique_per_run/notes всех active-записей; артефакты уникальны, кубики/расходники — нет', () => {
    const activeItems = active('items');
    expect(Object.keys(registry.items).sort()).toEqual(activeItems.map((e) => e.name).sort());
    for (const entry of activeItems) {
      const def: ItemDef = registry.items[entry.name as ItemId];
      expect(def.category).toBe(entry.category);
      expect(def.unique_per_run).toBe(entry.unique_per_run);
      expect(def.notes).toBe(entry.notes); // описания сохранены для ховер-модалок app
    }
    const artifactNames: readonly ItemId[] = ['armor', 'clock', 'pencil', 'fishing_rod', 'cross', 'numerator'];
    for (const id of artifactNames) {
      expect(registry.items[id].category).toBe('artifact');
      expect(registry.items[id].unique_per_run).toBe(true);
    }
    for (const entry of activeItems) {
      if (entry.category !== 'artifact') {
        expect(registry.items[entry.name as ItemId].unique_per_run).toBe(false);
      }
    }
  });

  test('entities: 3 разновидности из yaml; damage_types промотирован в damageTypes и не дублируется', () => {
    expect(Object.keys(registry.entities).sort()).toEqual(['burning_variant', 'frozen_variant', 'ghost_variant']);
    expect(Object.keys(registry.entities)).not.toContain('damage_types');
    expect(registry.entities.burning_variant).toEqual({ immune_to: 'fire', vulnerable_to: 'cold' });
    expect(registry.entities.frozen_variant).toEqual({ immune_to: 'cold', vulnerable_to: 'fire' });
    expect(registry.entities.ghost_variant).toEqual({ vulnerable_to: 'holy', damage_filter: 'ghost_threshold' });
    for (const entry of active('entities')) {
      if (entry.name === 'damage_types') continue;
      const attrs = { ...(entry.attributes as Record<string, unknown>) };
      delete attrs.effect_source; // служебная ссылка на канон, в артефакт не эмитируется
      const ref: EntityRef = registry.entities[entry.name as EntityName];
      expect(ref).toEqual(attrs);
    }
  });

  test('formulas: метаданные active-записей yaml; deprecated character_max_hp отсутствует', () => {
    const activeFormulas = active('formulas');
    expect(Object.keys(registry.formulas).sort()).toEqual(activeFormulas.map((e) => e.name).sort());
    expect(Object.keys(registry.formulas)).not.toContain('character_max_hp');
    for (const entry of activeFormulas) {
      const ref: FormulaRef = registry.formulas[entry.name as FormulaName];
      expect(ref.name).toBe(entry.name);
      expect(ref.source).toBe(entry.source);
      expect(ref.notes).toBe(entry.notes);
      expect(ref.variables).toEqual(entry.variables);
      expect(ref.referenced_by).toEqual(entry.referenced_by);
      expect(ref.output_range).toEqual(entry.output_range);
      // expression — только строковый литерал-метаданные, не исполняемый код
      expect(ref.expression).toBe(entry.expression);
    }
    expect(registry.formulas.calculated_character_hp.output_range).toEqual([100, 200]);
  });

  test('upgrades: 7 шкал §7, уровни 0–5 = базовый ×1 из notes + upgrade_multipliers yaml', () => {
    const scaleNames: readonly ComboType[] = ['big_straight', 'fives', 'ones', 'quad', 'royal', 'set', 'small_straight'];
    expect(Object.keys(registry.upgrades).sort()).toEqual([...scaleNames].sort());

    const multEntry = tableEntry('upgrade_multipliers');
    const baseMatch = /уровень\s*0\s*=\s*базовое состояние\s*\(×(\d+)/.exec(String(multEntry.notes));
    expect(baseMatch).not.toBeNull(); // базовый множитель — из данных yaml, не выдуман
    const mult = multEntry.values as Record<string, number>;
    const levels = Object.keys(mult).map(Number).sort((a, b) => a - b);
    const expectedScale = [Number(baseMatch?.[1]), ...levels.map((level) => mult[String(level)])];
    expect(expectedScale).toEqual([1, 2, 3, 4, 5, 10]);
    for (const name of scaleNames) {
      const scale: readonly number[] = registry.upgrades[name];
      expect(scale).toEqual(expectedScale);
    }
  });

  test('enemy_slots: целые HP/dice по этажам 1–5 без округлений (÷этаж — поведение Core, данные целые)', () => {
    const slots = registry.tables.enemy_slots;
    expect(Object.keys(slots).map(Number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(slots).toEqual(tableValues('enemy_slots'));
    const kinds = ['fight1', 'fight2', 'boss'] as const;
    for (const floor of [1, 2, 3, 4, 5] as const) {
      for (const kind of kinds) {
        expect(Number.isInteger(slots[floor][kind].hp)).toBe(true);
        expect(Number.isInteger(slots[floor][kind].dice)).toBe(true);
      }
    }
    expect(slots[1].fight1).toEqual({ hp: 100, dice: 1 });
    expect(slots[5].boss).toEqual({ hp: 1000, dice: 6 });
  });

  test('tables: single_face_scores/combo_scores/upgrade_multipliers = values yaml (канон-сверка — отдельный слой)', () => {
    expect(registry.tables.single_face_scores).toEqual(tableValues('single_face_scores'));
    expect(registry.tables.combo_scores).toEqual(tableValues('combo_scores'));
    expect(registry.tables.upgrade_multipliers).toEqual(tableValues('upgrade_multipliers'));
  });
});

describe('AC-4: артефакт коммитится (не gitignore); канон-сверка tables сохранена отдельным слоем', () => {
  test('registry.ts виден git и не попадает под gitignore', () => {
    // check-ignore: 0 = ignored, 1 = не ignored, 128 = ошибка git (fail-closed).
    const ignored = spawnSync('git', ['check-ignore', '-q', '--', artifactPath], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(ignored.status).toBe(1);
    // Файл должен быть виден git: отслеживается (committed) либо не игнорируется
    // как новый файл спринта — в обоих случаях попадает в коммит, не в gitignore.
    const visible = spawnSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '--', artifactPath],
      { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 },
    );
    expect(visible.status).toBe(0);
    expect(visible.stdout.trim().split('\n')).toContain('src/engine/src/data/registry.ts');
  });

  test('registry_tables_sync.test.ts существует и сверяет канон; drift-слой канон не читает (слои независимы)', () => {
    expect(existsSync(tablesSyncPath)).toBe(true);
    const syncSource = readFileSync(tablesSyncPath, 'utf8');
    expect(syncSource).toContain('RULES.md'); // канон-сверка tables yaml↔канон
    const driftSource = readFileSync(join(import.meta.dirname, 'support', 'registry-drift.ts'), 'utf8');
    expect(driftSource).not.toContain('RULES.md'); // drift-сверка артефакт↔yaml, не yaml↔канон
  });
});
