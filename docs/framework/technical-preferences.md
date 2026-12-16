# Technical Preferences

<!-- Проект — исключение из /setup-engine (ADR-0005, решение Q11). Файл заполнен -->
<!-- вручную 2026-11-16 и поддерживается вручную при изменении стека; штатный -->
<!-- /setup-engine к этому проекту не применяется, engine-модули OCGS не установлены. -->
<!-- Все агенты ссылаются на этот файл для проектных стандартов и соглашений. -->

> **ИСКЛЮЧЕНИЕ ИЗ `/setup-engine`** (ADR-0005): стек задан в `AGENTS.md` и не
> подменяется выбором внешнего игрового движка. Engine-модули OCGS
> (`engine-godot`, `engine-unity`, `engine-unreal`, `engine-sfml3`,
> `engine-raylib`, `engine-bevy`) не устанавливаются. Справочник стека —
> `docs/engine-reference/web/`.

## Engine & Language

- **Engine**: внешнего игрового движка нет. Игровое ядро — `@gm/engine`: чистый
  TypeScript без зависимостей (ADR-0001); приложение — `@gm/app`: Vite + React 19
  + Zustand (ADR-0003).
- **Language**: TypeScript 7.0.2 (нативный компилятор; `strict` включён по
  умолчанию). Пин — `docs/engine-reference/web/VERSION.md`.
- **Rendering**: Web DOM через React 19.3.1; Canvas/WebGL не используются.
- **Physics**: не требуется; игровая механика — детерминированный reducer
  (ADR-0002), физики в проекте нет.

## Input & Platform

- **Target Platforms**: Web — браузер на машине ГМа (desktop/laptop за столом);
  offline-first, без сервера и без обязательной сети (ADR-0004).
- **Input Methods**: клавиатура + мышь; клик по кости и горячие клавиши граней
  в физическом режиме (`design/ux/master-panel.md`).
- **Primary Input**: клавиатура (быстрый ввод граней) + мышь (выбор костей,
  действия, предметы).
- **Gamepad Support**: None.
- **Touch Support**: None (планшетный ввод не является целевым; кнопки и фокус
  остаются стандартными DOM-элементами).
- **Platform Notes**: один боевой экран без смены контекста; весь UI и журнал на
  русском языке; стабильные `data-testid` для e2e; dev-only `window.__GAME__`
  (`getState()`, `getRejected()`, `dispatch(action)`), отсутствующий в
  production-сборке (`docs/testing/golden-run.md`).

## Naming Conventions

- **Classes**: PascalCase; React-компоненты — PascalCase (`EnemyPanel`,
  `DiceTable`).
- **Variables**: camelCase; булевы — с префиксом `is/has/can` (`isAlive`,
  `hasLocked`).
- **Signals/Events**: действий-«сигналов» нет; единственный контракт изменений —
  замкнутый discriminated union `Action`. Типы действий — UPPER_SNAKE_CASE
  строковые литералы (`RECORD`, `REROLL`, `LOCK`, `ROLL`, `ENTER_FACES`,
  `GM_OVERRIDE`); состав расширяется только явно через union и reducer.
- **Files**: kebab-case для модулей (`turn-machine.ts`, `damage-order.ts`);
  тесты — `*.test.ts` рядом с модулем; e2e — `src/app/e2e/*.spec.ts`.
- **Scenes/Prefabs**: не применимо (нет игрового движка). Экраны приложения —
  каталоги `src/app/src/screens/`, компоненты — `src/app/src/components/`.
- **Constants**: UPPER_SNAKE_CASE для именованных констант реестра; игровые
  значения data-driven из `design/registry/entities.yaml`, не хардкодятся в коде.

## Performance Budgets

- **Target Framerate**: 60 fps отзывчивости UI при вводе (панель событийная,
  постоянного кадра нет).
- **Frame Budget**: один переход `reduce(state, action)` ≤ 5 мс на целевой
  машине; полный конец хода (атомарная цепочка) ≤ 16 мс.
- **Draw Calls**: не применимо (DOM-рендер; бюджет — количество узлов и
  перерисовок, не draw calls).
- **Memory Ceiling**: `RunState` + журнал ≤ 10 МБ на забег; приложение ≤ 256 МБ
  вкладки браузера.

Бюджеты — целевые ориентиры до появления кода; уточняются профилированием
(`/perf-profile`) после первого vertical slice.

## Testing

- **Framework**: Vitest 5.1.0 (движок — среда `node`, UI-юниты — `jsdom` или
  Testing Library); Playwright 1.65.1 (`@playwright/test`) для e2e в Chromium.
- **Minimum Coverage**: 100% переходов машины хода и строк порядка урона,
  покрытых сценариями по разделам канона; общий порог строк движка ≥ 90%.
- **Required Tests**: оценка костей и комбинации, машина хода и обязательства,
  порядок урона, seeded RNG и replay, golden-run (`docs/testing/golden-run.md`),
  мутационная проверка чувствительности эталона; UX-проверки боевого экрана по
  `design/ux/master-panel.md`. Сетевых тестов нет (offline).
