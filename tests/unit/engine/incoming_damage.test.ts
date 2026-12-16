import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { CharacterState, EnemyState, RunState } from '../../../src/engine/src/core/state';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import { registry } from '../../../src/engine/src/data/registry';
import type { DamageType } from '../../../src/engine/src/data/registry';
import {
  applyIncomingDamage,
  ketamineActive,
  undeadSelfDamage,
} from '../../../src/engine/src/damage/apply-incoming-damage';
import { collectGameValues, scanSource } from './support/registry-hardcode-guard';
import { scanSource as scanIsolation } from './support/engine-isolation-scanner';

// Story-007 (damage-order): входящий урон персонажу — applyIncomingDamage{state,dealt},
// Кетамин ÷2 у владельца, самоурон нежити E5. Канон design/RULES.md §3.7 шаг 3
// (Шипы/самоурон нежити E5/Крестик), §5 (HP без клампинга, Q12), §11 (Кетамин ÷2,
// Пиво на этаже отключает E18); ADR-0007 (internal, dealt после Кетамина, самоурон из
// dealt напрямую, фильтр Призрачного не к атакам врага, проверка смерти на шаге 5).
// Тест-кейсы — QA story-007 (AC-1..5). Все проверки детерминированы (фикстуры, без
// Math.random/таймеров/DOM); мутации — во временных копиях в os.tmpdir с откатом
// (rmSync), как в compute_damage_core/ghost_filter. applyIncomingDamage — internal:
// вызывается reducer-цепочкой конца хода (turn-machine-009), не публичный канал app.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const modulePath = join(engineSrc, 'damage', 'apply-incoming-damage.ts');
const computeDamagePath = join(engineSrc, 'damage', 'compute-damage.ts');
const indexPath = join(engineSrc, 'index.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const moduleReportPath = 'src/engine/src/damage/apply-incoming-damage.ts';

// ─── Детерминированные фикстуры (числа адресуются реестром, ADR-0008) ───

/** Делитель Кетамина ÷2 (§11, E18) — damage_multipliers.ketamine_divisor, как в модуле. */
const KETAMINE_DIVISOR = registry.tables.damage_multipliers.ketamine_divisor;

/** Начальное HP персонажа из реестра (constants.max_character_hp = 100). */
const BASE_HP = registry.constants.max_character_hp;

/** Коэффициент порога Призрачного на этаж (§4/§8.3) — damage_multipliers.ghost_threshold_per_floor. */
const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;

const CHAR_A = 'char-a';
const CHAR_B = 'char-b';

/** Персонаж с разумными умолчаниями; inventory задаёт Крестик/Кетамин. */
function makeCharacter(
  id: string,
  hp: number,
  inventory: readonly CharacterState['inventory'][number][] = [],
): CharacterState {
  return { id, class: 'knight', level: 0, hp, calculatedHp: BASE_HP, debuffs: [], inventory };
}

/** Враг-нежить (Гомункул) с разумными умолчаниями; HP этажа из реестра enemy_slots. */
function makeEnemy(
  monster: EnemyState['monster'] = 'homunculus',
  variant: EnemyState['variant'] = null,
): EnemyState {
  const hp = registry.tables.enemy_slots[1].fight1.hp;
  return { monster, variant, hp, maxHp: hp, diceCount: 1 };
}

interface StateOverrides {
  party?: readonly CharacterState[];
  enemy?: EnemyState | null;
  location?: RunState['battle'] extends null ? never : NonNullable<RunState['battle']>['location'];
  floor?: number;
  beerUsed?: boolean;
  phase?: RunState['phase'];
}

/** Полная детерминированная фикстура RunState поверх blank-state текущей версии. */
function makeState(overrides: StateOverrides = {}): RunState {
  const blank = createInitialState(RUN_STATE_VERSION);
  if (!blank.ok) throw new Error(blank.reason);
  const enemy = overrides.enemy === undefined ? makeEnemy() : overrides.enemy;
  return {
    ...blank.state,
    phase: overrides.phase ?? 'choice',
    active: CHAR_A,
    initiative: [CHAR_A, CHAR_B],
    party: overrides.party ?? [makeCharacter(CHAR_A, BASE_HP), makeCharacter(CHAR_B, BASE_HP)],
    floor: overrides.floor ?? 1,
    node: 'f1-battle-1',
    battle: enemy === null ? null : {
      enemy,
      location: overrides.location ?? 'glade',
      charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
      enemyDiceHistory: [],
      knightFirstRoll: {},
    },
    floorFlags: { beerUsed: overrides.beerUsed ?? false },
  };
}

/** HP персонажа в состоянии (поиск по id). */
function hpOf(state: RunState, id: string): number {
  const c = state.party.find((p) => p.id === id);
  if (c === undefined) throw new Error(`Персонаж ${id} не найден`);
  return c.hp;
}

/** Глубокая заморозка состояния для проверки отсутствия мутации входа. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type IncomingModule = {
  applyIncomingDamage: typeof applyIncomingDamage;
  ketamineActive: typeof ketamineActive;
  undeadSelfDamage: typeof undeadSelfDamage;
};

/**
 * Загружает мутант apply-incoming-damage.ts. Runtime-зависимости модуля — registry
 * и compute-damage (isUndeadMonster); compute-damage сам импортирует registry.
 * Обе зависимости стираются рядом, спецификаторы переписываются. Мутация обязана
 * найтись в исходнике (иначе тест ошибки, не ложная чувствительность). Откат — rmSync.
 */
async function loadIncomingMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: IncomingModule; source: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-incoming-damage-mutant-'));
  try {
    const registrySrc = readFileSync(join(engineSrc, 'data', 'registry.ts'), 'utf8');
    writeFileSync(join(dir, 'registry.mjs'), stripTypeScriptTypes(registrySrc, { mode: 'strip' }), 'utf8');
    let computeSrc = readFileSync(computeDamagePath, 'utf8');
    computeSrc = computeSrc.replaceAll("from '../data/registry'", "from './registry.mjs'");
    writeFileSync(join(dir, 'compute-damage.mjs'), stripTypeScriptTypes(computeSrc, { mode: 'strip' }), 'utf8');
    let mutated = readFileSync(modulePath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в apply-incoming-damage.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from '../data/registry'", "from './registry.mjs'")
      .replaceAll("from './compute-damage'", "from './compute-damage.mjs'");
    const file = join(dir, 'apply-incoming-damage-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (как в score_roll).
    const mod = (await import(pathToFileURL(file).href)) as IncomingModule;
    return { mod, source: mutated, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: applyIncomingDamage{state,dealt}; Кетамин ÷2 только у владельца ───

describe('story-007 AC-1: возврат {state, dealt}; Кетамин ÷2 у владельца; dealt фактический', () => {
  test('HP 100 raw 30 без Кетамина → HP 70, dealt 30; возврат {state, dealt}', () => {
    const state = makeState();
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.dealt).toBe(30);
    expect(hpOf(r.state, CHAR_A)).toBe(70);
    expect(r.state).toBeDefined();
    expect(Object.keys(r).sort()).toEqual(['dealt', 'state']);
  });

  test('HP 100 raw 30 с активным Кетамином → HP 85, dealt 15 (÷2)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine']), makeCharacter(CHAR_B, BASE_HP)] });
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.dealt).toBe(15);
    expect(hpOf(r.state, CHAR_A)).toBe(85);
  });

  test('Кетамин у другого персонажа → не применяется к target (HP 70, dealt 30)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP), makeCharacter(CHAR_B, BASE_HP, ['ketamine'])] });
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.dealt).toBe(30);
    expect(hpOf(r.state, CHAR_A)).toBe(70);
    // Кетамин CHAR_B не тронут и не влияет на CHAR_A.
    expect(hpOf(r.state, CHAR_B)).toBe(BASE_HP);
  });

  test('Кетамин у обоих → делится только урон владельца target (свой флаг)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine']), makeCharacter(CHAR_B, BASE_HP, ['ketamine'])] });
    expect(applyIncomingDamage(state, CHAR_A, 30).dealt).toBe(15);
    expect(applyIncomingDamage(state, CHAR_B, 30).dealt).toBe(15);
  });

  test('dealt — фактическая величина без округления: raw 31 с Кетамином → dealt 15.5, HP 84.5', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])] });
    const r = applyIncomingDamage(state, CHAR_A, 31);
    expect(r.dealt).toBe(15.5);
    expect(hpOf(r.state, CHAR_A)).toBe(84.5);
  });

  test('raw 0 → dealt 0, HP не меняется', () => {
    const state = makeState();
    const r = applyIncomingDamage(state, CHAR_A, 0);
    expect(r.dealt).toBe(0);
    expect(hpOf(r.state, CHAR_A)).toBe(BASE_HP);
  });

  test('неизвестный target → ошибка контракта с русской причиной (не no-op)', () => {
    const state = makeState();
    expect(() => applyIncomingDamage(state, 'ghost-char', 30)).toThrow(/не найден в партии/);
  });

  test('ketamineActive: флаг в inventory владельца и без Пива на этаже', () => {
    const withK = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])] });
    expect(ketamineActive(withK, withK.party[0])).toBe(true);
    const beer = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])], beerUsed: true });
    expect(ketamineActive(beer, beer.party[0])).toBe(false);
    const noK = makeState();
    expect(ketamineActive(noK, noK.party[0])).toBe(false);
  });
});

