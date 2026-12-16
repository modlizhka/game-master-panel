import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { CharacterState } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import {
  calculatedHpFor,
  healHp,
  recalcPlates,
  removePlates,
  restoreHpAfterBoss,
} from '../../../src/engine/src/turn/hp';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-012 (turn-machine): расчётное здоровье Q12/R9 — босс, Пончик, Латы на
// разницу. Канон design/RULES.md §5 (расчётное здоровье = 100 + бонусы, не
// потолок; после босса hp доводится до расчётного, более высокое не уменьшается;
// пример канона 100→120→90→120→140→150→220), §10 [УТОЧНЕНО] Латы (E16: пересчёт
// при смене этажа на РАЗНИЦУ бонусов — идемпотентен; утрата вычитает только
// бонус, 5/120 → 5/100, смерть не наступает), §11 [УТОЧНЕНО] Пончик (+10 без
// ограничения). ADR-0002 (чистый переход), ADR-0008 (числа из реестра:
// calculated_character_hp; устаревшая запись character_max_hp не читается; поля
// максимума у персонажей нет). Входящий урон цепочки — канал story-007
// (applyIncomingDamage без клампинга), здесь зафиксирован арифметикой фикстуры.
// Тест-кейсы — QA story-012 (AC-1..5). Всё детерминировано (фикстуры, без
// Math.random/таймеров/DOM); мутации — во временных копиях в os.tmpdir с откатом
// (rmSync), как в incoming_damage/compute_damage_core. hp.ts — internal: из
// публичного index пакета не реэкспортируется.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const modulePath = join(engineSrc, 'turn', 'hp.ts');
const statePath = join(engineSrc, 'core', 'state.ts');
const indexPath = join(engineSrc, 'index.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/turn/hp.ts';

// ─── Реестровые якоря (ADR-0008: числа не зашиваются) ───

/** База расчётного здоровья: constants.max_character_hp = 100 (RULES §5). */
const BASE = registry.constants.max_character_hp;

/** Формула calculated_character_hp: «100 + armor_bonus», output_range [100, 200]. */
const CALC_FORMULA = registry.formulas.calculated_character_hp;

/** Домен этажей забега (§8.2, этаж 1..5) — ключи таблицы enemy_slots. */
const FLOOR_COUNT = Object.keys(registry.tables.enemy_slots).length;

/** Бонус Лат на этаж (§10: 20×этаж) — выведен из диапазона формулы и домена этажей. */
const ARMOR_PER_FLOOR = ((CALC_FORMULA.output_range[1] as number)
  - (CALC_FORMULA.output_range[0] as number)) / FLOOR_COUNT;

/** Действующий бонус Лат на этаже (0 — без Лат). */
function platesAt(floor: number): number {
  return ARMOR_PER_FLOOR * floor;
}

/** Пончик (§11): +10 к текущему HP — величина Feature consumables, здесь фикстура. */
const DONUT_HEAL = 10;

const NO_PLATES = 0;

// ─── Фикстуры ───

/** Персонаж: hp отдельно, calculatedHp = база + действующий бонус Лат. */
function makeCharacter(
  hp: number,
  armorBonus: number = NO_PLATES,
  id = 'char-a',
): CharacterState {
  return {
    id,
    class: 'knight',
    level: 0,
    hp,
    calculatedHp: calculatedHpFor(armorBonus),
    debuffs: [],
    inventory: armorBonus === NO_PLATES ? [] : ['armor'],
  };
}

/** Глубокая заморозка входа для проверки отсутствия мутации. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Игровые значения реестра (для hardcode-скана модуля). */
function gameValues(): Map<number, string[]> {
  return collectGameValues(yamlPath);
}

/** Выделенный блок интерфейса из state.ts (по открытию/закрытию `{` на том же уровне). */
function interfaceBlock(source: string, name: string): string {
  const start = source.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`Интерфейс ${name} не найден в state.ts`);
  const end = source.indexOf('\n}', start);
  if (end < 0) throw new Error(`Блок интерфейса ${name} не закрыт в state.ts`);
  return source.slice(start, end);
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type HpModule = {
  calculatedHpFor: typeof calculatedHpFor;
  healHp: typeof healHp;
  recalcPlates: typeof recalcPlates;
  removePlates: typeof removePlates;
  restoreHpAfterBoss: typeof restoreHpAfterBoss;
};

/**
 * Загружает мутант hp.ts во временном каталоге. Runtime-зависимость одна —
 * data/registry (core/state импортируется как type и стирается); спецификатор
 * переписывается на локальный .mjs. Мутация обязана найтись в исходнике (иначе
 * тест ошибки, а не ложная чувствительность). Откат — rmSync.
 */
async function loadHpMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: HpModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-calculated-hp-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(modulePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в hp.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated.replaceAll("from '../data/registry'", "from './registry.mjs'");
    const file = join(dir, 'hp-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as HpModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── Якоря реестра: база, диапазон, домен этажей ───

describe('story-012: реестровые якоря расчётного здоровья', () => {
  test('база формулы = constants.max_character_hp; переменная — armor_bonus', () => {
    expect(CALC_FORMULA.output_range[0]).toBe(BASE);
    expect(CALC_FORMULA.variables).toEqual(['armor_bonus']);
    expect(CALC_FORMULA.expression).toBe('100 + armor_bonus');
  });

  test('бонус Лат на этаж выведен из реестра: (200−100)/5 этажей = 20', () => {
    expect(FLOOR_COUNT).toBe(5);
    expect(ARMOR_PER_FLOOR).toBe(20);
    expect(platesAt(1)).toBe(20);
    expect(calculatedHpFor(platesAt(5))).toBe(CALC_FORMULA.output_range[1]);
  });

  test('устаревшая запись character_max_hp в реестре отсутствует (deprecated исключён генератором)', () => {
    expect(Object.keys(registry.formulas)).not.toContain('character_max_hp');
  });
});

// ─── AC-1: расчётное здоровье — база, не потолок ───

describe('story-012 AC-1: calculatedHp — база вычисления, не потолок; поля максимума нет', () => {
  test('calculatedHpFor(0) = база реестра; calculatedHpFor(бонус этаж 2) = 140', () => {
    expect(calculatedHpFor(NO_PLATES)).toBe(BASE);
    expect(calculatedHpFor(platesAt(2))).toBe(140);
  });

  test('hp 150 при calculatedHp 140 допустим и не изменяется лечением (выше расчётного)', () => {
    const character = makeCharacter(150, platesAt(2));
    expect(character.hp).toBeGreaterThan(character.calculatedHp);
    expect(healHp(character, DONUT_HEAL).hp).toBe(160);
  });

  test('отрицательный и дробный hp проходят без клампинга (Q12)', () => {
    expect(healHp(makeCharacter(-25.5), DONUT_HEAL).hp).toBe(-15.5);
    expect(recalcPlates(makeCharacter(-30, platesAt(1)), platesAt(1), platesAt(2)).hp).toBe(-10);
    expect(removePlates({ ...makeCharacter(-3, platesAt(3)), calculatedHp: 160 }, platesAt(3)).hp).toBe(-3);
  });

  test('у персонажей нет поля максимума; maxHp остаётся только у врагов (§5)', () => {
    const stateSrc = readFileSync(statePath, 'utf8');
    expect(Object.keys(makeCharacter(BASE))).toEqual([
      'id', 'class', 'level', 'hp', 'calculatedHp', 'debuffs', 'inventory',
    ]);
    expect(interfaceBlock(stateSrc, 'CharacterState')).not.toContain('maxHp');
    expect(interfaceBlock(stateSrc, 'EnemyState')).toContain('maxHp');
  });
});

// ─── AC-2: восстановление после босса (§5) ───

describe('story-012 AC-2: восстановление после босса доводит до расчётного, не уменьшая более высокое', () => {
  test('hp 90, calculatedHp 120 → hp 120 (доведено до расчётного)', () => {
    const restored = restoreHpAfterBoss(makeCharacter(90, platesAt(1)));
    expect(restored.hp).toBe(120);
    expect(restored.calculatedHp).toBe(120);
  });

  test('hp 150, calculatedHp 140 → hp 150 (более высокое не уменьшается)', () => {
    const restored = restoreHpAfterBoss(makeCharacter(150, platesAt(2)));
    expect(restored.hp).toBe(150);
    expect(restored.calculatedHp).toBe(140);
  });

  test('hp == calculatedHp → переход не меняет hp; повторный вызов идемпотентен', () => {
    const once = restoreHpAfterBoss(makeCharacter(120, platesAt(1)));
    const twice = restoreHpAfterBoss(once);
    expect(once.hp).toBe(120);
    expect(twice).toEqual(once);
  });

  test('пример канона §5: 100 → Латы этаж 1 120 → урон 30 = 90 → босс 120 → этаж 2 140 → Пончик 150 → Костёр +70 = 220', () => {
    let c = makeCharacter(BASE, NO_PLATES);
    expect(c.hp).toBe(100);
    c = recalcPlates(c, NO_PLATES, platesAt(1));
    expect([c.hp, c.calculatedHp]).toEqual([120, 120]);
    // Входящий урон 30 — канал applyIncomingDamage (story-007, без клампинга).
    c = { ...c, hp: c.hp - 30 };
    expect(c.hp).toBe(90);
    c = restoreHpAfterBoss(c);
    expect(c.hp).toBe(120);
    c = recalcPlates(c, platesAt(1), platesAt(2));
    expect([c.hp, c.calculatedHp]).toEqual([140, 140]);
    c = healHp(c, DONUT_HEAL);
    expect(c.hp).toBe(150);
    expect(c.hp).toBeGreaterThan(c.calculatedHp);
    // Костёр/Лагерь (§9.3): лечение 50% РАСЧЁТНОГО здоровья — 140/2 = 70.
    c = healHp(c, c.calculatedHp / 2);
    expect(c.hp).toBe(220);
  });

  test('партия после босса: каждый персонаж доводится до своего расчётного независимо', () => {
    const party = [makeCharacter(90, platesAt(1), 'char-a'), makeCharacter(150, platesAt(2), 'char-b')];
    const restored = party.map(restoreHpAfterBoss);
    expect(restored.map((c) => c.hp)).toEqual([120, 150]);
  });
});

// ─── AC-3: Пончик без потолка (§11) ───

describe('story-012 AC-3: Пончик +10 к текущему HP без ограничения расчётного', () => {
  test('hp 140 (calculatedHp 140) + Пончик → 150 выше расчётного', () => {
    const healed = healHp(makeCharacter(140, platesAt(2)), DONUT_HEAL);
    expect(healed.hp).toBe(150);
    expect(healed.calculatedHp).toBe(140);
  });

  test('второй Пончик снова поднимает hp выше расчётного (150 → 160)', () => {
    const once = healHp(makeCharacter(140, platesAt(2)), DONUT_HEAL);
    expect(healHp(once, DONUT_HEAL).hp).toBe(160);
  });

  test('дробный hp + Пончик остаётся дробным, без округления и потолка', () => {
    expect(healHp(makeCharacter(130.5, platesAt(2)), DONUT_HEAL).hp).toBe(140.5);
  });
});

// ─── AC-4: Латы на разницу, E16 (§10) ───

describe('story-012 AC-4: Латы — бонус прямо к HP, пересчёт на разницу, утрата без смерти', () => {
  test('находка Лат на этаже 1: hp 100 → 120, calculatedHp → 120', () => {
    const c = recalcPlates(makeCharacter(BASE, NO_PLATES), NO_PLATES, platesAt(1));
    expect([c.hp, c.calculatedHp]).toEqual([120, 120]);
  });

  test('этаж 1 → 2: hp растёт на РАЗНИЦУ бонусов (20), а не на полный бонус (40)', () => {
    const withPlates = recalcPlates(makeCharacter(BASE, NO_PLATES), NO_PLATES, platesAt(1));
    const floorTwo = recalcPlates(withPlates, platesAt(1), platesAt(2));
    expect([floorTwo.hp, floorTwo.calculatedHp]).toEqual([140, 140]);
  });

  test('идемпотентность: повторный пересчёт того же этажа не меняет hp и calculatedHp', () => {
    const floorTwo = recalcPlates(makeCharacter(BASE, NO_PLATES), NO_PLATES, platesAt(2));
    const again = recalcPlates(floorTwo, platesAt(2), platesAt(2));
    expect(again).toEqual(floorTwo);
    expect(again.hp).toBe(140);
  });

  test('пересчёт по урону: hp 60 с Латами этаж 3 → этаж 4 даёт 80/180', () => {
    const floorThree = recalcPlates(makeCharacter(60, platesAt(3)), platesAt(2), platesAt(3));
    expect([floorThree.hp, floorThree.calculatedHp]).toEqual([80, 160]);
    const floorFour = recalcPlates(floorThree, platesAt(3), platesAt(4));
    expect([floorFour.hp, floorFour.calculatedHp]).toEqual([100, 180]);
  });

  test('утрата Лат (пример автора): 5/120 → 5/100 — hp сохраняется, calculatedHp минус бонус', () => {
    const hurt: CharacterState = { ...makeCharacter(5, platesAt(1)), calculatedHp: 120 };
    const lost = removePlates(hurt, platesAt(1));
    expect([lost.hp, lost.calculatedHp]).toEqual([5, 100]);
    expect(lost.hp).toBeGreaterThan(0);
    expect(lost.inventory).toEqual(['armor']);
  });

  test('утрата Лат не убивает и не обнуляет hp при уроне больше бонуса (hp 1 → 1, не −19)', () => {
    const hurt = { ...makeCharacter(1, platesAt(1)), calculatedHp: 120 };
    const lost = removePlates(hurt, platesAt(1));
    expect(lost.hp).toBe(1);
    expect(lost.hp).not.toBe(-19);
    expect(lost.calculatedHp).toBe(100);
  });

  test('утрата Лат на этаже 5: 12/200 → 12/100; hp выше новой базы остаётся (Q12)', () => {
    const full = { ...makeCharacter(12, platesAt(5)), calculatedHp: 200 };
    const lost = removePlates(full, platesAt(5));
    expect([lost.hp, lost.calculatedHp]).toEqual([12, 100]);
  });

  test('hp выше расчётного после утраты Лат сохраняется (120/120 → 120/100, без клампинга)', () => {
    const lost = removePlates({ ...makeCharacter(120, platesAt(1)), calculatedHp: 120 }, platesAt(1));
    expect([lost.hp, lost.calculatedHp]).toEqual([120, 100]);
    expect(lost.hp).toBeGreaterThan(lost.calculatedHp);
  });

  test('утрата Лат → восстановление после босса доводит hp до новой базы 100', () => {
    const lost = removePlates({ ...makeCharacter(5, platesAt(1)), calculatedHp: 120 }, platesAt(1));
    expect(restoreHpAfterBoss(lost).hp).toBe(100);
  });
});

// ─── AC-5: сверка с реестром, а не с числовым потолком ───

describe('story-012 AC-5: значения из реестра; расчётное не является потолком', () => {
  test('цепочка с Латами даёт величины из реестра: база 100, шаг 20×этаж', () => {
    let c = makeCharacter(BASE, NO_PLATES);
    for (let floor = 1; floor <= FLOOR_COUNT; floor += 1) {
      const previous = c;
      c = recalcPlates(c, platesAt(floor - 1), platesAt(floor));
      expect(c.calculatedHp).toBe(BASE + ARMOR_PER_FLOOR * floor);
      expect(c.hp - previous.hp).toBe(ARMOR_PER_FLOOR);
    }
    expect(c.calculatedHp).toBe(CALC_FORMULA.output_range[1]);
  });

  test('сценарий без Лат: calculatedHp остаётся базой 100 на любом этаже', () => {
    const c = recalcPlates(makeCharacter(70, NO_PLATES), NO_PLATES, NO_PLATES);
    expect(c.calculatedHp).toBe(BASE);
    expect(c.hp).toBe(70);
  });

  test('hp после Костра (220) превышает верхнюю границу диапазона формулы (200) — реестр не потолок', () => {
    const healed = healHp(makeCharacter(140, platesAt(2)), DONUT_HEAL);
    const campfire = healHp(healed, healed.calculatedHp / 2);
    expect(healed.hp).toBe(150);
    expect(campfire.hp).toBe(220);
    expect(campfire.hp).toBeGreaterThan(CALC_FORMULA.output_range[1] as number);
  });

  test('лечение 50% расчётного считается от calculatedHp, а не от hp (§9.3, база)', () => {
    const hurt = makeCharacter(10, platesAt(2));
    expect(healHp(hurt, hurt.calculatedHp / 2).hp).toBe(80);
  });

  test('детерминированность: одинаковый вход → одинаковый результат всех переходов', () => {
    const input = makeCharacter(95, platesAt(3));
    const run = (): unknown[] => [
      calculatedHpFor(platesAt(3)),
      restoreHpAfterBoss(input),
      healHp(input, DONUT_HEAL),
      recalcPlates(input, platesAt(3), platesAt(4)),
      removePlates(input, platesAt(3)),
    ];
    expect(run()).toEqual(run());
    expect(JSON.stringify(run())).toBe(JSON.stringify(run()));
  });

  test('модуль не читает устаревшую запись character_max_hp (только constants.max_character_hp)', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(source).toContain('registry.constants.max_character_hp');
    expect(source).not.toContain('formulas.character_max_hp');
  });
});

// ─── Чистота перехода (ADR-0002) ───

describe('story-012: чистый переход — без мутации входа, повтор идентичен, ветки разделяются', () => {
  test('вход заморожен и не мутируется ни одним переходом', () => {
    const character = deepFreeze(makeCharacter(90, platesAt(2)));
    expect(() => restoreHpAfterBoss(character)).not.toThrow();
    expect(() => healHp(character, DONUT_HEAL)).not.toThrow();
    expect(() => recalcPlates(character, platesAt(2), platesAt(3))).not.toThrow();
    expect(() => removePlates(character, platesAt(2))).not.toThrow();
    expect(character.hp).toBe(90);
    expect(character.calculatedHp).toBe(140);
  });

  test('новый объект только на изменённых полях; hp/calculatedHp входа сохранены', () => {
    const character = makeCharacter(90, platesAt(2));
    const next = recalcPlates(character, platesAt(2), platesAt(3));
    expect(next).not.toBe(character);
    expect(character.hp).toBe(90);
    expect(next.hp).toBe(110);
    expect(next.calculatedHp).toBe(160);
  });

  test('unchanged поля разделяются ссылочно (inventory/debuffs не копируются)', () => {
    const character = makeCharacter(90, platesAt(2));
    const restored = restoreHpAfterBoss(character);
    const healed = healHp(character, DONUT_HEAL);
    expect(restored.inventory).toBe(character.inventory);
    expect(healed.debuffs).toBe(character.debuffs);
    expect(restored.id).toBe(character.id);
    expect(restored.class).toBe(character.class);
  });

  test('переходы не создают полей сверх схемы CharacterState', () => {
    const character = makeCharacter(90, platesAt(2));
    for (const next of [
      restoreHpAfterBoss(character),
      healHp(character, DONUT_HEAL),
      recalcPlates(character, platesAt(2), platesAt(3)),
      removePlates(character, platesAt(2)),
    ]) {
      expect(Object.keys(next)).toEqual(Object.keys(character));
    }
  });
});

// ─── Guard: hardcode/изоляция/internal ───

describe('story-012: модуль чист по hardcode guard/изоляции; internal; числа из реестра', () => {
  test('статический скан: hp.ts чист от игровых литералов', () => {
    expect(scanSource(readFileSync(modulePath, 'utf8'), moduleReportPath, gameValues())).toEqual([]);
  });

  test('изоляция engine: без запрещённых импортов/обращений (RNG/часы/DOM/сеть)', () => {
    expect(scanIsolation(readFileSync(modulePath, 'utf8'), moduleReportPath)).toEqual([]);
  });

  test('база расчётного здоровья адресуется реестром, а не литералом', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(calculatedHpFor(NO_PLATES)).toBe(BASE);
    expect(BASE).toBe(100);
    expect(source).toContain('registry.constants.max_character_hp');
  });

  test('internal: hp.ts не экспортируется из публичного index пакета для app', () => {
    const indexSrc = readFileSync(indexPath, 'utf8');
    expect(indexSrc).not.toContain('hp');
    expect(indexSrc).not.toContain('recalcPlates');
    expect(indexSrc).not.toContain('restoreHpAfterBoss');
  });
});

// ─── Мутационная чувствительность (QA story-012; os.tmpdir с откатом) ───

describe('story-012: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «лечение клампится к calculatedHp» → AC-3 (Пончик выше расчётного) падает', async () => {
    const { mod, cleanup } = await loadHpMutant([
      { from: 'hp: character.hp + amount', to: 'hp: Math.min(character.calculatedHp, character.hp + amount)' },
    ]);
    try {
      const healed = mod.healHp(makeCharacter(140, platesAt(2)), DONUT_HEAL);
      expect(healed.hp).not.toBe(150);
      expect(() => expect(healed.hp).toBe(150)).toThrow();
    } finally {
      cleanup();
    }
    expect(healHp(makeCharacter(140, platesAt(2)), DONUT_HEAL).hp).toBe(150);
  });

  test('мутация «кламп к calculatedHp в каноне Костра» → AC-1 (hp выше расчётного) падает', async () => {
    const { mod, cleanup } = await loadHpMutant([
      { from: 'hp: character.hp + amount', to: 'hp: Math.min(character.calculatedHp, character.hp + amount)' },
    ]);
    try {
      const campfire = mod.healHp(makeCharacter(150, platesAt(2)), 70);
      expect(campfire.hp).not.toBe(220);
      expect(campfire.hp).toBe(140);
    } finally {
      cleanup();
    }
    expect(healHp(makeCharacter(150, platesAt(2)), 70).hp).toBe(220);
  });

  test('мутация «восстановление после босса уменьшает более высокое» → AC-2 падает', async () => {
    const { mod, cleanup } = await loadHpMutant([
      { from: 'hp: Math.max(character.hp, character.calculatedHp)', to: 'hp: character.calculatedHp' },
    ]);
    try {
      const restored = mod.restoreHpAfterBoss(makeCharacter(150, platesAt(2)));
      expect(restored.hp).not.toBe(150);
      expect(() => expect(restored.hp).toBe(150)).toThrow();
    } finally {
      cleanup();
    }
    expect(restoreHpAfterBoss(makeCharacter(150, platesAt(2))).hp).toBe(150);
  });

  test('мутация «пересчёт Лат начислением полного бонуса» → AC-4 (разница/идемпотентность) падает', async () => {
    const { mod, cleanup } = await loadHpMutant([
      { from: 'hp: character.hp + (newBonus - oldBonus)', to: 'hp: character.hp + newBonus' },
    ]);
    try {
      const withPlates = mod.recalcPlates(makeCharacter(BASE, NO_PLATES), NO_PLATES, platesAt(1));
      const floorTwo = mod.recalcPlates(withPlates, platesAt(1), platesAt(2));
      expect(floorTwo.hp).not.toBe(140);
      expect(floorTwo.hp).toBe(160);
      const again = mod.recalcPlates(floorTwo, platesAt(2), platesAt(2));
      expect(again.hp).not.toBe(floorTwo.hp);
    } finally {
      cleanup();
    }
    const withPlates = recalcPlates(makeCharacter(BASE, NO_PLATES), NO_PLATES, platesAt(1));
    expect(recalcPlates(withPlates, platesAt(1), platesAt(2)).hp).toBe(140);
  });

  test('мутация «утрата Лат убивает (бонус вычитается из hp)» → AC-4 (5/120 → 5/100) падает', async () => {
    const { mod, cleanup } = await loadHpMutant([
      {
        from: 'return { ...character, calculatedHp: character.calculatedHp - bonus };',
        to: 'return { ...character, hp: character.hp - bonus, calculatedHp: character.calculatedHp - bonus };',
      },
    ]);
    try {
      const lost = mod.removePlates({ ...makeCharacter(5, platesAt(1)), calculatedHp: 120 }, platesAt(1));
      expect(lost.hp).not.toBe(5);
      expect(() => expect([lost.hp, lost.calculatedHp]).toEqual([5, 100])).toThrow();
    } finally {
      cleanup();
    }
    const lost = removePlates({ ...makeCharacter(5, platesAt(1)), calculatedHp: 120 }, platesAt(1));
    expect([lost.hp, lost.calculatedHp]).toEqual([5, 100]);
  });

  test('мутация «утрата Лат обнуляет/клампит hp» → AC-4 (hp не обнуляется) падает', async () => {
    const { mod, cleanup } = await loadHpMutant([
      {
        from: 'return { ...character, calculatedHp: character.calculatedHp - bonus };',
        to: 'return { ...character, hp: Math.max(0, character.hp - bonus), calculatedHp: character.calculatedHp - bonus };',
      },
    ]);
    try {
      const lost = mod.removePlates({ ...makeCharacter(5, platesAt(1)), calculatedHp: 120 }, platesAt(1));
      expect(lost.hp).not.toBe(5);
      expect(lost.hp).toBe(0);
    } finally {
      cleanup();
    }
    expect(removePlates({ ...makeCharacter(5, platesAt(1)), calculatedHp: 120 }, platesAt(1)).hp).toBe(5);
  });

  test('мутация «база расчётного зашита 120» → hardcode guard и сверка с реестром падают', async () => {
    const { mod, source, cleanup } = await loadHpMutant([
      { from: 'const CALCULATED_HP_BASE = registry.constants.max_character_hp;', to: 'const CALCULATED_HP_BASE = 120;' },
    ]);
    try {
      const violations = scanSource(source, moduleReportPath, gameValues());
      expect(violations.some((v) => v.value === 120)).toBe(true);
      expect(mod.calculatedHpFor(NO_PLATES)).not.toBe(BASE);
      expect(() => expect(mod.calculatedHpFor(NO_PLATES)).toBe(BASE)).toThrow();
    } finally {
      cleanup();
    }
    expect(scanSource(readFileSync(modulePath, 'utf8'), moduleReportPath, gameValues())).toEqual([]);
    expect(calculatedHpFor(NO_PLATES)).toBe(BASE);
  });

  test('после всех откатов продуктовый модуль остаётся чистым (скан + переходы канона)', () => {
    expect(scanSource(readFileSync(modulePath, 'utf8'), moduleReportPath, gameValues())).toEqual([]);
    const chain = healHp(restoreHpAfterBoss(makeCharacter(90, platesAt(1))), DONUT_HEAL);
    expect(chain.hp).toBe(130);
  });
});
