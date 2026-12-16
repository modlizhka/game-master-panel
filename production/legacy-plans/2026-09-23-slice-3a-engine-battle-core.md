# Срез 3a: Движок боя — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Построить в `packages/engine` полную машину боя: состояние забега, замкнутый union действий, чистый reducer с машиной хода (обязательства, Дубль, точка выбора, сгорание, подтверждение хода), расчёт урона с множителями прокачки, бой с атакой врага и смертью партии, детерминированную генерацию врага. Без UI.

**Architecture:** Всё состояние — один сериализуемый `RunState`. Reducer `(state, action) → { state, events, rejected }` чистый; вся случайность из `state.rngState` через `createRng`. Классификация стола (`classify`) — чистая функция, которой пользуются и reducer, и (в срезе 3b) UI.

**Tech Stack:** TypeScript 5 strict, Vitest 5. Никаких зависимостей в `packages/engine`.

**Канон:** `docs/RULES.md` §3 (ход), §4 (урон), §5 (смерть), §6.1 (Рыцарь), §7 (прокачка), §8.2–8.3 (враги).

**Явные границы среза 3a:** нет зачарований Мага и прокачки Рыцаря выше уровня 0 (срез 5), нет артефактов/расходников/спецкубиков (срез 7), нет карты этажей и наград (срез 4), нет UI, персиста и undo (срезы 3b/8). Рыцарь реализован только как «первый бросок в бою» (уровень 0).

---

## Структура файлов

```
packages/engine/src/
├─ types/run.ts          # Character, Enemy, TableState, BattleState, RunState, Action-типы, TableStatus
├─ rules/table.ts        # emptyTable, classify, rollDice, setFaces — работа со столом
├─ rules/damage.ts       # computeDamage — фиксированный порядок множителей
├─ rules/combat.ts       # enemyAttackDamage, spikedDamage, healUndead
├─ gen/enemy.ts          # таблицы HP по этажам, makeEnemy
├─ reducer.ts            # reduce(state, action)
└─ index.ts              # публичный экспорт (дополняется)
packages/engine/test/
├─ table.test.ts
├─ damage.test.ts
├─ combat.test.ts
├─ enemy.test.ts
└─ reducer.test.ts
```

---

### Task 1: Типы забега и боя

**Files:**

- Create: `packages/engine/src/types/run.ts`

Тестов нет: типы проверяются всеми последующими тестами.

- [ ] **Step 1: Создать `packages/engine/src/types/run.ts`**

```ts
import type { UpgradeLevel } from '../dice/points';
import type { ComboInstance, ComboKey, Face } from '../dice/types';

export type CharacterId = string;
export type CharacterClass = 'knight' | 'mage';
export type Floor = 1 | 2 | 3 | 4 | 5;
export type BattleSlot = 1 | 2 | 3;

export type Character = {
  id: CharacterId;
  name: string;
  klass: CharacterClass;
  hp: number;
  maxHp: number;
  alive: boolean;
};

export type MonsterKind = 'skeleton' | 'zombie' | 'wolf' | 'bear' | 'bandit' | 'goblin';
export type VariantKind = 'blazing' | 'frozen' | 'spiked' | 'armored' | 'ghostly' | 'beaten';
export type LocationKind = 'volcano' | 'iceberg' | 'swamp' | 'hauntedHouse' | 'clearing' | 'desert';

/** Нежить по RULES.md §8.3: только Скелет и Зомби. */
export const UNDEAD_MONSTERS: readonly MonsterKind[] = ['skeleton', 'zombie'];

export type Enemy = {
  monster: MonsterKind;
  variant: VariantKind;
  location: LocationKind;
  hp: number;
  maxHp: number;
  /** число д6 базовой атаки по таблице этажа */
  damageDice: number;
  isUndead: boolean;
};

export type DieOnTable = {
  id: string;
  face: Face | null;
  scoring: boolean;
};

export type TableState = {
  dice: DieOnTable[];
  /** общий банк партии, одна куча */
  bank: number;
  /** закреплённая несгораемая часть */
  locked: number;
  /** сколько закреплений осталось в этом бою: 1, с Карандашом 2 */
  locksAvailable: number;
  /** из чего собран банк — нужно для множителей прокачки */
  breakdown: ComboInstance[];
};

export type BattleState = {
  enemy: Enemy;
  slot: BattleSlot;
  /** номер броска в текущем бою, для Рыцаря */
  rollsInBattle: number;
  phase: 'playerTurn' | 'won' | 'lost';
};

export type RunPhase = 'setup' | 'noBattle' | 'battle' | 'lost';

export type LogEntry = {
  id: number;
  text: string;
};

export type RunState = {
  version: 1;
  seed: number;
  rngState: number;
  floor: Floor;
  phase: RunPhase;
  party: Character[];
  initiative: CharacterId[];
  turnIndex: number;
  round: number;
  table: TableState;
  battle: BattleState | null;
  upgrades: { combos: Record<ComboKey, UpgradeLevel> };
  log: LogEntry[];
};

/**
 * Позиция стола по RULES.md §3.3.
 * - empty: на столе нет ни одной грани, следующий бросок — все 5
 * - forced: 3–4 незачётные, переброс обязателен
 * - confirm: незачётных нет, обязателен бросок всех 5
 * - double: ровно 3 зачётные + пара одинаковых незачётных, переброс пары обязателен
 * - choice: 1–2 незачётные без Дубля — точка выбора ЗАПИСАТЬ / ПАС / ЗАКРЕПИТЬ
 */
export type TableStatus =
  | { kind: 'empty' }
  | { kind: 'forced'; rerollIds: string[] }
  | { kind: 'confirm' }
  | { kind: 'double'; rerollIds: string[] }
  | { kind: 'choice' };

export type PartyMemberSpec = {
  name: string;
  klass: CharacterClass;
};
```

- [ ] **Step 2: Проверить typecheck**

Run: `npm run typecheck --workspace @gm/engine`
Expected: без ошибок.

- [ ] **Step 3: Commit**

```bash
git add packages/engine/src/types/run.ts
git commit -m "feat(engine): типы забега, боя и позиций стола"
```

---

### Task 2: Работа со столом — `classify`, броски, сгорание

**Files:**