// ─── AC-2: без клампинга; HP≤0 допустим; смерть не здесь; фильтр не к атакам ───

describe('story-007 AC-2: HP без клампинга (Q12); проверка смерти на шаге 5; фильтр Призрачного не к атакам', () => {
  test('HP 10 raw 30 → HP -20 (отрицательный допустим), dealt 30', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, 10)] });
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.dealt).toBe(30);
    expect(hpOf(r.state, CHAR_A)).toBe(-20);
  });

  test('HP 30 raw 30 → HP 0 допустим, dealt 30', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, 30)] });
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(hpOf(r.state, CHAR_A)).toBe(0);
    expect(r.dealt).toBe(30);
  });

  test('HP уже отрицательный (-5) raw 10 → -15 (нет пола/клампинга)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, -5)] });
    expect(hpOf(applyIncomingDamage(state, CHAR_A, 10).state, CHAR_A)).toBe(-15);
  });

  test('проверка смерти НЕ внутри: все HP≤0, но фаза не lost, журнал/RNG не тронуты', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, 10), makeCharacter(CHAR_B, 5)], phase: 'choice' });
    const journalBefore = state.journal;
    const rngBefore = state.rng;
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(hpOf(r.state, CHAR_A)).toBe(-20);
    expect(r.state.phase).toBe('choice'); // переход в 'lost' — шаг 5 §3.7 (turn-machine-009)
    expect(r.state.journal).toBe(journalBefore);
    expect(r.state.rng).toBe(rngBefore);
  });

  test('фильтр Призрачного НЕ применяется к атаке врага: raw ниже порога проходит как есть', () => {
    // Призрачный враг, этаж 3 (порог 150); raw 30 < 150, но фильтр не к атакам врага.
    const state = makeState({ enemy: makeEnemy('homunculus', 'ghost'), floor: 3 });
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.dealt).toBe(30);
    expect(hpOf(r.state, CHAR_A)).toBe(70);
    expect(GHOST_BASE * 3).toBe(150); // контроль порога из реестра
  });

  test('фильтр не применяется и на этаже 5 (порог 250): raw 40 проходит', () => {
    const state = makeState({ enemy: makeEnemy('draugr', 'ghost'), floor: 5 });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(r.dealt).toBe(40);
    expect(hpOf(r.state, CHAR_A)).toBe(60);
  });
});

