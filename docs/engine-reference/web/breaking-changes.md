# Web Stack — Breaking Changes

Last verified: 2026-11-16 | Пины: VERSION.md

Изменения после knowledge cutoff (~май 2025), сгруппированные по риску.
Кода приложения в репозитории нет — списки задают ограничения для нового кода.

## HIGH RISK

### TypeScript 7.0 (нативный компилятор, июль 2026)

Источник: https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/

- **Нет программного API** до 7.1. Инструменты, импортирующие `typescript`
  (typescript-eslint, Volar и т.п.), работают через side-by-side пакет
  `@typescript/typescript6` (бинарь `tsc6`, API 6.0). Для CLI/typecheck проекта
  это не блокирует: `tsc` 7.0 самодостаточен.
- **Удалены и стали hard errors** (депрекации 6.0):
  - `target: es5`, `downlevelIteration`;
  - `moduleResolution: node/node10/classic` → `bundler` или `nodenext`;
  - `module: amd/umd/systemjs/none` → `esnext`/`preserve`;
  - `baseUrl` (пути `paths` теперь относительно корня проекта);
  - `esModuleInterop: false`, `allowSyntheticDefaultImports: false`,
    `alwaysStrict: false`;
  - `module` внутри `namespace`; `assert` в import-атрибутах → `with`.
- **Новые дефолты (из 6.0)**: `strict: true`, `module: esnext`,
  `noUncheckedSideEffectImports: true`, `libReplacement: false`,
  `stableTypeOrdering: true` (не отключается), `rootDir: ./`, `types: []`.
  Глобальные типы (`node`, `vitest/globals` и т.п.) перечислять в `types` явно.
- **Template literal types** сохраняют Unicode code points (не UTF-16 halves):
  ломает type-level строковые утилиты, моделировавшие code units.
- **CLI**: при наличии `tsconfig.json` в текущем каталоге файловые аргументы
  требуют `--ignoreConfig`.
- Параллелизация: `--checkers N` (дефолт 4), `--builders N`, `--singleThreaded`.
  Разное число checkers в редких случаях даёт order-dependent результаты —
  фиксировать одинаковое значение во всех средах сборки.

### Vite 8.0 (Rolldown + Oxc, март 2026)

Источник: https://vite.dev/guide/migration

- **Rolldown вместо Rollup и esbuild**: единый Rust-бандлер для dev и build;
  трансформация и минификация JS — Oxc, минификация CSS — Lightning CSS.
- **Единый CJS interop**: `default`-импорт CJS-модуля — `module.exports`, если
  импортёр `.mjs/.mts` или его `package.json` `type: module`, или у CJS нет
  `__esModule: true`; иначе `module.exports.default`. Прежнее поведение
  dev/build различалось; временный откат — `legacy.inconsistentCjsInterop: true`
  (deprecated).
- **Объектная форма `output.manualChunks` удалена**, функциональная deprecated →
  Rolldown `codeSplitting`.
- `build.rollupOptions` → `build.rolldownOptions` (deprecated-алиас);
  `build.commonjsOptions` — no-op; `build.rollupOptions.watch.chokidar` удалён.
- `build()` (JS API) бросает `BundleError` с массивом `.errors`.
- **Дефолтный browser target поднят**: Chrome/Edge 111, Firefox 114,
  Safari 16.4 (Baseline Widely Available на 2026-01-01).
- Удалено: эвристика resolve по «формату» (`browser`/`module` sniffing) —
  всегда порядок `resolve.mainFields`; URL в `import.meta.hot.accept` (только id);
  `import.meta.url` в UMD/IIFE больше не полифиллится.
- `require` внешных модулей сохраняется как `require` (не конвертируется в
  `import`); при необходимости — `esmExternalRequirePlugin` из `vite`.
- Форматы `amd`/`system` не поддерживаются; ES5-таргет через plugin-legacy
  не поддерживается; extglob-паттерны пока не поддержаны.

### Vitest 5.0 (сентябрь 2026)

Источники: https://vitest.dev/blog/vitest-5, https://vitest.dev/guide/migration

