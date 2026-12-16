# Срезы 1–2: Каркас и дайсовое ядро — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Собрать монорепо `packages/engine` + `packages/app` и довести до рабочего состояния дайсовое ядро: ввод живых граней, виртуальный бросок, разбор на комбинации с очками и разбивкой, отрисовка костей на экране.

**Architecture:** `packages/engine` — чистый TypeScript без единой зависимости (правила, детерминированный seeded RNG, оценка бросков). `packages/app` — Vite + React, тонкий рендерер поверх engine. Поток данных односторонний; в срезе 2 состояние стола живёт в локальном React-хуке, в срезе 3 переедет в `RunState` + reducer.

**Tech Stack:** Node 22 LTS (через nvm), npm workspaces, TypeScript 5 (strict), Vite 6, React 19, Vitest 5, ESLint 9 (flat config), Prettier 3.

**Поправки, внесённые по ходу исполнения (Task 3):**

- Vitest поднят с `^3.0.0` до `^5.0.1`: версия 3 тянет уязвимый `@vitest/mocker`
  (GHSA-82fw-gwwq-j7x9, moderate, path traversal через redirect-mock), лечится только
  переходом на 5.x. После перехода `npm audit` — 0 уязвимостей.
- В smoke-тестах `typeof globalThis.window` заменено на `'window' in globalThis`: при
  `types: []` и `lib: ES2022` у `globalThis` нет индексной сигнатуры, и прежняя форма
  давала `TS7017` на typecheck.
- Из `test/rng.test.ts` убран кейс «rollDie() не использует Math.random»: он сам
  обращался к `Math.random`, а правило `no-restricted-properties` в `eslint.config.js`
  действует на все файлы `packages/engine/**`, включая тесты — линтер заблокировал бы
  собственный тест. Гарантию отсутствия `Math.random` в ядре даёт ESLint, и она
  проверена вручную в Task 5 Step 4.

**Поправка, внесённая по ходу исполнения (Task 10):**

- В `test/useDiceTable.test.ts` кейс «setSeed сбрасывает генератор» обращался к
  `fresh.result.current`, хотя `fresh` уже был получен как `const { result: fresh }` —
  то есть сам является объектом `result`. Исправлено на `fresh.current`. Ошибка была в
  тесте, а не в хуке: реализация `useDiceTable` не менялась.

**Поправка, внесённая по ходу исполнения (Task 13):**

- В `DieProps` тип пропа `onCycle?: () => void` заменён на
  `onCycle?: (() => void) | undefined`. С флагом `exactOptionalPropertyTypes: true`
  опциональный проп не принимает явный `undefined`, а `DiceTable` передаёт именно
  `onCycle={interactive ? fn : undefined}` — typecheck падал с `TS2375`. Vitest эту
  ошибку не ловит, поэтому `npm run typecheck` обязательно запускать отдельно от
  `npm test` и проверять его код возврата, а не только вывод.

**Канон правил:** `docs/RULES.md`. Дизайн: `docs/superpowers/specs/2026-09-22-gm-panel-design.md`.

**Явный предел среза 2:** ещё нет машины хода, боя, банка и reducer'а. Виртуальный бросок кидает все 5 костей (переброс только незачётных появится в срезе 3). Приложение считает очки и показывает разбивку — этого достаточно, чтобы пользоваться им на живой партии как калькулятором комбинаций.

---

## Структура файлов

```
gm/
├─ package.json                      # корневые workspaces и скрипты
├─ tsconfig.base.json                # общий strict-конфиг TS
├─ eslint.config.js                  # единый flat-конфиг на оба пакета
├─ .prettierrc.json                  # форматирование
├─ .nvmrc                            # 22
└─ packages/
   ├─ engine/
   │  ├─ package.json                # @gm/engine, ноль runtime-зависимостей
   │  ├─ tsconfig.json               # lib: ES2022 БЕЗ DOM — механическая граница
   │  ├─ vitest.config.ts
   │  ├─ src/
   │  │  ├─ index.ts                 # публичный экспорт пакета
   │  │  ├─ rng/mulberry32.ts        # seeded PRNG
   │  │  └─ dice/
   │  │     ├─ types.ts              # Face, ScoreableDie, ComboKey, ComboInstance, RollScore
   │  │     ├─ points.ts             # таблицы очков (данные, без логики)
   │  │     └─ scoring.ts            # scoreRoll — разбор броска на комбинации
   │  └─ test/
   │     ├─ rng.test.ts
   │     └─ scoring.test.ts
   └─ app/
      ├─ package.json                # @gm/app
      ├─ tsconfig.json               # lib: ES2022 + DOM, jsx: react-jsx
      ├─ vite.config.ts              # Vite + Vitest в одном файле, alias на engine
      ├─ index.html
      ├─ src/
      │  ├─ main.tsx
      │  ├─ App.tsx                  # компоновка экрана
      │  ├─ styles.css               # тёмная тема, классы .die и панелей
      │  ├─ hooks/useDiceTable.ts    # локальное состояние стола
      │  ├─ widgets/Die.tsx           # одна кость
      │  ├─ widgets/ComboBreakdown.tsx# разбивка банка по комбинациям
      │  └─ widgets/comboLabels.ts   # русские подписи комбинаций
      └─ test/
         ├─ setup.ts
         ├─ Die.test.tsx
         ├─ useDiceTable.test.ts
         ├─ comboLabels.test.ts
         └─ App.test.tsx
```

Каждый файл — одна ответственность: `points.ts` только данные, `scoring.ts` только алгоритм, `Die.tsx` только отрисовка одной кости, `useDiceTable.ts` только состояние стола.

---

# СРЕЗ 1 — КАРКАС

### Task 1: Node 22 LTS через nvm

**Files:**

- Create: `.nvmrc`
- Modify: `~/.zshrc`, `~/.bashrc` (это делает установщик nvm, не править руками)

- [ ] **Step 1: Проверить текущую версию**

Run: `node -v`
Expected: `v18.19.1` (или любая не-22 — тогда задача актуальна). Если уже `v22.x` — перейти к шагу 5.

- [ ] **Step 2: Установить nvm в ~/.nvm**

Установщик сам дописывает инициализацию в `~/.zshrc` и `~/.bashrc`.

```bash
NVM_TAG=$(curl -fsSL https://api.github.com/repos/nvm-sh/nvm/releases/latest | grep -m1 '"tag_name"' | cut -d'"' -f4)
echo "Ставим nvm $NVM_TAG"
curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_TAG}/install.sh" | bash
```

Expected: сообщения о клонировании в `~/.nvm` и о добавленных строках в rc-файлы.

Если curl или GitHub недоступны — **остановиться и сообщить главному исполнителю**, не подменять установку обходными путями.

- [ ] **Step 3: Подключить nvm в текущей сессии и поставить Node 22**

Каждая новая shell-сессия требует повторного source — это нормально, добавляй эти две строки в начало команд.

```bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install 22
nvm alias default 22
```

Expected: `Now using node v22.x.x`.

- [ ] **Step 4: Проверить**

Run: `node -v && npm -v`
Expected: `v22.x.x` и `10.x.x`.

Если `node -v` всё ещё показывает 18 — nvm не подключился в сессии, повторить шаг 3. **Не продолжать**, пока не будет v22.

- [ ] **Step 5: Зафиксировать версию в проекте**

Создать `.nvmrc`:

```
22
```

- [ ] **Step 6: Commit**

```bash
git add .nvmrc
git commit -m "chore: зафиксировать Node 22 через .nvmrc"
```

---

### Task 2: Корневой package.json, tsconfig.base.json, Prettier

**Files:**

- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `.prettierrc.json`
- Create: `.editorconfig`

- [ ] **Step 1: Создать корневой `package.json`**

```json
{
  "name": "gm",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "workspaces": ["packages/*"],
  "scripts": {
    "dev": "npm run dev --workspace @gm/app",
    "build": "npm run build --workspace @gm/app",
    "test": "npm run test --workspaces --if-present",
    "typecheck": "npm run typecheck --workspaces --if-present",
    "lint": "eslint .",
    "format": "prettier --write .",
    "format:check": "prettier --check ."
  },
  "devDependencies": {
    "@eslint/js": "^9.0.0",
    "eslint": "^9.0.0",
    "eslint-plugin-react-hooks": "^5.0.0",
    "globals": "^15.0.0",
    "prettier": "^3.3.0",
    "typescript": "^5.6.0",
    "typescript-eslint": "^8.0.0"
  }
}
```

- [ ] **Step 2: Создать `tsconfig.base.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "forceConsistentCasingInFileNames": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true
  }
}
```

`noUncheckedIndexedAccess` означает, что `arr[i]` имеет тип `T | undefined` — весь код плана написан с учётом этого.

- [ ] **Step 3: Создать `.prettierrc.json`**

```json
{
  "printWidth": 100,
  "singleQuote": true,
  "trailingComma": "all",
  "semi": true
}
```

- [ ] **Step 4: Создать `.editorconfig`**

```
root = true

[*]
charset = utf-8
end_of_line = lf
indent_style = space
indent_size = 2
insert_final_newline = true
trim_trailing_whitespace = true
```

- [ ] **Step 5: Установить корневые dev-зависимости**

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm use
npm install
```

Expected: создаётся `node_modules/` и `package-lock.json`, ошибок нет.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.base.json .prettierrc.json .editorconfig
git commit -m "chore: корень монорепо — workspaces, tsconfig.base, prettier"
```

---

### Task 3: Пакет `packages/engine`

**Files:**

- Create: `packages/engine/package.json`
- Create: `packages/engine/tsconfig.json`
- Create: `packages/engine/vitest.config.ts`
- Create: `packages/engine/src/index.ts`
- Create: `packages/engine/test/smoke.test.ts`

- [ ] **Step 1: Создать `packages/engine/package.json`**

Никаких `dependencies` — только dev-инструменты. Это механическая гарантия того, что ядро
остаётся переносимым на сервер.

```json
{
  "name": "@gm/engine",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./src/index.ts"
  },
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit"
  },
  "devDependencies": {
    "typescript": "^5.6.0",
    "vitest": "^5.0.1"
  }
}
```

- [ ] **Step 2: Создать `packages/engine/tsconfig.json`**

