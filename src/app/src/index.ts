// @gm/app — точка входа пакета (ADR-0003/0004).
// UI (React 19 + Zustand, screens, components, store-адаптер) создаётся
// через /create-epics → /create-stories → /dev-story.
// Каркас workspace: статический импорт типизированного Registry из @gm/engine
// (ADR-0008) — сборка Vite 8 проходит с сгенерированным модулем, runtime
// YAML-парсер в бандл не входит. Игровые значения — только из реестра.
import { registry } from '@gm/engine/src/data/registry';
import { useGameStore } from './store/game-store';
import { installDevhook } from './adapters/devhook';
import { mountGmScreen } from './ui/GmScreen';

// Данные реестра доступны app статически (описания предметов — ховер-модалки,
// Presentation-эпик). Экспорт фиксирует статическую связь app ↔ Registry.
export { registry };

// UI ширмы ГМа монтируется в #root; игровые значения берутся из Registry (ADR-0008).
const root = document.getElementById('root');
if (root) {
  mountGmScreen(root);
}


// Dev-only хук наблюдения (ADR-0004, REP-007): адаптер подключается после
// store. Gate import.meta.env.DEV в production статически false — вызов и
// dev-модуль tree-shaken, литерал "__GAME__" в dist не попадает
// (build-проверка: npm run verify:devhook).
if (import.meta.env.DEV) {
  installDevhook(useGameStore);
}