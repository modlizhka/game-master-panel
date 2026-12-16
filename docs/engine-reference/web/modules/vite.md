# Web Vite — Quick Reference

Last verified: 2026-11-16 | Engine: Vite 8.3.8 (Rolldown + Oxc)

## What Changed Since ~6.x (LLM Cutoff)

### 8.0 (март 2026, HIGH)
- Rolldown — единый бандлер dev и build; Oxc — трансформация и минификация JS;
  Lightning CSS — минификация CSS. esbuild больше не используется напрямую.
- Единый CJS interop (см. breaking-changes.md); `build.rolldownOptions`;
  объектный `manualChunks` удалён → `codeSplitting`.
- Дефолтный target: Chrome/Edge 111, Firefox 114, Safari 16.4.
- `build()` JS API бросает `BundleError` (`.errors`).

### 7.0 (2025, MEDIUM)
- Node ≥ 20.19 / ≥ 22.12; `baseline-widely-available` target; Sass legacy API
  удалён; environment API (dev-окружения).

## Current API Patterns

### Конфиг приложения
```ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()], // 6.x: Oxc React Refresh, без Babel
  build: {
    outDir: 'dist',
    rolldownOptions: {
      output: {
        // codeSplitting вместо manualChunks при необходимости
      },
    },
  },
})
```

### Dev-only хук панели
```ts
// Публикуется только в dev-сборке (docs/testing/golden-run.md)
if (import.meta.env.DEV) {
  window.__GAME__ = { getState, getRejected, dispatch }
}
```

### Команды workspace
```bash
npm run dev --workspace @gm/app
npm run build --workspace @gm/app    # вывод в src/app/dist/
npm run preview --workspace @gm/app
```

## Common Mistakes
- Писать `build.rollupOptions` в новом коде: deprecated-алиас, цель —
  `build.rolldownOptions`.
- Использовать объектный `manualChunks`: удалён.
- Полагаться на старое dev/build-расхождение CJS default-импортов: теперь
  семантика едина; проверять импорт по правилам interop.
- Передавать общий изменяемый объект через `define`: копии не разделяют ссылку.
- Рассчитывать на `import.meta.url` в UMD/IIFE: больше не полифиллится.
- Ставить `@vitejs/plugin-react` 4/5 с Vite 8: нужен 6.x (Babel удалён).