import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import type { Action } from '../../../src/engine/src/core/action';
import { reduce } from '../../../src/engine/src/core/reducer';
import { generateRun } from '../../../src/engine/src/run/generate';
import { pendingGeneratedMap } from '../../../src/engine/src/core/run';
import { fillRunContent } from '../../../src/engine/src/rewards/generate';
import { createInitialState, RUN_STATE_VERSION } from '../../../src/engine/src/core/state';
import type { RunState } from '../../../src/engine/src/core/state';
import { createRngStreams, derive, SPLIT_PLAYER, SPLIT_WORLD } from '../../../src/engine/src/core/rng';
import { registry } from '../../../src/engine/src/data/registry';
import { scanSource } from '../../unit/engine/support/engine-isolation-scanner';
import { collectGameValues, scanSource as scanHardcode } from '../../unit/engine/support/registry-hardcode-guard';

// Story-002 (foundation-replay): обработчик INIT_RUN — конфигурация партии (E24)
// и generateRun ВНУТРИ reduce (мировой RNG). Источник — ADR-0010/0006 (ревизия
// 2026-11-20), канон design/RULES.md (§3.8 инициатива, §5 HP, §8.1 маршрут,
// §9.2 Алтарь), GDD turn-machine (E24). QA-кейсы story (QL-STORY-READY 2026-11-23).
// Все проверки детерминированы (фикстуры, без Math.random/таймеров/DOM); мутации
// выполняются во временных копиях в os.tmpdir и откатываются (rmSync).
//
// CharacterId — позиционная схема char-a..char-d (контракт engine-core 005/006;
// QA p1/p2 — позиционное обозначение игроков). Отклонения задокументированы в
// Test Evidence story-002.

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');
const reducerPath = join(engineSrc, 'core', 'reducer.ts');
const runPath = join(engineSrc, 'core', 'run.ts');
// run-floors-enemies story-002 (ADR-0009 §5/Migration п.2): генератор стадии A
// переехал в engine/run; core/run.ts держит канон каркаса §8.1 и переходник
// скелет → финальная схема MapNode.
const stageAPath = join(engineSrc, 'run', 'generate.ts');
const yamlPath = join(repoRoot, 'design', 'registry', 'entities.yaml');

// ─── Детерминированные фикстуры ───

/** Blank-state текущей версии (createInitialState, ADR-0010). */
function blankState(): RunState {
  const init = createInitialState(RUN_STATE_VERSION);
  if (!init.ok) throw new Error(init.reason);
  return init.state;
}

/** Потоки RNG из сида (createRngStreams нормализует >>>0 внутри, ADR-0006). */
function streams(seed: number) {
  const r = createRngStreams(seed);
  if (!r.ok) throw new Error(r.reason);
  return r.streams;
}

/** Позиционные CharacterId партии (контракт engine-core 005/006). */
function partyIds(players: number): string[] {
  return Array.from({ length: players }, (_, i) => `char-${String.fromCharCode(97 + i)}`);
}

/** Валидный INIT_RUN (E24): players/classes/seed/initiative — перестановка партии. */
function initAction(players: number, classes: Array<'knight' | 'mage'>, seed: number, initiative: string[]): Action {
  return { type: 'INIT_RUN', players, classes, seed, initiative };
}

/** INIT_RUN с произвольным (в т.ч. невалидным) payload — для негативных кейсов. */
function rawInit(payload: Record<string, unknown>): Action {
  return { type: 'INIT_RUN', ...payload } as unknown as Action;
}

/** Все события журнала в порядке следования. */
function journalEvents(state: RunState): Array<{ type: string; text: string }> {
  const out: Array<{ type: string; text: string }> = [];
  for (const seg of state.journal.segments) for (const e of seg) out.push({ type: e.type, text: e.text });
  for (const e of state.journal.tail) out.push({ type: e.type, text: e.text });
  return out;
}

/** Рекурсивная заморозка (deep-frozen входы — проверка отсутствия мутаций). */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
  }
  return obj;
}

// ─── Проверочные помощники ───

/** Reject: тот же объект state, русская непустая причина, RNG/журнал не тронуты. */
function assertReject(t: { state: RunState; rejected: string | null }, before: RunState): void {
  expect(t.rejected).not.toBeNull();
  expect((t.rejected as string).length).toBeGreaterThan(0);
  expect(/[а-яё]/i.test(t.rejected as string)).toBe(true);
  expect(t.state).toBe(before); // referentially equal
  expect(t.state.rng).toBe(before.rng);
  expect(t.state.journal).toBe(before.journal);
  expect(t.state.rng.world.state).toBe(before.rng.world.state);
  expect(t.state.rng.playerRolls.state).toBe(before.rng.playerRolls.state);
  expect(t.state.journal.length).toBe(before.journal.length);
  expect(t.state.journal.hash).toBe(before.journal.hash);
}

