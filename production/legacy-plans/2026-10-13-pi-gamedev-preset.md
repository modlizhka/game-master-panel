# Игровой пресет pi (фаза 1) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Дать агенту pi в проекте `gm` браузер, правила и обязательные проверки, чтобы он сам прогонял игровые сценарии и подтверждал результат.

**Architecture:** Настройки пресета живут в `gm/.pi/` (settings, mcp, APPEND_SYSTEM, prompts) и коммитятся в репозиторий. Браузерный слой — Playwright MCP через встроенную поддержку MCP в pi; регрессионный слой — `@playwright/test` в `packages/app/e2e/`. Приложение получает два небольших дополнения: адресные `data-testid` для здоровья и dev-хук `window.__GAME__` для детерминированного чтения состояния.

**Tech Stack:** pi 1.2.0 (`@earendil-works/pi-coding-agent`), Playwright MCP (`@playwright/mcp`), `@playwright/test`, существующий стек `gm` (TypeScript, npm workspaces, Vite, React 19, Zustand, Vitest), системный Google Chrome.

**Спека:** [`docs/superpowers/specs/2026-10-13-pi-gamedev-preset-design.md`](../specs/2026-10-13-pi-gamedev-preset-design.md)

**Ветка:** `pi-gamedev-preset`

---

## Базовое состояние (проверено до написания плана)

Команды из корня `/home/proger/projects/gm`:

| Команда             | Результат на момент старта                                                          |
| ------------------- | ----------------------------------------------------------------------------------- |
| `npm run lint`      | exit 0, замечаний нет                                                               |
| `npm run typecheck` | чисто по обоим пакетам                                                              |
| `npm test`          | `@gm/app`: 11 файлов / 100 тестов passed; `@gm/engine`: 9 файлов / 193 теста passed |

`data-testid` в приложении уже расставлены: форма старта (`player-row-N`, `setup-name-N`,
`setup-klass-N`, `remove-player-N`, `add-player`, `seed-input`, `setup-start`), верхняя
панель (`floor-label`, `seed-label`, `mode-physical`, `mode-virtual`, `start-battle`,
`undo-button`), стол (`dice-row`, `die-0`…`die-4`), счётчики (`rolled-count`,
`scoring-count`, `non-scoring-count`), действия (`record-button`, `pass-button`,
`lock-button`, `roll-button`, `accept-button`, `action-reason`), банк (`bank-value`,
`locked-value`, `locks-value`, `buffer-preview`, `buffer-points`, `record-preview`,
`total`, `breakdown-empty`, `combo-N-dice`), враг (`enemy-empty`, `enemy-title`,
`enemy-location`, `enemy-undead`, `enemy-dead`, `enemy-attack`, `enemy-ghost`), партия
(`party-round`, `character-card-<id>`), журнал (`log`).

Единственная дыра в адресации — `HpBar` рендерит одинаковые `hp-fill` / `hp-text` и для
врага, и для каждой карточки персонажа, поэтому конкретное здоровье из e2e не достать.
Это закрывает задача 4.

---

## Задача 1: конфигурация pi в проекте

**Files:**

- Modify: `.gitignore`
- Create: `.pi/settings.json`
- Create: `.pi/mcp.json`

- [ ] **Шаг 1: Добавить игнорируемые каталоги в `.gitignore`**

Дописать в конец `.gitignore` (существующие строки не трогать):

```text
.pi/browser-out/
test-results/
playwright-report/
```

`.pi/browser-out/` — сюда Playwright MCP кладёт скриншоты без явного имени.
`test-results/` и `playwright-report/` — артефакты `@playwright/test` из задачи 3.
Сами `.pi/settings.json`, `.pi/mcp.json`, `.pi/APPEND_SYSTEM.md` и `.pi/prompts/`
обязательно коммитятся: пресет должен путешествовать с репозиторием.

- [ ] **Шаг 2: Создать `.pi/settings.json`**

```json
{
  "$schema": "https://pi.dev/schemas/settings.schema.json",
  "defaultProvider": "qwen-token-plan",
  "defaultModel": "qwen3.8-max",
  "defaultThinkingLevel": "high",
  "defaultTools": ["read", "bash", "edit", "write", "grep", "find", "ls", "+codemode"]
}
```

Почему так: по умолчанию pi берёт `qwen-token-plan/qwen3.7-max` (проверено), а нужна
3.8 — она же принимает изображения, то есть скриншоты реально читаются моделью.
Из встроенных инструментов pi по умолчанию включены только `read`, `bash`, `edit`,
`write`; обычные имена в `defaultTools` **заменяют** набор целиком, поэтому `grep`,
`find`, `ls` перечислены явно, а `+codemode` добавляется к ним (нужен, чтобы дотягиваться
до MCP-инструментов с exposure `codemode`).

