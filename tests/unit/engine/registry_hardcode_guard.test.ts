import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import {
  collectGameValues,
  HARDCODE_ALLOWLIST,
  scanDirectory,
  scanProductSources,
  scanSource,
} from './support/registry-hardcode-guard';

// Story-004 (foundation-registry): запрет хардкода игровых значений вне
// Registry (ADR-0008, ревизия 2026-11-20). Единственный источник игровых
// чисел — design/registry/entities.yaml → типизированный Registry.
// Сканер — переиспользуемый модуль support/registry-hardcode-guard.ts: тест и
// мутационная проверка чувствительности используют один код сканирования.
// Мутации — только во временных фикстурах (os.tmpdir) с полным откатом.

const repoRoot = resolve(import.meta.dirname, '../../..');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

/** Эталонный чистый продуктовый файл-фикстура (без игровых литералов). */
const CLEAN_FIXTURE = [
  '// Эталонный чистый модуль (фикстура story-004).',
  'export interface Face {',
  '  readonly value: number;',
  '}',
  '',
  'export function faceTotal(faces: readonly Face[]): number {',
  '  return faces.reduce((total, face) => total + face.value, faces.length - faces.length);',
  '}',
  '',
].join('\n');

/**
 * Независимый обход yaml (не код сканера): все числа constants.value (active)
 * и tables.values (active) рекурсивно, включая числовые ключи. Эталон для
 * сверки множества сканера — вторая реализация, не копия первой.
 */
function independentGameValues(): Set<number> {
  const doc = parse(readFileSync(yamlPath, 'utf8')) as {
    constants: Array<{ status: string; value: number }>;
    tables: Array<{ status: string; values: unknown }>;
  };
  const out = new Set<number>();
  const walk = (node: unknown): void => {
    if (typeof node === 'number') {
      out.add(node);
    } else if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (/^(0|[1-9][0-9]*)$/.test(key)) out.add(Number(key));
        walk(value);
      }
    }
  };
  for (const c of doc.constants) if (c.status === 'active') out.add(c.value);
  for (const t of doc.tables) if (t.status === 'active') walk(t.values);
  return out;
}