- **Порядок проверок перед заявкой о готовности**: `npm run lint` →
  `npm run typecheck` → `npm test` → `npm run test:e2e --workspace @gm/app`
  (если затронуты UI/механика) → фактический браузерный прогон.

## Forbidden Patterns

- `Math.random()`, `Date.now()`, `performance.now()`, `new Date()` и любые
  недетерминированные источники внутри `@gm/engine`.
- Импорты React, DOM, `localStorage`, сетевых API и сторонних библиотек внутри
  `@gm/engine` (ADR-0001).
- Прямая мутация игрового состояния из UI/Zustand; изменения только через
  замкнутый `Action` и reducer (ADR-0002).
- `PASS` / ПАС в документации, UI, тестах и отчётах (R1: удалён из игры).
- Дублирование чисел механик вне канона и реестра; GDD и код ссылаются на
  `design/RULES.md` и `design/registry/entities.yaml`.
- Хардкод игровых значений в коде (data-driven из реестра).
- Вторая реализация правил в UI (классификация Дубля, обязательства, точка
  выбора, расчёт урона) — только функции движка (`rollPolicy`, `score_roll`,
  `compute_damage`).
- Самостоятельное переписывание канона агентами; новые пробелы эскалируются
  автору через `gm-rules-auditor`.
- Установка engine-модулей OCGS и подмена стека через `/setup-engine` (ADR-0005).

## Allowed Libraries / Addons

- **Runtime `@gm/app`**: `react` 19.3.1, `react-dom` 19.3.1, `zustand` 5.1.0.
- **Dev/build**: `vite` 8.3.8, `@vitejs/plugin-react` 6.3.0, `typescript` 7.0.2,
  `vitest` 5.1.0, `@playwright/test` 1.65.1, `@types/react` 19.3.0,
  `@types/react-dom` 19.3.0, `@types/node` 22, `yaml` 2 (dev-зависимость
  registry-генератора и теста сверки tables, ADR-0008 вариант A; вне engine);
  линтер и его конфиг выбираются при создании workspace-пакетов и добавляются
  сюда после утверждения.
- **`@gm/engine`**: зависимостей нет — только стандартные возможности языка.
- Новые зависимости утверждаются через ADR и добавляются в этот список.

## Architecture Decisions Log

- [ADR-0001: Изоляция движка](../architecture/adr-0001-engine-isolation.md) —
  чистый TypeScript без зависимостей, граница engine/app.
- [ADR-0002: Детерминированный reducer](../architecture/adr-0002-deterministic-reducer.md) —
  замкнутый union `Action`, seeded RNG, отклонение нелегальных действий.
- [ADR-0003: Размещение пакетов в OCGS](../architecture/adr-0003-ocgs-layout.md) —
  npm workspaces `src/engine`, `src/app`.
- [ADR-0004: Offline-панель](../architecture/adr-0004-offline-panel.md) —
  работа без сервера и обязательной сети.
- [ADR-0005: Исключение из /setup-engine](../architecture/adr-0005-setup-engine-exception.md) —
  ручная настройка стека, специалисты `gm-*`.

## Engine Specialists

<!-- Заполнено вручную по ADR-0005 вместо /setup-engine. -->

- **Primary**: `gm-engine-specialist` — чистый TypeScript-движок, канонические
  переходы состояния, seeded RNG, Vitest без DOM.
- **Language/Code Specialist**: `gm-engine-specialist` (TypeScript обоих
  пакетов); ревью архитектуры — `technical-director` / `lead-programmer`.
- **Shader Specialist**: не применимо (DOM-рендер, шейдеров нет).
- **UI Specialist**: `gm-ui-specialist` — React 19/Zustand, типизированный
  dispatch `Action`, стабильные `data-testid`, доступность.
- **Additional Specialists**: `gm-rules-auditor` (аудит канона и эскалация
  пробелов автору), `gm-e2e-specialist` (Playwright, `window.__GAME__`,
  golden battle, mutation-check).
- **Routing Notes**: API Godot и других игровых движков специалистам `gm-*` не
  делегируются (ADR-0005). Канон не редактируется никем, кроме автора;
  расхождение реализации с каноном — баг реализации.

### File Extension Routing

| File Extension / Type | Specialist to Spawn |
|-----------------------|---------------------|
| `src/engine/**/*.ts` (игровой код) | `gm-engine-specialist` |
| `src/app/**/*.tsx`, UI-компоненты и store | `gm-ui-specialist` |
| `src/app/e2e/**`, Playwright-сценарии | `gm-e2e-specialist` |
| `design/RULES.md`, GDD, реестр (аудит) | `gm-rules-auditor` |
| Shader / material files | не применимо |
| Scene / prefab / level files | не применимо |
| General architecture review | Primary (`gm-engine-specialist`) + `technical-director` |