- [ ] **Шаг 3: Создать `.pi/mcp.json`**

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "-y",
        "@playwright/mcp@latest",
        "--browser",
        "chrome",
        "--headless",
        "--isolated",
        "--console-level",
        "error",
        "--viewport-size",
        "1280x800",
        "--output-dir",
        ".pi/browser-out"
      ],
      "description": "Браузер: открыть панель, кликать, вводить грани, читать состояние и ошибки, делать скриншоты",
      "exposure": "codemode",
      "toolExposure": {
        "browser_navigate": "direct",
        "browser_snapshot": "direct",
        "browser_click": "direct",
        "browser_type": "direct",
        "browser_press_key": "direct",
        "browser_evaluate": "direct",
        "browser_console_messages": "direct",
        "browser_take_screenshot": "direct",
        "browser_find": "direct",
        "browser_wait_for": "direct",
        "browser_run_code_unsafe": "hidden",
        "browser_*": "codemode"
      },
      "timeout": 120
    }
  }
}
```

`--browser chrome` использует системный `/usr/bin/google-chrome-stable`, браузеры
скачивать не нужно (snap-Chromium не используем). `--isolated` — профиль в памяти.
`--caps` намеренно не задан: `--caps vision` добавляет координатные инструменты мыши,
а `browser_take_screenshot` входит в базовый набор и без него.

- [ ] **Шаг 4: Выдать доверие проекту**

Без доверия pi молча игнорирует `.pi/settings.json`, `.pi/mcp.json`, `.pi/prompts/` и
`.pi/APPEND_SYSTEM.md`. В print/JSON-режиме pi не умеет спрашивать и при
`defaultProjectTrust: "ask"` (значение по умолчанию) просто пропускает проектные
ресурсы, поэтому доверие выдаётся один раз интерактивно:

```bash
cd /home/proger/projects/gm
pi
```

На вопросе про доверие к проектным файлам — разрешить. Внутри сессии решение можно
зафиксировать командой `/trust`. pi пишет решение в `~/.pi/agent/trust.json`, дальше
оно действует для всех запусков, включая `pi -p`.

Для разового запуска без сохранения решения есть флаг `pi --approve` (`-a`).

- [ ] **Шаг 5: Проверить, что MCP-сервер подключается**

```bash
cd /home/proger/projects/gm && pi mcp list; echo "exit=$?"
```

Ожидаемо: сервер `playwright` в состоянии connected, перечислены инструменты
`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`,
`browser_press_key`, `browser_evaluate`, `browser_console_messages`,
`browser_take_screenshot`, `browser_find`, `browser_wait_for` как direct, остальные
(`browser_tabs`, `browser_network_requests`, `browser_drag`, `browser_drop` и подобные)
помечены как codemode, `browser_run_code_unsafe` — hidden. `exit=0`.

Первый запуск качает пакет через `npx` и может занять 20–60 секунд.

Если сервера в списке нет — это значит, что доверие не выдано (шаг 4) или сервер не
стартовал. Причина видна так:

```bash
tail -30 ~/.pi/agent/mcp.log
```

- [ ] **Шаг 6: Проверить, что модель по умолчанию сменилась**

```bash
cd /home/proger/projects/gm && pi -p --no-tools --mode json "ok" 2>&1 | grep -o '"model":"[^"]*"' | sort -u
```

Ожидаемо: `"model":"qwen3.8-max"`. Если видно `qwen3.7-max` — не выдано доверие
проекту, вернуться к шагу 4.

- [ ] **Шаг 7: Коммит**

```bash
cd /home/proger/projects/gm
git add .gitignore .pi/settings.json .pi/mcp.json
git commit -m "chore(pi): пресет игрового профиля — модель, инструменты, Playwright MCP"
```

---

## Задача 2: правила пресета и слэш-команды

**Files:**

- Create: `.pi/APPEND_SYSTEM.md`
- Create: `.pi/prompts/verify-ui.md`
- Create: `.pi/prompts/golden-run.md`

- [ ] **Шаг 1: Создать `.pi/APPEND_SYSTEM.md`**

Файл дописывается к системному промпту pi и не заменяет `AGENTS.md` проекта.

```markdown
# Игровой пресет: правила работы

## Канон

- `docs/RULES.md` — единственный источник правды по механике. Расхождение кода и канона
  считается багом кода, если в каноне не помечено иное.
- Дыру или противоречие в каноне не заполнять выдуманным правилом: остановиться,
  описать вопрос и ждать решения автора.
- `docs/PROJECT.md` и `docs/GAME_RULES.md` описывают текущий функционал панели и
  правила; после изменения поведения панели они обновляются в той же задаче.

## Границы кода

- `packages/engine` не импортирует ничего: ни React, ни DOM, ни localStorage, ни сеть,
  ни сторонние библиотеки. Границу охраняет ESLint.
- Вся случайность — через seeded RNG из `engine/src/rng`. `Math.random()` и `Date.now()`
  внутри `engine` запрещены.
- `reducer` остаётся чистой функцией: одинаковые `(state, action)` дают одинаковый
  результат.
- Новое действие ГМа добавляется в замкнутый union `Action`, а не обходится прямой
  мутацией состояния.

## Тестируемость UI

- Любой новый интерактивный элемент получает `data-testid` в том же коммите.
- `data-testid` не переименовывается без причины: на них завязаны e2e-спеки и браузерные
  прогоны агента.
- Эталонные снапшоты e2e обновляются осознанно, с объяснением причины, а не «чтобы
  позеленело».

## Проверки перед заявкой о готовности

Порядок фиксирован, пропуск называется прямо:

1. `npm run lint`
2. `npm run typecheck`
3. `npm test`
4. `npm run test:e2e` — если затронут UI или механика
5. прогон сценария в браузере — если добавлено или изменено поведение, которое видно ГМу

## Как прогонять сценарий в браузере

1. Поднять dev-сервер: `npm run dev` (порт 5173). По окончании остановить.
2. Открыть `http://localhost:5173/`.
3. Действия выполнять через `data-testid`, а не через текст подписи.
4. После каждого действия читать фактическое состояние:
   `browser_evaluate` с `() => window.__GAME__.getState()` — это единственный
   детерминированный способ увидеть банк, урон, здоровье и журнал, а не угадывать их
   по тексту на экране.
5. Сверить с каноном: банк, разбивку, урон, здоровье, порядок ходов, записи журнала.
6. Собрать ошибки консоли: `browser_console_messages` с уровнем `error`.
   Консоль должна быть чистой.
7. Скриншот делать только когда вопрос про внешний вид, а не про логику.

## Формат ответа

Ответ в стиле «всё работает» без перечисления выполненных проверок запрещён. В ответе
обязательно: что сделано, какие файлы изменены, какие проверки выполнены и их результат,
что не проверено, какие риски остались.
```

- [ ] **Шаг 2: Создать `.pi/prompts/verify-ui.md`**

```markdown
---
description: Прогнать сценарий в браузере и сверить результат с каноном
argument-hint: '<сценарий>'
---

