// Журнал событий забега — структурно-разделяемая персистентная структура
// (ADR-0010, ревизия 2026-11-20; story-004 эпика foundation-engine-core).
//
// Инварианты:
// - appendEvent копирует только tail-чанк + spine (O(SEGMENT_SIZE + число сегментов));
//   завершённые сегменты разделяются между снимками по ссылке.
// - Плоский иммутабельный append `[...journal, e]` ЗАПРЕЩЁН (O(N²) на забег).
// - Инкрементальная хеш-цепочка: каждое событие несёт hash = H(prevHash, event) =
//   FNV-1a(prevHash + '|' + canonical(event)); Journal.hash — хеш последнего
//   события, стартовый хеш пустого журнала — INITIAL_HASH.
// - Строки событий русские, формируются engine (ADR-0001); reject-причины в журнал
//   не попадают (ADR-0010) — журнал пополняет только reducer принятых действий.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): ни DOM, ни Storage, ни RNG.

/** Размер завершённого сегмента журнала (фиксированный чанк, пример ADR-0010). */
export const SEGMENT_SIZE = 256;

/**
 * Стартовый хеш пустого журнала — FNV-1a offset basis (2166136261),
 * 8 шестнадцатеричных символов в нижнем регистре.
 */
export const INITIAL_HASH = '811c9dc5';

/**
 * Событие журнала. Минимальный инфраструктурный состав (story-004):
 * содержательные игровые события (урон/оценка/сгорание) добавляют Core-эпики.
 * `text` — русская строка, формируемая движком (ADR-0001), не UI.
 */
export type GameEvent = {
  /** Тип события (идентификатор; игровые типы вводят Core-эпики). */
  readonly type: string;
  /** Русская строка события для панели ГМа (ADR-0001). */
  readonly text: string;
  /** Необязательные числовые/строковые/логические параметры события. */
  readonly params?: Readonly<Record<string, string | number | boolean>>;
  /**
   * Звено хеш-цепочки H(prevHash, event) — присваивается appendEvent при
   * журналировании; во входном событии игнорируется (перезаписывается).
   * В каноническую сериализацию не входит (хеш над содержимым события).
   */
  readonly hash?: string;
};

/**
 * Структурно-разделяемый журнал (ADR-0010): завершённые сегменты фиксированного
 * размера разделяются между снимками, tail — текущий незаполненный сегмент.
 * `hash` — корень инкрементальной хеш-цепочки (хеш последнего события).
 */
export type Journal = {
  /** Завершённые сегменты по SEGMENT_SIZE записей; разделяются между снимками. */
  readonly segments: readonly (readonly GameEvent[])[];
  /** Текущий незаполненный сегмент (0..SEGMENT_SIZE-1 записей). */
  readonly tail: readonly GameEvent[];
  /** Общее число записей журнала. */
  readonly length: number;
  /** Корень хеш-цепочки: хеш последнего события (INITIAL_HASH для пустого). */
  readonly hash: string;
};

/** Пустой журнал: нет сегментов/записей, стартовый хеш цепочки. */
export function emptyJournal(): Journal {
  return { segments: [], tail: [], length: 0, hash: INITIAL_HASH };
}

/**
 * Проверяет пригодность события к журналированию: непустой тип, непустая
 * русская строка текста (ADR-0001), параметры только string/number/boolean
 * с конечными числами (тотальность канонической сериализации).
 * Бросает Error с русской причиной — событие невалидно как данные движка.
 */
function validateEvent(e: GameEvent): void {
  if (typeof e.type !== 'string' || e.type.trim().length === 0) {
    throw new Error('Событие журнала: поле type должно быть непустой строкой');
  }
  if (typeof e.text !== 'string' || e.text.trim().length === 0) {
    throw new Error('Событие журнала: поле text должно быть непустой строкой');
  }
  if (!/[а-яё]/i.test(e.text)) {
    throw new Error('Событие журнала: текст события должен быть русской строкой (ADR-0001)');
  }
  const params = e.params;
  if (params !== undefined) {
    const keys = Object.keys(params);
    for (let i = 0; i < keys.length; i++) {
      const value = params[keys[i]];
      const t = typeof value;
      if (t !== 'string' && t !== 'number' && t !== 'boolean') {
        throw new Error('Событие журнала: параметры должны быть string/number/boolean');
      }
      if (t === 'number' && !Number.isFinite(value)) {
        throw new Error('Событие журнала: числовые параметры должны быть конечными');
      }
    }
  }
}

/**
 * Каноническая сериализация события для хеш-цепочки: JSON со стабильным
 * порядком ключей (лексикографическая сортировка на каждом уровне).
 * Формат зафиксирован тестом journal_structural.test.ts: ключи верхнего уровня
 * `params` (если присутствует), `text`, `type`; ключи params сортируются;
 * примитивы сериализуются JSON.stringify. Отсутствие params отличается от {}.
 * Поле hash (звено цепочки) в сериализацию не входит.
 */