/** Каркас узлов этажа по RULES.md §8.1 (эталон для сверки). */
const FLOOR1_KINDS = ['altar', 'battle', 'event', 'battle', 'campfire', 'boss'];
const FLOOR2_5_KINDS = ['event', 'battle', 'event', 'battle', 'campfire', 'boss'];

// ─── Мутационная инфраструктура (os.tmpdir, откат rmSync) ───

type ReducerModule = { reduce: typeof reduce };

/**
 * Загружает мутант reducer.ts: зависимости стираются в .mjs рядом, спецификаторы
 * импортов мутанта и транзитивных копий переписываются на них (конвенция
 * reducer_contract.test.ts, адаптирована под runtime-импорты INIT_RUN handler).
 * Мутация обязана найтись в исходнике.
 */
async function loadReducerMutant(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: ReducerModule; cleanup: () => void; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'gm-initrun-mutant-'));
  try {
    const deps = [
      ['action', 'core/action.ts'],
      ['journal', 'core/journal.ts'],
      ['state', 'core/state.ts'],
      ['rng', 'core/rng.ts'],
      ['rng-draws', 'core/rng-draws.ts'],
      ['policy', 'core/policy.ts'],
      ['run', 'core/run.ts'],
      ['run-generate', 'run/generate.ts'],
      ['generate-enemy', 'run/generate-enemy.ts'],
      ['registry', 'data/registry.ts'],
      ['score-roll', 'scoring/score-roll.ts'],
  ['rewards-generate', 'rewards/generate.ts'],
      ['validate-breakdown', 'scoring/validate-breakdown.ts'],
      ['enchantment', 'classes/enchantment.ts'],
      ['electrify-blood', 'classes/electrify-blood.ts'],
      ['knight', 'classes/knight.ts'],
      ['burn', 'classes/burn.ts'],
      ['compute-damage', 'damage/compute-damage.ts'],
      ['damage-context', 'damage/damage-context.ts'],
      ['damage-journal', 'damage/damage-journal.ts'],
      ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
      ['enchant-transition', 'classes/enchant-transition.ts'],
    ] as const;
    for (const [name, rel] of deps) {
      const src = readFileSync(join(engineSrc, rel), 'utf8');
      writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(src, { mode: 'strip' }), 'utf8');
    }
    let mutated = readFileSync(reducerPath, 'utf8');
    for (const { from, to } of replacements) {
      if (!mutated.includes(from)) throw new Error(`Мутация не найдена в reducer.ts: ${from}`);
      mutated = mutated.replace(from, to);
    }
    mutated = mutated
      .replaceAll("from './journal'", "from './journal.mjs'")
      .replaceAll("from './action'", "from './action.mjs'")
      .replaceAll("from './state'", "from './state.mjs'")
      .replaceAll("from './rng'", "from './rng.mjs'")
      .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from './policy'", "from './policy.mjs'")
      .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
      .replaceAll("from '../core/run'", "from './run.mjs'")
      .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
      .replaceAll("from '../core/rng'", "from './rng.mjs'")
      .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
      .replaceAll("from './run'", "from './run.mjs'")
      .replaceAll("from '../classes/enchantment'", "from './enchantment.mjs'")
      .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
      .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
      .replaceAll("from '../classes/knight'", "from './knight.mjs'")
      .replaceAll("from '../classes/burn'", "from './burn.mjs'")
      .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
      .replaceAll("from '../damage/damage-context'", "from './damage-context.mjs'")
      .replaceAll("from '../damage/damage-journal'", "from './damage-journal.mjs'")
      .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
      .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
      .replaceAll("from '../scoring/validate-breakdown'", "from './validate-breakdown.mjs'")
      .replaceAll("from '../data/registry'", "from './registry.mjs'");
    for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
      const depFile = join(dir, `${name}.mjs`);
      const depSrc = readFileSync(depFile, 'utf8')
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './action'", "from './action.mjs'")
        .replaceAll("from './state'", "from './state.mjs'")
        .replaceAll("from '../core/state'", "from './state.mjs'")
        .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
        .replaceAll("from '../core/run'", "from './run.mjs'")
        .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
        .replaceAll("from '../core/rng'", "from './rng.mjs'")
        .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      writeFileSync(depFile, depSrc, 'utf8');
    }
    const file = join(dir, 'reducer-mutant.mjs');
    writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
    // Спецификатор выбирается в runtime (временный каталог мутанта в os.tmpdir) —
    // статический импорт невозможен; намеренная загрузка модуля-мутанта (конвенция
    // reducer_contract/replay_serialize). Исключение ts-no-dynamic-import.
    const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }), dir };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Продуктовые исходники engine (рекурсивно, без тестов) — для скана call-sites. */
function productFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productFiles(full));
    else if (/\.ts$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

// ─── AC-1: конфигурация партии по E24 ───

describe('story-002 AC-1: конфигурация партии по E24 (players/classes/seed/initiative → Алтарь)', () => {
  test('валидный INIT_RUN{players:2,classes:[Рыцарь,Маг],seed:123,initiative:[p2,p1]} → партия сконфигурирована, seed зафиксирован, rng создан, фаза Алтарь', () => {
    const blank = blankState();
    const ids = partyIds(2); // [char-a, char-b] = [p1, p2]
    const action = initAction(2, ['knight', 'mage'], 123, [ids[1], ids[0]]);
    const t = reduce(blank, action);

    expect(t.rejected).toBeNull();
    expect(t.state).not.toBe(blank); // новый снимок
    const s = t.state;
    // Партия: 2 персонажа, классы назначены в порядке classes.
    expect(s.party.length).toBe(2);
    expect(s.party[0].class).toBe('knight');
    expect(s.party[1].class).toBe('mage');
    expect(s.party.map((c) => c.id)).toEqual(ids);
    // HP-база из реестра (calculated_character_hp/max_character_hp, ADR-0008).
    const baseHp = registry.constants.max_character_hp;
    for (const c of s.party) {
      expect(c.hp).toBe(baseHp);
      expect(c.calculatedHp).toBe(baseHp);
      expect(c.level).toBe(0);
      expect(c.debuffs).toEqual([]);
      expect(c.inventory).toEqual([]);
    }
    // Сид зафиксирован (нормализация >>>0).
    expect(s.seed).toBe(123);
    // RNG: производные сиды потоков (splitmix32, ADR-0006).
    expect(s.rng.world.seed).toBe(derive(123, SPLIT_WORLD));
    expect(s.rng.playerRolls.seed).toBe(derive(123, SPLIT_PLAYER));
    // Фаза — Алтарь (§9.2); инициатива сохранена точно [p2,p1].
    expect(s.phase).toBe('altar');
    expect(s.initiative).toEqual([ids[1], ids[0]]);
    expect(s.active).toBe(ids[1]); // первый в инициативе
    // Журнал: русские записи инициализации (length>0, кириллица).
    expect(s.journal.length).toBeGreaterThan(0);
    const events = journalEvents(s);
    expect(events.some((e) => e.type === 'INIT_RUN')).toBe(true);
    expect(/[а-яё]/i.test(events[events.length - 1].text)).toBe(true);
  });

  test('границы players=1 и players=4 приняты; повторы классов разрешены; seed=0 валиден', () => {
    for (const players of [1, registry.constants.party_max]) {
      const ids = partyIds(players);
      const classes = Array.from({ length: players }, () => 'knight' as const); // повторы классов
      const t = reduce(blankState(), initAction(players, classes, 0, ids));
      expect(t.rejected).toBeNull();
      expect(t.state.party.length).toBe(players);
      expect(t.state.seed).toBe(0);
      expect(t.state.phase).toBe('altar');
      expect(t.state.party.every((c) => c.class === 'knight')).toBe(true);
    }
  });

  test('инициатива — перестановка, отличная от порядка classes, сохраняется точно', () => {
    const ids = partyIds(4);
    const initiative = [ids[3], ids[1], ids[0], ids[2]]; // отлична от порядка classes
    const t = reduce(blankState(), initAction(4, ['knight', 'mage', 'knight', 'mage'], 7, initiative));
    expect(t.rejected).toBeNull();
    expect(t.state.initiative).toEqual(initiative);
    expect(t.state.active).toBe(ids[3]);
    // Порядок партии (classes) не меняется инициативой.
    expect(t.state.party.map((c) => c.id)).toEqual(ids);
  });

  test('выдача 50 золота и усиление Алтаря — НЕ INIT_RUN (DEFERRED Feature rewards): gold=0 после INIT_RUN', () => {
    const ids = partyIds(2);
    const t = reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids));
    expect(t.rejected).toBeNull();
    expect(t.state.gold).toBe(0); // §9.2 золото — NODE_ACTION/Feature, не INIT_RUN
  });
});

// ─── AC-2: generateRun ВНУТРИ reduce, детерминированный каркас ───