Сценарий: ${1:-один Рыцарь, сид 3, виртуальные кубики: дойти до точки выбора, записать урон, дожить до конца хода врага}.

Порядок работы:

1. Прочитай `docs/RULES.md` по механикам, которые затрагивает сценарий. Выпиши, какие
   параграфы будешь сверять.
2. Подними dev-сервер `npm run dev` и открой `http://localhost:5173/`.
3. Прогони сценарий по шагам. После каждого действия: `browser_snapshot` и чтение
   состояния через `browser_evaluate` с `() => window.__GAME__.getState()`.
4. Сверь фактические значения с каноном: банк, разбивка, урон, здоровье, порядок ходов,
   записи журнала, причины недоступных действий.
5. Собери `browser_console_messages` с уровнем `error`.
6. Скриншот — только если вопрос про внешний вид.
7. Останови dev-сервер.

Отчёт: какие действия выполнены; фактические значения после каждого шага; расхождения с
`RULES.md` с номером параграфа; ошибки консоли; что осталось непроверенным и почему.
```

- [ ] **Шаг 3: Создать `.pi/prompts/golden-run.md`**

```markdown
---
description: Прогнать фиксированный сид и сверить журнал с эталоном
argument-hint: '[сид]'
---

Сид: ${1:-3}.

1. Запусти эталонный e2e-прогон: `npm run test:e2e --workspace @gm/app -- golden-battle`.
   Dev-сервер поднимается сам, вручную его стартовать не нужно.
2. Если спек зелёный — прогони тот же сид через браузер и сравни журнал с эталоном из
   `packages/app/e2e/golden-battle.spec.ts-snapshots/golden-battle-log.txt`.
3. Если спек красный — снапшот не обновлять, пока не установлена причина. Прочитать
   `docs/RULES.md` по затронутой механике и решить, что неверно: код, эталон или канон.

Отчёт: результат прогона; расхождения журнала по строкам; вывод — баг кода, устаревший
эталон или дыра в каноне; какое решение нужно от автора.
```

- [ ] **Шаг 4: Проверить, что pi видит правила и команды**

```bash
cd /home/proger/projects/gm && pi -p --no-tools "Перечисли по пунктам: (1) какие слэш-команды из .pi/prompts тебе доступны, (2) порядок проверок перед заявкой о готовности из твоего системного промпта, (3) каким инструментом ты читаешь фактическое состояние игры"
```

Ожидаемо в ответе: `/verify-ui` и `/golden-run`; порядок `lint → typecheck → test →
test:e2e → прогон в браузере`; `window.__GAME__.getState()` через `browser_evaluate`.

Если команды не видны — не выдано доверие проекту (задача 1, шаг 4).

- [ ] **Шаг 5: Коммит**

```bash
cd /home/proger/projects/gm
git add .pi/APPEND_SYSTEM.md .pi/prompts/verify-ui.md .pi/prompts/golden-run.md
git commit -m "chore(pi): правила игрового пресета и команды /verify-ui, /golden-run"
```

---

## Задача 3: инфраструктура Playwright e2e

**Files:**

- Modify: `packages/app/package.json` (devDependency + скрипт)
- Modify: `package.json` (корневой скрипт)
- Create: `packages/app/playwright.config.ts`
- Create: `packages/app/e2e/smoke.spec.ts`
- Modify: `packages/app/tsconfig.json:13`
- Modify: `eslint.config.js:8`

- [ ] **Шаг 1: Поставить `@playwright/test` в `packages/app`**

```bash
cd /home/proger/projects/gm && npm install --save-dev @playwright/test --workspace=@gm/app
```

Ожидаемо: в `packages/app/package.json` в `devDependencies` появился `@playwright/test`,
`package-lock.json` обновлён. Браузеры скачивать не нужно — используется системный
Chrome.

- [ ] **Шаг 2: Добавить скрипт в `packages/app/package.json`**

В блок `scripts` после `"test:watch": "vitest",` добавить строку:

```json
    "test:e2e": "playwright test",
```

- [ ] **Шаг 3: Добавить проброс скрипта в корневой `package.json`**

В блок `scripts` после `"test": "npm run test --workspaces --if-present",` добавить:

```json
    "test:e2e": "npm run test:e2e --workspace @gm/app",
```

- [ ] **Шаг 4: Создать `packages/app/playwright.config.ts`**

```ts
import { defineConfig } from '@playwright/test';

/**
 * e2e живёт отдельно от Vitest: спеки в e2e/, dev-сервер поднимается сам.
 * Браузер — системный Chrome (channel: 'chrome'), поэтому скачивать браузеры не нужно.
 * Один воркер: состояние забега в панели общее, параллельные спеки мешали бы друг другу.
 */
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5173',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60000,
  },
});
```

Vitest эти файлы не подхватит: в `packages/app/vite.config.ts` задано
`include: ['test/**/*.test.ts', 'test/**/*.test.tsx']`.

- [ ] **Шаг 5: Создать `packages/app/e2e/smoke.spec.ts`**

```ts
import { expect, test } from '@playwright/test';

test('панель открывается и показывает форму нового забега', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('setup-start')).toBeVisible();
  await expect(page.getByTestId('seed-input')).toHaveValue('1');
  await expect(page.getByTestId('enemy-empty')).toContainText('Врага нет');
});
```

Сид по умолчанию равен 1 (`DEFAULT_SEED` в `packages/app/src/App.tsx:23`).

- [ ] **Шаг 6: Включить e2e в typecheck**

В `packages/app/tsconfig.json` строку `"include": ["src", "test"]` заменить на:

```json
  "include": ["src", "test", "e2e", "playwright.config.ts"]
```

- [ ] **Шаг 7: Исключить артефакты Playwright из ESLint**

В `eslint.config.js` строку

```js
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '.superpowers/**'],
```

заменить на

```js
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '.superpowers/**',
      '**/test-results/**',
      '**/playwright-report/**',
    ],
