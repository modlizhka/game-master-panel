# Story 002: score_roll: участие экземпляра в комбинации (контракт типов)

> **Epic**: Feature — Custom Dice
> **Status**: Complete
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2 ч (S)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: score_roll получает фактические грани после применения разрешённого выбора и возвращает участие кубика в комбинации; эффекты типа не отменяют общую максимальную оценку; Стеклянный в незачётном остатке не считается участвовавшим)
**Requirement**: `TR-custom-dice-003`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 + ADR-0007
**ADR Decision Summary**: `scoreRoll(faces)` возвращает разбивку с экземплярами (scoring, Complete: ComboBreakdownEntry с dice id); dice-types потребитель: «участие конкретного экземпляра» — уже в структуре разбивки; здесь — контракты/тесты «грани после разрешённого выбора» (GUM/CHEAT/FISHING_ROD перед оценкой).

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Инвалидация оверрайда после замен — ADR-0002 (Complete).

**Control Manifest Rules (this layer)**:
- Required: оценка по фактическим граням после замен; максимальная разбивка не изменена типами.
- Forbidden: особый режим оценки для нестандартных; отмена канонической разбивки.
- Guardrail: —

---

## Acceptance Criteria

*From GDD, scoped to this story:*

- [x] AC-1: Разбивка содержит id экземпляров каждой комбинации; для смешанного стола (нестандартные+обычные) участие конкретного кубика идентифицируемо (базы/очки — §1 таблицы, типовые множители не применяются scoring'ом).
- [x] AC-2: Оценка идёт по фактическим граням после GUM_FACE/CHEAT_FACE/FISHING_ROD (замены применились до EVALUATE_ROLL); пересчёта задним числом нет.
- [x] AC-3: Стеклянный в незачётном остатке — не участвует ни в одной комбинации (предикат для story 003), множитель не применяется.
- [x] AC-4: Типы не меняют максимальную разбивку: 1,1,1,1,1 → роял независимо от стекла/камня; стрит требует 5 кубиков (E1 рука — регрессия).
- [x] AC-5: GM_OVERRIDE-разбивка валидируется по экземплярам (Complete-контракт), типы не дают новых правил легальности.

---

## Implementation Notes

*Derived from ADR-0002/0007 + score-roll.ts (Complete):*

- Хелпер: `participates(entry, dieId)` — **`src/engine/src/dice/participation.ts`** (модуль
  dice-слоя, как задумано в плане «в dice-types»). В `dice/types.ts` (файл закрыт story-001)
  предикат не размещён: он адресует `BreakdownEntry` из `core/state.ts`, а не модель типа §12,
  и добавление требовало бы правки существующего импорта закрытого файла. Модуль типослеп:
  читает только ссылки экземпляра (`ComboBreakdownEntry.dice` / `SingleBreakdownEntry.die`),
  тип/владелец/зачарование/счётчики в решение не входят (AC-3/AC-4).
- Контракт идентичности: предикат работает в обоих представлениях разбивки — позиционном
  `die-N` (выход `scoreRoll`, вход `validateBreakdown`) и id экземпляра стола
  (`state.bank.breakdown`, `GM_OVERRIDE`); перевод `die-N → id стола` делает `core/reducer`
  (`indexToId` при оценке), предикат сравнивает строки.
- Consumer-контракт для 003/004/006: `participates(entry, dieId)` && `entry.kind === 'combo'`
  — «своя комбинация» §12; одиночный экземпляр комбинацией не является (§1), поэтому на
  `kind: 'single'` эффекты Стеклянного/Обсидианового не срабатывают.
- Тесты: матрица «грани×типы стола → разбивка с id» (12 векторов × 4 раскладки типов) +
  «после CHEAT_FACE d=5 → сет пересобран по факту» (связка scoring-007 инвалидации) +
  регрессии E1 (стрит только при dice_count костях) и AC-3 (стеклянный в остатке).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- 003/004/005/006: сами эффекты (потребители участия).
- scoring-эпик: алгоритм разбивки (Complete).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: участие id
  - Given: стол [d1:1(glass), d2:1, d3:1, d4:5(ice), d5:2]
  - When: scoreRoll → разбивка
  - Then: сет из единиц — entries с dice ⊇ {d1,d2,d3}; одиночная 5 — d4; очки по §1 без ×2 стекла
  - Edge cases: d1 НЕ в « singles»-экземпляре сета (сет — одна группа)

- **AC-2**: фактические грани
  - Given: CHEAT_FACE d5→5; затем EVALUATE_ROLL
  - When: разбивка
  - Then: 5 в составе (появился сет пятёрок?), оценки по факту; оверрайд инвалидирован
  - Edge cases: FISHING_ROD-грань так же (сквозной кейс с artifacts)

- **AC-3**: незачётный остаток
  - Given: glass на грани 3 (незачётная)
  - When: partcipates(glass)
  - Then: false во всех экземплярах
  - Edge cases: мутация «×2 к банку» → падает в 003

- **AC-4**: максимум разбивки
  - Given: рояль из glass-костей; стрит при 4 костях (усечённая рука)
  - When: scoreRoll
  - Then: рояль 1000 (по номиналу 1); стрит невозможен (<5)
  - Edge cases: —

- **AC-5**: легальность оверрайда
  - Given: оверрайд с чужими id
  - When: validateBreakdown
  - Then: rejected (регрессия scoring)
  - Edge cases: —

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/dice-participation.test.ts` — must exist and pass

**Evidence (2026-12-13)**:

- Продукт: `src/engine/src/dice/participation.ts` — `participates(entry, dieId): boolean`
  (чистый типослепый предикат, только ссылки экземпляра; чисел нет — сканеры продуктов
  `engine-isolation` и `registry-hardcode` на модуле дают 0 нарушений, проверено тестом).
- Тест: `tests/unit/engine/dice-participation.test.ts` — **73 теста, все зелёные**
  (`npx vitest run --project engine tests/unit/engine/dice-participation.test.ts`:
  `Test Files 1 passed (1) / Tests 73 passed (73)`).
- Матрица AC-1: 12 векторов граней (рояли из единиц и двоек, сеты единиц/пятёрок/двоек/троек,
  каре единиц и двоек, оба стрита, «без группы», «все незачётные») × 4 раскладки типов
  (обычные; стекло/лёд/камень/обычный; камень/обычный/стекло; все нестандартные §12)
  = 48 проверок. Оракул по индексам стола
  пинит: род экземпляра, тип комбинации, очки (база §1 из Registry), точный набор
  участников, взаимоисключающее покрытие (кость — ровно в одном экземпляре либо в остатке),
  сумму `total`, ложность предиката для стороннего id.
- **AC-1**: матрица + `AC-1: контракт идентичности участников` — разбивка `scoreRoll`
  адресуется позиционными `die-N`, тот же предикат читает id стола после отображения
  reducer; QA-фикстура `[d1:1(glass), d2:1, d3:1, d4:5(ice), d5:2]` → сет `{d1,d2,d3}`
  одной группой, одиночная 5 — `d4`, `d5` в остатке, `total = combo_scores.set[1] +
  single_face_scores[5]` (без ×2 стекла), `d1` не входит ни в один одиночный экземпляр.
- **AC-2**: `CHEAT_FACE d5 2→5` + `EVALUATE_ROLL` → `state.bank.breakdown` ссылается на
  id стола (`d1..d5`), сет `{d1,d2,d3}` + одиночная 5 = `d5`, камень `d4` не участвует
  ни в одном экземпляре; `FISHING_ROD` (грань 1 из истории врага) вводит `d3` в сет —
  до замены кость стояла в остатке; `GUM_FACE`: принятое действие в фазе `roll` не
  создаёт снимка оценки (`bank.breakdown` пуст, `overrideBreakdown` null), участие
  проверяется на фикстуре стола с уже выбранной гранью; «пересчёта задним числом нет» —
  после `EVALUATE_ROLL` `CHEAT_FACE` отклонён (русская причина, `state` referentially
  equal, `bank.breakdown` — та же ссылка); отдельным тестом подтверждено, что замена
  грани инвалидирует оверрайд и участие после этого читается из авто-разбивки новых
  граней (сам предикат легальности/инвалидации — `tests/unit/engine/gm_override.test.ts`,
  не дублируется).
- **AC-3**: стеклянный на незачётной грани — `participates` ложна во всех экземплярах,
  кость в `leftover`; через `EVALUATE_ROLL`: `bank.current === combo_scores.set[1] +
  single_face_scores[5]` (ситуативный множитель не применён), стеклянный остался на столе;
  контраст — тот же сет со стеклянным участником даёт `bank.current ===
  combo_scores.set[1] * damage_multipliers.situational_die_multiplier +
  single_face_scores[5]`, т.е. участие и есть дискриминатор множителя.
- **AC-4**: рояль `1,1,1,1,1` из стеклянных/ледяных/каменных/обсидиановых — единственная
  группа всех `dice_count` костей, `combo_scores.royal[1]` (1000 по реестру), остаток пуст;
  разбивка идентична обычному столу при тех же гранях (матрица целиком, deep-equal);
  усечённая рука `[1,2,3,4]` и `[2,3,4,5]` (4 кости) — ветвь стрита недостижима, только
  одиночные зачётные (регрессия E1); каре при 4 костях остаётся каре.
- **AC-5**: для всех 12 векторов × 4 раскладок `validateBreakdown` истинен и на
  авто-разбивке, и на альтернативной «все зачётные одиночными»; оверрайд с чужим id стола,
  с двойным использованием кости и с незачётной гранью в одиночном экземпляре — ложен и
  отклоняется reducer'ом (`state` referentially equal) на любой раскладке типов; принятый
  не-авто оверрайд (`сет {d2,d3,d4} + одиночная d1(glass) + d5`) читается тем же
  предикатом: стеклянный вне комбинации не участник → «своей комбинации» для него нет.
- **Мутационная чувствительность** (копии в `os.tmpdir`, откат `rmSync`): мутант
  «одиночный экземпляр ни для кого не участник» ломает покрытие AC-1 (`[1,1,1,1,0]` →
  `[1,1,1,0,0]`); мутант «все кости участвуют в любой комбинации» ломает AC-3 (кость
  остатка становится участником).
- Инфраструктура (20:38, до смены состояния дерева смежными исполнителями):
  `npm run typecheck` — чисто; базовый `npm run test:engine` до правки — 58 файлов /
  1529 тестов зелёные; `npm run test:game` — **61 файл / 1634 теста зелёные**,
  `golden_run.test.ts` (`tests/integration/engine/golden_run.snapshot.json`) цел.
- Повторная проверка после доработки тестов (20:45): `tests/unit/engine/dice-participation.test.ts`
  — 73/73 зелёные; `npx tsc --noEmit -p tests/tsconfig.json` по файлам истории — 0 ошибок.
  Полный `npm run typecheck`/`test:game` в этот момент красные **по чужим in-flight**
  правкам (run/* + MapNode: `tests/integration/engine/init_run.test.ts`,
  `tests/integration/engine/mode_equality.test.ts`, `tests/unit/engine/runstate_schema.test.ts`
  — `generateRun` не экспортируется, `content` обязателен в `MapNode`); к истории отношения
  не имеют, файлы не трогались.
- Отклонение от плана: хелпер размещён в `src/engine/src/dice/participation.ts`, а не
  в `dice/types.ts` (файл закрыт story-001, предикат адресует `BreakdownEntry`, а не
  модель типа §12) — см. Implementation Notes. Полная механика `GUM_FACE` (замена грани
  действием) — вне story-002 (Feature dice-types/artifacts), здесь контракт проверен на
  фикстуре стола с заменённой гранью.

**Status**: [x] Created and passing (73 tests, 2026-12-13)

---

## Dependencies

- Depends on: Story 001; dice-scoring-001/007 (Complete)
- Unlocks: Stories 003, 004, 005, 006
