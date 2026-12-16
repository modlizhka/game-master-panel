# Story 004: Структурно-разделяемый журнал с инкрементальной хеш-цепочкой

> **Epic**: Foundation — Engine Core
> **Status**: Complete
> **Layer**: Foundation
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/turn-machine.md` (AC детерминизма/отказов), `design/ux/master-panel.md` («Детерминированный replay»)
**Requirement**: `TR-turn-machine-015`, `TR-ux-019` (инфраструктурный аспект журнала)
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0010: Replay и персистентность (ревизия 2026-11-20); русские строки журнала — ADR-0001
**ADR Decision Summary**: `RunState.journal` — персистентная структура с разделением (сегменты фиксированного размера + tail + length + hash); append копирует только последний чанк + spine; инкрементальная хеш-цепочка `hash=H(prevHash,event)` (детерминированный некриптографический хеш, напр. FNV-1a); сравнение журналов O(1) по корневому хешу+длине. Плоский иммутабельный append `[...journal,e]` запрещён (O(N²) на лимите 10 МБ).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None (JSON; Storage — только app). Verification Required (ADR-0010): хеш-цепочка детерминирована; структурное разделение вместо плоского append.

**Control Manifest Rules (this layer)**:
- Required: журнал — структурно-разделяемый (сегменты + tail + length + hash), append O(чанк), инкрементальная хеш-цепочка `hash=H(prevHash,event)`; журнал — часть RunState, отдельного потока events нет.
- Forbidden: плоский append журнала `[...journal,e]`; полная сериализация RunState на каждом шаге replay; event-шина/второй владелец журнала.
- Guardrail: RunState + журнал ≤ 10 МБ на забег; reduce ≤ 5 мс / конец хода ≤ 16 мс.

---

## Acceptance Criteria

*From ADR-0010 Decision (ревизия 2026-11-20) + ADR-0001, scoped to this story (уточнения QL-STORY-READY):*

- [x] AC-1: `Journal = { segments, tail, length, hash }` (сегменты фиксированного размера, напр. 256); `appendEvent` копирует только tail-чанк + spine; прежние снимки разделяют неизменённые сегменты (структурное разделение наблюдаемо в тесте).
- [x] AC-2: Хеш-цепочка `hash=H(prevHash,event)` детерминирована: FNV-1a 32-bit (offset=2166136261, prime=16777619) над **канонической сериализацией события со стабильным порядком ключей**; одинаковые последовательности → одинаковый корневой hash и length; сравнение O(1) по корню+длине, при расхождении локализуется первый расходящийся сегмент/запись.
- [x] AC-3: Плоский append отсутствует; бюджет длинной последовательности: **N=100_000 append**, сериализованный журнал ≤ 10 МБ; per-append копирует ≤ chunk+spine ссылок (**структурная проверка счётчиком копий, не wall-clock** — не flaky); мутация на плоский `[...journal,e]` → счётчик копий O(N) на append → структурный тест падает (перф-деградация — вторичный сигнал).
- [x] AC-4: Строки событий журнала (GameEvent) — русские, формируются движком (ADR-0001).

---

## Implementation Notes

*Derived from ADR-0010 Decision:*

- Тип журнала из ADR: `segments: readonly (readonly GameEvent[])[]` (завершённые сегменты разделяются между снимками), `tail: readonly GameEvent[]`, `length: number`, `hash: string`. При заполнении tail — новый сегмент, spine копируется; завершённые сегменты не копируются.
- `appendEvent(j, e): Journal` — чистая функция; каждое событие несёт `hash = H(prevHash, event)`; `Journal.hash` — хеш последнего события. Каноническая сериализация события: стабильный порядок ключей (формат фиксируется реализацией и тестом, чтобы hash был воспроизводим).
- Сравнение журналов двух состояний — O(1) по корневому хешу + длине; при расхождении — поиск первого расходящегося сегмента/записи (используется replay foundation-replay).
- Инструментация счётчика копируемых ссылок — тестовая (не продуктовый код); мутация на плоский append выполняется в тестовой копии и откатывается.
- GameEvent.text — русская строка, формируется engine; reject-причины в журнал не попадают (ADR-0010).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 005: размещение `journal` в схеме RunState.
- Story 006: reducer добавляет события только принятых действий.
- serializeRun/replay/инкрементальное сравнение при проигрывании — эпик foundation-replay.
- Содержательные тексты игровых событий (урон/оценка/сгорание) — Core-эпики.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY, 2026-11-23). The developer implements against these — do not invent new test cases during implementation.*

- **AC-1**: Journal={segments,tail,length,hash}; appendEvent копирует tail+spine; структурное разделение
  - Given: пустой Journal; размер сегмента 256 (пример ADR-0010); последовательность из 600 событий
  - When: appendEvent по одному; сохранить снимки после 256-го, 257-го, 512-го, 600-го append
  - Then: форма {segments,tail,length,hash}; length растёт на 1; при заполнении tail создаётся новый сегмент; прежние снимки разделяют неизменённые сегменты (referential identity: segments[i] старого === segments[i] нового для завершённых); append копирует только tail-чанк + spine (≤256+spine ссылок)
  - Edge cases: append на границе сегмента (255→256→257); пустой tail; length=0; снимок до/после делит завершённые сегменты; мутация «копировать все сегменты» → тест разделения падает

- **AC-2**: хеш-цепочка hash=H(prevHash,event) детерминирована (FNV-1a); O(1) сравнение; локализация расхождения
  - Given: FNV-1a 32-bit (offset=2166136261, prime=16777619) над канонической сериализацией события (стабильный порядок ключей); две одинаковые последовательности из 1000 событий; пара, расходящаяся на событии №700
  - When: построить оба журнала; сравнить корневой hash+length; для расходящейся пары найти первое расхождение
  - Then: одинаковые последовательности → одинаковый корневой hash и length; сравнение O(1) (hash+length, без поэлементного обхода); при расхождении локализуется первый расходящийся сегмент/запись (№700)
  - Edge cases: пустой журнал (стартовый hash); одно событие; расхождение в первом/последнем событии; перестановка двух событий → другой hash; мутация H (другой prime) → детерминизм ломается, тест падает

- **AC-3**: плоский append отсутствует; бюджет длинной последовательности; структурная мутационная проверка
  - Given: N=100_000 append; бюджеты manifest: сериализованный журнал ≤10 МБ, per-append в рамках reduce ≤5 мс / конец хода ≤16 мс; инструментация счётчика копируемых ссылок
  - When: выполнить N appendEvent; измерить сериализованный размер; проверить отсутствие `[...journal,e]` в исходниках; мутация: заменить appendEvent на плоский `[...journal,e]`
  - Then: размер ≤10 МБ; per-append копирует ≤ chunk+spine ссылок (структурно, не flaky); плоский append отсутствует в коде; мутация → счётчик копий O(N) на append (O(N²) суммарно) → структурный тест падает (перф-деградация — вторичный сигнал)
  - Edge cases: N на границе лимита 10 МБ; пустой→полный сегмент; мутация откатывается; проверка детерминирована по числу копий (не по wall-clock); GC-churn не ломает бюджет

- **AC-4**: строки событий журнала (GameEvent) русские, формируются движком
  - Given: журнал, заполняемый движком через appendEvent/reduce (не UI); набор событий разных типов
  - When: прочитать все GameEvent.text после последовательности принятых действий
  - Then: каждая строка непустая и содержит кириллицу (/[а-яё]/i); строки формируются engine (не приходят из UI/app); числа/знаки препинания допустимы, латинских предложений нет
  - Edge cases: событие с числовыми параметрами (урон/грань) — текст русский; пустое событие запрещено; мутация «английская строка» → тест падает; reject-причины тоже русские (проверяется в Story 006 AC-2)

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/journal_structural.test.ts` — must exist and pass