```

- [ ] **Шаг 8: Запустить e2e**

```bash
cd /home/proger/projects/gm && npm run test:e2e
```

Ожидаемо: конфиг сам поднимает dev-сервер, `1 passed`, exit 0. После прогона
dev-сервер останавливается сам.

Если Chrome не найден — проверить `which google-chrome-stable` и при необходимости
заменить `channel: 'chrome'` на `channel: 'chromium'` с установленными браузерами
Playwright (`npx playwright install chromium`).

- [ ] **Шаг 9: Проверить lint и typecheck**

```bash
cd /home/proger/projects/gm && npm run lint && npm run typecheck
```

Ожидаемо: обе команды без ошибок, exit 0.

- [ ] **Шаг 10: Проверить, что Vitest не подхватил e2e**

```bash
cd /home/proger/projects/gm && npm run test --workspace @gm/app 2>&1 | grep -E "Test Files|Tests "
```

Ожидаемо: `Test Files  11 passed (11)` и `Tests  100 passed (100)` — ровно как до
изменений.

- [ ] **Шаг 11: Коммит**

```bash
cd /home/proger/projects/gm
git add package.json package-lock.json packages/app/package.json packages/app/playwright.config.ts packages/app/e2e/smoke.spec.ts packages/app/tsconfig.json eslint.config.js
git commit -m "test(app): инфраструктура Playwright e2e и smoke-спек панели"
```

---

## Задача 4: адресные `data-testid` для здоровья

`HpBar` сейчас рендерит `hp-fill` и `hp-text` одинаково для врага и для каждой карточки
персонажа, поэтому из e2e нельзя прочитать здоровье конкретного существа.

**Files:**

- Create: `packages/app/e2e/hp-addressing.spec.ts`
- Modify: `packages/app/src/widgets/HpBar.tsx`
- Modify: `packages/app/src/panels/EnemyPanel.tsx:43`
- Modify: `packages/app/src/panels/PartyPanel.tsx:41`
- Modify: `packages/app/test/EnemyPanel.test.tsx:25`

- [ ] **Шаг 1: Написать падающий e2e-спек**

Создать `packages/app/e2e/hp-addressing.spec.ts`:

```ts
import { expect, test } from '@playwright/test';

test('здоровье врага и персонажа читаются по отдельным testid', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('setup-start').click();
  await page.getByTestId('start-battle').click();

  await expect(page.getByTestId('enemy-hp-text')).toContainText('/');
  await expect(page.getByTestId('character-hp-c1-text')).toHaveText('100 / 100');
});
```

У персонажа 100 здоровья (`docs/GAME_RULES.md` §6), идентификатор первого персонажа — `c1`
(это видно из существующего теста `packages/app/test/App.battle.test.tsx:106`).

- [ ] **Шаг 2: Запустить и убедиться, что спек падает**

```bash
cd /home/proger/projects/gm && npm run test:e2e --workspace @gm/app -- hp-addressing
```

Ожидаемо: FAIL с сообщением про `getByTestId('enemy-hp-text')` — локатор ничего не
нашёл (timeout).

- [ ] **Шаг 3: Добавить в `HpBar` необязательный префикс testid**

Заменить `packages/app/src/widgets/HpBar.tsx` целиком:

```tsx
import './HpBar.css';

export type HpBarProps = {
  current: number;
  max: number;
  /** префикс data-testid: 'hp' даёт hp-fill и hp-text, 'enemy-hp' — enemy-hp-fill и enemy-hp-text */
  testId?: string;
};

export function HpBar({ current, max, testId = 'hp' }: HpBarProps) {
  const ratio = max <= 0 ? 0 : Math.min(100, Math.max(0, (current / max) * 100));
  return (
    <div className="hpbar">
      <div className="hpbar__track">
        <div
          className="hpbar__fill"
          data-testid={`${testId}-fill`}
          style={{ width: `${ratio}%` }}
        />
      </div>
      <span className="hpbar__text" data-testid={`${testId}-text`}>
        {current} / {max}
      </span>
    </div>
  );
}
```

Значение по умолчанию `'hp'` сохраняет существующие `hp-fill` / `hp-text`, поэтому
`packages/app/test/HpBar.test.tsx` продолжает проходить без правок.

- [ ] **Шаг 4: Передать префикс из панели врага**

В `packages/app/src/panels/EnemyPanel.tsx` строку 43

```tsx
<HpBar current={Math.max(0, enemy.hp)} max={enemy.maxHp} />
```

заменить на

```tsx
<HpBar current={Math.max(0, enemy.hp)} max={enemy.maxHp} testId="enemy-hp" />
```

- [ ] **Шаг 5: Передать префикс из панели партии**

В `packages/app/src/panels/PartyPanel.tsx` строку 41

```tsx
<HpBar current={character.hp} max={character.maxHp} />
```

заменить на

```tsx
<HpBar current={character.hp} max={character.maxHp} testId={`character-hp-${character.id}`} />
```

- [ ] **Шаг 6: Обновить юнит-тест панели врага**

В `packages/app/test/EnemyPanel.test.tsx` строку 25

```ts
expect(screen.getByTestId('hp-text').textContent).toBe('187 / 300');
```

заменить на

```ts
expect(screen.getByTestId('enemy-hp-text').textContent).toBe('187 / 300');
```

- [ ] **Шаг 7: Запустить e2e — теперь спек должен проходить**

```bash
cd /home/proger/projects/gm && npm run test:e2e
```

Ожидаемо: `2 passed` (smoke + hp-addressing).

- [ ] **Шаг 8: Запустить юнит-тесты, lint, typecheck**

```bash
cd /home/proger/projects/gm && npm test && npm run lint && npm run typecheck
```

Ожидаемо: `@gm/app` — 11 файлов / 100 тестов passed, `@gm/engine` — 9 файлов / 193 теста
passed, lint и typecheck без ошибок.

- [ ] **Шаг 9: Коммит**

```bash
cd /home/proger/projects/gm
git add packages/app/src/widgets/HpBar.tsx packages/app/src/panels/EnemyPanel.tsx packages/app/src/panels/PartyPanel.tsx packages/app/test/EnemyPanel.test.tsx packages/app/e2e/hp-addressing.spec.ts
git commit -m "feat(app): адресные data-testid здоровья врага и персонажей"
```

---

## Задача 5: `window.__GAME__` в dev-сборке

**Files:**

- Create: `packages/app/test/gameHook.test.ts`
- Create: `packages/app/src/vite-env.d.ts`
- Create: `packages/app/src/dev/gameHook.ts`
- Modify: `packages/app/src/main.tsx`
- Create: `packages/app/e2e/game-hook.spec.ts`

- [ ] **Шаг 1: Написать падающий юнит-тест**

Создать `packages/app/test/gameHook.test.ts`:

```ts
import { beforeEach, describe, expect, it } from 'vitest';
import { installGameHook } from '../src/dev/gameHook';
import { useRun } from '../src/store/runStore';

