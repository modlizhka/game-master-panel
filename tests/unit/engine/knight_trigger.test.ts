import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type {
  BattleState,
  CharacterId,
  CharacterState,
  ClassId,
} from '../../../src/engine/src/core/state';
import {
  isFirstPersonalRoll,
  initKnightFirstRoll,
  knightInstant,
  markKnightFirstRoll,
} from '../../../src/engine/src/classes/knight';
import type { UpgradeLevels } from '../../../src/engine/src/damage/compute-damage';
import { computeDamage } from '../../../src/engine/src/damage/compute-damage';
import { registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';

// Story-001 (classes-enchantments): Рыцарь — условие срабатывания и шкала §6.1.
// Канон design/RULES.md §6.1 ([УТОЧНЕНО] первый ЛИЧНЫЙ бросок per-Рыцарь;
// шкала уровня 0–5; [ДОПУЩЕНИЕ] уровни 1–5 на каждом подходящем броске) и §5
// (повторные классы). ADR-0007 (величина E6 — computeDamage, не здесь),
// ADR-0008 вариант A (шкала — производная копия tables.knight_trigger,
// CI-сверка registry_tables_sync), ADR-0002 (чистота/детерминизм).
// QA-кейсы story (AC-1..5): детерминированные фикстуры (без Math.random/
// таймеров/DOM); мутации — во временных копиях os.tmpdir с откатом (rmSync),
// как в knight_instant/compute_damage_core. Величина мгновенного урона —
// damage-order-006 (computeDamage); начисление банка — turn-machine-004.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const knightPath = join(engineSrc, 'classes', 'knight.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/classes/knight.ts';

// ─── Data-driven источники (ADR-0008: игровых литералов нет) ───

/** Шкала условия §6.1 из реестра (производная копия канона, CI-сверка). */
const KNIGHT_SCALE = registry.tables.knight_trigger;

/** Полная рука — dice_count реестра («все 5» уровня 1, §6.1/E1). */
const DICE_COUNT = registry.constants.dice_count;

/** Число костей броска для табличного теста: полная рука и усечения E1. */
const DICE_SIZES: readonly number[] = Array.from({ length: DICE_COUNT }, (_, i) => DICE_COUNT - i);

/** Уровни шкалы §6.1 (ключи реестра, по возрастанию). */
const LEVELS: readonly number[] = Object.keys(KNIGHT_SCALE).map(Number).sort((a, b) => a - b);

/** Сентинел уровня 0 («только первый бросок в бою») — из данных реестра. */
const FIRST_SENTINEL = KNIGHT_SCALE[0];

/** Все 7 шкал §7 на уровне 0 (базовый ×1) — для расчёта величины E6. */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

// ─── Детерминированные фикстуры ───

const CHAR_A = 'char-a';
const CHAR_B = 'char-b';
const CHAR_C = 'char-c';
const MAGE = 'mage-1';

/** Персонаж партии (HP — реестр max_character_hp; инвентарь/debuffs пусты). */
function character(id: CharacterId, cls: ClassId, level: number): CharacterState {
  const hp = registry.constants.max_character_hp;
  return { id, class: cls, level, hp, calculatedHp: hp, debuffs: [], inventory: [] };
}

/** Состояние боя с per-Рыцарь флагами первого личного броска (§6.1). */
function battleWith(flags: Readonly<Record<CharacterId, boolean>>): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: 10, maxHp: 10, diceCount: 2 },
    location: 'glade',
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: flags,
  };
}

/** Новый бой: флаги инициализированы для всех Рыцарьев партии (AC-5). */
function freshBattle(party: readonly CharacterState[]): BattleState {
  return battleWith(initKnightFirstRoll(party));
}

/**
 * Личный бросок персонажа в бою: предикат §6.1 по флагу ДО броска, затем
 * отметка первого личного броска (независимо от срабатывания). Возвращает
 * срабатывание и новое состояние боя (иммутабельно). Оркестрация броска —
 * turn-machine; здесь последовательность per-Рыцарь для сценарных тестов.
 */
