// Компаратор равенства итогов физического/виртуального режимов (ADR-0006,
// ревизия 2026-11-20, TR-ux-020; story-009 эпика foundation-engine-core).
//
// Контракт:
// - equalModuloMode(a, b) исключает rng.playerRolls (ПОЛНОСТЬЮ, включая seed
//   потока: виртуальный ROLL продвигает поток, физический ENTER_FACES — нет)
//   и mode-специфичные записи журнала, фиксирующие источник граней игрока
//   (тип события ROLL vs ENTER_FACES и явные грани ввода).
// - Сравнивает всё остальное: rng.world (seed и state), HP, стол, банк,
//   инвентарь, маршрут, заряды, upgrades, мировые события и не-mode записи
//   журнала. Сравнение «идентичные RunState/журнал» без исключений
//   НЕкорректно и падает by design — golden-run и тест равенства режимов
//   используют именно этот компаратор (control-manifest Foundation).
// - Guardrail: сравнение по хеш-цепочке журнала + ветвям RunState, без полной
//   сериализации состояния на каждом шаге. Журнал: O(1)-гейт journalsEqual
//   (корень цепочки + длина, story-004); при расхождении — firstDivergence
//   локализует проверенно-идентичный префикс, далее поэлементный обход только
//   не-mode записей. Не-mode записи сравниваются полностью: звено хеш-цепочки
//   (пока цепочки синхронны) либо каноническая сериализация события (после
//   легитимного расхождения цепочек на mode-записях хеши не сравнимы).
//   Mode-записи исключаются поэлементно (подпоследовательности не-mode
//   событий должны совпадать полностью, включая количество).
// - Ветви RunState сравниваются структурно по ключам с ранним выходом;
//   схема сериализуема (state.ts: только JSON-значения), поэтому структурное
//   сравнение эквивалентно сравнению сериализованных значений без JSON-прохода.
//
// Чистая функция: входы не мутируются, одинаковые входы → одинаковый результат;
// RNG не продвигается, часов/DOM/сети нет. Чистый TypeScript без
// runtime-зависимостей (ADR-0001): импорты только соседних модулей engine.

import { canonicalEventJson, firstDivergence, journalsEqual } from './journal';
import type { GameEvent, Journal } from './journal';
import type { RunState } from './state';