beforeEach(() => {
  delete window.__GAME__;
  useRun.setState({ state: useRun.getState().initial(), rejected: null });
});

describe('window.__GAME__ — dev-хук для браузера и e2e', () => {
  it('публикует текущее состояние забега', () => {
    installGameHook();
    expect(window.__GAME__).toBeTruthy();
    expect(window.__GAME__?.getState().phase).toBe('setup');
    expect(window.__GAME__?.getState()).toEqual(useRun.getState().state);
  });

  it('dispatch применяет действие через reducer', () => {
    installGameHook();
    window.__GAME__?.dispatch({
      type: 'START_RUN',
      party: [{ name: 'Тор', klass: 'knight' }],
      seed: 3,
    });
    expect(window.__GAME__?.getState().seed).toBe(3);
    expect(window.__GAME__?.getState().party).toHaveLength(1);
    expect(window.__GAME__?.getRejected()).toBe(null);
  });

  it('нелегальное действие отклоняется с причиной и не меняет состояние', () => {
    installGameHook();
    window.__GAME__?.dispatch({ type: 'RECORD' });
    expect(window.__GAME__?.getState().phase).toBe('setup');
    expect(typeof window.__GAME__?.getRejected()).toBe('string');
    expect(useRun.getState().rejected).toBe(window.__GAME__?.getRejected());
  });

  it('повторная установка не ломает хук', () => {
    installGameHook();
    installGameHook();
    expect(window.__GAME__?.getState().phase).toBe('setup');
  });
});
```

Форма `START_RUN` взята из `packages/app/src/App.tsx:383`.

- [ ] **Шаг 2: Запустить тест и убедиться, что он падает**

```bash
cd /home/proger/projects/gm && npm run test --workspace @gm/app -- gameHook
```

Ожидаемо: FAIL, не найден модуль `../src/dev/gameHook`.

- [ ] **Шаг 3: Добавить типы Vite**

Создать `packages/app/src/vite-env.d.ts`:

```ts
/// <reference types="vite/client" />
```

Файла раньше не было, поэтому `import.meta.env` не типизирован. Без него шаг 5 не
пройдёт `typecheck`.

- [ ] **Шаг 4: Создать `packages/app/src/dev/gameHook.ts`**

```ts
import type { Action, RunState } from '@gm/engine';
import { useRun } from '../store/runStore';

/** Детерминированный доступ к состоянию забега из браузера, e2e и инструментов агента. */
export type GameHook = {
  getState(): RunState;
  getRejected(): string | null;
  dispatch(action: Action): void;
};

declare global {
  interface Window {
    __GAME__?: GameHook;
  }
}

/**
 * Публикует хук только в dev-сборке: в production-бандл он не попадает.
 * Идемпотентна — повторный вызов перезаписывает объект тем же содержимым.
 */
export function installGameHook(): void {
  if (import.meta.env.DEV !== true) {
    return;
  }
  window.__GAME__ = {
    getState: (): RunState => useRun.getState().state,
    getRejected: (): string | null => useRun.getState().rejected,
    dispatch: (action: Action): void => {
      useRun.getState().dispatch(action);
    },
  };
}
```

Хук намеренно не содержит игровой логики: он только проксирует `useRun`, единственный
источник владения `RunState` (`packages/app/src/store/runStore.ts`).

- [ ] **Шаг 5: Вызвать установку из точки входа**

Заменить `packages/app/src/main.tsx` целиком:

```tsx
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { installGameHook } from './dev/gameHook';
import './styles.css';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Не найден #root в index.html');
}

installGameHook();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
```

- [ ] **Шаг 6: Запустить юнит-тест**

```bash
cd /home/proger/projects/gm && npm run test --workspace @gm/app -- gameHook
```

Ожидаемо: `4 passed`.

- [ ] **Шаг 7: Написать e2e-спек на связку DOM ↔ состояние**

Создать `packages/app/e2e/game-hook.spec.ts`:

```ts
import { expect, test } from '@playwright/test';

test('window.__GAME__ отдаёт то же состояние, что видно на экране', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('setup-start').click();
  await page.getByTestId('start-battle').click();
  await page.getByTestId('mode-virtual').click();
  await page.getByTestId('roll-button').click();

  const bank = await page.evaluate(() => window.__GAME__?.getState().table.bank ?? null);
  expect(bank).not.toBe(null);
  await expect(page.getByTestId('bank-value')).toHaveText(String(bank));
  await expect(page.getByTestId('total')).toHaveText(String(bank));

  const dice = await page.evaluate(
    () => window.__GAME__?.getState().table.dice.map((die) => die.face) ?? [],
  );
  expect(dice).toHaveLength(5);
  expect(dice.every((face) => face !== null)).toBe(true);
});

