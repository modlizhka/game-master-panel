import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { registry } from '../../../src/engine/src/data/registry';
import type {
  DamageType,
  EntityRef,
  FormulaRef,
  ItemDef,
  Registry,
} from '../../../src/engine/src/data/registry';
import { scanSource } from './support/engine-isolation-scanner';

// Story-001 (foundation-registry): генератор tools/gen-registry.mjs —
// детерминированный вывод YAML→registry.ts (ADR-0008, ревизия 2026-11-20).
// QA-кейсы story: AC-1 секции/active-записи, AC-2 побайтово идентичный вывод,
// AC-3 нет typescript API/парсинга канона/исполняемого кода из expression,
// AC-4 upgrades/damageTypes из данных yaml.
// Сверка tables с каноном НЕ дублируется — registry_tables_sync.test.ts.
// Все мутации yaml/артефакта — во временных копиях (os.tmpdir) с полным откатом.

const repoRoot = resolve(import.meta.dirname, '../../..');
const generatorPath = join(repoRoot, 'tools', 'gen-registry.mjs');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const artifactPath = join(repoRoot, 'src', 'engine', 'src', 'data', 'registry.ts');
const yamlText = readFileSync(yamlPath, 'utf8');
const yamlDoc = parse(yamlText) as Record<string, unknown>;

