import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { reduce } from '../../../src/engine/src/core/reducer';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { CharacterState, ClassId, RunState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { ComboType } from '../../../src/engine/src/data/registry';
import {
  MAX_UPGRADE_LEVEL,
  UPGRADE_SCALES,
  applyUpgrade,
  multiplier,
  upgradeLevel,
} from '../../../src/engine/src/upgrades/scales';
import {
  canUpgrade,
  classLevelCap,
  isClassMaxed,
  maxedUpgradeTargets,
  partyClassesMaxed,
  restOnlyHealing,
  scaleCap,
  upgradeRejection,
  upgradeTargets,
} from '../../../src/engine/src/upgrades/cap';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-004 (combo-upgrades): E21 предел — предикаты некликабельной ветки и отклонение
// сверх предела (TR-combo-004). Канон design/RULES.md §9.3 «[УТОЧНЕНО] Предел шкал
// (E21)»: максимизированная ветка некликабельна; если улучшать нечего (все шкалы и
// классы на пределе) — только восполнение здоровья, посещение не расходуется впустую;
// §7 (шкалы уровней 0–5), §6.1 (Рыцарь, уровни 0–5), §6.2 (Маг, множители 1–5).
// Control-manifest Feature: «Never превысить предел шкалы / кликать максимизированную
// ветку». ADR-0002: недоступность определяет движок — тесты сверяют предикаты story-004
// с reject applyUpgrade (текст и факт отказа принадлежат переходу). ADR-0008: оба предела
// (шкала §7 и класс §6) адресуются реестром; литералов «5» в модуле нет.
//
// Границы истории (Out of Scope): сам reject applyUpgrade — story-001 (здесь сверяется
// связность предикат ↔ reject); списание посещения и «лечение» — rewards-005: в RunState
// флага расхода посещения узла нет (MapNode.revealed — скрытость содержимого маршрута
// §8.1, не флаг расхода), поэтому здесь проверяется только «отказ не тронул ни одну
// ветку состояния»; disabled-кнопки — Presentation (ADR-0011, deferred).
//
// Всё детерминировано (фикстуры, сид 42, без Math.random/таймеров/DOM); мутации — во
// временных копиях в os.tmpdir с откатом (rmSync) и ассертом отсутствия остатков.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const capPath = join(engineSrc, 'upgrades', 'cap.ts');
const scalesPath = join(engineSrc, 'upgrades', 'scales.ts');
const registryPath = join(engineSrc, 'data', 'registry.ts');
const indexPath = join(engineSrc, 'index.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const capReportPath = 'src/engine/src/upgrades/cap.ts';

// ─── Реестровые якоря (ADR-0008: значения читаются из реестра, не литералом) ───

/** Таблица §7 реестра: уровень → множитель (нулевого уровня в таблице нет). */
const TABLE = registry.tables.upgrade_multipliers;

/** Максимальный канонический уровень §7 — максимальный ключ таблицы реестра. */
const SCALE_CAP = Math.max(...Object.keys(TABLE).map(Number));

/** Предел класса §6 — максимальный ключ её реестровой таблицы (независимый эталон). */
function classCapOf(classId: ClassId): number {
  const table: Readonly<Record<number, unknown>> =
    classId === 'knight' ? registry.tables.knight_trigger : registry.tables.mage_multiplier;
  return Math.max(...Object.keys(table).map(Number));
}

/** Все классы закрытого union (исчерпывающая сверка предела класса). */
const ALL_CLASSES: readonly ClassId[] = ['knight', 'mage'];

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Забег с партией заданных классов (INIT_RUN, сид 42; уровни классов 0). */
function partyRun(classes: readonly ClassId[]): RunState {
  const ids = classes.map((_, i) => `char-${String.fromCharCode(97 + i)}`);
  const step = reduce(blankState(), {
    type: 'INIT_RUN',
    players: classes.length,
    classes: [...classes],
    seed: 42,
    initiative: ids,
  });
  if (step.rejected !== null) throw new Error(step.rejected);
  return step.state;
}

/** Партия Рыцарь + Маг (оба класса §6.1/§6.2 присутствую в забеге). */
function knightMageRun(): RunState {
  return partyRun(['knight', 'mage']);
}

/** Партия 4 с повторными классами (два Рыцаря, два Мага; E24). */
function repeatedClassesRun(): RunState {
  return partyRun(['knight', 'knight', 'mage', 'mage']);
}

/**
 * Уровень шкалы «как в состоянии» без модуля — прямое чтение поля: независимый
 * эталон предикатов (не копия их логики).
 */
function rawLevel(state: RunState, combo: ComboType): number {
  return (state.upgrades as Partial<Record<ComboType, number>>)[combo] ?? 0;
}

/** Шкала на уровне произвольно (в т.ч. вне домена 0..предел — повреждённая запись). */
function withScaleLevel(state: RunState, combo: ComboType, level: number): RunState {
  return { ...state, upgrades: { ...state.upgrades, [combo]: level } };
}

/** Уровни класса по записям партии позиционно (иммутабельно, без модуля). */
function withLevels(state: RunState, levels: readonly number[]): RunState {
  return { ...state, party: state.party.map((c, i) => ({ ...c, level: levels[i] })) };
}

/** Персонаж на пределе прокачки своего класса (§6-таблица реестра). */
function characterAtCap(character: CharacterState): CharacterState {
  return { ...character, level: classCapOf(character.class) };
}

/** Вся партия на пределе прокачки классов. */
function withClassesAtCap(state: RunState): RunState {
  return { ...state, party: state.party.map(characterAtCap) };
}

/** Повышение шкалы до предела ЕДИНСТВЕННЫМ каналом (applyUpgrade). */
function raiseToCap(state: RunState, combo: ComboType): RunState {
  let current = state;
  for (let i = 0; i <= SCALE_CAP; i += 1) {
    const step = applyUpgrade(current, combo);
    if (step.rejected !== null) break;
    current = step.state;
  }
  return current;
}

/** Все семь шкал §7 на пределе. */
function maxAllScales(state: RunState): RunState {
  let current = state;
  for (const combo of UPGRADE_SCALES) current = raiseToCap(current, combo);
  return current;
}

/** Снимок шкал (сверка «ни одна шкала не изменилась»). */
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

/** Неизвестная реестру шкала (payload ГМа/UI вне перечня §7). */
const BOGUS_SCALE = 'triad' as ComboType;

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ScalesModule = {
  MAX_UPGRADE_LEVEL: number;
  applyUpgrade: typeof applyUpgrade;
  upgradeLevel: typeof upgradeLevel;
};

type CapModule = {
  scaleCap: typeof scaleCap;
  canUpgrade: typeof canUpgrade;
  maxedUpgradeTargets: typeof maxedUpgradeTargets;
  upgradeTargets: typeof upgradeTargets;
  classLevelCap: typeof classLevelCap;
  isClassMaxed: typeof isClassMaxed;
  partyClassesMaxed: typeof partyClassesMaxed;
  restOnlyHealing: typeof restOnlyHealing;
  upgradeRejection: typeof upgradeRejection;
};

/** Блок отказа applyUpgrade (дословно из scales.ts) — цель мутации «кламп вместо reject». */
const REJECT_BLOCK = [
  '  if (level >= MAX_UPGRADE_LEVEL) {',
  '    return {',
  '      state,',
  '      rejected: `Шкала прокачки «${combo}» уже на максимальном уровне ${MAX_UPGRADE_LEVEL} (RULES §7)`,',
  '    };',
  '  }',
].join('\n');

/** Мутант: отказ заменён клампом на пределе (переход «принимается» без причины). */
const CLAMP_BLOCK = [
  '  if (level >= MAX_UPGRADE_LEVEL) {',
  "    const clamped: RunState['upgrades'] = { ...state.upgrades, [combo]: MAX_UPGRADE_LEVEL };",
  '    return { state: { ...state, upgrades: clamped }, rejected: null };',
  '  }',
].join('\n');

type Mutants = {
  scales: ScalesModule;
  cap: CapModule;
  capSource: string;
  cleanup: () => void;
};

/**
 * Загружает пару модулей во временном каталоге: scales.ts и cap.ts с опциональными
 * мутациями. Runtime-зависимости: data/registry (копируется) и соседний upgrades/scales;
 * type-импорты core/state стираются stripTypeScriptTypes. Каждая мутация обязана
 * найтись в исходнике (иначе тест ошибки, а не ложная чувствительность). Откат — rmSync.
 */
async function loadMutants(
  scalesReplacements: ReadonlyArray<{ from: string; to: string }> = [],
  capReplacements: ReadonlyArray<{ from: string; to: string }> = [],
): Promise<Mutants> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-upgrade-cap-mutant-'));
  try {
    writeFileSync(
      join(dir, 'registry.mjs'),
      stripTypeScriptTypes(readFileSync(registryPath, 'utf8'), { mode: 'strip' }),
      'utf8',
    );

    let scales = readFileSync(scalesPath, 'utf8');
    for (const { from, to } of scalesReplacements) {
      if (!scales.includes(from)) throw new Error(`Мутация не найдена в scales.ts: ${from}`);
      scales = scales.replace(from, to);
    }
    scales = scales.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const scalesFile = join(dir, 'scales.mjs');
    writeFileSync(scalesFile, stripTypeScriptTypes(scales, { mode: 'strip' }), 'utf8');

    let cap = readFileSync(capPath, 'utf8');
    for (const { from, to } of capReplacements) {
      if (!cap.includes(from)) throw new Error(`Мутация не найдена в cap.ts: ${from}`);
      cap = cap.replace(from, to);
    }
    cap = cap
      .replaceAll("from '../data/registry'", "from './registry.mjs'")
      .replaceAll("from './scales'", "from './scales.mjs'");
    const capFile = join(dir, 'cap.mjs');
    writeFileSync(capFile, stripTypeScriptTypes(cap, { mode: 'strip' }), 'utf8');

    // Спецификаторы выбираются в runtime (временный каталог в os.tmpdir) — статический
    // импорт невозможна; намеренная загрузка модулей-мутантов (exception правила).
    const scalesMod = (await import(pathToFileURL(scalesFile).href)) as ScalesModule;
    const capMod = (await import(pathToFileURL(capFile).href)) as CapModule;
    return {
      scales: scalesMod,
      cap: capMod,
      capSource: cap,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Игровые значения реестра (для hardcode-скана модуля). */
function gameValues(): Map<number, string[]> {
  return collectGameValues(yamlPath);
}

// ─── AC-1: шкалы на пределе исключены из допустимых целей ───

describe('story-004 AC-1: максимизированная ветка некликабельна, предел — из реестра', () => {
  test('scaleCap = длина производной шкалы реестра − 1 = MAX_UPGRADE_LEVEL = ключ таблицы §7', () => {
    expect(SCALE_CAP).toBe(MAX_UPGRADE_LEVEL);
    for (const combo of UPGRADE_SCALES) {
      expect(scaleCap(combo), `scaleCap ${combo}`).toBe(registry.upgrades[combo].length - 1);
      expect(scaleCap(combo), `согласование с каналом отказа ${combo}`).toBe(MAX_UPGRADE_LEVEL);
    }
    expect(UPGRADE_SCALES.length).toBe(7);
  });

  test('blank-state: ни одна шкала не на пределе, доступны все 7 целей', () => {
    const state = blankState();
    expect(maxedUpgradeTargets(state)).toEqual([]);
    expect(upgradeTargets(state)).toEqual([...UPGRADE_SCALES]);
    for (const combo of UPGRADE_SCALES) {
      expect(canUpgrade(state, combo), combo).toBe(true);
      expect(upgradeLevel(state, combo), combo).toBe(0);
    }
    expect(restOnlyHealing(state)).toBe(false);
  });

  test('fives на пределе, остальные ниже → fives исключена, шесть целей осталось (QA AC-1)', () => {
    const state = raiseToCap(knightMageRun(), 'fives');
    expect(upgradeLevel(state, 'fives')).toBe(SCALE_CAP);
    expect(canUpgrade(state, 'fives')).toBe(false);
    expect(maxedUpgradeTargets(state)).toEqual(['fives']);
    const expected = [...UPGRADE_SCALES].filter((combo) => combo !== 'fives');
    expect(upgradeTargets(state)).toEqual(expected);
    for (const combo of expected) {
      expect(canUpgrade(state, combo), combo).toBe(true);
    }
  });

  test('все 7 шкал на пределе → пустой список целей, maxed = весь перечень (edge QA AC-1)', () => {
    const state = maxAllScales(knightMageRun());
    expect(upgradeTargets(state)).toEqual([]);
    expect(maxedUpgradeTargets(state)).toEqual([...UPGRADE_SCALES]);
    for (const combo of UPGRADE_SCALES) {
      expect(canUpgrade(state, combo), combo).toBe(false);
      expect(multiplier(state, combo), combo).toBe(TABLE[SCALE_CAP]);
    }
  });

  test('частичный предел: три шкалы исключены, четыре доступны, разбиение полное', () => {
    let state = knightMageRun();
    for (const combo of ['set', 'ones', 'royal'] as ComboType[]) state = raiseToCap(state, combo);
    expect(maxedUpgradeTargets(state)).toEqual(
      UPGRADE_SCALES.filter((combo) => combo === 'ones' || combo === 'royal' || combo === 'set'),
    );
    expect(upgradeTargets(state)).toEqual(
      UPGRADE_SCALES.filter((combo) => !['ones', 'royal', 'set'].includes(combo)),
    );
    expect(upgradeTargets(state).length + maxedUpgradeTargets(state).length).toBe(UPGRADE_SCALES.length);
  });

  test('шкала вне домена (level > предел) некликабельна и совпадает с отказом applyUpgrade', () => {
    const state = maxAllScales(knightMageRun());
    for (const level of [SCALE_CAP + 1, SCALE_CAP + 3]) {
      const damaged = withScaleLevel(state, 'quad', level);
      expect(canUpgrade(damaged, 'quad'), `уровень ${level}`).toBe(false);
      expect(maxedUpgradeTargets(damaged).includes('quad'), `уровень ${level}`).toBe(true);
      expect(applyUpgrade(damaged, 'quad').rejected, `уровень ${level}`).not.toBeNull();
    }
  });

  test('неизвестная реестру шкала не является целью и не попадает в maxed', () => {
    const state = knightMageRun();
    expect(canUpgrade(state, BOGUS_SCALE)).toBe(false);
    expect(Number.isNaN(scaleCap(BOGUS_SCALE))).toBe(true);
    expect(upgradeTargets(state)).not.toContain(BOGUS_SCALE);
    expect(maxedUpgradeTargets(state)).not.toContain(BOGUS_SCALE);
    const partition = [...upgradeTargets(state), ...maxedUpgradeTargets(state)].sort();
    expect(partition).toEqual([...UPGRADE_SCALES].sort());
  });
});

// ─── AC-2: restOnlyHealing — все шкалы И все классы на пределе ───

describe('story-004 AC-2: restOnlyHealing — «улучшать нечего» по шкалам и классам', () => {
  test('classLevelCap адресуется §6-таблицами реестра для обоих классов', () => {
    for (const classId of ALL_CLASSES) {
      expect(classLevelCap(classId), classId).toBe(classCapOf(classId));
    }
    expect(classLevelCap('knight')).toBe(
      Math.max(...Object.keys(registry.tables.knight_trigger).map(Number)),
    );
    expect(classLevelCap('mage')).toBe(
      Math.max(...Object.keys(registry.tables.mage_multiplier).map(Number)),
    );
  });

  test('isClassMaxed: level < предел — false, level = предел и выше — true', () => {
    for (const character of knightMageRun().party) {
      const cap = classCapOf(character.class);
      expect(isClassMaxed(character), `${character.class} уровень 0`).toBe(false);
      expect(isClassMaxed({ ...character, level: cap - 1 }), `${character.class} cap-1`).toBe(false);
      expect(isClassMaxed({ ...character, level: cap }), `${character.class} cap`).toBe(true);
      expect(isClassMaxed({ ...character, level: cap + 2 }), `${character.class} cap+2`).toBe(true);
    }
  });

  test('все шкалы на пределе и вся партия на пределе класса → true', () => {
    const state = withClassesAtCap(maxAllScales(knightMageRun()));
    expect(partyClassesMaxed(state)).toBe(true);
    expect(maxedUpgradeTargets(state).length).toBe(UPGRADE_SCALES.length);
    expect(restOnlyHealing(state)).toBe(true);
    expect(upgradeTargets(state)).toEqual([]);
  });

  test('все шкалы на пределе, один класс ниже предела → false (QA AC-2)', () => {
    const base = maxAllScales(knightMageRun());
    for (const character of base.party) {
      const lagging = withLevels(base, base.party.map((c) => (c.id === character.id ? classCapOf(c.class) - 1 : classCapOf(c.class))));
      expect(partyClassesMaxed(lagging), `отстал ${character.class}`).toBe(false);
      expect(restOnlyHealing(lagging), `отстал ${character.class}`).toBe(false);
    }
    expect(restOnlyHealing(withClassesAtCap(base))).toBe(true);
  });

  test('mixed: шкалы не все на пределе, классы все на пределе → false', () => {
    const state = withClassesAtCap(maxAllScales(knightMageRun()));
    expect(restOnlyHealing(state)).toBe(true);
    for (const combo of UPGRADE_SCALES) {
      const oneStepBack = { ...state, upgrades: { ...state.upgrades, [combo]: SCALE_CAP - 1 } };
      expect(restOnlyHealing(oneStepBack), combo).toBe(false);
      expect(upgradeTargets(oneStepBack), combo).toContain(combo);
    }
  });

  test('empty party (blank-state) с прокачанными шкалами: конъюнкция по партиям вакуумна', () => {
    const noParty = maxAllScales(blankState());
    expect(noParty.party).toEqual([]);
    expect(partyClassesMaxed(noParty)).toBe(true);
    expect(restOnlyHealing(noParty)).toBe(true);
    expect(restOnlyHealing(blankState())).toBe(false);
  });

  test('партия с повторными классами: каждая запись партии проверяется отдельно', () => {
    const base = maxAllScales(repeatedClassesRun());
    const cap = classCapOf('knight');
    expect(restOnlyHealing(withLevels(base, [cap, cap, cap, cap - 1]))).toBe(false);
    expect(restOnlyHealing(withLevels(base, [cap - 1, cap, cap, cap]))).toBe(false);
    expect(restOnlyHealing(withClassesAtCap(base))).toBe(true);
    expect(base.party.map((c) => c.class)).toEqual(['knight', 'knight', 'mage', 'mage']);
  });

  test('предикат ↔ независимый эталон по полю состояния (решётка шкала × уровень класса)', () => {
    const classes = [0, 1, classCapOf('knight') - 1, classCapOf('knight')];
    const scales = [0, 1, SCALE_CAP - 1, SCALE_CAP];
    for (const scale of scales) {
      for (const level of classes) {
        // Шесть шкал заведомо на пределе, «set» — на сеточном уровне; оба класса партии
        // на сеточном уровне: эталон считается по полям состояния, без логики модуля.
        const base = maxAllScales(knightMageRun());
        const state = withScaleLevel(withLevels(base, [level, level]), 'set', scale);
        const expected = scale >= SCALE_CAP && level >= classCapOf('knight') && level >= classCapOf('mage');
        expect(restOnlyHealing(state), `шкала ${scale}/класс ${level}`).toBe(expected);
        const expectedMaxed = scale >= SCALE_CAP;
        expect(maxedUpgradeTargets(state).includes('set'), `maxed ${scale}`).toBe(expectedMaxed);
        expect(canUpgrade(state, 'set'), `canUpgrade ${scale}`).toBe(!expectedMaxed);
      }
    }
  });

  test('предикат читает фактические уровни: rawLevel совпадает с upgradeLevel на решётке', () => {
    let state = knightMageRun();
    state = raiseToCap(state, 'set');
    state = withScaleLevel(state, 'ones', SCALE_CAP - 2);
    for (const combo of UPGRADE_SCALES) {
      expect(upgradeLevel(state, combo), combo).toBe(rawLevel(state, combo));
      expect(canUpgrade(state, combo), combo).toBe(rawLevel(state, combo) < SCALE_CAP);
    }
  });
});

// ─── AC-3: отклонение сверх предела — русская причина без последствий ───

describe('story-004 AC-3: попытка сверх предела отклоняется с русской причиной без изменений', () => {
  test('шкала на пределе: rejected не пустая, кириллица, ссылка на §7 и предел реестра', () => {
    const state = raiseToCap(knightMageRun(), 'set');
    const result = applyUpgrade(state, 'set');
    const reason = result.rejected ?? '';
    expect(result.rejected).not.toBeNull();
    expect(reason.length).toBeGreaterThan(0);
    expect(CYRILLIC.test(reason), reason).toBe(true);
    expect(reason.includes('§7'), 'ссылка на §7').toBe(true);
    expect(reason.includes(String(SCALE_CAP)), 'число предела из реестра').toBe(true);
    expect(reason.includes('set'), 'причина называет шкалу').toBe(true);
  });

  test('отклонение не меняет ни одну из семи шкал; state и ветка upgrades referentially equal', () => {
    const state = raiseToCap(knightMageRun(), 'set');
    const before = snapshot(state);
    const result = applyUpgrade(state, 'set');
    expect(result.state).toBe(state);
    expect(result.state.upgrades).toBe(state.upgrades);
    expect(snapshot(result.state)).toEqual(before);
    for (const combo of UPGRADE_SCALES) {
      expect(upgradeLevel(result.state, combo), combo).toBe(before[combo]);
    }
  });

  test('запрошенная шкала не изменилась, остальные шесть не сдвинулись (вентиль E21)', () => {
    let state = knightMageRun();
    for (const combo of UPGRADE_SCALES) state = raiseToCap(state, combo);
    state = withScaleLevel(state, 'fives', SCALE_CAP - 1);
    const before = snapshot(state);
    // Все шкалы кроме fives — на пределе: каждая попытка отклонена, fives легальна.
    for (const combo of UPGRADE_SCALES) {
      const result = applyUpgrade(state, combo);
      if (combo === 'fives') {
        expect(result.rejected, combo).toBeNull();
        expect(upgradeLevel(result.state, 'fives')).toBe(SCALE_CAP);
        continue;
      }
      expect(result.state, combo).toBe(state);
      expect(result.rejected, combo).not.toBeNull();
    }
    expect(snapshot(state)).toEqual(before);
  });

  test('отклонение не трогает RNG, журнал, партию, маршрут, фазу и золото', () => {
    const state = withClassesAtCap(maxAllScales(knightMageRun()));
    for (const combo of UPGRADE_SCALES) {
      const result = applyUpgrade(state, combo);
      expect(result.state.rng, combo).toBe(state.rng);
      expect(result.state.journal, combo).toBe(state.journal);
      expect(result.state.party, combo).toBe(state.party);
      expect(result.state.map, combo).toBe(state.map);
      expect(result.state.node, combo).toBe(state.node);
      expect(result.state.phase, combo).toBe(state.phase);
      expect(result.state.gold, combo).toBe(state.gold);
      expect(result.state.seed, combo).toBe(state.seed);
      expect(result.state.floorFlags, combo).toBe(state.floorFlags);
    }
  });

  test('неизвестный тип: та же семантика отказа (русская причина, state тот же, шкалы целы)', () => {
    const state = knightMageRun();
    const before = snapshot(state);
    const result = applyUpgrade(state, BOGUS_SCALE);
    expect(result.state).toBe(state);
    expect(result.rejected).not.toBeNull();
    expect(CYRILLIC.test(result.rejected ?? ''), 'русская причина').toBe(true);
    expect((result.rejected ?? '').includes('triad'), 'тип назван в причине').toBe(true);
    expect(snapshot(result.state)).toEqual(before);
    expect(result.state.journal).toBe(state.journal);
    expect(result.state.rng).toBe(state.rng);
  });

  test('upgradeRejection — тот же текст, что у reject движка, на решётке шкала × уровень', () => {
    for (const combo of UPGRADE_SCALES) {
      for (const level of [0, 1, 2, 3, 4, SCALE_CAP, SCALE_CAP + 2]) {
        const state = withScaleLevel(knightMageRun(), combo, level);
        const engineReason = applyUpgrade(state, combo).rejected;
        expect(upgradeRejection(state, combo), `${combo}/${level}`).toBe(engineReason);
      }
    }
    expect(upgradeRejection(knightMageRun(), BOGUS_SCALE)).toBe(
      applyUpgrade(knightMageRun(), BOGUS_SCALE).rejected,
    );
  });

  test('canUpgrade ⇔ «applyUpgrade примет переход» на всей решётке (несовпадение = баг)', () => {
    for (const combo of UPGRADE_SCALES) {
      for (const level of [0, 1, SCALE_CAP - 1, SCALE_CAP, SCALE_CAP + 1]) {
        const state = withScaleLevel(knightMageRun(), combo, level);
        const accepted = applyUpgrade(state, combo).rejected === null;
        expect(canUpgrade(state, combo), `${combo}/${level}`).toBe(accepted);
        expect(upgradeRejection(state, combo) === null, `${combo}/${level}`).toBe(accepted);
      }
    }
  });

  test('отклонение оставляет партию/маршрут нетронутыми при пустых целях (E21 «только лечение»)', () => {
    const state = withClassesAtCap(maxAllScales(knightMageRun()));
    const before = JSON.stringify(state);
    for (const combo of UPGRADE_SCALES) {
      const result = applyUpgrade(state, combo);
      expect(result.state).toBe(state);
      expect(CYRILLIC.test(result.rejected ?? ''), combo).toBe(true);
    }
    expect(JSON.stringify(state)).toBe(before);
    expect(upgradeTargets(state)).toEqual([]);
    expect(restOnlyHealing(state)).toBe(true);
  });
});

// ─── AC-4: предикаты — чистые функции состояния, без RNG ───

describe('story-004 AC-4: предикаты предела — чистые, детерминированные, без RNG', () => {
  test('двойной вызов предикатов: равные результаты, вход не мутируется, rng тот же', () => {
    const state = deepFreeze(withClassesAtCap(maxAllScales(knightMageRun())));
    const rngBefore = state.rng;
    const journalBefore = state.journal;
    const upgradesBefore = state.upgrades;
    const partyBefore = state.party;

    const first = {
      maxed: [...maxedUpgradeTargets(state)],
      targets: [...upgradeTargets(state)],
      rest: restOnlyHealing(state),
      rejection: upgradeRejection(state, 'set'),
      canSet: canUpgrade(state, 'set'),
    };
    const second = {
      maxed: [...maxedUpgradeTargets(state)],
      targets: [...upgradeTargets(state)],
      rest: restOnlyHealing(state),
      rejection: upgradeRejection(state, 'set'),
      canSet: canUpgrade(state, 'set'),
    };

    expect(second).toEqual(first);
    expect(state.rng).toBe(rngBefore);
    expect(state.journal).toBe(journalBefore);
    expect(state.upgrades).toBe(upgradesBefore);
    expect(state.party).toBe(partyBefore);

    for (const character of state.party) {
      const before = JSON.stringify(character);
      expect(isClassMaxed(character)).toBe(true);
      expect(JSON.stringify(character)).toBe(before);
    }
  });

  test('отказ после двойного вызова предиката не двигает RNG-потоки', () => {
    const state = raiseToCap(knightMageRun(), 'royal');
    const json = JSON.stringify(state.rng);
    canUpgrade(state, 'royal');
    upgradeRejection(state, 'royal');
    const result = applyUpgrade(state, 'royal');
    expect(JSON.stringify(result.state.rng)).toBe(json);
    expect(result.state.rng).toBe(state.rng);
  });

  test('детерминизм: равные состояния равны и по предикатам, и по serialised-снимку', () => {
    const a = withClassesAtCap(maxAllScales(partyRun(['knight', 'mage'])));
    const b = withClassesAtCap(maxAllScales(partyRun(['knight', 'mage'])));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(restOnlyHealing(a)).toBe(restOnlyHealing(b));
    expect(restOnlyHealing(a)).toBe(true);
    expect(maxedUpgradeTargets(a)).toEqual(maxedUpgradeTargets(b));
    expect(upgradeRejection(a, 'royal')).toBe(upgradeRejection(b, 'royal'));
  });

  test('сериализуемое состояние (ADR-0010): round-trip сохраняет выводы предикатов', () => {
    const state = withLevels(raiseToCap(knightMageRun(), 'quad'), [0, classCapOf('mage')]);
    const restored = JSON.parse(JSON.stringify(state)) as RunState;
    expect(maxedUpgradeTargets(restored)).toEqual(maxedUpgradeTargets(state));
    expect(restOnlyHealing(restored)).toBe(restOnlyHealing(state));
    expect(restOnlyHealing(restored)).toBe(false);
    expect(upgradeRejection(restored, 'quad')).toBe(upgradeRejection(state, 'quad'));
  });

  test('чистота функций-получателей: вход не меняется, предел — свойство реестра', () => {
    const base = knightMageRun();
    const jsonBefore = JSON.stringify(base);
    const character = { ...base.party[0] };
    const characterBefore = JSON.stringify(character);
    expect(classLevelCap(character.class)).toBe(classCapOf(character.class));
    expect(isClassMaxed(character)).toBe(false);
    expect(JSON.stringify(character)).toBe(characterBefore);
    // Предел одинаков для всех семи шкал (§7 общий) и не зависит от состояния забега;
    // легальные цели не дают причины отказа и не меняют состояние.
    for (const combo of UPGRADE_SCALES) {
      expect(scaleCap(combo), combo).toBe(SCALE_CAP);
      expect(upgradeRejection(base, combo), combo).toBeNull();
    }
    expect(restOnlyHealing(base)).toBe(false);
    expect(JSON.stringify(base)).toBe(jsonBefore);
  });

  test('статика: cap.ts чист от игровых литералов и запрещённых обращений (ADR-0001/0008)', () => {
    const source = readFileSync(capPath, 'utf8');
    expect(scanSource(source, capReportPath, gameValues())).toEqual([]);
    expect(scanIsolation(source, capReportPath)).toEqual([]);
    expect(source).toContain('registry.upgrades[combo]');
    expect(source).toContain('registry.tables.knight_trigger');
    expect(source).toContain('registry.tables.mage_multiplier');
    for (const literal of ['>= 5', '< 5', '= 5', ': 5', '=== 5', '[5]', '(5)']) {
      expect(source.includes(literal), `литерал ${literal}`).toBe(false);
    }
  });

  test('internal: cap.ts не реэкспортируется из публичного index пакета (ADR-0002)', () => {
    const indexSrc = readFileSync(indexPath, 'utf8');
    expect(indexSrc).not.toContain('upgrades/cap');
    expect(indexSrc).not.toContain('restOnlyHealing');
    expect(indexSrc).not.toContain('maxedUpgradeTargets');
  });
});

// ─── Мутационная чувствительность (QA story-004; os.tmpdir с откатом) ───

describe('story-004: мутации во временных копиях → инварианты E21 падают; после отката чисто', () => {
  test('мутация «кламп вместо reject» → AC-3 падает: отказ без причины, переход меняет state', async () => {
    const { scales, cap, cleanup } = await loadMutants([{ from: REJECT_BLOCK, to: CLAMP_BLOCK }]);
    try {
      const state = withScaleLevel(knightMageRun(), 'set', SCALE_CAP);
      const clamped = scales.applyUpgrade(state, 'set');
      expect(clamped.rejected).toBeNull();
      expect(clamped.state).not.toBe(state);
      // Эталонная проверка AC-3 на мутанте падает: отказа нет, причина пуста.
      expect(() => expect(clamped.rejected).not.toBeNull()).toThrow();
      expect(() => expect(clamped.state).toBe(state)).toThrow();
      // Предикат «некликабельно» остаётся, а переход принимает → связка рвётся (AC-3/AC-4).
      expect(cap.canUpgrade(state, 'set')).toBe(false);
      expect(() =>
        expect(cap.canUpgrade(state, 'set')).toBe(scales.applyUpgrade(state, 'set').rejected === null),
      ).toThrow();
      // upgradeRejection обязан отдать причину движка; мутант даёт пустую.
      expect(cap.upgradeRejection(state, 'set')).toBeNull();
      expect(() => expect(cap.upgradeRejection(state, 'set')).not.toBeNull()).toThrow();
      // Эталонный модуль: отказ с русской причиной, state тот же.
      const live = applyUpgrade(state, 'set');
      expect(live.rejected).not.toBeNull();
      expect(live.state).toBe(state);
    } finally {
      cleanup();
    }
    expect(applyUpgrade(withScaleLevel(knightMageRun(), 'set', SCALE_CAP), 'set').rejected).not.toBeNull();
  });

  test('мутация «предел §7 = литерал 5 вместо реестра» → hardcode guard падает', async () => {
    const { cap, capSource, cleanup } = await loadMutants([], [
      {
        from: '  return isUpgradeScale(combo) ? highestLevel(registry.upgrades[combo]) : Number.NaN;',
        to: '  return isUpgradeScale(combo) ? 5 : Number.NaN;',
      },
      {
        from: '  return highestLevel(CLASS_LEVEL_TABLES[classId]);',
        to: '  return 5;',
      },
    ]);
    try {
      const violations = scanSource(capSource, capReportPath, gameValues());
      expect(violations.length, 'литералы предела').toBeGreaterThan(0);
      expect(violations.some((v) => v.value === 5), 'литерал 5 пойман').toBe(true);
      expect(violations.every((v) => v.kind === 'hardcoded-game-value'), 'тип нарушений').toBe(true);
      // Поведение мутанта СЕЙЧАС совпадает с эталоном (реестр даёт тот же предел),
      // поэтому ловит именно статическая проверка ADR-0008: зашитое число переживёт
      // правку канона §7 и разойдётся с reject applyUpgrade молча.
      expect(cap.scaleCap('set')).toBe(SCALE_CAP);
      expect(cap.classLevelCap('mage')).toBe(classCapOf('mage'));
      expect(cap.canUpgrade(withScaleLevel(knightMageRun(), 'set', SCALE_CAP - 1), 'set')).toBe(true);
      expect(cap.canUpgrade(withScaleLevel(knightMageRun(), 'set', SCALE_CAP), 'set')).toBe(false);
    } finally {
      cleanup();
    }
    expect(scanSource(readFileSync(capPath, 'utf8'), capReportPath, gameValues())).toEqual([]);
    expect(scaleCap('set')).toBe(registry.upgrades['set'].length - 1);
    expect(classLevelCap('mage')).toBe(classCapOf('mage'));
  });

  test('мутация «предел класса = литерал вместо §6-таблицы» → guard и AC-2 падают', async () => {
    const { cap, capSource, cleanup } = await loadMutants([], [
      { from: '  return highestLevel(CLASS_LEVEL_TABLES[classId]);', to: '  return 4;' },
    ]);
    try {
      const violations = scanSource(capSource, capReportPath, gameValues());
      expect(violations.some((v) => v.value === 4), 'литерал 4 пойман guard-ом').toBe(true);
      // Здесь мутант расходится и поведением: класс на уровне 4 считается прокачанным
      // до предела → ложное «улучшать нечего, осталось только лечение» (E21).
      const state = withLevels(maxAllScales(knightMageRun()), [4, 4]);
      expect(cap.classLevelCap('knight')).toBe(4);
      expect(cap.restOnlyHealing(state)).toBe(true);
      expect(() => expect(cap.restOnlyHealing(state)).toBe(false)).toThrow();
      expect(restOnlyHealing(state)).toBe(false);
    } finally {
      cleanup();
    }
    expect(classLevelCap('knight')).toBe(classCapOf('knight'));
    expect(scanSource(readFileSync(capPath, 'utf8'), capReportPath, gameValues())).toEqual([]);
  });

  test('мутация «restOnly без классов-капа» → AC-2 падает: ложное «только лечение»', async () => {
    const { cap, cleanup } = await loadMutants([], [
      { from: '  if (!partyClassesMaxed(state)) return false;\n', to: '' },
    ]);
    try {
      const capKnight = classCapOf('knight');
      const state = withLevels(maxAllScales(knightMageRun()), [capKnight, capKnight - 1]);
      expect(cap.partyClassesMaxed(state)).toBe(false);
      expect(cap.restOnlyHealing(state)).toBe(true);
      // Эталонная проверка AC-2 на мутанте падает.
      expect(() => expect(cap.restOnlyHealing(state)).toBe(false)).toThrow();
      expect(restOnlyHealing(state)).toBe(false);
    } finally {
      cleanup();
    }
    expect(restOnlyHealing(withClassesAtCap(maxAllScales(knightMageRun())))).toBe(true);
  });

  test('мутация «isClassMaxed через > вместо ≥» → предельный класс считается прокачиваемым', async () => {
    const { cap, cleanup } = await loadMutants([], [
      { from: 'return character.level >= classLevelCap(character.class);', to: 'return character.level > classLevelCap(character.class);' },
    ]);
    try {
      const atCap = characterAtCap(repeatedClassesRun().party[0]);
      expect(isClassMaxed(atCap)).toBe(true);
      expect(cap.isClassMaxed(atCap)).toBe(false);
      expect(() => expect(cap.isClassMaxed(atCap)).toBe(true)).toThrow();
      expect(cap.restOnlyHealing(withClassesAtCap(maxAllScales(knightMageRun())))).toBe(false);
    } finally {
      cleanup();
    }
    expect(isClassMaxed(characterAtCap(knightMageRun().party[0]))).toBe(true);
  });

  test('мутация «неизвестная шкала — легальная цель» → AC-1/AC-3 падают', async () => {
    const { cap, cleanup } = await loadMutants([], [
      { from: '  if (!isUpgradeScale(combo)) return false;\n', to: '  if (!isUpgradeScale(combo)) return true;\n' },
    ]);
    try {
      const state = knightMageRun();
      // Мутант объявляет payload вне перечня §7 кликабельным и теряет причину отказа,
      // тогда как движок (applyUpgrade) её даёт → расхождение предикат ↔ reject.
      expect(cap.canUpgrade(state, BOGUS_SCALE)).toBe(true);
      expect(() => expect(cap.canUpgrade(state, BOGUS_SCALE)).toBe(false)).toThrow();
      expect(cap.upgradeRejection(state, BOGUS_SCALE)).toBeNull();
      expect(() => expect(cap.upgradeRejection(state, BOGUS_SCALE)).not.toBeNull()).toThrow();
      expect(() =>
        expect(cap.canUpgrade(state, BOGUS_SCALE)).toBe(applyUpgrade(state, BOGUS_SCALE).rejected === null),
      ).toThrow();
      expect(canUpgrade(state, BOGUS_SCALE)).toBe(false);
      expect(upgradeRejection(state, BOGUS_SCALE)).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test('мутация «фильтр целей не работает» → AC-1 падает: максимизированная ветка в целях', async () => {
    const { cap, cleanup } = await loadMutants([], [
      { from: '    if (canUpgrade(state, combo)) targets.push(combo);', to: '    targets.push(combo);' },
    ]);
    try {
      const state = raiseToCap(knightMageRun(), 'fives');
      expect(cap.upgradeTargets(state)).toContain('fives');
      expect(() => expect(cap.upgradeTargets(state)).not.toContain('fives')).toThrow();
      const allMaxed = maxAllScales(knightMageRun());
      expect(cap.upgradeTargets(allMaxed).length).toBe(UPGRADE_SCALES.length);
      expect(() => expect(cap.upgradeTargets(allMaxed)).toEqual([])).toThrow();
      expect(upgradeTargets(state)).not.toContain('fives');
      expect(upgradeTargets(allMaxed)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test('после мутационных проверок исходники и временные каталоги не тронуты', () => {
    const probe = mkdtempSync(join(tmpdir(), 'gm-upgrade-cap-probe-'));
    rmSync(probe, { recursive: true, force: true });
    expect(existsSync(probe)).toBe(false);
    const source = readFileSync(capPath, 'utf8');
    expect(scanSource(source, capReportPath, gameValues())).toEqual([]);
    expect(scanIsolation(source, capReportPath)).toEqual([]);
    expect(MAX_UPGRADE_LEVEL).toBe(SCALE_CAP);
    expect(UPGRADE_SCALES.length).toBe(7);
    expect(restOnlyHealing(withClassesAtCap(maxAllScales(knightMageRun())))).toBe(true);
    expect(restOnlyHealing(knightMageRun())).toBe(false);
    expect(scaleCap('fives')).toBe(SCALE_CAP);
    for (const classId of ALL_CLASSES) {
      expect(classLevelCap(classId)).toBe(classCapOf(classId));
    }
  });
});