test('dispatch из браузера применяет действие и уходит в UI', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('add-player').click();
  await page.getByTestId('setup-start').click();
  await page.getByTestId('start-battle').click();

  await page.evaluate(() => window.__GAME__?.dispatch({ type: 'PASS' }));

  const turnIndex = await page.evaluate(() => window.__GAME__?.getState().turnIndex ?? 0);
  expect(turnIndex).toBe(1);
  await expect(page.getByTestId('character-card-c1')).toHaveClass(/card--active/);
});
```

Второй спек намеренно стартует партию из двух персонажей: на партии из одного ПАС
возвращает ход тому же персонажу, и `turnIndex` не меняется. Ожидания повторяют
существующий юнит-тест `packages/app/test/App.battle.test.tsx:98-107` («ПАС передаёт ход
следующей карточке», активна карточка `c1`).

- [ ] **Шаг 8: Запустить e2e**

```bash
cd /home/proger/projects/gm && npm run test:e2e
```

Ожидаемо: `4 passed` (smoke, hp-addressing, два спека game-hook).

Если второй спек падает на `turnIndex`, проверить фактическое значение:

```bash
cd /home/proger/projects/gm && npm run test:e2e --workspace @gm/app -- game-hook --reporter=line
```

и сверить поведение ПАСа с `docs/RULES.md` и `packages/engine/src/reducer.ts` до правки
ожидания.

- [ ] **Шаг 9: Проверить, что в production-сборке хука нет**

```bash
cd /home/proger/projects/gm && npm run build && grep -r "__GAME__" packages/app/dist/; echo "exit=$?"
```

Ожидаемо: `grep` ничего не напечатал, `exit=1` (совпадений нет). Vite подставляет
`import.meta.env.DEV` как `false`, ветка с установкой хука вырезается.

Если `exit=0` и совпадения есть — хук попал в прод-бандл, это баг: gate надо усилить и
пересобрать. Коммитить в таком состоянии нельзя.

- [ ] **Шаг 10: Полный набор проверок**

```bash
cd /home/proger/projects/gm && npm run lint && npm run typecheck && npm test && npm run test:e2e
```

Ожидаемо: все четыре команды зелёные; `@gm/app` — 12 файлов / 104 теста passed
(добавился `gameHook.test.ts` с четырьмя тестами).

- [ ] **Шаг 11: Коммит**

```bash
cd /home/proger/projects/gm
git add packages/app/src/dev/gameHook.ts packages/app/src/vite-env.d.ts packages/app/src/main.tsx packages/app/test/gameHook.test.ts packages/app/e2e/game-hook.spec.ts
git commit -m "feat(app): window.__GAME__ в dev-сборке для браузера, e2e и агента"
```

---

## Задача 6: e2e «золотой бой» со снапшотом журнала

**Files:**

- Create: `packages/app/e2e/golden-battle.spec.ts`
- Create: `packages/app/e2e/golden-battle.spec.ts-snapshots/golden-battle-log.txt` (генерируется)

- [ ] **Шаг 1: Написать спек**

Создать `packages/app/e2e/golden-battle.spec.ts`:

```ts
import { expect, test } from '@playwright/test';

const SEED = '3';
const MAX_ROLLS = 30;

/**
 * «Золотой бой»: фиксированный сид, один Рыцарь, виртуальные кубики.
 * Бросками догоняем точку выбора, записываем урон и сверяем журнал с эталоном.
 * Эталоном служит снапшот; он обновляется осознанно, а не «чтобы позеленело».
 */