- Create: `packages/engine/src/rules/table.ts`
- Test: `packages/engine/test/table.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/engine/test/table.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { classify, emptyTable, rollDice, setFaces, type TableWithScore } from '../src/rules/table';
import { createRng } from '../src/rng/mulberry32';
import type { Face } from '../src/dice/types';

function tableWith(faces: (Face | null)[]): TableWithScore['table'] {
  const base = emptyTable();
  return {
    ...base,
    dice: base.dice.map((die, index) => {
      const face = faces[index] ?? null;
      return { ...die, face, scoring: false };
    }),
  };
}

function scored(faces: (Face | null)[]): TableWithScore['table'] {
  const updates = faces
    .map((face, index) => ({ face, index }))
    .filter((item): item is { face: Face; index: number } => item.face !== null);
  return setFaces(tableWith(faces), updates).table;
}

describe('classify — позиции стола (RULES.md §3.3)', () => {
  it('пустой стол → empty', () => {
    expect(classify(scored([null, null, null, null, null]))).toEqual({ kind: 'empty' });
  });

  it('3 незачётные → forced с их id', () => {
    const status = classify(scored([1, 5, 3, 3, 4]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d2', 'd3', 'd4'] });
  });

  it('4 незачётные → forced', () => {
    const status = classify(scored([1, 2, 3, 4, 6]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d1', 'd2', 'd3', 'd4'] });
  });

  it('0 незачётных → confirm', () => {
    expect(classify(scored([1, 1, 1, 5, 5]))).toEqual({ kind: 'confirm' });
  });

  it('Дубль: 3 зачётные + пара одинаковых незачётных → double', () => {
    const status = classify(scored([1, 5, 5, 3, 3]));
    expect(status).toEqual({ kind: 'double', rerollIds: ['d3', 'd4'] });
  });

  it('3 зачётные + пара РАЗНЫХ незачётных → choice, не double', () => {
    expect(classify(scored([1, 5, 5, 3, 4]))).toEqual({ kind: 'choice' });
  });

  it('1 незачётная → choice', () => {
    expect(classify(scored([1, 1, 1, 5, 4]))).toEqual({ kind: 'choice' });
  });

  it('2 незачётные разные → choice', () => {
    expect(classify(scored([1, 5, 5, 2, 6]))).toEqual({ kind: 'choice' });
  });

  it('5 незачётных → forced (игрок не может записать)', () => {
    const status = classify(scored([2, 3, 4, 6, 6]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d0', 'd1', 'd2', 'd3', 'd4'] });
  });
});

describe('classify — частичный стол', () => {
  it('[1,5,null,null,null] → forced с id всех pending', () => {
    const status = classify(scored([1, 5, null, null, null]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d2', 'd3', 'd4'] });
  });

  it('[1,1,1,5,5] без null → confirm (регрессия полного стола)', () => {
    expect(classify(scored([1, 1, 1, 5, 5]))).toEqual({ kind: 'confirm' });
  });

  it('[1,5,5,3,3] без null → double (регрессия полного стола)', () => {
    const status = classify(scored([1, 5, 5, 3, 3]));
    expect(status).toEqual({ kind: 'double', rerollIds: ['d3', 'd4'] });
  });

  it('[1,5,3,null,null] → forced: незачётная + pending', () => {
    const status = classify(scored([1, 5, 3, null, null]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d2', 'd3', 'd4'] });
  });

  it('[1,5,4,null,null] → forced: точка выбора недоступна, пока есть pending', () => {
    const status = classify(scored([1, 5, 4, null, null]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d2', 'd3', 'd4'] });
  });

  it('[1,5,3,4,null] → forced: две незачётные + pending', () => {
    const status = classify(scored([1, 5, 3, 4, null]));
    expect(status).toEqual({ kind: 'forced', rerollIds: ['d2', 'd3', 'd4'] });
  });

  it('все null → empty (регрессия)', () => {
    expect(classify(scored([null, null, null, null, null]))).toEqual({ kind: 'empty' });
  });
});

describe('setFaces — ручной ввод граней', () => {
  it('выставляет грани и пересчитывает зачётность и банк', () => {
    const result = setFaces(tableWith([null, null, null, null, null]), [
      { index: 0, face: 1 },
      { index: 1, face: 5 },
    ]);
    expect(result.table.dice[0]?.face).toBe(1);
    expect(result.table.dice[0]?.scoring).toBe(true);
    expect(result.table.dice[2]?.face).toBe(null);
    expect(result.table.bank).toBe(15);
    expect(result.score.points).toBe(15);
    expect(result.bust).toBe(false);
  });

  it('частичный ввод не трогает остальные кости', () => {
    const first = setFaces(tableWith([null, null, null, null, null]), [{ index: 0, face: 1 }]);
    const second = setFaces(first.table, [{ index: 4, face: 5 }]);
    expect(second.table.dice[0]?.face).toBe(1);
    expect(second.table.dice[4]?.face).toBe(5);
    expect(second.table.bank).toBe(15);
  });

  it('бросок без единой зачётной грани — сгорание', () => {
    const result = setFaces(tableWith([null, null, null, null, null]), [
      { index: 0, face: 2 },
      { index: 1, face: 3 },
      { index: 2, face: 4 },
      { index: 3, face: 6 },
      { index: 4, face: 6 },
    ]);
    expect(result.bust).toBe(true);
    expect(result.table.bank).toBe(0);
  });

  it('банк накапливается между бросками, breakdown растёт', () => {
    const first = setFaces(tableWith([null, null, null, null, null]), [
      { index: 0, face: 1 },
      { index: 1, face: 5 },
    ]);
    const second = setFaces(first.table, [
      { index: 2, face: 5 },
      { index: 3, face: 5 },
    ]);
    expect(second.table.bank).toBe(25);
    expect(second.table.breakdown.map((combo) => combo.key)).toEqual(['ones', 'fives', 'fives']);
  });
});

describe('rollDice — переброс только целевых костей', () => {
  it('перебрасывает только указанные id, остальные не трогает', () => {
    const start = scored([1, 5, 3, 4, 6]);
    const rng = createRng(4242);
    const result = rollDice(start, ['d2', 'd3', 'd4'], rng);
    expect(result.table.dice[0]?.face).toBe(1);
    expect(result.table.dice[1]?.face).toBe(5);
    const rerolled = [
      result.table.dice[2]?.face,
      result.table.dice[3]?.face,
      result.table.dice[4]?.face,
    ];
    expect(rerolled).not.toEqual([3, 4, 6]);
  });

  it('детерминирован по сиду', () => {
    const start = scored([1, 5, 3, 4, 6]);
    const a = rollDice(start, ['d2', 'd3', 'd4'], createRng(9090));
    const b = rollDice(start, ['d2', 'd3', 'd4'], createRng(9090));
    expect(a.table.dice).toEqual(b.table.dice);
  });

  it('продвигает состояние rng', () => {
    const rng = createRng(7);
    const before = rng.state();
    rollDice(scored([1, 5, 3, 4, 6]), ['d2', 'd3', 'd4'], rng);
    expect(rng.state()).not.toBe(before);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — нет модуля `../src/rules/table`.

- [ ] **Step 3: Реализовать `packages/engine/src/rules/table.ts`**

```ts
import { scoreRoll } from '../dice/scoring';
import type { Face, RollScore } from '../dice/types';
import type { Rng } from '../rng/mulberry32';
import type { DieOnTable, TableState, TableStatus } from '../types/run';

export type TableWithScore = {
  table: TableState;
  score: RollScore;
  /** бросок не дал ни одной зачётной грани */
  bust: boolean;
};

export const DICE_IDS: readonly string[] = ['d0', 'd1', 'd2', 'd3', 'd4'];

export function emptyTable(): TableState {
  return {
    dice: DICE_IDS.map((id) => ({ id, face: null, scoring: false })),
    bank: 0,
    locked: 0,
    locksAvailable: 1,
    breakdown: [],
  };
}

/**
 * Позиция стола по RULES.md §3.3.
 *
 * Частичный стол (есть слоты с face === null) — состояние ввода: недостающие
 * кости докидываются обязательным перебросом (forced), точка выбора и
 * подтверждение доступны только на полном столе.
 */
export function classify(table: TableState): TableStatus {
  const pending = table.dice.filter((die) => die.face === null);
  if (pending.length === table.dice.length) {
    return { kind: 'empty' };
  }
  const onTable = table.dice.filter((die) => die.face !== null);
  const nonScoring = onTable.filter((die) => !die.scoring);
  const rerollIds = table.dice
    .filter((die) => die.face === null || !die.scoring)
    .map((die) => die.id);
  if (nonScoring.length >= 3) {
    return { kind: 'forced', rerollIds };
  }
  if (nonScoring.length === 0) {
    if (pending.length === 0) {
      return { kind: 'confirm' };
    }
    return { kind: 'forced', rerollIds };
  }
  const [first, second] = nonScoring;
  if (
    nonScoring.length === 2 &&
    pending.length === 0 &&
    first &&
    second &&
    first.face === second.face
  ) {
    return { kind: 'double', rerollIds: nonScoring.map((die) => die.id) };
  }
  if (pending.length > 0) {
    return { kind: 'forced', rerollIds };
  }
  return { kind: 'choice' };
}

/** Ручной ввод граней (живые кубики). Очки начисляются только за введённые кости. */
export function setFaces(
  table: TableState,
  updates: { index: number; face: Face }[],
): TableWithScore {
  const dice = table.dice.map((die, index) => {
    const update = updates.find((item) => item.index === index);
    return update ? { ...die, face: update.face } : die;
  });
  const targetIds = new Set(updates.map((update) => DICE_IDS[update.index]).filter(Boolean));
  return finishRoll({ ...table, dice }, targetIds);
}

/** Переброс указанных костей из seeded RNG. Очки — только за переброшенные. */
export function rollDice(table: TableState, targets: string[], rng: Rng): TableWithScore {
  const dice = table.dice.map((die) =>
    targets.includes(die.id) ? { ...die, face: rng.rollDie() } : die,
  );
  return finishRoll({ ...table, dice }, new Set(targets));
}

/**
 * Очки начисляются ТОЛЬКО за кости из targetIds: отложенные зачётные кости уже
 * лежат в банке, и пересчитывать их нельзя. Зачётность пересчитывается только
 * у целевых костей, у остальных флаг сохраняется.
 */
function finishRoll(table: TableState, targetIds: Set<string>): TableWithScore {
  const targets = table.dice.filter(
    (die): die is DieOnTable & { face: Face } => targetIds.has(die.id) && die.face !== null,
  );
  const score = scoreRoll(targets.map((die) => ({ id: die.id, face: die.face })));
  const scoringSet = new Set(score.scoring);
  const dice = table.dice.map((die) =>
    targetIds.has(die.id) ? { ...die, scoring: die.face !== null && scoringSet.has(die.id) } : die,
  );
  const bust = targets.length > 0 && score.scoring.length === 0;
  return {
    table: {
      ...table,
      dice,
      bank: table.bank + score.points,
      breakdown: bust ? table.breakdown : [...table.breakdown, ...score.breakdown],
    },
    score,
    bust,
  };
}
```

- [ ] **Step 4: Запустить тесты**

Run: `npm run test --workspace @gm/engine`
Expected: все PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/rules/table.ts packages/engine/test/table.test.ts
git commit -m "feat(engine): стол — classify, ручной ввод, переброс целевых костей, сгорание"
```

