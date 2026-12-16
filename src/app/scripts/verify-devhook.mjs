// Build-проверка dev-хука (REP-007 AC-3, ADR-0004): отдельный CI-скрипт
// (не node-Vitest). Production-сборка @gm/app не должна содержать строковый
// литерал "__GAME__" (dev-модуль tree-shaken, gate import.meta.env.DEV —
// Vite 8 statically false в production); dev-сборка (контроль,
// NODE_ENV=development vite build) литерал содержит. Vite 8: DEV/PROD
// определяются NODE_ENV (resolveConfig), не --mode; build по умолчанию
// NODE_ENV=production. Sourcemap отключён
// (build.sourcemap по умолчанию false) — grep только по js/html/css/json
// артефактам dist. Артефакты — во временных каталогах os.tmpdir с полным
// удалением (гигиена репозитория: dist вне git, src/app/.gitignore).
//
// Runtime-проверка артефактов (AC-3, rework-2): chromium (Playwright) грузит
// КАЖДУЮ сборку с минимального http-сервера node:http (file:// не грузит
// ES-модули — CORS), после load оценивает typeof window.__GAME__:
// production — "undefined", development — "object" + состав хука и среза
// getState. Вне Vitest (CI-скрипт); модульный stubEnv-тест AC-3 остаётся
// unit-дополнением.
//
// CLI: `npm run verify:devhook` (корень репозитория). Статическую часть
// (runDevhookBuildCheck) переиспользует jsdom-тест AC-3
// (tests/integration/app/devhook_adapter.test.ts) — одна реализация grep.

import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const repoRoot = resolve(fileURLToPath(import.meta.url), '../../../..');

/** Искомый строковый литерал (имя свойства сохраняется при минификации). */
const LITERAL = '__GAME__';

/** Vite-сборка @gm/app в заданный outDir; nodeEnv задаёт DEV/PROD (Vite 8). */
function build(nodeEnv, outDir) {
  const args = [
    'run', 'build', '--workspace', '@gm/app', '--',
    '--outDir', outDir, '--emptyOutDir', '--mode', nodeEnv,
  ];
  const result = spawnSync('npm', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: nodeEnv },
  });
  if (result.status !== 0) {
    throw new Error(
      `vite build (NODE_ENV=${nodeEnv}) failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  }
}

/** Количество вхождений литерала во всех файлах каталога (рекурсивно). */
function countLiteral(dir, literal) {
  let hits = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      hits += countLiteral(path, literal);
    } else {
      hits += readFileSync(path, 'utf8').split(literal).length - 1;
    }
  }
  return hits;
}

/**
 * Собирает production- и dev-сборки во временные каталоги, считает вхождения
 * "__GAME__" в артефактах, удаляет каталоги. ok: production — 0 вхождений,
 * dev (контроль) — ≥1.
 */
export function runDevhookBuildCheck() {
  const prodDir = mkdtempSync(join(tmpdir(), 'gm-devhook-prod-'));
  const devDir = mkdtempSync(join(tmpdir(), 'gm-devhook-dev-'));
  try {
    build('production', prodDir);
    build('development', devDir);
    const prodHits = countLiteral(prodDir, LITERAL);
    const devHits = countLiteral(devDir, LITERAL);
    return { prodHits, devHits, ok: prodHits === 0 && devHits > 0 };
  } finally {
    rmSync(prodDir, { recursive: true, force: true });
    rmSync(devDir, { recursive: true, force: true });
  }
}

/** MIME-типы артефактов Vite-сборки (js/html/css/json/svg). */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Минимальный статический http-сервер каталога dist (node:http, без новых
 * зависимостей): ES-модули бандла требуют http-origin (file:// блокируется
 * CORS). Порт — эфемерный (listen 0), только 127.0.0.1.
 */
async function serveDist(dir) {
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    const filePath = resolve(dir, pathname === '/' ? 'index.html' : `.${sep}${pathname}`);
    // Защита от выхода за пределы dist (path traversal).
    if (filePath !== dir && !filePath.startsWith(dir + sep)) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    readFile(filePath).then(
      (data) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', MIME[extname(filePath)] ?? 'application/octet-stream');
        res.end(data);
      },
      () => {
        res.statusCode = 404;
        res.end('not found');
      },
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((done) => server.close(done)),
  };
}

/**
 * Грузит dist в chromium (headless), после load оценивает typeof
 * window.__GAME__ и состав хука/среза getState (null для production).
 */
async function probeDist(browser, dir) {
  const server = await serveDist(dir);
  const page = await browser.newPage();
  try {
    await page.goto(server.url, { waitUntil: 'load' });
    return await page.evaluate(() => {
      const hook = window.__GAME__;
      return {
        type: typeof hook,
        keys: hook === undefined ? null : Object.keys(hook).sort(),
        stateKeys: hook === undefined ? null : Object.keys(hook.getState()).sort(),
      };
    });
  } finally {
    await page.close();
    await server.close();
  }
}

/** Ожидаемый состав хука (golden-run) и среза данных getState (GameStoreData). */
const EXPECTED_HOOK_KEYS = ['dispatch', 'getRejected', 'getState'];
const EXPECTED_STATE_KEYS = ['actionLog', 'diceMode', 'rejected', 'run'];

/**
 * Runtime-проверка артефактов: production typeof === 'undefined';
 * development typeof === 'object' + ровно три операции хука и срез данных
 * getState. Сборки — во временных каталогах, полная очистка; браузер и
 * серверы закрываются в finally.
 */
export async function runDevhookRuntimeCheck() {
  const prodDir = mkdtempSync(join(tmpdir(), 'gm-devhook-rt-prod-'));
  const devDir = mkdtempSync(join(tmpdir(), 'gm-devhook-rt-dev-'));
  const browser = await chromium.launch({ headless: true });
  try {
    build('production', prodDir);
    build('development', devDir);
    const prod = await probeDist(browser, prodDir);
    const dev = await probeDist(browser, devDir);
    const ok =
      prod.type === 'undefined' &&
      dev.type === 'object' &&
      JSON.stringify(dev.keys) === JSON.stringify(EXPECTED_HOOK_KEYS) &&
      JSON.stringify(dev.stateKeys) === JSON.stringify(EXPECTED_STATE_KEYS);
    return { prod, dev, ok };
  } finally {
    await browser.close();
    rmSync(prodDir, { recursive: true, force: true });
    rmSync(devDir, { recursive: true, force: true });
  }
}

// CLI-вход: node src/app/scripts/verify-devhook.mjs
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { prodHits, devHits, ok: staticOk } = runDevhookBuildCheck();
  console.log(`verify:devhook production dist "${LITERAL}" hits: ${prodHits} (expected 0)`);
  console.log(`verify:devhook development dist "${LITERAL}" hits: ${devHits} (expected > 0)`);
  const { prod, dev, ok: runtimeOk } = await runDevhookRuntimeCheck();
  console.log(`verify:devhook production runtime typeof window.__GAME__: "${prod.type}" (expected "undefined")`);
  console.log(`verify:devhook development runtime typeof window.__GAME__: "${dev.type}" (expected "object")`);
  console.log(`verify:devhook development runtime shape: hook keys [${dev.keys}] (expected [${EXPECTED_HOOK_KEYS}]); getState keys [${dev.stateKeys}] (expected [${EXPECTED_STATE_KEYS}])`);
  const ok = staticOk && runtimeOk;
  console.log(ok ? 'verify:devhook OK' : 'verify:devhook FAILED');
  process.exit(ok ? 0 : 1);
}