const tmpRoot = mkdtempSync(join(tmpdir(), 'registry-generator-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/** Запуск генератора (plain node .mjs) с аргументами; результат spawnSync. */
function runGenerator(args: readonly string[] = []): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [generatorPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Временный каталог кейса (полностью удаляется в afterAll). */
function caseDir(): string {
  return mkdtempSync(join(tmpRoot, 'case-'));
}

/** Запуск генератора на временной копии yaml; возвращает путь вывода и результат. */
function runOnYamlCopy(dir: string, mutate: (doc: Record<string, unknown>) => void): { out: string; status: number | null; stderr: string } {
  const doc = parse(yamlText) as Record<string, unknown>;
  mutate(doc);
  const copyPath = join(dir, 'entities.yaml');
  writeFileSync(copyPath, stringify(doc), 'utf8');
  const out = join(dir, 'registry.ts');
  const result = runGenerator(['--yaml', copyPath, '--out', out]);
  return { out, status: result.status, stderr: result.stderr };
}

const NUM_KEY = /^(0|[1-9][0-9]*)$/;

/** Порядок ключей по контракту детерминизма: числовые по возрастанию, затем строки по кодовым точкам. */
function keyOrder(a: string, b: string): number {
  const an = NUM_KEY.test(a);
  const bn = NUM_KEY.test(b);
  if (an && bn) return Number(a) - Number(b);
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Проверяет сортировку ключей каждого объектного блока в области данных артефакта.
 * Массив ОДНОТИПНЫХ записей (generation.pools/tables — ADR-0009 §7) эмитит несколько
 * блоков на одном отступе, поэтому границы блока читаются по строкам `{`/`}`: без них
 * повторяющиеся наборы ключей ложно считались бы одним несортированным блоком.
 */
function expectObjectKeysSorted(artifactText: string): void {
  const dataRegion = artifactText.slice(artifactText.indexOf('export const registry'));
  const stack: Array<{ indent: number; keys: string[] }> = [];
  const flush = (level: { indent: number; keys: string[] }): void => {
    expect(level.keys, `ключи объекта на отступе ${level.indent}`).toEqual([...level.keys].sort(keyOrder));
  };
  for (const line of dataRegion.split('\n')) {
    const open = /^(\s*)\{$/.exec(line);
    if (open) {
      stack.push({ indent: open[1].length + 2, keys: [] });
      continue;
    }
    const close = /^(\s*)\},?$/.exec(line);
    if (close) {
      const childIndent = close[1].length + 2;
      while (stack.length > 0 && stack[stack.length - 1].indent >= childIndent) flush(stack.pop()!);
      continue;
    }
    const m = /^(\s*)(\d+|[A-Za-z_$][A-Za-z0-9_$]*|"(?:[^"\\]|\\.)*"):\s/.exec(line);
    if (!m) continue;
    const indent = m[1].length;
    const key = m[2].startsWith('"') ? (JSON.parse(m[2]) as string) : m[2];
    while (stack.length > 0 && stack[stack.length - 1].indent > indent) flush(stack.pop()!);
    if (stack.length === 0 || stack[stack.length - 1].indent < indent) {
      stack.push({ indent, keys: [key] });
    } else {
      stack[stack.length - 1].keys.push(key);
    }
  }
  while (stack.length > 0) flush(stack.pop()!);
}

/** Убирает комментарии генератора (построчные и блочные), оставляя код. */
function stripGeneratorComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

/** Секция tables yaml по имени записи (данные, не канон). */
function yamlTable(name: string): { values: Record<string, unknown>; notes?: string } {
  const tables = yamlDoc.tables as Array<{ name: string; values: Record<string, unknown>; notes?: string }>;
  const entry = tables.find((t) => t.name === name);
  if (!entry) throw new Error(`yaml: запись tables '${name}' отсутствует`);
  return entry;
}

describe('AC-1: генератор создаёт registry.ts со всеми секциями (active-записи)', () => {
  test('запуск по умолчанию → 8 секций (+generation ADR-0009), deprecated не эмитируется, yaml не в dependencies', () => {
    const result = runGenerator();
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(artifactPath)).toBe(true);

    const typed: Registry = registry;
    expect(Object.keys(typed).sort()).toEqual([
      'constants', 'damageTypes', 'entities', 'formulas', 'generation', 'items', 'tables', 'upgrades',
    ]);
    const text = readFileSync(artifactPath, 'utf8');
    for (const section of ['constants', 'damageTypes', 'entities', 'formulas', 'generation', 'items', 'tables', 'upgrades']) {
      expect(text, `секция ${section}`).toMatch(new RegExp(`^  ${section}: `, 'm'));
    }
    // Deprecated-запись character_max_hp не эмитируется: нет ключа/имени формулы
    // (упоминание в notes активной calculated_character_hp — история записи yaml, данные).
    expect(Object.keys(registry.formulas)).not.toContain('character_max_hp');
    expect(text).not.toMatch(/^\s+character_max_hp: \{/m);
    expect(text).not.toMatch(/export type FormulaName = .*"character_max_hp"/);

    // yaml@2 — dev-зависимость корневого пакета, не engine-runtime (ADR-0001/0008).
    const enginePkg = JSON.parse(readFileSync(join(repoRoot, 'src', 'engine', 'package.json'), 'utf8')) as Record<string, unknown>;
    const deps = (enginePkg.dependencies ?? {}) as Record<string, string>;
    expect(Object.keys(deps)).toEqual([]);
    expect(JSON.stringify(enginePkg)).not.toContain('"yaml"');
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
    expect(rootPkg.devDependencies.yaml).toBeDefined();
  });

  test('запись status: deprecated во временной копии yaml → не эмитируется', () => {
    const dir = caseDir();
    const { out, status, stderr } = runOnYamlCopy(dir, (doc) => {
      const items = doc.items as Array<{ name: string; status: string }>;
      items.find((i) => i.name === 'armor')!.status = 'deprecated';
    });
    expect(status, stderr).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toMatch(/^\s+armor: \{/m);
    expect(text).not.toMatch(/export type ItemId = .*"armor"/);
    // Остальные секции на месте — модуль не опустел.
    expect(text).toMatch(/^  constants: /m);
    expect(text).toMatch(/^  items: /m);
  });

  test('отсутствующая обязательная секция yaml → loud-ошибка, пустой модуль не создаётся', () => {
    for (const section of ['constants', 'entities', 'tables']) {
      const dir = caseDir();
      const { out, status, stderr } = runOnYamlCopy(dir, (doc) => {
        delete doc[section];
      });
      expect(status, `секция ${section}: генератор должен упасть`).not.toBe(0);
      expect(stderr).toContain(section);
      expect(existsSync(out), `секция ${section}: файл не должен быть создан`).toBe(false);
    }
  });
});

describe('AC-2: детерминированный вывод (побайтово идентичный, сортировка, без timestamp)', () => {
  test('два последовательных запуска → побайтово идентичны друг другу и закоммиченному артефакту', () => {
    const dir = caseDir();
    const outA = join(dir, 'a.ts');
    const outB = join(dir, 'b.ts');
    const first = runGenerator(['--out', outA]);
    const second = runGenerator(['--out', outB]);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    const a = readFileSync(outA);
    const b = readFileSync(outB);
    const committed = readFileSync(artifactPath);
    expect(a.equals(b), 'два запуска побайтово идентичны').toBe(true);
    expect(a.equals(committed), 'вывод совпадает с закоммиченным артефактом').toBe(true);
  });

  test('ключи объектов отсортированы на всех уровнях; числовые ключи tables стабильны', () => {
    const text = readFileSync(artifactPath, 'utf8');
    expectObjectKeysSorted(text);
    expect(Object.keys(registry.constants)).toEqual([
      'base_lock_limit', 'dice_count', 'max_character_hp', 'obsidian_split_multiplier', 'party_max',
    ]);
    expect(Object.keys(registry.tables.single_face_scores)).toEqual(['1', '5']);
    expect(Object.keys(registry.tables.upgrade_multipliers)).toEqual(['1', '2', '3', '4', '5']);
    expect(Object.keys(registry.tables.enemy_slots)).toEqual(['1', '2', '3', '4', '5']);
  });

  test('в артефакте нет timestamp/дат/случайности; скан изоляции engine чист', () => {
    const text = readFileSync(artifactPath, 'utf8');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    // Значений времени/случайности нет (слово в заголовке-документации не значение).
    expect(text).not.toMatch(/\bDate\b|Math\s*\.\s*random|performance\s*\.\s*now/);
    // Артефакт — продуктовый файл engine: запрещённые паттерны ADR-0001/0002 ловит сканер.
    expect(scanSource(text, 'data/registry.ts')).toEqual([]);
  });

  test('перестановка ключей/записей во входном yaml не влияет на вывод', () => {
    const dir = caseDir();
    // Рекурсивно переворачиваем ключи объектов и порядок записей секций;
    // порядок элементов массивов (типы урона, referenced_by) — данные, не трогаем.
    const reorder = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reorder);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).reverse().map(([k, v]) => [k, reorder(v)]),
        );
      }
      return value;
    };
    const reordered = Object.fromEntries(
      Object.entries(yamlDoc).reverse().map(([k, v]) => [
        k,
        Array.isArray(v) ? [...v].reverse().map(reorder) : reorder(v),
      ]),
    );
    const copyPath = join(dir, 'reordered.yaml');
    writeFileSync(copyPath, stringify(reordered), 'utf8');
    const out = join(dir, 'registry.ts');
    const result = runGenerator(['--yaml', copyPath, '--out', out]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(out).equals(readFileSync(artifactPath))).toBe(true);
  });

  test('CRLF во входном yaml → тот же LF-вывод (переносы не плавают)', () => {
    const dir = caseDir();
    const copyPath = join(dir, 'crlf.yaml');
    writeFileSync(copyPath, yamlText.replace(/\n/g, '\r\n'), 'utf8');
    const out = join(dir, 'registry.ts');
    const result = runGenerator(['--yaml', copyPath, '--out', out]);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toContain('\r');
    expect(readFileSync(out).equals(readFileSync(artifactPath))).toBe(true);
  });
});

