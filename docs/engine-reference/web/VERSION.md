# Web Stack — Version Reference

Проект — исключение из `/setup-engine` (ADR-0005): вместо игрового движка
используется web/TypeScript-стек. Этот каталог — его version-pinned справочник
по образцу `docs/engine-reference/godot/`.

| Field | Value |
|-------|-------|
| **Engine Version** | Web DOM: TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8, Vitest 5.1.0, Playwright 1.65.1 |
| **Release Date** | TS 7.0 — июль 2026; React 19.3 — сентябрь 2026; Vite 8.0 — март 2026; Vitest 5.0 — сентябрь 2026 |
| **Project Pinned** | 2026-11-16 |
| **Last Docs Verified** | 2026-11-16 |
| **LLM Knowledge Cutoff** | May 2025 (по конвенции каталога engine-reference) |
| **Node Requirement** | ≥ 22.12.0 (Vitest 5; Vite 8: ^20.19.0 \|\| >=22.12.0). Локально проверено: Node v22.23.2, npm 10.9.8 |

## Пины пакетов

| Пакет | Пин | Роль |
|-------|-----|------|
| `typescript` | 7.0.2 | Компилятор и typecheck (`tsc`), нативный Go-порт |
| `react`, `react-dom` | 19.3.1 | UI |
| `zustand` | 5.1.0 | Store приложения (тонкий клиент reducer'а) |
| `vite` | 8.3.8 | Dev-сервер и сборка (Rolldown + Oxc) |
| `@vitejs/plugin-react` | 6.3.0 | React-плагин Vite |
| `vitest` | 5.1.0 | Юнит-тесты движка и UI |
| `@playwright/test` | 1.65.1 | E2e в браузере |
| `@types/react`, `@types/react-dom` | 19.3.0 | Типы React |

Пины проверены по реестру npm (`registry.npmjs.org/<pkg>/latest`, dist-tags)
2026-11-16. Код приложения ещё не создан: пины фиксируют целевые версии для
будущих workspace-пакетов `src/engine` и `src/app` (ADR-0003).

## Knowledge Gap Warning

Тренировочные данные модели покрывают стек примерно до мая 2025: TypeScript 5.8,
React 19.1, Vite 6, Vitest 3, Zustand 5.0. После cutoff вышли мажоры с
ломкими изменениями: TypeScript 6/7, Vite 7/8, Vitest 4/5, React 19.2/19.3.
Перед предложением API сверяться с этим каталогом.

## Post-Cutoff Version Timeline

| Компонент | Версия | Release | Risk Level | Key Theme |
|-----------|--------|---------|------------|-----------|
| TypeScript | 6.0 | 2026 | MEDIUM | Новые дефолты (`strict`, `module: esnext`, `types: []`, `rootDir: ./`), депрекации → hard errors в 7.0 |
| TypeScript | 7.0 | июль 2026 | HIGH | Нативный Go-компилятор; нет программного API до 7.1; `target: es5`, `moduleResolution: node10`, `baseUrl` удалены |
| React | 19.2 | октябрь 2025 | MEDIUM | `<Activity>`, `useEffectEvent`, Performance Tracks, partial pre-rendering (SSR) |
| React | 19.3 | сентябрь 2026 | MEDIUM | Стабильные `<ViewTransition>`, Fragment refs, `addTransitionType`, Trusted Types |
| Vite | 7.0 | 2025 | MEDIUM | Node ≥ 20.19/22.12, `build.target` baseline-widely-available, удалён Sass legacy API |
| Vite | 8.0 | март 2026 | HIGH | Rolldown вместо Rollup/esbuild, Oxc-трансформы и минификация, Lightning CSS, единый CJS interop |
| Vitest | 4.0 | конец 2025 | MEDIUM | `workspace` → `projects`, browser-mode переработан |
| Vitest | 5.0 | сентябрь 2026 | HIGH | Node ≥ 22.12, Vite — peer dependency, `clearMocks: true` по умолчанию, strict locators, `vi.mock` только top-level, benchmark API переписан |
| Zustand | 5.x | 2024–2026 | LOW | API стабилен с 5.0 (до cutoff); 5.1 — минор |
| Playwright | 1.5x–1.65 | 2025–2026 | LOW | Инкрементальные миноры; сверять конкретные API по docs |

## Verified Sources

- npm registry (пины): https://registry.npmjs.org/ (`react`, `vite`, `zustand`,
  `vitest`, `typescript`, `@playwright/test` — `/latest` и dist-tags)
- TypeScript 7.0 announcement: https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
- TypeScript 6.0 announcement: https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/
- TypeScript 6→7 changes: https://github.com/microsoft/typescript-go/blob/main/CHANGES.md
- Vite 8 announcement: https://vite.dev/blog/announcing-vite8
- Vite migration from v7: https://vite.dev/guide/migration
- React 19.2: https://react.dev/blog/2025/10/01/react-19-2
- React 19.3: https://react.dev/blog/2026/09/09/react-19-3
- React versions/changelog: https://react.dev/versions
- Vitest 5 announcement: https://vitest.dev/blog/vitest-5
- Vitest migration to 5: https://vitest.dev/guide/migration
- Zustand docs: https://zustand.docs.pmnd.rs/
- Playwright docs: https://playwright.dev/

## Migration Notes

- Pre-upgrade audit (2026-11-16): кода приложения в репозитории нет
  (`src/engine`, `src/app` удалены по решению автора); мигрировать нечего.
  Пины задают стартовые версии новых пакетов.
- Наиболее вероятные ловушки для нового кода (полные списки —
  `breaking-changes.md`, `deprecated-apis.md`):
  - TypeScript 7: `types: []` по умолчанию — глобальные типы (`node`, `vitest`)
    перечислять явно; `rootDir` задавать явно; `baseUrl` не поддерживается.
  - Vite 8: конфиг `build.rolldownOptions` вместо `build.rollupOptions`;
    объектная форма `manualChunks` удалена; CJS default-import по единым правилам.
  - Vitest 5: `vite` — обязательная peer-зависимость проекта; `clearMocks`
    включён; `vi.mock` вне top-level бросает ошибку; асинхронные assertions
    без `await` валят тест.
  - React 19: `ref` как обычный prop (без `forwardRef` для function-компонентов),
    `use()` вместо части паттернов context; `<Activity>`/`<ViewTransition>` —
    новые, но для боевой кабины не обязательны.