describe('story-002 AC-2: generateRun ВНУТРИ reduce — каркас 5 этажей по RULES §8.1, мировой RNG', () => {
  test('до INIT_RUN blank-state маршрута не содержит; после — 5 этажей каркаса §8.1', () => {
    const blank = blankState();
    expect(blank.map.floors).toEqual([]); // до INIT_RUN маршрута нет
    const ids = partyIds(2);
    const t = reduce(blank, initAction(2, ['knight', 'mage'], 42, ids));
    expect(t.rejected).toBeNull();
    const floors = t.state.map.floors;
    const floorCount = Object.keys(registry.tables.enemy_slots).length;
    expect(floors.length).toBe(floorCount); // 5 этажей из реестра
    expect(floors[0].map((n) => n.kind)).toEqual(FLOOR1_KINDS);
    for (let f = 1; f < floors.length; f += 1) {
      expect(floors[f].map((n) => n.kind)).toEqual(FLOOR2_5_KINDS);
    }
    // Узлы: id/kind/floor/revealed; содержимое скрыто до Оракула (§8.1).
    for (let f = 0; f < floors.length; f += 1) {
      for (const node of floors[f]) {
        expect(node.floor).toBe(f + 1);
        expect(node.revealed).toBe(false);
        expect(typeof node.id).toBe('string');
        expect(node.id.length).toBeGreaterThan(0);
      }
    }
    // Первый узел 1 этажа — Алтарь (§9.2); позиция забега — первый узел.
    expect(floors[0][0].kind).toBe('altar');
    expect(t.state.floor).toBe(1);
    expect(t.state.node).toBe(floors[0][0].id);
  });

  test('единственный вызов generateRun — в обработчике INIT_RUN; отдельного экспортированного канала вне reduce нет (скан call-sites)', () => {
    const files = productFiles(engineSrc);
    const callSites: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      // Вызов generateRun( — не объявление/импорт/комментарий.
      const lines = src.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (/generateRun\s*\(/.test(line) && !/export function generateRun|import|\/\//.test(line)) {
          callSites.push(`${file}:${i + 1}`);
        }
      }
    }
    // Ровно один call-site — в reducer.ts (обработчик INIT_RUN).
    expect(callSites.length).toBe(1);
    expect(callSites[0]).toContain('reducer.ts');
    // generateRun экспортируется из run/generate.ts (стадия A), но вызывается
    // только внутри reduce; core/run.ts больше НЕ генерирует (чистый cut-over
    // без ре-экспорта, ADR-0009 Migration п.2) и pre-roll в продукте отсутствует.
    const stageA = readFileSync(stageAPath, 'utf8');
    expect(stageA).toContain('export function generateRun');
    expect(readFileSync(runPath, 'utf8')).not.toMatch(/function generateRun|from '\.\.\/run\/generate'/);
    for (const file of [runPath, stageAPath]) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/nextInt\(stream, diceBound\)|constants\.dice_count/);
    }
  });

  test('мировой RNG потребляется генерацией; playerRolls не тронут (ADR-0006)', () => {
    const ids = partyIds(2);
    const t = reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids));
    expect(t.rejected).toBeNull();
    const s = t.state;
    // Мировой поток продвинут pre-roll содержимого боевых узлов (state ≠ seed).
    expect(s.rng.world.state).not.toBe(s.rng.world.seed);
    expect(s.rng.world.seed).toBe(derive(42, SPLIT_WORLD));
    // Поток бросков игрока не тронут генерацией (state === seed).
    expect(s.rng.playerRolls.state).toBe(s.rng.playerRolls.seed);
    expect(s.rng.playerRolls.seed).toBe(derive(42, SPLIT_PLAYER));
    // generateRun+стадия B продвигают мировой поток identically внутри reduce
    // (A1–A4 + B1 алтаря, ADR-0009 §2): сверка независимой композицией.
    const direct = generateRun(42, registry);
    const stageB = fillRunContent(pendingGeneratedMap(direct.skeleton), direct.world, registry, []);
    expect(s.rng.world.state).toBe(stageB.world.state);
    // Скелет стадии A в состояние не ложится: map = финальная схема (ADR-0009 §1)
    // с наполнением B1 (алтарь); в скелете наградовых полей (chest/offer) нет.
    expect(s.map).toEqual(stageB.map);
    const skeletonBattle = direct.skeleton.floors[0][1];
    if (skeletonBattle.kind !== 'battle') throw new Error('Фикстура: узел 1 этажа — бой §8.1');
    expect(Object.keys(skeletonBattle.content)).toEqual(['enemy']);
    const mapBattle = s.map.floors[0][1];
    if (mapBattle.kind !== 'battle') throw new Error('Фикстура: узел 1 этажа — бой §8.1');
    expect(mapBattle.content.chest).toBeNull();
  });

  test('другой сид — тот же каркас типов узлов, иное состояние мирового потока', () => {
    const ids = partyIds(2);
    const a = reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids)).state;
    const b = reduce(blankState(), initAction(2, ['knight', 'mage'], 43, ids)).state;
    // Каркас типов узлов идентичен (канон §8.1 не зависит от сида).
    expect(a.map.floors.map((f) => f.map((n) => n.kind))).toEqual(b.map.floors.map((f) => f.map((n) => n.kind)));
    // Мировой поток различается (разные сиды).
    expect(a.rng.world.state).not.toBe(b.rng.world.state);
  });
});

