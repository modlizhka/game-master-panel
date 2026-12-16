# Срез 3b: Store и боевая раскладка — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Подключить движок среза 3a к интерфейсу: zustand-store поверх reducer'а, панель врага отдельной полосой сверху, карточки персонажей рядом снизу, стол с банком и действиями точки выбора в центре. Панель становится играбельной в бою.

**Architecture:** `packages/app/src/store/runStore.ts` — единственная точка владения `RunState`; компоненты только читают store и шлют `Action`. Физический ввод граней буферизуется локально (`useDiceTable` из среза 2 становится буфером ввода) и отправляется ОДНИМ `ENTER_FACES`, покрывающим все легальные цели броска (требование атомарности из среза 3a).

**Tech Stack:** React 19, Zustand 5 (новая зависимость `packages/app`), Vitest 5, Testing Library.

**Раскладка:** дизайн-спека §5 в редакции «враг сверху, партия снизу»
(`docs/superpowers/specs/2026-09-22-gm-panel-design.md`).

**Границы среза 3b:** без персиста и undo (срез 8), без карты этажей и наград (срез 4),
без зачарований Мага и прокачки Рыцаря (срез 5), без артефактов/расходников (срез 7).
Кнопка «новый бой» после победы врага появляется в срезе 4; в 3b победа рисуется
состоянием панели врага и журнала.

---

## Структура файлов

```
packages/app/src/
├─ store/runStore.ts          # zustand: state, rejected, dispatch
├─ widgets/enemyLabels.ts     # русские подписи монстров/разновидностей/локаций
├─ widgets/HpBar.tsx          # полоса здоровья (враг и персонажи)
├─ panels/EnemyPanel.tsx      # верхняя панель врага
├─ panels/PartyPanel.tsx      # нижний ряд карточек персонажей
├─ panels/ActionBar.tsx       # ЗАПИСАТЬ / ПАС / ЗАКРЕПИТЬ / БРОСОК / ПРИНЯТЬ БРОСОК
├─ panels/BankPanel.tsx       # банк, закреплённое, разбивка, превью урона записи
packages/app/test/
├─ runStore.test.ts
├─ enemyLabels.test.ts
├─ HpBar.test.tsx
├─ EnemyPanel.test.tsx
├─ PartyPanel.test.tsx
├─ ActionBar.test.tsx
└─ App.battle.test.tsx        # интеграция: физический и виртуальный потоки боя
```

`packages/engine/src/index.ts` дополняется одним экспортом: `legalEnterIndices`.

---

### Task 1: Store поверх reducer'а

**Files:**

- Modify: `packages/app/package.json` (добавить `zustand: ^5.0.0` в dependencies)
- Modify: `packages/engine/src/index.ts` (добавить экспорт `legalEnterIndices`)
- Modify: `packages/engine/src/reducer.ts` (экспортировать `legalEnterIndices`, убрав приватность; тело не менять)
- Create: `packages/app/src/store/runStore.ts`
- Test: `packages/app/test/runStore.test.ts`

- [ ] **Step 1: Написать падающий тест `packages/app/test/runStore.test.ts`**

```ts
import { describe, expect, it, beforeEach } from 'vitest';
import { useRun } from '../src/store/runStore';

const PARTY = [
  { name: 'Тор', klass: 'knight' as const },
  { name: 'Мира', klass: 'mage' as const },
];

function reset(seed = 1): void {
  useRun.getState().dispatch({ type: 'START_RUN', party: PARTY, seed });
}

beforeEach(() => {
  useRun.setState({ state: useRun.getState().initial(), rejected: null });
});

describe('runStore', () => {
  it('стартует в фазе setup без отклонений', () => {
    expect(useRun.getState().state.phase).toBe('setup');
    expect(useRun.getState().rejected).toBe(null);
  });

  it('dispatch применяет действие к состоянию', () => {
    reset();
    expect(useRun.getState().state.phase).toBe('noBattle');
    expect(useRun.getState().state.party.map((c) => c.name)).toEqual(['Тор', 'Мира']);
  });

  it('нелегальное действие не меняет состояние и отдаёт причину в rejected', () => {
    reset();
    const before = useRun.getState().state;
    useRun.getState().dispatch({ type: 'RECORD' });
    expect(useRun.getState().state).toBe(before);
    expect(useRun.getState().rejected).not.toBe(null);
  });

  it('успешное действие сбрасывает rejected', () => {
    reset();
    useRun.getState().dispatch({ type: 'RECORD' });
    expect(useRun.getState().rejected).not.toBe(null);
    useRun.getState().dispatch({ type: 'START_BATTLE', slot: 1 });
    expect(useRun.getState().rejected).toBe(null);
    expect(useRun.getState().state.phase).toBe('battle');
  });

  it('dispatch детерминирован по сиду', () => {
    reset(4242);
    useRun.getState().dispatch({ type: 'START_BATTLE', slot: 1 });
    useRun.getState().dispatch({ type: 'ROLL' });
    const a = useRun.getState().state.table.dice.map((d) => d.face);

    useRun.setState({ state: useRun.getState().initial(), rejected: null });
    reset(4242);
    useRun.getState().dispatch({ type: 'START_BATTLE', slot: 1 });
    useRun.getState().dispatch({ type: 'ROLL' });
    expect(useRun.getState().state.table.dice.map((d) => d.face)).toEqual(a);
  });
});
```

- [ ] **Step 2: Запустить тест и убедиться, что он падает**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модуля `../src/store/runStore`.

