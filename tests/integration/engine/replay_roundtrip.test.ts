import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { journalsEqual } from '../../../src/engine/src/core/journal';
import { equalModuloMode } from '../../../src/engine/src/core/mode-equality';
import { rollPolicy } from '../../../src/engine/src/core/policy';
import { reduce } from '../../../src/engine/src/core/reducer';
import { importRun, replay, serializeRun, validateRecord } from '../../../src/engine/src/core/replay';
import type { RunRecord } from '../../../src/engine/src/core/replay';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { DieId, Face, RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';

// Story-005 (foundation-replay) AC-1: end-to-end экспорт/импорт партии.
// serializeRun (story-001) → JSON.stringify → JSON.parse → importRun/validateRecord
// (валидация структуры RunRecord) → replay (story-003). Источник — ADR-0010
// (ревизия 2026-11-20, экспорт/импорт JSON без потери порядка), ADR-0006
// (equalModuloMode), control-manifest Foundation, GDD ux/master-panel
// («Детерминированный replay»). QA-кейсы story (QL-STORY-READY 2026-11-23).
//
// SCOPE (Foundation-каркас): из blank-state после INIT_RUN достижима только фаза
// 'altar' (переход altar→roll DEFERRED Core turn-machine). Поэтому:
// - полный replay(record) от createInitialState — на Foundation-достижимой записи
//   (INIT_RUN + SET_AUTO_ROLLS); порядок/сид/версия сохраняются, same-mode final
//   deep-equal исходному;
// - броски (ROLL/ENTER_FACES), GM_OVERRIDE и целевой FISHING_ROD — на фикстурах
//   фазы 'roll'/'accepted' (паттерн story-009 mode_equality / replay_modes):
//   кросс-режимная пара с одинаковыми фактическими гранями → equalModuloMode=true.
//   Записи с GM_OVERRIDE.breakdown/FISHING_ROD.target проходят JSON round-trip
//   без потерь; полный replay от blank-state отказывает на шаге броска фазовым
//   gate (altar→roll DEFERRED Core turn-machine) — граница задокументирована.
// Все проверки детерминированы (фикстуры seed=42, без Math.random/таймеров/DOM).

/** Сид фикстур story (QA: seed=42). */
const SEED = 42;

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Канонический INIT_RUN с материализованным сидом (один Рыцарь, E24). */
function initAction(seed: number = SEED): Action {
  return { type: 'INIT_RUN', players: 1, classes: ['knight'], seed, initiative: ['char-a'] };
}

/** Успех: rejected=null (каркасный контракт reduce). */
function accepted(state: RunState, action: Action): RunState {
  const t = reduce(state, action);
  if (t.rejected !== null) throw new Error(`Неожиданный reject: ${t.rejected}`);
  return t.state;
}

/**
 * Roll-фикстура: реальный INIT_RUN из blank-state, затем фаза 'roll' задаётся
 * напрямую — переход altar→roll DEFERRED Core turn-machine (конвенция
 * replay_modes/mode_equality). Стол пуст → покрытие первого броска — вся рука.
 */
function rollFixture(seed: number = SEED): RunState {
  const afterInit = accepted(blankState(), initAction(seed));
  return { ...afterInit, phase: 'roll' };
}

/** Foundation-достижимая запись: INIT_RUN + N×SET_AUTO_ROLLS (фаза altar). */
function reachableRecord(n: number): RunRecord {
  const actions: Action[] = [initAction()];
  for (let i = 0; i < n; i++) actions.push({ type: 'SET_AUTO_ROLLS', enabled: i % 2 === 0 });
  const afterInit = accepted(blankState(), initAction());
  return serializeRun(afterInit, actions);
}

/** Фактические грани покрытия rollPolicy из состояния после принятого ROLL. */
function extractedFaces(state: RunState, required: readonly DieId[]): Record<DieId, Face> {
  const byId = new Map(state.table.map((d) => [d.id, d.face]));
  const faces: Record<DieId, Face> = {};
  for (const id of required) {
    const face = byId.get(id);
    if (face === undefined) throw new Error(`Кость ${id} отсутствует на столе после ROLL`);
    faces[id] = face;
  }
  return faces;
}

/**
 * Каноническая разбивка GM_OVERRIDE всех зачётных граней (валидна для любых
 * фактических граней seed-42; story-003 validateBreakdown покрывает все 1/5).
 */
function canonicalOverride(required: readonly DieId[], faces: Record<DieId, Face>): Action {
  return {
    type: 'GM_OVERRIDE',
    breakdown: required
      .filter((id) => registry.tables.single_face_scores[faces[id]] !== undefined)
      .map((id) => ({ kind: 'single' as const, face: faces[id], die: id, score: registry.tables.single_face_scores[faces[id]] })),
  };
}

/** Непустая русская причина (контракт отказа ADR-0010). */
function expectRussian(text: string): void {
  expect(typeof text).toBe('string');
  expect(text.length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(text)).toBe(true);
}

/** Рекурсивная заморозка (deep-frozen входы — проверка отсутствия мутаций). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(obj);
  }
  return obj;
}

// ─── AC-1: round-trip экспорт → JSON → импорт → replay (Foundation-достижимая запись) ───

describe('story-005 AC-1: round-trip serializeRun → JSON → importRun → replay (порядок/сид/версия без потерь)', () => {
  test('достижимая запись (INIT_RUN + SET_AUTO_ROLLS×N) → record deep-equal после JSON; replay ok; same-mode final deep-equal исходному', () => {
    const record = reachableRecord(6);
    const original = replay(record);
    expect(original.ok).toBe(true);

    // Экспорт → JSON → импорт (валидация структуры RunRecord).
    const json = JSON.stringify(record);
    const imported = importRun(json);

    // Порядок actions, сид, версия сохранены без потерь (record deep-equal).
    expect(imported).toEqual(record);
    expect(imported.version).toBe(record.version);
    expect(imported.seed).toBe(record.seed);
    expect(imported.actions.map((a) => a.type)).toEqual(record.actions.map((a) => a.type));

    // replay импортированной записи воспроизводит исходный итог (same-mode deep-equal).
    const result = replay(imported);
    expect(result.ok).toBe(true);
    expect(result.divergedAt).toBeUndefined();
    expect(result.final).toEqual(original.final);
    expect(journalsEqual(result.final.journal, original.final.journal)).toBe(true);
    expect(equalModuloMode(result.final, original.final)).toBe(true);
  });

  test('семантический порядок actions сохранён: перестановка SET_AUTO_ROLLS меняет запись, но round-trip её сохраняет', () => {
    const actions: Action[] = [
      initAction(),
      { type: 'SET_AUTO_ROLLS', enabled: true },
      { type: 'SET_AUTO_ROLLS', enabled: false },
      { type: 'SET_AUTO_ROLLS', enabled: true },
    ];
    const afterInit = accepted(blankState(), initAction());
    const record = serializeRun(afterInit, actions);
    const imported = importRun(JSON.stringify(record));
    expect(imported.actions).toEqual(actions);
    // Порядок значим: иная последовательность enabled даёт иную запись.
    const reordered: Action[] = [initAction(), actions[2], actions[1], actions[3]];
    const reorderedRecord = serializeRun(afterInit, reordered);
    expect(imported).not.toEqual(reorderedRecord);
    expect(replay(imported).final).toEqual(replay(record).final);
  });

  test('JSON round-trip не мутирует исходную запись и состояние (deep-frozen входы)', () => {
    const record = deepFreeze(reachableRecord(4));
    const before = JSON.stringify(record);
    const imported = importRun(JSON.stringify(record));
    expect(JSON.stringify(record)).toBe(before);
    expect(imported).toEqual(record);
    // importRun возвращает копию массива actions: мутация импорта не трогает исходник.
    expect(imported.actions).not.toBe(record.actions);
  });

  test('импорт совпадает с прямой reduce-цепочкой (сид+действия → тот же итог)', () => {
    const record = reachableRecord(5);
    const imported = importRun(JSON.stringify(record));
    let direct = blankState();
    for (const action of imported.actions) direct = accepted(direct, action);
    const result = replay(imported);
    expect(result.ok).toBe(true);
    expect(result.final).toEqual(direct);
  });
});

// ─── AC-1: кросс-режимная пара (ROLL vs ENTER_FACES тех же граней) + GM_OVERRIDE ───

describe('story-005 AC-1: физическая (ENTER_FACES) и виртуальная (ROLL) партии → равные итоги по equalModuloMode', () => {
  test('виртуал(ROLL, сид S) vs физика(ENTER_FACES извлечённых граней) + GM_OVERRIDE → equalModuloMode=true; строгий deep-equal=false by design', () => {
    const start = rollFixture();
    const required = rollPolicy(start).requiredDice;
    expect(required.length).toBe(registry.constants.dice_count);

    // Виртуальный прогон: ROLL → GM_OVERRIDE (окно «принят, не оценён»).
    const virtualRoll = accepted(start, { type: 'ROLL' });
    const faces = extractedFaces(virtualRoll, required);
    const override = canonicalOverride(required, faces);
    const virtualFinal = accepted(virtualRoll, override);

    // Физический прогон: ENTER_FACES тех же фактических граней → тот же GM_OVERRIDE.
    const physicalRoll = accepted(start, { type: 'ENTER_FACES', faces });
    const physicalFinal = accepted(physicalRoll, override);

    // Компаратор engine-core 009 импортируется, не дублируется.
    expect(equalModuloMode(virtualFinal, physicalFinal)).toBe(true);
    // «Идентичные RunState» без исключений — нет (playerRolls и mode-записи журнала).
    expect(virtualFinal).not.toEqual(physicalFinal);
    expect(journalsEqual(virtualFinal.journal, physicalFinal.journal)).toBe(false);
    // Стол (фактические грани) и банк совпадают в обоих режимах.
    expect(virtualFinal.table).toEqual(physicalFinal.table);
    expect(virtualFinal.bank).toEqual(physicalFinal.bank);
    // GM_OVERRIDE зафиксирован в журнале обоих прогонов (Q10).
    const vTypes = [...virtualFinal.journal.segments.flat(), ...virtualFinal.journal.tail].map((e) => e.type);
    const pTypes = [...physicalFinal.journal.segments.flat(), ...physicalFinal.journal.tail].map((e) => e.type);
    expect(vTypes).toContain('GM_OVERRIDE');
    expect(pTypes).toContain('GM_OVERRIDE');
  });

  test('кросс-режимная пара через JSON round-trip каждой записи (ROLL/ENTER_FACES + GM_OVERRIDE + FISHING_ROD.target) → equalModuloMode=true после импорта', () => {
    const start = rollFixture();
    const required = rollPolicy(start).requiredDice;
    const virtualRoll = accepted(start, { type: 'ROLL' });
    const faces = extractedFaces(virtualRoll, required);
    const override = canonicalOverride(required, faces);
    // Целевое действие: FISHING_ROD легален в фазе 'accepted' (LEGAL_PHASES);
    // source 'swamp' без истории врага — каркасный accept (замена грани не
    // выполняется, оверрайд не инвалидируется), target сохраняется в записи.
    const rod: Action = { type: 'FISHING_ROD', target: required[0], source: 'swamp' };

    // Записи сериализуются от состояния после INIT_RUN (сид сверен E24);
    // действия броска/оверрайда/удочки проигрываются на roll-фикстуре (паттерн story-009).
    const afterInit = accepted(blankState(), initAction());
    const virtualRecord = serializeRun(afterInit, [initAction(), { type: 'ROLL' }, override, rod]);
    const physicalRecord = serializeRun(afterInit, [initAction(), { type: 'ENTER_FACES', faces }, override, rod]);

    const virtualImported = importRun(JSON.stringify(virtualRecord));
    const physicalImported = importRun(JSON.stringify(physicalRecord));
    expect(virtualImported).toEqual(virtualRecord);
    expect(physicalImported).toEqual(physicalRecord);
    // GM_OVERRIDE.breakdown и FISHING_ROD.target сохранены JSON без потерь.
    expect(virtualImported.actions[2]).toEqual(override);
    expect(physicalImported.actions[2]).toEqual(override);
    expect(virtualImported.actions[3]).toEqual(rod);
    expect(physicalImported.actions[3]).toEqual(rod);

    // Foundation-граница: полный replay от blank-state не достигает 'accepted'
    // (altar→roll DEFERRED Core turn-machine) — replay импортированной записи
    // отказывает на шаге броска фазовым gate с русской причиной (story-003),
    // GM_OVERRIDE/FISHING_ROD проигрываются ниже на roll-фикстуре.
    for (const imported of [virtualImported, physicalImported]) {
      const result = replay(imported);
      expect(result.ok).toBe(false);
      expect(result.divergedAt).toBe(1);
      expectRussian(result.error as string);
    }

    // Проигрывание импортированных действий броска/оверрайда/удочки на roll-фикстуре.
    let vFinal = rollFixture();
    for (const action of virtualImported.actions.slice(1)) vFinal = accepted(vFinal, action);
    let pFinal = rollFixture();
    for (const action of physicalImported.actions.slice(1)) pFinal = accepted(pFinal, action);
    expect(equalModuloMode(vFinal, pFinal)).toBe(true);
    expect(vFinal.table).toEqual(pFinal.table);
    expect(vFinal.bank).toEqual(pFinal.bank);
  });

  test('ENTER_FACES не продвигает RNG; ROLL продвигает playerRolls (раздельность потоков ADR-0006)', () => {
    const start = rollFixture();
    const required = rollPolicy(start).requiredDice;
    const virtual = accepted(start, { type: 'ROLL' });
    const faces = extractedFaces(virtual, required);
    const physical = accepted(start, { type: 'ENTER_FACES', faces });
    // Физика: оба потока те же по состоянию.
    expect(physical.rng.playerRolls.state).toBe(start.rng.playerRolls.state);
    expect(physical.rng.world.state).toBe(start.rng.world.state);
    // Виртуал: playerRolls продвинут, world не тронут.
    expect(virtual.rng.playerRolls.state).not.toBe(start.rng.playerRolls.state);
    expect(virtual.rng.world.state).toBe(start.rng.world.state);
  });
});

// ─── AC-1: валидация импорта — битый JSON / расхождение сида / структура ───

describe('story-005 AC-1: битый JSON / расхождение record.seed / невалидная структура → отказ с русской причиной', () => {
  test.each([
    ['битый JSON (обрыв)', '{"version":1,"seed":42,"actions":['],
    ['битый JSON (мусор)', 'не json вовсе'],
    ['пустая строка', ''],
  ])('importRun(%s) → throw с русской причиной', (_label, json) => {
    let error: unknown;
    try {
      importRun(json);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expectRussian((error as Error).message);
    expect((error as Error).message).toMatch(/битый json/i);
  });

  test('расхождение record.seed и actions[0].seed → отказ (сверка E24, контракт story-001)', () => {
    const record = reachableRecord(2);
    const corrupted = { ...record, seed: record.seed + 1 };
    let error: unknown;
    try {
      importRun(JSON.stringify(corrupted));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expectRussian((error as Error).message);
    expect((error as Error).message).toMatch(/сид/i);
  });

  test.each([
    ['null', null],
    ['массив', [1, 2]],
    ['число', 42],
    ['строка', 'запись'],
  ])('validateRecord(%s) → отказ: ожидается объект RunRecord', (_label, value) => {
    expect(() => validateRecord(value)).toThrow(/[а-яё]/i);
  });

  test('пустой журнал actions → отказ (запись должна начинаться с INIT_RUN)', () => {
    expect(() => validateRecord({ version: RUN_STATE_VERSION, seed: SEED, actions: [] })).toThrow(/INIT_RUN/);
  });

  test('первый action не INIT_RUN → отказ', () => {
    const bad = { version: RUN_STATE_VERSION, seed: SEED, actions: [{ type: 'ROLL' }] };
    expect(() => validateRecord(bad)).toThrow(/INIT_RUN/);
  });

  test('INIT_RUN без материализованного сида → отказ', () => {
    const bad = { version: RUN_STATE_VERSION, seed: SEED, actions: [{ type: 'INIT_RUN', players: 1, classes: ['knight'], initiative: ['char-a'] }] };
    expect(() => validateRecord(bad)).toThrow(/сид/i);
  });

  // Структурная валидация payload INIT_RUN (code review REP-005, finding 1):
  // формат players/classes/initiative проверяется импортом; игровая валидация
  // (диапазон players, известные ClassId, перестановка инициативы) остаётся за reduce.
  const badInitPayloads: Array<[string, Record<string, unknown>, RegExp]> = [
    ['без players', { type: 'INIT_RUN', classes: ['knight'], seed: SEED, initiative: ['char-a'] }, /players/],
    ['без classes', { type: 'INIT_RUN', players: 1, seed: SEED, initiative: ['char-a'] }, /classes/],
    ['без initiative', { type: 'INIT_RUN', players: 1, classes: ['knight'], seed: SEED }, /initiative/],
    ['players не число', { type: 'INIT_RUN', players: '1', classes: ['knight'], seed: SEED, initiative: ['char-a'] }, /players/],
    // REOPEN REP-005 (2026-12-14): не-строковые элементы массивов — тот же
    // TypeError-лик в reduce (String(cls)/String(id) на объекте с toString:null).
    ['classes с объектом toString:null', { type: 'INIT_RUN', players: 1, seed: SEED, classes: [{ toString: null }], initiative: ['char-a'] }, /classes/],
    ['initiative с объектом toString:null', { type: 'INIT_RUN', players: 1, classes: ['knight'], seed: SEED, initiative: [{ toString: null }] }, /initiative/],
    ['classes с числом', { type: 'INIT_RUN', players: 1, seed: SEED, classes: [1], initiative: ['char-a'] }, /classes/],
    ['initiative с числом', { type: 'INIT_RUN', players: 1, classes: ['knight'], seed: SEED, initiative: [1] }, /initiative/],
  ];
  test.each(badInitPayloads)('INIT_RUN %s → отказ с русской причиной (структурная валидация payload)', (_label, first, pattern) => {
    const bad = { version: RUN_STATE_VERSION, seed: SEED, actions: [first] };
    let error: unknown;
    try {
      validateRecord(bad);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expectRussian((error as Error).message);
    expect((error as Error).message).toMatch(/INIT_RUN/);
    expect((error as Error).message).toMatch(pattern);
  });

  test('INIT_RUN без classes/initiative через importRun → отказ с русской причиной (не голый TypeError в replay)', () => {
    const bad = { version: RUN_STATE_VERSION, seed: SEED, actions: [{ type: 'INIT_RUN', players: 1, seed: SEED }] };
    let error: unknown;
    try {
      importRun(JSON.stringify(bad));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expectRussian((error as Error).message);
    expect((error as Error).message).toMatch(/classes/);
  });

  test('classes/initiative с элементом-объектом toString:null через importRun → отказ с русской причиной (не TypeError String(cls)/String(id) в reduce)', () => {
    const badClasses = {
      version: RUN_STATE_VERSION,
      seed: SEED,
      actions: [{ type: 'INIT_RUN', players: 1, seed: SEED, classes: [{ toString: null }], initiative: ['char-a'] }],
    };
    const badInitiative = {
      version: RUN_STATE_VERSION,
      seed: SEED,
      actions: [{ type: 'INIT_RUN', players: 1, seed: SEED, classes: ['knight'], initiative: [{ toString: null }] }],
    };
    for (const bad of [badClasses, badInitiative]) {
      let error: unknown;
      try {
        importRun(JSON.stringify(bad));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Error);
      expectRussian((error as Error).message);
      expect((error as Error).message).toMatch(/INIT_RUN/);
    }
  });

  test('структурно валидный, но игровой невалидный INIT_RUN → импорт проходит; отказ reduce с русской причиной (формат не дублирует игровые предикаты)', () => {
    const bad = {
      version: RUN_STATE_VERSION,
      seed: SEED,
      actions: [{ type: 'INIT_RUN', players: 1, classes: ['неизвестный_класс'], seed: SEED, initiative: ['char-a'] }],
    };
    const imported = importRun(JSON.stringify(bad));
    const result = replay(imported);
    expect(result.ok).toBe(false);
    expect(result.divergedAt).toBe(0);
    expectRussian(result.error as string);
    expect(result.error as string).toMatch(/класс/i);
  });

  // Нестроковый тип действия (code review REP-005, finding 2): причина отказа
  // рендерится безопасно — String() произвольного значения может бросить TypeError.
  const nonStringTypes: Array<[string, unknown]> = [
    ['число', 42],
    ['null', null],
    ['булево', true],
    ['массив', ['ROLL']],
  ];
  test.each(nonStringTypes)('нестроковый тип действия (%s) → отказ с русской причиной, без TypeError от String()', (_label, type) => {
    const bad = { version: RUN_STATE_VERSION, seed: SEED, actions: [initAction(), { type }] };
    let error: unknown;
    try {
      validateRecord(bad);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expectRussian((error as Error).message);
    expect((error as Error).message).toMatch(/замкнутый union/i);
  });

  test('тип-объект с toString:null → русская причина отказа (не TypeError от String()); тот же кейс через importRun JSON', () => {
    const bad = { version: RUN_STATE_VERSION, seed: SEED, actions: [initAction(), { type: { toString: null } }] };
    let error: unknown;
    try {
      validateRecord(bad);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expectRussian((error as Error).message);
    expect((error as Error).message).toMatch(/замкнутый union/i);
    // JSON-путь: собственный toString:null переживает JSON.parse и тоже не ломает отказ.
    let jsonError: unknown;
    try {
      importRun(JSON.stringify(bad));
    } catch (e) {
      jsonError = e;
    }
    expect(jsonError).toBeInstanceOf(Error);
    expectRussian((jsonError as Error).message);
    expect((jsonError as Error).message).toMatch(/замкнутый union/i);
  });

  test('неизвестный тип действия (вне замкнутого union) → отказ; произвольная команда не попадает в reduce', () => {
    const bad = {
      version: RUN_STATE_VERSION,
      seed: SEED,
      actions: [initAction(), { type: 'НЕИЗВЕСТНОЕ_ДЕЙСТВИЕ' }],
    };
    expect(() => validateRecord(bad)).toThrow(/замкнутый union/i);
  });

  test('невалидная версия/сид (нецелое) → отказ с русской причиной', () => {
    expect(() => validateRecord({ version: 1.5, seed: SEED, actions: [initAction()] })).toThrow(/версия/i);
    expect(() => validateRecord({ version: RUN_STATE_VERSION, seed: '42', actions: [initAction()] })).toThrow(/сид/i);
  });

  test('валидная запись проходит validateRecord; копия actions не мутирует вход', () => {
    const record = reachableRecord(3);
    const validated = validateRecord(deepFreeze(record));
    expect(validated).toEqual(record);
    expect(validated.actions).not.toBe(record.actions);
  });

  test('несовместимая версия валидной структуры → replay отказывает ДО reduce (контракт story-003)', () => {
    const record = reachableRecord(2);
    const imported = importRun(JSON.stringify({ ...record, version: RUN_STATE_VERSION + 1 }));
    const result = replay(imported);
    expect(result.ok).toBe(false);
    expectRussian(result.error as string);
    expect(result.final.journal.length).toBe(0);
  });
});

// ─── AC-1: чистота импорта/round-trip (без скрытых источников случайности) ───

describe('story-005 AC-1: чистота round-trip — Math.random/Date.now/performance.now не вызваны', () => {
  test('экспорт → импорт → replay не обращаются к недетерминированным источникам', () => {
    const record = reachableRecord(5);
    const randomSpy = vi.spyOn(Math, 'random');
    const dateNowSpy = vi.spyOn(Date, 'now');
    const perfSpy = vi.spyOn(performance, 'now');
    try {
      const imported = importRun(JSON.stringify(record));
      const result = replay(imported);
      expect(result.ok).toBe(true);
      expect(randomSpy).not.toHaveBeenCalled();
      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
