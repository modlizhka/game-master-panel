# Web Stack — Current Best Practices

Last verified: 2026-11-16 | Пины: VERSION.md

Практики, отличающиеся от тренировочных данных (~май 2025), и проектные
инварианты (AGENTS.md, ADR-0001…0005). Проектные инварианты приоритетнее
общих практик стека.

## TypeScript 7

- Конфиг нового пакета: `strict` уже включён по умолчанию; явно задавать
  `rootDir`, `module: "esnext"`, `moduleResolution: "bundler"` и `types`
  (дефолт `[]` — глобальные типы не подтягиваются сами).
- Typecheck — `tsc --noEmit` (нативный, ~10x быстрее 5.x); для монорепозитория
  project references + `tsc -b` (`--builders` управляет параллелизмом).
- Не полагаться на программный API `typescript` в скриптах до 7.1; при
  необходимости — side-by-side `@typescript/typescript6`.
- Фиксировать одинаковое число `--checkers` во всех средах (редкие
  order-dependent результаты при разных значениях).

```jsonc
// tsconfig.json пакета (пример для Vite-приложения)
{
  "compilerOptions": {
    "target": "es2023",
    "module": "esnext",
    "moduleResolution": "bundler",
    "rootDir": "./src",
    "types": ["vite/client"],
    "strict": true,
    "noEmit": true,
    "verbatimModuleSyntax": true
  },
  "include": ["src"]
}
```

## Vite 8

- Конфиг — `defineConfig` из `vite`; React — `@vitejs/plugin-react` 6.x
  (Oxc React Refresh, без Babel).
- Опции бандлера — `build.rolldownOptions`; code splitting — `codeSplitting`,
  не `manualChunks`.
- CJS-зависимости: проверять `default`-импорты по единым правилам interop
  (см. breaking-changes); ESM-пакеты предпочтительны.
- Dev-сервер и сборка используют один бандлер (Rolldown) — расхождения
  «dev работает, build сломан» меньше, но CJS-семантика едина в обоих режимах.
- `define` не разделяет ссылки на объекты: каждое вхождение получает свою
  копию — не передавать через `define` изменяемые общие объекты.

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    // rolldownOptions вместо rollupOptions
    rolldownOptions: {
      output: { /* codeSplitting при необходимости */ },
    },
  },
})
```

## React 19.3 + Zustand 5

- Функциональные компоненты; `ref` — обычный prop (без `forwardRef`).
- Состояние приложения — Zustand-store; селекторы узкие, чтобы рендер не
  читал весь `RunState`. `useShallow` для объектных селекторов.
- **Проектный инвариант**: store — тонкий клиент reducer'а. Компоненты не
  меняют HP, банк, кости и RNG; изменения — только `dispatch(action)`
  замкнутого union `Action` (ADR-0002, `design/ux/master-panel.md`).
- Effects — только для внешних систем (подписки, DOM-измерения); «событийные»
  колбэки внутри effects — `useEffectEvent` (19.2+), не deps-обходы.
- `<Activity>` и `<ViewTransition>` доступны, но боевая кабина — один экран
  без смены контекста: анимации переходов не являются требованием канона.
- SSR/RSC не используются (offline SPA, ADR-0004): `prerender`/`resume`,
  `cacheSignal` и server-компоненты не применять.

```tsx
// Тонкий клиент: чтение через селектор, изменение через Action.
// legalActions — функция движка от состояния, не поле store; store.rejected — {action, reason}|null (обёртка app).
import { legalActions } from '@gm/engine'
function RecordButton() {
  const canRecord = useGameStore((s) => legalActions(s.run).includes('RECORD'))
  const reason = useGameStore((s) => s.rejected?.reason) // строка причины из обёртки store (не из Transition)
  const dispatch = useGameStore((s) => s.dispatch)
  return (
    <button
      data-testid="action-record"
      disabled={!canRecord}
      aria-describedby="action-record-reason"
      onClick={() => dispatch({ type: 'RECORD' })}
    >
      ЗАПИСАТЬ
    </button>
  )
}
```

## Vitest 5

- `vite` установлен в проекте явно (peer dependency).
- Юнит-тесты движка — среда `node`, без DOM и без моков времени: вся
  случайность — seeded RNG внутри `RunState` (проектный инвариант).
- `vi.mock`/`vi.hoisted` — только top-level файла; для движка моки почти не
  нужны (чистые функции).
- Асинхронные assertions всегда `await`; `clearMocks` по умолчанию включён —
  не строить тесты на накопленной истории моков.
- Проекты: `test.projects` (не `workspace`); inline-проекты наследуют корневой
  конфиг — учитывать при слиянии `setupFiles`.
- Golden-run: эталон журнала — snapshot рядом с e2e-спеком; чувствительность
  доказывается мутацией (`docs/testing/golden-run.md`).

```ts
// vitest.config.ts пакета движка
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
```

## Playwright 1.65

- Адресация — стабильные `data-testid`, не русский текст и не координаты
  (`docs/testing/golden-run.md`).
- После каждого действия: snapshot DOM → `window.__GAME__.getState()` →
  сверка → ошибки консоли `error`. Dev-only объект отсутствует в production.
- Локаторы строгие; `expect.poll` для ожиданий состояния; trace — для разбора
  падений CI.
- E2e golden battle: один фиксированный сид, один Рыцарь, виртуальные кости,
  лимит бросков против зависания; эталон сверяется с каноном вручную до принятия.

## Общие инварианты проекта (приоритетнее практик стека)

- Engine — чистый TypeScript без зависимостей; запрещены React, DOM,
  `localStorage`, сеть, сторонние библиотеки (ADR-0001).
- Вся случайность — seeded RNG; `Math.random()`, `Date.now()` в engine
  запрещены (ADR-0002).
- Состояние меняется только чистым `reduce(state, action)`; нелегальное
  действие отклоняется с русской причиной без изменения состояния.
- Точка выбора — три действия: ЗАПИСАТЬ, ПЕРЕБРОСИТЬ НЕЗАЧЁТНЫЕ, ЗАКРЕПИТЬ.
  ПАС не реализуется нигде (R1).
- Игровые значения — data-driven из `design/registry/entities.yaml`; канон
  `design/RULES.md` агентами не редактируется.