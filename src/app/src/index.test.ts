import { describe, expect, test, vi } from 'vitest';
import { registry } from './index';

// Инфраструктурный smoke-тест app-каркаса (foundation-registry story-003):
// Vitest 5 + jsdom-окружение работают; Registry доступен app статическим
// импортом из @gm/engine (ADR-0008), игровые значения — данные реестра.
// НЕ игровая механика — UI создаётся через /dev-story Presentation-эпика.
describe('app infrastructure smoke', () => {
  test('vitest runs TypeScript in jsdom environment', () => {
    expect(typeof document).toBe('object');
    expect(document.createElement('div').tagName).toBe('DIV');
  });

  test('app entry exposes Registry via static import from engine', () => {
    expect(registry.constants.dice_count).toBeGreaterThan(0);
    expect(registry.damageTypes.length).toBeGreaterThan(0);
    expect(Object.keys(registry.items).length).toBeGreaterThan(0);
  });

  test('app entry mounts the vertical-slice panel into #root (значение из Registry)', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    // Статический импорт не может повторно исполнить модуль: динамический
    // import после resetModules — намеренная проверка границы загрузки модуля
    // (модуль входа исполняется с подготовленным DOM; React-рендер может
    // не поспеть за tick — waitFor до первого содержимого панели).
    vi.resetModules();
    const entry = await import('./index');
    const root = document.getElementById('root');
    await vi.waitFor(() => expect(root?.textContent).toContain('Ширма ГМа'));

    expect(root?.textContent).toContain(String(entry.registry.constants.dice_count));
  });
});