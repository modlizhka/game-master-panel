/**
 * Статический сканер изоляции `@gm/engine` (ADR-0001, TR-ux-019, story-001).
 *
 * Проверяет границу движка: продуктовые исходники `src/engine/src` не содержат
 * недетерминированных код-обращений (`Math.random`, `Date.now`, `performance.now`,
 * `performance.timeOrigin`, `new Date()`/`Date()`) и запрещённых импортов (React,
 * DOM/Web Storage, сеть, сторонние библиотеки, re-export из `@gm/app`);
 * package.json без runtime- и peer-зависимостей.
 *
 * Реализация — текстовый скан код-обращений (допущен story-001): TypeScript 7 —
 * нативный порт без compiler API, поэтому типы стираются встроенным
 * `node:module.stripTypeScriptTypes` (Node ≥22.13, offset'ы сохраняются,
 * `import type`/`export type` гасятся полностью), затем лексер маскирует
 * комментарии, строки, regex-литералы и статические части шаблонов — упоминания
 * запрещённых паттернов в них НЕ считаются. Код внутри `${}`-интерполяций
 * остаётся кодом.
 *
 * Известные ограничения текстового лексера (граница НЕ абсолютна; перехват
 * произвольной обфускации вне scope story-001 — авторы engine обязаны соблюдать
 * ADR-0001/0002 сознательно, а не полагаться только на скан):
 * - деление-«сэндвич» после `}`: `x = {} / 2 / Math.random()` — деление после
 *   закрывающей скобки ошибочно читается как regex-литерал и маскирует код;
 * - computed-обращение через шаблон `Math[`random`]` не ловится (проверяются
 *   только строковые литералы 'random'/"random");
 * - алиас через деструктурирование `const { now } = Date` не отслеживается;
 * - цепочка `globalThis['Math']['random']` не ловится (computed-проверка
 *   привязана к прямым идентификаторам Math/Date/performance).
 *
 * Модуль переиспользуется тестом изоляции и мутационной проверкой чувствительности
 * (один код сканирования для обоих). Сам модуль — тестовая инфраструктура,
 * не часть engine-runtime.
 */
