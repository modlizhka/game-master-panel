# Web Stack — Deprecated APIs

Last verified: 2026-11-16 | Пины: VERSION.md

Таблица «не использовать X → использовать Y» для post-cutoff стека.
Статусы: **removed** — удалено/бросает ошибку; **deprecated** — работает,
будет удалено; **legacy** — устаревший паттерн, не ошибка.

## TypeScript 6/7

| Не использовать | Статус | Использовать |
|---|---|---|
| `target: "es5"`, `downlevelIteration` | removed (7.0) | Современный target (дефолт 7.0 — стабильный ES перед esnext) |
| `moduleResolution: "node" / "node10" / "classic"` | removed (7.0) | `"bundler"` (Vite) или `"nodenext"` |
| `module: "amd" / "umd" / "systemjs" / "none"` | removed (7.0) | `"esnext"` / `"preserve"` |
| `baseUrl` + paths от него | removed (7.0) | `paths` относительно корня проекта |
| `esModuleInterop: false`, `allowSyntheticDefaultImports: false`, `alwaysStrict: false` | removed (7.0) | Дефолты (всегда включены) |
| `import ... assert { type: "json" }` | removed (7.0) | `import ... with { type: "json" }` |
| `namespace X { module Y {} }` | removed (7.0) | Обычные модули ES |
| `@typescript/native-preview` (nightly-пакет) | legacy | `typescript@7` (stable) или `typescript@next` |
| Импорт программного API из `typescript` 7.0 | removed до 7.1 | Side-by-side `@typescript/typescript6` (`tsc6`, API 6.0) |
| `ignoreDeprecations` для депрекаций 5.x | removed (7.0 hard errors) | Исправить конфиг по списку breaking-changes |

## Vite 8

| Не использовать | Статус | Использовать |
|---|---|---|
| `esbuild` (опция конфига) | deprecated | `oxc` |
| `optimizeDeps.esbuildOptions` | deprecated | `optimizeDeps.rolldownOptions` |
| `transformWithEsbuild()` | deprecated | `transformWithOxc()` |
| `build.minify: "esbuild"`, `build.cssMinify: "esbuild"` | deprecated | Дефолтный Oxc / Lightning CSS |
| `build.rollupOptions`, `worker.rollupOptions` | deprecated | `build.rolldownOptions`, `worker.rolldownOptions` |
| `build.commonjsOptions`, `build.dynamicImportVarsOptions.warnOnError` | deprecated (no-op) | Убрать из конфига |
| `output.manualChunks` (объектная форма) | removed | Rolldown `codeSplitting` |
| `output.manualChunks` (функция) | deprecated | Rolldown `codeSplitting` |
| `build.rollupOptions.watch.chokidar` | removed | `build.rolldownOptions.watch.watcher` |
| URL в `import.meta.hot.accept` | removed | Id модуля |
| `resolve.alias[].customResolver` | deprecated | Плагин с `resolveId` + `enforce: "pre"` |
| `parseAst` / `parseAstAsync` | deprecated | `parseSync` / `parse` |
| `legacy.inconsistentCjsInterop: true` | deprecated (временный откат) | Единый CJS interop; исправить импорт |
| `@vitejs/plugin-react` опции Babel (`babel`, `jsxImportSource` через Babel и т.п.) | removed (plugin-react 6.0) | Oxc React Refresh; опции `oxc` |
| `rolldown-vite` (preview-пакет) | legacy | `vite@8` |

## Vitest 4/5

| Не использовать | Статус | Использовать |
|---|---|---|
| `vitest.workspace.ts` / `workspace` | removed (4.0) | `test.projects` |
| `import { bench } from "vitest"` на top-level | removed (5.0) | Фикстура `bench` в test-context: `test("...", async ({ bench }) => ...)` |
| `bench.skip/only/todo` | removed (5.0) | `test.skip/only/todo` вокруг benchmark-теста |
| `benchmark.reporters`, `benchmark.outputFile`, `benchmark.compare`, `--compare`, `benchmark.outputJson`, `--outputJson` | removed (5.0) | `test.reporters`, `--reporter=json --outputFile`, `writeResult` + `bench.from()` |
| `vi.mock`/`vi.unmock`/`vi.hoisted` внутри `describe`/функций | removed (5.0, бросает) | Top-level; либо `vi.doMock`/`vi.doUnmock` |
| Не-awaited `expect(p).resolves/rejects`, `toMatchFileSnapshot` | removed (5.0, валят тест) | Всегда `await` |
| `-t "suite test"` (пробел между сегментами) | changed (5.0) | `-t "suite > test"` или один сегмент |
| Расчёт на накопленную историю моков между тестами | changed (5.0, `clearMocks: true`) | Явный `clearMocks: false` при необходимости |
| `experimental.fsModuleCache` | renamed (5.0 stable) | `fsModuleCache` |
| `extends: true` вручную в inline-проектах | legacy (дефолт 5.0) | Убрать; `extends: false` для изоляции |

## React 19.x

| Не использовать | Статус | Использовать |
|---|---|---|
| `ReactDOM.render`, `ReactDOM.hydrate` | removed (19.0) | `createRoot`, `hydrateRoot` |
| `defaultProps` для function-компонентов | removed (19.0) | Дефолты параметров ES |
| `propTypes` | removed (19.0) | TypeScript-типы |
| String refs | removed (19.0) | `useRef` / callback refs / ref-as-prop |
| `forwardRef` для function-компонентов | legacy (не ошибка) | `ref` как обычный prop (19.0+) |
| Ручные обходы deps в effects (`eslint-disable`) | legacy | `useEffectEvent` для «событийных» частей (19.2+) |
| Условный рендер ради сохранения состояния секции | legacy | `<Activity mode>` (19.2+), если нужно |

## Zustand / Playwright

- Zustand 5: `create` без currying-типов `create<T>()(...)` — корректный
  TS-паттерн; устаревшие `zustand/context` и `zustand/shallow` deep-import
  заменены селекторами и `useShallow` (стабильно до cutoff, ошибок нет).
- Playwright: устаревших API проекта нет; новые возможности (локаторы,
  `expect.poll`, trace) сверять по https://playwright.dev/.