- [ ] **Step 3: Добавить зависимость zustand и экспорт engine**

В `packages/app/package.json` в `dependencies` добавить `"zustand": "^5.0.0"`.

В `packages/engine/src/reducer.ts` заменить `function legalEnterIndices(` на
`export function legalEnterIndices(`.

В `packages/engine/src/index.ts` в блок экспорта reducer'а добавить `legalEnterIndices`:

```ts
export { initialState, reduce, legalEnterIndices } from './reducer';
```

Выполнить `npm install`.

- [ ] **Step 4: Реализовать `packages/app/src/store/runStore.ts`**

```ts
import { create } from 'zustand';
import { initialState, reduce, type Action, type RunState } from '@gm/engine';

export type RunStore = {
  state: RunState;
  /** причина отклонения последнего действия, null если действие применилось */
  rejected: string | null;
  dispatch(action: Action): void;
  initial(): RunState;
};

/**
 * Единственная точка владения RunState в приложении.
 * Компоненты читают state и шлют Action; reducer остаётся чистым в engine.
 */
export const useRun = create<RunStore>()((set, get) => ({
  state: initialState(),
  rejected: null,
  dispatch: (action: Action): void => {
    const result = reduce(get().state, action);
    set({ state: result.state, rejected: result.rejected });
  },
  initial: (): RunState => initialState(),
}));
```

- [ ] **Step 5: Запустить тесты и проверки**

```bash
npm run test --workspace @gm/app
npm run typecheck
npm run lint
```

Expected: всё зелёное.

- [ ] **Step 6: Commit**

```bash
git add packages/app/package.json packages/app/src/store/runStore.ts packages/app/test/runStore.test.ts packages/engine/src/index.ts packages/engine/src/reducer.ts package.json package-lock.json
git commit -m "feat(app): zustand-store поверх reducer'а engine"
```

---

### Task 2: Подписи врага и HpBar

**Files:**

- Create: `packages/app/src/widgets/enemyLabels.ts`
- Create: `packages/app/src/widgets/HpBar.tsx`
- Test: `packages/app/test/enemyLabels.test.ts`
- Test: `packages/app/test/HpBar.test.tsx`

- [ ] **Step 1: Написать падающие тесты**

`packages/app/test/enemyLabels.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  LOCATION_LABELS,
  MONSTER_LABELS,
  VARIANT_LABELS,
  enemyTitle,
} from '../src/widgets/enemyLabels';

describe('enemyLabels', () => {
  it('покрывает все виды монстров, разновидностей и локаций', () => {
    expect(Object.keys(MONSTER_LABELS)).toHaveLength(6);
    expect(Object.keys(VARIANT_LABELS)).toHaveLength(6);
    expect(Object.keys(LOCATION_LABELS)).toHaveLength(6);
  });

  it('enemyTitle собирает имя и разновидность', () => {
    expect(
      enemyTitle({
        monster: 'skeleton',
        variant: 'blazing',
        location: 'volcano',
        hp: 1,
        maxHp: 1,
        damageDice: 1,
        isUndead: true,
      }),
    ).toBe('Скелет Пылающий');
  });

  it('подписи на русском и не пустые', () => {
    for (const labels of [MONSTER_LABELS, VARIANT_LABELS, LOCATION_LABELS]) {
      for (const value of Object.values(labels)) {
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });
});
```

`packages/app/test/HpBar.test.tsx`:

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { HpBar } from '../src/widgets/HpBar';

describe('HpBar', () => {
  it('показывает текущее и максимальное значение', () => {
    render(<HpBar current={187} max={300} />);
    expect(screen.getByTestId('hp-text').textContent).toBe('187 / 300');
  });

  it('ширина полосы пропорциональна доле', () => {
    render(<HpBar current={50} max={100} />);
    expect(screen.getByTestId('hp-fill').style.width).toBe('50%');
  });

  it('не уходит в отрицательную ширину', () => {
    render(<HpBar current={-10} max={100} />);
    expect(screen.getByTestId('hp-fill').style.width).toBe('0%');
  });

  it('не превышает 100%', () => {
    render(<HpBar current={150} max={100} />);
    expect(screen.getByTestId('hp-fill').style.width).toBe('100%');
  });
});
```

- [ ] **Step 2: Запустить тесты и убедиться, что они падают**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модулей.

- [ ] **Step 3: Реализовать `packages/app/src/widgets/enemyLabels.ts`**

```ts
import type { Enemy, LocationKind, MonsterKind, VariantKind } from '@gm/engine';

export const MONSTER_LABELS: Record<MonsterKind, string> = {
  skeleton: 'Скелет',
  zombie: 'Зомби',
  wolf: 'Волк',
  bear: 'Медведь',
  bandit: 'Бандит',
  goblin: 'Гоблин',
};

export const VARIANT_LABELS: Record<VariantKind, string> = {
  blazing: 'Пылающий',
  frozen: 'Замороженный',
  spiked: 'Шипастый',
  armored: 'Бронированный',
  ghostly: 'Призрачный',
  beaten: 'Избитый',
};

export const LOCATION_LABELS: Record<LocationKind, string> = {
  volcano: 'Вулкан',
  iceberg: 'Айсберг',
  swamp: 'Болото',
  hauntedHouse: 'Проклятый старый дом',
  clearing: 'Полянка',
  desert: 'Пустыня',
};