import { readFileSync, readdirSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { join, relative } from 'node:path';

// stripTypeScriptTypes доступен с Node 22.13; на более старых версиях скан
// fail-closed, а не молча пропускает типы (ложная чистота недопустима).
const stripTypes = nodeModule.stripTypeScriptTypes;

/** Категория нарушения границы engine. */
export type ViolationKind =
  | 'nondeterministic'
  | 'forbidden-import'
  | 'runtime-dependency'
  | 'peer-dependency'
  | 'unsupported-syntax';

/** Одно нарушение изоляции с позицией в файле. */
export interface IsolationViolation {
  /** Путь файла относительно корня сканирования. */
  file: string;
  line: number;
  column: number;
  kind: ViolationKind;
  message: string;
}

/**
 * Маскирует не-код символы исходника (комментарии, содержимое строк,
 * regex-литералы, статические части шаблонных строк). Разделители строк и
 * `${`/`}` интерполяций остаются кодом; код внутри интерполяций сканируется.
 * Возвращает маску той же длины, что и исходник (1 = код).
 */
function maskNonCode(src: string): Uint8Array {
  const n = src.length;
  const mask = new Uint8Array(n).fill(1);
  let i = 0;
  /** Последний значимый токен — для различения regex-литерала и деления. */
  let prev = '';

  const idChar = /[A-Za-z0-9_$]/;
  // Позиции, в которых '/' начинает regex-литерал, а не оператор деления.
  const regexAfterKeyword: Record<string, true> = {
    return: true, typeof: true, instanceof: true, in: true, of: true,
    new: true, delete: true, void: true, throw: true, case: true, do: true,
    else: true, yield: true, await: true, if: true, while: true, for: true,
    switch: true, catch: true,
  };
  const regexAfterPunct: Record<string, true> = {
    '(': true, ',': true, '=': true, ':': true, '[': true, '!': true,
    '&': true, '|': true, '?': true, '{': true, '}': true, ';': true,
    '=>': true, '~': true, '^': true, '%': true, '*': true, '+': true,
    '-': true, '<': true, '>': true,
  };

  /** Сканирует шаблонную строку от открывающей ` (интерполяции — рекурсивно). */
  function scanTemplate(): void {
    mask[i] = 1;
    i += 1;
    while (i < n) {
      if (src[i] === '\\') {
        mask[i] = 0;
        if (i + 1 < n) mask[i + 1] = 0;
        i += 2;
        continue;
      }
      if (src[i] === '`') {
        mask[i] = 1;
        i += 1;
        return;
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        mask[i] = 1;
        mask[i + 1] = 1;
        i += 2;
        scanCode(true);
        continue;
      }
      mask[i] = 0;
      i += 1;
    }
  }

  /**
   * Сканирует код до конца файла или до закрывающей `}` интерполяции
   * (`inInterpolation`), учитывая вложенность фигурных скобок.
   */
  function scanCode(inInterpolation: boolean): void {
    let braces = 0;
    while (i < n) {
      const c = src[i];
      const c2 = i + 1 < n ? src[i + 1] : '';
      if (c === '/' && c2 === '/') {
        while (i < n && src[i] !== '\n') {
          mask[i] = 0;
          i += 1;
        }
        continue;
      }
      if (c === '/' && c2 === '*') {
        mask[i] = 0;
        mask[i + 1] = 0;
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
          mask[i] = 0;
          i += 1;
        }
        if (i < n) {
          mask[i] = 0;
          mask[i + 1] = 0;
          i += 2;
        }
        continue;
      }
      if (c === '"' || c === "'") {
        mask[i] = 1;
        i += 1;
        while (i < n && src[i] !== c) {
          if (src[i] === '\\') {
            mask[i] = 0;
            i += 1;
            if (i < n) mask[i] = 0;
          } else {
            mask[i] = 0;
          }
          i += 1;
        }
        if (i < n) {
          mask[i] = 1;
          i += 1;
        }
        prev = 'string';
        continue;
      }
      if (c === '`') {
        scanTemplate();
        prev = 'string';
        continue;
      }
      if (c === '/' && (prev === '' || regexAfterKeyword[prev] === true || regexAfterPunct[prev] === true)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') {
            j += 2;
            continue;
          }
          if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          else if (src[j] === '/' && !inClass) {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          for (let k = i; k <= j; k += 1) mask[k] = 0;
          j += 1;
          while (j < n && /[a-z]/i.test(src[j])) {
            mask[j] = 0;
            j += 1;
          }
          i = j;
          prev = 'regex';
          continue;
        }
        // Не regex-литерал — обычный оператор деления.
      }
      if (idChar.test(c)) {
        let j = i;
        while (j < n && idChar.test(src[j])) j += 1;
        prev = src.slice(i, j);
        i = j;
        continue;
      }
      mask[i] = 1;
      if (c === '{') {
        braces += 1;
        prev = c;
        i += 1;
        continue;
      }
      if (c === '}') {
        if (inInterpolation && braces === 0) {
          i += 1;
          return;
        }
        braces -= 1;
        prev = c;
        i += 1;
        continue;
      }
      if (c === '=' && c2 === '>') {
        mask[i + 1] = 1;
        prev = '=>';
        i += 2;
        continue;
      }
      if ((c === '+' && c2 === '+') || (c === '-' && c2 === '-')) {
        mask[i + 1] = 1;
        prev = c + c2;
        i += 2;
        continue;
      }
      if (!/\s/.test(c)) prev = c;
      i += 1;
    }
  }

  scanCode(false);
  return mask;
}

/** Текст, где не-код символы заменены пробелами (переносы строк сохранены). */
function maskedText(src: string, mask: Uint8Array): string {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    out += mask[i] === 1 ? src[i] : src[i] === '\n' ? '\n' : ' ';
  }
  return out;
}

/** Читает строковый литерал из исходника, начиная с позиции открывающей кавычки. */
function readSpecifier(src: string, quotePos: number): string {
  const quote = src[quotePos];
  let out = '';
  let j = quotePos + 1;
  while (j < src.length && src[j] !== quote) {
    if (src[j] === '\\' && j + 1 < src.length) {
      out += src[j + 1];
      j += 2;
      continue;
    }
    out += src[j];
    j += 1;
  }
  return out;
}

/**
 * Именованный список import/export стал пуст ТОЛЬКО из-за стирания типов
 * (`import { type FC } from 'react'` → `import {         } from 'react'`).
 * Такой импорт — чисто type-only и допустим (story-001: import type стирается).
 * Литерально пустой список оригинала (`import {} from 'react'`) — runtime
 * side-effect импорт и остаётся запрещённым: после strip он тоже пуст, поэтому
 * решение принимается по ОРИГИНАЛЬНОМУ списку — он должен быть непустым и
 * содержать keyword `type`. Side-effect `import 'react'` (без списка) и любой
 * оставшийся runtime-биндинг этим НЕ покрываются и остаются запрещёнными.
 * `stripTypeScriptTypes` сохраняет offset'ы (длина js === длине source),
 * поэтому позиции совпадают в обоих текстах.
 */
