import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  SEGMENT_SIZE,
  INITIAL_HASH,
  emptyJournal,
  appendEvent,
  canonicalEventJson,
  eventHash,
  fnv1a32,
  journalsEqual,
  firstDivergence,
} from '../../../src/engine/src/core/journal';
import type { GameEvent, Journal } from '../../../src/engine/src/core/journal';

// Story-004 (foundation-engine-core): структурно-разделяемый журнал + хеш-цепочка.
// ADR-0010 (ревизия 2026-11-20): Journal={segments,tail,length,hash}; appendEvent
// O(чанк+spine), структурное разделение завершённых сегментов; hash=H(prevHash,event),
// FNV-1a 32-bit над канонической сериализацией; сравнение O(1) по корню+длине.
// ADR-0001: строки событий русские, формируются engine. Плоский append запрещён.
// Все проверки детерминированы (счётчик копий, не wall-clock); мутации выполняются
// во временных копиях модуля в os.tmpdir и откатываются (rmSync в finally).

const repoRoot = resolve(import.meta.dirname, '../../..');
const engineSrc = join(repoRoot, 'src', 'engine', 'src');

/** Тип мутационной копии модуля (только используемые мутантами функции). */
type JournalModule = {
  emptyJournal: typeof emptyJournal;
  appendEvent: typeof appendEvent;
  journalsEqual: typeof journalsEqual;
  fnv1a32: typeof fnv1a32;
};

/** Детерминированная последовательность событий (без Math.random/времени). */
function makeEvents(count: number): GameEvent[] {
  const out: GameEvent[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      type: 'INFRA_EVENT',
      text: `Событие номер ${i}: проверка журнала`,
      params: { n: i, mode: i % 2 === 0 ? 'чётный' : 'нечётный' },
    });
  }
  return out;
}

/** Компактные события для бюджета ≤10 МБ на N=100_000 (AC-3). */
function makeCompactEvents(count: number): GameEvent[] {
  const out: GameEvent[] = [];
  for (let i = 0; i < count; i++) {
    out.push({ type: 'INFRA', text: `Событие ${i}`, params: { n: i } });
  }
  return out;
}

/** Строит журнал последовательными appendEvent (чистый путь движка). */
function buildJournal(events: readonly GameEvent[]): Journal {
  let j = emptyJournal();
  for (let i = 0; i < events.length; i++) j = appendEvent(j, events[i]);
  return j;
}

// ─── Тестовая инструментация счётчика копируемых ссылок (не продуктовый код) ───
// Массивы журнала оборачиваются прокси: каждое копирование элемента
// (spread/итерация/slice) инкрементирует счётчик. Счётчик измеряет копии ссылок
// на события и сегменты — структурный бюджет AC-3, детерминирован по построению.
// Мутация «плоский append» выполняется в такой же обёртке: spread плоского
// массива копирует O(N) ссылок на каждый append → структурный тест падает.

type CopyCounter = { copies: number };

function countedArray<T>(items: readonly T[], counter: CopyCounter): T[] {
  const target = items.slice();
  const bump = (): void => { counter.copies++; };
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === Symbol.iterator) {
        return function* (): Generator<T> {
          for (let i = 0; i < t.length; i++) {
            bump();
            yield t[i];
          }
        };
      }
      if (prop === 'slice') {
        return (...args: unknown[]): T[] => {
          for (let i = 0; i < t.length; i++) bump();
          return (t.slice as (...a: unknown[]) => T[])(...args);
        };
      }
      const value = Reflect.get(t, prop, receiver);
      if (typeof prop === 'string' && /^\d+$/.test(prop)) bump();
      return value;
    },
  });
}

function countedJournal(j: Journal, counter: CopyCounter): Journal {
  return {
    segments: countedArray(j.segments.map((s) => countedArray(s, counter)), counter),
    tail: countedArray(j.tail, counter),
    length: j.length,
    hash: j.hash,
  };
}

