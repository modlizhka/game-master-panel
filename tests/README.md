# Test Infrastructure

**Engine**: Web DOM — TypeScript 7.0.2, React 19.3.1, Zustand 5.1.0, Vite 8.3.8
**Test Framework**: Vitest 5.1.0 (engine — node, app — jsdom); Playwright 1.65.1 (e2e)
**CI**: `.github/workflows/tests.yml` (игровые тесты, Node ≥22.12); `test.yml` (OCGS)
**Setup date**: 2026-11-16

## Directory Layout

```
tests/
  unit/           # Изолированные юнит-тесты (формулы, состояние, логика)
    engine/       # тесты @gm/engine (node-env)
    app/          # тесты @gm/app (jsdom)
  integration/    # Кросс-системные и save/load replay тесты
  smoke/          # Critical path список для /smoke-check gate
  evidence/       # Скриншоты и manual sign-off записи
```

Игровые тесты также живут рядом с модулями: `src/engine/**/*.test.ts`,
`src/app/**/*.test.{ts,tsx}` (Vitest projects include оба пути).

## Running Tests

```bash
npm install                 # workspaces src/engine + src/app
npm run test:game           # все игровые тесты (Vitest)
npm run test:engine         # только engine (node)
npm run test:app            # только app (jsdom)
npm run test:e2e            # Playwright e2e (@gm/app)
npm run typecheck           # tsc -b src/engine src/app
npm test                    # OCGS (plugins/hooks) + игровые
```

Генерация Registry (ADR-0008): `typecheck`, `test:game`, `test:engine`,
`test:app` предваряются `pre`-скриптами `npm run gen:registry`
(`node tools/gen-registry.mjs`); сборка app — `prebuild` workspace-пакета.
CI (`.github/workflows/tests.yml`): генерация → Typecheck → Game tests;
drift-сверка артефакт↔yaml — `registry_artifact_sync.test.ts` в прогоне.

## Test Naming

- **Files**: `[system]_[feature].test.ts` (kebab/camel системы)
- **Functions**: `test('[scenario] → [expected]')` / `describe` по системе
- **Example**: `tests/unit/engine/infrastructure_smoke.test.ts`

## Story Type → Test Evidence

| Story Type | Required Evidence | Location |
|---|---|---|
| Logic | Automated unit test — must pass | `tests/unit/engine/` или `src/engine/**/*.test.ts` |
| Integration | Integration test OR replay doc | `tests/integration/` |
| Visual/Feel | Screenshot + lead sign-off | `tests/evidence/` |
| UI | Manual walkthrough OR interaction test | `tests/evidence/` |
| Config/Data | Smoke check pass | `production/qa/smoke-*.md` |

## Инварианты тестов движка (ADR-0001/0002/0006)

- Engine-тесты — node-env, без DOM/таймеров/`Math.random`; вся случайность — seeded RNG.
- Два запуска одного сида и Action-последовательности → идентичные RunState/журнал.
- Превью не продвигает RNG; reject не меняет состояние.
- golden-run + мутационная проверка чувствительности (`docs/testing/golden-run.md`).

## CI

Игровые тесты — `.github/workflows/tests.yml` на каждый push/PR (Node ≥22.12).
OCGS-тесты — `.github/workflows/test.yml`. Падение тестов блокирует merge.

## Note

Example test `tests/unit/engine/infrastructure_smoke.test.ts` — инфраструктурный
smoke (PRNG determinism), не игровая механика. Канонические тесты пишутся через
`/dev-story` по мере реализации систем.