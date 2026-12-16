# Web Playwright — Quick Reference

Last verified: 2026-11-16 | Engine: @playwright/test 1.65.1

## What Changed Since ~1.52 (LLM Cutoff)

- Инкрементальные миноры (LOW): базовые API (`test`, `expect`, локаторы,
  `page.evaluate`, fixtures, trace viewer) стабильны.
- Развиваются: `expect.poll`, ARIA-snapshot assertions, component testing,
  UI mode. Конкретные новые API сверять по https://playwright.dev/ перед
  использованием.

## Current API Patterns

### E2e по data-testid (проектный стандарт)
```ts
import { expect, test } from '@playwright/test'

test('golden battle: запись наносит канонический урон', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('action-roll').click()
  const before = await page.evaluate(() => window.__GAME__.getState())
  await page.getByTestId('action-record').click()
  const after = await page.evaluate(() => window.__GAME__.getState())
  expect(after.battle.enemy.hp).toBeLessThan(before.battle.enemy.hp)
})
```

### Отклонённое действие
```ts
await page.getByTestId('action-lock').click()
const rejected = await page.evaluate(() => window.__GAME__.getRejected())
expect(rejected?.reason).toContain('Закрепления на этот бой закончились')
```

### Ожидание состояния
```ts
await expect.poll(async () =>
  page.evaluate(() => window.__GAME__.getState().battle?.enemy.hp),
).toBe(0)
```

### Запуск
```bash
npm run test:e2e --workspace @gm/app
npm run test:e2e --workspace @gm/app -- golden-battle
```

## Common Mistakes
- Адресация по русскому тексту кнопки или CSS-иерархии: стандарт проекта —
  стабильные `data-testid` (`docs/testing/golden-run.md`).
- Угадывание банка/HP по видимому тексту: читать `window.__GAME__.getState()`.
- Использование `window.__GAME__` в production-сборке: объект только dev-only.
- Пропуск сверки консоли (`error`) после шагов сценария.
- Остановка dev-сервера забывчивостью: после браузерного прогона сервер
  останавливают (`docs/testing/golden-run.md`).