// Измерение «чистого» append: оборачиваем снимок (накладные расходы обёртки
// сбрасываются), вызываем appendEvent, снимаем прирост счётчика.
// appendFn параметризован: мутационные тесты измеряют КОПИЮ модуля, не продукт.
function appendCopies(
  j: Journal,
  e: GameEvent,
  appendFn: (journal: Journal, event: GameEvent) => Journal = appendEvent,
): { next: Journal; copies: number } {
  const counter: CopyCounter = { copies: 0 };
  const wrapped = countedJournal(j, counter);
  counter.copies = 0;
  const next = appendFn(wrapped, e);
  return { next, copies: counter.copies };
}

/** Собирает все события журнала в порядке следования (для сверки содержимого). */
function journalEvents(j: Journal): GameEvent[] {
  const out: GameEvent[] = [];
  for (let s = 0; s < j.segments.length; s++) {
    for (let k = 0; k < j.segments[s].length; k++) out.push(j.segments[s][k]);
  }
  for (let k = 0; k < j.tail.length; k++) out.push(j.tail[k]);
  return out;
}

/**
 * Мутационная копия модуля журнала во временном каталоге (os.tmpdir):
 * исходник читается, паттерн заменяется, типы стираются (node:module),
 * копия импортируется как ESM. Откат = удаление временного каталога;
 * продуктовый исходник не изменяется.
 */
