import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import vitestConfig from '../../../vitest.config.mts';
import {
  checkPackageJson,
  scanDirectory,
  scanEngineIsolation,
  scanSource,
} from './support/engine-isolation-scanner';

// В node-окружении DOM-глобалы не объявлены (lib es2023, types:['node']).
// Объявляем их как возможно отсутствующие, чтобы проверить typeof-отсутствие.
declare const window: unknown;
declare const document: unknown;

// Story-001 (foundation-engine-core): статическая проверка изоляции @gm/engine.
// ADR-0001: чистый TypeScript без runtime-зависимостей и платформенных обращений;
// ADR-0002/TR-ux-019: нет Math.random/Date.now/performance.now/new Date — RNG
// только принятыми действиями. Канон design/RULES.md не редактируется.
// Сканер — переиспользуемый модуль support/engine-isolation-scanner.ts: тест и
// мутационная проверка чувствительности используют один код сканирования.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const enginePackageJson = join(repoRoot, 'src', 'engine', 'package.json');

/** Эталонный чистый продуктовый файл-фикстура (чистый TS, без запрещённого). */
const CLEAN_FIXTURE = [
  '// Эталонный чистый модуль engine (фикстура story-001).',
  'export interface Face {',
  '  readonly value: number;',
  '}',
  '',
  'export function faceTotal(faces: readonly Face[]): number {',
  '  let total = 0;',
  '  for (const face of faces) total += face.value;',
  '  return total;',
  '}',
  '',
].join('\n');

/**
 * Мутационные паттерны story-001 (QA AC-2): каждый внедряется во временную
 * продуктовую фикстуру; сканер обязан вернуть ≥1 нарушение на каждом.
 */
const MUTATIONS: ReadonlyArray<{ name: string; code: string; messagePart: string }> = [
  {
    name: 'Math.random()',
    code: 'export const roll = (): number => Math.random();\n',
    messagePart: 'Math.random',
  },
  {
    name: 'Date.now()',
    code: 'export const stamp = (): number => Date.now();\n',
    messagePart: 'Date.now',
  },
  {
    name: 'performance.now()',
    code: 'export const tick = (): number => performance.now();\n',
    messagePart: 'performance.now',
  },
  {
    name: 'new Date()',
    code: 'export const created = (): Date => new Date();\n',
    messagePart: 'new Date',
  },
  {
    name: "запрещённый импорт 'react'",
    code: "import { useState } from 'react';\nexport const useX = useState;\n",
    messagePart: "'react'",
  },
  {
    name: 'performance.timeOrigin',
    code: 'export const origin = (): number => performance.timeOrigin;\n',
    messagePart: 'performance.timeOrigin',
  },
  {
    name: 'динамический import(`react`) с template-спецификатором',
    code: 'export const load = () => import(`react`);\n',
    messagePart: "'react'",
  },
  {
    name: "import {} from 'react' (пустой список оригинала — runtime side-effect)",
    code: "import {} from 'react';\n",
    messagePart: "'react'",
  },
];

