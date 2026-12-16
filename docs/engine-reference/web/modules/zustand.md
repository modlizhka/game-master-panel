# Web Zustand — Quick Reference

Last verified: 2026-11-16 | Engine: Zustand 5.1.0

## What Changed Since ~5.0 (LLM Cutoff)

- 5.0 (ноябрь 2024, до cutoff): убраны deprecated-экспорты v4
  (`zustand/context`, дефолтный экспорт `create` из `zustand/vanilla` и т.п.),
  `useSyncExternalStore` с строгим equality; TS ≥ 4.5.
- 5.1 (2026, LOW): минор без ломких изменений публичного API.

## Current API Patterns

### Store приложения (тонкий клиент reducer'а)
```ts
import { create } from 'zustand'
import { reduce, createInitialState, serializeRun, type Action, type RunState, type RunRecord } from '@gm/engine'

// Контракт Transition (ADR-0002): rejected — string | null, НЕ объект.
// createInitialState(version) — blank-state (ADR-0010); конфигурация через INIT_RUN.
// app-store — владелец Action-лога между сейвами (ADR-0010): append только при rejected === null.
interface GameStore {
  run: RunState
  actionLog: Action[]                       // упорядоченный лог принятых Action для replay
  rejected: { action: Action; reason: string } | null
  dispatch: (action: Action) => void
  save: () => RunRecord
}

const STATE_VERSION = 1

export const useGameStore = create<GameStore>()((set, get) => ({
  run: createInitialState(STATE_VERSION),   // blank-state; сид/партия — через INIT_RUN
  actionLog: [],
  rejected: null,
  dispatch: (action) => {
    // INIT_RUN: app материализует random-сид (crypto) ДО логирования (ADR-0006/0010)
    const result = reduce(get().run, action)
    if (result.rejected !== null) {
      // rejected — строка причины; состояние/RNG/журнал не меняются
      set({ rejected: { action, reason: result.rejected } })
      return
    }
    set({
      run: result.state,
      actionLog: [...get().actionLog, action], // append только принятого действия
      rejected: null,
    })
  },
  save: () => serializeRun(get().run, get().actionLog), // actions[0]=INIT_RUN с seed:number
}))
```

Init-поток (ADR-0010, закрытие C1): `createInitialState(version)` → app разрешает сид
(given | `crypto.getRandomValues` → uint32) → UI собирает игроки/классы/инициативу →
`dispatch({ type: 'INIT_RUN', players, classes, seed, initiative })`. Обработчик INIT_RUN
внутри reduce конфигурирует партию и выполняет `generateRun(seed)` (мировой RNG);
отдельного шага генерации вне reducer нет.

### Узкие селекторы
```tsx
const enemyHp = useGameStore((s) => s.run.battle?.enemy.hp)
const dispatch = useGameStore((s) => s.dispatch)
// объектный селектор — через useShallow
import { useShallow } from 'zustand/react/shallow'
const { gold, floor } = useGameStore(useShallow((s) => ({ gold: s.run.gold, floor: s.run.floor })))
```

### Vanilla-store для тестов и dev-хука
```ts
import { createStore } from 'zustand/vanilla'
const store = createStore<GameStore>()(/* ... */)
// window.__GAME__ в dev-сборке оборачивает тот же store (docs/testing/golden-run.md)
```

## Common Mistakes
- `create<T>(...)` без currying в TS: правильно `create<T>()(...)`.
- Селектор, возвращающий новый объект каждый рендер, без `useShallow` —
  лишние перерисовки (и предупреждения equality в dev).
- Хранить в store производные игровые значения, вычисленные UI: расчёты —
  функции движка (`score_roll`, `compute_damage`, `rollPolicy`).
- Мутировать `run` напрямую или писать в поля состояния мимо `dispatch`:
  запрещено ADR-0002.
- Импорт `zustand/context` или дефолтного `create` из vanilla: удалено в 5.0.
- Читать `result.rejected.reason`: `Transition.rejected` — `string | null`, не объект (ADR-0002); причина — сама строка.
- `createInitialState(seed)`: сигнатура — `createInitialState(version)` (blank-state); сид приходит в `INIT_RUN`, не в createInitialState (ADR-0010).
- Не вести Action-лог в store: app-store — владелец лога для replay; append только при `rejected === null` (ADR-0010).
- Логировать INIT_RUN без материализованного сида: app разрешает random→конкретное число до записи (ADR-0006/0010).
- Генерировать маршрут отдельным шагом вне reduce: generateRun — внутри обработчика INIT_RUN (ADR-0010).