// ─── AC-3: самоурон нежити E5 — физический, не святой, отдельный экземпляр ───

describe('story-007 AC-3: самоурон E5 = dealt; физический, не святой; против не-нежити нет', () => {
  test('Гомункул + Крестик, dealt 30 → самоурон 30 physical (не holy)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    const self = undeadSelfDamage(state, CHAR_A, 30);
    expect(self).not.toBeNull();
    expect(self?.amount).toBe(30);
    expect(self?.type).toBe('physical');
    expect(self?.type).not.toBe('holy');
  });

  test('Драугр + Крестик → самоурон есть (нежить по isUndeadMonster)', () => {
    const state = makeState({ enemy: makeEnemy('draugr'), party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    expect(undeadSelfDamage(state, CHAR_A, 25)?.amount).toBe(25);
  });

  test('против не-нежити (Крыса) с Крестиком → самоурона нет (null)', () => {
    const state = makeState({ enemy: makeEnemy('giant_rat'), party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    expect(undeadSelfDamage(state, CHAR_A, 30)).toBeNull();
  });

  test('нежить без Крестика у персонажа → самоурона нет (null)', () => {
    const state = makeState();
    expect(undeadSelfDamage(state, CHAR_A, 30)).toBeNull();
  });

  test('Крестик у другого персонажа → у target без Крестика самоурона нет', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP), makeCharacter(CHAR_B, BASE_HP, ['cross'])] });
    expect(undeadSelfDamage(state, CHAR_A, 30)).toBeNull();
    expect(undeadSelfDamage(state, CHAR_B, 30)?.amount).toBe(30);
  });

  test('вне боя (battle null) → атакующего врага нет, самоурона нет', () => {
    const state = makeState({ enemy: null, party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    expect(undeadSelfDamage(state, CHAR_A, 30)).toBeNull();
  });

  test('стакается с Шипами: атака dealt 30 → самоурон 30; Шипы отдельно уменьшают HP персонажа', () => {
    // Шаг 3 цепочки: атака нежити (dealt 30) → самоурон 30 отдельным экземпляром;
    // Шипастый вариант наносит ответный урон персонажу отдельно (raw 6). Оба события
    // происходят; самоурон нежити — отдельный экземпляр, не поглощается Шипами.
    const state = makeState({
      enemy: makeEnemy('homunculus', 'spiky'),
      party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])],
    });
    const attack = applyIncomingDamage(state, CHAR_A, 30);
    expect(attack.dealt).toBe(30);
    const self = undeadSelfDamage(attack.state, CHAR_A, attack.dealt);
    expect(self?.amount).toBe(30);
    expect(self?.type).toBe('physical');
    // Шипы — отдельный входящий урон персонажу (стакается: HP уменьшается дополнительно).
    const thorns = applyIncomingDamage(attack.state, CHAR_A, 6);
    expect(thorns.dealt).toBe(6);
    expect(hpOf(thorns.state, CHAR_A)).toBe(BASE_HP - 30 - 6);
    // Самоурон нежити от атаки остаётся отдельным экземпляром 30 (не включает Шипы).
    expect(undeadSelfDamage(thorns.state, CHAR_A, attack.dealt)?.amount).toBe(30);
  });
});

