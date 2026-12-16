import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { journalsEqual } from '../../../src/engine/src/core/journal';
import { reduce } from '../../../src/engine/src/core/reducer';
import { replay, serializeRun } from '../../../src/engine/src/core/replay';
import { createRngStreams } from '../../../src/engine/src/core/rng';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type {
  BattleState,
  CharacterState,
  ClassId,
  DieInstance,
  EnchantId,
  Face,
  Phase,
  RunState,
} from '../../../src/engine/src/core/state';
import {
  applyBattleEnd,
  applyRecordReset,
  battleEndClearTable,
  recordResetTable,
} from '../../../src/engine/src/classes/enchant-transition';
import { clearEnchantment } from '../../../src/engine/src/classes/enchantment';
import { burnMagnitude, tickBurn } from '../../../src/engine/src/classes/burn';
import { initKnightFirstRoll } from '../../../src/engine/src/classes/knight';
import type {
  DamageContext,
  EnemyContext,
  ModifierGroups,
  UpgradeLevels,
} from '../../../src/engine/src/damage/compute-damage';
import { registry } from '../../../src/engine/src/data/registry';
import { collectGameValues, scanSource } from '../../unit/engine/support/registry-hardcode-guard';
import { scanSource as scanIsolation } from '../../unit/engine/support/engine-isolation-scanner';

// Story-007 (classes-enchantments): переход зачарований — сброс стола RECORD и
// конец боя. Канон design/RULES.md §3.4 (ЗАПИСАТЬ: банк обнуляется, стол
// сбрасывается), §6.3 (зачарование — поле кости стола), §12 (Каменный E2:
// слот/грань до конца боя, переброс только на следующий ход). ADR-0002
// (ревизия 2026-11-20, переход зачарований): RECORD удаляет сброшенные кости
// ВМЕСТЕ с зачарованиями, Каменный остаётся (его зачарование до конца боя или
// переброса на следующий ход); конец боя (победа/гибель партии) очищает стол
// полностью включая Каменный, новый бой — чистый стол; Поджигание после RECORD
// не тикает на сброшенном столе (R8). QA-кейсы story (AC-1..5).
//
// SCOPE: оркестрация RECORD (урон/обнуление банка, конец хода) — turn-machine-007,
// конец боя (шаги 5/6, фаза 'lost') — turn-machine-009, переброс снимает
// зачарование — story-002 (clearEnchantment), тик R8 — story-004 (tickBurn);
// здесь явные функции перехода enchant-transition.ts и их контракты. Реализован
// turn-machine-007: reduce(RECORD) сбрасывает стол ЯВНЫМ вызовом applyRecordReset
// (мутационный якорь «Каменный удалён» сохранён — чувствительность по модулю);
// переход применяется явным вызовом функции, не побочным эффектом. Все проверки
// детерминированы (фикстуры seed=42, без Math.random/таймеров/DOM); мутации —
// во временных копиях os.tmpdir с откатом (rmSync), конвенция burn_tick.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const transitionPath = join(engineSrc, 'classes', 'enchant-transition.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');
const transitionReportPath = 'src/engine/src/classes/enchant-transition.ts';

const SEED = 42;
const HP = registry.constants.max_character_hp;

/** Грань горящей кости A (QA AC-1/AC-4: 3). */
const FACE_A = 3;

/** Грань замороженной кости B (QA AC-1: 4). */
const FACE_B = 4;

/** Грань Каменного (QA AC-2: слот/грань сохраняются). */
const FACE_STONE = 2;

/** Все 7 шкал §7 на уровне 0 (базовый ×1). */
const ZERO_UPGRADES: UpgradeLevels = {
  big_straight: 0, fives: 0, ones: 0, quad: 0, royal: 0, set: 0, small_straight: 0,
};

/** Пустые группы множителей банка. */
const NO_MODIFIERS: ModifierGroups = { passive: [], temporary: [], situational: [] };

