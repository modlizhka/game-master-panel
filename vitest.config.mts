import { defineConfig } from 'vitest/config';

// Vitest 5 projects (ADR-0003 layout). Engine — node-env, чистый TS без DOM.
// App — jsdom (UI создаётся в production). Игровые тесты пишутся через /dev-story.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'engine',
          environment: 'node',
          include: ['src/engine/**/*.test.ts', 'tests/unit/engine/**/*.test.ts', 'tests/integration/engine/**/*.test.ts'],
          // Интеграционные pipeline-тесты мутируют артефакт/скрипты с откатом
          // (os.tmpdir-копии + try/finally): файлы engine-проекта исполняются
          // последовательно, чтобы мутации не гонялись с чтением siblings.
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'app',
          environment: 'jsdom',
          include: ['src/app/**/*.test.{ts,tsx}', 'tests/unit/app/**/*.test.{ts,tsx}', 'tests/integration/app/**/*.test.{ts,tsx}'],
        },
      },
    ],
  },
});