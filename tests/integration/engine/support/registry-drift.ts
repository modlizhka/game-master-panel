/**
 * CI-сверка дрейфа артефакта Registry (ADR-0008, ревизия 2026-11-20;
 * foundation-registry story-002).
 *
 * Независимый слой от канон-сверки tables: сверяет закоммиченный артефакт
 * src/engine/src/data/registry.ts со свежим выводом генератора
 * tools/gen-registry.mjs на текущем entities.yaml — побайтово. Правка yaml
 * без регенерации ИЛИ ручная правка артефакта валит сверку loudly (цель).
 *
 * Тестовая инфраструктура (plain node), не engine-runtime: генератор и
 * yaml-парсер живут вне границы @gm/engine. Сверка не модифицирует входные
 * файлы: генерация идёт во временный каталог (os.tmpdir) с полной уборкой.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const generatorPath = join(repoRoot, 'tools', 'gen-registry.mjs');

/** Пути сверки дрейфа: источник данных и закоммиченный артефакт. */
export interface DriftCheckPaths {
  /** Путь entities.yaml (источник данных генератора). */
  readonly yamlPath: string;
  /** Путь артефакта registry.ts, который должен совпадать с генерацией. */
  readonly artifactPath: string;
}

/** Первая позиция побайтового расхождения двух текстов. */
function firstDiffOffset(a: string, b: string): number {
  const min = Math.min(a.length, b.length);
  for (let i = 0; i < min; i += 1) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return i;
  }
  return min;
}

/** Окно строк вокруг первого расхождения — причина дрейфа в сообщении. */
function driftExcerpt(fresh: string, committed: string): string {
  const line = fresh.slice(0, firstDiffOffset(fresh, committed)).split('\n').length;
  const freshLines = fresh.split('\n');
  const committedLines = committed.split('\n');
  const from = Math.max(0, line - 3);
  const to = Math.min(Math.max(freshLines.length, committedLines.length), line + 2);
  const parts: string[] = [];
  for (let i = from; i < to; i += 1) {
    parts.push(`  строка ${i + 1}:`);
    parts.push(`    генерация: ${freshLines[i] ?? '<нет строки>'}`);
    parts.push(`    артефакт:  ${committedLines[i] ?? '<нет строки>'}`);
  }
  return parts.join('\n');
}

/**
 * Сверяет артефакт Registry со свежей генерацией из yaml побайтово.
 * Бросает Error с причиной при любом расхождении (дрейф, отсутствие артефакта,
 * падение генератора); молча пройти нельзя. Входные файлы не изменяются.
 */
export function assertArtifactInSync({ yamlPath, artifactPath }: DriftCheckPaths): void {
  let committed: string;
  try {
    committed = readFileSync(artifactPath, 'utf8');
  } catch (error) {
    throw new Error(
      `registry drift: артефакт не читается (${artifactPath}): ` +
      `${error instanceof Error ? error.message : String(error)}. ` +
      'Артефакт должен существовать и быть закоммичен; регенерация: node tools/gen-registry.mjs',
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'registry-drift-'));
  try {
    const freshPath = join(dir, 'registry.ts');
    const run = spawnSync(
      process.execPath,
      [generatorPath, '--yaml', yamlPath, '--out', freshPath],
      { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 },
    );
    if (run.error) {
      throw new Error(`registry drift: генератор не запустился: ${run.error.message}`);
    }
    if (run.status !== 0) {
      throw new Error(`registry drift: генератор завершился с кодом ${run.status}: ${run.stderr.trim()}`);
    }
    const fresh = readFileSync(freshPath, 'utf8');
    if (fresh !== committed) {
      throw new Error(
        `registry drift: артефакт ${artifactPath} расходится со свежей генерацией из ${yamlPath} — ` +
        'yaml изменён без регенерации или артефакт правлен вручную. ' +
        `Регенерация: node tools/gen-registry.mjs\n${driftExcerpt(fresh, committed)}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