// ─── AC-4: из dealt напрямую, без повторного прогона множителей ───

describe('story-007 AC-4: самоурон из dealt; модификаторы нежити учтены, персонажа/местности нет', () => {
  test('Пылающий в Проклятом доме, dealt 40 (удвоение+бонус уже в dealt) → самоурон 40, не 80', () => {
    // raw 40 уже включает удвоение Проклятого дома и элементальный бонус разновидности
    // (вычисление raw — Feature run/цепочка). Самоурон = dealt напрямую, без повторного ×2.
    const state = makeState({
      enemy: makeEnemy('homunculus', 'burning'),
      location: 'cursed_house',
      party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])],
    });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(r.dealt).toBe(40);
    const self = undeadSelfDamage(r.state, CHAR_A, r.dealt);
    expect(self?.amount).toBe(40);
    expect(self?.amount).not.toBe(80); // двойной прогон множителей запрещён
  });

  test('модификаторы/прокачка персонажа не применяются повторно: dealt 40 → самоурон 40', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross', 'glass_die'])] });
    const boosted: RunState = { ...state, upgrades: { ...state.upgrades, set: 5, quad: 5 } };
    const self = undeadSelfDamage(boosted, CHAR_A, 40);
    expect(self?.amount).toBe(40); // прокачка/кубики персонажа не удваивают самоурон
  });

  test('самоурон из dealt, не дифф HP: HP 10 raw 40 → dealt 40, самоурон 40 (не 10)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, 10, ['cross'])] });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(hpOf(r.state, CHAR_A)).toBe(-30); // HP ушёл в минус, но dealt = 40
    expect(r.dealt).toBe(40);
    expect(undeadSelfDamage(r.state, CHAR_A, r.dealt)?.amount).toBe(40);
  });

  test('без парсинга журнала: пустой журнал, самоурон всё равно вычисляется из dealt', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    expect(state.journal.length).toBe(0);
    expect(undeadSelfDamage(state, CHAR_A, 33)?.amount).toBe(33);
  });
});