/** Нейтральный враг: этаж 1, без нежити/иммунитета/уязвимости/фильтра/Крестика. */
const NEUTRAL_ENEMY: EnemyContext = {
  floor: 1, isUndead: false, immuneTo: null, vulnerableTo: null,
  hasGhostFilter: false, crossActive: false,
};

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Начальное состояние с заданным сидом и фазой (конвенция burn_tick). */
function makeState(phase: Phase, seed = SEED): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  const streams = createRngStreams(seed);
  if (!streams.ok) throw new Error(streams.reason);
  return { ...init.state, seed, rng: streams.streams, phase };
}

/** Экземпляр кубика стола (обычный д6 без эффектов). */
function die(id: string, face: Face, overrides: Partial<DieInstance> = {}): DieInstance {
  return {
    id, face, type: 'normal', owner: 'char-a', enchant: null, enchantOwner: null,
    iceCounter: 0, flooded: false, temporary: false, ...overrides,
  };
}

/** Зачарованная кость стола (enchant + Маг-владелец, E19). */
function enchanted(id: string, face: Face, enchant: EnchantId, owner = 'char-a'): DieInstance {
  return die(id, face, { enchant, enchantOwner: owner });
}

/** Горящая кость стола (Поджигание, §6.3). */
function burning(id: string, face: Face, owner = 'char-a'): DieInstance {
  return enchanted(id, face, 'burning', owner);
}

/** Каменный кубик (§12 E2), опционально с зачарованием. */
function stoneDie(id: string, face: Face, enchant: EnchantId | null = null, owner = 'char-a'): DieInstance {
  return die(id, face, { type: 'stone', enchant, enchantOwner: enchant === null ? null : owner });
}

/** Персонаж партии заданного класса/уровня (HP — реестр; инвентарь/debuffs пусты). */
function character(id: string, cls: ClassId, level = 0, hp = HP): CharacterState {
  return { id, class: cls, level, hp, calculatedHp: HP, debuffs: [], inventory: [] };
}

/** Состояние боя (нейтральный враг goblin, локация glade); заряды не израсходованы. */
function battle(): BattleState {
  return {
    enemy: { monster: 'goblin', variant: null, hp: HP, maxHp: HP, diceCount: 2 },
    location: 'glade',
    charges: { locksUsed: 0, clockRerollUsed: false, fishingRodUsed: false, cheatFaceUsed: false },
    enemyDiceHistory: [],
    knightFirstRoll: {},
  };
}

/** Состояние точки выбора с активным Магом char-a, боем и заданным столом. */
function choiceState(table: readonly DieInstance[], overrides: Partial<RunState> = {}): RunState {
  return {
    ...makeState('choice'),
    active: 'char-a',
    initiative: ['char-a'],
    party: [character('char-a', 'mage', 0)],
    battle: battle(),
    table,
    ...overrides,
  };
}