**Status**: [x] Created and passing (2026-11-23): `tests/unit/engine/journal_structural.test.ts` — 19 test-функций (AC-1 ×6, AC-2 ×6, AC-3 ×4, AC-4 ×3); реализация `src/engine/src/core/journal.ts` (типы GameEvent/Journal, SEGMENT_SIZE=256, INITIAL_HASH='811c9dc5', emptyJournal, appendEvent O(чанк+spine), canonicalEventJson, fnv1a32, eventHash, journalsEqual O(1), firstDivergence). `npm run typecheck` — чисто (0 ошибок); `npm run test:engine` — 83/83 passed, 7/7 файлов (journal_structural 19/19, engine_isolation 20/20 не сломан, infrastructure_smoke, registry_tables_sync, rng-модули и реестр соседей). Бюджет AC-3: N=100_000 → сериализованный журнал 8 578 617 байт (8.18 МБ ≤ 10 МБ); per-append ≤ chunk+spine подтверждён Proxy-счётчиком копий на детерминированной выборке позиций (границы сегментов + глубокий spine до 99_999). Мутационная чувствительность доказана с откатом (временные копии в os.tmpdir, продукт не изменялся): «копировать все сегменты» → разделение падает; другой prime FNV → детерминизм ломается; плоский append → O(N) копий на append (1999 на 2000-м); «английская строка» → валидация AC-4 пропускает не-русский текст. Формат канонической сериализации зафиксирован тестом (params/text/type, сортировка ключей params).

---

## Dependencies

- Depends on: Story 001 must be DONE
- Unlocks: Story 005, Story 009; эпик foundation-replay (replay-сравнение по хеш-цепочке)

## Completion Notes
**Completed**: 2026-11-23
**Criteria**: 4/4 passing (AC-1 ×6 тестов, AC-2 ×6, AC-3 ×4, AC-4 ×3; все QA-кейсы покрыты, UNTESTED нет)
**Deviations**: (1) GameEvent несёт опциональное поле `hash` — звено цепочки штампуется appendEvent (ADR-0010: «каждое событие несёт hash»); в каноническую сериализацию не входит. (2) Структурный счётчик копий AC-3 на N=100_000 проверяется на детерминированной выборке из 15 позиций (полная прокси-инструментация квадратична по накладным расходам); весь прогон N=100_000 проверяется на размер ≤10 МБ/форму/хеш — проверка остаётся структурной, не wall-clock. (3) Валидация appendEvent бросает Error с русской причиной на невалидное событие (пустой/не-русский text, пустой type, неконечные числа) — инфраструктурный инвариант AC-4; reject-причины reducer в журнал не попадают (ADR-0010, scope Story 006).
**Test Evidence**: Logic — `tests/unit/engine/journal_structural.test.ts` (19 тест-функций, 4 мутационных паттерна с откатом); `npm run typecheck` чисто; `npm run test:engine` 83/83 passed (7 файлов). Промежуточная краснота общего typecheck/test:engine во время сдачи была вызвана синтаксической ошибкой в `tests/unit/engine/registry_generator.test.ts` (параллельная story реестра, вне scope story-004); к финальному прогону исправлена соседом, итог полностью зелёный.
**Verdict**: COMPLETE