export function enemyTitle(enemy: Enemy): string {
  return `${MONSTER_LABELS[enemy.monster]} ${VARIANT_LABELS[enemy.variant]}`;
}
```

- [ ] **Step 4: Реализовать `packages/app/src/widgets/HpBar.tsx`**

```tsx
import './HpBar.css';

export type HpBarProps = {
  current: number;
  max: number;
};

export function HpBar({ current, max }: HpBarProps) {
  const ratio = max <= 0 ? 0 : Math.min(100, Math.max(0, (current / max) * 100));
  return (
    <div className="hpbar">
      <div className="hpbar__track">
        <div className="hpbar__fill" data-testid="hp-fill" style={{ width: `${ratio}%` }} />
      </div>
      <span className="hpbar__text" data-testid="hp-text">
        {current} / {max}
      </span>
    </div>
  );
}
```

- [ ] **Step 5: Реализовать `packages/app/src/widgets/HpBar.css`**

```css
.hpbar {
  display: flex;
  align-items: center;
  gap: 10px;
}

.hpbar__track {
  flex: 1;
  height: 10px;
  background: var(--bg, #0e1116);
  border-radius: 5px;
  overflow: hidden;
}

.hpbar__fill {
  height: 100%;
  background: var(--red, #c0453a);
  border-radius: 5px;
  transition: width 0.15s ease;
}

.hpbar__text {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--text-dim, #8fa3bf);
  min-width: 76px;
  text-align: right;
}
```

- [ ] **Step 6: Запустить тесты**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/app/src/widgets/enemyLabels.ts packages/app/src/widgets/HpBar.tsx packages/app/src/widgets/HpBar.css packages/app/test/enemyLabels.test.ts packages/app/test/HpBar.test.tsx
git commit -m "feat(app): подписи врага и полоса здоровья"
```

---

### Task 3: Панель врага сверху и карточки партии снизу

**Files:**

- Create: `packages/app/src/panels/EnemyPanel.tsx`
- Create: `packages/app/src/panels/EnemyPanel.css`
- Create: `packages/app/src/panels/PartyPanel.tsx`
- Create: `packages/app/src/panels/PartyPanel.css`
- Test: `packages/app/test/EnemyPanel.test.tsx`
- Test: `packages/app/test/PartyPanel.test.tsx`

- [ ] **Step 1: Написать падающие тесты**

`packages/app/test/EnemyPanel.test.tsx`:

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Enemy } from '@gm/engine';
import { EnemyPanel } from '../src/panels/EnemyPanel';

const enemy: Enemy = {
  monster: 'skeleton',
  variant: 'blazing',
  location: 'volcano',
  hp: 187,
  maxHp: 300,
  damageDice: 2,
  isUndead: true,
};

describe('EnemyPanel', () => {
  it('показывает имя, разновидность и локацию', () => {
    render(<EnemyPanel enemy={enemy} floor={2} />);
    expect(screen.getByTestId('enemy-title').textContent).toBe('Скелет Пылающий');
    expect(screen.getByTestId('enemy-location').textContent).toContain('Вулкан');
  });

  it('показывает HP и атаку', () => {
    render(<EnemyPanel enemy={enemy} floor={2} />);
    expect(screen.getByTestId('hp-text').textContent).toBe('187 / 300');
    expect(screen.getByTestId('enemy-attack').textContent).toContain('2д6');
  });

  it('для Призрачного показывает порог урона', () => {
    render(<EnemyPanel enemy={{ ...enemy, variant: 'ghostly' }} floor={3} />);
    expect(screen.getByTestId('enemy-ghost').textContent).toContain('150');
  });

  it('для не-Призрачного порога нет', () => {
    render(<EnemyPanel enemy={enemy} floor={3} />);
    expect(screen.queryByTestId('enemy-ghost')).toBe(null);
  });

  it('помечает нежить', () => {
    render(<EnemyPanel enemy={enemy} floor={1} />);
    expect(screen.getByTestId('enemy-undead').textContent).toContain('нежить');
  });

  it('вне боя показывает заглушку', () => {
    render(<EnemyPanel enemy={null} floor={1} />);
    expect(screen.getByTestId('enemy-empty').textContent).toContain('Врага нет');
  });

  it('мёртвый враг помечается поверженным', () => {
    render(<EnemyPanel enemy={{ ...enemy, hp: 0 }} floor={1} />);
    expect(screen.getByTestId('enemy-dead').textContent).toContain('повержен');
  });
});
```

`packages/app/test/PartyPanel.test.tsx`:

```tsx
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Character } from '@gm/engine';
import { PartyPanel } from '../src/panels/PartyPanel';

const party: Character[] = [
  { id: 'c0', name: 'Тор', klass: 'knight', hp: 78, maxHp: 100, alive: true },
  { id: 'c1', name: 'Мира', klass: 'mage', hp: 0, maxHp: 100, alive: false },
];