test('золотой бой: сид 3, Рыцарь, запись урона врагу', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });

  await page.goto('/');
  await page.getByTestId('seed-input').fill(SEED);
  await page.getByTestId('setup-start').click();
  await page.getByTestId('start-battle').click();
  await page.getByTestId('mode-virtual').click();

  const record = page.getByTestId('record-button');
  for (let roll = 0; roll < MAX_ROLLS; roll += 1) {
    if (await record.isEnabled()) {
      break;
    }
    await page.getByTestId('roll-button').click();
  }
  await expect(record, 'точка выбора не достигнута за отведённое число бросков').toBeEnabled();

  const hpBefore = await page.evaluate(() => window.__GAME__?.getState().battle?.enemy.hp ?? null);
  expect(hpBefore).not.toBe(null);

  await record.click();

  await expect(page.getByTestId('bank-value')).toHaveText('0');

  const hpAfter = await page.evaluate(() => window.__GAME__?.getState().battle?.enemy.hp ?? null);
  expect(hpAfter, 'запись не изменила здоровье врага').not.toBe(hpBefore);

  const log = await page.getByTestId('log').locator('li').allTextContents();
  expect(log.length).toBeGreaterThan(3);
  expect(log.join('\n')).toMatchSnapshot('golden-battle-log.txt');

  expect(consoleErrors).toEqual([]);
});
```

Журнал в панели показывает последние 8 записей (`LOG_VISIBLE` в
`packages/app/src/App.tsx:22`), поэтому снапшот — это хвост журнала, а не вся история.
Этого достаточно, чтобы ловить регрессии записи урона и порядка событий.

- [ ] **Шаг 2: Запустить и убедиться, что спек падает на отсутствии снапшота**

```bash
cd /home/proger/projects/gm && npm run test:e2e --workspace @gm/app -- golden-battle
```

Ожидаемо: FAIL с сообщением, что снапшот `golden-battle-log.txt` не найден (A snapshot
doesn't exist). Все прочие проверки к этому моменту должны пройти — если спек упал не на
снапшоте, чинить надо его, а не генерировать эталон.

- [ ] **Шаг 3: Сгенерировать эталон**

```bash
cd /home/proger/projects/gm && npm run test:e2e --workspace @gm/app -- golden-battle --update-snapshots
```

Ожидаемо: `1 passed`, создан файл
`packages/app/e2e/golden-battle.spec.ts-snapshots/golden-battle-log.txt`.

- [ ] **Шаг 4: Сверить эталон с каноном вручную**

```bash
cd /home/proger/projects/gm && cat packages/app/e2e/golden-battle.spec.ts-snapshots/golden-battle-log.txt
```

Проверить по `docs/RULES.md` каждую строку:

- броски описывают фактические грани и начисленные очки (§4, таблицы очков);
- мгновенный урон Рыцаря присутствует в первом броске боя (§5 п.4);
- запись нанесла урон, равный банку с учётом порога Призрачного, если враг Призрачный
  (§6, §8.3);
- атака врага прошла после записи и ударила того персонажа, чей ход закончился (§7 п.1);
- ответ Шипастого и лечение нежити в Проклятом доме присутствуют только если у врага
  есть соответствующая разновидность или локация (§7 п.2–3);
- переход хода и номер раунда соответствуют порядку инициативы (§7 п.6).

Если строка противоречит канону — это баг кода, а не эталона. Снапшот в этом случае не
коммитить, а завести задачу на механику.

- [ ] **Шаг 5: Запустить спек повторно на готовом эталоне**

```bash
cd /home/proger/projects/gm && npm run test:e2e
```

Ожидаемо: `5 passed`.

- [ ] **Шаг 6: Проверить детерминизм — два прогона дают один результат**

```bash
cd /home/proger/projects/gm && npm run test:e2e --workspace @gm/app -- golden-battle && npm run test:e2e --workspace @gm/app -- golden-battle
```

Ожидаемо: оба прогона `1 passed`. Если второй падает — в приложении появился
недетерминированный источник (случайность мимо seeded RNG или время), это надо чинить
до коммита.

- [ ] **Шаг 7: Коммит**

```bash
cd /home/proger/projects/gm
git add packages/app/e2e/golden-battle.spec.ts packages/app/e2e/golden-battle.spec.ts-snapshots/golden-battle-log.txt
git commit -m "test(app): e2e «золотой бой» со снапшотом журнала для сида 3"
```

---

## Задача 7: проверка, что e2e ловит регрессию механики

Задача не добавляет код: она доказывает, что эталон из задачи 6 не декоративный.

**Files:**

- Modify (временно): `packages/engine/src/dice/points.ts:3`

- [ ] **Шаг 1: Сломать правило очков**

В `packages/engine/src/dice/points.ts` строку 3

```ts
export const SINGLE_POINTS: Record<Face, number> = { 1: 10, 2: 0, 3: 0, 4: 0, 5: 5, 6: 0 };
```

временно заменить на

```ts
export const SINGLE_POINTS: Record<Face, number> = { 1: 11, 2: 0, 3: 0, 4: 0, 5: 5, 6: 0 };
```

- [ ] **Шаг 2: Убедиться, что юнит-тесты это ловят**

```bash
cd /home/proger/projects/gm && npm test
```

Ожидаемо: FAIL в `@gm/engine` (тесты подсчёта очков).

- [ ] **Шаг 3: Убедиться, что e2e это ловит**

```bash
cd /home/proger/projects/gm && npm run test:e2e --workspace @gm/app -- golden-battle
```

Ожидаемо: FAIL на расхождении снапшота `golden-battle-log.txt`.

Если e2e при этом зелёный — эталон не покрывает подсчёт очков, и задачу 6 надо
доработать: расширить сценарий так, чтобы журнал содержал начисления за одиночные грани.

- [ ] **Шаг 4: Вернуть канон**

```bash
cd /home/proger/projects/gm && git checkout -- packages/engine/src/dice/points.ts
```

- [ ] **Шаг 5: Убедиться, что всё снова зелёное и дерево чистое**

```bash
cd /home/proger/projects/gm && npm test && npm run test:e2e && git status --short
```

Ожидаемо: тесты passed, e2e `5 passed`, `git status --short` пуст (мутация отменена,
коммитить нечего).

---

## Задача 8: документация пресета

**Files:**

- Modify: `README.md`
- Modify: `AGENTS.md`

- [ ] **Шаг 1: Добавить e2e в команды проверки `README.md`**

В разделе «Команды проверки» после строки `npm run build       # production-сборка app в packages/app/dist`
добавить:

```text
npm run test:e2e  # Playwright e2e: сквозные сценарии через UI (системный Chrome)
```

- [ ] **Шаг 2: Описать пресет pi в `README.md`**

После раздела «Команды проверки» добавить раздел:

```markdown
## Агентный пресет pi

В `.pi/` лежит пресет для агента [pi](https://github.com/earendil-works/pi): модель и
набор инструментов (`settings.json`), браузер Playwright MCP (`mcp.json`), правила
прогона сценариев (`APPEND_SYSTEM.md`) и команды `/verify-ui`, `/golden-run`
(`prompts/`).

При первом запуске в каталоге проекта pi спросит доверие к проектным файлам — без него
`.pi/` игнорируется. Решение сохраняется в `~/.pi/agent/trust.json`.

Браузер использует системный Chrome (`--browser chrome`), скачивать браузеры не нужно.
Скриншоты без явного имени падают в `.pi/browser-out/`, каталог игнорируется git.

Доступ к состоянию игры из браузера и e2e — через `window.__GAME__`: объект публикуется
только в dev-сборке и проксирует zustand-store (`getState()`, `getRejected()`,
`dispatch(action)`).
```

- [ ] **Шаг 3: Добавить e2e в раздел «Проверки» `AGENTS.md`**

В блок с командами после строки `npm run build     # production-сборка app` добавить:

```bash
npm run test:e2e  # Playwright e2e: сквозные сценарии через UI
```

Строку обязательного минимума

```text
Обязательный минимум перед заявкой о готовности среза: `lint`, `typecheck`, `test`.
```

заменить на

```text
Обязательный минимум перед заявкой о готовности среза: `lint`, `typecheck`, `test`.
Если затронут UI или игровая механика — дополнительно `test:e2e`.
```