- **Требования**: Node ≥ 22.12.0, Vite ≥ 6.4.0; `vite` теперь peer dependency —
  должен быть установлен в проекте явно (npm ставит автоматически).
- **`clearMocks: true` по умолчанию**: история вызовов моков очищается перед
  каждым тестом (реализации сохраняются). Вызовы, записанные в `beforeAll` /
  setup-файле, обнуляются перед тестом, который на них ассертит.
- **`vi.mock` / `vi.unmock` / `vi.hoisted` вне top-level бросают ошибку**
  (раньше warning). Динамические `vi.doMock`/`vi.doUnmock` — можно везде.
- **Не-awaited асинхронные assertions** (`resolves`, `rejects`,
  `toMatchFileSnapshot`) теперь валят тест, а не предупреждение.
- **`testNamePattern` (`-t`)** матчит полное имя через `' > '`
  (`describe > test`), а не через пробел.
- **Inline-проекты наследуют корневой конфиг** (`extends: true` по умолчанию)
  и делят Vite-сервер (`sharedViteServer`); массивы (`setupFiles`) сливаются
  добавлением. Конфиги-файлы в `projects` могут объявлять свои `projects`
  (nested projects).
- **Browser mode**: automocked-модули теперь реально застаблены (экспорты
  `undefined` без factory); locators строгие по умолчанию (`locators.exact`).
- **Class mocks** сохраняют методы прототипа (`instanceof` работает).
- **Benchmark API переписан**: `bench` — фикстура test-context внутри `test()`,
  top-level импорт `bench` удалён; `benchmark.reporters/outputFile/compare/
  outputJson` удалены.
- Fake timers мокают `Temporal` вместе с `Date`; Vitest UI требует
  token-аутентификации URL.

## MEDIUM RISK

### TypeScript 6.0 (переходный релиз)

- Новые дефолты и депрекации, ставшие hard errors в 7.0 (см. выше). Код, чисто
  компилируемый 6.0 с `stableTypeOrdering` и без `ignoreDeprecations`,
  компилируется 7.0 идентично.
- Совместимость API для инструментов: `@typescript/typescript6`.

### React 19.2 (октябрь 2025) и 19.3 (сентябрь 2026)

Источники: https://react.dev/blog/2025/10/01/react-19-2,
https://react.dev/blog/2026/09/09/react-19-3

- 19.2: `<Activity mode="visible|hidden">` (скрытие с размонтированием effects),
  `useEffectEvent` (не включать в deps массив), Performance Tracks в Chrome
  DevTools, partial pre-rendering (`prerender`/`resume`), batching раскрытия
  Suspense при SSR.
- 19.3: стабильные `<ViewTransition>` + `addTransitionType` (анимации только
  для transition-обновлений), Fragment refs, Trusted Types.
- Для этого проекта SSR/RSC не используются (offline SPA, ADR-0004):
  SSR-изменения не затрагивают панель; клиентские API совместимы.

### Vite 7.0 (2025)

- Node ≥ 20.19 / ≥ 22.12; дефолтный `build.target` —
  `baseline-widely-available`; удалён Sass legacy API. Промежуточный шаг
  миграции на Rolldown — пакет `rolldown-vite` (Vite 7 + Rolldown).

### Vitest 4.0 (конец 2025)

- `workspace`-конфиг заменён на `projects`; browser mode переработан
  (провайдеры `@vitest/browser-playwright` и др.). Детали:
  https://v4.vitest.dev/guide/migration

## LOW RISK

- **Zustand 5.1.0**: API стабилен с 5.0 (до cutoff); `create`, селекторы,
  middleware без ломких изменений в 5.1.
- **Playwright 1.65.1**: инкрементальные миноры после cutoff; базовые API
  (`test`, `expect`, локаторы, `page.evaluate`) стабильны. Новые возможности
  сверять по https://playwright.dev/.
- **@vitejs/plugin-react 6.x**: совместим с Vite 8; Oxc-трансформация JSX
  вместо Babel/esbuild по умолчанию.