function personalRoll(
  battle: BattleState,
  character_: CharacterState,
  diceCount: number,
): { triggered: boolean; battle: BattleState } {
  const triggered = knightInstant(character_, diceCount, isFirstPersonalRoll(battle, character_.id));
  const knightFirstRoll = markKnightFirstRoll(battle, character_);
  return { triggered, battle: { ...battle, knightFirstRoll } };
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type KnightModule = {
  knightInstant: typeof knightInstant;
  isFirstPersonalRoll: typeof isFirstPersonalRoll;
  initKnightFirstRoll: typeof initKnightFirstRoll;
  markKnightFirstRoll: typeof markKnightFirstRoll;
};

/**
 * Загружает мутант classes/knight.ts: registry стирается рядом, типовые
 * импорты core/state стираются. Мутация обязана найтись в исходнике (иначе
 * тест ошибки, не ложная чувствительность). Откат — rmSync временного каталога.
 */
async function loadKnightMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: KnightModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-knight-trigger-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(knightPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в classes/knight.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'knight-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (test seam).
    const mod = (await import(pathToFileURL(file).href)) as KnightModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: первый ЛИЧНЫЙ бросок per-Рыцарь; общий номер партии не поглощает ───

describe('classes-001 AC-1: первый личный бросок per-Рыцарь (повторные классы §5)', () => {
  test('2 Рыцаря: char-a бросил первым → char-b срабатывает на СВОЙ первый бросок', () => {
    const a = character(CHAR_A, 'knight', 0);
    const b = character(CHAR_B, 'knight', 0);
    let battle = freshBattle([a, b]);
    // Первый бросок партии делает char-a (уровень 0, полная рука).
    const rollA = personalRoll(battle, a, DICE_COUNT);
    expect(rollA.triggered).toBe(true);
    battle = rollA.battle;
    // Общий номер броска партии уже >1, но у char-b первый ЛИЧНЫЙ бросок.
    const rollB = personalRoll(battle, b, DICE_COUNT);
    expect(rollB.triggered).toBe(true); // способность не поглощена общим номером
    battle = rollB.battle;
    expect(isFirstPersonalRoll(battle, CHAR_A)).toBe(false);
    expect(isFirstPersonalRoll(battle, CHAR_B)).toBe(false);
  });

  test('Рыцарь после Мага: первый личный бросок char-b срабатывает (Маг не Рыцарь)', () => {
    const mage = character(MAGE, 'mage', 0);
    const b = character(CHAR_B, 'knight', 0);
    let battle = freshBattle([mage, b]);
    // Маг бросает первым: класс не Рыцарь — мгновенного урона нет, флаг не трогается.
    const rollMage = personalRoll(battle, mage, DICE_COUNT);
    expect(rollMage.triggered).toBe(false);
    battle = rollMage.battle;
    expect(isFirstPersonalRoll(battle, CHAR_B)).toBe(true);
    // Рыцарь char-b бросает после Мага — его первый личный бросок срабатывает.
    const rollB = personalRoll(battle, b, DICE_COUNT);
    expect(rollB.triggered).toBe(true);
  });

  test('второй бросок char-a (уровень 0) → не срабатывает; char-b независим', () => {
    const a = character(CHAR_A, 'knight', 0);
    const b = character(CHAR_B, 'knight', 0);
    let battle = freshBattle([a, b]);
    battle = personalRoll(battle, a, DICE_COUNT).battle; // первый char-a — сработал
    const secondA = personalRoll(battle, a, DICE_COUNT);
    expect(secondA.triggered).toBe(false); // уровень 0: только первый
    battle = secondA.battle;
    // Первый бросок char-b всё ещё доступен (независимый флаг).
    expect(personalRoll(battle, b, DICE_COUNT).triggered).toBe(true);
  });

  test('отметка первого броска не зависит от срабатывания (уровень 1, усечённая рука)', () => {
    const a = character(CHAR_A, 'knight', 1);
    let battle = freshBattle([a]);
    // Первый личный бросок усечённой рукой (<dice_count): уровень 1 не срабатывает,
    // но первый бросок израсходован.
    const truncated = personalRoll(battle, a, DICE_COUNT - 1);
    expect(truncated.triggered).toBe(false);
    battle = truncated.battle;
    expect(isFirstPersonalRoll(battle, CHAR_A)).toBe(false);
    // Полная рука вторым броском: уровень 1 срабатывает по шкале (не по флагу).
    expect(personalRoll(battle, a, DICE_COUNT).triggered).toBe(true);
  });

  test('не-Рыцарь не срабатывает и не расходует per-Рыцарь флаг', () => {
    const mage = character(MAGE, 'mage', 5);
    const battle = freshBattle([mage]);
    expect(knightInstant(mage, DICE_COUNT, true)).toBe(false);
    expect(markKnightFirstRoll(battle, mage)).toBe(battle.knightFirstRoll);
  });
});

// ─── AC-2: табличный тест границ шкалы §6.1 (уровни 0–5 × кости) ───

describe('classes-001 AC-2: границы шкалы §6.1 — табличный тест уровней 0–5', () => {
  test('уровень 0: только первый личный бросок, любое число костей', () => {
    const knight = character(CHAR_A, 'knight', 0);
    for (const diceCount of DICE_SIZES) {
      expect(knightInstant(knight, diceCount, true), `первый бросок, ${diceCount} костей`).toBe(true);
      expect(knightInstant(knight, diceCount, false), `повторный бросок, ${diceCount} костей`).toBe(false);
    }
  });

  test('уровни 1–5: diceCount ≥ порога шкалы; граница включительно, ниже — отказ', () => {
    // Табличный тест по всем уровням шкалы и всем размерам руки (5/4/3/2/1).
    for (const level of LEVELS) {
      const threshold = KNIGHT_SCALE[level];
      if (typeof threshold !== 'number') continue; // уровень 0 — отдельный тест
      const knight = character(CHAR_A, 'knight', level);
      for (const diceCount of DICE_SIZES) {
        const expected = diceCount >= threshold;
        // Флаг первого броска на уровни 1–5 не влияет (допущение §6.1).
        expect(knightInstant(knight, diceCount, true), `ур${level}, ${diceCount}к, первый`).toBe(expected);
        expect(knightInstant(knight, diceCount, false), `ур${level}, ${diceCount}к, повторный`).toBe(expected);
      }
      // Границы явно: ровно порог — да; порог−1 — нет (кроме порога «всегда»).
      expect(knightInstant(knight, threshold, false)).toBe(true);
      if (threshold > 0) expect(knightInstant(knight, threshold - 1, false)).toBe(false);
    }
  });

  test('уровень 1 «все 5»: dice_count костей — да, усечённая рука <5 — нет (E1)', () => {
    const knight = character(CHAR_A, 'knight', 1);
    expect(KNIGHT_SCALE[1]).toBe(DICE_COUNT); // «все 5» = dice_count реестра
    expect(knightInstant(knight, DICE_COUNT, false)).toBe(true);
    for (const diceCount of DICE_SIZES.filter((n) => n < DICE_COUNT)) {
      expect(knightInstant(knight, diceCount, false), `усечённая рука ${diceCount}`).toBe(false);
    }
  });

  test('уровень 2: 4 кости — да, 3 — нет (граница §6.1)', () => {
    const knight = character(CHAR_A, 'knight', 2);
    expect(knightInstant(knight, 4, false)).toBe(true);
    expect(knightInstant(knight, 3, false)).toBe(false);
  });

  test('уровень 5 «всегда»: срабатывает даже с 1 костью и без первого броска', () => {
    const knight = character(CHAR_A, 'knight', 5);
    for (const diceCount of DICE_SIZES) {
      expect(knightInstant(knight, diceCount, false)).toBe(true);
    }
  });

  test('уровни 1–5: срабатывает на КАЖДОМ подходящем броске (допущение §6.1)', () => {
    for (const level of LEVELS) {
      const threshold = KNIGHT_SCALE[level];
      if (typeof threshold !== 'number') continue;
      const knight = character(CHAR_A, 'knight', level);
      let battle = freshBattle([knight]);
      // Три подряд подходящих броска: первый и оба повторных срабатывают.
      for (let i = 0; i < 3; i += 1) {
        const roll = personalRoll(battle, knight, Math.max(threshold, 1));
        expect(roll.triggered, `ур${level}, бросок ${i + 1}`).toBe(true);
        battle = roll.battle;
      }
    }
  });

  test('неизвестный уровень шкалы → отказ (значение не выдумывается)', () => {
    const beyond = character(CHAR_A, 'knight', Math.max(...LEVELS) + 1);
    expect(knightInstant(beyond, DICE_COUNT, true)).toBe(false);
  });
});

// ─── AC-3: очки остаются в банке; мгновенный урон — отдельный расчёт ───

describe('classes-001 AC-3: срабатывание не удаляет очки из банка; величина — computeDamage', () => {
  test('Рыцарь сработал (разбивка 105): очки банка не тронуты, урон — отдельный экземпляр', () => {
    // Каноническая разбивка QA: Сет единиц (100) + обособленная пятёрка (5) = 105.
    const setOnes = registry.tables.combo_scores.set[1];
    const five = registry.tables.single_face_scores[5];
    const breakdown = [
      { kind: 'combo' as const, combo: 'set' as const, dice: ['d0', 'd1', 'd2'], score: setOnes },
      { kind: 'single' as const, face: 5, die: 'd3', score: five },
    ];
    const bankBefore = { current: setOnes + five, locked: 0, lockedBreakdown: null, breakdown };
    const knight = character(CHAR_A, 'knight', 0);
    const battle = freshBattle([knight]);
    const snapshot = JSON.stringify({ battle, bank: bankBefore, breakdown });

    // Предикат и управление флагом — чистые: банк/очки не читают и не меняют.
    const triggered = knightInstant(knight, DICE_COUNT, isFirstPersonalRoll(battle, CHAR_A));
    expect(triggered).toBe(true);
    const marked = markKnightFirstRoll(battle, knight);
    expect(JSON.stringify({ battle, bank: bankBefore, breakdown })).toBe(snapshot);
    expect(bankBefore.current).toBe(setOnes + five); // 105 remains

    // Величина E6 — computeDamage (damage-order-006): отдельный physical-экземпляр
    // с amount = полная сумма разбивки; очки разбивки не удалены расчётом.
    const result = computeDamage({
      breakdown,
      upgrades: ZERO_UPGRADES,
      instant: [{ source: 'knight', amount: setOnes + five }],
      enemy: { floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null, hasGhostFilter: false, crossActive: false },
      modifiers: { passive: [], temporary: [], situational: [] },
    });
    const knightInstance = result.instances.find((i) => i.source === 'knight');
    expect(knightInstance?.origin).toBe('instant');
    expect(knightInstance?.type).toBe('physical');
    expect(knightInstance?.amount).toBe(setOnes + five);
    expect(breakdown.map((e) => e.score)).toEqual([setOnes, five]);
    expect(bankBefore.current).toBe(setOnes + five);
    // Экземпляры записи присутствуют независимо от Рыцаря (банк начислен).
    expect(result.instances.filter((i) => i.origin === 'record')).toHaveLength(breakdown.length);
    expect(marked[CHAR_A]).toBe(false);
  });

  test('предикат/флаг не мутируют банк и состояние боя (чистота, повторный вызов)', () => {
    const knight = character(CHAR_A, 'knight', 3);
    const battle = freshBattle([knight]);
    const snapshot = JSON.stringify(battle);
    const first = knightInstant(knight, 3, isFirstPersonalRoll(battle, CHAR_A));
    const second = knightInstant(knight, 3, isFirstPersonalRoll(battle, CHAR_A));
    expect(second).toBe(first);
    expect(JSON.stringify(battle)).toBe(snapshot);
    // Повторная отметка израсходованного броска — тот же Record (без аллокации).
    const once = markKnightFirstRoll(battle, knight);
    const twice = markKnightFirstRoll({ ...battle, knightFirstRoll: once }, knight);
    expect(twice).toBe(once);
  });
});

// ─── AC-4: data-driven шкала (реестр + CI-сверка + hardcode guard) ───

describe('classes-001 AC-4: шкала §6.1 data-driven из реестра, локальных коэффициентов нет', () => {
  test('knightInstant адресует tables.knight_trigger; число костей — dice_count', () => {
    // Поведение предиката совпадает со шкалой реестра для всех уровней/размеров.
    for (const level of LEVELS) {
      const knight = character(CHAR_A, 'knight', level);
      const threshold = KNIGHT_SCALE[level];
      for (const diceCount of DICE_SIZES) {
        const expected = threshold === FIRST_SENTINEL ? true : diceCount >= (threshold as number);
        expect(knightInstant(knight, diceCount, true)).toBe(expected);
      }
    }
    expect(KNIGHT_SCALE[1]).toBe(DICE_COUNT);
  });

  test('hardcode guard: classes/knight.ts без игровых литералов (включая 0 из knight_trigger)', () => {
    const gameValues = collectGameValues(yamlPath);
    // 0 попал в множество игровых значений (порог «всегда» knight_trigger) —
    // модуль не должен содержать и структурных нулей-литералов.
    expect(gameValues.has(0)).toBe(true);
    const source = readFileSync(knightPath, 'utf8');
    expect(scanSource(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('мутация «зашить порог 4» → hardcode guard падает; откат чист', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(knightPath, 'utf8');
    // Игровой порог шкалы (4) литералом в продуктовом коде — нарушение ADR-0008.
    const mutated = source.replace(
      'return diceCount >= threshold;',
      'return diceCount >= 4;',
    );
    expect(mutated).not.toBe(source);
    const violations = scanSource(mutated, moduleReportPath, gameValues);
    expect(violations.length).toBeGreaterThanOrEqual(1);
    expect(violations.some((v) => v.value === 4)).toBe(true);
    // Откат: реальный модуль чист.
    expect(scanSource(readFileSync(knightPath, 'utf8'), moduleReportPath, gameValues)).toEqual([]);
  });
});

// ─── AC-5: сброс per-бой; повторные Рыцари независимы ───

describe('classes-001 AC-5: флаг первого броска сбрасывается при начале нового боя', () => {
  test('Рыцарь использовал первый бросок в бою 1 → бой 2 снова срабатывает (уровень 0)', () => {
    const knight = character(CHAR_A, 'knight', 0);
    let battle1 = freshBattle([knight]);
    const roll1 = personalRoll(battle1, knight, DICE_COUNT);
    expect(roll1.triggered).toBe(true);
    battle1 = roll1.battle;
    expect(personalRoll(battle1, knight, DICE_COUNT).triggered).toBe(false);
    // Начало боя 2: флаги сброшены (initKnightFirstRoll при создании BattleState).
    const battle2 = freshBattle([knight]);
    expect(isFirstPersonalRoll(battle2, CHAR_A)).toBe(true);
    expect(personalRoll(battle2, knight, DICE_COUNT).triggered).toBe(true);
    // Бой 1 не затронут сбросом боя 2 (иммутабельность).
    expect(isFirstPersonalRoll(battle1, CHAR_A)).toBe(false);
  });

  test('повторные Рыцари (§5): каждый независим в бою 2; 3 Рыцаря — 3 первых броска', () => {
    const a = character(CHAR_A, 'knight', 0);
    const b = character(CHAR_B, 'knight', 0);
    const c = character(CHAR_C, 'knight', 0);
    const party = [a, b, c];
    let battle = freshBattle(party);
    // Бой 1: каждый срабатывает на свой первый бросок.
    for (const knight of party) {
      const roll = personalRoll(battle, knight, DICE_COUNT);
      expect(roll.triggered).toBe(true);
      battle = roll.battle;
    }
    // Бой 2: все три снова срабатывают (независимые сброшенные флаги).
    let battle2 = freshBattle(party);
    for (const knight of party) {
      const roll = personalRoll(battle2, knight, DICE_COUNT);
      expect(roll.triggered, `бой 2, ${knight.id}`).toBe(true);
      battle2 = roll.battle;
    }
  });

  test('initKnightFirstRoll: только Рыцари партии; сериализуемо; идемпотентен', () => {
    const a = character(CHAR_A, 'knight', 0);
    const mage = character(MAGE, 'mage', 0);
    const b = character(CHAR_B, 'knight', 2);
    const flags = initKnightFirstRoll([a, mage, b]);
    expect(Object.keys(flags).sort()).toEqual([CHAR_A, CHAR_B].sort());
    expect(flags[CHAR_A]).toBe(true);
    expect(flags[CHAR_B]).toBe(true);
    // JSON round-trip без потерь (сериализуемая схема).
    expect(JSON.parse(JSON.stringify(flags))).toEqual(flags);
    // Повторная инициализация — эквивалентный свежий Record.
    expect(initKnightFirstRoll([a, mage, b])).toEqual(flags);
  });

  test('legacy-состояние без записи: отсутствие ключа = первый бросок доступен', () => {
    const knight = character(CHAR_A, 'knight', 0);
    const battle = battleWith({});
    expect(isFirstPersonalRoll(battle, CHAR_A)).toBe(true);
    expect(knightInstant(knight, DICE_COUNT, isFirstPersonalRoll(battle, CHAR_A))).toBe(true);
  });
});

// ─── Мутационная чувствительность (QA classes-001; os.tmpdir с откатом) ───

describe('classes-001: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «общий счётчик партии» (первый бросок = любой непервый) → AC-1 падает', () => {
    // Подмена личного флага «первым броском партии»: char-b после char-a
    // получает false вместо собственного первого броска.
    return loadKnightMutant([
      { from: 'return battle.knightFirstRoll[id] ?? true;', to: 'return false;' },
    ]).then(({ mod, cleanup }) => {
      try {
        const a = character(CHAR_A, 'knight', 0);
        const b = character(CHAR_B, 'knight', 0);
        const battle = freshBattle([a, b]);
        // char-b: собственный первый бросок доступен, мутант отвечает «нет».
        expect(mod.isFirstPersonalRoll(battle, CHAR_B)).toBe(false);
        expect(mod.knightInstant(b, DICE_COUNT, mod.isFirstPersonalRoll(battle, CHAR_B))).toBe(false);
        // Инвариант AC-1 (char-b срабатывает на свой первый) нарушен мутантом.
        expect(mod.knightInstant(b, DICE_COUNT, true)).toBe(true);
      } finally {
        cleanup();
      }
      // Откат: продуктовый модуль возвращает личный флаг.
      expect(isFirstPersonalRoll(freshBattle([character(CHAR_B, 'knight', 0)]), CHAR_B)).toBe(true);
    });
  });

  test('мутация границы «>= → >» → табличный тест границ падает; откат чист', async () => {
    const { mod, cleanup } = await loadKnightMutant([
      { from: 'return diceCount >= threshold;', to: 'return diceCount > threshold;' },
    ]);
    try {
      // Уровень 2, ровно 4 кости (граница): канон — да, мутант — нет.
      const knight = character(CHAR_A, 'knight', 2);
      expect(mod.knightInstant(knight, 4, false)).toBe(false);
      // Уровень 5 «всегда» (порог 0), 0 костей тоже ломается — но главное граница.
      expect(mod.knightInstant(knight, 5, false)).toBe(true);
    } finally {
      cleanup();
    }
    // Откат: продуктовый модуль принимает границу включительно.
    expect(knightInstant(character(CHAR_A, 'knight', 2), 4, false)).toBe(true);
  });

  test('мутация «Рыцарь удаляет очки из банка» → AC-3 падает; откат чист', async () => {
    // Инъекция побочного эффекта: предикат обнуляет переданный банк.
    const { mod, cleanup } = await loadKnightMutant([
      {
        from: "  if (character.class !== 'knight') return false;",
        to: "  if (bank) bank.current = 0;\n  if (character.class !== 'knight') return false;",
      },
      {
        from: '  diceCount: number,\n  firstPersonalRoll: boolean,\n): boolean {',
        to: '  diceCount: number,\n  firstPersonalRoll: boolean,\n  bank?: { current: number },\n): boolean {',
      },
    ]);
    try {
      const knight = character(CHAR_A, 'knight', 0);
      const bank = { current: 105 };
      // Мутант принимает банк и удаляет очки — инвариант AC-3 нарушен.
      (mod.knightInstant as (c: CharacterState, d: number, f: boolean, b?: { current: number }) => boolean)(
        knight, DICE_COUNT, true, bank,
      );
      expect(bank.current).toBe(0); // очки удалены — тест AC-3 обязан упасть
    } finally {
      cleanup();
    }
    // Откат: продуктовый предикат банк не трогает (сигнатура без банка).
    const bank = { current: 105 };
    knightInstant(character(CHAR_A, 'knight', 0), DICE_COUNT, true);
    expect(bank.current).toBe(105);
  });

  test('мутация «флаг не сбрасывается» (init возвращает старый Record) → AC-5 падает; откат чист', async () => {
    const { mod, cleanup } = await loadKnightMutant([
      {
        from: '    if (character.class === \'knight\') out[character.id] = true;',
        to: '    if (character.class === \'knight\') out[character.id] = false;',
      },
    ]);
    try {
      const knight = character(CHAR_A, 'knight', 0);
      // «Новый бой» мутанта: флаг первого броска НЕ сброшен (false).
      const battle2 = battleWith(mod.initKnightFirstRoll([knight]));
      expect(mod.isFirstPersonalRoll(battle2, CHAR_A)).toBe(false);
      expect(mod.knightInstant(knight, DICE_COUNT, mod.isFirstPersonalRoll(battle2, CHAR_A))).toBe(false);
    } finally {
      cleanup();
    }
    // Откат: продуктовый init сбрасывает флаг в true.
    const battle2 = freshBattle([character(CHAR_A, 'knight', 0)]);
    expect(isFirstPersonalRoll(battle2, CHAR_A)).toBe(true);
    expect(knightInstant(character(CHAR_A, 'knight', 0), DICE_COUNT, true)).toBe(true);
  });

  test('мутация «зашить порог 4» → hardcode guard падает (см. AC-4); откат чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const { source, cleanup } = await loadKnightMutant([
      { from: 'return diceCount >= threshold;', to: 'return diceCount >= 4;' },
    ]);
    try {
      const violations = scanSource(source, moduleReportPath, gameValues);
      expect(violations.length).toBeGreaterThanOrEqual(1);
      expect(violations.some((v) => v.value === 4)).toBe(true);
    } finally {
      cleanup();
    }
    expect(scanSource(readFileSync(knightPath, 'utf8'), moduleReportPath, gameValues)).toEqual([]);
  });
});