// ─── AC-5: Кетамин и dealt — самоурон после входящей защиты, не до ───

describe('story-007 AC-5: самоурон E5 = dealt после Кетамина, не до него', () => {
  test('нежить + Крестик + активный Кетамин, raw 40 → dealt 20, самоурон 20 (не 40)', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross', 'ketamine'])] });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(r.dealt).toBe(20);
    expect(hpOf(r.state, CHAR_A)).toBe(80);
    const self = undeadSelfDamage(r.state, CHAR_A, r.dealt);
    expect(self?.amount).toBe(20);
    expect(self?.amount).not.toBe(40);
  });

  test('Кетамин неактивен (Пиво на этаже) → dealt 40, самоурон 40', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross', 'ketamine'])], beerUsed: true });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(r.dealt).toBe(40);
    expect(undeadSelfDamage(r.state, CHAR_A, r.dealt)?.amount).toBe(40);
  });

  test('Кетамин у другого персонажа → у target dealt 40, самоурон 40', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross']), makeCharacter(CHAR_B, BASE_HP, ['ketamine'])] });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(r.dealt).toBe(40);
    expect(undeadSelfDamage(r.state, CHAR_A, r.dealt)?.amount).toBe(40);
  });
});

// ─── Чистота/детерминизм/иммутабельность (ADR-0002) ───

describe('story-007: чистый переход — без мутации входа, повторный вызов идентичен, RNG не потреблён', () => {
  test('вход не мутируется: глубоко замороженное состояние, исходный HP не изменён', () => {
    const state = deepFreeze(makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])] }));
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(hpOf(state, CHAR_A)).toBe(BASE_HP); // вход не тронут
    expect(hpOf(r.state, CHAR_A)).toBe(85);
  });

  test('повторный вызов на одном входе → идентичный сериализуемый результат', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross', 'ketamine'])] });
    const a = applyIncomingDamage(state, CHAR_A, 40);
    const b = applyIncomingDamage(state, CHAR_A, 40);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(undeadSelfDamage(a.state, CHAR_A, a.dealt)).toEqual(undeadSelfDamage(b.state, CHAR_A, b.dealt));
  });

  test('структурное разделение: незатронутые ветки (банк/стол/журнал/RNG/враг/другой персонаж) по ссылке', () => {
    const state = makeState();
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.state.bank).toBe(state.bank);
    expect(r.state.table).toBe(state.table);
    expect(r.state.journal).toBe(state.journal);
    expect(r.state.rng).toBe(state.rng);
    expect(r.state.battle).toBe(state.battle);
    expect(r.state.party[1]).toBe(state.party[1]); // CHAR_B не тронут
    expect(r.state.party[0]).not.toBe(state.party[0]); // CHAR_A — новая ветка
  });

  test('RNG не потреблён: потоки идентичны до/после (входящий урон детерминирован)', () => {
    const state = makeState();
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.state.rng).toEqual(state.rng);
  });

  test('фаза/журнал/банк/стол/враг не изменяются входящим уроном', () => {
    const state = makeState();
    const r = applyIncomingDamage(state, CHAR_A, 30);
    expect(r.state.phase).toBe(state.phase);
    expect(r.state.journal).toBe(state.journal);
    expect(r.state.bank).toBe(state.bank);
    expect(r.state.table).toBe(state.table);
    expect(r.state.battle).toBe(state.battle);
  });
});

// ─── Guard: hardcode/isolation/internal/data-driven ───