**Поправка, внесённая по ходу исполнения (ревью задачи 2, коммит 05adb71):**
`classify` обязана учитывать пустые слоты (`face === null`). Частичный стол — это
состояние ввода: недостающие кости докидываются обязательным перебросом, а
`confirm` / `double` / `choice` достижимы только на полном столе. Без этого
reducer из задачи 6 перебрасывал бы уже засчитанные кости, оставляя их очки в банке.
Код и тесты выше приведены в итоговом (исправленном) виде.

---

### Task 3: Урон — `computeDamage` с фиксированным порядком множителей

**Files:**

- Create: `packages/engine/src/rules/damage.ts`
- Test: `packages/engine/test/damage.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/engine/test/damage.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { computeDamage } from '../src/rules/damage';
import type { ComboInstance, ComboKey } from '../src/dice/types';
import type { UpgradeLevel } from '../src/dice/points';
import type { Enemy } from '../src/types/run';

function combo(key: ComboKey, face: 1 | 2 | 3 | 4 | 5 | 6, points: number): ComboInstance {
  return { key, face, dice: [], points };
}

function zeroUpgrades(): Record<ComboKey, UpgradeLevel> {
  return {
    royal: 0,
    kare: 0,
    set: 0,
    smallStraight: 0,
    bigStraight: 0,
    ones: 0,
    fives: 0,
  };
}

function ghost(): Enemy {
  return {
    monster: 'skeleton',
    variant: 'ghostly',
    location: 'clearing',
    hp: 100,
    maxHp: 100,
    damageDice: 1,
    isUndead: true,
  };
}

describe('computeDamage — RULES.md §4', () => {
  it('без прокачки урон равен сумме очков', () => {
    const breakdown = [combo('set', 1, 100), combo('fives', 5, 5)];
    expect(computeDamage(breakdown, { upgrades: zeroUpgrades() })).toBe(105);
  });

  it('множитель прокачки применяется только к очкам своей комбинации', () => {
    const upgrades = { ...zeroUpgrades(), set: 2 as UpgradeLevel };
    const breakdown = [combo('set', 3, 30), combo('fives', 5, 5)];
    expect(computeDamage(breakdown, { upgrades })).toBe(30 * 3 + 5);
  });

  it('шкала прокачки: 1→×2, 2→×3, 3→×4, 4→×5, 5→×10', () => {
    for (const [level, multiplier] of [
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 5],
      [5, 10],
    ] as const) {
      const upgrades = { ...zeroUpgrades(), kare: level };
      expect(computeDamage([combo('kare', 6, 120)], { upgrades })).toBe(120 * multiplier);
    }
  });

  it('несколько прокачанных комбинаций складываются каждая со своим множителем', () => {
    const upgrades = { ...zeroUpgrades(), set: 1 as UpgradeLevel, ones: 3 as UpgradeLevel };
    const breakdown = [combo('set', 4, 40), combo('ones', 1, 20)];
    expect(computeDamage(breakdown, { upgrades })).toBe(40 * 2 + 20 * 4);
  });

  it('внешний множитель (Пиво, стекло) умножает итог после прокачки', () => {
    const upgrades = { ...zeroUpgrades(), set: 1 as UpgradeLevel };
    const breakdown = [combo('set', 1, 100), combo('fives', 5, 5)];
    expect(computeDamage(breakdown, { upgrades, extraMultiplier: 2 })).toBe((100 * 2 + 5) * 2);
  });

  it('Призрачный враг не получает урон меньше 50 × этаж', () => {
    const breakdown = [combo('fives', 5, 45)];
    expect(computeDamage(breakdown, { upgrades: zeroUpgrades(), enemy: ghost(), floor: 1 })).toBe(
      0,
    );
    expect(computeDamage(breakdown, { upgrades: zeroUpgrades(), enemy: ghost(), floor: 2 })).toBe(
      0,
    );
  });

  it('Призрачный враг получает урон, достаточный для порога', () => {
    const breakdown = [combo('set', 1, 100)];
    expect(computeDamage(breakdown, { upgrades: zeroUpgrades(), enemy: ghost(), floor: 2 })).toBe(
      100,
    );
  });

  it('порог Призрачного считается ПОСЛЕ множителей прокачки', () => {
    const breakdown = [combo('fives', 5, 45)];
    const plain = { upgrades: zeroUpgrades(), enemy: ghost(), floor: 1 as const };
    const upgraded = {
      upgrades: { ...zeroUpgrades(), fives: 1 as UpgradeLevel },
      enemy: ghost(),
      floor: 1 as const,
    };
    expect(computeDamage(breakdown, plain)).toBe(0);
    expect(computeDamage(breakdown, upgraded)).toBe(90);
  });

  it('не-Призрачный враг порог не применяет', () => {
    const breakdown = [combo('fives', 5, 5)];
    const enemy = { ...ghost(), variant: 'beaten' as const };
    expect(computeDamage(breakdown, { upgrades: zeroUpgrades(), enemy, floor: 5 })).toBe(5);
  });

  it('пустая разбивка даёт ноль', () => {
    expect(computeDamage([], { upgrades: zeroUpgrades() })).toBe(0);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — нет модуля `../src/rules/damage`.

- [ ] **Step 3: Реализовать `packages/engine/src/rules/damage.ts`**

```ts
import { upgradeMultiplier } from '../dice/points';
import type { UpgradeLevel } from '../dice/points';
import type { ComboInstance, ComboKey } from '../dice/types';
import type { Enemy, Floor } from '../types/run';

export type DamageContext = {
  upgrades: Record<ComboKey, UpgradeLevel>;
  /** Пиво, стеклянный кубик и прочие множители всего урона (срезы 5–7) */
  extraMultiplier?: number;
  enemy?: Enemy;
  floor?: Floor;
};

/**
 * Порядок множителей фиксирован по RULES.md §4:
 * прокачка каждой комбинации → внешний множитель → фильтр Призрачного.
 * Мгновенные эффекты (Рыцарь, Оледенение) этим путём НЕ идут и считаются отдельно.
 */
export function computeDamage(breakdown: ComboInstance[], ctx: DamageContext): number {
  const base = breakdown.reduce(
    (sum, instance) => sum + instance.points * upgradeMultiplier(ctx.upgrades[instance.key] ?? 0),
    0,
  );
  const total = base * (ctx.extraMultiplier ?? 1);
  if (
    ctx.enemy &&
    ctx.floor &&
    ctx.enemy.variant === 'ghostly' &&
    total > 0 &&
    total < 50 * ctx.floor
  ) {
    return 0;
  }
  return total;
}
```

- [ ] **Step 4: Запустить тесты**

Run: `npm run test --workspace @gm/engine`
Expected: все PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/rules/damage.ts packages/engine/test/damage.test.ts
git commit -m "feat(engine): computeDamage — фиксированный порядок множителей и фильтр Призрачного"
```

---

### Task 4: Генерация врага по таблицам этажей

**Files:**

