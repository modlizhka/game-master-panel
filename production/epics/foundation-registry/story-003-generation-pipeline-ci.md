# Story 003: Явная цепочка генерации перед typecheck/test и сборка Vite 8

> **Epic**: Foundation — Registry
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: cross-cutting (все `design/gdd/*.md`); инфраструктурное требование эпика
**Requirement**: `TR-dice-scoring-010` (аспект data-driven доступности: typecheck/test исполняются на актуальном Registry)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0008: Data-driven конфигурация реестра (ревизия 2026-11-20)
**ADR Decision Summary**: npm `prebuild` автозапускается ТОЛЬКО перед `build` и не покрывает `tsc -b`/`tsc --noEmit`/`vitest` — генерация вызывается ЯВНО во всех корневых командах: `typecheck` и `test:game`/`test:engine` предваряются шагом `node tools/gen-registry.mjs` (или `pretest`/`pretypecheck`-скрипты). Артефакт коммитится + CI-сверка дрейфа (Story 002) — двойная гарантия актуальности.

**Engine**: Web DOM — TypeScript 7.0.2, Vite 8.3.8, Vitest 5.1.0 | **Risk**: MEDIUM (Vite 8 сборка — сверено с modules/vite.md; генератор вне Vite, LOW)
**Engine Notes**: Post-Cutoff APIs Used: Vite 8 — Rolldown/Oxc, `build.rolldownOptions` (сверено с `docs/engine-reference/web/modules/vite.md`; `build.rollupOptions` — deprecated-алиас, не использовать). Verification Required: сборка Vite 8 проходит с сгенерированным модулем.

**Control Manifest Rules (this layer)**:
- Required: игровые значения — data-driven из реестра (типизированный Registry из entities.yaml) — source: technical-preferences + architecture.md Phase 2 (ADR-0008).
- Forbidden: хардкод игровых значений; Vite-плагин генерации вместо plain node-скрипта (dev/build-расхождение наличия файла) — source: ADR-0008.
- Guardrail: тесты engine исполняются в node-окружении Vitest без браузера/DOM; сборка app — Vite 8 без deprecated-опций.

---

## Acceptance Criteria

*From ADR-0008 Decision (ревизия 2026-11-20) + EPIC foundation-registry Definition of Done, scoped to this story:*

- [x] AC-1: Корневые команды `typecheck`, `test:game`, `test:engine` (и `test:app` как часть test:game) явно предваряются генерацией `node tools/gen-registry.mjs` (pre-скрипты или явная цепочка в команде); запуск команды на удалённом/неактуальном артефакте сначала регенерирует его, затем исполняет tsc/vitest. `prebuild`-only автозапуск не используется как единственное покрытие.
- [x] AC-2: CI (`.github/workflows/tests.yml`) исполняет typecheck и test:game после генерации; drift-тест Story 002 входит в прогон и валит CI при расхождении артефакта с yaml.
- [x] AC-3: Сборка Vite 8 (`npm run build --workspace @gm/app`) проходит с сгенерированным модулем Registry; конфигурация использует `build.rolldownOptions` (не deprecated `build.rollupOptions`); engine-модуль registry статически импортируется без runtime YAML-парсера.

---

## Implementation Notes

*Derived from ADR-0008 Decision + engine-reference/web/modules/vite.md:*

