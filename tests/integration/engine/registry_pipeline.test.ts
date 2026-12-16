import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { assertArtifactInSync } from './support/registry-drift';

// Story-003 (foundation-registry): явная цепочка генерации Registry перед
// typecheck/test и сборка Vite 8 (ADR-0008, ревизия 2026-11-20).
// QA-кейсы story: AC-1 wiring pre-скриптов (генерация до tsc/vitest; удалённый
// артефакт восстанавливается; prebuild-only — негативная проверка; детерминизм
// без diff; OCGS-тесты не требуют генерации), AC-2 CI-цепочка (генерация →
// typecheck → test:game; drift story-002 и tables_sync в прогоне; расхождение
// yaml↔артефакт валит прогон), AC-3 сборка Vite 8 (build.rolldownOptions, без
// deprecated-опций, статический импорт Registry, без runtime YAML-парсера).
// НЕ дублирует drift-тест story-002 целиком — проверяется именно цепочка.
// Все мутации — во временных копиях репозитория (os.tmpdir) с полным откатом;
// закоммиченные файлы тестами не изменяются.

const repoRoot = resolve(import.meta.dirname, '../../..');
const yamlRel = 'design/registry/entities.yaml';
const artifactRel = 'src/engine/src/data/registry.ts';
const rootPackage = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};
const appPackage = JSON.parse(
  readFileSync(join(repoRoot, 'src', 'app', 'package.json'), 'utf8'),
) as { scripts: Record<string, string> };
const workflowText = readFileSync(join(repoRoot, '.github', 'workflows', 'tests.yml'), 'utf8');
const yamlText = readFileSync(join(repoRoot, yamlRel), 'utf8');
const artifactText = readFileSync(join(repoRoot, artifactRel), 'utf8');