describe('AC-3: нет typescript API, нет парсинга канона, formulas — только метаданные', () => {
  test('генератор: импорты только node/yaml, канон не читается, eval/Function отсутствуют', () => {
    const code = stripGeneratorComments(readFileSync(generatorPath, 'utf8'));
    const specs = [...code.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specs.sort()).toEqual(['node:fs', 'node:path', 'node:url', 'yaml']);
    expect(specs.some((s) => s === 'typescript' || s.startsWith('typescript/'))).toBe(false);
    expect(code).not.toMatch(/\brequire\s*\(/);
    // Обращений к канону в коде нет (единственный вход — entities.yaml);
    // упоминания в строковых литералах — текст заголовка/сообщений, не доступ к файлу.
    const codeNoStrings = code.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
    expect(codeNoStrings).not.toContain('RULES.md');
    expect(code).not.toMatch(/\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/);
  });

  test('formulas: только метаданные; expression — строковый литерал, не исполняемый код', () => {
    const allowed: Record<string, true> = { name: true, source: true, referenced_by: true, variables: true, output_range: true, notes: true, expression: true };
    for (const [name, ref] of Object.entries(registry.formulas)) {
      expect(Object.keys(ref).filter((k) => !Object.hasOwn(allowed, k)), name).toEqual([]);
      expect(typeof ref.name).toBe('string');
      expect(typeof ref.source).toBe('string');
      expect(typeof ref.notes).toBe('string');
      expect(Array.isArray(ref.variables)).toBe(true);
      expect(Array.isArray(ref.referenced_by)).toBe(true);
      expect(Array.isArray(ref.output_range)).toBe(true);
      if (ref.expression !== undefined) expect(typeof ref.expression, name).toBe('string');
      for (const value of Object.values(ref)) expect(typeof value).not.toBe('function');
    }
    // QA: expression ghost_threshold/calculated_character_hp — строки-метаданные.
    expect(registry.formulas.ghost_threshold.expression).toBe('50 * floor');
    expect(registry.formulas.calculated_character_hp.expression).toBe('100 + armor_bonus');

    const text = readFileSync(artifactPath, 'utf8');
    const expressionLines = text.match(/^\s*expression: .*$/gm) ?? [];
    expect(expressionLines.length).toBe(2);
    for (const line of expressionLines) {
      expect(line).toMatch(/^\s*expression: "(?:[^"\\]|\\.)*",?$/);
    }
    // Исполняемого кода в артефакте нет вовсе: только типы и литералы данных.
    expect(text).not.toMatch(/\bfunction\b|=>|\beval\s*\(|\bnew\s+Function\b/);
  });
});

describe('AC-4: upgrades/damageTypes выводятся из tables/entities yaml', () => {
  test('damageTypes — закрытый перечень в порядке yaml (не алфавитном)', () => {
    const entities = yamlDoc.entities as Array<{ name: string; attributes: { types?: string[] } }>;
    const fromYaml = entities.find((e) => e.name === 'damage_types')!.attributes.types!;
    expect([...registry.damageTypes]).toEqual(fromYaml);
    expect([...registry.damageTypes]).toEqual(['physical', 'fire', 'cold', 'holy']);
    // Запись damage_types промотирована в top-level и не дублируется в entities.
    expect(Object.keys(registry.entities)).not.toContain('damage_types');
  });

  test('upgrades — ровно 7 шкал §7; уровень 0 = ×1 из notes, уровни 1–5 из tables', () => {
    const comboKeys = Object.keys(yamlTable('combo_scores').values).sort();
    const faceKeys = Object.keys(yamlTable('single_face_scores').values).sort();
    // 5 шкал комбинаций + шкалы одиночных зачётных граней (Единицы/Пятёрки).
    expect(comboKeys).toEqual(['big_straight', 'quad', 'royal', 'set', 'small_straight']);
    expect(faceKeys).toEqual(['1', '5']);
    expect(Object.keys(registry.upgrades).sort()).toEqual([
      'big_straight', 'fives', 'ones', 'quad', 'royal', 'set', 'small_straight',
    ]);
    expect(Object.keys(registry.upgrades)).toHaveLength(7);

    // Базовый уровень 0 берётся из notes записи tables (TR-combo-005), не выдумывается.
    const mult = yamlTable('upgrade_multipliers');
    const baseMatch = /уровень\s*0\s*=\s*базовое состояние\s*\(×(\d+)/.exec(String(mult.notes));
    expect(baseMatch, 'notes содержит базовый множитель уровня 0').not.toBeNull();
    const base = Number(baseMatch![1]);
    const levels = Object.keys(mult.values).sort((a, b) => Number(a) - Number(b));
    const expectedScale = [base, ...levels.map((k) => mult.values[k] as number)];
    expect(expectedScale).toEqual([1, 2, 3, 4, 5, 10]);
    for (const scale of Object.values(registry.upgrades)) {
      expect([...scale]).toEqual(expectedScale);
    }
  });
});

describe('типизированный доступ к Registry (тип Registry экспортирован)', () => {
  test('constants/damageTypes/upgrades/tables типизированы; union закрытые', () => {
    const diceCount: number = registry.constants.dice_count;
    const lockLimit: number = registry.constants.base_lock_limit;
    const physical: DamageType = registry.damageTypes[0];
    const setScale: readonly number[] = registry.upgrades.set;
    const faceScore: number = registry.tables.single_face_scores[1];
    const armor: ItemDef = registry.items.armor;
    const ghost: EntityRef = registry.entities.ghost_variant;
    const threshold: FormulaRef = registry.formulas.ghost_threshold;

    expect(diceCount).toBe(5);
    expect(lockLimit).toBe(1);
    expect(physical).toBe('physical');
    expect(setScale[0]).toBe(1);
    expect(faceScore).toBe(10);
    expect(armor.category).toBe('artifact');
    expect(armor.unique_per_run).toBe(true);
    expect(ghost.damage_filter).toBe('ghost_threshold');
    expect(threshold.variables).toContain('floor');

    // Закрытые union: несуществующие идентификаторы — ошибка типизации.
    // @ts-expect-error ItemId не содержит произвольных строк
    registry.items.nonexistent_item;
    // @ts-expect-error ComboType не содержит произвольных строк
    registry.upgrades.nonexistent_scale;
  });
});