`lib` намеренно **без DOM**: если в engine случайно появится `document` или `window`,
typecheck упадёт.

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "lib": ["ES2022"],
    "types": [],
    "noEmit": true
  },
  "include": ["src", "test"]
}
```

- [ ] **Step 3: Создать `packages/engine/vitest.config.ts`**

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
```

- [ ] **Step 4: Создать `packages/engine/src/index.ts`**

Временная заглушка — содержимое появится в Tasks 6–9.

```ts
export const ENGINE_PACKAGE_NAME = '@gm/engine';
```

- [ ] **Step 5: Написать smoke-тест `packages/engine/test/smoke.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { ENGINE_PACKAGE_NAME } from '../src/index';

describe('engine package', () => {
  it('экспортирует публичный API', () => {
    expect(ENGINE_PACKAGE_NAME).toBe('@gm/engine');
  });

  it('не имеет доступа к DOM — window не определён', () => {
    expect('window' in globalThis).toBe(false);
  });
});
```

- [ ] **Step 6: Установить зависимости и запустить тест**

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm use
npm install
npm run test --workspace @gm/engine
```

Expected: `2 passed`.

- [ ] **Step 7: Проверить typecheck**

Run: `npm run typecheck --workspace @gm/engine`
Expected: без ошибок.

- [ ] **Step 8: Commit**

```bash
git add packages/engine package.json package-lock.json
git commit -m "chore: пакет @gm/engine — zero-dependency ядро с vitest"
```

---

### Task 4: Пакет `packages/app`

**Files:**

- Create: `packages/app/package.json`
- Create: `packages/app/tsconfig.json`
- Create: `packages/app/vite.config.ts`
- Create: `packages/app/index.html`
- Create: `packages/app/src/main.tsx`
- Create: `packages/app/src/App.tsx`
- Create: `packages/app/test/setup.ts`
- Create: `packages/app/test/smoke.test.tsx`

- [ ] **Step 1: Создать `packages/app/package.json`**

```json
{
  "name": "@gm/app",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@gm/engine": "*",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@testing-library/dom": "^10.4.0",
    "@testing-library/react": "^16.1.0",
    "@testing-library/user-event": "^14.5.0",
    "@types/node": "^22.0.0",
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0",
    "@vitejs/plugin-react": "^4.3.0",
    "jsdom": "^25.0.0",
    "typescript": "^5.6.0",
    "vite": "^6.0.0",
    "vitest": "^5.0.1"
  }
}
```

`zustand` намеренно не добавляем: он понадобится в срезе 3 вместе с reducer'ом.

- [ ] **Step 2: Создать `packages/app/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
    "types": ["node"],
    "noEmit": true,
    "baseUrl": ".",
    "paths": {
      "@gm/engine": ["../engine/src/index.ts"]
    }
  },
  "include": ["src", "test"]
}
```

- [ ] **Step 3: Создать `packages/app/vite.config.ts`**

Один файл настраивает и Vite, и Vitest.

```ts
import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@gm/engine': fileURLToPath(new URL('../engine/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    setupFiles: ['./test/setup.ts'],
  },
});
```

- [ ] **Step 4: Создать `packages/app/index.html`**

```html
<!doctype html>
<html lang="ru">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Панель ГМа</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

- [ ] **Step 5: Создать `packages/app/src/main.tsx`**

```tsx
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Не найден #root в index.html');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
```

- [ ] **Step 6: Создать `packages/app/src/App.tsx`**

Временная версия — в Task 14 заменяется на полноценный экран.

```tsx
import { ENGINE_PACKAGE_NAME } from '@gm/engine';

export function App() {
  return (
    <main className="app">
      <h1>Панель ГМа</h1>
      <p data-testid="engine-name">{ENGINE_PACKAGE_NAME}</p>
    </main>
  );
}
```

- [ ] **Step 7: Создать `packages/app/src/styles.css`**

Минимальная тёмная тема; классы `.die` и панелей добавляются в Tasks 11–14.

```css
:root {
  --bg: #0e1116;
  --panel: #151a24;
  --panel-alt: #1a1f2b;
  --border: #2b3444;
  --text: #dfe7f2;
  --text-dim: #8fa3bf;
  --text-mute: #6c7a8f;
  --gold: #e8c07d;
  --green: #7dc47d;
  --red: #c0453a;
  color-scheme: dark;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family:
    system-ui,
    -apple-system,
    'Segoe UI',
    Roboto,
    sans-serif;
}

.app {
  padding: 16px;
}
```

- [ ] **Step 8: Создать `packages/app/test/setup.ts`**

```ts
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
});
```

- [ ] **Step 9: Написать `packages/app/test/smoke.test.tsx`**

Этот тест проверяет, что alias `@gm/engine` работает и в Vitest, и в типах.

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { App } from '../src/App';

describe('App', () => {
  it('рендерится и видит @gm/engine', () => {
    render(<App />);
    expect(screen.getByText('Панель ГМа')).toBeTruthy();
    expect(screen.getByTestId('engine-name').textContent).toBe('@gm/engine');
  });
});
```

- [ ] **Step 10: Установить зависимости, запустить тест и typecheck**

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm use
npm install
npm run test --workspace @gm/app
npm run typecheck --workspace @gm/app
```

Expected: `1 passed`, typecheck без ошибок.

- [ ] **Step 11: Проверить production-сборку**

Run: `npm run build --workspace @gm/app`
Expected: `✓ built in ...`, создан `packages/app/dist/`.

- [ ] **Step 12: Commit**

```bash
git add packages/app package.json package-lock.json
git commit -m "chore: пакет @gm/app — Vite + React + Vitest с alias на engine"
```

---

### Task 5: ESLint flat config с механической границей пакетов

**Files:**

- Create: `eslint.config.js`
- Create: `.prettierignore`

- [ ] **Step 1: Создать `eslint.config.js`**

Ключевое здесь — блок для `packages/engine`: он запрещает React, DOM-глобалы,
`Math.random()` и `Date.now()`. Граница пакетов становится проверяемой, а не
договорённостью.

```js
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '.superpowers/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['packages/app/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      globals: { ...globals.browser },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
  {
    files: ['packages/engine/**/*.ts'],
    languageOptions: {
      globals: {},
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react/*', 'react-dom', 'react-dom/*', 'zustand', 'node:*'],
              message: 'packages/engine не имеет зависимостей: ни React, ни DOM, ни Node API.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'window', message: 'engine не имеет доступа к DOM.' },
        { name: 'document', message: 'engine не имеет доступа к DOM.' },
        { name: 'localStorage', message: 'Персистентность живёт в packages/app.' },
        { name: 'fetch', message: 'engine не ходит в сеть.' },
        { name: 'navigator', message: 'engine не имеет доступа к DOM.' },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'Math',
          property: 'random',
          message: 'Вся случайность — через seeded RNG из engine/src/rng.',
        },
        {
          object: 'Date',
          property: 'now',
          message: 'engine детерминирован: Date.now() запрещён.',
        },
      ],
    },
  },
);
```

- [ ] **Step 2: Создать `.prettierignore`**

```
node_modules
dist
coverage
package-lock.json
.superpowers
```

- [ ] **Step 3: Запустить линтер**

Run: `npm run lint`
Expected: без ошибок.

- [ ] **Step 4: Проверить, что граница действительно enforced**

Временно дописать в конец `packages/engine/src/index.ts`:

```ts
export const broken = typeof window !== 'undefined';
```

Run: `npm run lint 2>&1 | head -20`
Expected: ошибка `no-restricted-globals` про `window`.

Затем **обязательно убрать** эту строку и перепроверить:

```bash
git checkout packages/engine/src/index.ts
npm run lint
```

Expected: без ошибок.

- [ ] **Step 5: Проверить форматирование**

Run: `npm run format:check`
Expected: все файлы отформатированы. Если есть замечания — запустить `npm run format` и повторить.

- [ ] **Step 6: Прогнать все проверки разом**

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Expected: всё зелёное.

- [ ] **Step 7: Commit**

```bash
git add eslint.config.js .prettierignore
git commit -m "chore: eslint flat config с механическим запретом DOM и зависимостей в engine"
```

**Срез 1 готов.** Дальше — дайсовое ядро.

---

# СРЕЗ 2 — ДАЙСОВОЕ ЯДРО И МИНИМАЛЬНЫЙ СТОЛ

### Task 6: Типы костей и комбинаций

**Files:**

- Create: `packages/engine/src/dice/types.ts`
- Create: `packages/engine/src/dice/points.ts`

Это чистые данные и типы, без логики — тесты к ним не нужны, они проверяются через
`scoring.test.ts` в Task 8.

- [ ] **Step 1: Создать `packages/engine/src/dice/types.ts`**

```ts
export type Face = 1 | 2 | 3 | 4 | 5 | 6;

export const FACES: readonly Face[] = [1, 2, 3, 4, 5, 6];

/** Кость, участвующая в оценке броска. id нужен, чтобы привязать комбинацию к конкретной кости. */
export type ScoreableDie = {
  id: string;
  face: Face;
};

export type ComboKey =
  'royal' | 'kare' | 'set' | 'smallStraight' | 'bigStraight' | 'ones' | 'fives';

/** Один экземпляр комбинации в броске или в банке. */
export type ComboInstance = {
  key: ComboKey;
  face: Face;
  /** id костей, вошедших в эту комбинацию */
  dice: string[];
  /** базовые очки без множителей прокачки */
  points: number;
};

export type RollScore = {
  points: number;
  breakdown: ComboInstance[];
  /** id зачётных костей */
  scoring: string[];
  /** id незачётных костей */
  nonScoring: string[];
};
```

- [ ] **Step 2: Создать `packages/engine/src/dice/points.ts`**

Таблицы из `docs/RULES.md` §1 и §7. Только данные.

