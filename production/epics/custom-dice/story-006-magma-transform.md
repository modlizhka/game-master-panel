# Story 006: Магмовый E13: огонь=грань, Оледенение→Обсидиановый (идентичность)

> **Epic**: Feature — Custom Dice
> **Status**: Ready
> **Layer**: Feature
> **Type**: Logic
> **Manifest Version**: 2026-11-20
> **Estimate**: ~2.5 ч (M)

## Context

**GDD**: `design/gdd/custom-dice.md` (AC: Магмовый — урон огнём = грань при ЗАПИСИ, превращение в Обсидиановый от Оледенения на нём (E13, водная ветвь неактивна); при превращении сохраняются владелец и идентичность экземпляра; одновременно не создаются два кубика)
**Requirement**: `TR-custom-dice-006`
*(Requirement text lives in `docs/architecture/tr-registry.yaml` — read fresh at review time)*

**ADR Governing Implementation**: ADR-0002
**ADR Decision Summary**: мутация типа существующего экземпляра (id/owner/face/enchant сохранены), «вода» — зарезервированная неактивная ветвь (типа вода нет); превращение — при наложении Оледенения (ENCHANT frozen Магом) на Магмовый.

**Engine**: Web DOM — TypeScript 7.0.2 (чистый TS) | **Risk**: LOW
**Engine Notes**: Post-Cutoff APIs Used: None. classes-002 (ENCHANT, Complete) — точка вызова трансформации; «Оледенение урон сразу» + превращение — два разных события (§6.3 урон зачарования; §12 мутация типа).

**Control Manifest Rules (this layer)**:
- Required: сохранение владельца/идентичности; огонь=грань при RECORD.
- Forbidden: второй экземпляр; «от урона водой» — не реализовывать (неактивна); превращение от Огня/Поджигания.
- Guardrail: —

---

## Acceptance Criteria

*From GDD + RULES.md §12 (E13), scoped to this story:*

- [ ] AC-1: ENCHANT frozen на Магмовый: кубик становится Обсидиановым (type='obsidian'), id/owner/face сохранены, стол не изменил размер; enchant=frozen? — Оледенение наложено (зачарование остаётся по общим правилам §6.3) ИЛИ поглощается превращением: GDD не говорит; зафиксировать «зачарование применяется по общим правилам, тип мутируется» (обогащающий assert) — поведение синхронизировать с classes (Оледенение урон сразу).
- [ ] AC-2: Урон при ЗАПИСИ: огонь = выпавшая грань (отдельный экземпляр §4, как Ледяной-зеркало, d-005 паттерн).
- [ ] AC-3: Водного канала нет (типа «вода» в damage_types нет — структурно; тест-каталог типов).
- [ ] AC-4: Превращённый ведёт себя как Обсидиановый с этого момента (раскол 1/6, мгновенный участия — d-004).
- [ ] AC-5: Поджигание на Магмовый — легально по общим правилам (запрета нет); не превращает; replay.

---

## Implementation Notes

*Derived from ADR-0002 + §12 [ДОПУЩЕНИЕ E13]:*

- `src/engine/src/dice/magma.ts`: `applyFrostTransform(state, dieId): state` — вызов из applyEnchantment при frozen && type==='magma' (classes-кросс правка точечная); чистая мутация type (иммутабельно-копия стола).
- Урон при RECORD — как ice-путь (d-005 контракт), тип fire.
- Комментарий: «ветвь вода — заготовка (типа нет)».

---

## Out of Scope

*Handled by neighbouring stories — do not implement here:*

- d-004: поведение обсидиана после превращения (контракт).
- classes-002: окно Мага (Complete; вызов).
- run/loкации — Айсберг×Магмовый (Оледенение в Айсберге легально, тушение — burning; превращение работает — регрессия-кейс).

---

## QA Test Cases

*Written by qa-lead at story creation (QL-STORY-READY inline, 2026-12-09).*

- **AC-1**: превращение
  - Given: Магмовый d7 (owner c1, face 4, enchant=null); Маг налагает frozen
  - When: ENCHANT
  - Then: d7.type=obsidian (id/owner/face те же); стол тот же размер; журнал; второй кубик не создан
  - Edge cases: frozen на Ледяной — reject (classes-006, регрессия); frozen на Магмовый повторно (уже obsidian) — общих правил Оледенения

- **AC-2**: огонь=грань
  - Given: Магмовый face 5 в составе; RECORD
  - When: события
  - Then: fire-экземпляр величины 5, ×2/шкалы не применяются; ghost отдельно
  - Edge cases: зеркало Ледяному

- **AC-3**: нет воды
  - Given: каталог damage_types (§4: физ/огонь/холод/святой)
  - When: grep/тип
  - Then: 'water' отсутствует; ветвь не реализована
  - Edge cases: —

- **AC-4**: пост-поведение
  - Given: превращённый obsidian; следующий EVALUATE_ROLL участие (сет)
  - When: прогон fixed split
  - Then: мгновенный участия + раскол 1/6 (d-004 правила)
  - Edge cases: iceCounter не создаётся (не лёд)

- **AC-5**: поджигание
  - Given: Магмовый; ENCHANT burning
  - When: applyEnchantment
  - Then: легально (тип не меняется); тик R8 обычный; replay идентичен
  - Edge cases: Айсберг: burning reject (classes-006), но frozen-превращение работает

---

## Test Evidence

**Story Type**: Logic
**Required evidence**:
- Logic: `tests/unit/engine/magma-transform.test.ts` — must exist and pass

**Status**: [ ] Not yet created

---

## Dependencies

- Depends on: Stories 001, 004; classes-002 (Complete, точка вызова)
- Unlocks: Story 010