export function canonicalEventJson(e: GameEvent): string {
  const parts: string[] = [];
  const params = e.params;
  if (params !== undefined) {
    const keys = Object.keys(params).sort();
    const inner = keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(params[k])}`).join(',');
    parts.push(`"params":{${inner}}`);
  }
  parts.push(`"text":${JSON.stringify(e.text)}`);
  parts.push(`"type":${JSON.stringify(e.type)}`);
  return `{${parts.join(',')}}`;
}

/**
 * FNV-1a 32-bit (ADR-0010): offset basis 2166136261, prime 16777619.
 * Хеш считается по UTF-16 code units строки (charCodeAt) — детерминирован
 * для любых строк, включая кириллицу; результат — беззнаковое 32-bit число.
 */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5; // 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193); // 16777619
  }
  return h >>> 0;
}

/**
 * Звено хеш-цепочки: hash события = H(prevHash, event) = FNV-1a над
 * `prevHash + '|' + canonicalEventJson(event)`. prevHash — 8 hex-символов
 * (фиксированная длина делает конкатенацию однозначной). Результат — 8 hex.
 */
export function eventHash(prevHash: string, e: GameEvent): string {
  return fnv1a32(prevHash + '|' + canonicalEventJson(e)).toString(16).padStart(8, '0');
}

/**
 * Чистый append события в журнал (ADR-0010): копируется только tail-чанк
 * (≤ SEGMENT_SIZE ссылок), при заполнении tail — spine сегментов
 * (≤ число сегментов ссылок); завершённые сегменты прежних снимков не
 * копируются и разделяются по ссылке. Входной журнал и событие не мутируются;
 * событие штампуется звеном хеш-цепочки (новый объект, O(1)).
 * Хеш обновляется инкрементально: O(длина события), без обхода журнала.
 * Плоский append `[...journal, e]` запрещён — этот путь O(чанк + spine).
 */
export function appendEvent(j: Journal, e: GameEvent): Journal {
  validateEvent(e);
  const hash = eventHash(j.hash, e);
  const stamped: GameEvent = { type: e.type, text: e.text, ...(e.params !== undefined ? { params: e.params } : {}), hash };
  const tail = [...j.tail, stamped];
  if (tail.length === SEGMENT_SIZE) {
    // Заполненный tail становится завершённым сегментом (перенос без копии),
    // spine копируется, новый tail пуст. Прежние сегменты — те же ссылки.
    return { segments: [...j.segments, tail], tail: [], length: j.length + 1, hash };
  }
  return { segments: j.segments, tail, length: j.length + 1, hash };
}

/**
 * O(1)-сравнение журналов по корневому хешу + длине (ADR-0010),
 * без поэлементного обхода. Ложноположительное равенство возможно только
 * при коллизии FNV-1a (некриптографический хеш — допустимо по ADR).
 */
export function journalsEqual(a: Journal, b: Journal): boolean {
  return a.length === b.length && a.hash === b.hash;
}

/**
 * Локализация первого расхождения журналов (для replay foundation-replay).
 * Сначала O(1)-гейт по корню+длине; при неравенстве — поиск первого события
 * с различным звеном цепочки (hash штампуется appendEvent; при его отсутствии —
 * сравнение канонической сериализации). Разделяемые по ссылке сегменты
 * пропускаются целиком (структурное разделение ускоряет поиск).
 *
 * Возвращает 0-based индекс первого расходящегося события; если один журнал
 * является префиксом другого — длину меньшего (расхождение на первой записи
 * «хвоста»); null — последовательности событий идентичны. Гейт может сообщить
 * о неравенстве при повреждённом поле hash — локализация подтверждает
 * фактическое расхождение событий (или его отсутствие).
 */
export function firstDivergence(a: Journal, b: Journal): number | null {
  if (a.length === b.length && a.hash === b.hash) return null;
  const minLen = Math.min(a.length, b.length);
  let index = 0;
  for (let s = 0; index < minLen; s++) {
    const sa = s < a.segments.length ? a.segments[s] : a.tail;
    const sb = s < b.segments.length ? b.segments[s] : b.tail;
    const take = Math.min(sa.length, sb.length, minLen - index);
    if (sa !== sb) {
      for (let k = 0; k < take; k++) {
        const ea = sa[k];
        const eb = sb[k];
        const differs = ea.hash !== undefined && eb.hash !== undefined
          ? ea.hash !== eb.hash
          : canonicalEventJson(ea) !== canonicalEventJson(eb);
        if (differs) return index + k;
      }
    }
    index += take;
  }
  return a.length === b.length ? null : minLen;
}