async function mutantModule(
  replacements: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ mod: JournalModule; cleanup: () => void }> {
  const source = readFileSync(join(engineSrc, 'core', 'journal.ts'), 'utf8');
  let mutated = source;
  for (const { from, to } of replacements) {
    if (!mutated.includes(from)) throw new Error(`Мутация: паттерн не найден в journal.ts: ${from}`);
    mutated = mutated.replace(from, to);
  }
  const dir = mkdtempSync(join(tmpdir(), 'gm-journal-mutant-'));
  const file = join(dir, 'journal-mutant.mjs');
  writeFileSync(file, stripTypeScriptTypes(mutated, { mode: 'strip' }), 'utf8');
  try {
    // Спецификатор выбирается в runtime (временный каталог мутанта) —
    // статический импорт невозможен; это намеренная загрузка модуля-мутанта.
    const mod = (await import(pathToFileURL(file).href)) as JournalModule;
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

describe('story-004 AC-1: форма Journal, структурное разделение, append O(чанк+spine)', () => {
  test('empty journal → {segments:[],tail:[],length:0,hash:INITIAL_HASH}', () => {
    const j = emptyJournal();
    expect(Object.keys(j).sort()).toEqual(['hash', 'length', 'segments', 'tail']);
    expect(j.segments).toEqual([]);
    expect(j.tail).toEqual([]);
    expect(j.length).toBe(0);
    expect(j.hash).toBe(INITIAL_HASH);
    expect(INITIAL_HASH).toBe('811c9dc5'); // FNV offset basis 2166136261 в hex
    expect(SEGMENT_SIZE).toBe(256);
  });

  test('600 appendEvent → length растёт на 1; снимки 256/257/512/600 делят завершённые сегменты', () => {
    const events = makeEvents(600);
    const snapshots: Record<number, Journal> = {};
    let j = emptyJournal();
    for (let i = 0; i < events.length; i++) {
      const prev = j;
      j = appendEvent(j, events[i]);
      expect(j.length).toBe(i + 1);
      expect(j).not.toBe(prev); // новый корень на каждый append
      // spine: незавершённый append делит массив сегментов по ссылке
      if (j.tail.length !== 0) expect(j.segments).toBe(prev.segments);
      if ([256, 257, 512, 600].includes(i + 1)) snapshots[i + 1] = j;
    }
    const s256 = snapshots[256];
    const s257 = snapshots[257];
    const s512 = snapshots[512];
    const s600 = snapshots[600];
    // формы на границах: 256 → 1 завершённый сегмент + пустой tail;
    // 257 → 1 сегмент + tail[1]; 512 → 2 сегмента + пустой tail; 600 → 2 + tail[88]
    expect(s256.segments.length).toBe(1);
    expect(s256.tail.length).toBe(0);
    expect(s257.segments.length).toBe(1);
    expect(s257.tail.length).toBe(1);
    expect(s512.segments.length).toBe(2);
    expect(s512.tail.length).toBe(0);
    expect(s600.segments.length).toBe(2);
    expect(s600.tail.length).toBe(600 - 512);
    for (const seg of s600.segments) expect(seg.length).toBe(SEGMENT_SIZE);
    // referential identity завершённых сегментов между снимками (структурное разделение)
    expect(s257.segments[0]).toBe(s256.segments[0]);
    expect(s512.segments[0]).toBe(s256.segments[0]);
    expect(s600.segments[0]).toBe(s256.segments[0]);
    expect(s600.segments[1]).toBe(s512.segments[1]);
    // элемент, добавленный в tail снимка 257, переезжает в сегмент снимка 512 по ссылке
    expect(s512.segments[1][0]).toBe(s257.tail[0]);
    // прежние снимки не изменились (иммутабельность)
    expect(s256.length).toBe(256);
    expect(s257.length).toBe(257);
    expect(s512.length).toBe(512);
    // содержимое и порядок сохранены
    const all = journalEvents(s600);
    expect(all.length).toBe(600);
    for (let i = 0; i < 600; i++) expect(all[i].text).toBe(events[i].text);
  });

  test('append на границе сегмента 255→256→257 → новый сегмент создаётся только при заполнении tail', () => {
    const events = makeEvents(257);
    let j = emptyJournal();
    for (let i = 0; i < 255; i++) j = appendEvent(j, events[i]);
    expect(j.segments.length).toBe(0);
    expect(j.tail.length).toBe(255);
    const at255 = j;
    j = appendEvent(j, events[255]); // 256-й: tail заполнен → сегмент, spine скопирован
    expect(j.segments.length).toBe(1);
    expect(j.segments[0].length).toBe(SEGMENT_SIZE);
    expect(j.tail.length).toBe(0);
    expect(at255.tail.length).toBe(255); // прежний снимок не тронут
    expect(j.segments).not.toBe(at255.segments); // spine скопирован при ротации
    const at256 = j;
    j = appendEvent(j, events[256]); // 257-й: новый tail, завершённый сегмент разделён
    expect(j.segments.length).toBe(1);
    expect(j.segments[0]).toBe(at256.segments[0]); // завершённый сегмент разделён
    expect(j.segments).toBe(at256.segments); // spine делится между снимками
    expect(j.tail.length).toBe(1);
  });

  test('appendEvent копирует ≤ chunk+spine ссылок (структурный счётчик, 600 событий)', () => {
    const events = makeEvents(600);
    let j = emptyJournal();
    let maxCopies = 0;
    for (let i = 0; i < events.length; i++) {
      const spine = j.segments.length + 1; // +1: новый массив tail
      const budget = SEGMENT_SIZE + spine + 2; // запас на служебные чтения
      const { next, copies } = appendCopies(j, events[i]);
      expect(copies).toBeLessThanOrEqual(budget);
      maxCopies = Math.max(maxCopies, copies);
      j = next;
    }
    // на границе сегмента копируется весь tail (255) + spine — пик бюджета
    expect(maxCopies).toBeGreaterThanOrEqual(SEGMENT_SIZE - 1);
  });

  test('мутация «копировать все сегменты» → тест структурного разделения падает; откат', async () => {
    const { mod, cleanup } = await mutantModule([
      {
        from: 'return { segments: j.segments, tail, length: j.length + 1, hash };',
        to: 'return { segments: j.segments.map((s) => s.slice()), tail, length: j.length + 1, hash };',
      },
    ]);
    try {
      const events = makeEvents(300);
      let j = mod.emptyJournal();
      let shared = true;
      for (let i = 0; i < events.length; i++) {
        const prev = j;
        j = mod.appendEvent(j, events[i]);
        for (let s = 0; s < Math.min(prev.segments.length, j.segments.length); s++) {
          if (prev.segments[s] !== j.segments[s]) shared = false;
        }
      }
      // мутант обязан НАРУШИТЬ разделение (тест чувствителен к деградации)
      expect(shared).toBe(false);
    } finally {
      cleanup();
    }
    // откат: продуктовый модуль по-прежнему разделяет сегменты
    const events = makeEvents(300);
    let j = emptyJournal();
    for (let i = 0; i < events.length; i++) {
      const prev = j;
      j = appendEvent(j, events[i]);
      for (let s = 0; s < prev.segments.length; s++) {
        expect(j.segments[s]).toBe(prev.segments[s]);
      }
    }
  });

  test('входной журнал и событие не мутируются appendEvent', () => {
    const j0 = emptyJournal();
    const e: GameEvent = { type: 'INFRA_EVENT', text: 'Проверка иммутабельности' };
    const j1 = appendEvent(j0, e);
    expect(j0.length).toBe(0);
    expect(j0.tail.length).toBe(0);
    expect(j0.hash).toBe(INITIAL_HASH);
    expect(e.hash).toBeUndefined(); // входное событие не штампуется
    expect(j1.tail[0].hash).toBeDefined();
    expect(j1.tail[0].text).toBe(e.text);
  });
});

describe('story-004 AC-2: детерминированная FNV-1a хеш-цепочка, O(1) сравнение, локализация', () => {
  test('FNV-1a 32-bit → эталонные векторы (offset=2166136261, prime=16777619)', () => {
    expect(fnv1a32('')).toBe(0x811c9dc5);
    expect(fnv1a32('a')).toBe(0xe40c292c);
    expect(fnv1a32('foobar')).toBe(0xbf9cf968);
    // кириллица детерминирована (UTF-16 code units)
    expect(fnv1a32('Событие')).toBe(fnv1a32('Событие'));
    expect(fnv1a32('Событие')).not.toBe(fnv1a32('событие'));
  });

  test('каноническая сериализация → стабильный порядок ключей, формат зафиксирован', () => {
    const a: GameEvent = { type: 'T', text: 'текст', params: { b: 2, a: 1 } };
    const b: GameEvent = { params: { a: 1, b: 2 }, text: 'текст', type: 'T' };
    expect(canonicalEventJson(a)).toBe('{"params":{"a":1,"b":2},"text":"текст","type":"T"}');
    expect(canonicalEventJson(a)).toBe(canonicalEventJson(b)); // порядок ключей не влияет
    // отсутствие params отличается от пустого params
    expect(canonicalEventJson({ type: 'T', text: 'текст' })).toBe('{"text":"текст","type":"T"}');
    expect(canonicalEventJson({ type: 'T', text: 'текст', params: {} })).toBe('{"params":{},"text":"текст","type":"T"}');
    // поле hash (звено цепочки) не входит в каноническую сериализацию
    expect(canonicalEventJson({ ...a, hash: 'deadbeef' })).toBe(canonicalEventJson(a));
    // строковые/логические параметры сериализуются JSON
    expect(canonicalEventJson({ type: 'T', text: 'т', params: { s: 'стр', f: true } }))
      .toBe('{"params":{"f":true,"s":"стр"},"text":"т","type":"T"}');
  });

  test('1000 одинаковых событий в двух журналах → одинаковые корневой hash и length; сравнение O(1)', () => {
    const events = makeEvents(1000);
    const a = buildJournal(events);
    const b = buildJournal(events);
    expect(a.hash).toBe(b.hash);
    expect(a.length).toBe(b.length);
    expect(a.length).toBe(1000);
    expect(journalsEqual(a, b)).toBe(true);
    // O(1): сравнение читает только length+hash (Proxy-ловушка на сегментах/tail)
    const trap = { get(): never { throw new Error('O(1)-сравнение не должно обходить события'); } };
    const guardedA = { length: a.length, hash: a.hash, segments: new Proxy([], trap), tail: new Proxy([], trap) } as unknown as Journal;
    const guardedB = { length: b.length, hash: b.hash, segments: new Proxy([], trap), tail: new Proxy([], trap) } as unknown as Journal;
    expect(journalsEqual(guardedA, guardedB)).toBe(true);
    // цепочка инкрементальна: hash каждого события = H(prevHash, event)
    const all = journalEvents(a);
    let prev = INITIAL_HASH;
    for (let i = 0; i < all.length; i++) {
      const expected = eventHash(prev, events[i]);
      expect(all[i].hash).toBe(expected);
      prev = expected;
    }
    expect(a.hash).toBe(prev);
    expect(a.hash).toMatch(/^[0-9a-f]{8}$/);
  });

  test('расхождение на событии №700 → journalsEqual=false, firstDivergence=699', () => {
    const base = makeEvents(1000);
    const altered = base.slice();
    altered[699] = { ...altered[699], text: 'Событие номер 699: расхождение журнала' };
    const a = buildJournal(base);
    const b = buildJournal(altered);
    expect(journalsEqual(a, b)).toBe(false);
    expect(firstDivergence(a, b)).toBe(699); // 0-based индекс события №700
    expect(firstDivergence(b, a)).toBe(699);
    // идентичные журналы → null
    expect(firstDivergence(a, buildJournal(base))).toBeNull();
  });

  test('краевые расхождения: пустой журнал, одно событие, первое/последнее, префикс, перестановка', () => {
    const empty = emptyJournal();
    const one = buildJournal(makeEvents(1));
    expect(journalsEqual(empty, empty)).toBe(true);
    expect(firstDivergence(empty, empty)).toBeNull();
    expect(journalsEqual(empty, one)).toBe(false);
    expect(firstDivergence(empty, one)).toBe(0); // префикс: расхождение на первой записи хвоста
    expect(firstDivergence(one, empty)).toBe(0);
    // расхождение в первом событии
    const events = makeEvents(50);
    const firstChanged = events.slice();
    firstChanged[0] = { ...firstChanged[0], text: 'Первое событие изменено' };
    expect(firstDivergence(buildJournal(events), buildJournal(firstChanged))).toBe(0);
    // расхождение в последнем событии
    const lastChanged = events.slice();
    lastChanged[49] = { ...lastChanged[49], text: 'Последнее событие изменено' };
    expect(firstDivergence(buildJournal(events), buildJournal(lastChanged))).toBe(49);
    // перестановка двух событий → другой корневой hash, локализация на первой перестановке
    const swapped = events.slice();
    const tmp = swapped[10];
    swapped[10] = swapped[20];
    swapped[20] = tmp;
    const ja = buildJournal(events);
    const jb = buildJournal(swapped);
    expect(ja.hash).not.toBe(jb.hash);
    expect(firstDivergence(ja, jb)).toBe(10);
    // разная длина при общем префиксе
    expect(firstDivergence(buildJournal(events.slice(0, 30)), ja)).toBe(30);
  });

  test('мутация H (другой prime) → детерминизм относительно эталона ломается; откат', async () => {
    const events = makeEvents(100);
    const reference = buildJournal(events); // эталон построен ДО мутации
    const { mod, cleanup } = await mutantModule([
      { from: 'Math.imul(h, 0x01000193)', to: 'Math.imul(h, 0x01000195)' },
    ]);
    try {
      let mutant = mod.emptyJournal();
      for (let i = 0; i < events.length; i++) mutant = mod.appendEvent(mutant, events[i]);
      // мутант обязан разойтись с эталоном (тест чувствителен к подмене H)
      expect(mutant.hash).not.toBe(reference.hash);
      expect(mod.journalsEqual(mutant, reference)).toBe(false);
      expect(mod.fnv1a32('foobar')).not.toBe(0xbf9cf968);
    } finally {
      cleanup();
    }
    // откат: продуктовый модуль детерминирован и совпадает с эталоном
    const restored = buildJournal(events);
    expect(restored.hash).toBe(reference.hash);
    expect(fnv1a32('foobar')).toBe(0xbf9cf968);
  });
});

describe('story-004 AC-3: бюджет N=100_000, ≤10 МБ, per-append ≤ chunk+spine, без плоского append', () => {
  test('N=100_000 append → сериализованный журнал ≤ 10 МБ, структура корректна', () => {
    const N = 100_000;
    const events = makeCompactEvents(N);
    let j = emptyJournal();
    for (let i = 0; i < N; i++) j = appendEvent(j, events[i]);
    expect(j.length).toBe(N);
    expect(j.segments.length).toBe(Math.floor(N / SEGMENT_SIZE));
    expect(j.tail.length).toBe(N % SEGMENT_SIZE);
    const serialized = JSON.stringify(j);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    expect(bytes).toBeLessThanOrEqual(10 * 1024 * 1024); // бюджет manifest ≤10 МБ
    expect(bytes).toBeGreaterThan(0);
    // хеш-цепочка пережила длинную последовательность: корень = звено последнего события
    const last = j.tail.length > 0 ? j.tail[j.tail.length - 1] : j.segments[j.segments.length - 1][SEGMENT_SIZE - 1];
    expect(j.hash).toBe(last.hash);
    expect(j.hash).toMatch(/^[0-9a-f]{8}$/);
  }, 60_000);

  test('per-append копирует ≤ chunk+spine ссылок на длинной последовательности (структурно, не wall-clock)', () => {
    // Полная инструментация 100_000 append квадратична по накладным расходам
    // прокси, поэтому структурный бюджет проверяется на детерминированной
    // выборке позиций (включая границы сегментов и глубокий spine),
    // а весь N=100_000 прогон проверяется на размер/форму выше.
    const positions = [0, 1, 255, 256, 257, 511, 512, 513, 1024, 4096, 10_000, 25_000, 50_000, 75_000, 99_999];
    const events = makeCompactEvents(100_000);
    let j = emptyJournal();
    let checked = 0;
    for (let i = 0; i < events.length; i++) {
      if (positions.includes(i)) {
        const spine = j.segments.length + 1;
        const budget = SEGMENT_SIZE + spine + 2;
        const { next, copies } = appendCopies(j, events[i]);
        expect(copies).toBeLessThanOrEqual(budget);
        expect(next.length).toBe(i + 1);
        j = next;
        checked++;
      } else {
        j = appendEvent(j, events[i]);
      }
    }
    expect(checked).toBe(positions.length);
    expect(j.length).toBe(100_000);
  }, 120_000);

  test('плоский append отсутствует в исходниках journal.ts (статическая проверка)', () => {
    const source = readFileSync(join(engineSrc, 'core', 'journal.ts'), 'utf8');
    // запрещённые формы плоского append по ADR-0010 (в коде, не в комментариях)
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/\[\s*\.\.\.\s*j(?:ournal)?\s*,/);
    expect(code).not.toMatch(/\[\s*\.\.\.\s*j\.segments\s*,\s*\.\.\./);
    expect(code).not.toMatch(/\.concat\(\s*\[?\s*e/);
    // структурный путь присутствует: tail-чанк + перенос заполненного сегмента
    expect(code).toMatch(/\[\s*\.\.\.\s*j\.tail\s*,/);
    expect(code).toMatch(/\[\s*\.\.\.\s*j\.segments\s*,\s*tail\s*\]/);
  });

  test('мутация на плоский [...journal,e] → счётчик копий O(N) на append → структурный тест падает; откат', async () => {
    // Мутант: плоский иммутабельный append поверх сегментированной формы —
    // каждый append копирует ВСЕ прежние события (O(N)), суммарно O(N²).
    const { mod, cleanup } = await mutantModule([
      {
        from: 'const tail = [...j.tail, stamped];',
        to: 'const flat = [...j.segments.flat(), ...j.tail]; const tail = [...flat, stamped];',
      },
      {
        from: 'return { segments: j.segments, tail, length: j.length + 1, hash };',
        to: 'return { segments: [], tail, length: j.length + 1, hash };',
      },
      {
        from: 'return { segments: [...j.segments, tail], tail: [], length: j.length + 1, hash };',
        to: 'return { segments: [], tail, length: j.length + 1, hash };',
      },
    ]);
    try {
      const events = makeCompactEvents(2000);
      let j: Journal = mod.emptyJournal();
      let maxCopies = 0;
      let lastCopies = 0;
      for (let i = 0; i < events.length; i++) {
        const { next, copies } = appendCopies(j, events[i], mod.appendEvent);
        maxCopies = Math.max(maxCopies, copies);
        lastCopies = copies;
        j = next;
      }
      // деградация доказана: копии растут с N (O(N) на append, не ≤ chunk+spine)
      expect(lastCopies).toBeGreaterThan(SEGMENT_SIZE + 2);
      expect(lastCopies).toBeGreaterThanOrEqual(events.length - 1); // ~N копий на последнем append
      expect(maxCopies).toBe(lastCopies);
      // структурный бюджет AC-3 на мутанте НЕ выполняется (тест обязан падать)
      const budget = SEGMENT_SIZE + j.segments.length + 3;
      expect(lastCopies).toBeGreaterThan(budget);
    } finally {
      cleanup();
    }
    // откат: продуктовый append снова в бюджете chunk+spine
    const events = makeCompactEvents(2000);
    let j = emptyJournal();
    for (let i = 0; i < events.length; i++) {
      const { next, copies } = appendCopies(j, events[i]);
      expect(copies).toBeLessThanOrEqual(SEGMENT_SIZE + j.segments.length + 3);
      j = next;
    }
  }, 120_000);
});

describe('story-004 AC-4: строки GameEvent русские, формируются engine (ADR-0001)', () => {
  test('события разных типов с числовыми параметрами → text непустой и содержит кириллицу', () => {
    const events: GameEvent[] = [
      { type: 'RUN_STARTED', text: 'Забег начат: сид зафиксирован', params: { seed: 42 } },
      { type: 'FACES_ENTERED', text: 'Грани приняты: сумма 12', params: { total: 12, face: 6 } },
      { type: 'DAMAGE_DEALT', text: 'Урон нанесён: 7 очков', params: { damage: 7 } },
      { type: 'SCORE_CHANGED', text: 'Оценка изменена: +3 очка', params: { delta: 3 } },
      { type: 'BURN_APPLIED', text: 'Сгорание применено к цели', params: { stacks: 2 } },
      { type: 'TURN_ENDED', text: 'Ход завершён' },
    ];
    const j = buildJournal(events);
    const all = journalEvents(j);
    expect(all.length).toBe(events.length);
    for (const e of all) {
      expect(typeof e.text).toBe('string');
      expect(e.text.trim().length).toBeGreaterThan(0);
      expect(/[а-яё]/i.test(e.text)).toBe(true);
      // латинских предложений нет (только кириллица, цифры, знаки препинания)
      expect(e.text).not.toMatch(/[a-z]{3,}/i);
    }
    // строки сформированы engine: appendEvent — единственный путь журналирования,
    // UI-текст не принимается (валидация отклоняет не-русские строки)
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: 'English only event text' })).toThrow(/русск/i);
  });

  test('пустое событие запрещено: пустой/пробельный text, пустой type → отказ с русской причиной', () => {
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: '' })).toThrow();
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: '   ' })).toThrow();
    expect(() => appendEvent(emptyJournal(), { type: '', text: 'Русский текст' })).toThrow();
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: '12345 !!!' })).toThrow(/русск/i);
    // невалидное событие не меняет журнал (чистый отказ до мутации)
    const j = buildJournal(makeEvents(3));
    expect(() => appendEvent(j, { type: 'T', text: '' })).toThrow();
    expect(j.length).toBe(3);
    expect(j.hash).toBe(buildJournal(makeEvents(3)).hash);
    // неконечные числа в параметрах запрещены (тотальность сериализации)
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: 'Текст', params: { n: NaN } })).toThrow();
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: 'Текст', params: { n: Infinity } })).toThrow();
  });

  test('мутация «английская строка» → валидация AC-4 падает; откат', async () => {
    const { mod, cleanup } = await mutantModule([
      {
        from: "throw new Error('Событие журнала: текст события должен быть русской строкой (ADR-0001)');",
        to: 'void 0;',
      },
    ]);
    try {
      // мутант пропускает английскую строку — проверка AC-4 на мутанте НЕ проходит
      const j = mod.appendEvent(mod.emptyJournal(), { type: 'T', text: 'English only event text' });
      expect(/[а-яё]/i.test(j.tail[0].text)).toBe(false); // нарушение ADR-0001 наблюдаемо
    } finally {
      cleanup();
    }
    // откат: продуктовая валидация снова отклоняет не-русские строки
    expect(() => appendEvent(emptyJournal(), { type: 'T', text: 'English only event text' })).toThrow(/русск/i);
    const ok = appendEvent(emptyJournal(), { type: 'T', text: 'Русская строка события' });
    expect(/[а-яё]/i.test(ok.tail[0].text)).toBe(true);
  });
});