describe('engine isolation (story-001, ADR-0001)', () => {
  describe('AC-1: нет runtime-зависимостей и запрещённых импортов', () => {
    test('package.json @gm/engine без dependencies и peerDependencies → 0 нарушений', () => {
      expect(checkPackageJson(enginePackageJson)).toEqual([]);
    });

    test('скан импортов продуктовых исходников engine → 0 нарушений', () => {
      const violations = scanDirectory(engineSrc).filter((v) => v.kind === 'forbidden-import');
      expect(violations).toEqual([]);
    });

    test('полный скан изоляции (package.json + продуктовые исходники) → 0 нарушений', () => {
      expect(scanEngineIsolation(repoRoot)).toEqual([]);
    });

    test('edge cases package.json: dependencies={} допустим, peerDependencies запрещены', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gm-isolation-pkg-'));
      try {
        const emptyDeps = join(dir, 'package.json');
        writeFileSync(emptyDeps, JSON.stringify({ name: '@gm/engine', dependencies: {} }));
        expect(checkPackageJson(emptyDeps)).toEqual([]);

        const withPeer = join(dir, 'package.json');
        writeFileSync(withPeer, JSON.stringify({ name: '@gm/engine', peerDependencies: { react: '*' } }));
        const peerViolations = checkPackageJson(withPeer);
        expect(peerViolations.length).toBeGreaterThanOrEqual(1);
        expect(peerViolations.some((v) => v.kind === 'peer-dependency')).toBe(true);

        const withDeps = join(dir, 'package.json');
        writeFileSync(withDeps, JSON.stringify({ name: '@gm/engine', dependencies: { zustand: '^5.0.0' } }));
        const depViolations = checkPackageJson(withDeps);
        expect(depViolations.length).toBeGreaterThanOrEqual(1);
        expect(depViolations.some((v) => v.kind === 'runtime-dependency')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('edge cases импортов: import type допустим; динамический import(), re-export из app, node: ловятся', () => {
      // import type стирается и не считается запрещённым импортом.
      expect(scanSource("import type { FC } from 'react';\nexport const x = 1;\n", 'type-only.ts')).toEqual([]);
      // Смешанный импорт: type-спецификатор стирается, но runtime-биндинг остаётся —
      // модуль по-прежнему импортируется и запрещён.
      const mixed = scanSource("import { type FC, useState } from 'react';\n", 'mixed.ts');
      expect(mixed.length).toBeGreaterThanOrEqual(1);
      expect(mixed.some((v) => v.kind === 'forbidden-import' && v.message.includes('react'))).toBe(true);
      // Чисто type-спецификаторы внутри import — импорт стирается полностью.
      expect(scanSource("import { type FC } from 'react';\n", 'type-specifier.ts')).toEqual([]);

      // Динамический import() запрещённого модуля ловится.
      const dynamic = scanSource("export const load = () => import('react-dom');\n", 'dynamic.ts');
      expect(dynamic.length).toBeGreaterThanOrEqual(1);
      expect(dynamic.some((v) => v.kind === 'forbidden-import' && v.message.includes('react-dom'))).toBe(true);

      // Re-export из app запрещён.
      const reexport = scanSource("export { dispatch } from '@gm/app';\n", 'reexport.ts');
      expect(reexport.length).toBeGreaterThanOrEqual(1);
      expect(reexport.some((v) => v.kind === 'forbidden-import' && v.message.includes('@gm/app'))).toBe(true);

      // Node built-in — платформенная зависимость, запрещена.
      const nodeImport = scanSource("import { readFileSync } from 'node:fs';\n", 'node.ts');
      expect(nodeImport.length).toBeGreaterThanOrEqual(1);
      expect(nodeImport.some((v) => v.kind === 'forbidden-import')).toBe(true);

      // Относительные импорты engine допустимы.
      expect(scanSource("import { x } from './core/rng';\nexport { x };\n", 'relative.ts')).toEqual([]);
    });
  });

  describe('AC-2: сканер ловит запрещённые код-обращения; мутационная чувствительность', () => {
    test('чистый engine и эталонная фикстура → 0 нарушений', () => {
      expect(scanEngineIsolation(repoRoot)).toEqual([]);
      expect(scanSource(CLEAN_FIXTURE, 'clean-fixture.ts')).toEqual([]);
    });

    test('мутация каждого из 8 паттернов во временную фикстуру → ≥1 нарушение; после отката скан чист', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gm-isolation-mutation-'));
      const fixture = join(dir, 'mutation-fixture.ts');
      try {
        // Базовая чистая фикстура — скан чист.
        writeFileSync(fixture, CLEAN_FIXTURE);
        expect(scanDirectory(dir)).toEqual([]);

        for (const mutation of MUTATIONS) {
          // Внедрение паттерна во временный продуктовый файл-фикстуру.
          writeFileSync(fixture, CLEAN_FIXTURE + mutation.code);
          const violations = scanDirectory(dir);
          expect(
            violations.length,
            `сканер обязан упасть на паттерне: ${mutation.name}`,
          ).toBeGreaterThanOrEqual(1);
          expect(
            violations.some((v) => v.message.includes(mutation.messagePart)),
            `нарушение должно указывать на паттерн: ${mutation.name}`,
          ).toBe(true);

          // Откат мутации — скан снова чист.
          writeFileSync(fixture, CLEAN_FIXTURE);
          expect(scanDirectory(dir), `после отката ${mutation.name}`).toEqual([]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Остаточных изменений нет: фикстура удалена, реальные исходники не тронуты.
      expect(existsSync(dir)).toBe(false);
      expect(scanEngineIsolation(repoRoot)).toEqual([]);
    });

    test('edge cases: ссылка без скобок и globalThis ловятся; Date() ловится; комментарии/строки не считаются', () => {
      // Math.random без скобок (ссылка) и globalThis.Math.random.
      const ref = scanSource('export const r = Math.random;\n', 'ref.ts');
      expect(ref.length).toBeGreaterThanOrEqual(1);
      const global = scanSource('export const r = globalThis.Math.random();\n', 'global.ts');
      expect(global.length).toBeGreaterThanOrEqual(1);

      // Date() без new запрещён так же, как new Date().
      const dateCall = scanSource('export const s = Date();\n', 'date-call.ts');
      expect(dateCall.length).toBeGreaterThanOrEqual(1);

      // Упоминания в комментариях и строках НЕ считаются.
      const commentsAndStrings = [
        '// Math.random() Date.now() performance.now() new Date()',
        '/* Math.random(); import { x } from "react"; */',
        "export const hint = 'Math.random() Date.now() new Date()';",
        'export const tpl = `Date.now() ${1 + 1} performance.now()`;',
        'export const re = /Math\\.random\\(\\)/;',
      ].join('\n');
      expect(scanSource(commentsAndStrings, 'comments.ts')).toEqual([]);

      // Код внутри ${}-интерполяции шаблона остаётся кодом и ловится.
      const interpolation = scanSource('export const t = `x${Math.random()}y`;\n', 'interp.ts');
      expect(interpolation.length).toBeGreaterThanOrEqual(1);

      // Вычисляемое обращение Math['random'] ловится.
      const computed = scanSource("export const r = Math['random']();\n", 'computed.ts');
      expect(computed.length).toBeGreaterThanOrEqual(1);
    });

    test('регрессии ревью story-001: import {} запрещён; type-only чист; performance.timeOrigin и template-import ловятся', () => {
      // Литерально пустой именованный список ОРИГИНАЛА — runtime side-effect
      // импорт (после strip он тоже пуст, но стирания типов не было).
      const emptyList = scanSource("import {} from 'react';\n", 'empty-list.ts');
      expect(emptyList.length).toBeGreaterThanOrEqual(1);
      expect(emptyList.some((v) => v.kind === 'forbidden-import' && v.message.includes('react'))).toBe(true);

      // Пустой список после стирания type-спецификаторов остаётся допустимым.
      expect(scanSource("import { type FC } from 'react';\n", 'type-specifier.ts')).toEqual([]);
      expect(scanSource("import { type FC as F, type ReactNode } from 'react';\n", 'type-aliases.ts')).toEqual([]);

      // performance.timeOrigin — недетерминированный источник (ADR-0001/0002).
      const timeOrigin = scanSource('export const origin = performance.timeOrigin;\n', 'time-origin.ts');
      expect(timeOrigin.length).toBeGreaterThanOrEqual(1);
      expect(timeOrigin.some((v) => v.kind === 'nondeterministic' && v.message.includes('performance.timeOrigin'))).toBe(true);
      const computedOrigin = scanSource("export const origin = performance['timeOrigin'];\n", 'computed-origin.ts');
      expect(computedOrigin.length).toBeGreaterThanOrEqual(1);

      // Динамический import() с template-спецификатором запрещённого модуля.
      const templateImport = scanSource('export const load = () => import(`react`);\n', 'template-import.ts');
      expect(templateImport.length).toBeGreaterThanOrEqual(1);
      expect(templateImport.some((v) => v.kind === 'forbidden-import' && v.message.includes('react'))).toBe(true);

      // Относительный template-import допустим; вычисляемый (${...}) — fail-closed.
      expect(scanSource('export const load = () => import(`./core/rng`);\n', 'relative-template.ts')).toEqual([]);
      const interpolated = scanSource('export const load = (m: string) => import(`react/${m}`);\n', 'interpolated.ts');
      expect(interpolated.length).toBeGreaterThanOrEqual(1);
      expect(interpolated.some((v) => v.kind === 'forbidden-import')).toBe(true);
    });

    test('colocated-тесты (*.test.ts/*.spec.ts) исключаются из скана продуктовых исходников', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gm-isolation-colocated-'));
      try {
        writeFileSync(join(dir, 'clean.ts'), CLEAN_FIXTURE);
        // Colocated-тест с таймером/Math.random не попадает в продуктовый скан.
        writeFileSync(
          join(dir, 'clean.test.ts'),
          "import { test } from 'vitest';\ntest('t', () => { setTimeout(() => Math.random(), 10); });\n",
        );
        writeFileSync(join(dir, 'clean.spec.ts'), 'export const d = new Date();\n');
        expect(scanDirectory(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('AC-3: engine-тесты исполняются в Node без браузера/DOM', () => {
    test("vitest project engine: environment='node', include покрывает tests/unit/engine/** и src/engine/**", () => {
      const projects = vitestConfig.test?.projects;
      expect(projects, 'vitest.config.mts должен определять projects').toBeDefined();
      const engine = (projects ?? []).find(
        (p) => typeof p === 'object' && p !== null && 'test' in p && p.test?.name === 'engine',
      );
      expect(engine, 'project engine должен существовать').toBeDefined();
      const engineTest = typeof engine === 'object' && engine !== null && 'test' in engine ? engine.test : undefined;
      expect(engineTest?.environment).toBe('node');
      const include = engineTest?.include ?? [];
      expect(include.some((pattern) => pattern.startsWith('tests/unit/engine/'))).toBe(true);
      expect(include.some((pattern) => pattern.startsWith('src/engine/'))).toBe(true);
    });

    test('окружение engine-теста: window и document отсутствуют (node, без jsdom/browser)', () => {
      expect(typeof window).toBe('undefined');
      expect(typeof document).toBe('undefined');
    });
  });
});