- Create: `packages/engine/src/gen/enemy.ts`
- Test: `packages/engine/test/enemy.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/engine/test/enemy.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { FLOOR_TABLE, LOCATIONS, MONSTERS, VARIANTS, makeEnemy } from '../src/gen/enemy';
import { createRng } from '../src/rng/mulberry32';

describe('таблицы этажей — RULES.md §8.2', () => {
  it('HP и кубики урона совпадают с каноном', () => {
    expect(FLOOR_TABLE[1]).toEqual([
      { hp: 100, dice: 1 },
      { hp: 150, dice: 1 },
      { hp: 200, dice: 2 },
    ]);
    expect(FLOOR_TABLE[2]).toEqual([
      { hp: 200, dice: 2 },
      { hp: 300, dice: 2 },
      { hp: 400, dice: 3 },
    ]);
    expect(FLOOR_TABLE[3]).toEqual([
      { hp: 300, dice: 3 },
      { hp: 450, dice: 3 },
      { hp: 600, dice: 4 },
    ]);
    expect(FLOOR_TABLE[4]).toEqual([
      { hp: 400, dice: 4 },
      { hp: 600, dice: 4 },
      { hp: 800, dice: 5 },
    ]);
    expect(FLOOR_TABLE[5]).toEqual([
      { hp: 500, dice: 5 },
      { hp: 750, dice: 5 },
      { hp: 1000, dice: 6 },
    ]);
  });
});

describe('makeEnemy', () => {
  it('детерминирован по сиду', () => {
    const a = makeEnemy(1, 1, createRng(555));
    const b = makeEnemy(1, 1, createRng(555));
    expect(a).toEqual(b);
  });

  it('разные сиды дают разных врагов (статистически)', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 60; seed += 1) {
      const enemy = makeEnemy(2, 1, createRng(seed));
      seen.add(`${enemy.monster}|${enemy.variant}|${enemy.location}`);
    }
    expect(seen.size).toBeGreaterThan(10);
  });

  it('берёт монстра, разновидность и локацию только из канонических списков', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const enemy = makeEnemy(3, 2, createRng(seed));
      expect(MONSTERS).toContain(enemy.monster);
      expect(VARIANTS).toContain(enemy.variant);
      expect(LOCATIONS).toContain(enemy.location);
    }
  });

  it('Бронированный удваивает здоровье', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const enemy = makeEnemy(1, 1, createRng(seed));
      if (enemy.variant === 'armored') {
        expect(enemy.maxHp).toBe(200);
        expect(enemy.hp).toBe(200);
        return;
      }
    }
    throw new Error('за 400 сидов не встретился Бронированный — проверь генератор');
  });

  it('Избитый делит здоровье на этаж', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const enemy = makeEnemy(2, 2, createRng(seed));
      if (enemy.variant === 'beaten') {
        expect(enemy.maxHp).toBe(Math.floor(300 / 2));
        return;
      }
    }
    throw new Error('за 400 сидов не встретился Избитый — проверь генератор');
  });

  it('нежить — только Скелет и Зомби', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const enemy = makeEnemy(1, 3, createRng(seed));
      expect(enemy.isUndead).toBe(enemy.monster === 'skeleton' || enemy.monster === 'zombie');
    }
  });

  it('hp стартует равным maxHp', () => {
    const enemy = makeEnemy(5, 3, createRng(9));
    expect(enemy.hp).toBe(enemy.maxHp);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — нет модуля `../src/gen/enemy`.

- [ ] **Step 3: Реализовать `packages/engine/src/gen/enemy.ts`**

```ts
import { createRng, type Rng } from '../rng/mulberry32';
import {
  UNDEAD_MONSTERS,
  type BattleSlot,
  type Enemy,
  type Floor,
  type LocationKind,
  type MonsterKind,
  type VariantKind,
} from '../types/run';

export type SlotStats = { hp: number; dice: number };

/** RULES.md §8.2: [бой 1, бой 2, босс] для каждого этажа. */
export const FLOOR_TABLE: Record<Floor, [SlotStats, SlotStats, SlotStats]> = {
  1: [
    { hp: 100, dice: 1 },
    { hp: 150, dice: 1 },
    { hp: 200, dice: 2 },
  ],
  2: [
    { hp: 200, dice: 2 },
    { hp: 300, dice: 2 },
    { hp: 400, dice: 3 },
  ],
  3: [
    { hp: 300, dice: 3 },
    { hp: 450, dice: 3 },
    { hp: 600, dice: 4 },
  ],
  4: [
    { hp: 400, dice: 4 },
    { hp: 600, dice: 4 },
    { hp: 800, dice: 5 },
  ],
  5: [
    { hp: 500, dice: 5 },
    { hp: 750, dice: 5 },
    { hp: 1000, dice: 6 },
  ],
};

export const MONSTERS: readonly MonsterKind[] = [
  'skeleton',
  'zombie',
  'wolf',
  'bear',
  'bandit',
  'goblin',
];

export const VARIANTS: readonly VariantKind[] = [
  'blazing',
  'frozen',
  'spiked',
  'armored',
  'ghostly',
  'beaten',
];

export const LOCATIONS: readonly LocationKind[] = [
  'volcano',
  'iceberg',
  'swamp',
  'hauntedHouse',
  'clearing',
  'desert',
];

function pick<T>(items: readonly T[], rng: Rng): T {
  const item = items[rng.nextInt(items.length)];
  if (item === undefined) {
    throw new Error('pick получил пустой список');
  }
  return item;
}

/** RULES.md §8.2: враг генерируется по трём характеристикам до боя. */
export function makeEnemy(floor: Floor, slot: BattleSlot, rng: Rng): Enemy {
  const [first, second, third] = FLOOR_TABLE[floor];
  const stats = slot === 1 ? first : slot === 2 ? second : third;
  if (stats === undefined) {
    throw new Error(`Нет параметров боя для этажа ${floor}, слота ${slot}`);
  }

  const monster = pick(MONSTERS, rng);
  const variant = pick(VARIANTS, rng);
  const location = pick(LOCATIONS, rng);

  let maxHp = stats.hp;
  if (variant === 'armored') {
    maxHp *= 2;
  }
  if (variant === 'beaten') {
    maxHp = Math.floor(maxHp / floor);
  }

  return {
    monster,
    variant,
    location,
    hp: maxHp,
    maxHp,
    damageDice: stats.dice,
    isUndead: UNDEAD_MONSTERS.includes(monster),
  };
}

/** Удобно для тестов и среза 3b: враг из конкретного сида без внешнего rng. */
export function makeEnemyFromSeed(floor: Floor, slot: BattleSlot, seed: number): Enemy {
  return makeEnemy(floor, slot, createRng(seed));
}
```

- [ ] **Step 4: Запустить тесты**

Run: `npm run test --workspace @gm/engine`
Expected: все PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/gen/enemy.ts packages/engine/test/enemy.test.ts
git commit -m "feat(engine): генерация врага по таблицам этажей, разновидностям и локациям"
```

---

### Task 5: Боевые расчёты врага

**Files:**

- Create: `packages/engine/src/rules/combat.ts`
- Test: `packages/engine/test/combat.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/engine/test/combat.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { enemyAttackDamage, healUndead, spikedDamage } from '../src/rules/combat';
import { createRng } from '../src/rng/mulberry32';
import type { Enemy } from '../src/types/run';

function enemy(patch: Partial<Enemy>): Enemy {
  return {
    monster: 'wolf',
    variant: 'blazing',
    location: 'clearing',
    hp: 100,
    maxHp: 100,
    damageDice: 2,
    isUndead: false,
    ...patch,
  };
}

describe('enemyAttackDamage — RULES.md §8.3', () => {
  it('базовая атака = сумма damageDice д6, то есть в диапазоне [dice, dice*6]', () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const result = enemyAttackDamage(enemy({ variant: 'spiked' }), 1, createRng(seed));
      expect(result.total).toBeGreaterThanOrEqual(2);
      expect(result.total).toBeLessThanOrEqual(12);
    }
  });

  it('Пылающий добавляет д6 × этаж огнём', () => {
    const rng = createRng(31337);
    const result = enemyAttackDamage(enemy({ variant: 'blazing' }), 3, rng);
    expect(result.total).toBeGreaterThanOrEqual(2 + 3);
    expect(result.total).toBeLessThanOrEqual(12 + 18);
    expect(result.parts.join(' ')).toContain('огнём');
  });

  it('Замороженный добавляет д6 × этаж холодом', () => {
    const result = enemyAttackDamage(enemy({ variant: 'frozen' }), 2, createRng(777));
    expect(result.total).toBeGreaterThanOrEqual(2 + 2);
    expect(result.parts.join(' ')).toContain('холодом');
  });

  it('Проклятый старый дом: нежить бьёт вдвое сильнее', () => {
    const undead = enemy({
      monster: 'skeleton',
      variant: 'spiked',
      location: 'hauntedHouse',
      isUndead: true,
    });
    const plain = enemy({ monster: 'skeleton', variant: 'spiked', isUndead: true });
    const seededHaunt = enemyAttackDamage(undead, 1, createRng(4242));
    const seededPlain = enemyAttackDamage(plain, 1, createRng(4242));
    expect(seededHaunt.total).toBe(seededPlain.total * 2);
  });

  it('Проклятый дом не усиливает живых монстров', () => {
    const wolf = enemy({ location: 'hauntedHouse', variant: 'spiked' });
    const seeded = enemyAttackDamage(wolf, 1, createRng(4242));
    expect(seeded.total).toBeLessThanOrEqual(12);
    expect(seeded.parts.join(' ')).not.toContain('×2');
  });

  it('детерминирован по сиду', () => {
    const a = enemyAttackDamage(enemy({}), 2, createRng(8080));
    const b = enemyAttackDamage(enemy({}), 2, createRng(8080));
    expect(a).toEqual(b);
  });
});

describe('spikedDamage — Шипастый', () => {
  it('не-Шипастый не наносит ответного урона', () => {
    expect(spikedDamage(enemy({ variant: 'blazing' }), 3, createRng(1))).toBe(0);
  });

  it('Шипастый наносит д6 × этаж', () => {
    const damage = spikedDamage(enemy({ variant: 'spiked' }), 4, createRng(2));
    expect(damage).toBeGreaterThanOrEqual(4);
    expect(damage).toBeLessThanOrEqual(24);
  });
});

describe('healUndead — Проклятый дом', () => {
  it('нежить лечится на 10% от максимума в конце своего хода', () => {
    const undead = enemy({
      monster: 'zombie',
      location: 'hauntedHouse',
      isUndead: true,
      hp: 50,
      maxHp: 100,
    });
    expect(healUndead(undead)).toBe(60);
  });

  it('лечение не превышает максимум', () => {
    const undead = enemy({
      monster: 'zombie',
      location: 'hauntedHouse',
      isUndead: true,
      hp: 95,
      maxHp: 100,
    });
    expect(healUndead(undead)).toBe(100);
  });

  it('вне Проклятого дома нежить не лечится', () => {
    const undead = enemy({ monster: 'zombie', isUndead: true, hp: 50, maxHp: 100 });
    expect(healUndead(undead)).toBe(50);
  });

  it('живые монстры не лечятся никогда', () => {
    expect(healUndead(enemy({ hp: 50, maxHp: 100 }))).toBe(50);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — нет модуля `../src/rules/combat`.

- [ ] **Step 3: Реализовать `packages/engine/src/rules/combat.ts`**

```ts
import type { Rng } from '../rng/mulberry32';
import type { Enemy } from '../types/run';

