# Web React — Quick Reference

Last verified: 2026-11-16 | Engine: React 19.3.1 + react-dom 19.3.1

## What Changed Since ~19.1 (LLM Cutoff)

### 19.2 (октябрь 2025, MEDIUM)
- `<Activity mode="visible|hidden">`: скрытие секций с размонтированием
  effects и отложенными обновлениями; альтернатива условному рендеру.
- `useEffectEvent`: «событийные» функции внутри effects без включения в deps.
- Performance Tracks в Chrome DevTools (Scheduler, Components).
- Partial pre-rendering (`prerender`/`resume`) и batching Suspense при SSR —
  проекту не нужны (offline SPA).

### 19.3 (сентябрь 2026, MEDIUM)
- Стабильные `<ViewTransition>` и `addTransitionType`: анимации enter/exit/
  update/share только для transition-обновлений (`startTransition`, Suspense,
  `useDeferredValue`).
- Fragment refs и поддержка Trusted Types.

### 19.0 (до cutoff, напоминание)
- `ref` как prop у function-компонентов; `use()`; actions; `createRoot`.
- Удалены `ReactDOM.render`, `defaultProps`/`propTypes` для функций, string refs.

## Current API Patterns

### Компонент с ref-as-prop
```tsx
function Die({ face, ref }: { face: number; ref?: React.Ref<HTMLDivElement> }) {
  return <div ref={ref} data-testid={`die-${face}`}>{face}</div>
}
```

### Effect Event (19.2+)
```tsx
function JournalSync({ onEvent }: { onEvent: (e: GameEvent) => void }) {
  const emit = useEffectEvent(onEvent)
  useEffect(() => {
    const unsubscribe = subscribeJournal(emit)
    return unsubscribe
  }, []) // emit не включается в deps
}
```

### Activity для скрытых секций (19.2+, опционально)
```tsx
<Activity mode={showInventory ? 'visible' : 'hidden'}>
  <InventoryScreen />
</Activity>
```

## Common Mistakes
- Включать `useEffectEvent`-функцию в массив deps (запрещено линтером).
- Оборачивать всё в `useEffectEvent` ради подавления lint — только для
  «событий», случающихся внутри Effect.
- Ждать анимаций `<ViewTransition>` от обычных (urgent) обновлений состояния:
  анимируются только transition-обновления.
- Использовать SSR/RSC API (`prerender`, `cacheSignal`) в offline SPA.
- `forwardRef` для новых function-компонентов: не нужен, `ref` — prop.
- Менять игровое состояние прямо в компоненте: только `dispatch(Action)`
  (проектный инвариант, ADR-0002).