describe('registry hardcode guard (story-004, ADR-0008)', () => {
  describe('AC-1: множество игровых значений из yaml; скан продуктовых исходников', () => {
    test('множество содержит все числа constants/tables рекурсивно (включая вложенные hp/dice и числовые ключи)', () => {
      const gameValues = collectGameValues(yamlPath);
      const expected = independentGameValues();
      expect(new Set(gameValues.keys())).toEqual(expected);
      // constants: dice_count=5, party_max=4, max_character_hp=100,
      // base_lock_limit=1, obsidian_split_multiplier=6.
      for (const value of [5, 4, 100, 1, 6]) {
        expect(gameValues.has(value), `constants-значение ${value}`).toBe(true);
      }
      // Очки комбинаций §1, множители §7, hp/dice врагов §8.2.
      for (const value of [10, 20, 30, 40, 50, 60, 100, 120, 200, 300, 400, 500, 600, 1000, 125, 250, 2, 3, 150, 450, 750, 800]) {
        expect(gameValues.has(value), `табличное значение ${value}`).toBe(true);
      }
      // Вложенные enemy_slots (hp/dice) попадают в множество с путями-источниками.
      const hp450 = gameValues.get(450) ?? [];
      expect(hp450.some((s) => s.startsWith('tables.enemy_slots'))).toBe(true);
      const dice6 = gameValues.get(6) ?? [];
      expect(dice6.some((s) => s.startsWith('tables.enemy_slots'))).toBe(true);
      expect(dice6.some((s) => s.startsWith('constants.obsidian_split_multiplier'))).toBe(true);
    });

    test('числа в комментарии/строке/regex не считаются нарушением', () => {
      const gameValues = collectGameValues(yamlPath);
      const source = [
        '// dice_count = 5, base_lock_limit = 1, множитель 6',
        '/* max_character_hp: 100; очки 1000 */',
        "export const hint = 'урон 100, раскол ×6';",
        'export const tpl = `банк 1000 очков ${faces.length - faces.length} записей`;',
        'export const re = /100|5|6/;',
      ].join('\n');
      expect(scanSource(source, 'comments.ts', gameValues)).toEqual([]);
    });

    test('deprecated-записи и числа из notes/formulas не добавляют значений; отсутствующий yaml → loud-ошибка', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gm-hardcode-yaml-'));
      try {
        const fixtureYaml = join(dir, 'entities.yaml');
        writeFileSync(fixtureYaml, [
          'constants:',
          '  - name: live_const',
          '    status: active',
          '    value: 777',
          '    notes: "старое значение 888 не извлекается"',
          '  - name: dead_const',
          '    status: deprecated',
          '    value: 9999',
          'tables:',
          '  - name: live_table',
          '    status: active',
          '    values: { 2: 42 }',
          '  - name: dead_table',
          '    status: deprecated',
          '    values: { 3: 55555 }',
          'formulas:',
          '  - name: some_formula',
          '    status: active',
          '    output_range: [0, 424242]',
          '    expression: "424242 + x"',
        ].join('\n'));
        const values = collectGameValues(fixtureYaml);
        expect([...values.keys()].sort((a, b) => a - b)).toEqual([2, 42, 777]);
        expect(values.has(9999)).toBe(false);
        expect(values.has(55555)).toBe(false);
        expect(values.has(424242)).toBe(false);
        expect(values.has(888)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      expect(() => collectGameValues(join(dir, 'missing.yaml'))).toThrow(/не найден/);
    });

    test('сгенерированный registry.ts и тестовые файлы не сканируются (временный репозиторий-фикстура)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gm-hardcode-repo-'));
      try {
        // Мини-репозиторий: registry.ts — легитимный носитель игровых чисел;
        // colocated-тесты/фикстуры с игровыми числами вне скана.
        const engineSrc = join(dir, 'src', 'engine', 'src');
        const appSrc = join(dir, 'src', 'app', 'src');
        mkdirSync(join(engineSrc, 'data'), { recursive: true });
        mkdirSync(join(engineSrc, '__tests__'), { recursive: true });
        mkdirSync(appSrc, { recursive: true });
        writeFileSync(join(engineSrc, 'data', 'registry.ts'), 'export const registry = { dice_count: 5, hp: 100, mult: 6 };\n');
        writeFileSync(join(engineSrc, 'clean.ts'), CLEAN_FIXTURE);
        writeFileSync(join(engineSrc, 'clean.test.ts'), 'export const diceCount = 5;\n');
        writeFileSync(join(engineSrc, 'clean.spec.ts'), 'export const hp = 100;\n');
        writeFileSync(join(engineSrc, '__tests__', 'fixture.ts'), 'export const mult = 6;\n');
        writeFileSync(join(appSrc, 'index.ts'), 'export {};\n');
        writeFileSync(join(appSrc, 'view.test.ts'), 'export const limit = 1;\n');
        expect(scanProductSources(dir, yamlPath)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      expect(existsSync(dir)).toBe(false);
    });
  });

  describe('AC-2: текущие продукты чисты; allowlist явный и обоснованный', () => {
    test('скан продуктовых исходников engine (RNG/journal/state) и app → 0 нарушений', () => {
      expect(scanProductSources(repoRoot)).toEqual([]);
    });

    test('allowlist: каждая запись обоснована; игровые значения освобождаются только file+pattern; PRNG-константы не игровые', () => {
      const gameValues = collectGameValues(yamlPath);
      for (const entry of HARDCODE_ALLOWLIST) {
        expect(entry.justification.trim().length, `обоснование ${entry.file}`).toBeGreaterThan(0);
        expect(entry.values.length, `значения ${entry.file}`).toBeGreaterThan(0);
        expect(existsSync(join(repoRoot, entry.file)), `файл allowlist ${entry.file}`).toBe(true);
        for (const value of entry.values) {
          if (gameValues.has(value)) {
            // Игровое значение (напр. структурный 1 vs base_lock_limit=1)
            // освобождается ТОЛЬКО паттерном конкретной строки, не глобально.
            expect(entry.pattern, `игровое значение ${value} в ${entry.file} требует паттерн строки`).not.toBeNull();
          }
        }
      }
      // Алгоритмические константы PRNG/FNV не являются игровыми значениями yaml.
      for (const value of [0x6d2b79f5, 0x9e3779b9, 0x85ebca6b, 0x21f0aaad, 0x735a2d97, 4294967296, 256, 0x811c9dc5, 0x01000193]) {
        expect(gameValues.has(value), `константа ${value} не игровая`).toBe(false);
      }
    });

    test('структурный 1 в rng.ts allowlisted, но игровая роль `lockLimit = 1` в том же файле — нарушение', () => {
      const gameValues = collectGameValues(yamlPath);
      const rngFile = 'src/engine/src/core/rng.ts';
      // Код ADR-0006 дословно — структурный 1 освобождён паттерном строки.
      expect(scanSource('const t = Math.imul(a ^ (a >>> 15), 1 | a);\n', rngFile, gameValues)).toEqual([]);
      // Игровая роль того же числа в том же файле паттерном не покрыта.
      const mutated = scanSource('export const lockLimit = 1;\n', rngFile, gameValues);
      expect(mutated.length).toBeGreaterThanOrEqual(1);
      expect(mutated[0].value).toBe(1);
    });

    test('новое игровое число в yaml автоматически расширяет множество (скан перечитывает yaml)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gm-hardcode-extend-'));
      try {
        const fixtureYaml = join(dir, 'entities.yaml');
        const base = readFileSync(yamlPath, 'utf8');
        // Новая active-константа 777 вне текущего канона — вставляется в секцию
        // constants (до её Example-комментария), а не в конец файла (tables).
        const marker = '\n# Example:\n#\n# constants:';
        const at = base.indexOf(marker);
        expect(at, 'маркер секции constants в entities.yaml').toBeGreaterThan(0);
        const extended = base.slice(0, at)
          + '\n  - name: future_const\n    status: active\n    value: 777\n    unit: test\n'
          + base.slice(at);
        writeFileSync(fixtureYaml, extended);
        const values = collectGameValues(fixtureYaml);
        expect(values.has(777)).toBe(true);
        const violations = scanSource('export const future = 777;\n', 'future.ts', values);
        expect(violations.length).toBeGreaterThanOrEqual(1);
        expect(violations[0].value).toBe(777);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('AC-3: мутационная чувствительность в engine/app; тестовые фикстуры вне скана', () => {
    test('мутация игрового числа в продуктовую фикстуру engine и app → ≥1 нарушение; после отката скан чист', () => {
      const gameValues = collectGameValues(yamlPath);
      const mutations = [
        { name: 'engine: dice_count = 5', code: 'export const diceCount = 5;\n', value: 5 },
        { name: 'engine: base_lock_limit = 1', code: 'export const lockLimit = 1;\n', value: 1 },
        { name: 'app: множитель ×6', code: 'export const splitMultiplier = 6;\n', value: 6 },
        { name: 'app: max_character_hp = 100', code: 'export const startHp = 100;\n', value: 100 },
      ];
      for (const layer of ['engine', 'app']) {
        const dir = mkdtempSync(join(tmpdir(), `gm-hardcode-mutation-${layer}-`));
        const fixture = join(dir, 'mutation-fixture.ts');
        try {
          writeFileSync(fixture, CLEAN_FIXTURE);
          expect(scanDirectory(dir, gameValues)).toEqual([]);
          for (const mutation of mutations) {
            writeFileSync(fixture, CLEAN_FIXTURE + mutation.code);
            const violations = scanDirectory(dir, gameValues);
            expect(violations.length, `сканер обязан упасть: ${layer} ${mutation.name}`).toBeGreaterThanOrEqual(1);
            const hit = violations.find((v) => v.value === mutation.value && v.kind === 'hardcoded-game-value');
            expect(hit, `нарушение должно указывать на значение: ${mutation.name}`).toBeDefined();
            expect(hit?.file).toBe('mutation-fixture.ts');
            expect(hit?.line).toBeGreaterThan(0);
            expect(hit?.literal.length).toBeGreaterThan(0);
            expect(hit?.message).toContain('Registry');
            // Откат мутации — скан снова чист.
            writeFileSync(fixture, CLEAN_FIXTURE);
            expect(scanDirectory(dir, gameValues), `после отката ${mutation.name}`).toEqual([]);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        expect(existsSync(dir)).toBe(false);
      }
      // Остаточных изменений нет: реальные исходники не тронуты.
      expect(scanProductSources(repoRoot)).toEqual([]);
    });

    test('формы литерала 5.0/0x5/5e0/1_000 ловятся числовым равенством', () => {
      const gameValues = collectGameValues(yamlPath);
      for (const [literal, value] of [['5.0', 5], ['0x5', 5], ['5e0', 5], ['1_000', 1000], ['0b101', 5]] as const) {
        const violations = scanSource(`export const x = ${literal};\n`, 'forms.ts', gameValues);
        expect(violations.length, `форма ${literal}`).toBeGreaterThanOrEqual(1);
        expect(violations[0].value).toBe(value);
        expect(violations[0].literal).toBe(literal);
      }
      // Часть идентификатора и BigInt-суффикс — не числовые литералы кода.
      // Значение 777 не игровое (нет в yaml) — проверяется именно идентификатор.
      expect(scanSource('export const a5 = 777; export const x_1 = 777;\n', 'idents.ts', gameValues)).toEqual([]);
    });

    test('число внутри строки журнала не ловится; код в ${}-интерполяции ловится', () => {
      const gameValues = collectGameValues(yamlPath);
      const journalText = [
        "export const text = 'Нанесено 100 урона, раскол ×6';",
        'export const tpl = `Банк: 1000 очков`;',
      ].join('\n');
      expect(scanSource(journalText, 'journal-text.ts', gameValues)).toEqual([]);
      const interpolated = scanSource('export const t = `урон ${5}`;\n', 'interp.ts', gameValues);
      expect(interpolated.length).toBeGreaterThanOrEqual(1);
      expect(interpolated[0].value).toBe(5);
    });

    test('тестовый файл/фикстура с игровым числом не попадает в скан (конвенция tests/README.md)', () => {
      const gameValues = collectGameValues(yamlPath);
      const dir = mkdtempSync(join(tmpdir(), 'gm-hardcode-tests-'));
      try {
        writeFileSync(join(dir, 'clean.ts'), CLEAN_FIXTURE);
        writeFileSync(join(dir, 'clean.test.ts'), 'export const diceCount = 5;\n');
        writeFileSync(join(dir, 'clean.spec.ts'), 'export const hp = 100;\n');
        mkdirSync(join(dir, '__tests__'));
        writeFileSync(join(dir, '__tests__', 'helper.ts'), 'export const mult = 6;\n');
        mkdirSync(join(dir, '__fixtures__'));
        writeFileSync(join(dir, '__fixtures__', 'data.ts'), 'export const limit = 1;\n');
        expect(scanDirectory(dir, gameValues)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      expect(existsSync(dir)).toBe(false);
    });

    test('нестираемый синтаксис → fail-closed нарушение (ложная чистота недопустима)', () => {
      const gameValues = collectGameValues(yamlPath);
      const violations = scanSource('export enum Face { Five = 5 }\n', 'enum.ts', gameValues);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations[0].kind).toBe('unsupported-syntax');
    });
  });
});