/** Контекст computeDamage с разумными умолчаниями (конвенция burn_tick). */
function makeCtx(partial: Partial<DamageContext> = {}): DamageContext {
  return {
    breakdown: [],
    upgrades: ZERO_UPGRADES,
    instant: [],
    enemy: NEUTRAL_ENEMY,
    modifiers: NO_MODIFIERS,
    ...partial,
  };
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

/** Рекурсивная заморозка (deep-frozen входы — проверка отсутствия мутаций). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(obj);
  }
  return obj;
}

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type TransitionModule = {
  recordResetTable: typeof recordResetTable;
  battleEndClearTable: typeof battleEndClearTable;
  applyRecordReset: typeof applyRecordReset;
  applyBattleEnd: typeof applyBattleEnd;
};

/**
 * Загружает мутант classes/enchant-transition.ts: модуль без runtime-зависимостей
 * (только type-импорты core/state, стираются stripTypeScriptTypes) — .mjs-копия
 * самодостаточна. Мутация обязана найтись в исходнике. Откат — rmSync.
 */
async function loadTransitionMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: TransitionModule; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-enchant-transition-mutant-'));
  try {
    let mutated = readFileSync(transitionPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в enchant-transition.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    const file = join(dir, 'enchant-transition-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Runtime-выбранный спецификатор мутанта в os.tmpdir — статический импорт невозможен.
    const mod = (await import(pathToFileURL(file).href)) as TransitionModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ─── AC-1: RECORD сбрасывает кости вместе с зачарованиями ───

describe('classes-007 AC-1: сброс стола RECORD удаляет сброшенные кости с зачарованиями', () => {
  test('RECORD сбрасывает зачарованные кости (burning/frozen/electrified) вместе с зачарованиями', () => {
    const table = [
      burning('die-a', FACE_A),
      enchanted('die-b', FACE_B, 'frozen'),
      enchanted('die-c', FACE_A, 'electrified'),
    ];
    const state = choiceState(table);
    const reset = applyRecordReset(state);
    expect(reset.table).toEqual([]);
    expect(reset.table.length).toBe(0); // на сброшенном столе зачарований нет
    expect(recordResetTable(table)).toEqual([]);
  });

  test('зачарование — поле DieInstance: сброшенная кость уходит с enchant/enchantOwner, на столе их нет', () => {
    const hot = burning('die-a', FACE_A);
    const state = choiceState([hot, die('die-plain', FACE_B)]);
    const reset = applyRecordReset(state);
    // Сброшенные экземпляры несут свои поля зачарования (поле кости, не стола),
    // но на столе сброшенного состояния их нет — зачарование не сохраняется.
    expect(hot.enchant).toBe('burning');
    expect(reset.table.find((d) => d.id === 'die-a')).toBeUndefined();
    expect(reset.table.find((d) => d.id === 'die-plain')).toBeUndefined();
    expect(reset.table.some((d) => d.enchant !== null)).toBe(false);
  });

  test('смешанный стол: обычные/стеклянные сброшены, остались только Каменные', () => {
    const stone = stoneDie('die-stone', FACE_STONE);
    const table = [die('die-a', FACE_A), die('die-glass', FACE_B, { type: 'glass' }), stone];
    expect(recordResetTable(table)).toEqual([stone]);
    expect(applyRecordReset(choiceState(table)).table).toEqual([stone]);
  });

  test('applyRecordReset: новые значения только на ветке table; банк/партия/бой/журнал/RNG те же ссылки', () => {
    const state = choiceState([burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE)]);
    const reset = applyRecordReset(state);
    expect(reset).not.toBe(state);
    expect(reset.table).not.toBe(state.table);
    expect(reset.bank).toBe(state.bank);
    expect(reset.party).toBe(state.party);
    expect(reset.battle).toBe(state.battle);
    expect(reset.journal).toBe(state.journal);
    expect(reset.rng).toBe(state.rng);
    expect(reset.phase).toBe(state.phase); // фаза/конец хода — оркестрация turn-machine-007
  });
});

// ─── AC-2: Каменный остаётся при RECORD, его зачарование сохраняется ───

describe('classes-007 AC-2: Каменный остаётся при RECORD (E2); зачарование до конца боя/переброса', () => {
  test('Каменный остаётся при RECORD той же ссылкой: слот/грань/id сохранены (E2)', () => {
    const stone = stoneDie('die-stone', FACE_STONE, 'burning');
    const table = [burning('die-a', FACE_A), stone];
    const reset = recordResetTable(table);
    expect(reset.length).toBe(1);
    expect(reset[0]).toBe(stone); // тот же экземпляр — слот/грань/id не меняются
    expect(reset[0].face).toBe(FACE_STONE);
    expect(reset[0].type).toBe('stone');
  });

  test('зачарование Каменного сохраняется после сброса: burning Каменного тикает до переброса/конца боя', () => {
    const stone = stoneDie('die-stone', FACE_STONE, 'burning');
    const state = choiceState([burning('die-a', FACE_A), stone]);
    const reset = applyRecordReset(state);
    expect(reset.table[0].enchant).toBe('burning');
    expect(reset.table[0].enchantOwner).toBe('char-a');
    // Каменный не переброшен в этом ходу (E2) → его Поджигание сохраняется и тикает.
    const party = [character('char-a', 'mage', 0)];
    expect(burnMagnitude(reset.table)).toBe(FACE_STONE);
    expect(tickBurn(reset.table, party, makeCtx()).total).toBe(FACE_STONE);
  });

  test('переброс Каменного на следующий ход снимает зачарование (story-002); до переброса сохранено', () => {
    const stone = stoneDie('die-stone', FACE_STONE, 'frozen');
    const reset = applyRecordReset(choiceState([stone, burning('die-a', FACE_A)]));
    const kept = reset.table[0];
    expect(kept.enchant).toBe('frozen'); // до переброса зачарование сохраняется
    expect(kept.enchantOwner).toBe('char-a');
    // Переброс на следующий ход (оркестрация turn-machine): clearEnchantment снимает.
    const rerolled = clearEnchantment({ ...kept, face: FACE_A });
    expect(rerolled.enchant).toBeNull();
    expect(rerolled.enchantOwner).toBeNull();
    expect(rerolled.type).toBe('stone'); // тип/слот Каменного сохранены
    expect(burnMagnitude([clearEnchantment({ ...stoneDie('die-s2', FACE_STONE, 'burning'), face: FACE_B })])).toBe(0);
  });

  test('несколько Каменных остаются все; стол только из Каменных возвращается той же ссылкой', () => {
    const s1 = stoneDie('die-s1', FACE_STONE, 'burning');
    const s2 = stoneDie('die-s2', FACE_B, 'electrified', 'char-b');
    const onlyStones = [s1, s2];
    expect(recordResetTable(onlyStones)).toBe(onlyStones); // без аллокации
    expect(recordResetTable([die('die-a', FACE_A), s1, s2])).toEqual([s1, s2]);
    const state = choiceState(onlyStones);
    expect(applyRecordReset(state)).toBe(state); // нечего сбрасывать — тот же state
  });
});

// ─── AC-3: конец боя очищает стол полностью (включая Каменный) ───

describe('classes-007 AC-3: конец боя очищает стол полностью; новый бой — чистый стол', () => {
  test('конец боя очищает стол полностью включая Каменный; зачарования всех костей сняты', () => {
    const table = [
      burning('die-a', FACE_A),
      enchanted('die-b', FACE_B, 'frozen'),
      stoneDie('die-stone', FACE_STONE, 'burning'),
    ];
    expect(battleEndClearTable(table)).toEqual([]);
    const ended = applyBattleEnd(choiceState(table));
    expect(ended.table).toEqual([]);
    expect(ended.table.some((d) => d.enchant !== null)).toBe(false);
    expect(ended.battle).toBeNull();
  });

  test('новый бой — чистый стол: BattleState создаётся заново, table пуст, заряды/knightFirstRoll сброшены', () => {
    const party = [character('char-a', 'mage', 0), character('char-b', 'knight', 0)];
    const state = choiceState([stoneDie('die-stone', FACE_STONE, 'burning'), burning('die-a', FACE_A)], { party });
    const ended = applyBattleEnd(state);
    expect(ended.table).toEqual([]);
    expect(ended.battle).toBeNull();
    // Новый бой создаётся оркестрацией (turn-machine): свежий BattleState + пустой стол.
    const newBattle: BattleState = { ...battle(), knightFirstRoll: initKnightFirstRoll(ended.party) };
    const next: RunState = { ...ended, battle: newBattle, phase: 'roll' };
    expect(next.table).toEqual([]); // чистый стол нового боя
    expect(next.battle!.charges.locksUsed).toBe(0); // заряды «раз за бой» сброшены
    expect(next.battle!.knightFirstRoll).toEqual({ 'char-b': true }); // первый бросок Рыцаря доступен
  });

  test('победа и гибель партии — одна очистка: стол пуст независимо от исхода (исход/фаза — оркестрация turn-machine-009)', () => {
    for (const phase of ['choice', 'lost'] as const) {
      const state = choiceState([stoneDie('die-stone', FACE_STONE, 'electrified'), burning('die-a', FACE_A)], { phase });
      const ended = applyBattleEnd(state);
      expect(ended.table).toEqual([]);
      expect(ended.battle).toBeNull();
      expect(ended.phase).toBe(phase); // смена фазы — оркестрация, не очистка
    }
  });

  test('applyBattleEnd: прочие ветки те же ссылки; уже пустой стол без боя — тот же state (без аллокации)', () => {
    const state = choiceState([stoneDie('die-stone', FACE_STONE, 'burning')]);
    const ended = applyBattleEnd(state);
    expect(ended).not.toBe(state);
    expect(ended.bank).toBe(state.bank);
    expect(ended.party).toBe(state.party);
    expect(ended.journal).toBe(state.journal);
    expect(ended.rng).toBe(state.rng);
    const clean = choiceState([], { battle: null });
    expect(applyBattleEnd(clean)).toBe(clean);
    expect(battleEndClearTable(clean.table)).toBe(clean.table); // тот же вход — та же ссылка
  });
});

// ─── AC-4: Поджигание после RECORD не тикает на сброшенном столе (R8) ───

describe('classes-007 AC-4: после RECORD горящих костей нет — тика старых горящих нет (R8)', () => {
  test('RECORD сбросил горящие кости → следующий бросок нового стола: тика старых горящих нет', () => {
    const party = [character('char-a', 'mage', 0)];
    const before = choiceState([burning('die-a', FACE_A), burning('die-b', FACE_B)]);
    expect(tickBurn(before.table, party, makeCtx()).total).toBe(FACE_A + FACE_B); // до сброса тикает
    const reset = applyRecordReset(before);
    expect(reset.table).toEqual([]);
    // Новый стол следующего броска (оркестрация turn-machine): без зачарований.
    const nextTable = [die('die-new-a', FACE_A), die('die-new-b', FACE_B)];
    expect(burnMagnitude(reset.table)).toBe(0);
    expect(tickBurn(reset.table, party, makeCtx()).total).toBe(0);
    expect(tickBurn(reset.table, party, makeCtx()).instances).toEqual([]);
    expect(burnMagnitude(nextTable)).toBe(0);
    expect(tickBurn(nextTable, party, makeCtx()).total).toBe(0); // старые горящие не тикают
  });

  test('RECORD с Каменным: горящие сброшены, тик только Каменного (не сброшен, E2)', () => {
    const party = [character('char-a', 'mage', 0)];
    const state = choiceState([burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'burning')]);
    const reset = applyRecordReset(state);
    expect(burnMagnitude(reset.table)).toBe(FACE_STONE);
    expect(tickBurn(reset.table, party, makeCtx()).total).toBe(FACE_STONE); // только Каменный
  });

  test('конец боя: стол пуст → тика нет даже если до боя были горящие (включая Каменный)', () => {
    const party = [character('char-a', 'mage', 0)];
    const state = choiceState([burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'burning')]);
    expect(tickBurn(state.table, party, makeCtx()).total).toBe(FACE_A + FACE_STONE);
    const ended = applyBattleEnd(state);
    expect(burnMagnitude(ended.table)).toBe(0);
    expect(tickBurn(ended.table, party, makeCtx()).total).toBe(0);
    expect(tickBurn(ended.table, party, makeCtx()).instances).toEqual([]);
  });
});

// ─── AC-5: явный переход, сериализуемость и replay ───

describe('classes-007 AC-5: явный переход и replay воспроизводит состояние зачарований', () => {
  test('reduce(RECORD) сбрасывает стол ЯВНЫМ переходом applyRecordReset (turn-machine-007), не побочной мутацией', () => {
    const table = [burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'burning')];
    const state = choiceState(table);
    const t = reduce(state, { type: 'RECORD' });
    expect(t.rejected).toBeNull();
    // turn-machine-007 реализован: обработчик RECORD вызывает явную функцию
    // перехода classes-007 (applyRecordReset) — результат сброса совпадает с
    // отдельным вызовом той же функции (не побочная мутация стола); входное
    // состояние не мутируется, Каменный остаётся тем же экземпляром (E2).
    expect(state.table).toBe(table);
    expect(t.state.table).toEqual(applyRecordReset(state).table);
    expect(t.state.table).toHaveLength(1);
    expect(t.state.table[0]).toBe(table[1]); // Каменный — та же ссылка (слот/грань/enchant)
    expect(t.state.phase).toBe('roll');
    const explicit = applyRecordReset(t.state);
    expect(explicit.table).toEqual([state.table[1]]); // Каменный остался (идемпотентно)
  });

  test('зачарования сериализуемы в состоянии до перехода (JSON round-trip полей DieInstance)', () => {
    const table = [
      burning('die-a', FACE_A),
      enchanted('die-b', FACE_B, 'frozen', 'char-b'),
      stoneDie('die-stone', FACE_STONE, 'electrified'),
    ];
    const state = choiceState(table);
    const roundTripped = JSON.parse(JSON.stringify(state)) as RunState;
    expect(roundTripped.table).toEqual(state.table);
    expect(roundTripped.table[0].enchant).toBe('burning');
    expect(roundTripped.table[1].enchantOwner).toBe('char-b');
    expect(roundTripped.table[2].enchant).toBe('electrified');
    // Переход на сериализованном состоянии даёт тот же результат (чистая функция).
    expect(applyRecordReset(roundTripped).table).toEqual(applyRecordReset(state).table);
    expect(applyBattleEnd(roundTripped).table).toEqual(applyBattleEnd(state).table);
  });

  test('replay воспроизводит состояние до перехода; явный переход детерминирован (хеш-цепочка журнала совпадает)', () => {
    // Foundation-достижимая запись: INIT_RUN + SET_AUTO_ROLLS (конвенция
    // replay_roundtrip/golden_run; переход altar→roll DEFERRED Core turn-machine).
    const actions: Action[] = [initAction(), { type: 'SET_AUTO_ROLLS', enabled: true }];
    const afterInit = accepted(blankState(), initAction());
    const record = serializeRun(afterInit, actions);
    const replayed = replay(record);
    expect(replayed.ok).toBe(true);
    const direct = accepted(accepted(blankState(), actions[0]), actions[1]);
    expect(replayed.final).toEqual(direct);
    expect(journalsEqual(replayed.final.journal, direct.journal)).toBe(true); // хеш-цепочка совпадает
    // Состояние зачарований до перехода сериализуемо; replay его воспроизводит,
    // явная функция перехода детерминированно применяется к воспроизведённому
    // состоянию (полный behavioral flow RECORD — turn-machine-007, см. SCOPE).
    const withTable: RunState = {
      ...replayed.final,
      phase: 'choice',
      battle: battle(),
      table: [burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'burning')],
    };
    const roundTripped = JSON.parse(JSON.stringify(withTable)) as RunState;
    expect(roundTripped.table).toEqual(withTable.table);
    const fromReplay = applyRecordReset(withTable);
    const fromJson = applyRecordReset(roundTripped);
    expect(fromReplay.table).toEqual(fromJson.table);
    expect(journalsEqual(fromReplay.journal, fromJson.journal)).toBe(true);
    const endA = applyBattleEnd(withTable);
    const endB = applyBattleEnd(roundTripped);
    expect(endA.table).toEqual(endB.table);
    expect(endA.battle).toBeNull();
    expect(journalsEqual(endA.journal, endB.journal)).toBe(true);
  });

  test('повторный вызов перехода на том же входе идентичен (детерминизм ADR-0002)', () => {
    const state = choiceState([burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'frozen')]);
    expect(applyRecordReset(state)).toEqual(applyRecordReset(state));
    expect(applyBattleEnd(state)).toEqual(applyBattleEnd(state));
    expect(recordResetTable(state.table)).toEqual(recordResetTable(state.table));
    expect(battleEndClearTable(state.table)).toEqual(battleEndClearTable(state.table));
  });
});

