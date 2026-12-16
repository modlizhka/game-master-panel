# Story 004: Удочка §10: замена грани, история д6, возврат из Болота, заряд

> **Epic**: Feature — Artifacts
> **Status**: Ready
> **Layer**: Feature
> **Type**: Integration
> **Manifest Version**: 2026-11-20
> **Estimate**: ~4 ч (L)

## Context

**GDD**: `design/gdd/artifacts.md` (AC: тесты Удочки проверяют единственную каноническую механику §10: замена грани своего кубика гранью кубика д6 врага с последнего завершённого хода (кроме Каменного и временных — E3) в окне после принятия броска и до оценки; недоступность до первого хода врага; сброс зачарования; необратимое превращение нестандартного кубика в обычный с обнулением счётчиков; неизменность обязательства и состава следующего броска; лимит один раз за бой; альтернативный возврат затопленного кубика с исходными свойствами за тот же заряд (затопленный Каменный не вытягивается — E2); очистка истории при начале боя)
**Requirement**: `TR-artifacts-005`, `TR-artifacts-003`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002 (ревизия 2026-11-20)
**ADR Decision Summary**: FISHING_ROD {target, source: EnemyDieRef|'swamp'} — тип union (есть); фаза 'accepted' (LEGAL_PHASES); замена грани инвалидирует GM_OVERRIDE (story-003 контракт реализован, replaceFaceInvalidating); «полная механика — Feature artifacts/dice-types» (комментарий reducer 1855); заряд `charges.fishingRodUsed` — схема есть, наполнение здесь.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Зависимости: run-004 (enemyDiceHistory, очистка при бое), run-007 (flooded-источник), dice-types (необратимое превращение типа — контракт d-008/d-001).

**Control Manifest Rules (this layer)**:
- Required: окно/источники/сброс зачарования/1 за бой/тот же заряд для Болота.
- Forbidden: Каменный/временные как источник; использование до первого хода врага; переброс-семантика (обязательства не меняются); возврат затопленного Каменного (E2).
- Guardrail: O(1); заменa сохраняет id/владельца кубика (мутация экземпляра).

---

## Acceptance Criteria

*From GDD + RULES.md §10, scoped to this story:*

- [ ] AC-1: Легальность: фаза 'accepted' (после принятия броска, до EVALUATE_ROLL), владение rod активным, `!fishingRodUsed`, `battle.enemyDiceHistory.length > 0` (после первого завершённого хода врага) иначе reject «враг ещё не бросал кубики (§10)».
- [ ] AC-2: Замена: target — свой кубик; source.index — грань из истории (только д6 врага: Каменные/временные в историю не попадают — run-004 AC-2); `face := history[index]`; зачарование target сбрасывается (enchant/enchantOwner=null); не-свой/пустой index — reject.
- [ ] AC-3: Необратимость типа: если target нестандартный — `type := 'normal'`, iceCounter=0, до конца забега (в т.ч. следующий бой); normal остаётся normal.
- [ ] AC-4: Замена ≠ переброс: обязательства (§3.3), состав/обязательность следующего броска не изменены; банк сохранён; GM_OVERRIDE инвалидирован (регрессия); оценка по фактическим граням после замены (связка scoring-007).
- [ ] AC-5: Болото: `source:'swamp'` — возврат затопленного кубика (run-007 контракт) с исходным типом/свойствами за тот же заряд; затопленный Каменный → reject E2; чередование замена→возврат в одном бою — второй отклонён.
- [ ] AC-6: Заряд/история: fishingRodUsed=true после применения; второй вызов — rejected с причиной; новый бой — сброс заряда и истории; replay идентичен.

---

## Implementation Notes

*Derived from ADR-0002 + §10 + каркас reducer FISHING_ROD (1854):*

- Доработать обработчик: гейт AC-1 (владение/фаза/заряд/история), фильтрация источников (история уже чистая — run-004), сброс зачарования, `normal-превращение` (dice-types контракт: мутация экземпляра с сохранением id/owner), болотная ветка (`retrieveFlooded` run-007), расход заряда, reject-тексты (§10).
- Текущий каркас меняет грань без заряда/гейтов — замена поведением (не добавление второго пути).
- Инвалидация оверрайда — через существующий replaceFaceInvalidating (story-003 dice-scoring контракт, Complete).
- Свой кубик: target.owner === state.active (или правило «своего»? — канон «одного своего кубика»; owner-проверка + мёртвый владелец — вне состава стола (не бросает)).
- Тесты: `tests/integration/engine/fishing-rod.test.ts`.

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 005: E23-предложение.
- run-004/007: наполнение истории/болота (зависимости).
- dice-types: поведение превращённого кубика далее (счётчики и т.п. — контракт превращения здесь).
- Пустыня-вслепую — run-009 (применимость подтверждается там же).
- UI-кнопка — Presentation.

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: гейт окна
  - Given: accepted-фаза без хода врага (history=[]) / с history; фазы roll/choice
  - When: FISHING_ROD
  - Then: до истории — rejected (§10); accepted+history+владение+заряд — принят; вне фаз — rejected
  - Edge cases: без rod у активного — reject «артефакт не принадлежит»

- **AC-2**: замена и зачарование
  - Given: свои d1(грань 3, enchant burning), d2(обычный); история [2,5,6] (d6 врага)
  - When: FISHING_ROD{target:d1, source:{index:1}}
  - Then: d1.face=5; enchant=null; id/owner сохранены; журнал русское событие
  - Edge cases: source.index=9 → rejected; target чужого кубика → rejected; источник «Каменного/временного» невозможен structurally (run-004)

- **AC-3**: превращение
  - Given: target — Стеклянный (enchant был) / Ледяной iceCounter=2
  - When: замена
  - Then: type=normal, iceCounter=0; следующий бой — всё ещё normal (необратимо до конца забега); normal-target остаётся normal
  - Edge cases: мутация «тип восстановится в новом бою» → падает

- **AC-4**: не-переброс
  - Given: бросок принят с обязательством Дубля; оверрайд выбран
  - When: FISHING_ROD
  - Then: обязательства следующие (Дубль-классификация пересчитана по фактическим граням §3.2 п.4 — scoring-007 контракт: авто-разбивка новых граней); банк/фаза active не изменены; GM_OVERRIDE сброшен
  - Edge cases: замена делает грань зачётной → обязательства могут исчезнуть — это следствие фактических граней, не «снятие» (тест фиксирует)

- **AC-5**: болото
  - Given: flooded glass (run-007); rod не использован
  - When: FISHING_ROD{target:?, source:'swamp'}
  - Then: glass возвращён с типом/enchant; fishingRodUsed=true; последующая замена грани — rejected (тот же заряд); flooded stone → rejected E2
  - Edge cases: нет затопленного — reject; «swamp» вне Болота — reject

- **AC-6**: заряд/бой/replay
  - Given: rod использован; конец боя; новый бой (history очищена, charges reset)
  - When: rod снова (после хода врага)
  - Then: легален; replay полного бега — те же замены
  - Edge cases: мутация «заряд не сбрасывается» → падает

---

## Test Evidence

**Story Type**: Integration
**Required evidence**:
- Integration: `tests/integration/engine/fishing-rod.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: run-004, run-007; dice-types-001 (экземпляр/превращение-контракт); turn-machine-004 (окно accepted, Complete)
- Unlocks: Story 005, 008