```ts
import type { ComboKey, Face } from './types';

export const SINGLE_POINTS: Record<Face, number> = { 1: 10, 2: 0, 3: 0, 4: 0, 5: 5, 6: 0 };

/** Сет — 3 одинаковые грани за один бросок. */
export const SET_POINTS: Record<Face, number> = {
  1: 100,
  2: 20,
  3: 30,
  4: 40,
  5: 50,
  6: 60,
};

/** Каре — 4 одинаковые грани за один бросок. */
export const KARE_POINTS: Record<Face, number> = {
  1: 200,
  2: 40,
  3: 60,
  4: 80,
  5: 100,
  6: 120,
};

/** Роял — 5 одинаковых граней за один бросок. */
export const ROYAL_POINTS: Record<Face, number> = {
  1: 1000,
  2: 200,
  3: 300,
  4: 400,
  5: 500,
  6: 600,
};

export const SMALL_STRAIGHT_POINTS = 125;
export const BIG_STRAIGHT_POINTS = 250;

/** Множитель прокачки комбинации по уровню 0..5 (RULES.md §7). */
export const UPGRADE_MULTIPLIERS: readonly number[] = [1, 2, 3, 4, 5, 10];

export type UpgradeLevel = 0 | 1 | 2 | 3 | 4 | 5;

export function upgradeMultiplier(level: UpgradeLevel): number {
  const value = UPGRADE_MULTIPLIERS[level];
  if (value === undefined) {
    throw new Error(`Недопустимый уровень прокачки: ${String(level)}`);
  }
  return value;
}

export const COMBO_KEYS: readonly ComboKey[] = [
  'royal',
  'kare',
  'set',
  'smallStraight',
  'bigStraight',
  'ones',
  'fives',
];
```

- [ ] **Step 3: Проверить typecheck**

Run: `npm run typecheck --workspace @gm/engine`
Expected: без ошибок.

- [ ] **Step 4: Commit**

```bash
git add packages/engine/src/dice
git commit -m "feat(engine): типы костей и таблицы очков из канона"
```

---

### Task 7: Seeded RNG

**Files:**

- Create: `packages/engine/src/rng/mulberry32.ts`
- Test: `packages/engine/test/rng.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/engine/test/rng.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { createRng } from '../src/rng/mulberry32';

describe('createRng', () => {
  it('детерминирован: одинаковый сид даёт одинаковую последовательность', () => {
    const a = createRng(42);
    const b = createRng(42);
    const seqA = [a.next(), a.next(), a.next()];
    const seqB = [b.next(), b.next(), b.next()];
    expect(seqA).toEqual(seqB);
  });

  it('разные сиды дают разные последовательности', () => {
    const a = createRng(1);
    const b = createRng(2);
    expect(a.next()).not.toBe(b.next());
  });

  it('next() всегда в диапазоне [0, 1)', () => {
    const rng = createRng(7);
    for (let i = 0; i < 5000; i += 1) {
      const value = rng.next();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('nextInt(max) всегда в диапазоне [0, max)', () => {
    const rng = createRng(11);
    for (let i = 0; i < 2000; i += 1) {
      const value = rng.nextInt(6);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(6);
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  it('rollDie() даёт только грани 1..6', () => {
    const rng = createRng(99);
    const seen = new Set<number>();
    for (let i = 0; i < 3000; i += 1) {
      const face = rng.rollDie();
      expect(face).toBeGreaterThanOrEqual(1);
      expect(face).toBeLessThanOrEqual(6);
      seen.add(face);
    }
    expect(seen.size).toBe(6);
  });

  it('state() отражает продвижение сида и позволяет продолжить последовательность', () => {
    const rng = createRng(123);
    rng.next();
    rng.next();
    const snapshot = rng.state();
    const expected = rng.next();

    const restored = createRng(snapshot);
    expect(restored.next()).toBe(expected);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — не может найти `../src/rng/mulberry32`.

- [ ] **Step 3: Реализовать `packages/engine/src/rng/mulberry32.ts`**

```ts
import type { Face } from '../dice/types';
import { FACES } from '../dice/types';

/**
 * Детерминированный PRNG (mulberry32). Всё состояние — одно 32-битное число,
 * поэтому его можно хранить в RunState, сериализовать и воспроизводить бой по сиду.
 */
export type RngState = number;

export type Rng = {
  /** следующее псевдослучайное число в [0, 1) */
  next(): number;
  /** целое в [0, maxExclusive) */
  nextInt(maxExclusive: number): number;
  /** грань шестигранника 1..6 */
  rollDie(): Face;
  /** текущее состояние сида — для сохранения в RunState */
  state(): RngState;
};

export function createRng(seed: RngState): Rng {
  let current = seed >>> 0;

  const next = (): number => {
    current = (current + 0x6d2b79f5) >>> 0;
    let t = current;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    next,
    nextInt: (maxExclusive: number): number => {
      if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
        throw new Error(`nextInt ожидает положительное целое, получено ${String(maxExclusive)}`);
      }
      return Math.floor(next() * maxExclusive);
    },
    rollDie: (): Face => {
      const index = Math.floor(next() * FACES.length);
      const face = FACES[index];
      if (face === undefined) {
        throw new Error(`RNG вернул индекс вне диапазона граней: ${String(index)}`);
      }
      return face;
    },
    state: (): RngState => current,
  };
}
```

Обрати внимание: `Math.imul` и `Math.floor` разрешены, запрещён только `Math.random`.

- [ ] **Step 4: Запустить тест и убедиться, что он проходит**

Run: `npm run test --workspace @gm/engine`
Expected: все тесты PASS (включая smoke из Task 3).

- [ ] **Step 5: Проверить, что линтер не ругается на недетерминированность**

Run: `npm run lint`
Expected: без ошибок.

- [ ] **Step 6: Commit**

```bash
git add packages/engine/src/rng packages/engine/test/rng.test.ts
git commit -m "feat(engine): детерминированный seeded RNG mulberry32"
```

---

### Task 8: Оценка броска — `scoreRoll`

**Files:**

- Create: `packages/engine/src/dice/scoring.ts`
- Test: `packages/engine/test/scoring.test.ts`

Реализует `docs/RULES.md` §1: стриты, крупнейшая группа ≥3, затем одиночные 1 и 5.

- [ ] **Step 1: Написать падающий тест `packages/engine/test/scoring.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { scoreRoll } from '../src/dice/scoring';
import type { Face, ScoreableDie } from '../src/dice/types';

function dice(...faces: Face[]): ScoreableDie[] {
  return faces.map((face, index) => ({ id: `d${index}`, face }));
}

function keys(...faces: Face[]): string[] {
  return faces.map((_face, index) => `d${index}`);
}

describe('scoreRoll — одиночные зачётные грани', () => {
  it('1 даёт 10 очков', () => {
    const result = scoreRoll(dice(1));
    expect(result.points).toBe(10);
    expect(result.breakdown).toEqual([{ key: 'ones', face: 1, dice: ['d0'], points: 10 }]);
    expect(result.scoring).toEqual(['d0']);
    expect(result.nonScoring).toEqual([]);
  });

  it('5 даёт 5 очков', () => {
    const result = scoreRoll(dice(5));
    expect(result.points).toBe(5);
    expect(result.breakdown).toEqual([{ key: 'fives', face: 5, dice: ['d0'], points: 5 }]);
  });

  it('2, 3, 4, 6 очков не дают', () => {
    for (const face of [2, 3, 4, 6] as Face[]) {
      const result = scoreRoll(dice(face));
      expect(result.points).toBe(0);
      expect(result.breakdown).toEqual([]);
      expect(result.nonScoring).toEqual([`d0`]);
    }
  });

  it('две единицы и две пятёрки складываются', () => {
    const result = scoreRoll(dice(1, 1, 5, 5));
    expect(result.points).toBe(30);
    expect(result.breakdown).toEqual([
      { key: 'ones', face: 1, dice: ['d0', 'd1'], points: 20 },
      { key: 'fives', face: 5, dice: ['d2', 'd3'], points: 10 },
    ]);
  });
});

describe('scoreRoll — сгорающие броски', () => {
  it('2 3 4 6 6 не даёт ничего (сгорание)', () => {
    const result = scoreRoll(dice(2, 3, 4, 6, 6));
    expect(result.points).toBe(0);
    expect(result.breakdown).toEqual([]);
    expect(result.scoring).toEqual([]);
    expect(result.nonScoring).toEqual(keys(2, 3, 4, 6, 6));
  });
});

describe('scoreRoll — Сет (3 одинаковые)', () => {
  const expected: Array<[Face, number]> = [
    [1, 100],
    [2, 20],
    [3, 30],
    [4, 40],
    [5, 50],
    [6, 60],
  ];

  for (const [face, points] of expected) {
    it(`три ${face} дают ${points}`, () => {
      const result = scoreRoll(dice(face, face, face));
      expect(result.points).toBe(points);
      expect(result.breakdown).toEqual([{ key: 'set', face, dice: ['d0', 'd1', 'd2'], points }]);
    });
  }

  it('1 1 1 5 5 → Сет единиц 100 + две пятёрки 10 = 110', () => {
    const result = scoreRoll(dice(1, 1, 1, 5, 5));
    expect(result.points).toBe(110);
    expect(result.breakdown).toEqual([
      { key: 'set', face: 1, dice: ['d0', 'd1', 'd2'], points: 100 },
      { key: 'fives', face: 5, dice: ['d3', 'd4'], points: 10 },
    ]);
    expect(result.scoring).toEqual(keys(1, 1, 1, 5, 5));
    expect(result.nonScoring).toEqual([]);
  });

  it('5 5 5 1 1 → Сет пятёрок 50 + две единицы 20 = 70', () => {
    const result = scoreRoll(dice(5, 5, 5, 1, 1));
    expect(result.points).toBe(70);
    expect(result.breakdown).toEqual([
      { key: 'set', face: 5, dice: ['d0', 'd1', 'd2'], points: 50 },
      { key: 'ones', face: 1, dice: ['d3', 'd4'], points: 20 },
    ]);
  });

  it('3 3 3 1 4 → Сет троек 30 + единица 10, четвёрка незачётная', () => {
    const result = scoreRoll(dice(3, 3, 3, 1, 4));
    expect(result.points).toBe(40);
    expect(result.breakdown).toEqual([
      { key: 'set', face: 3, dice: ['d0', 'd1', 'd2'], points: 30 },
      { key: 'ones', face: 1, dice: ['d3'], points: 10 },
    ]);
    expect(result.scoring).toEqual(['d0', 'd1', 'd2', 'd3']);
    expect(result.nonScoring).toEqual(['d4']);
  });
});

