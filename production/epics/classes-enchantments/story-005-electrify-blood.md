# Story 005: Электризация и Магия крови — резолв при записи, цель E19

> **Epic**: Core — Classes & Enchantments
> **Status**: Complete
> **Layer**: Core
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~3 ч (M)

## Context

**GDD**: `design/gdd/classes-enchantments.md` (AC: сценарный тест триггера — запись для Электризации и Магии крови; Магия крови — цель выбирает Маг в конце хода, лечение получает выбранный живой персонаж; выбор мёртвого отклоняется E19; повторные Маги — цель Магии крови выбирает сам Маг)
**Requirement**: `TR-classes-005`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002: Детерминированный reducer + ADR-0007: Порядок урона
**ADR Decision Summary**: Электризация и Магия крови резолвятся при ЗАПИСИ («после банка», допущение канона §6.3), не после каждого броска. Электризация: урон = (сумма граней наэлектризованных) × (их количество), физический. Магия крови — лечение: цель выбирает сам Маг в конце хода (BLOOD_MAGIC_TARGET); выбранный персонаж лечится на сумму граней окровавленных костей; мёртвого воскресить нельзя (выбор мёртвого отклоняется). Магия крови — не урон, тип не назначается.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. Verification Required: резолв при записи; Магия крови лечит живого, мёртвый отклоняется; цель выбирает Маг; мутация «воскрешение» → тест падает.

**Control Manifest Rules (this layer)**:
- Required: Электризация/Магия крови резолвятся при ЗАПИСИ; Магия крови — цель Маг в конце хода, лечение сумма граней, мёртвый отклоняется; не урон.
- Forbidden: воскрешать мёртвого Магией крови; резолв Электризации/Магии крови после каждого броска; назначать тип урона Магии крови.
- Guardrail: reduce ≤ 5 мс; лечение O(кости).

---

## Acceptance Criteria

*From GDD `design/gdd/classes-enchantments.md` + RULES.md §6.3 (E19), scoped to this story:*

- [x] AC-1: Электризация резолвится при ЗАПИСИ (RECORD, «после банка»): урон = (сумма граней наэлектризованных костей) × (их количество); тип физический; отдельный мгновенный эффект (без множителей банка). Не после каждого броска.
- [x] AC-2: Магия крови — лечение: цель выбирает сам Маг в конце хода (BLOOD_MAGIC_TARGET target); выбранный живой персонаж лечится на сумму граней окровавленных костей; тип урона не назначается (не урон).
- [x] AC-3: Выбор мёртвого персонажа целью Магии крови отклоняется с русской причиной (воскресить нельзя, E19); состояние не меняется.
- [x] AC-4: Переброшенная кость теряет зачарование и не участвует в Электризации/Магии крови при последующей записи, пока не получит новое зачарование.
- [x] AC-5: Множитель Мага §6.2 применяется к урону Электризации и лечению Магии крови по enchantOwner (story 003); повторные Маги — цель выбирает Маг-владелец зачарования.

---

## Implementation Notes

*Derived from ADR-0002/0007 + RULES.md §6.3 (E19):*

- Электризация: при RECORD (turn-machine-007) собирает наэлектризованные кости (enchant='electrified'), величина = Σ граней × count; тип physical; instant-эффект в computeDamage (damage-order-006). Резолв именно при записи, не в суб-порядке броска.
- Магия крови: обработчик `BLOOD_MAGIC_TARGET` в reducer (gate фаза 'choice'/конец хода по LEGAL_PHASES); target — живой персонаж (hp>0); мёртвый (hp≤0) → reject «Магия крови не воскрешает мёртвого». Лечение = сумма граней окровавленных костей (enchant='blood') × множитель Мага (enchantOwner). HP target += величина (без потолка, Q12). Тип не назначается, через computeDamage урона не проходит.
- Цель выбирает Маг: BLOOD_MAGIC_TARGET отправляет Маг-владелец зачарования (повторные Маги E19 — каждый выбирает свою цель). Окно — конец хода.
- Переброс снимает electrified/blood (story 002); кость без зачарования не участвует.
- Множитель Мага (story 003) по enchantOwner; лечение без потолка (calculatedHp — база, не максимум).

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- Story 002: наложение/замена/переброс снимает зачарование.
- Story 003: множитель Мага §6.2.
- Story damage-order-006: Электризация instant physical без множителей банка.
- Story turn-machine-007: оркестрация RECORD (резолв Электризации при записи).
- Story turn-machine-009: конец хода (окно BLOOD_MAGIC_TARGET).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-11-24).*

- **AC-1**: Электризация при записи
  - Given: 2 наэлектризованные кости грани 3 и 4 (сумма 7, count 2)
  - When: RECORD
  - Then: урон 7×2=14 (physical) при записи; не после каждого броска
  - Edge cases: 1 кость грань 5 → 5×1=5; мутация «резолв после броска» → тест падает

