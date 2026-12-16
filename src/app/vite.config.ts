import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Vite 8.3.8 (Rolldown + Oxc; docs/engine-reference/web/modules/vite.md,
// foundation-registry story-003). Бандлер dev и build единый — Rolldown;
// опции сборки — `build.rolldownOptions` (control-manifest: deprecated-алиасы
// и esbuild-опции запрещены). React-плагин 6.x — Oxc React Refresh, без Babel.
// Registry — статический TS-модуль @gm/engine, генерируется ДО сборки
// (`prebuild` workspace-пакета, ADR-0008): runtime YAML-парсер в бандл не входит.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    rolldownOptions: {
      output: {
        // codeSplitting вместо удалённого объектного manualChunks — при необходимости.
      },
    },
  },
});