function isErasedNamedImport(source: string, code: string, matchStart: number, quotePos: number): boolean {
  const head = code.slice(matchStart, quotePos);
  const open = head.indexOf('{');
  if (open === -1) return false;
  const close = head.indexOf('}', open);
  if (close === -1) return false;
  if (head.slice(open + 1, close).trim() !== '') return false;
  const original = source.slice(matchStart + open + 1, matchStart + close).trim();
  return original !== '' && /\btype\b/.test(original);
}

/** Причина запрета модуля (engine допускает только относительные импорты). */
function importReason(spec: string): string {
  if (spec === 'react' || spec === 'react-dom' || spec.startsWith('react/') || spec.startsWith('react-dom/')) {
    return 'React';
  }
  if (spec === '@gm/app' || spec.startsWith('@gm/app/')) return 'импорт/re-export из @gm/app';
  if (spec.startsWith('node:')) return 'Node built-in (платформенная зависимость)';
  return 'сторонний/запрещённый модуль';
}

/** Запрещённые недетерминированные код-обращения (ADR-0001/0002). */
const NONDETERMINISTIC_PATTERNS: ReadonlyArray<{ regex: RegExp; label: string }> = [
  { regex: /\bMath\s*\.\s*random\b/g, label: 'Math.random' },
  { regex: /\bDate\s*\.\s*now\b/g, label: 'Date.now' },
  { regex: /\bperformance\s*\.\s*now\b/g, label: 'performance.now' },
  { regex: /\bperformance\s*\.\s*timeOrigin\b/g, label: 'performance.timeOrigin' },
  { regex: /\bnew\s+(?:globalThis\s*\.\s*)?Date\b/g, label: 'new Date' },
  { regex: /(?<!new )\bDate\s*\(/g, label: 'Date()' },
];

/** Вычисляемые обращения вида Math['random'] / Date['now'] / performance['now']. */
const COMPUTED_ACCESS: ReadonlyArray<{ regex: RegExp; member: string; label: string }> = [
  { regex: /\bMath\s*\[/g, member: 'random', label: "Math['random']" },
  { regex: /\bDate\s*\[/g, member: 'now', label: "Date['now']" },
  { regex: /\bperformance\s*\[/g, member: 'now', label: "performance['now']" },
  { regex: /\bperformance\s*\[/g, member: 'timeOrigin', label: "performance['timeOrigin']" },
];

/**
 * Сканирует один продуктовый исходник на запрещённые код-обращения и импорты.
 * Упоминания в комментариях/строках/regex-литералах не считаются; `import type`
 * допустим (стирается); динамический `import()` запрещённого модуля ловится.
 */
export function scanSource(source: string, file: string): IsolationViolation[] {
  if (typeof stripTypes !== 'function') {
    return [{
      file,
      line: 1,
      column: 1,
      kind: 'unsupported-syntax',
      message: 'node:module.stripTypeScriptTypes недоступен (требуется Node ≥22.13); скан изоляции невозможен',
    }];
  }
  let js: string;
  try {
    js = stripTypes(source, { mode: 'strip' });
  } catch (error) {
    // Нестираемый TS-синтаксис (enum/namespace/JSX) в engine недопустим —
    // fail-closed: скан не может гарантировать чистоту.
    return [{
      file,
      line: 1,
      column: 1,
      kind: 'unsupported-syntax',
      message: `Не удалось стереть типы (нестираемый синтаксис в engine): ${String(error)}`,
    }];
  }

  const mask = maskNonCode(js);
  const code = maskedText(js, mask);
  const violations: IsolationViolation[] = [];
  const seen = new Set<string>();
  const push = (offset: number, kind: ViolationKind, message: string): void => {
    const before = js.slice(0, offset);
    const line = before.split('\n').length;
    const column = offset - (before.lastIndexOf('\n') + 1) + 1;
    const key = `${kind}:${line}:${column}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ file, line, column, kind, message });
  };

  for (const { regex, label } of NONDETERMINISTIC_PATTERNS) {
    regex.lastIndex = 0;
    for (let m = regex.exec(code); m !== null; m = regex.exec(code)) {
      push(m.index, 'nondeterministic', `Запрещённое недетерминированное обращение: ${label} (ADR-0001/0002)`);
    }
  }

  for (const { regex, member, label } of COMPUTED_ACCESS) {
    regex.lastIndex = 0;
    for (let m = regex.exec(code); m !== null; m = regex.exec(code)) {
      const open = m.index + m[0].length - 1;
      const close = js.indexOf(']', open);
      if (close === -1) continue;
      const inner = js.slice(open + 1, close).trim();
      if (inner === `'${member}'` || inner === `"${member}"`) {
        push(m.index, 'nondeterministic', `Запрещённое недетерминированное обращение: ${label} (ADR-0001/0002)`);
      }
    }
  }

  // Импорты: статические import/export ... from, side-effect import,
  // динамический import(), require(). `import type` уже стёрт strip'ом.
  const importForms: ReadonlyArray<{ regex: RegExp; form: string }> = [
    { regex: /\b(?:import|export)\b[^;()]*?\bfrom\s*(['"])/g, form: 'import/export ... from' },
    { regex: /\bimport\s*(['"])/g, form: 'side-effect import' },
    { regex: /\bimport\s*\(\s*(['"])/g, form: 'динамический import()' },
    // Динамический import() с template-спецификатором: статическая часть
    // шаблона известна; `${}`-интерполяции запрещены fail-closed (модуль
    // вычисляется в runtime и статически не проверяем).
    { regex: /\bimport\s*\(\s*`/g, form: 'динамический import() с template-спецификатором' },
    { regex: /\brequire\s*\(\s*(['"])/g, form: 'require()' },
  ];
  for (const { regex, form } of importForms) {
    regex.lastIndex = 0;
    for (let m = regex.exec(code); m !== null; m = regex.exec(code)) {
      const quotePos = m.index + m[0].length - 1;
      if (m[0].endsWith('`')) {
        // Статические части шаблона masked, маркер `${` остаётся кодом —
        // интерполяция означает вычисляемый в runtime модуль: fail-closed.
        let end = quotePos + 1;
        while (end < js.length && js[end] !== '`') {
          end += js[end] === '\\' ? 2 : 1;
        }
        if (code.slice(quotePos + 1, end).includes('${')) {
          push(m.index, 'forbidden-import', 'Динамический import() с вычисляемым template-спецификатором (${...}): модуль не проверяем статически, запрещён fail-closed (ADR-0001)');
          continue;
        }
        const rawSpec = readSpecifier(js, quotePos);
        if (rawSpec.startsWith('./') || rawSpec.startsWith('../')) continue;
        push(
          m.index,
          'forbidden-import',
          `Запрещённый импорт '${rawSpec}' (${importReason(rawSpec)}; ${form}): engine допускает только относительные импорты (ADR-0001)`,
        );
        continue;
      }
      const spec = readSpecifier(js, quotePos);
      if (spec.startsWith('./') || spec.startsWith('../')) continue;
      if (isErasedNamedImport(source, code, m.index, quotePos)) continue;
      push(
        m.index,
        'forbidden-import',
        `Запрещённый импорт '${spec}' (${importReason(spec)}; ${form}): engine допускает только относительные импорты (ADR-0001)`,
      );
    }
  }

  return violations;
}

/** Продуктовые файлы каталога: `.ts`/`.tsx` без `*.test.*`/`*.spec.*` (рекурсивно). */
function collectProductFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Сканирует продуктовые исходники каталога (colocated-тесты исключаются
 * конвенцией репозитория). Позиции нарушений — относительно `dir`.
 */
export function scanDirectory(dir: string): IsolationViolation[] {
  return collectProductFiles(dir).flatMap((file) =>
    scanSource(readFileSync(file, 'utf8'), relative(dir, file)),
  );
}

/**
 * Проверяет package.json пакета: `dependencies` отсутствуют/пусты,
 * `peerDependencies` запрещены (ADR-0001: чистый TS без runtime-зависимостей).
 */
export function checkPackageJson(packageJsonPath: string): IsolationViolation[] {
  const raw = readFileSync(packageJsonPath, 'utf8');
  const pkg = JSON.parse(raw) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const violations: IsolationViolation[] = [];
  const lineOf = (key: string): number => {
    const idx = raw.split('\n').findIndex((l) => l.includes(`"${key}"`));
    return idx === -1 ? 1 : idx + 1;
  };
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    violations.push({
      file: 'package.json',
      line: lineOf('dependencies'),
      column: 1,
      kind: 'runtime-dependency',
      message: `Runtime-зависимость '${name}' запрещена в @gm/engine (ADR-0001)`,
    });
  }
  if (pkg.peerDependencies !== undefined) {
    violations.push({
      file: 'package.json',
      line: lineOf('peerDependencies'),
      column: 1,
      kind: 'peer-dependency',
      message: 'peerDependencies запрещены в @gm/engine (ADR-0001)',
    });
  }
  return violations;
}

/**
 * Полная статическая проверка изоляции `@gm/engine` от корня репозитория:
 * package.json + продуктовые исходники `src/engine/src`.
 * Пустой массив = граница чиста.
 */
export function scanEngineIsolation(repoRoot: string): IsolationViolation[] {
  return [
    ...checkPackageJson(join(repoRoot, 'src', 'engine', 'package.json')),
    ...scanDirectory(join(repoRoot, 'src', 'engine', 'src')),
  ];
}