- **AC-2**: Магия крови лечение
  - Given: окровавленные кости сумма граней 6; живой target HP 50
  - When: BLOOD_MAGIC_TARGET target
  - Then: target HP 56 (лечение 6); тип урона не назначен; не урон по врагу
  - Edge cases: лечение без потолка (HP выше calculatedHp допустим); мутация «Магия крови = урон» → тест падает

- **AC-3**: мёртвый отклоняется
  - Given: target HP ≤ 0 (мёртв)
  - When: BLOOD_MAGIC_TARGET target
  - Then: reject с русской причиной; state не изменён; воскрешения нет
  - Edge cases: мутация «воскрешение мёртвого» → тест падает

- **AC-4**: переброс снимает
  - Given: наэлектризованная/окровавленная кость переброшена
  - When: RECORD
  - Then: кость не участвует в Электризации/Магии крови (зачарование снято)
  - Edge cases: новое зачарование после переброса → участвует; мутация «участие после переброса» → тест падает

- **AC-5**: множитель и цель
  - Given: Маг ур.2 (×2), Электризация сумма 7 count 2; Магия крови сумма 6
  - When: RECORD / BLOOD_MAGIC_TARGET
  - Then: Электризация 14×2=28; лечение 6×2=12; цель выбирает Маг-владелец
  - Edge cases: множитель по enchantOwner; мутация «множитель не применён» → тест падает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/electrify_blood.test.ts` — 32 теста, все проходят (AC-1..5 + 5 мутационных проверок чувствительности с откатом os.tmpdir: «воскрешение мёртвого», «лечение с потолком», «Электризация после броска», «множитель по активному вместо enchantOwner», «переброшенная кость участвует»; изоляция/hardcode guard модуля)

**Verification (2026-11-24)**:
- `npm run typecheck` — зелёный
- `npm run test:engine` — 925/925 (39 файлов), включая reducer_contract (25)/gm_override (38)/mage_window (35)/mage_multiplier (27)/registry_pipeline/golden_run (golden-snapshot не менялся); engine_isolation/hardcode guard чистые
- `npm run test:game` — 928/928 (40 файлов)

**Implementation**:
- `src/engine/src/classes/electrify-blood.ts` (новый) — `electrifyMagnitude(table)` (Σ граней × count, §6.3), `electrifyInstants(table, party)` (отдельные InstantEffect 'electrified' по группам enchantOwner; вклад кости = грань × count, множитель mageMultiplier владельца; при одном владельце один эффект Σ×count), `electrifyDamage(table, party, ctx)` (computeDamage на пустой разбивке — без множителей банка, защиты врага действуют), `bloodHealAmount(table, party)` (Σ грань × mageMultiplier(enchantOwner), лечение; тип не назначается)
- `src/engine/src/core/reducer.ts` — обработчик `applyBloodMagicTarget` (case BLOOD_MAGIC_TARGET выведен из каркасной ветки): gate 'choice' (LEGAL_PHASES без изменений); мёртвый hp≤0 → reject «Магия крови не воскрешает мёртвого» referentially equal; цель вне партии → no-op (журнал, конвенция ENCHANT/CHEAT_FACE); живой → HP += bloodHealAmount без потолка (Q12), фаза не меняется; RNG не потребляется
- Резолв Электризации при RECORD оркеструет turn-machine-007 (функции величины готовы); окно конца хода BLOOD_MAGIC_TARGET — turn-machine-009; переброс снимает зачарование через clearEnchantment (story-002, оркестрация turn-machine-005/008)

**Deviations / вынужденные сопутствующие правки**:
- Dep-list мутант-загрузчиков reducer/replay минимально расширен новым import-edge `classes/electrify-blood` (13 загрузчиков: reducer_contract/gm_override/mage_window/mage_multiplier/new_run/replay/replay_serialize + damage_journal/desert_visibility/golden_run/init_run (2 загрузчика)/mode_equality/reducer_rng_gate + compile-фикстура reducer_contract): добавлена запись dep-list, строка rewriteSpecifiers и имя в цикле транзитивной перезаписи; ассерты и мутационные подстроки соседних тестов сохранены дословно.
- `tests/unit/engine/support/registry-hardcode-guard.ts` — allowlist структурных нулей electrify-blood (начальные суммы/счётчик/аккумулятор), структурного приращения `count += 1` и нуля границы жизни `hp <= 0` в reducer (file+pattern, прецедент classes-001/003).
- Цель вне партии: no-op с журналом вместо reject — конвенция каркасных обработчиков окна (ENCHANT/CHEAT_FACE/FISHING_ROD) и матрица легальности reducer_contract/policy_scaffold (blank-state партия пуста, действие в фазе choice обязано приниматься).

**Status**: [x] Created and passing (2026-11-24)

---

## Dependencies

- Depends on: Story 002 (зачарования), Story 003 (множитель), damage-order-006 (Электризация instant) must be DONE
- Unlocks: turn-machine-007 (резолв при RECORD), turn-machine-009 (окно цели)