describe('story-007: модуль чист по hardcode guard/изоляции; internal; числа из реестра', () => {
  test('статический скан: apply-incoming-damage.ts чист от игровых литералов', () => {
    const gameValues = collectGameValues(yamlPath);
    const source = readFileSync(modulePath, 'utf8');
    expect(scanSource(source, moduleReportPath, gameValues)).toEqual([]);
  });

  test('изоляция engine: без запрещённых импортов/обращений (RNG/часы/DOM/сеть)', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(scanIsolation(source, moduleReportPath)).toEqual([]);
  });

  test('делитель Кетамина и тип самоурона адресуются реестром (не литералы)', () => {
    const source = readFileSync(modulePath, 'utf8');
    expect(source).toContain('registry.tables.damage_multipliers.ketamine_divisor');
    expect(source).toContain('registry.damageTypes');
    // Ложный канал аудита 2026-11-26 (F4) — шкала прокачки §7 — делителем не является.
    expect(source).not.toContain('registry.tables.upgrade_multipliers');
    expect(KETAMINE_DIVISOR).toBe(2);
    expect(KETAMINE_DIVISOR).toBe(registry.tables.damage_multipliers.ketamine_divisor);
  });

  test('internal: applyIncomingDamage не экспортируется из публичного index пакета для app', () => {
    const indexSrc = readFileSync(indexPath, 'utf8');
    expect(indexSrc).not.toContain('applyIncomingDamage');
    expect(indexSrc).not.toContain('apply-incoming-damage');
  });

  test('тип самоурона — physical из закрытого перечня registry.damageTypes', () => {
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    const type: DamageType | undefined = undeadSelfDamage(state, CHAR_A, 30)?.type;
    expect(type).toBe('physical');
    expect(registry.damageTypes).toContain(type);
  });
});

// ─── Мутационная чувствительность (QA story-007; os.tmpdir с откатом) ───