// ─── Чистота/иммутабельность (ADR-0002) ───

describe('classes-007: чистота/иммутабельность перехода (ADR-0002)', () => {
  test('переход не мутирует входное состояние (deep-frozen вход); повторный вызов идентичен', () => {
    const state = deepFreeze(choiceState([
      burning('die-a', FACE_A),
      enchanted('die-b', FACE_B, 'frozen'),
      stoneDie('die-stone', FACE_STONE, 'burning'),
    ]));
    const snapshot = JSON.stringify(state);
    const r1 = applyRecordReset(state);
    const r2 = applyRecordReset(state);
    expect(r1).toEqual(r2);
    const e1 = applyBattleEnd(state);
    const e2 = applyBattleEnd(state);
    expect(e1).toEqual(e2);
    expect(JSON.stringify(state)).toBe(snapshot); // вход не мутирован
    expect(state.table[0].enchant).toBe('burning');
    expect(state.table[2].enchant).toBe('burning'); // Каменный с зачарованием до перехода
    expect(state.battle).not.toBeNull();
  });

  test('результат перехода сериализуем (JSON round-trip RunState)', () => {
    const state = choiceState([burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'burning')]);
    const reset = applyRecordReset(state);
    const ended = applyBattleEnd(state);
    expect(JSON.parse(JSON.stringify(reset))).toEqual(reset);
    expect(JSON.parse(JSON.stringify(ended))).toEqual(ended);
  });
});