describe('scoreRoll — Каре (4 одинаковые)', () => {
  const expected: Array<[Face, number]> = [
    [1, 200],
    [2, 40],
    [3, 60],
    [4, 80],
    [5, 100],
    [6, 120],
  ];

  for (const [face, points] of expected) {
    it(`четыре ${face} дают ${points}`, () => {
      const result = scoreRoll(dice(face, face, face, face));
      expect(result.points).toBe(points);
      expect(result.breakdown).toEqual([
        { key: 'kare', face, dice: ['d0', 'd1', 'd2', 'd3'], points },
      ]);
    });
  }

  it('5 5 5 5 1 → Каре пятёрок 100 + единица 10 = 110', () => {
    const result = scoreRoll(dice(5, 5, 5, 5, 1));
    expect(result.points).toBe(110);
    expect(result.breakdown).toEqual([
      { key: 'kare', face: 5, dice: ['d0', 'd1', 'd2', 'd3'], points: 100 },
      { key: 'ones', face: 1, dice: ['d4'], points: 10 },
    ]);
  });

  it('1 1 1 1 5 → Каре единиц 200 + пятёрка 5 = 205', () => {
    const result = scoreRoll(dice(1, 1, 1, 1, 5));
    expect(result.points).toBe(205);
  });
});

describe('scoreRoll — Роял (5 одинаковых)', () => {
  const expected: Array<[Face, number]> = [
    [1, 1000],
    [2, 200],
    [3, 300],
    [4, 400],
    [5, 500],
    [6, 600],
  ];

  for (const [face, points] of expected) {
    it(`пять ${face} дают ${points}`, () => {
      const result = scoreRoll(dice(face, face, face, face, face));
      expect(result.points).toBe(points);
      expect(result.breakdown).toEqual([
        { key: 'royal', face, dice: ['d0', 'd1', 'd2', 'd3', 'd4'], points },
      ]);
      expect(result.scoring).toEqual(keys(face, face, face, face, face));
    });
  }

  it('1 1 1 1 1 → Роял 1000, а не Сет + одиночные', () => {
    const result = scoreRoll(dice(1, 1, 1, 1, 1));
    expect(result.points).toBe(1000);
    expect(result.breakdown).toHaveLength(1);
  });
});

describe('scoreRoll — стриты', () => {
  it('1 2 3 4 5 → малый стрит 125', () => {
    const result = scoreRoll(dice(1, 2, 3, 4, 5));
    expect(result.points).toBe(125);
    expect(result.breakdown).toEqual([
      {
        key: 'smallStraight',
        face: 1,
        dice: ['d0', 'd1', 'd2', 'd3', 'd4'],
        points: 125,
      },
    ]);
    expect(result.scoring).toEqual(keys(1, 2, 3, 4, 5));
  });

  it('2 3 4 5 6 → большой стрит 250', () => {
    const result = scoreRoll(dice(2, 3, 4, 5, 6));
    expect(result.points).toBe(250);
    expect(result.breakdown[0]?.key).toBe('bigStraight');
  });

  it('стрит засчитывается в любом порядке костей', () => {
    const result = scoreRoll(dice(5, 3, 1, 4, 2));
    expect(result.points).toBe(125);
  });

  it('стрит требует ровно 5 костей: 1 2 3 4 не стрит', () => {
    const result = scoreRoll(dice(1, 2, 3, 4));
    expect(result.points).toBe(10);
    expect(result.breakdown).toEqual([{ key: 'ones', face: 1, dice: ['d0'], points: 10 }]);
  });

  it('стрит приоритетнее одиночных: 1 2 3 4 5 даёт 125, а не 15', () => {
    const result = scoreRoll(dice(1, 2, 3, 4, 5));
    expect(result.points).toBe(125);
    expect(result.breakdown.some((combo) => combo.key === 'ones')).toBe(false);
  });
});