- npm lifecycle: `prebuild` срабатывает только перед `build`; `tsc -b`/`tsc --noEmit`/`vitest` его не триггерят. Решение ADR — явный шаг генерации во всех корневых командах: `pretypecheck`/`pretest:game`/`pretest:engine`/`pretest:app` (или `node tools/gen-registry.mjs && …` в самих командах). Выбрать один механизм и покрыть все команды единообразно.
- Команда `test` (OCGS + игровые) агрегирует test:game — покрытие наследуется; отдельные OCGS-тесты (plugins/hooks) генерацию не требуют.
- Генерация идемпотентна и детерминирована (Story 001): повторный запуск перед каждым typecheck/test не создаёт diff на чистом репозитории; `*.tsbuildinfo`/incremental стабильны.
- Vite 8: конфиг app (`src/app/vite.config.ts`) создаётся/проверяется с `build.rolldownOptions` (Rolldown/Oxc — post-cutoff, сверено с modules/vite.md). Registry — статический TS-модуль engine-пакета; runtime-парсинг yaml в бандл не попадает.
- CI-workflow уже вызывает `npm run typecheck` и `npm run test:game` — после wiring pre-скриптов генерация покрыта без правки workflow (проверить фактический порядок шагов).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 001: механика генератора/детерминизм вывода.
- Story 002: тип Registry, drift-тест (здесь — только wiring цепочки и его присутствие в CI-прогоне).
- Story 004: сканер запрета хардкода.
- UI/screens app — Presentation-эпик; здесь app-сборка проверяется на пустом workspace-каркасе с импортом Registry.

---

## QA Test Cases