// ─── Изоляция/hardcode guard модуля (ADR-0001/0008) ───

describe('classes-007: enchant-transition.ts — изоляция engine и запрет хардкода (ADR-0001/0008)', () => {
  test('enchant-transition.ts — 0 нарушений изоляции engine (нет Math.random/Date.now/DOM/сторонних импортов)', () => {
    expect(scanIsolation(readFileSync(transitionPath, 'utf8'), 'classes/enchant-transition.ts')).toEqual([]);
  });

  test('enchant-transition.ts — 0 хардкода игровых значений (пустой стол — структурная константа)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanSource(readFileSync(transitionPath, 'utf8'), transitionReportPath, gameValues)).toEqual([]);
  });
});

// ─── Мутационные проверки чувствительности (os.tmpdir, откат rmSync) ───

describe('classes-007: мутационные проверки чувствительности (QA edge cases)', () => {
  test('мутация «Каменный удаляется при RECORD» → тест AC-2 (Каменный остаётся) падает; откат чист', async () => {
    const { mod, cleanup } = await loadTransitionMutant([
      {
        from: "if (table.every((d) => d.type === 'stone')) return table;",
        to: 'if (false) return table;',
      },
      {
        from: "return table.filter((d) => d.type === 'stone');",
        to: 'return EMPTY_TABLE;',
      },
    ]);
    try {
      const stone = stoneDie('die-stone', FACE_STONE, 'burning');
      const reset = mod.recordResetTable([burning('die-a', FACE_A), stone]);
      // Мутант сбрасывает Каменный — инвариант AC-2 (E2) нарушен.
      expect(reset).toEqual([]);
      expect(reset.find((d) => d.id === 'die-stone')).toBeUndefined();
    } finally {
      cleanup();
    }
    // Откат: реальный сброс сохраняет Каменный (AC-2 зелёный).
    const stone = stoneDie('die-stone', FACE_STONE, 'burning');
    expect(recordResetTable([burning('die-a', FACE_A), stone])).toEqual([stone]);
  });

  test('мутация «зачарования сохранены после сброса» → тест AC-1 (сброс с зачарованиями) падает; откат чист', async () => {
    const { mod, cleanup } = await loadTransitionMutant([
      {
        from: "return table.filter((d) => d.type === 'stone');",
        to: "return table.filter((d) => d.type === 'stone' || d.enchant !== null);",
      },
    ]);
    try {
      const hot = burning('die-a', FACE_A);
      const reset = mod.recordResetTable([hot, die('die-plain', FACE_B)]);
      // Мутант сохраняет зачарованную сброшенную кость — инвариант AC-1 нарушен.
      expect(reset.length).toBe(1);
      expect(reset[0].enchant).toBe('burning');
    } finally {
      cleanup();
    }
    // Откат: реальный сброс удаляет зачарованные кости (AC-1 зелёный).
    expect(recordResetTable([burning('die-a', FACE_A), die('die-plain', FACE_B)])).toEqual([]);
  });

  test('мутация «Каменный остаётся после боя» → тест AC-3 (полная очистка) падает; откат чист', async () => {
    const { mod, cleanup } = await loadTransitionMutant([
      {
        from: 'return table.length === EMPTY_TABLE.length ? table : EMPTY_TABLE;',
        to: "return table.filter((d) => d.type === 'stone');",
      },
    ]);
    try {
      const stone = stoneDie('die-stone', FACE_STONE, 'burning');
      const cleared = mod.battleEndClearTable([burning('die-a', FACE_A), stone]);
      // Мутант оставляет Каменный после боя — инвариант AC-3 нарушен.
      expect(cleared).toEqual([stone]);
      expect(cleared[0].enchant).toBe('burning'); // зачарование не снято
    } finally {
      cleanup();
    }
    // Откат: реальная очистка конца боя удаляет все кости (AC-3 зелёный).
    expect(battleEndClearTable([burning('die-a', FACE_A), stoneDie('die-stone', FACE_STONE, 'burning')])).toEqual([]);
  });

  test('мутация «тик на сброшенном столе» → тест AC-4 (горящих сброшены) падает; откат чист', async () => {
    // Мутант сброса: возвращает стол без изменений (горящие кости остаются на
    // «сброшенном» столе → tickBurn тикает старые горящие).
    const { mod, cleanup } = await loadTransitionMutant([
      {
        from: "return table.filter((d) => d.type === 'stone');",
        to: 'return table;',
      },
    ]);
    try {
      const party = [character('char-a', 'mage', 0)];
      const state = choiceState([burning('die-a', FACE_A), burning('die-b', FACE_B)]);
      const reset = mod.applyRecordReset(state);
      // Мутант не сбрасывает горящие — инвариант AC-4 (R8) нарушен.
      expect(tickBurn(reset.table, party, makeCtx()).total).toBe(FACE_A + FACE_B);
      expect(burnMagnitude(reset.table)).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
    // Откат: реальный сброс удаляет горящие, тика нет (AC-4 зелёный).
    const party = [character('char-a', 'mage', 0)];
    const state = choiceState([burning('die-a', FACE_A), burning('die-b', FACE_B)]);
    const reset = applyRecordReset(state);
    expect(tickBurn(reset.table, party, makeCtx()).total).toBe(0);
  });

  test('мутация «зачарование Каменного не сохраняется» → тест AC-2 (до переброса сохранено) падает; откат чист', async () => {
    const { mod, cleanup } = await loadTransitionMutant([
      {
        from: "if (table.every((d) => d.type === 'stone')) return table;",
        to: 'if (false) return table;',
      },
      {
        from: "return table.filter((d) => d.type === 'stone');",
        to: "return table.filter((d) => d.type === 'stone').map((d) => ({ ...d, enchant: null, enchantOwner: null }));",
      },
    ]);
    try {
      const stone = stoneDie('die-stone', FACE_STONE, 'burning');
      const reset = mod.recordResetTable([stone]);
      // Каменный остался, но зачарование сброшено — инвариант AC-2 нарушен.
      expect(reset.length).toBe(1);
      expect(reset[0].enchant).toBeNull();
      expect(reset[0].enchantOwner).toBeNull();
    } finally {
      cleanup();
    }
    // Откат: реальное зачарование Каменного сохраняется до переброса (AC-2 зелёный).
    const stone = stoneDie('die-stone', FACE_STONE, 'burning');
    const reset = recordResetTable([stone]);
    expect(reset[0]).toBe(stone);
    expect(reset[0].enchant).toBe('burning');
    expect(reset[0].enchantOwner).toBe('char-a');
  });
});
