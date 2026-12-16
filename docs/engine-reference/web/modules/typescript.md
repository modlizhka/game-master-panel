# Web TypeScript — Quick Reference

Last verified: 2026-11-16 | Engine: TypeScript 7.0.2 (нативный компилятор)

## What Changed Since ~5.8 (LLM Cutoff)

### 7.0 (HIGH)
- Нативный Go-порт: `tsc`, `--watch`, LSP ~8–12x быстрее; параллельные
  parsing/checking/emit (`--checkers`, `--builders`, `--singleThreaded`).
- Программного API нет до 7.1; инструменты через `@typescript/typescript6`.
- Hard errors вместо депрекаций 6.0: `es5`, `node10`, `baseUrl`,
  `esModuleInterop: false`, `module: amd/umd/systemjs` и др.
- Дефолты: `strict: true`, `module: esnext`, `types: []`, `rootDir: ./`,
  `stableTypeOrdering: true` (не отключается).
- Template literal inference по Unicode code points, не UTF-16 halves.

### 6.0 (MEDIUM)
- Переходные дефолты и депрекации; `stableTypeOrdering` включён.

## Current API Patterns

### Конфиг пакета приложения
```jsonc
{
  "compilerOptions": {
    "module": "esnext",
    "moduleResolution": "bundler",
    "rootDir": "./src",
    "types": ["vite/client"],   // дефолт [] — перечислять явно
    "strict": true,
    "noEmit": true,
    "verbatimModuleSyntax": true
  },
  "include": ["src"]
}
```

### Конфиг чистого движка
```jsonc
{
  "compilerOptions": {
    "module": "esnext",
    "moduleResolution": "bundler",
    "rootDir": "./src",
    "types": [],                // никаких глобальных DOM/node типов
    "lib": ["es2023"],          // без DOM
    "strict": true,
    "noEmit": true
  },
  "include": ["src"]
}
```

### Монорепозиторий (npm workspaces)
```bash
npx tsc -b            # project references, параллельные builders
npx tsc --noEmit      # typecheck одного пакета
```

## Common Mistakes
- Ожидать автоподтягивания `@types/*`: в 7.0 `types: []` по умолчанию.
- Забывать `rootDir`: дефолт `./` меняет структуру вывода относительно 5.x.
- Использовать `baseUrl` для алиасов: удалён; `paths` от корня проекта.
- Импортировать API `typescript` в скриптах: до 7.1 отсутствует.
- Менять `--checkers` между средами и получать разные порядки диагностики.
- Подключать `lib: ["dom"]` в конфиге движка: нарушает изоляцию (ADR-0001).