describe('PartyPanel', () => {
  it('рисует карточку на каждого персонажа', () => {
    render(<PartyPanel party={party} activeId="c0" round={3} />);
    expect(screen.getAllByTestId(/character-card-/)).toHaveLength(2);
    expect(screen.getByTestId('character-card-c0').textContent).toContain('Тор');
    expect(screen.getByTestId('character-card-c1').textContent).toContain('Мира');
  });

  it('показывает класс и HP', () => {
    render(<PartyPanel party={party} activeId="c0" round={3} />);
    expect(screen.getByTestId('character-card-c0').textContent).toContain('Рыцарь');
    expect(screen.getByTestId('character-card-c0').textContent).toContain('78 / 100');
  });

  it('подсвечивает активного по инициативе', () => {
    render(<PartyPanel party={party} activeId="c0" round={3} />);
    expect(screen.getByTestId('character-card-c0').className).toContain('card--active');
    expect(screen.getByTestId('character-card-c1').className).not.toContain('card--active');
  });

  it('мёртвый персонаж затемнён и помечен', () => {
    render(<PartyPanel party={party} activeId="c0" round={3} />);
    expect(screen.getByTestId('character-card-c1').className).toContain('card--dead');
    expect(screen.getByTestId('character-card-c1').textContent).toContain('мёртв');
  });

  it('показывает номер раунда', () => {
    render(<PartyPanel party={party} activeId="c0" round={3} />);
    expect(screen.getByTestId('party-round').textContent).toContain('3');
  });
});
```

- [ ] **Step 2: Запустить тесты и убедиться, что они падают**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет модулей.

- [ ] **Step 3: Реализовать `packages/app/src/panels/EnemyPanel.tsx`**

```tsx
import type { Enemy, Floor } from '@gm/engine';
import { HpBar } from '../widgets/HpBar';
import { LOCATION_LABELS, enemyTitle } from '../widgets/enemyLabels';
import './EnemyPanel.css';

export type EnemyPanelProps = {
  enemy: Enemy | null;
  floor: Floor;
};