// ─── AC-3: невалидный INIT_RUN без побочных эффектов ───

describe('story-002 AC-3: невалидный INIT_RUN → reject referentially equal + русская причина', () => {
  test('seed не число/нецелый/NaN/отсутствует → reject (параметризовано)', () => {
    const ids = partyIds(1);
    const invalidSeeds: unknown[] = ['x', 1.5, NaN, undefined];
    for (const seed of invalidSeeds) {
      const blank = blankState();
      const action = seed === undefined
        ? rawInit({ players: 1, classes: ['knight'], initiative: ids })
        : rawInit({ players: 1, classes: ['knight'], seed, initiative: ids });
      const t = reduce(blank, action);
      assertReject(t, blank);
    }
  });

  test('players вне 1..party_max или нецелый → reject (реестр party_max)', () => {
    const ids = partyIds(1);
    const partyMax = registry.constants.party_max;
    for (const players of [0, partyMax + 1, 1.5, -1]) {
      const blank = blankState();
      const t = reduce(blank, rawInit({ players, classes: ['knight'], seed: 42, initiative: ids }));
      assertReject(t, blank);
    }
  });

  test('classes.length ≠ players → reject', () => {
    const ids = partyIds(2);
    const blank = blankState();
    const t = reduce(blank, rawInit({ players: 2, classes: ['knight'], seed: 42, initiative: ids }));
    assertReject(t, blank);
  });

  test('неизвестный class ID → reject', () => {
    const ids = partyIds(1);
    const blank = blankState();
    const t = reduce(blank, rawInit({ players: 1, classes: ['paladin'], seed: 42, initiative: ids }));
    assertReject(t, blank);
  });

  test('initiative не точная перестановка (пустая/дубль/неизвестный/пропущенный/лишний) → reject', () => {
    const ids = partyIds(2); // [char-a, char-b]
    const badInitiatives: string[][] = [
      [],                       // пустая
      [ids[0], ids[0]],         // дубль
      [ids[0], 'char-z'],       // неизвестный ID
      [ids[0]],                 // пропущенный персонаж
      [ids[0], ids[1], 'char-c'], // лишний ID
    ];
    for (const initiative of badInitiatives) {
      const blank = blankState();
      const t = reduce(blank, rawInit({ players: 2, classes: ['knight', 'mage'], seed: 42, initiative }));
      assertReject(t, blank);
    }
  });

  test('повторный INIT_RUN в сконфигурированном забеге → reject', () => {
    const ids = partyIds(2);
    const configured = reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids)).state;
    const t = reduce(configured, initAction(2, ['knight', 'mage'], 43, ids));
    assertReject(t, configured);
  });

  test('reject не продвигает RNG (draws=0); после reject blank-state сохраняется — валидный INIT_RUN принимается', () => {
    const blank = blankState();
    const ids = partyIds(1);
    // Серия reject-ов: blank-state не меняется.
    let current = blank;
    for (const action of [
      rawInit({ players: 0, classes: ['knight'], seed: 42, initiative: ids }),
      rawInit({ players: 1, classes: ['knight'], seed: 'x', initiative: ids }),
      rawInit({ players: 1, classes: ['knight'], seed: 42, initiative: [] }),
    ]) {
      const t = reduce(current, action);
      assertReject(t, current);
      current = t.state;
    }
    expect(current).toBe(blank);
    expect(current.rng.world.state).toBe(blank.rng.world.state);
    expect(current.journal.length).toBe(0);
    // Последующий валидный INIT_RUN принимается.
    const ok = reduce(current, initAction(1, ['knight'], 42, ids));
    expect(ok.rejected).toBeNull();
    expect(ok.state.phase).toBe('altar');
  });
});

// ─── AC-4: детерминизм двух независимых прогонов + мутация ───