export type EnemyAttack = {
  total: number;
  parts: string[];
};

function rollDiceSum(count: number, rng: Rng): number {
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    sum += rng.rollDie();
  }
  return sum;
}

/**
 * Атака врага в конце хода персонажа, RULES.md §3.7 и §8.3:
 * базовые д6 + Пылающий/Замороженный (д6 × этаж) + Проклятый дом (нежить ×2).
 */
export function enemyAttackDamage(enemy: Enemy, floor: number, rng: Rng): EnemyAttack {
  const base = rollDiceSum(enemy.damageDice, rng);
  const parts = [`${enemy.damageDice}д6 = ${base}`];
  let total = base;

  if (enemy.variant === 'blazing' || enemy.variant === 'frozen') {
    const extra = rollDiceSum(floor, rng);
    total += extra;
    parts.push(`+${floor}д6 ${enemy.variant === 'blazing' ? 'огнём' : 'холодом'} = ${extra}`);
  }

  if (enemy.location === 'hauntedHouse' && enemy.isUndead) {
    total *= 2;
    parts.push('Проклятый дом: нежить ×2');
  }

  return { total, parts };
}

/** Ответный урон Шипастого, RULES.md §8.3: д6 × текущий этаж. */
export function spikedDamage(enemy: Enemy, floor: number, rng: Rng): number {
  if (enemy.variant !== 'spiked') {
    return 0;
  }
  return rollDiceSum(floor, rng);
}

/** Проклятый дом: нежить лечится 10% от максимума в конце своего хода. */
export function healUndead(enemy: Enemy): number {
  if (!enemy.isUndead || enemy.location !== 'hauntedHouse') {
    return enemy.hp;
  }
  return Math.min(enemy.maxHp, enemy.hp + Math.floor(enemy.maxHp * 0.1));
}
```

- [ ] **Step 4: Запустить тесты**

Run: `npm run test --workspace @gm/engine`
Expected: все PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/engine/src/rules/combat.ts packages/engine/test/combat.test.ts
git commit -m "feat(engine): атака врага, ответный урон Шипастого, лечение нежити в Проклятом доме"
```

---

### Task 6: Reducer — машина хода и бой

**Files:**

- Create: `packages/engine/src/reducer.ts`
- Test: `packages/engine/test/reducer.test.ts`

Это ядро среза. Reducer чистый: одинаковые `(state, action)` дают одинаковый результат;
вся случайность из `state.rngState`.