const tmpRoot = mkdtempSync(join(tmpdir(), 'registry-pipeline-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * Песочница цепочки: копия репозитория без node_modules/.git (os.tmpdir).
 * node_modules — symlink на репозиторный: резолв бинарей и `yaml` работает,
 * а мутации scripts/артефакта песочницы не задевают репозиторий. Каталог
 * кейса полностью удаляется в afterAll.
 */
function sandbox(): string {
  const dir = mkdtempSync(join(tmpRoot, 'case-'));
  for (const entry of readdirSync(repoRoot)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    cpSync(join(repoRoot, entry), join(dir, entry), { recursive: true });
  }
  symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

/** package.json песочницы: scripts мутируются для негативных проверок. */
function readSandboxPackage(dir: string): { scripts: Record<string, string> } {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
}

/** Запись package.json песочницы (детерминированный JSON, LF). */
function writeSandboxPackage(dir: string, pkg: { scripts: Record<string, string> }): void {
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

/** Индекс строки `- name: <шаг>` в workflow; отсутствие шага — loud-ошибка. */
function workflowStepIndex(name: string): number {
  const index = workflowText.split('\n').findIndex((line) => line.trim() === `- name: ${name}`);
  if (index < 0) throw new Error(`tests.yml: шаг «${name}» отсутствует`);
  return index;
}

describe('AC-1: явная генерация перед typecheck/test (wiring корневых команд)', () => {
  test('gen:registry запускает генератор; pre-скрипты покрывают typecheck/test:game/test:engine/test:app единообразно', () => {
    const scripts = rootPackage.scripts;
    expect(scripts['gen:registry']).toBe('node tools/gen-registry.mjs');
    for (const command of ['typecheck', 'test:game', 'test:engine', 'test:app']) {
      expect(scripts[`pre${command}`], `pre${command}`).toBe('npm run gen:registry');
    }
    // test агрегирует test:game — покрытие наследуется; OCGS-тесты (plugins/
    // hooks) генерацию не требуют и pre-скриптов не имеют.
    expect(scripts.test).toContain('npm run test:game');
    expect(scripts['pretest:plugins']).toBeUndefined();
    expect(scripts['pretest:hooks']).toBeUndefined();
    // prebuild app-пакета — тот же генератор (plain node, не Vite-плагин).
    expect(appPackage.scripts.prebuild).toBe('node ../../tools/gen-registry.mjs');
    expect(appPackage.scripts.build).toBe('vite build');
  });

  test('генерация идемпотентна: повторный gen:registry не создаёт diff артефакта', () => {
    const run = spawnSync('npm', ['run', 'gen:registry'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(join(repoRoot, artifactRel), 'utf8')).toBe(artifactText);
  });

  test('удалённый артефакт: typecheck регенерирует его до tsc и проходит (песочница, откат)', () => {
    const dir = sandbox();
    const artifact = join(dir, artifactRel);
    unlinkSync(artifact);
    expect(existsSync(artifact)).toBe(false);

    const run = spawnSync('npm', ['run', 'typecheck'], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    // Порядок подтверждён логом: генерация (pretypecheck) предшествует tsc.
    const genAt = run.stdout.indexOf('gen-registry: записан');
    expect(genAt).toBeGreaterThanOrEqual(0);
    expect(genAt).toBeLessThan(run.stdout.indexOf('tsc -b'));
    // Артефакт восстановлен побайтово идентично закоммиченному.
    expect(readFileSync(artifact, 'utf8')).toBe(artifactText);
  }, 360_000);

  test('негативная проверка: prebuild-only НЕ покрывает tsc — typecheck без wiring падает на удалённом артефакте', () => {
    const dir = sandbox();
    const pkg = readSandboxPackage(dir);
    delete pkg.scripts.pretypecheck;
    delete pkg.scripts['gen:registry'];
    writeSandboxPackage(dir, pkg);
    unlinkSync(join(dir, artifactRel));

    const run = spawnSync('npm', ['run', 'typecheck'], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
    expect(run.status).not.toBe(0);
    expect(`${run.stdout}\n${run.stderr}`).toMatch(/registry/);
    expect(existsSync(join(dir, artifactRel))).toBe(false);
  }, 360_000);

  test('испорченный артефакт: test:engine регенерирует его до vitest и проходит (песочница, откат)', () => {
    const dir = sandbox();
    const artifact = join(dir, artifactRel);
    writeFileSync(artifact, `${artifactText}\n// pipeline corruption probe\n`, 'utf8');
    // Вложенный прогон ограничен unit-тестами engine: интеграционные тесты
    // песочницы (включая этот файл) рекурсивно запускали бы полные цепочки.
    // Wiring pretest:engine от этого не меняется — генерация та же.
    const run = spawnSync('npm', ['run', 'test:engine', '--', 'tests/unit/engine'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 300_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const genAt = run.stdout.indexOf('gen-registry: записан');
    expect(genAt).toBeGreaterThanOrEqual(0);
    expect(genAt).toBeLessThan(run.stdout.indexOf('vitest run'));
    expect(readFileSync(artifact, 'utf8')).toBe(artifactText);
  }, 360_000);

  test('OCGS-тесты (hooks) не требуют генерации: без wiring и без артефакта проходят', () => {
    const dir = sandbox();
    const pkg = readSandboxPackage(dir);
    delete pkg.scripts['gen:registry'];
    writeSandboxPackage(dir, pkg);
    unlinkSync(join(dir, artifactRel));

    const run = spawnSync('npm', ['run', 'test:hooks'], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(existsSync(join(dir, artifactRel))).toBe(false);
  }, 180_000);
});

describe('AC-2: CI-цепочка — генерация → typecheck → test:game; drift-сверка в прогоне', () => {
  test('tests.yml: Node ≥22.12; генерация предшествует Typecheck и Game tests; команды совпадают с корневыми', () => {
    expect(workflowText).toMatch(/node-version:\s*['"]?22\.12/);
    const install = workflowText.split('\n').findIndex((line) => line.trim() === '- run: npm install');
    const gen = workflowStepIndex('Generate Registry (gen-registry.mjs)');
    const typecheck = workflowStepIndex('Typecheck');
    const gameTests = workflowStepIndex('Game tests (Vitest)');
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(gen);
    expect(gen).toBeLessThan(typecheck);
    expect(typecheck).toBeLessThan(gameTests);
    expect(workflowText).toContain('run: npm run gen:registry');
    expect(workflowText).toContain('run: npm run typecheck');
    expect(workflowText).toContain('run: npm run test:game');
  });

  test('состав test:game: drift-тест story-002 и registry_tables_sync входят в engine-проект vitest', () => {
    const configText = readFileSync(join(repoRoot, 'vitest.config.mts'), 'utf8');
    expect(configText).toContain("name: 'engine'");
    expect(configText).toContain('tests/integration/engine/**/*.test.ts');
    expect(configText).toContain('tests/unit/engine/**/*.test.ts');
    expect(existsSync(join(repoRoot, 'tests', 'integration', 'engine', 'registry_artifact_sync.test.ts'))).toBe(true);
    expect(existsSync(join(repoRoot, 'tests', 'unit', 'engine', 'registry_tables_sync.test.ts'))).toBe(true);
  });

  test('правка yaml без регенерации валит прогон именно на drift-тесте (песочница, откат)', () => {
    const dir = sandbox();
    const doc = parse(yamlText) as Record<string, unknown>;
    const constants = doc.constants as Array<Record<string, unknown>>;
    const diceCount = constants.find((entry) => entry.name === 'dice_count');
    if (!diceCount) throw new Error('entities.yaml: constants.dice_count отсутствует');
    diceCount.value = Number(diceCount.value) + 1;
    writeFileSync(join(dir, yamlRel), stringify(doc), 'utf8');

    // Прогон БЕЗ pre-скрипта генерации (raw vitest): закоммиченный артефакт
    // расходится с мутированным yaml — drift-тест обязан упасть loudly.
    const run = spawnSync(
      process.execPath,
      [join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--project', 'engine', 'registry_artifact_sync'],
      { cwd: dir, encoding: 'utf8', timeout: 300_000 },
    );
    expect(run.status, `${run.stdout}\n${run.stderr}`).not.toBe(0);
    const output = `${run.stdout}\n${run.stderr}`;
    expect(output).toContain('registry drift');
    expect(output).toMatch(/registry_artifact_sync/);

    // Откат мутации yaml — сверка снова зелёная (артефакт не менялся).
    writeFileSync(join(dir, yamlRel), yamlText, 'utf8');
    assertArtifactInSync({
      yamlPath: join(dir, yamlRel),
      artifactPath: join(dir, artifactRel),
    });
  }, 360_000);
});

describe('AC-3: сборка Vite 8 с Registry — build.rolldownOptions, без deprecated-опций', () => {
  test('конфиг app: build.rolldownOptions; deprecated build.rollupOptions/esbuild/manualChunks отсутствуют', () => {
    const configText = readFileSync(join(repoRoot, 'src', 'app', 'vite.config.ts'), 'utf8');
    expect(configText).toContain('rolldownOptions');
    // Deprecated-опции проверяются как код-обращения, не упоминания в комментариях.
    expect(configText).not.toMatch(/\brollupOptions\s*:/);
    expect(configText).not.toMatch(/\besbuild\s*:/);
    expect(configText).not.toMatch(/\bmanualChunks\s*:/);
    // Статический импорт Registry в app-каркасе (не runtime YAML-парсер).
    const entryText = readFileSync(join(repoRoot, 'src', 'app', 'src', 'index.ts'), 'utf8');
    expect(entryText).toMatch(/import\s*\{[^}]*registry[^}]*\}\s*from\s*'@gm\/engine\/src\/data\/registry'/);
    expect(entryText).not.toMatch(/from\s*['"]yaml['"]/);
  });

  test('npm run build --workspace @gm/app: prebuild генерирует, бандл содержит данные Registry без YAML-парсера', () => {
    const dir = sandbox();
    // Отсутствие артефакта до сборки: prebuild workspace-пакета создаёт его.
    unlinkSync(join(dir, artifactRel));

    const run = spawnSync('npm', ['run', 'build', '--workspace', '@gm/app'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 300_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const output = `${run.stdout}\n${run.stderr}`;
    const genAt = output.indexOf('gen-registry: записан');
    expect(genAt).toBeGreaterThanOrEqual(0);
    expect(genAt).toBeLessThan(output.indexOf('vite build'));

    // Бандл: данные Registry внутри (каркас использует constants.dice_count),
    // runtime YAML-парсера нет.
    const assetsDir = join(dir, 'src', 'app', 'dist', 'assets');
    const jsFiles = readdirSync(assetsDir).filter((name) => name.endsWith('.js'));
    expect(jsFiles.length).toBeGreaterThan(0);
    const bundle = jsFiles.map((name) => readFileSync(join(assetsDir, name), 'utf8')).join('\n');
    expect(bundle).toContain('dice_count');
    expect(bundle).not.toContain('parseDocument');
    expect(bundle).not.toContain('YAMLParseError');
    expect(bundle).not.toContain('entities.yaml');
  }, 360_000);
});