- [ ] **Шаг 4: Зафиксировать в `AGENTS.md` правила пресета**

В раздел «Правила проекта» добавить пункты:

```markdown
- Новый интерактивный элемент получает `data-testid` в том же коммите: на них завязаны
  e2e-спеки и браузерные прогоны агента. Существующие `data-testid` не переименовываются
  без явной причины.
- E2e-снапшоты (`packages/app/e2e/*-snapshots/`) обновляются осознанно, с объяснением
  причины в коммите. Обновление снапшота вместо починки механики считается подгонкой.
- Состояние игры для браузера и e2e читается через `window.__GAME__`, а не парсингом
  текста на экране.
```

- [ ] **Шаг 5: Проверить, что ничего не сломано**

```bash
cd /home/proger/projects/gm && npm run lint && npm run typecheck && npm test && npm run test:e2e
```

Ожидаемо: всё зелёное (документация на код не влияет, но проверка дешёвая).

- [ ] **Шаг 6: Коммит**

```bash
cd /home/proger/projects/gm
git add README.md AGENTS.md
git commit -m "docs: агентный пресет pi и e2e-проверки в командах и правилах проекта"
```

---

## Задача 9: обкатка пресета на реальных задачах

Задача не меняет код. Она проверяет критерий успеха из спеки §1.2 и даёт материал для
решения о фазе 2 (вынос пресета в пакет `~/pi-profiles/gamedev`).

- [ ] **Шаг 1: Прогон 1 — Дубль**

В pi, в каталоге `gm`:

```text
/verify-ui найди сид, при котором после первого броска выпадает Дубль (ровно 3 зачётные
и 2 одинаковые незачётные), и проверь по RULES.md §3.6: перебрасывается вся рука, банк
серии сохраняется
```

Ожидаемо от агента: назван конкретный сид, показаны фактические грани из
`window.__GAME__.getState()`, назван банк до и после переброса, дан вывод о соответствии
§3.6, перечислены выполненные проверки.

- [ ] **Шаг 2: Прогон 2 — Призрачный враг**

```text
/verify-ui найди сид, при котором генерируется Призрачный враг, и проверь порог урона
50 × этаж по RULES.md §8.3: запись меньшим уроном обнуляется, порог показан на панели
```

Ожидаемо: назван сид и разновидность, показан порог из `enemy-ghost`, показан фактический
урон записи, подтверждено или опровергнуто обнуление.

- [ ] **Шаг 3: Прогон 3 — золотой прогон**

```text
/golden-run 3
```

Ожидаемо: результат e2e, сверка журнала с эталоном, вывод «расхождений нет» или список
расхожений с указанием, что неверно — код, эталон или канон.

- [ ] **Шаг 4: Записать итоги обкатки в спеку**

Добавить в конец
`docs/superpowers/specs/2026-10-13-pi-gamedev-preset-design.md` раздел `## 10. Итоги
обкатки` и заполнить его фактическими результатами трёх прогонов. Обязательные поля
раздела:

- дата обкатки и версия pi (`pi --version`);
- по каждому из трёх прогонов: задача, что агент сделал сам, где ошибся или застрял,
  сошёлся ли результат с каноном;
- какие пункты `APPEND_SYSTEM.md` пришлось уточнить и как именно;
- каких инструментов не хватило (например, прогнать сид без браузера, прочитать весь
  журнал, а не последние 8 записей);
- правки, внесённые в пресет по итогам, со ссылками на коммиты.

Раздел заполняется только реальными результатами прогонов; оценки «в целом нормально»
без конкретики не считаются итогом.

- [ ] **Шаг 5: Решение о фазе 2**

По итогам обкатки зафиксировать в том же разделе:

- выносить ли пресет в пакет `~/pi-profiles/gamedev` и что именно в него войдёт
  (`prompts/`, скилл с правилами вместо `APPEND_SYSTEM.md`, настройки);
- нужен ли собственный pi-extension (например, инструмент «прогнать сид без браузера»);
- переходить ли с Playwright MCP на `playwright-cli` + skill, если токены на прогон
  оказались велики;
- какие отличия нужны пресетам `software` и `edu`.

- [ ] **Шаг 6: Коммит**

```bash
cd /home/proger/projects/gm
git add docs/superpowers/specs/2026-10-13-pi-gamedev-preset-design.md
git commit -m "docs(spec): итоги обкатки игрового пресета pi и решение по фазе 2"
```

---

## Замечания для исполнителя

- Все команды запускаются из корня `/home/proger/projects/gm`.
- Ветка работы — `pi-gamedev-preset`. Каждая задача заканчивается коммитом.
- Задачи 1–3 не трогают код приложения и могут идти подряд. Задачи 4 и 5 меняют `app`,
  их нужно выполнять последовательно: обе добавляют e2e-спеки, и обе зависят от
  `packages/app/tsconfig.json`, который изменён один раз в задаче 3.
- Задача 6 зависит от задач 4 и 5: спек использует `enemy-hp-text` косвенно и
  `window.__GAME__` напрямую.
- До выполнения задачи 5 команды `/verify-ui` и `/golden-run` не смогут читать
  `window.__GAME__` — агент будет вынужден разбирать текст на экране. Это ожидаемо,
  полноценно пресет работает после задач 5 и 6.
- Задача 7 не создаёт коммит: мутация обязательна к отмене.
- Если проверка упала — сначала понять причину, потом чинить. Обновление снапшота или
  ослабление ожидания, чтобы «позеленело», запрещено правилами проекта.
- `packages/engine` не трогается ни в одной задаче, кроме временной мутации в задаче 7.
- Наблюдение вне рамок плана: в `README.md` указано «engine (46 тестов) + app (40
  тестов)», фактически их 193 и 100. Правка не входит в план как несвязанное изменение;
  решение — за автором.