- [ ] **Step 1: Написать падающий тест `packages/engine/test/reducer.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { initialState, reduce, type Action, type ReducerResult } from '../src/reducer';
import { classify } from '../src/rules/table';
import type { RunState } from '../src/types/run';

const PARTY = [
  { name: 'Тор', klass: 'knight' as const },
  { name: 'Мира', klass: 'mage' as const },
];

function started(seed = 1): RunState {
  return reduce(initialState(), { type: 'START_RUN', party: PARTY, seed }).state;
}

function inBattle(seed = 1, slot: 1 | 2 | 3 = 1): RunState {
  return reduce(started(seed), { type: 'START_BATTLE', slot }).state;
}

function apply(state: RunState, ...actions: Action[]): ReducerResult {
  let current = state;
  let last: ReducerResult = { state, events: [], rejected: null };
  for (const action of actions) {
    last = reduce(current, action);
    current = last.state;
  }
  return last;
}

function enter(state: RunState, faces: (number | null)[]): RunState {
  const updates = faces
    .map((face, index) => ({ face, index }))
    .filter((item): item is { face: number; index: number } => item.face !== null)
    .map((item) => ({ index: item.index, face: item.face as 1 | 2 | 3 | 4 | 5 | 6 }));
  return reduce(state, { type: 'ENTER_FACES', updates }).state;
}

describe('START_RUN', () => {
  it('создаёт партию с полным здоровьем и инициативой в порядке заявки', () => {
    const state = started();
    expect(state.phase).toBe('noBattle');
    expect(state.party.map((c) => c.name)).toEqual(['Тор', 'Мира']);
    expect(state.party.every((c) => c.hp === 100 && c.maxHp === 100 && c.alive)).toBe(true);
    expect(state.initiative).toEqual(['c0', 'c1']);
    expect(state.turnIndex).toBe(0);
    expect(state.round).toBe(1);
    expect(state.floor).toBe(1);
  });

  it('детерминирован по сиду', () => {
    expect(started(42)).toEqual(started(42));
  });

  it('отклоняет пустую партию', () => {
    const result = reduce(initialState(), { type: 'START_RUN', party: [], seed: 1 });
    expect(result.rejected).not.toBe(null);
    expect(result.state.phase).toBe('setup');
  });

  it('отклоняет более четырёх персонажей', () => {
    const five = [
      { name: 'a', klass: 'knight' as const },
      { name: 'b', klass: 'knight' as const },
      { name: 'c', klass: 'knight' as const },
      { name: 'd', klass: 'knight' as const },
      { name: 'e', klass: 'knight' as const },
    ];
    const result = reduce(initialState(), { type: 'START_RUN', party: five, seed: 1 });
    expect(result.rejected).not.toBe(null);
  });
});

describe('START_BATTLE', () => {
  it('создаёт врага по этажу и слоту и сбрасывает стол', () => {
    const state = inBattle();
    expect(state.phase).toBe('battle');
    expect(state.battle?.enemy.maxHp).toBeGreaterThan(0);
    expect(state.battle?.rollsInBattle).toBe(0);
    expect(state.table.bank).toBe(0);
    expect(state.table.locksAvailable).toBe(1);
  });

  it('отклоняет второй бой подряд без завершения первого', () => {
    const result = reduce(inBattle(), { type: 'START_BATTLE', slot: 2 });
    expect(result.rejected).not.toBe(null);
  });
});

describe('ENTER_FACES и банк', () => {
  it('зачисляет очки в банк и помечает зачётные', () => {
    const state = enter(inBattle(), [1, 1, 1, 5, 5]);
    expect(state.table.bank).toBe(110);
    expect(classify(state.table)).toEqual({ kind: 'confirm' });
  });

  it('вне боя ввод граней отклоняется', () => {
    const result = reduce(started(), { type: 'ENTER_FACES', updates: [{ index: 0, face: 1 }] });
    expect(result.rejected).not.toBe(null);
  });
});

describe('сгорание — RULES.md §3.5', () => {
  it('без закрепления сгорание не наносит урон и передаёт ход', () => {
    const before = inBattle();
    const enemyHp = before.battle?.enemy.hp ?? 0;
    const state = enter(before, [2, 3, 4, 6, 6]);
    expect(state.table.bank).toBe(0);
    expect(state.battle?.enemy.hp).toBe(enemyHp);
    expect(state.turnIndex).toBe(1);
  });

  it('закреплённая часть наносится врагу даже при сгорании', () => {
    let state = inBattle(77);
    state = enter(state, [1, 1, 1, 5, 4]);
    const lockedBank = state.table.bank;
    state = reduce(state, { type: 'LOCK' }).state;
    expect(state.table.locked).toBe(lockedBank);
    const enemyBefore = state.battle?.enemy.hp ?? 0;
    state = enter(state, [2, 3, 4, 6, 6]);
    expect(state.battle?.enemy.hp).toBe(enemyBefore - lockedBank);
  });
});

describe('точка выбора — RULES.md §3.4', () => {
  function atChoice(seed = 5): RunState {
    return enter(inBattle(seed), [1, 1, 1, 5, 4]);
  }

  it('в точке выбора бросок отклоняется с причиной', () => {
    const result = reduce(atChoice(), { type: 'ROLL' });
    expect(result.rejected).not.toBe(null);
    expect(result.state.table.bank).toBe(atChoice().table.bank);
  });

  it('ЗАПИСАТЬ наносит банк врагу и сбрасывает стол', () => {
    const state = atChoice();
    const bank = state.table.bank;
    const enemyBefore = state.battle?.enemy.hp ?? 0;
    const after = reduce(state, { type: 'RECORD' }).state;
    expect(after.battle?.enemy.hp).toBe(enemyBefore - bank);
    expect(after.table.bank).toBe(0);
    expect(after.table.breakdown).toEqual([]);
    expect(after.table.dice.every((die) => die.face === null)).toBe(true);
  });

  it('ЗАПИСАТЬ недоступен, когда обязателен переброс', () => {
    const state = enter(inBattle(), [1, 5, 3, 3, 4]);
    const result = reduce(state, { type: 'RECORD' });
    expect(result.rejected).not.toBe(null);
  });

  it('ПАС сохраняет стол и банк и передаёт ход', () => {
    const state = atChoice();
    const after = reduce(state, { type: 'PASS' }).state;
    expect(after.table.bank).toBe(state.table.bank);
    expect(after.table.dice).toEqual(state.table.dice);
    expect(after.turnIndex).toBe(1);
  });

  it('ЗАКРЕПИТЬ помечает банк, не завершает ход и тратит попытку', () => {
    const state = atChoice();
    const after = reduce(state, { type: 'LOCK' }).state;
    expect(after.table.locked).toBe(state.table.bank);
    expect(after.table.locksAvailable).toBe(0);
    expect(after.turnIndex).toBe(state.turnIndex);
  });

  it('второе ЗАКРЕПИТЬ за бой отклоняется', () => {
    const once = reduce(atChoice(), { type: 'LOCK' }).state;
    const result = reduce(once, { type: 'LOCK' });
    expect(result.rejected).not.toBe(null);
  });
});

describe('обязательные перебросы', () => {
  it('ROLL при 3 незачётных перебрасывает только их', () => {
    const state = enter(inBattle(1234), [1, 5, 3, 3, 4]);
    const after = reduce(state, { type: 'ROLL' }).state;
    expect(after.table.dice[0]?.face).toBe(1);
    expect(after.table.dice[1]?.face).toBe(5);
    expect(after.battle?.rollsInBattle).toBe(1);
  });

  it('ROLL при всех зачётных бросает все 5 — подтверждение хода', () => {
    const state = enter(inBattle(4321), [1, 1, 1, 5, 5]);
    const after = reduce(state, { type: 'ROLL' }).state;
    expect(after.battle?.rollsInBattle).toBe(1);
    expect(after.table.dice.every((die) => die.face !== null)).toBe(true);
  });

  it('ROLL при Дубле перебрасывает только пару', () => {
    const state = enter(inBattle(2468), [1, 5, 5, 3, 3]);
    const after = reduce(state, { type: 'ROLL' }).state;
    expect(after.table.dice[0]?.face).toBe(1);
    expect(after.table.dice[1]?.face).toBe(5);
    expect(after.table.dice[2]?.face).toBe(5);
  });
});

describe('Рыцарь — первый бросок в бою (RULES.md §6.1)', () => {
  it('первый бросок Рыцаря наносит мгновенный урон сверх банка', () => {
    const state = inBattle(99);
    const enemyBefore = state.battle?.enemy.hp ?? 0;
    const after = enter(state, [1, 1, 1, 5, 4]);
    const instant = 100 + 5;
    expect(after.battle?.enemy.hp).toBe(enemyBefore - instant);
    expect(after.table.bank).toBe(105);
  });

  it('второй и последующие броски Рыцаря мгновенного урона не наносят', () => {
    let state = enter(inBattle(99), [1, 1, 1, 5, 4]);
    const enemyAfterFirst = state.battle?.enemy.hp ?? 0;
    state = reduce(state, { type: 'ROLL' }).state;
    const rolled = state.table.dice.filter((d) => d.face !== null).length;
    expect(rolled).toBe(5);
    const scoredNow = state.table.bank;
    expect(state.battle?.enemy.hp).toBe(enemyAfterFirst);
    expect(scoredNow).toBeGreaterThanOrEqual(105);
  });

  it('ход Мага мгновенного урона не даёт', () => {
    let state = inBattle(99);
    state = reduce(state, { type: 'PASS' }).state;
    expect(state.turnIndex).toBe(1);
    const enemyBefore = state.battle?.enemy.hp ?? 0;
    state = enter(state, [1, 1, 1, 5, 4]);
    expect(state.battle?.enemy.hp).toBe(enemyBefore);
    expect(state.table.bank).toBe(105);
  });
});

describe('конец хода — RULES.md §3.7', () => {
  it('после записи враг бьёт того персонажа, чей ход закончился', () => {
    const state = atChoiceAfterRecord();
    function atChoiceAfterRecord(): RunState {
      const choice = enter(inBattle(606), [1, 1, 1, 5, 4]);
      const tor = choice.party[0];
      const hpBefore = tor?.hp ?? 0;
      const after = reduce(choice, { type: 'RECORD' }).state;
      const torAfter = after.party[0];
      expect(torAfter?.hp).toBeLessThan(hpBefore);
      return after;
    }
    expect(state.turnIndex).toBe(1);
  });

  it('Шипастый наносит ответный урон тому же персонажу', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      let state = inBattle(seed);
      if (state.battle?.enemy.variant !== 'spiked') {
        continue;
      }
      const torBefore = state.party[0]?.hp ?? 0;
      state = enter(state, [1, 1, 1, 5, 4]);
      state = reduce(state, { type: 'RECORD' }).state;
      expect(state.party[0]?.hp).toBeLessThan(torBefore);
      return;
    }
    throw new Error('не встретился Шипастый');
  });

  it('смерть персонажа: hp не уходит ниже нуля, alive=false', () => {
    let state = inBattle(303);
    for (let i = 0; i < 120; i += 1) {
      state = reduce(state, { type: 'PASS' }).state;
      const dead = state.party.find((character) => !character.alive);
      if (dead) {
        expect(dead.hp).toBe(0);
        return;
      }
      if (state.phase === 'lost') {
        return;
      }
    }
    throw new Error('никто не погиб за 120 пасов — проверь урон врага');
  });

  it('гибель всей партии обнуляет забег в фазу lost', () => {
    let state = inBattle(404);
    for (let i = 0; i < 300; i += 1) {
      state = reduce(state, { type: 'PASS' }).state;
      if (state.phase === 'lost') {
        expect(state.party.every((character) => !character.alive)).toBe(true);
        expect(state.battle?.phase).toBe('lost');
        return;
      }
    }
    throw new Error('партия не погибла за 300 пасов — проверь урон врага');
  });

  it('смерть врага переводит бой в фазу won', () => {
    let state = inBattle(505);
    for (let i = 0; i < 60; i += 1) {
      const withFaces = enter(state, [1, 1, 1, 1, 1]);
      state = reduce(withFaces, { type: 'RECORD' }).state;
      if (state.battle?.phase === 'won') {
        expect(state.battle.enemy.hp).toBeLessThanOrEqual(0);
        return;
      }
      if (state.phase === 'lost') {
        return;
      }
    }
    throw new Error('враг не умер за 60 записей Рояла единиц');
  });

  it('круг инициативы: после последнего живого начинается новый раунд', () => {
    let state = inBattle(606);
    expect(state.turnIndex).toBe(0);
    state = reduce(state, { type: 'PASS' }).state;
    expect(state.turnIndex).toBe(1);
    expect(state.round).toBe(1);
    state = reduce(state, { type: 'PASS' }).state;
    expect(state.turnIndex).toBe(0);
    expect(state.round).toBe(2);
  });
});

describe('чистота reducer', () => {
  it('одинаковые (state, action) дают одинаковый результат', () => {
    const state = enter(inBattle(707), [1, 5, 3, 3, 4]);
    const a = reduce(state, { type: 'ROLL' });
    const b = reduce(state, { type: 'ROLL' });
    expect(a.state).toEqual(b.state);
    expect(a.events).toEqual(b.events);
  });

  it('не мутирует входное состояние', () => {
    const state = enter(inBattle(808), [1, 5, 3, 3, 4]);
    const snapshot = JSON.stringify(state);
    reduce(state, { type: 'ROLL' });
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/engine`
Expected: FAIL — нет модуля `../src/reducer`.