describe('story-007: мутации во временных копиях → инварианты падают; после отката модуль чист', () => {
  test('мутация «Кетамин не делит» → тест ÷2 падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      { from: '? raw / KETAMINE_DIVISOR : raw;', to: '? raw : raw;' },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])] });
      const r = mod.applyIncomingDamage(state, CHAR_A, 30);
      expect(r.dealt).not.toBe(15);
      expect(() => expect(r.dealt).toBe(15)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])] });
    expect(applyIncomingDamage(state, CHAR_A, 30).dealt).toBe(15);
  });

  test('мутация «HP клампится до 0» → тест отрицательного HP падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      { from: 'hp: character.hp - dealt', to: 'hp: Math.max(0, character.hp - dealt)' },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, 10)] });
      const r = mod.applyIncomingDamage(state, CHAR_A, 30);
      expect(hpOf(r.state, CHAR_A)).not.toBe(-20);
      expect(() => expect(hpOf(r.state, CHAR_A)).toBe(-20)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, 10)] });
    expect(hpOf(applyIncomingDamage(state, CHAR_A, 30).state, CHAR_A)).toBe(-20);
  });

  test('мутация «самоурон holy» → тест физического типа падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      {
        from: "registry.damageTypes[registry.damageTypes.indexOf('physical')]",
        to: "registry.damageTypes[registry.damageTypes.indexOf('holy')]",
      },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
      const self = mod.undeadSelfDamage(state, CHAR_A, 30);
      expect(self?.type).not.toBe('physical');
      expect(() => expect(self?.type).toBe('physical')).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    expect(undeadSelfDamage(state, CHAR_A, 30)?.type).toBe('physical');
  });

  test('мутация «фильтр Призрачного к атаке врага» → тест raw ниже порога падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      {
        from: '  const dealt = ketamineActive(state, character) ? raw / KETAMINE_DIVISOR : raw;',
        to: '  const threshold = registry.tables.damage_multipliers.ghost_threshold_per_floor * state.floor;\n  const dealt = raw < threshold ? 0 : (ketamineActive(state, character) ? raw / KETAMINE_DIVISOR : raw);',
      },
    ]);
    try {
      const state = makeState({ enemy: makeEnemy('homunculus', 'ghost'), floor: 3 });
      const r = mod.applyIncomingDamage(state, CHAR_A, 30);
      expect(r.dealt).not.toBe(30); // мутант фильтрует 30 < 150 → 0
      expect(() => expect(r.dealt).toBe(30)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ enemy: makeEnemy('homunculus', 'ghost'), floor: 3 });
    expect(applyIncomingDamage(state, CHAR_A, 30).dealt).toBe(30);
  });

  test('мутация «двойной прогон множителей самоурона» → тест из dealt падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      { from: 'return { amount: dealt, type: SELF_DAMAGE_TYPE };', to: 'return { amount: dealt * KETAMINE_DIVISOR, type: SELF_DAMAGE_TYPE };' },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
      const self = mod.undeadSelfDamage(state, CHAR_A, 40);
      expect(self?.amount).not.toBe(40);
      expect(() => expect(self?.amount).toBe(40)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['cross'])] });
    expect(undeadSelfDamage(state, CHAR_A, 40)?.amount).toBe(40);
  });

  test('мутация «возврат только state без dealt» → тест возврата {state,dealt} падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      { from: 'return { state: { ...state, party }, dealt };', to: 'return { state: { ...state, party } };' },
    ]);
    try {
      const state = makeState();
      const r = mod.applyIncomingDamage(state, CHAR_A, 30) as { state: RunState; dealt?: number };
      expect(r.dealt).toBeUndefined();
      expect(() => expect(r.dealt).toBe(30)).toThrow();
    } finally {
      cleanup();
    }
    expect(applyIncomingDamage(makeState(), CHAR_A, 30).dealt).toBe(30);
  });

  test('мутация «самоурон из диффа HP (кламп до текущего HP)» → тест из dealt падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      { from: 'return { amount: dealt, type: SELF_DAMAGE_TYPE };', to: 'return { amount: Math.min(dealt, character.hp), type: SELF_DAMAGE_TYPE };' },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, 10, ['cross'])] });
      const r = applyIncomingDamage(state, CHAR_A, 40); // dealt 40, HP -30
      const self = mod.undeadSelfDamage(r.state, CHAR_A, r.dealt);
      expect(self?.amount).not.toBe(40); // мутант берёт min(40, -30) = -30
      expect(() => expect(self?.amount).toBe(40)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, 10, ['cross'])] });
    const r = applyIncomingDamage(state, CHAR_A, 40);
    expect(undeadSelfDamage(r.state, CHAR_A, r.dealt)?.amount).toBe(40);
  });

  test('мутация «Кетамин у всех (не только владельца)» → тест чужого Кетамина падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      {
        from: "return character.inventory.includes('ketamine') && !state.floorFlags.beerUsed;",
        to: "return state.party.some((c) => c.inventory.includes('ketamine')) && !state.floorFlags.beerUsed;",
      },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP), makeCharacter(CHAR_B, BASE_HP, ['ketamine'])] });
      const r = mod.applyIncomingDamage(state, CHAR_A, 30);
      expect(r.dealt).not.toBe(30); // мутант делит из-за чужого Кетамина
      expect(() => expect(r.dealt).toBe(30)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP), makeCharacter(CHAR_B, BASE_HP, ['ketamine'])] });
    expect(applyIncomingDamage(state, CHAR_A, 30).dealt).toBe(30);
  });

  test('мутация «Пиво не отключает Кетамин» → тест E18 падает', async () => {
    const { mod, cleanup } = await loadIncomingMutant([
      {
        from: "return character.inventory.includes('ketamine') && !state.floorFlags.beerUsed;",
        to: "return character.inventory.includes('ketamine');",
      },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])], beerUsed: true });
      const r = mod.applyIncomingDamage(state, CHAR_A, 30);
      expect(r.dealt).not.toBe(30); // мутант всё равно делит при Пиве
      expect(() => expect(r.dealt).toBe(30)).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, BASE_HP, ['ketamine'])], beerUsed: true });
    expect(applyIncomingDamage(state, CHAR_A, 30).dealt).toBe(30);
  });

  test('мутация «проверка смерти внутри (фаза lost)» → тест фазы падает; после отката модуль чист', async () => {
    const gameValues = collectGameValues(yamlPath);
    const original = readFileSync(modulePath, 'utf8');
    const { mod, cleanup } = await loadIncomingMutant([
      {
        from: 'return { state: { ...state, party }, dealt };',
        to: "return { state: { ...state, party, phase: updated.hp <= 0 ? 'lost' : state.phase }, dealt };",
      },
    ]);
    try {
      const state = makeState({ party: [makeCharacter(CHAR_A, 10)], phase: 'choice' });
      const r = mod.applyIncomingDamage(state, CHAR_A, 30);
      expect(r.state.phase).not.toBe('choice'); // мутант переводит в 'lost'
      expect(() => expect(r.state.phase).toBe('choice')).toThrow();
    } finally {
      cleanup();
    }
    const state = makeState({ party: [makeCharacter(CHAR_A, 10)], phase: 'choice' });
    expect(applyIncomingDamage(state, CHAR_A, 30).state.phase).toBe('choice');
    // Откат: исходный модуль снова чист по hardcode guard.
    expect(scanSource(original, moduleReportPath, gameValues)).toEqual([]);
  });
});
