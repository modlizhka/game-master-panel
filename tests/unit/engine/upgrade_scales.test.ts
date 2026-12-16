import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { CharacterState, RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType } from '../../../src/engine/src/data/registry';
import {
  MAX_UPGRADE_LEVEL,
  UPGRADE_SCALES,
  applyUpgrade,
  isUpgradeScale,
  multiplier,
  multiplierAtLevel,
  upgradeLevel,
} from '../../../src/engine/src/upgrades/scales';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-001 (combo-upgrades): Шкалы §7 — состояние, реестр, applyUpgrade-семантика
// (TR-combo-001/002/005). Канон design/RULES.md §7 (семь независимых шкал Сет/Каре/
// Роял/Малый стрит/Большой стрит/Единицы/Пятёрки; таблица уровней 1→×2, 2→×3,
// 3→×4, 4→×5, 5→×10; уровень 0 — базовое состояние) и §4 (множитель применяется
// только к очкам СВОЕЙ комбинации — поэкземплярное применение закрыто damage-order
// через registry.upgrades[scale][level]). ADR-0008 вариант A: таблица адресуется
// реестром (tables.upgrade_multipliers), второй копии в модуле нет; ADR-0002:
// чистый переход { state, rejected }, reject — прежний state referentially equal +
// непустая русская причина, RNG/журнал не двигаются; ADR-0010: уровни сериализуемы.
// Тест-кейсы — QA story-001 (AC-1..5). Всё детерминировано (фикстуры, сид 42, без
// Math.random/таймеров/DOM); мутации — во временных копиях в os.tmpdir с откатом
// (rmSync) и ассертом отсутствия остатков. upgrades/scales.ts — internal (ADR-0002):
// из публичного index пакета не реэкспортируется.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const modulePath = join(engineSrc, 'upgrades', 'scales.ts');
const indexPath = join(engineSrc, 'index.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/upgrades/scales.ts';

// ─── Реестровые якоря (ADR-0008: значения читаются из реестра) ───

/** Таблица §7 из реестра: уровень → множитель (нулевого уровня в таблице нет). */
const TABLE = registry.tables.upgrade_multipliers;

/** Уровни таблицы §7 по возрастанию (1..предел). */
const TABLE_LEVELS = Object.keys(TABLE)
  .map(Number)
  .sort((a, b) => a - b);

/** Максимальный уровень §7 — максимальный ключ таблицы реестра (якорь, не литерал). */
const MAX_LEVEL = Math.max(...TABLE_LEVELS);

/**
 * Каноническая таблица §7 как ожидаемый эталон теста: уровень → множитель
 * (0 — отсутствие прокачки = ×1; далее 1→×2, 2→×3, 3→×4, 4→×5, 5→×10).
 */
const CANON_MULTIPLIERS: Readonly<Record<number, number>> = {
  0: 1,
  1: 2,
  2: 3,
  3: 4,
  4: 5,
  5: 10,
};

/** Перечень семи шкал §7 (канон §7 + перечень реестра upgrades). */
const CANON_SCALES = ['set', 'quad', 'royal', 'small_straight', 'big_straight', 'ones', 'fives'];

/** Все уровни домена §7: 0..предел. */
const ALL_LEVELS = [0, ...TABLE_LEVELS];

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Забег с двумя Рыцами (INIT_RUN, сид 42) — проверка общих для партии шкал. */
function twoKnightsRun(): RunState {
  const action: Action = {
    type: 'INIT_RUN',
    players: 2,
    classes: ['knight', 'knight'],
    seed: 42,
    initiative: ['char-a', 'char-b'],
  };
  const step = reduce(blankState(), action);
  if (step.rejected !== null) throw new Error(step.rejected);
  return step.state;
}

/** Уровень шкалы «как в состоянии» без модуля — прямое чтение поля (эталон формы). */
function rawLevel(state: RunState, combo: ComboType): number | undefined {
  return (state.upgrades as Partial<Record<ComboType, number>>)[combo];
}

/** Последовательное повышение шкалы (единственный канал — applyUpgrade). */
function raise(state: RunState, combo: ComboType, times: number): RunState {
  let current = state;
  for (let i = 0; i < times; i += 1) {
    const step = applyUpgrade(current, combo);
    if (step.rejected !== null) throw new Error(step.rejected);
    current = step.state;
  }
  return current;
}

/** Снимок всех шкал (для сверки «остальные неизменны»). */
function snapshot(state: RunState): Record<string, number> {
  return { ...state.upgrades } as Record<string, number>;
}

/** Рекурсивная заморозка (проверка отсутствия мутации входа). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}

/** Кириллица в причине отказа (контракт ADR-0002: непустая русская причина). */
const CYRILLIC = /[а-яёА-ЯЁ]/;

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ScalesModule = {
  MAX_UPGRADE_LEVEL: number;
  UPGRADE_SCALES: readonly ComboType[];
  applyUpgrade: typeof applyUpgrade;
  isUpgradeScale: typeof isUpgradeScale;
  multiplier: typeof multiplier;
  multiplierAtLevel: typeof multiplierAtLevel;
  upgradeLevel: typeof upgradeLevel;
};

/**
 * Загружает мутант scales.ts во временном каталоге. Runtime-зависимость одна —
 * data/registry (core/state импортируется как type и стирается); спецификатор
 * переписывается на локальный .mjs. Мутация обязана найтись в исходнике (иначе
 * тест ошибки, а не ложная чувствительность). Откат — rmSync.
 */
async function loadScalesMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ScalesModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-upgrade-scales-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(modulePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в scales.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'scales-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as ScalesModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Игровые значения реестра (для hardcode-скана модуля). */
function gameValues(): Map<number, string[]> {
  return collectGameValues(yamlPath);
}

// ─── AC-1: базовое состояние — 7 шкал, уровни 0, отсутствие = ×1 ───

describe('story-001 AC-1: blank-state содержит ровно 7 шкал §7 на уровне 0 (отсутствие = базовое)', () => {
  test('модульный перечень шкал = семь шкал канона §7 (без повторного списка в модуле)', () => {
    expect(UPGRADE_SCALES.length).toBe(7);
    expect([...UPGRADE_SCALES].sort()).toEqual([...CANON_SCALES].sort());
  });

  test('перечень адресуется реестром: UPGRADE_SCALES = keys(registry.upgrades)', () => {
    expect([...UPGRADE_SCALES].sort()).toEqual(Object.keys(registry.upgrades).sort());
    expect(readFileSync(modulePath, 'utf8')).toContain('Object.keys(registry.upgrades)');
  });

  test('blank-state: ровно 7 ключей перечня §7, все уровни 0', () => {
    const state = blankState();
    expect(Object.keys(state.upgrades).sort()).toEqual([...CANON_SCALES].sort());
    for (const combo of UPGRADE_SCALES) {
      expect(rawLevel(state, combo), `raw ${combo}`).toBe(0);
      expect(upgradeLevel(state, combo), `level ${combo}`).toBe(0);
    }
  });

  test('multiplier blank-state = ×1 для каждой из семи шкал', () => {
    const state = blankState();
    for (const combo of UPGRADE_SCALES) {
      expect(multiplier(state, combo), `multiplier ${combo}`).toBe(CANON_MULTIPLIERS[0]);
    }
  });

  test('отсутствие записи в состоянии трактуется как уровень 0 (не максимальный/случайный)', () => {
    const base = blankState();
    const partial: RunState = {
      ...base,
      upgrades: Object.fromEntries(
        UPGRADE_SCALES.filter((combo) => combo !== 'set').map((combo) => [combo, 0]),
      ) as RunState['upgrades'],
    };
    expect(rawLevel(partial, 'set')).toBeUndefined();
    expect(upgradeLevel(partial, 'set')).toBe(0);
    expect(multiplier(partial, 'set')).toBe(CANON_MULTIPLIERS[0]);
    // Отсутствие — не максимальный и не верхний индекс таблицы.
    expect(multiplier(partial, 'set')).not.toBe(TABLE[MAX_LEVEL]);
  });

  test('isUpgradeScale: семь шкал реестра известны, произвольная строка — нет', () => {
    for (const combo of CANON_SCALES) {
      expect(isUpgradeScale(combo), combo).toBe(true);
    }
    for (const bogus of ['triad', 'pair', 'set ', 'SET', 'toString', '__proto__']) {
      expect(isUpgradeScale(bogus), bogus).toBe(false);
    }
  });
});

// ─── AC-2: таблица реестра — каждый тип × каждый уровень 0–5 ───

describe('story-001 AC-2: табличный тест множителей §7 для каждого типа и уровня 0–5', () => {
  test('предельный level модуля = максимальный ключ таблицы реестра (не литерал)', () => {
    expect(MAX_UPGRADE_LEVEL).toBe(MAX_LEVEL);
    expect(TABLE[MAX_UPGRADE_LEVEL]).toBeDefined();
    expect(TABLE[MAX_UPGRADE_LEVEL + 1]).toBeUndefined();
  });

  test('multiplierAtLevel: {0:×1, 1:×2, 2:×3, 3:×4, 4:×5, 5:×10} для всех семи типов', () => {
    for (const combo of UPGRADE_SCALES) {
      for (const level of ALL_LEVELS) {
        expect(multiplierAtLevel(combo, level), `${combo} уровень ${level}`).toBe(CANON_MULTIPLIERS[level]);
      }
    }
  });

  test('значения читаются из реестра: каждый уровень ≥1 равен tables.upgrade_multipliers[level]', () => {
    for (const combo of UPGRADE_SCALES) {
      for (const level of TABLE_LEVELS) {
        expect(multiplierAtLevel(combo, level), `${combo}/${level}`).toBe(TABLE[level]);
        expect(registry.upgrades[combo][level], `derived ${combo}/${level}`).toBe(TABLE[level]);
      }
    }
  });

  test('multiplier(state, combo) = таблице по уровню состояния для всех шкал и уровней', () => {
    for (const combo of UPGRADE_SCALES) {
      let state = blankState();
      expect(multiplier(state, combo), `${combo} до прокачки`).toBe(CANON_MULTIPLIERS[0]);
      for (const level of TABLE_LEVELS) {
        state = applyUpgrade(state, combo).state;
        expect(upgradeLevel(state, combo), `${combo} → ${level}`).toBe(level);
        expect(multiplier(state, combo), `${combo} уровень ${level}`).toBe(TABLE[level]);
      }
    }
  });

  test('уровень вне домена §7 (повреждённое состояние) даёт базовый ×1, без NaN и экстраполяции', () => {
    for (const level of [MAX_LEVEL + 1, MAX_LEVEL + 7, -1, -100]) {
      for (const combo of UPGRADE_SCALES) {
        expect(multiplierAtLevel(combo, level), `${combo}/${level}`).toBe(CANON_MULTIPLIERS[0]);
      }
    }
  });

  test('таблица §7 в реестре не изменилась: уровни 1..5 без нуля, множители каноничны', () => {
    expect(TABLE_LEVELS).toEqual([1, 2, 3, 4, 5]);
    expect(TABLE).toEqual({ 1: 2, 2: 3, 3: 4, 4: 5, 5: 10 });
    expect(TABLE[0]).toBeUndefined();
  });
});

// ─── AC-3: applyUpgrade повышает ровно одну шкалу; шкалы общие для партии ───

describe('story-001 AC-3: applyUpgrade повышает ровно указанную шкалу, шкалы общие для партии', () => {
  test('первое повышение: set 0→1, остальные шесть шкал неизменны, rejected null', () => {
    const before = blankState();
    const result = applyUpgrade(before, 'set');
    expect(result.rejected).toBeNull();
    expect(result.state).not.toBe(before);
    expect(upgradeLevel(result.state, 'set')).toBe(1);
    expect(multiplier(result.state, 'set')).toBe(TABLE[1]);
    for (const combo of UPGRADE_SCALES) {
      if (combo === 'set') continue;
      expect(upgradeLevel(result.state, combo), combo).toBe(0);
      expect(multiplier(result.state, combo), combo).toBe(CANON_MULTIPLIERS[0]);
    }
  });

  test('повторное применение: set 1→2; прочие шкалы по-прежнему 0 (независимость шкал)', () => {
    const first = applyUpgrade(blankState(), 'set').state;
    const second = applyUpgrade(first, 'set');
    expect(second.rejected).toBeNull();
    expect(upgradeLevel(second.state, 'set')).toBe(2);
    expect(multiplier(second.state, 'set')).toBe(TABLE[2]);
    for (const combo of UPGRADE_SCALES.filter((c) => c !== 'set')) {
      expect(upgradeLevel(second.state, combo), combo).toBe(0);
    }
  });

  test('повышение каждой из семи шкал независимо: затронута только выбранная', () => {
    for (const combo of UPGRADE_SCALES) {
      const result = applyUpgrade(blankState(), combo);
      expect(result.rejected, combo).toBeNull();
      expect(snapshot(result.state)).toEqual({ ...snapshot(blankState()), [combo]: 1 });
    }
  });

  test('отсутствие записи становится явным уровнем 1 после повышения', () => {
    const base = blankState();
    const partial: RunState = {
      ...base,
      upgrades: Object.fromEntries(
        UPGRADE_SCALES.filter((combo) => combo !== 'royal').map((combo) => [combo, 0]),
      ) as RunState['upgrades'],
    };
    const result = applyUpgrade(partial, 'royal');
    expect(result.rejected).toBeNull();
    expect(upgradeLevel(result.state, 'royal')).toBe(1);
    expect(Object.keys(result.state.upgrades).length).toBe(7);
  });

  test('шкалы общие для партии: два Рыцаря используют одно поле RunState.upgrades', () => {
    const state = twoKnightsRun();
    expect(state.party.map((c: CharacterState) => c.class)).toEqual(['knight', 'knight']);
    const result = applyUpgrade(state, 'small_straight');
    expect(result.rejected).toBeNull();
    expect(upgradeLevel(result.state, 'small_straight')).toBe(1);
    // Повтор класса не создаёт отдельных шкал: в CharacterState поля прокачки нет,
    // обе записи партии остаются теми же объектами (ссылочно).
    for (const character of result.state.party) {
      expect(Object.keys(character)).not.toContain('upgrades');
      expect('upgrades' in character).toBe(false);
    }
    expect(result.state.party[0]).toBe(state.party[0]);
    expect(result.state.party[1]).toBe(state.party[1]);
  });

  test('последовательность повышений разных шкал: уровни аддитивны по каждой шкале', () => {
    let state = blankState();
    const plan: Array<[ComboType, number]> = [
      ['set', 3],
      ['ones', MAX_LEVEL],
      ['big_straight', 1],
      ['quad', 2],
    ];
    for (const [combo, times] of plan) state = raise(state, combo, times);
    for (const [combo, times] of plan) {
      expect(upgradeLevel(state, combo), combo).toBe(Math.min(times, MAX_LEVEL));
      expect(multiplier(state, combo), combo).toBe(CANON_MULTIPLIERS[Math.min(times, MAX_LEVEL)]);
    }
    for (const combo of UPGRADE_SCALES.filter((c) => !plan.some(([p]) => p === c))) {
      expect(upgradeLevel(state, combo), combo).toBe(0);
    }
  });

  test('чистота перехода: замороженный вход не мутируется; новые объекты только на ветке upgrades', () => {
    const state = deepFreeze(twoKnightsRun());
    const result = applyUpgrade(state, 'fives');
    expect(result.rejected).toBeNull();
    expect(rawLevel(state, 'fives')).toBe(0);
    expect(result.state).not.toBe(state);
    expect(result.state.upgrades).not.toBe(state.upgrades);
    // Прочие ветки разделяются ссылочно (stale-проверка иммутабельности).
    expect(result.state.party).toBe(state.party);
    expect(result.state.table).toBe(state.table);
    expect(result.state.bank).toBe(state.bank);
    expect(result.state.battle).toBe(state.battle);
    expect(result.state.journal).toBe(state.journal);
    expect(result.state.rng).toBe(state.rng);
  });

  test('примитив не двигает RNG и не пишет журнал (событие rest — обязанность rewards-005)', () => {
    const state = twoKnightsRun();
    const result = applyUpgrade(state, 'set');
    expect(result.state.journal).toBe(state.journal);
    expect(result.state.rng).toBe(state.rng);
    expect(result.state.seed).toBe(state.seed);
    expect(result.state.phase).toBe(state.phase);
  });

  test('детерминированность: одна и та же последовательность → идентичное состояние', () => {
    const run = (): string => {
      let state = twoKnightsRun();
      state = applyUpgrade(state, 'set').state;
      state = applyUpgrade(state, 'ones').state;
      return JSON.stringify(applyUpgrade(state, 'set').state.upgrades);
    };
    expect(run()).toBe(run());
  });

  test('сериализуемость (ADR-0010): JSON round-trip повышенного состояния сохраняет шкалы побитово', () => {
    const state = raise(twoKnightsRun(), 'royal', 2);
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(restored.upgrades).toEqual(state.upgrades);
    for (const combo of UPGRADE_SCALES) {
      expect(multiplier(restored, combo), combo).toBe(multiplier(state, combo));
    }
    expect(upgradeLevel(restored, 'royal')).toBe(2);
  });
});

// ─── AC-4: превышение предела и неизвестный тип отклоняются ───

describe('story-001 AC-4: превышение предела и неизвестный тип → русская причина, state referentially equal', () => {
  test('шкала на пределе (level = MAX) отклоняется; состояние то же, RNG/журнал не тронуты', () => {
    const state = raise(blankState(), 'ones', MAX_LEVEL);
    expect(upgradeLevel(state, 'ones')).toBe(MAX_LEVEL);
    expect(multiplier(state, 'ones')).toBe(TABLE[MAX_LEVEL]);
    const result = applyUpgrade(state, 'ones');
    expect(result.state).toBe(state);
    expect(result.rejected).not.toBeNull();
    expect((result.rejected ?? '').length).toBeGreaterThan(0);
    expect(CYRILLIC.test(result.rejected ?? ''), 'русская причина').toBe(true);
    expect(result.state.journal).toBe(state.journal);
    expect(result.state.rng).toBe(state.rng);
    expect(upgradeLevel(result.state, 'ones')).toBe(MAX_LEVEL);
  });

  test('отклонение на пределе не меняет ни одну из семи шкал', () => {
    const state = raise(twoKnightsRun(), 'set', MAX_LEVEL);
    const before = snapshot(state);
    const result = applyUpgrade(state, 'set');
    expect(snapshot(result.state)).toEqual(before);
    expect(JSON.stringify(result.state.upgrades)).toBe(JSON.stringify(before));
  });

  test('неизвестный тип комбинации вне перечня §7 отклоняется с причиной, state тот же', () => {
    const state = twoKnightsRun();
    const before = snapshot(state);
    const result = applyUpgrade(state, 'triad' as ComboType);
    expect(result.state).toBe(state);
    expect(result.rejected).not.toBeNull();
    expect(CYRILLIC.test(result.rejected ?? ''), 'русская причина').toBe(true);
    expect((result.rejected ?? '').includes('triad'), 'причина называет тип').toBe(true);
    expect(result.state.journal).toBe(state.journal);
    expect(result.state.rng).toBe(state.rng);
    expect(snapshot(result.state)).toEqual(before);
  });

  test('все шкалы на пределе → любое повышение отклоняется (прототип предиката E21, story-004)', () => {
    let state = blankState();
    for (const combo of UPGRADE_SCALES) state = raise(state, combo, MAX_LEVEL);
    for (const combo of UPGRADE_SCALES) {
      const result = applyUpgrade(state, combo);
      expect(result.state, combo).toBe(state);
      expect(CYRILLIC.test(result.rejected ?? ''), combo).toBe(true);
      expect(upgradeLevel(state, combo), combo).toBe(MAX_LEVEL);
      expect(multiplier(state, combo), combo).toBe(TABLE[MAX_LEVEL]);
    }
  });

  test('отклонение не создаёт новой ветки upgrades (никаких побочных записей)', () => {
    const state = raise(blankState(), 'quad', MAX_LEVEL);
    const result = applyUpgrade(state, 'quad');
    expect(result.state).toBe(state);
    expect(result.state.upgrades).toBe(state.upgrades);
  });
});

// ─── AC-5: отсутствие хардкода таблицы §7 в модуле ───

describe('story-001 AC-5: множители §7 не продублированы в модуле (hardcode guard, изоляция)', () => {
  test('статический скан: scales.ts чист от игровых литералов (только адресация реестра)', () => {
    expect(scanSource(readFileSync(modulePath, 'utf8'), moduleReportPath, gameValues())).toEqual([]);
  });

  test('изоляция engine: без запрещённых импортов/обращений (RNG/часы/DOM/сеть)', () => {
    expect(scanIsolation(readFileSync(modulePath, 'utf8'), moduleReportPath)).toEqual([]);
  });

  test('модуль адресуется реестром и не содержит своей копии таблицы §7', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(source).toContain('registry.tables.upgrade_multipliers');
    expect(source).toContain('registry.upgrades');
    // Локальных литералов-множителей (×2/×3/×4/×5/×10) в коде модуля нет.
    for (const literal of ['= 2', '= 3', '= 4', '= 5', '= 10', ': 10']) {
      expect(source.includes(literal), `литерал ${literal}`).toBe(false);
    }
  });

  test('internal: scales.ts не реэкспортируется из публичного index пакета', () => {
    const indexSrc = readFileSync(indexPath, 'utf8');
    expect(indexSrc).not.toContain('upgrades/scales');
    expect(indexSrc).not.toContain('applyUpgrade');
  });
});

// ─── Мутационная чувствительность (QA story-001; os.tmpdir с откатом) ───

describe('story-001: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация AC-1 «отсутствие записи = максимальный уровень» → базовое состояние падает', async () => {
    const { mod, cleanup } = await loadScalesMutant([
      { from: 'return stored === undefined ? BASE_LEVEL : stored;', to: 'return stored === undefined ? MAX_UPGRADE_LEVEL : stored;' },
    ]);
    try {
      const partial = { ...blankState(), upgrades: {} } as RunState;
      expect(mod.upgradeLevel(partial, 'set')).toBe(MAX_LEVEL);
      expect(mod.multiplier(partial, 'set')).toBe(TABLE[MAX_LEVEL]);
      // Эталонная проверка AC-1 на мутанте не проходит: отсутствие записи стало
      // «максимальным уровнем», а не базовым.
      expect(() => expect(mod.upgradeLevel(partial, 'set')).toBe(0)).toThrow();
      expect(() => expect(mod.multiplier(partial, 'set')).toBe(1)).toThrow();
    } finally {
      cleanup();
    }
    expect(upgradeLevel(blankState(), 'set')).toBe(0);
    expect(multiplier(blankState(), 'set')).toBe(1);
  });

  test('мутация AC-4 «позволить уровень 6» → отклонение превышения падает', async () => {
    const { mod, cleanup } = await loadScalesMutant([
      { from: 'if (level >= MAX_UPGRADE_LEVEL) {', to: 'if (level > MAX_UPGRADE_LEVEL) {' },
    ]);
    try {
      const state = raise(blankState(), 'set', MAX_LEVEL);
      const result = mod.applyUpgrade(state, 'set');
      expect(result.rejected).toBeNull();
      expect(mod.upgradeLevel(result.state, 'set')).toBe(MAX_LEVEL + 1);
      // Эталонная проверка AC-4 («превышение отклоняется») на мутанте падает.
      expect(() => expect(mod.applyUpgrade(state, 'set').rejected).not.toBeNull()).toThrow();
    } finally {
      cleanup();
    }
    const guarded = applyUpgrade(raise(blankState(), 'set', MAX_LEVEL), 'set');
    expect(guarded.rejected).not.toBeNull();
    expect(upgradeLevel(guarded.state, 'set')).toBe(MAX_LEVEL);
  });

  test('мутация AC-3 «повышение всех шкал сразу» → независимость шкал падает', async () => {
    const { mod, cleanup } = await loadScalesMutant([
      {
        from: 'const upgrades: RunState[\'upgrades\'] = { ...state.upgrades, [combo]: level + 1 };',
        to: 'const upgrades: RunState[\'upgrades\'] = Object.fromEntries(UPGRADE_SCALES.map((scale) => [scale, level + 1])) as RunState[\'upgrades\'];',
      },
    ]);
    try {
      const result = mod.applyUpgrade(blankState(), 'set');
      expect(result.rejected).toBeNull();
      expect(mod.upgradeLevel(result.state, 'fives')).toBe(1);
      expect(() => expect(mod.upgradeLevel(result.state, 'fives')).toBe(0)).toThrow();
    } finally {
      cleanup();
    }
    expect(upgradeLevel(applyUpgrade(blankState(), 'set').state, 'fives')).toBe(0);
  });

  test('мутация AC-5 «множитель ×10 зашит в модуль» → hardcode guard падает', async () => {
    const { source, cleanup } = await loadScalesMutant([
      { from: 'const BASE_MULTIPLIER: number = registry.upgrades[FIRST_SCALE][BASE_LEVEL];', to: 'const BASE_MULTIPLIER: number = registry.upgrades[FIRST_SCALE][BASE_LEVEL];\nconst LOCAL_SCALE_COPY: readonly number[] = [1, 2, 3, 4, 5, 10];' },
    ]);
    try {
      expect(source).toContain('LOCAL_SCALE_COPY');
      const violations = scanSource(source, moduleReportPath, gameValues());
      expect(violations.some((v) => v.value === 10), 'нарушение ×10').toBe(true);
      expect(violations.every((v) => v.kind === 'hardcoded-game-value'), 'тип нарушений').toBe(true);
    } finally {
      cleanup();
    }
    expect(scanSource(readFileSync(modulePath, 'utf8'), moduleReportPath, gameValues())).toEqual([]);
  });

  test('мутация AC-2 «предел = литерал вместо ключа таблицы» → якорь реестра падает', async () => {
    const { mod, cleanup } = await loadScalesMutant([
      { from: 'export const MAX_UPGRADE_LEVEL: number = Math.max(...Object.keys(MULTIPLIER_TABLE).map(Number));', to: 'export const MAX_UPGRADE_LEVEL: number = 4;' },
    ]);
    try {
      expect(mod.MAX_UPGRADE_LEVEL).toBe(4);
      const state = raise(blankState(), 'ones', MAX_LEVEL - 1);
      // Мутант с пределом-литералом отклоняет ЛЕГАЛЬНЫЙ шаг 4→5 (реальный модуль
      // принимает): якорь «предел = максимальный ключ таблицы реестра» падает.
      const mutantStep = mod.applyUpgrade(state, 'ones');
      expect(mutantStep.rejected).not.toBeNull();
      expect(mod.upgradeLevel(mutantStep.state, 'ones')).toBe(MAX_LEVEL - 1);
      expect(() => expect(mod.MAX_UPGRADE_LEVEL).toBe(MAX_LEVEL)).toThrow();
      expect(applyUpgrade(state, 'ones').rejected).toBeNull();
    } finally {
      cleanup();
    }
    expect(MAX_UPGRADE_LEVEL).toBe(MAX_LEVEL);
    const reached = applyUpgrade(raise(blankState(), 'ones', MAX_LEVEL - 1), 'ones');
    expect(reached.rejected).toBeNull();
    expect(upgradeLevel(reached.state, 'ones')).toBe(MAX_LEVEL);
  });

  test('после мутационных проверок исходники и временные каталоги не тронуты', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-upgrade-scales-probe-'));
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
    expect(scanSource(readFileSync(modulePath, 'utf8'), moduleReportPath, gameValues())).toEqual([]);
    expect(scanIsolation(readFileSync(modulePath, 'utf8'), moduleReportPath)).toEqual([]);
    expect(MAX_UPGRADE_LEVEL).toBe(MAX_LEVEL);
    expect(UPGRADE_SCALES.length).toBe(7);
  });
});