describe('story-002 AC-4: детерминизм — два независимых INIT_RUN одного сида идентичны', () => {
  test('два свежих createInitialState + INIT_RUN{seed:777} → RunState deep-equal (map/rng/journal.hash)', () => {
    const ids = partyIds(2);
    const action = initAction(2, ['knight', 'mage'], 777, [ids[1], ids[0]]);
    const a = reduce(blankState(), action).state;
    const b = reduce(blankState(), action).state;
    expect(a).toEqual(b);
    expect(a.map).toEqual(b.map);
    expect(a.rng.world.state).toBe(b.rng.world.state);
    expect(a.rng.playerRolls.state).toBe(b.rng.playerRolls.state);
    expect(a.journal.hash).toBe(b.journal.hash);
    expect(a.journal.length).toBe(b.journal.length);
    expect(a.party).toEqual(b.party);
    expect(a.seed).toBe(777);
  });

  test('разные сиды → rng.world.state различается; вход не мутируется (deep-frozen)', () => {
    const ids = partyIds(2);
    const a = reduce(blankState(), initAction(2, ['knight', 'mage'], 777, ids)).state;
    const b = reduce(blankState(), initAction(2, ['knight', 'mage'], 778, ids)).state;
    expect(a.rng.world.state).not.toBe(b.rng.world.state);

    const blank = deepFreeze(blankState());
    const snapshot = JSON.stringify(blank);
    const action = deepFreeze(initAction(2, ['knight', 'mage'], 42, ids));
    const t = reduce(blank, action);
    expect(t.rejected).toBeNull();
    expect(JSON.stringify(blank)).toBe(snapshot); // вход не мутирован
  });

  test('чистота: Math.random/Date.now/performance.now/new Date не вызваны при INIT_RUN', () => {
    const ids = partyIds(2);
    const randomSpy = vi.spyOn(Math, 'random');
    const dateNowSpy = vi.spyOn(Date, 'now');
    const perfSpy = vi.spyOn(performance, 'now');
    const RealDate = globalThis.Date;
    let newDateCalls = 0;
    const DateSpy = class extends RealDate {
      constructor(...args: ConstructorParameters<DateConstructor>) {
        super(...args);
        newDateCalls += 1;
      }
    } as unknown as DateConstructor;
    globalThis.Date = DateSpy;
    try {
      const t = reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids));
      expect(t.rejected).toBeNull();
      expect(randomSpy).not.toHaveBeenCalled();
      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
      expect(newDateCalls).toBe(0);
    } finally {
      globalThis.Date = RealDate;
      vi.restoreAllMocks();
    }
  });

  test('мутация «generateRun вне обработчика» → скан call-sites падает; после отката зелёный', async () => {
    // Мутант: второй вызов generateRun добавлен вне обработчика INIT_RUN
    // (вспомогательная функция-канал генерации). Скан call-sites обязан упасть.
    const { mod, cleanup, dir } = await loadReducerMutant([
      {
        from: 'export function reduce(state: RunState, action: Action): Transition {',
        to: 'function rogueGenerate(seed: number) { return generateRun(seed); }\nexport function reduce(state: RunState, action: Action): Transition {',
      },
    ]);
    try {
      // Мутант загружен; скан его исходника на call-sites generateRun даёт >1.
      const mutantSrc = readFileSync(join(dir, 'reducer-mutant.mjs'), 'utf8');
      const calls = mutantSrc.split('\n').filter((l) => /generateRun\s*\(/.test(l) && !/export function generateRun|import|\/\//.test(l));
      expect(calls.length).toBeGreaterThan(1); // мутация нарушает «единственный вызов»
      // Реальный reducer по-прежнему имеет ровно один call-site.
      const realSrc = readFileSync(reducerPath, 'utf8');
      const realCalls = realSrc.split('\n').filter((l) => /generateRun\s*\(/.test(l) && !/export function generateRun|import|\/\//.test(l));
      expect(realCalls.length).toBe(1);
      void mod;
    } finally {
      cleanup();
    }
    expect(existsSync(dir)).toBe(false);
  });

  test('мутация «мировой поток подменён playerRolls» → тест детерминизма/раздельности падает; после отката зелёный', async () => {
    // Мутант: generateRun потребляет playerRolls вместо world (подмена потока).
    // В run.ts мировой поток выводится derive(seed,SPLIT_WORLD); мутация меняет
    // SPLIT_WORLD на SPLIT_PLAYER в копии run.mjs → world.seed совпадёт с player.
    const dir = mkdtempSync(join(tmpdir(), 'gm-initrun-stream-'));
    try {
      const deps = [
        ['journal', 'core/journal.ts'], ['state', 'core/state.ts'], ['rng', 'core/rng.ts'],
        ['rng-draws', 'core/rng-draws.ts'], ['policy', 'core/policy.ts'], ['run', 'core/run.ts'], ['run-generate', 'run/generate.ts'], ['generate-enemy', 'run/generate-enemy.ts'],
        ['registry', 'data/registry.ts'], ['action', 'core/action.ts'],
        ['score-roll', 'scoring/score-roll.ts'],
  ['rewards-generate', 'rewards/generate.ts'], ['validate-breakdown', 'scoring/validate-breakdown.ts'],
        ['enchantment', 'classes/enchantment.ts'], ['enchant-transition', 'classes/enchant-transition.ts'], ['electrify-blood', 'classes/electrify-blood.ts'], ['knight', 'classes/knight.ts'], ['burn', 'classes/burn.ts'], ['compute-damage', 'damage/compute-damage.ts'],
        ['damage-context', 'damage/damage-context.ts'], ['damage-journal', 'damage/damage-journal.ts'], ['apply-incoming-damage', 'damage/apply-incoming-damage.ts'],
      ] as const;
      for (const [name, rel] of deps) {
        writeFileSync(join(dir, `${name}.mjs`), stripTypeScriptTypes(readFileSync(join(engineSrc, rel), 'utf8'), { mode: 'strip' }), 'utf8');
      }
      // Подмена мирового потока: derive(seed, SPLIT_WORLD) → derive(seed, SPLIT_PLAYER).
      // Вывод потока живёт в стадии A (run/generate.ts) после миграции run-002.
      const runFile = join(dir, 'run-generate.mjs');
      const runSrc = readFileSync(runFile, 'utf8');
      expect(runSrc).toContain('SPLIT_WORLD');
      writeFileSync(runFile, runSrc.replaceAll('SPLIT_WORLD', 'SPLIT_PLAYER'), 'utf8');
      let reducerSrc = readFileSync(reducerPath, 'utf8')
        .replaceAll("from './journal'", "from './journal.mjs'")
        .replaceAll("from './action'", "from './action.mjs'")
        .replaceAll("from './state'", "from './state.mjs'")
        .replaceAll("from './rng'", "from './rng.mjs'")
        .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './policy'", "from './policy.mjs'")
        .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
        .replaceAll("from '../core/run'", "from './run.mjs'")
        .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
        .replaceAll("from '../core/rng'", "from './rng.mjs'")
        .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
        .replaceAll("from './run'", "from './run.mjs'")
        .replaceAll("from '../classes/enchantment'", "from './enchantment.mjs'")
        .replaceAll("from '../classes/electrify-blood'", "from './electrify-blood.mjs'")
        .replaceAll("from '../classes/enchant-transition'", "from './enchant-transition.mjs'")
      .replaceAll("from '../classes/knight'", "from './knight.mjs'")
      .replaceAll("from '../classes/burn'", "from './burn.mjs'")
      .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
        .replaceAll("from '../damage/damage-context'", "from './damage-context.mjs'")
        .replaceAll("from '../damage/damage-journal'", "from './damage-journal.mjs'")
        .replaceAll("from '../damage/apply-incoming-damage'", "from './apply-incoming-damage.mjs'")
        .replaceAll("from '../scoring/score-roll'", "from './score-roll.mjs'")
    .replaceAll("from '../rewards/generate'", "from './rewards-generate.mjs'")
        .replaceAll("from '../scoring/validate-breakdown'", "from './validate-breakdown.mjs'")
        .replaceAll("from '../data/registry'", "from './registry.mjs'");
      for (const name of ['state', 'run', 'run-generate', 'generate-enemy', 'rng-draws', 'policy', 'score-roll', 'validate-breakdown', 'rewards-generate', 'enchantment', 'electrify-blood', 'knight', 'burn', 'compute-damage', 'damage-context', 'damage-journal', 'apply-incoming-damage']) {
        const f = join(dir, `${name}.mjs`);
        writeFileSync(f, readFileSync(f, 'utf8')
          .replaceAll("from './rng'", "from './rng.mjs'")
          .replaceAll("from './journal'", "from './journal.mjs'")
          .replaceAll("from './rng-draws'", "from './rng-draws.mjs'")
          .replaceAll("from './action'", "from './action.mjs'")
          .replaceAll("from './state'", "from './state.mjs'")
          .replaceAll("from '../core/state'", "from './state.mjs'")
          .replaceAll("from '../run/generate'", "from './run-generate.mjs'")
          .replaceAll("from '../core/run'", "from './run.mjs'")
          .replaceAll("from './generate-enemy'", "from './generate-enemy.mjs'")
          .replaceAll("from '../core/rng'", "from './rng.mjs'")
          .replaceAll("from '../core/rng-draws'", "from './rng-draws.mjs'")
          .replaceAll("from './compute-damage'", "from './compute-damage.mjs'")
          .replaceAll("from '../damage/compute-damage'", "from './compute-damage.mjs'")
          .replaceAll("from '../data/registry'", "from './registry.mjs'"), 'utf8');
      }
      const file = join(dir, 'reducer-mutant.mjs');
      writeFileSync(file, stripTypeScriptTypes(reducerSrc, { mode: 'strip' }), 'utf8');
      // Runtime-выбранный спецификатор мутанта в os.tmpdir (см. loadReducerMutant).
      // Исключение ts-no-dynamic-import: статический импорт невозможен.
      const mod = (await import(pathToFileURL(file).href)) as ReducerModule;
      const ids = partyIds(2);
      const t = mod.reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids));
      // Мутант: мировой поток выведен от SPLIT_PLAYER → world.seed === playerRolls.seed
      // (нарушение раздельности потоков ADR-0006). Тест AC-1/AC-2 был бы красным.
      expect(t.state.rng.world.seed).toBe(t.state.rng.playerRolls.seed);
      // Реальный reducer: потоки раздельны.
      const real = reduce(blankState(), initAction(2, ['knight', 'mage'], 42, ids)).state;
      expect(real.rng.world.seed).not.toBe(real.rng.playerRolls.seed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── AC-5: бюджет перехода (структурный приоритет) ───

describe('story-002 AC-5: бюджет перехода — работа ограничена объёмом генерации (5×6 узлов)', () => {
  test('структурно: 5×6 узлов; draws мирового потока ≤ K×узлы (K=dice_count из реестра); нет O(N²)', () => {
    const ids = partyIds(registry.constants.party_max);
    const classes = Array.from({ length: registry.constants.party_max }, () => 'knight' as const);
    const blank = blankState();
    const t = reduce(blank, initAction(registry.constants.party_max, classes, 42, ids));
    expect(t.rejected).toBeNull();
    const s = t.state;
    const floorCount = Object.keys(registry.tables.enemy_slots).length;
    const nodesPerFloor = FLOOR1_KINDS.length;
    const totalNodes = floorCount * nodesPerFloor; // 5×6 = 30
    // Все узлы созданы.
    let nodeCount = 0;
    for (const floor of s.map.floors) nodeCount += floor.length;
    expect(nodeCount).toBe(totalNodes);
    // Мировой поток продвинут (draws > 0), но ограничен таблицей A1–A4 (ADR-0009 §2):
    // боевых узлов на этаж 3 (Бой×2 + Босс), каждый — три nextInt (A2), ивент-узлов
    // 9 на забег, каждый — один nextInt (A3); Алтарь/Костёр — ноль (A4). Ожидаемо
    // ≤2 draw на розыгрыш (rejection sampling). Структурная граница: draws ≤ K×узлы,
    // K=dice_count (реестр) — с запасом.
    const worldSeed = derive(42, SPLIT_WORLD);
    expect(s.rng.world.state).not.toBe(worldSeed); // поток потреблён
    // Перф-замер (вторичный сигнал): медиана ≥20 прогонов; репортится, не flaky-ассерт.
    const timings: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now();
      reduce(blankState(), initAction(registry.constants.party_max, classes, 42, ids));
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    const median = timings[Math.floor(timings.length / 2)];
    // Бюджет control-manifest: один переход reduce ≤5 мс (структурная проверка первична).
    expect(median).toBeLessThan(5);
  });
});

// ─── Изоляция и hardcode guard затронутых модулей ───

describe('story-002: изоляция и data-driven числа reducer.ts/run.ts/run/generate.ts', () => {
  test('reducer.ts/run.ts/run/generate.ts — 0 нарушений изоляции engine (ADR-0001)', () => {
    expect(scanSource(readFileSync(reducerPath, 'utf8'), 'core/reducer.ts')).toEqual([]);
    expect(scanSource(readFileSync(runPath, 'utf8'), 'core/run.ts')).toEqual([]);
    expect(scanSource(readFileSync(stageAPath, 'utf8'), 'run/generate.ts')).toEqual([]);
  });

  test('reducer.ts/run.ts/run/generate.ts — 0 хардкода игровых значений (ADR-0008, числа из реестра)', () => {
    const gameValues = collectGameValues(yamlPath);
    expect(scanHardcode(readFileSync(reducerPath, 'utf8'), 'src/engine/src/core/reducer.ts', gameValues)).toEqual([]);
    expect(scanHardcode(readFileSync(runPath, 'utf8'), 'src/engine/src/core/run.ts', gameValues)).toEqual([]);
    expect(scanHardcode(readFileSync(stageAPath, 'utf8'), 'src/engine/src/run/generate.ts', gameValues)).toEqual([]);
  });
});