- [ ] **Step 3: Реализовать `packages/engine/src/reducer.ts`**

```ts
import type { UpgradeLevel } from './dice/points';
import { COMBO_KEYS, type ComboKey, type Face } from './dice/types';
import { makeEnemy } from './gen/enemy';
import { createRng, type Rng } from './rng/mulberry32';
import { enemyAttackDamage, healUndead, spikedDamage } from './rules/combat';
import { computeDamage } from './rules/damage';
import { classify, emptyTable, rollDice, setFaces } from './rules/table';
import {
  type BattleSlot,
  type Character,
  type LogEntry,
  type PartyMemberSpec,
  type RunState,
} from './types/run';

export type Action =
  | { type: 'START_RUN'; party: PartyMemberSpec[]; seed: number }
  | { type: 'START_BATTLE'; slot: BattleSlot }
  | { type: 'ROLL' }
  | { type: 'ENTER_FACES'; updates: { index: number; face: Face }[] }
  | { type: 'RECORD' }
  | { type: 'PASS' }
  | { type: 'LOCK' };

export type ReducerResult = {
  state: RunState;
  events: LogEntry[];
  rejected: string | null;
};

const MAX_PARTY = 4;

export function initialState(): RunState {
  return {
    version: 1,
    seed: 0,
    rngState: 0,
    floor: 1,
    phase: 'setup',
    party: [],
    initiative: [],
    turnIndex: 0,
    round: 1,
    table: emptyTable(),
    battle: null,
    upgrades: {
      combos: Object.fromEntries(COMBO_KEYS.map((key) => [key, 0])) as Record<
        ComboKey,
        UpgradeLevel
      >,
    },
    log: [],
  };
}

type Ctx = {
  state: RunState;
  rng: Rng;
  events: LogEntry[];
  nextLogId: number;
};

function openCtx(state: RunState): Ctx {
  return { state, rng: createRng(state.rngState), events: [], nextLogId: state.log.length };
}

function closeCtx(ctx: Ctx, patch: Partial<RunState>): RunState {
  return {
    ...ctx.state,
    ...patch,
    rngState: ctx.rng.state(),
    log: [...ctx.state.log, ...ctx.events],
  };
}

function log(ctx: Ctx, text: string): void {
  ctx.events.push({ id: ctx.nextLogId, text });
  ctx.nextLogId += 1;
}

function reject(state: RunState, reason: string): ReducerResult {
  return { state, events: [], rejected: reason };
}

function activeCharacterId(state: RunState): string | null {
  return state.initiative[state.turnIndex] ?? null;
}

function activeCharacter(state: RunState): Character | null {
  const id = activeCharacterId(state);
  return state.party.find((character) => character.id === id) ?? null;
}

function damageContext(state: RunState) {
  return {
    upgrades: state.upgrades.combos,
    enemy: state.battle?.enemy,
    floor: state.floor,
  };
}

function hitEnemy(state: RunState, amount: number): RunState {
  if (state.battle === null || amount <= 0) {
    return state;
  }
  const enemy = { ...state.battle.enemy, hp: state.battle.enemy.hp - amount };
  return { ...state, battle: { ...state.battle, enemy } };
}

function hurtCharacter(state: RunState, id: string, amount: number): RunState {
  const party = state.party.map((character) => {
    if (character.id !== id) {
      return character;
    }
    const hp = Math.max(0, character.hp - amount);
    return { ...character, hp, alive: hp > 0 };
  });
  return { ...state, party };
}

function resetTable(state: RunState): RunState {
  return { ...state, table: { ...emptyTable(), locksAvailable: state.table.locksAvailable } };
}

/** RULES.md §3.7: фиксированный порядок конца хода. */
function endTurn(ctx: Ctx, state: RunState): RunState {
  let current = state;
  const battle = current.battle;
  const actor = activeCharacter(current);
  if (battle === null || actor === null || battle.phase !== 'playerTurn') {
    return current;
  }

  const attack = enemyAttackDamage(battle.enemy, current.floor, ctx.rng);
  log(
    ctx,
    `${battle.enemy.monster} бьёт ${actor.name}: ${attack.total} (${attack.parts.join(', ')})`,
  );
  current = hurtCharacter(current, actor.id, attack.total);

  const spiked = spikedDamage(battle.enemy, current.floor, ctx.rng);
  if (spiked > 0) {
    log(ctx, `Шипастый отвечает ${actor.name}: ${spiked}`);
    current = hurtCharacter(current, actor.id, spiked);
  }

  const healed = healUndead(battle.enemy);
  if (healed !== battle.enemy.hp && current.battle !== null) {
    log(ctx, `Проклятый дом: нежить восстанавливает ${healed - battle.enemy.hp} HP`);
    current = { ...current, battle: { ...current.battle, enemy: { ...battle.enemy, hp: healed } } };
  }

  if (current.party.every((character) => !character.alive)) {
    log(ctx, 'Вся партия погибла. Забег обнуляется.');
    return { ...current, phase: 'lost', battle: { ...battle, phase: 'lost' } };
  }

  if (current.battle !== null && current.battle.enemy.hp <= 0) {
    log(ctx, `${battle.enemy.monster} повержен.`);
    return { ...current, battle: { ...current.battle, phase: 'won' } };
  }

  const aliveIds = current.party.filter((character) => character.alive).map((c) => c.id);
  let turnIndex = current.turnIndex;
  let round = current.round;
  for (let step = 1; step <= current.initiative.length; step += 1) {
    const candidate = (current.turnIndex + step) % current.initiative.length;
    const candidateId = current.initiative[candidate];
    if (candidateId && aliveIds.includes(candidateId)) {
      turnIndex = candidate;
      if (candidate <= current.turnIndex) {
        round += 1;
      }
      break;
    }
  }

  return { ...current, turnIndex, round };
}

function afterRoll(ctx: Ctx, state: RunState, rolled: ReturnType<typeof setFaces>): RunState {
  let current = { ...state, table: rolled.table };
  const battle = current.battle;
  if (battle === null) {
    return current;
  }
  current = { ...current, battle: { ...battle, rollsInBattle: battle.rollsInBattle + 1 } };

  const actor = activeCharacter(current);
  if (actor?.klass === 'knight' && battle.rollsInBattle === 0) {
    const instant = computeDamage(rolled.score.breakdown, damageContext(current));
    if (instant > 0) {
      log(ctx, `Рыцарь ${actor.name}: мгновенный урон ${instant}`);
      current = hitEnemy(current, instant);
    }
  }

  if (rolled.bust) {
    const locked = current.table.locked;
    log(ctx, `Сгорание. Закреплённый урон: ${locked}.`);
    current = hitEnemy(current, locked);
    current = resetTable(current);
    return endTurn(ctx, current);
  }

  return current;
}

export function reduce(state: RunState, action: Action): ReducerResult {
  switch (action.type) {
    case 'START_RUN': {
      if (action.party.length < 1 || action.party.length > MAX_PARTY) {
        return reject(state, `Партия должна быть от 1 до ${MAX_PARTY} персонажей`);
      }
      const party: Character[] = action.party.map((spec, index) => ({
        id: `c${index}`,
        name: spec.name,
        klass: spec.klass,
        hp: 100,
        maxHp: 100,
        alive: true,
      }));
      const next: RunState = {
        ...initialState(),
        seed: action.seed,
        rngState: action.seed >>> 0,
        phase: 'noBattle',
        party,
        initiative: party.map((character) => character.id),
      };
      const ctx = openCtx(next);
      log(ctx, `Забег начат. Партия: ${party.map((c) => c.name).join(', ')}.`);
      return { state: closeCtx(ctx, {}), events: ctx.events, rejected: null };
    }

    case 'START_BATTLE': {
      if (state.phase !== 'noBattle') {
        return reject(state, 'Новый бой можно начать только вне боя');
      }
      const ctx = openCtx(state);
      const enemy = makeEnemy(state.floor, action.slot, ctx.rng);
      log(ctx, `Бой: ${enemy.monster}, ${enemy.variant}, ${enemy.location}. HP ${enemy.hp}.`);
      const next: RunState = {
        ...closeCtx(ctx, {
          phase: 'battle',
          table: emptyTable(),
          battle: { enemy, slot: action.slot, rollsInBattle: 0, phase: 'playerTurn' },
        }),
      };
      return { state: next, events: ctx.events, rejected: null };
    }

    case 'ENTER_FACES':
    case 'ROLL': {
      if (
        state.phase !== 'battle' ||
        state.battle === null ||
        state.battle.phase !== 'playerTurn'
      ) {
        return reject(state, 'Бросок возможен только в бою и только в ход партии');
      }
      const ctx = openCtx(state);
      const status = classify(state.table);

      if (action.type === 'ROLL') {
        if (status.kind === 'choice') {
          return reject(
            state,
            'Точка выбора: добровольный бросок запрещён — ЗАПИСАТЬ, ПАС или ЗАКРЕПИТЬ',
          );
        }
        const targets =
          status.kind === 'empty' || status.kind === 'confirm'
            ? state.table.dice.map((die) => die.id)
            : status.rerollIds;
        const rolled = rollDice(state.table, targets, ctx.rng);
        const next = afterRoll(ctx, state, rolled);
        return { state: closeCtx(ctx, { ...pickState(next) }), events: ctx.events, rejected: null };
      }

      const rolled = setFaces(state.table, action.updates);
      const next = afterRoll(ctx, state, rolled);
      return { state: closeCtx(ctx, { ...pickState(next) }), events: ctx.events, rejected: null };
    }

    case 'RECORD': {
      if (
        state.phase !== 'battle' ||
        state.battle === null ||
        state.battle.phase !== 'playerTurn'
      ) {
        return reject(state, 'Записать результат можно только в бою');
      }
      const status = classify(state.table);
      if (status.kind !== 'choice') {
        return reject(state, 'Записать можно только в точке выбора: на столе 1–2 незачётные кости');
      }
      const ctx = openCtx(state);
      const damage = computeDamage(state.table.breakdown, damageContext(state));
      log(ctx, `Запись: ${damage} урона.`);
      let current = hitEnemy(state, damage);
      current = resetTable(current);
      current = endTurn(ctx, current);
      return {
        state: closeCtx(ctx, { ...pickState(current) }),
        events: ctx.events,
        rejected: null,
      };
    }

    case 'PASS': {
      if (
        state.phase !== 'battle' ||
        state.battle === null ||
        state.battle.phase !== 'playerTurn'
      ) {
        return reject(state, 'Пас возможен только в бою');
      }
      const ctx = openCtx(state);
      const actor = activeCharacter(state);
      log(ctx, `${actor?.name ?? 'Игрок'} пасует: стол и банк сохраняются.`);
      const current = endTurn(ctx, state);
      return {
        state: closeCtx(ctx, { ...pickState(current) }),
        events: ctx.events,
        rejected: null,
      };
    }

    case 'LOCK': {
      if (
        state.phase !== 'battle' ||
        state.battle === null ||
        state.battle.phase !== 'playerTurn'
      ) {
        return reject(state, 'Закрепить можно только в бою');
      }
      if (state.table.locksAvailable <= 0) {
        return reject(state, 'Закрепления на этот бой закончились');
      }
      const ctx = openCtx(state);
      log(ctx, `Закреплено: ${state.table.bank}.`);
      const current: RunState = {
        ...state,
        table: {
          ...state.table,
          locked: state.table.bank,
          locksAvailable: state.table.locksAvailable - 1,
        },
      };
      return {
        state: closeCtx(ctx, { ...pickState(current) }),
        events: ctx.events,
        rejected: null,
      };
    }
  }
}

function pickState(state: RunState): Partial<RunState> {
  return {
    phase: state.phase,
    party: state.party,
    initiative: state.initiative,
    turnIndex: state.turnIndex,
    round: state.round,
    table: state.table,
    battle: state.battle,
  };
}
```