*Written at story creation (QL-STORY-READY, inline QA-оценка, full mode, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: явная генерация перед typecheck/test:game/test:engine/test:app
  - Given: корневой package.json с wiring генерации; закоммиченный артефакт
  - When: (a) запустить `npm run typecheck`, `npm run test:game`, `npm run test:engine`, `npm run test:app`; (b) временно удалить/испортить артефакт и запустить `npm run typecheck` и `npm run test:engine`
  - Then: (a) все команды проходят, генерация исполняется до tsc/vitest (порядок подтверждён логом/скриптом); (b) артефакт восстановлен генерацией, команды проходят; после отката мутации репозиторий чист
  - Edge cases: `prebuild`-only вариант НЕ покрывает tsc/vitest (негативная проверка: без wiring typecheck на удалённом артефакте падает); повторная генерация не создаёт diff (детерминизм); OCGS-тесты (plugins/hooks) не требуют генерации и не ломаются

- **AC-2**: CI-прогон включает генерацию и drift-сверку
  - Given: `.github/workflows/tests.yml` (шаги Typecheck, Game tests); wiring AC-1
  - When: проверить последовательность шагов workflow и состав test:game; локально воспроизвести CI-цепочку (npm install → typecheck → test:game)
  - Then: генерация предшествует typecheck и test:game; drift-тест Story 002 и registry_tables_sync.test.ts входят в прогон test:game; расхождение артефакт↔yaml валит прогон
  - Edge cases: CI на чистом checkout (артефакт закоммичен) проходит без ручной генерации; правка yaml без регенерации → CI красный именно на drift-тесте

- **AC-3**: сборка Vite 8 с Registry, без deprecated-опций
  - Given: `src/app` workspace (vite 8.3.8); сгенерированный registry.ts; импорт Registry в app-каркасе
  - When: запустить `npm run build --workspace @gm/app`; проверить конфиг и бандл
  - Then: сборка проходит; конфиг использует `build.rolldownOptions` (нет `build.rollupOptions`); в бандле нет runtime YAML-парсера (yaml не попадает в dependencies app-бандла); Registry доступен статическим импортом
  - Edge cases: отсутствие сгенерированного файла до сборки → prebuild/явная генерация создаёт его (сборка не падает на missing module); deprecated `build.rollupOptions` в конфиге → нарушение (проверяется статически)

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/registry_pipeline.test.ts` — создан, 11 тестов, все проходят (QA AC-1…AC-3: wiring команд/CI + сборка Vite 8 в песочнице; drift story-002 не дублируется — проверяется цепочка). Smoke-документ не потребовался: автотест сборки выполняется в vitest.

**Status**: [x] Complete (2026-11-23)

**Evidence**:
- AC-1 wiring: корневой package.json — `gen:registry: node tools/gen-registry.mjs`; `pretypecheck`/`pretest:game`/`pretest:engine`/`pretest:app` = `npm run gen:registry` (единый механизм); `test` агрегирует test:game — покрытие наследуется; OCGS-тесты (plugins/hooks) pre-скриптов не имеют. `prebuild` @gm/app = `node ../../tools/gen-registry.mjs` (тот же генератор, не Vite-плагин). Песочница (копия репозитория в os.tmpdir, node_modules — symlink): (a) удалённый артефакт + `npm run typecheck` → генерация в логе предшествует `tsc -b`, артефакт восстановлен побайтово, команда зелёная; (b) испорченный артефакт + `npm run test:engine` → генерация до `vitest run`, артефакт восстановлен, прогон зелёный (вложенный прогон ограничен tests/unit/engine — без рекурсии интеграционных цепочек); (c) негативная проверка prebuild-only: без pretypecheck/gen:registry typecheck на удалённом артефакте падает (tsc не триггерит prebuild); (d) повторный gen:registry не создаёт diff артефакта (детерминизм story-001); (e) OCGS test:hooks без wiring и без артефакта проходит. Мутации только в песочнице, полный откат; закоммиченные файлы не изменяются.
- AC-2 CI: `.github/workflows/tests.yml` — Node 22.12 (≥22.12 по Vite 7+/8); порядок шагов npm install → Generate Registry (gen-registry.mjs) → Typecheck → Game tests (Vitest); pre-скрипты корня дублируют гарантию генерации в CI. Состав test:game: engine-проект vitest включает tests/integration/engine/** (drift story-002 registry_artifact_sync) и tests/unit/engine/** (registry_tables_sync). Мутационная проверка в песочнице: правка yaml dice_count без регенерации + raw vitest (без pre-скрипта) → прогон красный именно на drift-тесте («registry drift», FAIL registry_artifact_sync); после отката yaml сверка снова зелёная.
- AC-3 Vite 8: `src/app/vite.config.ts` создан — `build.rolldownOptions` (Rolldown/Oxc, modules/vite.md); deprecated-опции (`rollupOptions:`/`esbuild:`/`manualChunks:`) отсутствуют (статическая проверка код-обращений). `src/app/index.html` + каркас `src/app/src/index.ts` со статическим импортом `registry` из `@gm/engine/src/data/registry` (прямой путь: re-export из index.ts отложен до интеграционной волны, index.ts не тронут). `npm run build --workspace @gm/app` в песочнице с удалённым артефактом: prebuild генерирует до `vite build`, сборка зелёная (5 модулей, dist/assets); бандл содержит данные Registry (dice_count), маркеры runtime YAML-парсера (parseDocument/YAMLParseError/entities.yaml) отсутствуют. App smoke `src/app/src/index.test.ts` (jsdom): Registry статически доступен, каркас монтирует data-driven значение из Registry в #root.
- Верификация (2026-11-23): `npm run typecheck` — чисто; `npm run test:engine` — 11 файлов, 149 тестов, зелёные; `npm run test:game` — 12 файлов, 152 теста, зелёные; `npm run test:app` — 3 теста, зелёные; `npm test` (OCGS plugins/hooks + игровые) — exit 0; `npm run build --workspace @gm/app` — Vite 8.3.8, сборка зелёная. Существующие тесты не сломаны (engine_isolation/rng_prng_contract/rng_nextint/journal_structural/registry_generator/registry_artifact_sync/registry_tables_sync/infrastructure_smoke).
- Отклонения/инфраструктурные дополнения: (1) добавлена dev-зависимость корня `jsdom@31.0.1` — app-проект vitest объявлен как jsdom, но пакет отсутствовал (test:app был красным «no test files»/среда); без него AC-1 «test:app проходит» недостижим. (2) `vitest.config.mts`: engine-проекту `fileParallelism: false` — интеграционные pipeline-тесты мутируют артефакт/scripts в песочнице, последовательное исполнение файлов исключает гонки чтения siblings (app-проект не затронут). (3) Артефакт/файлы спринта untracked в git-индексе (не ignored) — коммит выполняет автор/lead, implementer-агент git-коммитов не делает. (4) index.ts engine не тронут (параллельная работа engine-core); app импортирует registry прямым путём.

---

## Dependencies

- Depends on: Story 001 (генератор), Story 002 (артефакт + drift-тест) must be DONE
- Unlocks: Core/Feature-эпики (гарантированно актуальный Registry в каждом прогоне); Epic DoD (сборка Vite 8)