describe('scoreRoll — частичные броски', () => {
  it('пустой массив даёт ноль', () => {
    const result = scoreRoll([]);
    expect(result.points).toBe(0);
    expect(result.breakdown).toEqual([]);
    expect(result.scoring).toEqual([]);
    expect(result.nonScoring).toEqual([]);
  });

  it('переброс двух костей: 1 5 → 15', () => {
    const result = scoreRoll([
      { id: 'a', face: 1 },
      { id: 'b', face: 5 },
    ]);
    expect(result.points).toBe(15);
    expect(result.scoring).toEqual(['a', 'b']);
  });

  it('переброс двух костей: 4 6 → 0, сгорание', () => {
    const result = scoreRoll([
      { id: 'a', face: 4 },
      { id: 'b', face: 6 },
    ]);
    expect(result.points).toBe(0);
    expect(result.nonScoring).toEqual(['a', 'b']);
  });

  it('сохраняет исходные id костей, а не переиндексирует их', () => {
    const result = scoreRoll([
      { id: 'left-2', face: 3 },
      { id: 'left-4', face: 5 },
    ]);
    expect(result.scoring).toEqual(['left-4']);
    expect(result.nonScoring).toEqual(['left-2']);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — не может найти `../src/dice/scoring`.

- [ ] **Step 3: Реализовать `packages/engine/src/dice/scoring.ts`**

```ts
import {
  BIG_STRAIGHT_POINTS,
  KARE_POINTS,
  ROYAL_POINTS,
  SET_POINTS,
  SINGLE_POINTS,
  SMALL_STRAIGHT_POINTS,
} from './points';
import type { ComboInstance, Face, RollScore, ScoreableDie } from './types';

type GroupKey = 'set' | 'kare' | 'royal';

const GROUP_KEY_BY_SIZE: Record<3 | 4 | 5, GroupKey> = {
  3: 'set',
  4: 'kare',
  5: 'royal',
};

const GROUP_POINTS: Record<GroupKey, Record<Face, number>> = {
  set: SET_POINTS,
  kare: KARE_POINTS,
  royal: ROYAL_POINTS,
};

/**
 * Разбор броска на комбинации по RULES.md §1.
 * Берётся максимальная по очкам интерпретация: стрит, иначе крупнейшая группа ≥3,
 * иначе одиночные 1 и 5.
 */
export function scoreRoll(dice: readonly ScoreableDie[]): RollScore {
  if (dice.length === 5) {
    const straight = detectStraight(dice);
    if (straight !== null) {
      return finish(
        [straight],
        dice.map((die) => die.id),
        dice,
      );
    }
  }

  const breakdown: ComboInstance[] = [];
  const scoring: string[] = [];
  let rest: readonly ScoreableDie[] = dice;

  const group = largestGroup(dice);
  if (group !== null && group.count >= 3) {
    const key = GROUP_KEY_BY_SIZE[group.count as 3 | 4 | 5];
    const groupDice = dice.filter((die) => die.face === group.face);
    breakdown.push({
      key,
      face: group.face,
      dice: groupDice.map((die) => die.id),
      points: GROUP_POINTS[key][group.face],
    });
    scoring.push(...groupDice.map((die) => die.id));
    rest = dice.filter((die) => die.face !== group.face);
  }

  const singleFace: Face = 1;
  const ones = rest.filter((die) => die.face === singleFace);
  if (ones.length > 0) {
    breakdown.push({
      key: 'ones',
      face: 1,
      dice: ones.map((die) => die.id),
      points: SINGLE_POINTS[1] * ones.length,
    });
    scoring.push(...ones.map((die) => die.id));
  }

  const fives = rest.filter((die) => die.face === 5);
  if (fives.length > 0) {
    breakdown.push({
      key: 'fives',
      face: 5,
      dice: fives.map((die) => die.id),
      points: SINGLE_POINTS[5] * fives.length,
    });
    scoring.push(...fives.map((die) => die.id));
  }

  return finish(breakdown, scoring, dice);
}

function finish(
  breakdown: ComboInstance[],
  scoring: string[],
  dice: readonly ScoreableDie[],
): RollScore {
  const scoringSet = new Set(scoring);
  return {
    points: breakdown.reduce((sum, combo) => sum + combo.points, 0),
    breakdown,
    scoring,
    nonScoring: dice.filter((die) => !scoringSet.has(die.id)).map((die) => die.id),
  };
}

function detectStraight(dice: readonly ScoreableDie[]): ComboInstance | null {
  const faces = dice.map((die) => die.face).sort((a, b) => a - b);
  const isSmall = faces.every((face, index) => face === index + 1);
  const isBig = faces.every((face, index) => face === index + 2);
  if (!isSmall && !isBig) {
    return null;
  }
  return {
    key: isSmall ? 'smallStraight' : 'bigStraight',
    face: isSmall ? 1 : 2,
    dice: dice.map((die) => die.id),
    points: isSmall ? SMALL_STRAIGHT_POINTS : BIG_STRAIGHT_POINTS,
  };
}

function largestGroup(dice: readonly ScoreableDie[]): { face: Face; count: number } | null {
  const counts = new Map<Face, number>();
  for (const die of dice) {
    counts.set(die.face, (counts.get(die.face) ?? 0) + 1);
  }
  let best: { face: Face; count: number } | null = null;
  for (const [face, count] of counts) {
    if (best === null || count > best.count) {
      best = { face, count };
    }
  }
  return best;
}
```

- [ ] **Step 4: Запустить тесты**

Run: `npm run test --workspace @gm/engine`
Expected: все PASS.

- [ ] **Step 5: Обновить `packages/engine/src/index.ts`**

Заменить содержимое целиком — заглушка `ENGINE_PACKAGE_NAME` больше не нужна, но её
использует `App.tsx` из Task 4, поэтому правка App.tsx идёт в этом же шаге.

```ts
export type { ComboInstance, ComboKey, Face, RollScore, ScoreableDie } from './dice/types';
export { FACES } from './dice/types';
export { scoreRoll } from './dice/scoring';
export {
  BIG_STRAIGHT_POINTS,
  COMBO_KEYS,
  KARE_POINTS,
  ROYAL_POINTS,
  SET_POINTS,
  SINGLE_POINTS,
  SMALL_STRAIGHT_POINTS,
  UPGRADE_MULTIPLIERS,
  upgradeMultiplier,
} from './dice/points';
export type { UpgradeLevel } from './dice/points';
export type { Rng, RngState } from './rng/mulberry32';
export { createRng } from './rng/mulberry32';
```

- [ ] **Step 6: Починить smoke-тест engine под новый экспорт**

`ENGINE_PACKAGE_NAME` удалён, поэтому `packages/engine/test/smoke.test.ts` заменяется на
проверку публичного API:

```ts
import { describe, expect, it } from 'vitest';
import * as engine from '../src/index';

describe('engine package', () => {
  it('экспортирует публичный API', () => {
    expect(typeof engine.scoreRoll).toBe('function');
    expect(typeof engine.createRng).toBe('function');
    expect(engine.FACES).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('не имеет доступа к DOM — window не определён', () => {
    expect('window' in globalThis).toBe(false);
  });
});
```

- [ ] **Step 7: Прогнать все проверки**

```bash
npm run lint && npm run typecheck && npm test
```

Expected: typecheck упадёт в `packages/app` — `App.tsx` всё ещё импортирует
`ENGINE_PACKAGE_NAME`. Это ожидаемо, чинится в следующем шаге.

- [ ] **Step 8: Временно починить `packages/app/src/App.tsx`**

```tsx
import { scoreRoll } from '@gm/engine';

export function App() {
  const demo = scoreRoll([
    { id: 'd0', face: 1 },
    { id: 'd1', face: 5 },
  ]);
  return (
    <main className="app">
      <h1>Панель ГМа</h1>
      <p data-testid="engine-name">очков: {demo.points}</p>
    </main>
  );
}
```

- [ ] **Step 9: Поправить smoke-тест app под новый текст**

`packages/app/test/smoke.test.tsx`:

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { App } from '../src/App';

describe('App', () => {
  it('рендерится и видит @gm/engine', () => {
    render(<App />);
    expect(screen.getByText('Панель ГМа')).toBeTruthy();
    expect(screen.getByTestId('engine-name').textContent).toBe('очков: 15');
  });
});
```

- [ ] **Step 10: Прогнать все проверки снова**

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Expected: всё зелёное.

- [ ] **Step 11: Commit**

```bash
git add packages/engine packages/app
git commit -m "feat(engine): scoreRoll — разбор броска на комбинации по канону"
```

---

### Task 9: Русские подписи комбинаций в app

**Files:**

- Create: `packages/app/src/widgets/comboLabels.ts`
- Test: `packages/app/test/comboLabels.test.ts`

Подписи — презентация, поэтому живут в `app`, а не в `engine`.

- [ ] **Step 1: Написать падающий тест `packages/app/test/comboLabels.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { COMBO_LABELS, comboTitle } from '../src/widgets/comboLabels';

describe('COMBO_LABELS', () => {
  it('покрывает все ключи комбинаций из engine', () => {
    expect(Object.keys(COMBO_LABELS).sort()).toEqual(
      ['bigStraight', 'fives', 'kare', 'ones', 'royal', 'set', 'smallStraight'].sort(),
    );
  });
});

describe('comboTitle', () => {
  it('Сет называет грань в родительном падеже', () => {
    expect(comboTitle('set', 3)).toBe('Сет троек');
    expect(comboTitle('set', 1)).toBe('Сет единиц');
    expect(comboTitle('set', 6)).toBe('Сет шестёрок');
  });

  it('Каре и Роял тоже называют грань', () => {
    expect(comboTitle('kare', 5)).toBe('Каре пятёрок');
    expect(comboTitle('royal', 1)).toBe('Роял единиц');
  });

  it('стриты и одиночные не зависят от грани', () => {
    expect(comboTitle('smallStraight', 1)).toBe('Малый стрит');
    expect(comboTitle('bigStraight', 2)).toBe('Большой стрит');
    expect(comboTitle('ones', 1)).toBe('Единицы');
    expect(comboTitle('fives', 5)).toBe('Пятёрки');
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модуля `../src/widgets/comboLabels`.

- [ ] **Step 3: Реализовать `packages/app/src/widgets/comboLabels.ts`**

```ts
import type { ComboKey, Face } from '@gm/engine';

export const COMBO_LABELS: Record<ComboKey, string> = {
  royal: 'Роял',
  kare: 'Каре',
  set: 'Сет',
  smallStraight: 'Малый стрит',
  bigStraight: 'Большой стрит',
  ones: 'Единицы',
  fives: 'Пятёрки',
};

const FACE_GENITIVE: Record<Face, string> = {
  1: 'единиц',
  2: 'двоек',
  3: 'троек',
  4: 'четверок',
  5: 'пятёрок',
  6: 'шестёрок',
};

export function comboTitle(key: ComboKey, face: Face): string {
  if (key === 'set' || key === 'kare' || key === 'royal') {
    return `${COMBO_LABELS[key]} ${FACE_GENITIVE[face]}`;
  }
  return COMBO_LABELS[key];
}
```

- [ ] **Step 4: Запустить тест**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/app/src/widgets/comboLabels.ts packages/app/test/comboLabels.test.ts
git commit -m "feat(app): русские подписи комбинаций"
```

---

### Task 10: Хук `useDiceTable` — локальное состояние стола

**Files:**

- Create: `packages/app/src/hooks/useDiceTable.ts`
- Test: `packages/app/test/useDiceTable.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/app/test/useDiceTable.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { DICE_COUNT, useDiceTable } from '../src/hooks/useDiceTable';

describe('useDiceTable', () => {
  it('стартует с пятью непобросанными костями и нулём очков', () => {
    const { result } = renderHook(() => useDiceTable(1));
    expect(result.current.faces).toEqual([null, null, null, null, null]);
    expect(result.current.score.points).toBe(0);
    expect(result.current.score.breakdown).toEqual([]);
    expect(DICE_COUNT).toBe(5);
  });

  it('cycleFace прокручивает грань 1..6 и обратно в null', () => {
    const { result } = renderHook(() => useDiceTable(1));
    for (const expected of [1, 2, 3, 4, 5, 6, null]) {
      act(() => {
        result.current.cycleFace(0);
      });
      expect(result.current.faces[0]).toBe(expected);
    }
  });

  it('setFace выставляет конкретную грань', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.setFace(2, 5);
    });
    expect(result.current.faces[2]).toBe(5);
  });

  it('setFace(null) сбрасывает одну кость', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.setFace(0, 3);
      result.current.setFace(0, null);
    });
    expect(result.current.faces[0]).toBe(null);
  });

  it('считает очки по выставленным граням', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.setFace(0, 1);
      result.current.setFace(1, 1);
      result.current.setFace(2, 1);
      result.current.setFace(3, 5);
      result.current.setFace(4, 5);
    });
    expect(result.current.score.points).toBe(110);
    expect(result.current.score.breakdown.map((combo) => combo.key)).toEqual(['set', 'fives']);
    expect(result.current.scoringCount).toBe(5);
    expect(result.current.nonScoringCount).toBe(0);
  });

  it('неполный стол: незачётные кости попадают в nonScoringCount', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.setFace(0, 1);
      result.current.setFace(1, 3);
    });
    expect(result.current.score.points).toBe(10);
    expect(result.current.scoringCount).toBe(1);
    expect(result.current.nonScoringCount).toBe(1);
    expect(result.current.rolledCount).toBe(2);
  });

  it('reset очищает стол, но оставляет сид', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.roll();
      result.current.reset();
    });
    expect(result.current.faces).toEqual([null, null, null, null, null]);
    expect(result.current.seed).toBe(1);
  });

  it('roll в виртуальном режиме заполняет все 5 костей', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.roll();
    });
    expect(result.current.rolledCount).toBe(5);
    for (const face of result.current.faces) {
      expect(face).not.toBe(null);
    }
  });

  it('roll детерминирован по сиду: одинаковый сид даёт одинаковый результат', () => {
    const a = renderHook(() => useDiceTable(12345));
    const b = renderHook(() => useDiceTable(12345));
    act(() => {
      a.result.current.roll();
    });
    act(() => {
      b.result.current.roll();
    });
    expect(a.result.current.faces).toEqual(b.result.current.faces);
  });

  it('roll с разными сидами даёт разные результаты', () => {
    const a = renderHook(() => useDiceTable(1));
    const b = renderHook(() => useDiceTable(2));
    act(() => {
      a.result.current.roll();
    });
    act(() => {
      b.result.current.roll();
    });
    expect(a.result.current.faces).not.toEqual(b.result.current.faces);
  });

  it('два последовательных roll не повторяются и продвигают rngState', () => {
    const { result } = renderHook(() => useDiceTable(7));
    act(() => {
      result.current.roll();
    });
    const first = [...result.current.faces];
    const stateAfterFirst = result.current.rngState;
    act(() => {
      result.current.roll();
    });
    expect(result.current.faces).not.toEqual(first);
    expect(result.current.rngState).not.toBe(stateAfterFirst);
  });

  it('setSeed сбрасывает генератор на новое начальное состояние', () => {
    const { result } = renderHook(() => useDiceTable(1));
    act(() => {
      result.current.roll();
    });
    act(() => {
      result.current.setSeed(500);
    });
    expect(result.current.seed).toBe(500);
    const { result: fresh } = renderHook(() => useDiceTable(500));
    act(() => {
      result.current.roll();
      fresh.current.roll();
    });
    expect(result.current.faces).toEqual(fresh.current.faces);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модуля `../src/hooks/useDiceTable`.

- [ ] **Step 3: Реализовать `packages/app/src/hooks/useDiceTable.ts`**

```ts
import { useCallback, useMemo, useRef, useState } from 'react';
import { createRng, FACES, scoreRoll, type Face, type Rng, type RollScore } from '@gm/engine';

export const DICE_COUNT = 5;

export type Faces = (Face | null)[];

export type DiceTableState = {
  faces: Faces;
  seed: number;
  rngState: number;
  score: RollScore;
  /** сколько костей сейчас имеют грань (побросаны или выставлены вручную) */
  rolledCount: number;
  scoringCount: number;
  nonScoringCount: number;
  setFace(index: number, face: Face | null): void;
  cycleFace(index: number): void;
  roll(): void;
  reset(): void;
  setSeed(seed: number): void;
};

function emptyFaces(): Faces {
  return Array.from({ length: DICE_COUNT }, () => null);
}

function nextFace(face: Face | null): Face | null {
  if (face === null) {
    return 1;
  }
  const index = FACES.indexOf(face);
  const next = FACES[index + 1];
  return next ?? null;
}

/**
 * Локальное состояние стола для среза 2.
 * В срезе 3 заменяется на RunState + reducer в packages/engine.
 */
export function useDiceTable(initialSeed = 1): DiceTableState {
  const [faces, setFaces] = useState<Faces>(emptyFaces);
  const [seed, setSeedState] = useState<number>(initialSeed);
  const rngRef = useRef<Rng | null>(null);
  const [rngState, setRngState] = useState<number>(seed);

  const getRng = useCallback((): Rng => {
    if (rngRef.current === null) {
      rngRef.current = createRng(seed);
    }
    return rngRef.current;
  }, [seed]);

  const setFace = useCallback((index: number, face: Face | null): void => {
    setFaces((previous) => previous.map((value, i) => (i === index ? face : value)));
  }, []);

  const cycleFace = useCallback((index: number): void => {
    setFaces((previous) => previous.map((value, i) => (i === index ? nextFace(value) : value)));
  }, []);

  const roll = useCallback((): void => {
    const rng = getRng();
    const rolled: Faces = Array.from({ length: DICE_COUNT }, () => rng.rollDie());
    setFaces(rolled);
    setRngState(rng.state());
  }, [getRng]);

  const reset = useCallback((): void => {
    setFaces(emptyFaces());
  }, []);

  const setSeed = useCallback((nextSeed: number): void => {
    rngRef.current = createRng(nextSeed);
    setSeedState(nextSeed);
    setRngState(rngRef.current.state());
  }, []);

  const score = useMemo<RollScore>(() => {
    const scoreable = faces
      .map((face, index) => ({ face, id: `d${index}` }))
      .filter((die): die is { face: Face; id: string } => die.face !== null);
    return scoreRoll(scoreable);
  }, [faces]);

  const scoringSet = useMemo(() => new Set(score.scoring), [score.scoring]);
  const rolledIds = useMemo(
    () =>
      faces
        .map((face, index) => ({ face, id: `d${index}` }))
        .filter((die) => die.face !== null)
        .map((die) => die.id),
    [faces],
  );

  return {
    faces,
    seed,
    rngState,
    score,
    rolledCount: rolledIds.length,
    scoringCount: rolledIds.filter((id) => scoringSet.has(id)).length,
    nonScoringCount: rolledIds.filter((id) => !scoringSet.has(id)).length,
    setFace,
    cycleFace,
    roll,
    reset,
    setSeed,
  };
}
```

- [ ] **Step 4: Запустить тест**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

Если тест «два последовательных roll не повторяются» падает — значит для сида 7 первые два
броска совпали. Это маловероятно, но если случилось, поменяй сид в тесте на 777, а не
ослабляй утверждение.

- [ ] **Step 5: Проверить линтер (правила react-hooks)**

Run: `npm run lint`
Expected: без ошибок.

- [ ] **Step 6: Commit**

```bash
git add packages/app/src/hooks packages/app/test/useDiceTable.test.ts
git commit -m "feat(app): useDiceTable — локальное состояние стола, ручной ввод и seeded-бросок"
```

---

### Task 11: Виджет `Die` — одна кость

**Files:**

- Create: `packages/app/src/widgets/Die.tsx`
- Create: `packages/app/src/widgets/Die.css`
- Test: `packages/app/test/Die.test.tsx`

Главное требование из дизайна §5.1: **число на грани всегда главный элемент**. В срезе 2
реализованы состояния «не побросана», «зачётная», «незачётная», «выбранная», «скрыта
(Пустыня)». Бейджи зачарований и типов кубиков добавляются в срезах 5 и 7.

- [ ] **Step 1: Написать падающий тест `packages/app/test/Die.test.tsx`**

```tsx
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Die } from '../src/widgets/Die';

describe('Die', () => {
  it('показывает грань крупно', () => {
    render(<Die index={0} face={5} />);
    expect(screen.getByTestId('die-0').textContent).toContain('5');
  });

  it('зачётная кость получает модификатор scoring', () => {
    render(<Die index={0} face={1} scoring />);
    expect(screen.getByTestId('die-0').className).toContain('die--scoring');
  });

  it('незачётная кость не получает модификатор scoring', () => {
    render(<Die index={0} face={3} />);
    expect(screen.getByTestId('die-0').className).not.toContain('die--scoring');
  });

  it('непобросанная кость показывает прочерк', () => {
    render(<Die index={2} face={null} />);
    expect(screen.getByTestId('die-2').textContent).toContain('—');
    expect(screen.getByTestId('die-2').className).toContain('die--empty');
  });

  it('скрытая грань (Пустыня) не показывает число, но показывает знак вопроса', () => {
    render(<Die index={0} face={5} hidden />);
    const element = screen.getByTestId('die-0');
    expect(element.textContent).toContain('?');
    expect(element.textContent).not.toContain('5');
    expect(element.className).toContain('die--hidden');
  });

  it('выбранная кость помечается для ввода с клавиатуры', () => {
    render(<Die index={1} face={2} selected />);
    expect(screen.getByTestId('die-1').className).toContain('die--selected');
  });

  it('клик вызывает onCycle', async () => {
    const onCycle = vi.fn();
    const user = userEvent.setup();
    render(<Die index={0} face={1} onCycle={onCycle} />);
    await user.click(screen.getByTestId('die-0'));
    expect(onCycle).toHaveBeenCalledTimes(1);
  });

  it('без onCycle клик не падает', async () => {
    const user = userEvent.setup();
    render(<Die index={0} face={1} />);
    await user.click(screen.getByTestId('die-0'));
    expect(screen.getByTestId('die-0')).toBeTruthy();
  });

  it('имя для скринридера содержит номер кости и грань', () => {
    render(<Die index={3} face={6} />);
    expect(screen.getByTestId('die-3').getAttribute('aria-label')).toBe('Кость 4, грань 6');
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модуля `../src/widgets/Die`.

- [ ] **Step 3: Реализовать `packages/app/src/widgets/Die.tsx`**

```tsx
import type { Face } from '@gm/engine';
import './Die.css';

export type DieProps = {
  /** порядковый номер кости на столе, 0..4 */
  index: number;
  face: Face | null;
  /** грань зачётная (отложена) */
  scoring?: boolean;
  /** грань скрыта песчаной бурей (локация Пустыня) */
  hidden?: boolean;
  /** кость выбрана для ввода с клавиатуры */
  selected?: boolean;
  /** undefined в виртуальном режиме: клик по кости отключён */
  onCycle?: (() => void) | undefined;
};

function describeFace(face: Face | null, hidden: boolean): string {
  if (hidden) {
    return 'грань скрыта';
  }
  if (face === null) {
    return 'не брошена';
  }
  return `грань ${face}`;
}

export function Die({
  index,
  face,
  scoring = false,
  hidden = false,
  selected = false,
  onCycle,
}: DieProps) {
  const classes = ['die'];
  if (face === null) {
    classes.push('die--empty');
  } else if (hidden) {
    classes.push('die--hidden');
  } else if (scoring) {
    classes.push('die--scoring');
  }
  if (selected) {
    classes.push('die--selected');
  }

  const shown = hidden && face !== null ? '?' : (face ?? '—');

  return (
    <button
      type="button"
      data-testid={`die-${index}`}
      className={classes.join(' ')}
      aria-label={`Кость ${index + 1}, ${describeFace(face, hidden)}`}
      onClick={onCycle}
    >
      <span className="die__face">{shown}</span>
    </button>
  );
}
```

- [ ] **Step 4: Реализовать `packages/app/src/widgets/Die.css`**

Число всегда крупное и в центре, зачётность — цветом тела и рамкой (дизайн §5.1).

```css
.die {
  position: relative;
  width: 74px;
  height: 74px;
  border: none;
  border-radius: 12px;
  background: #2b3444;
  color: #9fb0c6;
  cursor: pointer;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 0 0 3px transparent;
  transition: box-shadow 0.12s ease;
}

.die__face {
  font-size: 42px;
  font-weight: 900;
  line-height: 1;
}

.die--empty {
  background: #1a1f2b;
  color: #4a5568;
}

.die--scoring {
  background: #f2f5fa;
  color: #1a1f2b;
  box-shadow: 0 0 0 3px var(--gold, #e8c07d);
}

.die--hidden {
  background: #3a3527;
  color: #8a8168;
}

.die--selected {
  box-shadow: 0 0 0 3px #4ba3d8;
}

.die:hover {
  filter: brightness(1.12);
}

.die:focus-visible {
  outline: 2px solid #4ba3d8;
  outline-offset: 2px;
}
```

- [ ] **Step 5: Запустить тест**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/app/src/widgets/Die.tsx packages/app/src/widgets/Die.css packages/app/test/Die.test.tsx
git commit -m "feat(app): виджет Die — число всегда крупно, зачётность рамкой"
```

---

### Task 12: Виджет `ComboBreakdown` — разбивка очков

**Files:**

- Create: `packages/app/src/widgets/ComboBreakdown.tsx`
- Create: `packages/app/src/widgets/ComboBreakdown.css`
- Test: `packages/app/test/ComboBreakdown.test.tsx`

- [ ] **Step 1: Написать падающий тест `packages/app/test/ComboBreakdown.test.tsx`**

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ComboInstance } from '@gm/engine';
import { ComboBreakdown } from '../src/widgets/ComboBreakdown';

const setOfOnes: ComboInstance = {
  key: 'set',
  face: 1,
  dice: ['d0', 'd1', 'd2'],
  points: 100,
};
const fives: ComboInstance = { key: 'fives', face: 5, dice: ['d3', 'd4'], points: 10 };

describe('ComboBreakdown', () => {
  it('показывает каждую комбинацию и её очки', () => {
    render(<ComboBreakdown breakdown={[setOfOnes, fives]} total={110} />);
    expect(screen.getByText('Сет единиц')).toBeTruthy();
    expect(screen.getByText('100')).toBeTruthy();
    expect(screen.getByText('Пятёрки')).toBeTruthy();
    expect(screen.getByText('10')).toBeTruthy();
  });

  it('показывает итог', () => {
    render(<ComboBreakdown breakdown={[setOfOnes, fives]} total={110} />);
    expect(screen.getByTestId('total').textContent).toBe('110');
  });

  it('показывает количество костей в комбинации', () => {
    render(<ComboBreakdown breakdown={[setOfOnes]} total={100} />);
    expect(screen.getByTestId('combo-0-dice').textContent).toBe('3 кости');
  });

  it('пустая разбивка показывает подсказку вместо списка', () => {
    render(<ComboBreakdown breakdown={[]} total={0} />);
    expect(screen.getByTestId('breakdown-empty').textContent).toContain('Зачётных комбинаций нет');
    expect(screen.getByTestId('total').textContent).toBe('0');
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модуля `../src/widgets/ComboBreakdown`.

- [ ] **Step 3: Реализовать `packages/app/src/widgets/ComboBreakdown.tsx`**

```tsx
import type { ComboInstance } from '@gm/engine';
import { comboTitle } from './comboLabels';
import './ComboBreakdown.css';

export type ComboBreakdownProps = {
  breakdown: ComboInstance[];
  total: number;
};

function diceWord(count: number): string {
  if (count % 10 === 1 && count % 100 !== 11) {
    return 'кость';
  }
  if (count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 12 || count % 100 > 14)) {
    return 'кости';
  }
  return 'костей';
}

export function ComboBreakdown({ breakdown, total }: ComboBreakdownProps) {
  return (
    <div className="breakdown">
      {breakdown.length === 0 ? (
        <p className="breakdown__empty" data-testid="breakdown-empty">
          Зачётных комбинаций нет — бросок сгорает
        </p>
      ) : (
        <ul className="breakdown__list">
          {breakdown.map((combo, index) => (
            <li className="breakdown__row" key={`${combo.key}-${index}`}>
              <span className="breakdown__name">{comboTitle(combo.key, combo.face)}</span>
              <span className="breakdown__dice" data-testid={`combo-${index}-dice`}>
                {combo.dice.length} {diceWord(combo.dice.length)}
              </span>
              <span className="breakdown__points">{combo.points}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="breakdown__total-row">
        <span className="breakdown__total-label">Итого</span>
        <span className="breakdown__total" data-testid="total">
          {total}
        </span>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Реализовать `packages/app/src/widgets/ComboBreakdown.css`**

```css
.breakdown {
  background: var(--panel-alt, #1a1f2b);
  border-radius: 8px;
  padding: 10px 12px;
}

.breakdown__empty {
  margin: 0;
  color: var(--text-mute, #6c7a8f);
  font-size: 13px;
}

.breakdown__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.breakdown__row {
  display: grid;
  grid-template-columns: 1fr auto auto;
  gap: 12px;
  align-items: baseline;
  font-size: 13px;
  color: var(--text-dim, #8fa3bf);
}

.breakdown__name {
  color: var(--text, #dfe7f2);
  font-weight: 600;
}

.breakdown__dice {
  color: var(--text-mute, #6c7a8f);
  font-size: 11px;
}

.breakdown__points {
  color: var(--gold, #e8c07d);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.breakdown__total-row {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border, #2b3444);
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}

.breakdown__total-label {
  color: var(--text-mute, #6c7a8f);
  font-size: 11px;
  letter-spacing: 1px;
  text-transform: uppercase;
}

.breakdown__total {
  font-size: 32px;
  font-weight: 900;
  color: var(--gold, #e8c07d);
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
```

- [ ] **Step 5: Запустить тест**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/app/src/widgets/ComboBreakdown.tsx packages/app/src/widgets/ComboBreakdown.css packages/app/test/ComboBreakdown.test.tsx
git commit -m "feat(app): ComboBreakdown — разбивка очков по комбинациям"
```

---

### Task 13: Экран стола — `DiceTable`, `App`, стили

**Files:**

- Create: `packages/app/src/panels/DiceTable.tsx`
- Create: `packages/app/src/panels/DiceTable.css`
- Modify: `packages/app/src/App.tsx`
- Modify: `packages/app/src/styles.css`
- Delete: `packages/app/test/smoke.test.tsx`
- Test: `packages/app/test/App.test.tsx`

- [ ] **Step 1: Написать падающий тест `packages/app/test/App.test.tsx`**

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App';

const diceRow = () => screen.getByTestId('dice-row');

function readFaces(): (string | null)[] {
  return Array.from(
    { length: 5 },
    (_unused, index) => screen.getByTestId(`die-${index}`).textContent,
  );
}

async function switchToVirtualAndRoll(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByTestId('mode-virtual'));
  await user.click(screen.getByTestId('roll-button'));
}

describe('App — режим живых кубиков', () => {
  it('показывает 5 непобросанных костей', () => {
    render(<App />);
    expect(within(diceRow()).getAllByRole('button')).toHaveLength(5);
    expect(screen.getByTestId('total').textContent).toBe('0');
  });

  it('клик по кости прокручивает её грань', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByTestId('die-0'));
    expect(screen.getByTestId('die-0').textContent).toContain('1');
    await user.click(screen.getByTestId('die-0'));
    expect(screen.getByTestId('die-0').textContent).toContain('2');
    expect(screen.getByTestId('total').textContent).toBe('0');
  });

  it('выставленные вручную 1 1 1 5 5 дают Сет единиц и 110 очков', async () => {
    const user = userEvent.setup();
    render(<App />);
    for (const [index, clicks] of [
      [0, 1],
      [1, 1],
      [2, 1],
      [3, 5],
      [4, 5],
    ] as const) {
      for (let i = 0; i < clicks; i += 1) {
        await user.click(screen.getByTestId(`die-${index}`));
      }
    }
    expect(screen.getByTestId('total').textContent).toBe('110');
    expect(screen.getByText('Сет единиц')).toBeTruthy();
    expect(screen.getByText('Пятёрки')).toBeTruthy();
    expect(screen.getByTestId('scoring-count').textContent).toBe('5');
    expect(screen.getByTestId('non-scoring-count').textContent).toBe('0');
  });

  it('кнопка СБРОС очищает стол', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByTestId('die-0'));
    expect(screen.getByTestId('total').textContent).toBe('10');
    await user.click(screen.getByTestId('reset-button'));
    expect(screen.getByTestId('total').textContent).toBe('0');
    expect(screen.getByTestId('die-0').className).toContain('die--empty');
  });

  it('в режиме живых кубиков нет кнопки БРОСОК', () => {
    render(<App />);
    expect(screen.queryByTestId('roll-button')).toBe(null);
  });
});

describe('App — режим виртуальных кубиков', () => {
  it('кнопка БРОСОК заполняет все 5 костей', async () => {
    const user = userEvent.setup();
    render(<App />);
    await switchToVirtualAndRoll(user);
    expect(screen.getByTestId('rolled-count').textContent).toBe('5 / 5');
    for (let index = 0; index < 5; index += 1) {
      expect(screen.getByTestId(`die-${index}`).className).not.toContain('die--empty');
    }
  });

  it('бросок детерминирован по сиду', async () => {
    const user = userEvent.setup();
    const first = render(<App />);
    await switchToVirtualAndRoll(user);
    const firstFaces = readFaces();
    first.unmount();

    render(<App />);
    await switchToVirtualAndRoll(user);
    expect(readFaces()).toEqual(firstFaces);
  });

  it('смена сида меняет результат броска', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByTestId('mode-virtual'));
    const seedInput = screen.getByTestId('seed-input');
    await user.clear(seedInput);
    await user.type(seedInput, '987654');
    await user.click(screen.getByTestId('roll-button'));
    expect(readFaces().join('')).toMatch(/^[1-6]{5}$/);
    expect(screen.getByTestId('seed-input').getAttribute('value')).toBe('987654');
  });

  it('ввод сида с клавиатуры не меняет грани на костях', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByTestId('mode-virtual'));
    const beforeRoll = readFaces();
    await user.type(screen.getByTestId('seed-input'), '42');
    expect(readFaces()).toEqual(beforeRoll);
  });
});

describe('App — клавиатура', () => {
  it('клавиши 1..6 выставляют грань на выбранной кости', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByTestId('die-2'));
    await user.keyboard('6');
    expect(screen.getByTestId('die-2').textContent).toContain('6');
  });

  it('клавиша 0 сбрасывает выбранную кость', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByTestId('die-2'));
    await user.keyboard('6');
    await user.keyboard('0');
    expect(screen.getByTestId('die-2').className).toContain('die--empty');
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет `dice-row`, `roll-button` и т.д.

- [ ] **Step 3: Реализовать `packages/app/src/panels/DiceTable.tsx`**

```tsx
import { Die } from '../widgets/Die';
import type { DiceTableState } from '../hooks/useDiceTable';
import './DiceTable.css';

export type DiceTableProps = {
  table: DiceTableState;
  mode: 'physical' | 'virtual';
  selectedIndex: number;
  onSelect(index: number): void;
};

export function DiceTable({ table, mode, selectedIndex, onSelect }: DiceTableProps) {
  const scoringSet = new Set(table.score.scoring);
  const interactive = mode === 'physical';

  return (
    <div className="dice-table">
      <div className="dice-row" data-testid="dice-row">
        {table.faces.map((face, index) => (
          <div className="dice-cell" key={`cell-${index}`}>
            <Die
              index={index}
              face={face}
              scoring={face !== null && scoringSet.has(`d${index}`)}
              selected={index === selectedIndex}
              onCycle={
                interactive
                  ? () => {
                      onSelect(index);
                      table.cycleFace(index);
                    }
                  : undefined
              }
            />
          </div>
        ))}
      </div>
      <p className="dice-hint">
        {interactive
          ? 'Клик по кости прокручивает грань. Выбери кость и нажми 1–6, чтобы выставить точно. 0 — сбросить кость.'
          : 'Виртуальный режим: грани приходят из seeded-генератора. Клик по кости отключён.'}
      </p>
    </div>
  );
}
```

- [ ] **Step 4: Реализовать `packages/app/src/panels/DiceTable.css`**

```css
.dice-table {
  background: var(--panel, #151a24);
  border-radius: 10px;
  padding: 18px;
}

.dice-row {
  display: flex;
  gap: 14px;
  justify-content: center;
  flex-wrap: wrap;
}

.dice-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.dice-hint {
  margin: 14px 0 0;
  text-align: center;
  color: var(--text-mute, #6c7a8f);
  font-size: 11px;
}
```

- [ ] **Step 5: Переписать `packages/app/src/App.tsx`**

```tsx
import { useCallback, useEffect, useState } from 'react';
import type { Face } from '@gm/engine';
import { ComboBreakdown } from './widgets/ComboBreakdown';
import { DiceTable } from './panels/DiceTable';
import { DICE_COUNT, useDiceTable } from './hooks/useDiceTable';

const DEFAULT_SEED = 1;
const FACE_KEYS: Record<string, Face | null> = {
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '0': null,
};

export function App() {
  const [mode, setMode] = useState<'physical' | 'virtual'>('physical');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const table = useDiceTable(DEFAULT_SEED);
  const { setFace } = table;

  const handleKey = useCallback(
    (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      const face = FACE_KEYS[event.key];
      if (face === undefined) {
        return;
      }
      event.preventDefault();
      setFace(selectedIndex, face);
    },
    [selectedIndex, setFace],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
    };
  }, [handleKey]);

  const onSeedChange = (value: string): void => {
    const parsed = Number.parseInt(value, 10);
    table.setSeed(Number.isNaN(parsed) ? 0 : parsed);
  };

  return (
    <main className="app">
      <header className="topbar">
        <h1 className="topbar__title">Панель ГМа</h1>
        <div className="topbar__modes" role="group" aria-label="Режим кубиков">
          <button
            type="button"
            data-testid="mode-physical"
            className={mode === 'physical' ? 'mode mode--active' : 'mode'}
            onClick={() => {
              setMode('physical');
            }}
          >
            Живые кубики
          </button>
          <button
            type="button"
            data-testid="mode-virtual"
            className={mode === 'virtual' ? 'mode mode--active' : 'mode'}
            onClick={() => {
              setMode('virtual');
            }}
          >
            Виртуальные
          </button>
        </div>
        <label className="topbar__seed">
          сид
          <input
            data-testid="seed-input"
            className="seed-input"
            type="number"
            value={table.seed}
            onChange={(event) => {
              onSeedChange(event.target.value);
            }}
          />
        </label>
        <div className="topbar__actions">
          {mode === 'virtual' ? (
            <button type="button" data-testid="roll-button" className="action" onClick={table.roll}>
              БРОСОК
            </button>
          ) : null}
          <button
            type="button"
            data-testid="reset-button"
            className="action action--ghost"
            onClick={table.reset}
          >
            СБРОС
          </button>
        </div>
      </header>

      <section className="stage">
        <DiceTable
          table={table}
          mode={mode}
          selectedIndex={selectedIndex}
          onSelect={setSelectedIndex}
        />
        <aside className="side">
          <ComboBreakdown breakdown={table.score.breakdown} total={table.score.points} />
          <dl className="counters">
            <div className="counters__row">
              <dt>побросано</dt>
              <dd data-testid="rolled-count">
                {table.rolledCount} / {DICE_COUNT}
              </dd>
            </div>
            <div className="counters__row">
              <dt>зачётных</dt>
              <dd data-testid="scoring-count">{table.scoringCount}</dd>
            </div>
            <div className="counters__row">
              <dt>незачётных</dt>
              <dd data-testid="non-scoring-count">{table.nonScoringCount}</dd>
            </div>
          </dl>
          <p className="note">
            Машина хода, банк и урон появятся в срезе 3. Сейчас панель работает как калькулятор
            комбинаций.
          </p>
        </aside>
      </section>
    </main>
  );
}
```

- [ ] **Step 6: Дописать стили в `packages/app/src/styles.css`**

Добавить в конец файла:

```css
.topbar {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  background: var(--panel-alt);
  border-radius: 8px;
  padding: 8px 12px;
}

.topbar__title {
  margin: 0;
  font-size: 15px;
  color: var(--gold);
  letter-spacing: 0.5px;
}

.topbar__modes {
  display: flex;
  gap: 6px;
}

.mode {
  background: var(--panel);
  color: var(--text-dim);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12px;
  cursor: pointer;
}

.mode--active {
  color: #0e1116;
  background: var(--gold);
  border-color: var(--gold);
  font-weight: 700;
}

.topbar__seed {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-mute);
  font-size: 11px;
}

.seed-input {
  width: 90px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text);
  padding: 5px 8px;
  font-size: 12px;
}

.topbar__actions {
  margin-left: auto;
  display: flex;
  gap: 8px;
}

.action {
  background: #2f6b3a;
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 9px 20px;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
}

.action--ghost {
  background: var(--panel);
  color: var(--text-dim);
  border: 1px solid var(--border);
}

.action:hover {
  filter: brightness(1.15);
}

.stage {
  display: grid;
  grid-template-columns: 1fr 320px;
  gap: 12px;
  margin-top: 12px;
}

.side {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.counters {
  margin: 0;
  background: var(--panel);
  border-radius: 8px;
  padding: 10px 12px;
}

.counters__row {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-dim);
  padding: 3px 0;
}

.counters__row dt {
  color: var(--text-mute);
}

.counters__row dd {
  margin: 0;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.note {
  margin: 0;
  color: var(--text-mute);
  font-size: 11px;
  line-height: 1.5;
}

@media (max-width: 1100px) {
  .stage {
    grid-template-columns: 1fr;
  }
}
```

- [ ] **Step 7: Удалить устаревший smoke-тест**

`packages/app/test/smoke.test.tsx` проверял заглушку `App`, которой больше нет:

```bash
git rm packages/app/test/smoke.test.tsx
```

- [ ] **Step 8: Запустить тесты**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

Если падает тест «выставленные вручную 1 1 1 5 5» — проверь, что клик по кости в режиме
`physical` вызывает и `onSelect`, и `cycleFace`, и что после клика кость остаётся
выбранной (иначе последующие нажатия клавиш уйдут в другую кость).

- [ ] **Step 9: Прогнать полный набор проверок**

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

Expected: всё зелёное.

- [ ] **Step 10: Commit**

```bash
git add -A packages/app
git commit -m "feat(app): экран стола — ввод живых граней, seeded-бросок, разбивка очков"
```

---

### Task 14: Ручная проверка на dev-сервере

**Files:** не меняются — только проверка.

- [ ] **Step 1: Поднять dev-сервер**

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm use
npm run dev
```

Expected: `VITE ready` и адрес `http://localhost:5173/`.

- [ ] **Step 2: Пройти чек-лист руками в браузере**

1. Режим «Живые кубики» активен по умолчанию, кнопки БРОСОК нет.
2. Клик по первой кости даёт 1, второй клик — 2, …, шестой — 6, седьмой — прочерк.
3. Выставить `1 1 1 5 5`: в разбивке «Сет единиц 100» и «Пятёрки 10», итого 110,
   зачётных 5, незачётных 0.
4. Выставить `2 3 4 6 6`: разбивка пуста, подсказка «Зачётных комбинаций нет — бросок
   сгорает», итого 0, зачётных 0, незачётных 5.
5. Выставить `1 2 3 4 5`: «Малый стрит 125».
6. Кликнуть кость 3, нажать `6` — на кости 6; нажать `0` — прочерк.
7. СБРОС очищает все кости.
8. Переключить на «Виртуальные»: появилась кнопка БРОСОК, клики по костям не меняют
   грани. БРОСОК заполняет все 5 костей.
9. С тем же сидом перезагрузить страницу и нажать БРОСОК — результат тот же.
10. Сменить сид на `987654`, нажать БРОСОК — результат другой.
11. Зачётные кости подсвечены светлым телом и золотой рамкой, незачётные тёмные.
12. Число на кости всегда крупное и читаемое, рамка его не перекрывает. Бейджей
    зачарований и типов кубиков в срезе 2 нет — они появятся в срезах 5 и 7.
13. Ввод сида с клавиатуры не меняет грани на костях (обработчик игнорирует события из
    полей ввода).

- [ ] **Step 3: Остановить dev-сервер**

`Ctrl+C` в терминале.

- [ ] **Step 4: Финальные проверки и commit (если вносились правки)**

```bash
npm run lint && npm run typecheck && npm test && npm run build
git status --short
```

Expected: всё зелёное. Если `git status` пустой — коммитить нечего, задача завершена.
Если правки были:

```bash
git add -A && git commit -m "fix(app): правки по ручной проверке стола"
```

---

## Самопроверка плана

**Покрытие спеки.** Срез 1 (каркас) закрыт Tasks 1–5. Срез 2 (дайсовое ядро + минимальный
стол) закрыт Tasks 6–14. Остальные 7 срезов спеки намеренно вынесены в отдельные планы:
каждый из них меняет `RunState` и reducer, поэтому их нельзя планировать до того, как
появится контракт из среза 3.

**Соответствие `docs/RULES.md`:** таблицы очков (§1) → Task 6; алгоритм разбивки (§1) →
Task 8; шкалы прокачки (§7) → `UPGRADE_MULTIPLIERS` и `upgradeMultiplier` в Task 6
(применяться начнут в срезе 3); отрисовка кости «число всегда главное» (дизайн §5.1) →
Task 11.

**Проверки.** Обязательный минимум `lint` + `typecheck` + `test` прогоняется в Tasks 5, 8,
13 и 14. `build` — в Tasks 4, 8, 13.

---

## Что делает следующий план (срез 3)

Чтобы было понятно, куда мы идём, но **не реализовывать в этом плане**:

- `engine/src/types/run.ts` — `RunState`, `Character`, `TableState`, `BattleState`
- `engine/src/actions.ts` — замкнутый union действий
- `engine/src/reducer.ts` — чистый reducer `(state, action) → { state, events }`
- `engine/src/rules/turn.ts` — машина хода: обязательства, Дубль, точка выбора, сгорание,
  подтверждение хода
- `engine/src/rules/damage.ts` — `computeDamage` с фиксированным порядком множителей
- `engine/src/rules/combat.ts` — HP, инициатива, атака врага, смерть партии
- `app/src/store` — zustand + persist + undo/redo
- панели партии, врага, карты забега, журнала; раскладка A целиком