Обрати внимание на две тонкости:

- `closeCtx` всегда проставляет `rngState` и дописывает `events` в `log`, поэтому каждое
  действие, использующее rng, обязано пройти через `openCtx`/`closeCtx`.
- `pickState` существует, чтобы `closeCtx` не перетирал поля, которые `endTurn` и
  `afterRoll` уже посчитали: передаём их явным списком.

- [ ] **Step 4: Запустить тесты**

Run: `npm run test --workspace @gm/engine`
Expected: все PASS. Если тест «гибель всей партии» или «смерть врага» не сходится за
ограниченное число итераций — это сигнал, что урон считается неверно; чини расчёт, а не
границы цикла.

- [ ] **Step 5: Проверить lint и typecheck**

```bash
npm run lint
npm run typecheck --workspace @gm/engine
```

Expected: без ошибок.

- [ ] **Step 6: Обновить `packages/engine/src/index.ts`**

Дополнить экспорт (не удаляя существующее):

```ts
export type { Action, ReducerResult } from './reducer';
export { initialState, reduce } from './reducer';
export type {
  BattleSlot,
  BattleState,
  Character,
  CharacterClass,
  CharacterId,
  DieOnTable,
  Enemy,
  Floor,
  LocationKind,
  LogEntry,
  MonsterKind,
  PartyMemberSpec,
  RunPhase,
  RunState,
  TableState,
  TableStatus,
  VariantKind,
} from './types/run';
export { UNDEAD_MONSTERS } from './types/run';
export { classify, emptyTable, rollDice, setFaces, DICE_IDS } from './rules/table';
export type { TableWithScore } from './rules/table';
export { computeDamage } from './rules/damage';
export type { DamageContext } from './rules/damage';
export { enemyAttackDamage, healUndead, spikedDamage } from './rules/combat';
export type { EnemyAttack } from './rules/combat';
export { FLOOR_TABLE, LOCATIONS, MONSTERS, VARIANTS, makeEnemy } from './gen/enemy';
```

- [ ] **Step 7: Прогнать все проверки**

```bash
npm run lint && npm run typecheck && npm test
```

Expected: всё зелёное.

- [ ] **Step 8: Commit**

```bash
git add packages/engine/src/reducer.ts packages/engine/test/reducer.test.ts packages/engine/src/index.ts
git commit -m "feat(engine): reducer — машина хода, банк, сгорание, бой и смерть партии"
```

---

## Самопроверка плана

**Покрытие канона для среза 3a:** §3.1 бросок и переброс только незачётных (Task 2, 6),
§3.3 обязательства и Дубль (Task 2, 6), §3.4 точка выбора и три действия (Task 6),
§3.5 сгорание с закреплённым уроном (Task 6), §3.6 подтверждение хода (Task 2, 6),
§3.7 конец хода в фиксированном порядке (Task 5, 6), §4 порядок множителей и фильтр
Призрачного (Task 3), §5 смерть партии (Task 6), §6.1 Рыцарь уровень 0 (Task 6),
§7 шкалы прокачки (Task 3), §8.2 таблицы этажей и Бронированный/Избитый (Task 4),
§8.3 разновидности в бою (Task 5).

**Что сознательно не покрыто и почему:** зачарования и прокачка Рыцаря 1–5 (срез 5),
артефакты/расходники/кубики (срез 7), карта этажей и награды (срез 4), UI/персист/undo
(срезы 3b и 8).

**Проверки каждого task:** `npm run test --workspace @gm/engine` после реализации,
в Task 6 дополнительно lint и typecheck.

---

## Поправки после исполнения (коммиты e36a029, 7faf5e8, d0944c1)

Код первичен; план ниже не переписывался построчно, фиксируются только расхождения:

- `ENTER_FACES` атомарен: множество индексов обязано точно равняться легальным целям
  `classify` (пустой стол и `confirm` → все 5, `forced`/`double` → `rerollIds`,
  `choice` → ввод запрещён). Частичный ввод запрещён канонно (§1, §3.3, §3.5).
  UI среза 3b обязан собирать все грани одного физического броска и отправлять одним
  действием.
- Рыцарь: мгновенный урон на первый ЛИЧНЫЙ бросок персонажа в бою —
  `BattleState.rolledInBattle: CharacterId[]`; `rollsInBattle` ведётся только как
  журнал бросков боя и триггером не является.
- Фильтр Призрачного вынесен в `applyGhostFilter(total, ctx)` и применяется также к
  закреплённому урону при сгорании.
- `startOfTurnSkippingDead`: мёртвый активный персонаж пропускает ход (§3.8), эффекты
  локации мёртвым не начисляются.
- `RunState.version` поднят до 2 (схема BattleState изменилась); миграции появятся
  вместе с персистом в срезе 8.
- Экспорт `index.ts` дополнен `applyGhostFilter`; `locationStartOfTurnDamage` и
  `makeEnemyFromSeed` намеренно не экспортируются.
