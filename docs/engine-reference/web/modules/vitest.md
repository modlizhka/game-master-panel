# Web Vitest — Quick Reference

Last verified: 2026-11-16 | Engine: Vitest 5.1.0 (peer: Vite ≥ 6.4)

## What Changed Since ~3.x (LLM Cutoff)

### 5.0 (сентябрь 2026, HIGH)
- Node ≥ 22.12; `vite` — обязательная peer-зависимость проекта.
- `clearMocks: true` по умолчанию; `vi.mock`/`vi.unmock`/`vi.hoisted` вне
  top-level бросают ошибку.
- Не-awaited `resolves`/`rejects`/`toMatchFileSnapshot` валят тест.
- `-t` матчит полное имя через `' > '`; inline-проекты наследуют корневой
  конфиг и делят Vite-сервер; nested projects.
- Browser mode: automock реально стабит, locators строгие, Trace View.
- Benchmark API: `bench` — фикстура test-context; fake timers мокают `Temporal`.

### 4.0 (конец 2025, MEDIUM)
- `workspace` → `projects`; browser mode на провайдерах
  (`@vitest/browser-playwright` и др.).

## Current API Patterns

### Тест движка (чистая функция, без моков)
```ts
import { describe, expect, test } from 'vitest'
import { reduce, createInitialState, type Action } from '../src'

// Контракт (ADR-0002/0010): createInitialState(version) — blank-state;
// конфигурация и сид — через обязательный первый INIT_RUN (seed материализован).
// ROLL из blank-state корректный движок ОБЯЗАН отклонить (вне фазы) — это не happy-path.
const STATE_VERSION = 1
function initRun(seed: number): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['p1'] }
}

describe('обязательства §3.3', () => {
  test('ROLL из blank-state отклоняется (первый action — INIT_RUN)', () => {
    const blank = createInitialState(STATE_VERSION)
    const next = reduce(blank, { type: 'ROLL' })
    expect(next.rejected).not.toBeNull()      // вне фазы — reject с русской причиной
    expect(next.state).toBe(blank)            // состояние не меняется (referentially equal)
  })

  test('0 незачётных: обязательный переброс всей руки, банк сохраняется', () => {
    const init = reduce(createInitialState(STATE_VERSION), initRun(42))
    expect(init.rejected).toBeNull()
    // ... довести до позиции 0 незачётных принятыми действиями (ROLL → EVALUATE_ROLL ...)
    // const next = reduce(state, { type: 'ROLL' })  // легальный бросок в своей фазе
    // expect(next.rejected).toBeNull()
    // assertions по канону, без подгонки
  })
})
```

### Конфиг с проектами
```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'engine', environment: 'node', include: ['src/engine/**/*.test.ts'] } },
      { test: { name: 'app', environment: 'jsdom', include: ['src/app/**/*.test.tsx'] } },
    ],
  },
})
```

### Snapshot журнала (golden-run)
```ts
await expect(journal).toMatchFileSnapshot('./golden-battle.snapshot.json')
```

## Common Mistakes
- Забывать `await` у `expect(promise).resolves`: в 5.0 тест падает.
- Вызывать `vi.mock` внутри `describe`: ошибка; только top-level или `vi.doMock`.
- Строить тесты на истории моков из `beforeAll`: `clearMocks` очищает её.
- Фильтровать `-t "suite test"`: теперь `"suite > test"`.
- Импортировать `bench` на top-level: удалён, использовать фикстуру.
- Мокать время/случайность в тестах движка: не нужно — seeded RNG в состоянии.
- Обновлять snapshot эталона без установления причины расхождения
  (`docs/testing/golden-run.md`).
- `createInitialState({ seed })` или `createInitialState(seed)`: сигнатура — `createInitialState(version)` (blank-state); сид/партия — через INIT_RUN (ADR-0010).
- Ожидать `rejected === null` от ROLL на blank-state: первый action обязан быть INIT_RUN; корректный движок отклоняет ROLL вне фазы (ADR-0002/0010). Пример «ROLL из blank-state = happy-path» учит нелегальному переходу.
- Читать `result.rejected.reason`: rejected — `string | null` (ADR-0002).