/** Верхняя панель врага: характеристики строго сверху, отдельной полосой. */
export function EnemyPanel({ enemy, floor }: EnemyPanelProps) {
  if (enemy === null) {
    return (
      <section className="enemy" data-testid="enemy-empty">
        Врага нет — бой не начат
      </section>
    );
  }

  return (
    <section className="enemy">
      <div className="enemy__head">
        <span className="enemy__title" data-testid="enemy-title">
          {enemyTitle(enemy)}
        </span>
        <span className="enemy__location" data-testid="enemy-location">
          {LOCATION_LABELS[enemy.location]} · этаж {floor}
        </span>
        {enemy.isUndead ? (
          <span className="enemy__tag" data-testid="enemy-undead">
            нежить
          </span>
        ) : null}
        {enemy.hp <= 0 ? (
          <span className="enemy__tag enemy__tag--dead" data-testid="enemy-dead">
            повержен
          </span>
        ) : null}
      </div>
      <div className="enemy__body">
        <HpBar current={Math.max(0, enemy.hp)} max={enemy.maxHp} />
        <span className="enemy__attack" data-testid="enemy-attack">
          атака {enemy.damageDice}д6
        </span>
        {enemy.variant === 'ghostly' ? (
          <span className="enemy__ghost" data-testid="enemy-ghost">
            урон меньше {50 * floor} не проходит
          </span>
        ) : null}
      </div>
    </section>
  );
}
```

- [ ] **Step 4: Реализовать `packages/app/src/panels/EnemyPanel.css`**

```css
.enemy {
  background: var(--panel, #151a24);
  border: 1px solid var(--border, #2b3444);
  border-radius: 8px;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.enemy__head {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
}

.enemy__title {
  font-size: 16px;
  font-weight: 800;
  color: #f2d5d5;
}

.enemy__location {
  color: var(--text-mute, #6c7a8f);
  font-size: 12px;
}

.enemy__tag {
  font-size: 10px;
  letter-spacing: 1px;
  text-transform: uppercase;
  color: #c9a24b;
  border: 1px solid #c9a24b;
  border-radius: 9px;
  padding: 1px 7px;
}

.enemy__tag--dead {
  color: var(--green, #7dc47d);
  border-color: var(--green, #7dc47d);
}

.enemy__body {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}

.enemy__body .hpbar {
  flex: 1;
  min-width: 220px;
}

.enemy__attack {
  color: var(--text-dim, #8fa3bf);
  font-size: 12px;
}

.enemy__ghost {
  color: #a98fd4;
  font-size: 11px;
}
```

- [ ] **Step 5: Реализовать `packages/app/src/panels/PartyPanel.tsx`**

```tsx
import type { Character, CharacterId } from '@gm/engine';
import { HpBar } from '../widgets/HpBar';
import './PartyPanel.css';

const CLASS_LABELS: Record<Character['klass'], string> = {
  knight: 'Рыцарь',
  mage: 'Маг',
};

export type PartyPanelProps = {
  party: Character[];
  activeId: CharacterId | null;
  round: number;
};

/** Нижний ряд карточек персонажей: характеристики всей партии снизу. */
export function PartyPanel({ party, activeId, round }: PartyPanelProps) {
  return (
    <section className="party">
      <div className="party__head">
        <span className="party__label">ПАРТИЯ</span>
        <span className="party__round" data-testid="party-round">
          раунд {round}
        </span>
      </div>
      <div className="party__cards">
        {party.map((character) => {
          const classes = ['card'];
          if (character.id === activeId) {
            classes.push('card--active');
          }
          if (!character.alive) {
            classes.push('card--dead');
          }
          return (
            <article
              className={classes.join(' ')}
              key={character.id}
              data-testid={`character-card-${character.id}`}
            >
              <header className="card__head">
                <span className="card__name">{character.name}</span>
                <span className="card__klass">{CLASS_LABELS[character.klass]}</span>
              </header>
              <HpBar current={character.hp} max={character.maxHp} />
              <footer className="card__foot">
                {character.alive ? (
                  character.id === activeId ? (
                    <span className="card__turn">ходит сейчас</span>
                  ) : null
                ) : (
                  <span className="card__dead-label">мёртв</span>
                )}
              </footer>
            </article>
          );
        })}
      </div>
    </section>
  );
}
```

- [ ] **Step 6: Реализовать `packages/app/src/panels/PartyPanel.css`**

```css
.party {
  background: var(--panel, #151a24);
  border: 1px solid var(--border, #2b3444);
  border-radius: 8px;
  padding: 10px 14px;
}

.party__head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 8px;
}

.party__label {
  color: var(--text-mute, #6c7a8f);
  font-size: 10px;
  letter-spacing: 1px;
}

.party__round {
  color: var(--text-dim, #8fa3bf);
  font-size: 11px;
}

.party__cards {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.card {
  flex: 1 1 180px;
  max-width: 260px;
  background: var(--panel-alt, #1a1f2b);
  border: 1px solid var(--border, #2b3444);
  border-left: 3px solid var(--border, #2b3444);
  border-radius: 6px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.card--active {
  border-left-color: var(--green, #7dc47d);
  background: #16211a;
}

.card--dead {
  opacity: 0.55;
}

.card__head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}

.card__name {
  font-weight: 700;
  color: var(--text, #dfe7f2);
  font-size: 13px;
}

.card__klass {
  color: var(--text-mute, #6c7a8f);
  font-size: 11px;
}

.card__foot {
  min-height: 14px;
  font-size: 10px;
}

.card__turn {
  color: var(--green, #7dc47d);
}

.card__dead-label {
  color: var(--red, #c0453a);
  text-transform: uppercase;
  letter-spacing: 1px;
}
```

- [ ] **Step 7: Запустить тесты**

Run: `npm run test --workspace @gm/app`
Expected: все PASS.

- [ ] **Step 8: Commit**

```bash
git add packages/app/src/panels/EnemyPanel.tsx packages/app/src/panels/EnemyPanel.css packages/app/src/panels/PartyPanel.tsx packages/app/src/panels/PartyPanel.css packages/app/test/EnemyPanel.test.tsx packages/app/test/PartyPanel.test.tsx
git commit -m "feat(app): панель врага сверху и карточки партии снизу"
```

---

### Task 4: Банк, действия и сборка экрана

**Files:**

- Create: `packages/app/src/panels/BankPanel.tsx`
- Create: `packages/app/src/panels/ActionBar.tsx`
- Create: `packages/app/src/panels/ActionBar.css`
- Modify: `packages/app/src/panels/DiceTable.tsx` (буфер физического ввода + запрет правки нелегальных костей)
- Modify: `packages/app/src/hooks/useDiceTable.ts` (роль буфера: `legalIndices` и сброс буфера)
- Modify: `packages/app/src/App.tsx` (новая раскладка: враг сверху, стол+банк в центре, партия снизу)
- Delete: `packages/app/test/App.test.tsx` (тесты среза 2 про старый App; заменяются App.battle.test.tsx)
- Modify: `packages/app/src/styles.css` (сетка раскладки)
- Test: `packages/app/test/ActionBar.test.tsx`
- Test: `packages/app/test/App.battle.test.tsx`

- [ ] **Step 1: Написать падающие тесты**

`packages/app/test/ActionBar.test.tsx`:

```tsx
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TableStatus } from '@gm/engine';
import { ActionBar } from '../src/panels/ActionBar';

function props(status: TableStatus, patch: Partial<Parameters<typeof ActionBar>[0]> = {}) {
  return {
    status,
    mode: 'physical' as const,
    locksAvailable: 1,
    inBattle: true,
    bufferComplete: true,
    recordDamage: 205,
    onRecord: vi.fn(),
    onPass: vi.fn(),
    onLock: vi.fn(),
    onRoll: vi.fn(),
    onAcceptBuffer: vi.fn(),
    ...patch,
  };
}

describe('ActionBar', () => {
  it('в точке выбора доступны ЗАПИСАТЬ, ПАС, ЗАКРЕПИТЬ и принятие буфера', () => {
    render(<ActionBar {...props({ kind: 'choice' })} />);
    expect(screen.getByTestId('record-button')).toBeEnabled();
    expect(screen.getByTestId('pass-button')).toBeEnabled();
    expect(screen.getByTestId('lock-button')).toBeEnabled();
    expect(screen.getByTestId('accept-button')).toBeEnabled();
    expect(screen.queryByTestId('roll-button')).toBe(null);
  });

  it('ЗАПИСАТЬ показывает превью урона', () => {
    render(<ActionBar {...props({ kind: 'choice' })} />);
    expect(screen.getByTestId('record-button').textContent).toContain('205');
  });

  it('при обязательном перебросе запись заблокирована с причиной, закрепление доступно', () => {
    render(<ActionBar {...props({ kind: 'forced', rerollIds: ['d2', 'd3', 'd4'] })} />);
    expect(screen.getByTestId('record-button')).toBeDisabled();
    expect(screen.getByTestId('lock-button')).toBeEnabled();
    expect(screen.getByTestId('action-reason').textContent).toContain('обязан перебросить');
  });

  it('в виртуальном режиме при обязательном перебросе есть БРОСОК', () => {
    render(<ActionBar {...props({ kind: 'forced', rerollIds: ['d2'] }, { mode: 'virtual' })} />);
    expect(screen.getByTestId('roll-button')).toBeEnabled();
    expect(screen.queryByTestId('accept-button')).toBe(null);
  });

  it('в точке выбора виртуальный БРОСОК заблокирован с причиной', () => {
    render(<ActionBar {...props({ kind: 'choice' }, { mode: 'virtual' })} />);
    expect(screen.getByTestId('roll-button')).toBeDisabled();
    expect(screen.getByTestId('action-reason').textContent).toContain('точка выбора');
  });

  it('без закреплений ЗАКРЕПИТЬ заблокирован', () => {
    render(<ActionBar {...props({ kind: 'choice' }, { locksAvailable: 0 })} />);
    expect(screen.getByTestId('lock-button')).toBeDisabled();
  });

  it('незаполненный буфер физического ввода блокирует принятие и запись', () => {
    render(
      <ActionBar
        {...props({ kind: 'forced', rerollIds: ['d2', 'd3'] }, { bufferComplete: false })}
      />,
    );
    expect(screen.getByTestId('accept-button')).toBeDisabled();
  });

  it('вне боя все действия заблокированы', () => {
    render(<ActionBar {...props({ kind: 'empty' }, { inBattle: false })} />);
    expect(screen.getByTestId('pass-button')).toBeDisabled();
    expect(screen.getByTestId('record-button')).toBeDisabled();
  });

  it('клики вызывают соответствующие обработчики', async () => {
    const user = userEvent.setup();
    const handlers = props({ kind: 'choice' });
    render(<ActionBar {...handlers} />);
    await user.click(screen.getByTestId('record-button'));
    await user.click(screen.getByTestId('pass-button'));
    await user.click(screen.getByTestId('lock-button'));
    expect(handlers.onRecord).toHaveBeenCalledTimes(1);
    expect(handlers.onPass).toHaveBeenCalledTimes(1);
    expect(handlers.onLock).toHaveBeenCalledTimes(1);
  });
});
```

`packages/app/test/App.battle.test.tsx`:

```tsx
import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App';
import { useRun } from '../src/store/runStore';

const PARTY = [
  { name: 'Тор', klass: 'knight' as const },
  { name: 'Мира', klass: 'mage' as const },
];

beforeEach(() => {
  useRun.setState({ state: useRun.getState().initial(), rejected: null });
});

async function startBattle(user: ReturnType<typeof userEvent.setup>, seed = 10): Promise<void> {
  await user.click(screen.getByTestId('setup-start'));
  await user.click(screen.getByTestId('start-battle'));
  void seed;
}

describe('App — боевая раскладка', () => {
  it('до начала забега показывает форму создания партии', () => {
    render(<App />);
    expect(screen.getByTestId('setup-start')).toBeTruthy();
    expect(screen.getByTestId('enemy-empty').textContent).toContain('Врага нет');
  });

  it('после старта боя показывает панель врага сверху и карточки партии снизу', async () => {
    const user = userEvent.setup();
    render(<App />);
    await startBattle(user);
    expect(screen.getByTestId('enemy-title')).toBeTruthy();
    expect(screen.getAllByTestId(/character-card-/)).toHaveLength(2);
    expect(screen.getByTestId('party-round')).toBeTruthy();
  });

  it('виртуальный БРОСОК заполняет все легальные кости и считает банк', async () => {
    const user = userEvent.setup();
    render(<App />);
    await startBattle(user);
    await user.click(screen.getByTestId('mode-virtual'));
    await user.click(screen.getByTestId('roll-button'));
    expect(screen.getByTestId('rolled-count').textContent).toBe('5 / 5');
    const total = Number(screen.getByTestId('total').textContent);
    expect(total).toBeGreaterThanOrEqual(0);
  });

  it('физический ввод отправляется одним действием и только по легальным костям', async () => {
    const user = userEvent.setup();
    render(<App />);
    await startBattle(user);
    const die = screen.getByTestId('die-0');
    await user.click(die);
    expect(screen.getByTestId('accept-button')).toBeDisabled();
    for (let index = 1; index < 5; index += 1) {
      await user.click(screen.getByTestId(`die-${index}`));
    }
    expect(screen.getByTestId('accept-button')).toBeEnabled();
    await user.click(screen.getByTestId('accept-button'));
    expect(screen.getByTestId('rolled-count').textContent).toBe('5 / 5');
  });

  it('нелегальное действие показывает причину, а не молчит', async () => {
    const user = userEvent.setup();
    render(<App />);
    await startBattle(user);
    await user.click(screen.getByTestId('mode-virtual'));
    await user.click(screen.getByTestId('roll-button'));
    const status = useRun.getState().state.table;
    expect(status.dice.some((die) => die.face !== null)).toBe(true);
    const record = screen.getByTestId('record-button');
    if (record.getAttribute('disabled') !== null) {
      expect(screen.getByTestId('action-reason').textContent!.length).toBeGreaterThan(0);
    }
  });

  it('ПАС передаёт ход следующей карточке', async () => {
    const user = userEvent.setup();
    render(<App />);
    await startBattle(user);
    const before = useRun.getState().state.turnIndex;
    await user.click(screen.getByTestId('pass-button'));
    expect(useRun.getState().state.turnIndex).not.toBe(before);
    expect(screen.getByTestId('character-card-c1').className).toContain('card--active');
  });

  it('журнал боя виден на экране', async () => {
    const user = userEvent.setup();
    render(<App />);
    await startBattle(user);
    expect(screen.getByTestId('log').textContent).toContain('Бой:');
  });
});
```

- [ ] **Step 2: Запустить тесты и убедиться, что они падают**

Run: `npm run test --workspace @gm/app`
Expected: FAIL — нет ActionBar/BankPanel и новой раскладки App.

- [ ] **Step 3: Реализовать `packages/app/src/panels/ActionBar.tsx`**

```tsx
import type { TableStatus } from '@gm/engine';
import './ActionBar.css';

export type ActionBarProps = {
  status: TableStatus;
  mode: 'physical' | 'virtual';
  locksAvailable: number;
  inBattle: boolean;
  /** физический буфер заполнен ровно по легальным целям */
  bufferComplete: boolean;
  recordDamage: number;
  onRecord(): void;
  onPass(): void;
  onLock(): void;
  onRoll(): void;
  onAcceptBuffer(): void;
};

function reasonFor(status: TableStatus, inBattle: boolean): string | null {
  if (!inBattle) {
    return 'Бой не начат';
  }
  if (status.kind === 'forced') {
    return `обязан перебросить: ${status.rerollIds.length} незачётные на столе`;
  }
  if (status.kind === 'confirm') {
    return 'подтверждение хода: бросить все 5';
  }
  if (status.kind === 'double') {
    return 'Дубль: обязан перебросить пару';
  }
  return null;
}

export function ActionBar({
  status,
  mode,
  locksAvailable,
  inBattle,
  bufferComplete,
  recordDamage,
  onRecord,
  onPass,
  onLock,
  onRoll,
  onAcceptBuffer,
}: ActionBarProps) {
  const atChoice = status.kind === 'choice';
  const reason = reasonFor(status, inBattle);
  const mustRoll =
    status.kind === 'forced' || status.kind === 'double' || status.kind === 'confirm';

  return (
    <div className="actions">
      <div className="actions__row">
        <button
          type="button"
          className="action action--record"
          data-testid="record-button"
          disabled={!inBattle || !atChoice}
          onClick={onRecord}
        >
          ЗАПИСАТЬ · {recordDamage}
        </button>
        <button
          type="button"
          className="action action--ghost"
          data-testid="pass-button"
          disabled={!inBattle}
          onClick={onPass}
        >
          ПАС
        </button>
        <button
          type="button"
          className="action action--lock"
          data-testid="lock-button"
          disabled={!inBattle || locksAvailable <= 0}
          onClick={onLock}
        >
          🔒 ЗАКРЕПИТЬ
        </button>
        {mode === 'virtual' ? (
          <button
            type="button"
            className="action"
            data-testid="roll-button"
            disabled={!inBattle || !mustRoll}
            onClick={onRoll}
          >
            БРОСОК
          </button>
        ) : (
          <button
            type="button"
            className="action"
            data-testid="accept-button"
            disabled={!inBattle || !mustRoll || !bufferComplete}
            onClick={onAcceptBuffer}
          >
            ПРИНЯТЬ БРОСОК
          </button>
        )}
      </div>
      <p className="actions__reason" data-testid="action-reason">
        {reason ?? (atChoice ? 'точка выбора: запиши, пасуй или закрепи' : '')}
      </p>
    </div>
  );
}
```

- [ ] **Step 4: Реализовать `packages/app/src/panels/ActionBar.css`**

```css
.actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
}

.actions__row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: center;
}

.actions .action:disabled {
  opacity: 0.4;
  cursor: not-allowed;
  filter: none;
}

.action--record {
  background: #2f6b3a;
  color: #fff;
}

.action--lock {
  background: #4a3a1e;
  color: var(--gold, #e8c07d);
}

.actions__reason {
  margin: 0;
  min-height: 14px;
  color: #c9a24b;
  font-size: 11px;
  text-align: center;
}
```

- [ ] **Step 5: Реализовать `packages/app/src/panels/BankPanel.tsx`**

```tsx
import { classify, computeDamage, type RunState } from '@gm/engine';
import { ComboBreakdown } from '../widgets/ComboBreakdown';

export type BankPanelProps = {
  state: RunState;
};

/** Банк, закреплённое и разбивка; превью урона записи считает engine. */
export function BankPanel({ state }: BankPanelProps) {
  const status = classify(state.table);
  const recordDamage =
    status.kind === 'choice'
      ? computeDamage(state.table.breakdown, {
          upgrades: state.upgrades.combos,
          enemy: state.battle?.enemy,
          floor: state.floor,
        })
      : 0;

  return (
    <div className="bank">
      <div className="bank__row">
        <div className="bank__cell">
          <span className="bank__label">БАНК</span>
          <span className="bank__value" data-testid="bank-value">
            {state.table.bank}
          </span>
        </div>
        <div className="bank__cell">
          <span className="bank__label">ЗАКРЕПЛЕНО</span>
          <span className="bank__value bank__value--locked" data-testid="locked-value">
            {state.table.locked > 0 ? state.table.locked : '—'}
          </span>
        </div>
        <div className="bank__cell">
          <span className="bank__label">ЗАКРЕПЛЕНИЙ</span>
          <span className="bank__value" data-testid="locks-value">
            {state.table.locksAvailable}
          </span>
        </div>
      </div>
      <ComboBreakdown breakdown={state.table.breakdown} total={state.table.bank} />
      <span className="bank__preview" data-testid="record-preview">
        {status.kind === 'choice' ? `запись нанесёт ${recordDamage}` : ''}
      </span>
    </div>
  );
}
```

- [ ] **Step 6: Переработать `useDiceTable` в буфер физического ввода**

Добавить в состояние хука поле `legalIndices: number[]` и метод
`setLegalIndices(indices: number[])`, а также `bufferComplete: boolean`
(все legalIndices имеют грань). `cycleFace` и `setFace` игнорируют индексы вне
`legalIndices`. `resetBuffer()` очищает грани только индексов из `legalIndices`.
Существующее поведение среза 2 (roll, score, счётчики) сохранить, чтобы старые тесты
остались зелёными: при пустом `legalIndices` считать легальными все индексы, у которых
грань null или которые не зачётные (прежняя логика roll не меняется).

- [ ] **Step 7: Переработать `DiceTable` и `App`**

`DiceTable` получает из App: `legalIndices`, `onCycle(index)` только для легальных,
подсветку нелегальных костей классом `die--locked` (клик по ним игнорируется).

`App` собирается по раскладке спеки §5:

```
topbar (этап/сид/режим/undo-заглушка)
EnemyPanel            ← вся ширина
stage: DiceTable | BankPanel + журнал
ActionBar             ← под столом
PartyPanel            ← вся ширина снизу
SetupPanel            ← вместо stage, пока phase === 'setup'
```

`SetupPanel` — минимальная форма: два имени по умолчанию «Тор»/«Мира», классы
Рыцарь/Маг, кнопка `setup-start` (dispatch START_RUN с сидом из поля) и после
`phase === 'noBattle'` кнопка `start-battle` (dispatch START_BATTLE slot 1).

Журнал: `<ol data-testid="log">` последних 8 записей `state.log` в обратном порядке.

Физический поток: App держит буфер `useDiceTable`; `legalIndices` вычисляется из
`classify(state.table)` через `legalEnterIndices` из engine; клик по кости крутит грань
только если индекс легален; `accept-button` dispatch'ит
`ENTER_FACES` с updates по всем legalIndices и затем очищает буфер.
Виртуальный поток: `roll-button` dispatch'ит `ROLL`.
После каждого dispatch App синхронизирует буфер: `resetBuffer()` и новые `legalIndices`.

- [ ] **Step 8: Запустить тесты и проверки**

```bash
npm run test --workspace @gm/app
npm run typecheck
npm run lint
npm run build
```

Expected: всё зелёное. Тесты Die, ComboBreakdown и useDiceTable остаются зелёными;
`packages/app/test/App.test.tsx` удалён (`git rm`), его сценарии заменены
App.battle.test.tsx, потому что App больше не рендерит стол до начала забега.

- [ ] **Step 9: Commit**

```bash
git add -A packages/app
git commit -m "feat(app): боевая раскладка — враг сверху, партия снизу, банк и действия точки выбора"
```

---

### Task 5: Ручная проверка боевого потока в браузере

**Files:** не меняются.

- [ ] **Step 1: Поднять dev-сервер и headless-проверку**

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm use
npm run dev
```

- [ ] **Step 2: Пройти чек-лист**

1. Стартовый экран: форма партии, кнопка старта; панель врага показывает «Врага нет».
2. После `START_BATTLE`: сверху панель врага с именем, локацией, HP-баром, атакой;
   снизу две карточки персонажей, активная подсвечена.
3. Виртуальный БРОСОК на пустом столе кидает все 5; банк и разбивка обновляются.
4. При 3–4 незачётных БРОСОК активен, ЗАПИСАТЬ затемнена с причиной.
5. В точке выбора БРОСОК отсутствует, ЗАПИСАТЬ показывает превью урона.
6. ПАС передаёт ход: подсветка карточки переходит к следующему персонажу.
7. Журнал содержит атаку врага и эффекты локации (Вулкан/Айсберг).
8. Числа на костях крупные, зачётные с золотой рамкой; нелегальные для ввода кости
   визуально заблокированы.
9. Скриншоты 1440×900 и 1280×720: враг сверху и партия снизу не ломаются.

- [ ] **Step 3: Остановить dev-сервер и закоммитить правки, если были**

```bash
git status --short
```

Если правки были — отдельный коммит `fix(app): правки по ручной проверке боевой раскладки`.

---

## Самопроверка плана

**Покрытие спеки §5:** панель врага сверху (Task 3), карточки партии снизу (Task 3),
стол и банк в центре с действиями точки выбора (Task 4), журнал (Task 4), причина
нелегального действия на экране (Task 4, тест), превью урона записи (Task 4).

**Соответствие канону:** атомарность ENTER_FACES (RULES.md §1 [УТОЧНЕНО]), цели броска
из classify (§3.3), три действия точки выбора (§3.4), причина отказа на экране
(дизайн-спека §5.2).

**Проверки:** lint/typecheck/test/build в Tasks 1–4; ручная проверка в Task 5.

---

## Поправки после исполнения (коммиты 2ad6fb3, 0f8957b, 20aab4c, 423b5f5)

- Тест ActionBar «закрепление заблокировано при forced» противоречил канону
  (§3.4: ЗАКРЕПИТЬ можно в любой момент своего хода) и эталонной реализации плана.
  Исправлен на «закрепление доступно», запись заблокирована с причиной.
- `accept-button` отвязан от `mustRoll`: в точке выбора он активен, но engine
  отклоняет пустой ENTER_FACES, и причина показывается на экране.
- `roll-button` активен также в статусе `empty` (первый бросок боя).
- Вместо jest-dom-матчеров использован `hasAttribute('disabled')` (зависимость не добавлялась).
- Клавиатурные шорткаты 1–6/0 среза 2 не перенесены в новый App — вернуть в срезе 9.