/**
 * Структурное равенство JSON-значений (схема RunState сериализуема, state.ts):
 * примитивы — строгое равенство, массивы — поэлементно, объекты — по набору
 * ключей и значениям. Ранний выход на первом расхождении; полная сериализация
 * не выполняется (guardrail control-manifest).
 */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  const aArray = Array.isArray(a);
  if (aArray !== Array.isArray(b)) return false;
  if (aArray) {
    const aa = a as readonly unknown[];
    const bb = b as readonly unknown[];
    if (aa.length !== bb.length) return false;
    for (let i = 0; i < aa.length; i++) {
      if (!jsonEqual(aa[i], bb[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  if (keys.length !== Object.keys(bo).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(bo, key)) return false;
    if (!jsonEqual(ao[key], bo[key])) return false;
  }
  return true;
}

/** Позиция обхода журнала: индекс сегмента (segments.length → tail) и позиция в нём. */
interface JournalCursor {
  seg: number;
  pos: number;
}

/** Курсор на событие с индексом start (сегменты заполнены appendEvent по порядку). */
function cursorAt(j: Journal, start: number): JournalCursor {
  let index = 0;
  for (let seg = 0; seg < j.segments.length; seg++) {
    const events = j.segments[seg];
    if (start < index + events.length) return { seg, pos: start - index };
    index += events.length;
  }
  return { seg: j.segments.length, pos: start - index };
}

/**
 * Следующее не-mode событие журнала (mode-записи пропускаются); null — журнал
 * исчерпан. Курсор продвигается локально; входной журнал не мутируется.
 */
function nextNonModeEvent(j: Journal, c: JournalCursor): GameEvent | null {
  for (;;) {
    const events = c.seg < j.segments.length ? j.segments[c.seg] : j.tail;
    if (c.pos >= events.length) {
      if (c.seg >= j.segments.length) return null; // tail исчерпан
      c.seg++;
      c.pos = 0;
      continue;
    }
    const e = events[c.pos];
    c.pos++;
    // Mode-запись — событие-источник граней (ADR-0006): ROLL (виртуальный
    // бросок игрока, playerRolls) либо ENTER_FACES (физический ввод явных
    // граней игрока); режим app-local, источник фиксируется типом события
    // в журнале (ADR-0002). ENTER_ENEMY_FACES (story-010, ADR-0002 ревизия
    // 2026-11-20) — тот же канал источника граней (враг, auto-rolls off):
    // действие меняет только источник, не механику и не результат по сиду,
    // поэтому запись также исключается из сравнения итогов режимов; итоговое
    // событие атаки (enemy-attack) — не mode и сравнивается полностью.
    // Прочие события — мировые/игровые, не mode.
    if (e.type !== 'ROLL' && e.type !== 'ENTER_FACES' && e.type !== 'ENTER_ENEMY_FACES') return e;
  }
}

/**
 * Полное сравнение не-mode записей: звено хеш-цепочки, пока цепочки синхронны
 * (равный хеш штампа appendEvent покрывает содержимое; коллизия FNV-1a
 * допустима по ADR-0010), иначе каноническая сериализация события — после
 * легитимного расхождения цепочек на mode-записях хеши не сравнимы.
 */
function nonModeEventsEqual(a: GameEvent, b: GameEvent): boolean {
  if (a.hash !== undefined && b.hash !== undefined && a.hash === b.hash) return true;
  return canonicalEventJson(a) === canonicalEventJson(b);
}

/**
 * Равенство журналов modulo mode-записи (ADR-0006). O(1)-гейт journalsEqual
 * (корень хеш-цепочки + длина); при расхождении firstDivergence локализует
 * проверенно-идентичный префикс (story-004), который пропускается в обоих
 * журналах. Далее сравниваются подпоследовательности не-mode событий:
 * поэлементно полностью, количество должно совпадать; mode-записи (источник
 * граней ROLL vs ENTER_FACES и явные грани) легитимно различаются и
 * исключаются независимо в каждом журнале.
 */
function journalsEqualModuloMode(a: Journal, b: Journal): boolean {
  if (journalsEqual(a, b)) return true;
  const start = firstDivergence(a, b);
  if (start === null) return true; // гейт по хешу повреждён, события идентичны
  const ca = cursorAt(a, start);
  const cb = cursorAt(b, start);
  for (;;) {
    const ea = nextNonModeEvent(a, ca);
    const eb = nextNonModeEvent(b, cb);
    if (ea === null || eb === null) return ea === eb; // оба исчерпаны → равны
    if (!nonModeEventsEqual(ea, eb)) return false;
  }
}

/**
 * Равенство итогов физического и виртуального режимов (ADR-0006, TR-ux-020):
 * equalModuloMode(a, b) = true, когда состояния совпадают во всём, кроме
 * rng.playerRolls (полностью, включая seed потока) и mode-записей журнала
 * (источник граней ROLL vs ENTER_FACES и явные грани; ENTER_ENEMY_FACES —
 * ручной источник граней врага, story-010). Сравниваются rng.world,
 * HP, стол, банк, инвентарь, маршрут, заряды, upgrades, мировые события и
 * не-mode записи журнала — любое расхождение здесь даёт false.
 *
 * Чистая функция: входы не мутируются; повторный вызов с теми же входами даёт
 * тот же результат. Прямое сравнение «идентичные RunState» без исключений
 * некорректно (падает by design) — использовать именно этот компаратор.
 */
export function equalModuloMode(a: RunState, b: RunState): boolean {
  if (a === b) return true;
  const aRecord = a as unknown as Record<string, unknown>;
  const bRecord = b as unknown as Record<string, unknown>;
  const keys = Object.keys(aRecord);
  if (keys.length !== Object.keys(bRecord).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (key === 'journal') continue; // сравнивается отдельно modulo mode-записи
    if (key === 'rng') {
      // playerRolls исключён полностью (включая seed); world сравнивается целиком.
      if (!jsonEqual(a.rng.world, b.rng.world)) return false;
      continue;
    }
    if (!jsonEqual(aRecord[key], bRecord[key])) return false;
  }
  return journalsEqualModuloMode(a.journal, b.journal);
}