/**
 * Статический сканер запрета хардкода игровых значений (ADR-0008, ревизия
 * 2026-11-20; foundation-registry story-004).
 *
 * Единственный источник игровых чисел — типизированный Registry
 * (src/engine/src/data/registry.ts, генерируется tools/gen-registry.mjs из
 * design/registry/entities.yaml). Сканер собирает множество игровых значений
 * из yaml (constants.value + tables.values рекурсивно, включая числовые ключи
 * и вложенные hp/dice/очки/множители; deprecated-записи не учитываются) и
 * сканирует продуктовые исходники engine (src/engine/src, кроме
 * data/registry.ts) и app (src/app/src): числовой литерал, равный игровому
 * значению, вне Registry — нарушение.
 *
 * Реализация повторяет конвенцию сканера изоляции (story-001,
 * tests/unit/engine/support/engine-isolation-scanner.ts): типы стираются
 * `node:module.stripTypeScriptTypes` (Node ≥22.13, offset'ы сохраняются),
 * лексер маскирует комментарии/строки/regex-литералы/статические части
 * шаблонов — упоминания чисел в них НЕ считаются; код внутри `${}`-интерполяций
 * остаётся кодом. Лексер maskNonCode/maskedText переиспользован из сканера
 * изоляции без изменений (сам модуль story-001 не редактируется).
 *
 * Allowlist — явный список записей «файл + значения + паттерн строки +
 * обоснование»: алгоритмические константы PRNG (ADR-0006) и FNV-1a (ADR-0010),
 * структурные числа (версия схемы, приращение длины, граница домена).
 * Игровое значение из yaml может быть освобождено ТОЛЬКО записью с паттерном
 * строки (file+line scope) — глобальное сокрытие игрового значения запрещено
 * (проверяется тестом-аудитом allowlist). Молчаливых исключений нет.
 *
 * Известные ограничения (перехват произвольной обфускации вне scope story-004):
 * - BigInt-литералы (`5n`) не отслеживаются (engine — JSON-числа, ADR-0002);
 * - вычисляемые значения (`2+3`, `Number('5')`) статически не выводятся;
 * - нестираемый TS-синтаксис (enum/namespace/JSX) — fail-closed нарушение:
 *   скан не может гарантировать чистоту.
 *
 * Модуль — тестовая инфраструктура (yaml — dev-зависимость корня), не часть
 * engine-runtime. Переиспользуется тестом registry_hardcode_guard.test.ts и
 * мутационной проверкой чувствительности (один код сканирования для обоих).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { join, relative } from 'node:path';
import { parse } from 'yaml';
import { transformSync } from 'esbuild';

// stripTypeScriptTypes доступен с Node 22.13; на более старых версиях скан
// fail-closed, а не молча пропускает типы (ложная чистота недопустима).
const stripTypes = nodeModule.stripTypeScriptTypes;

/** Категория нарушения запрета хардкода. */
export type HardcodeViolationKind = 'hardcoded-game-value' | 'unsupported-syntax';

/** Одно нарушение с позицией в файле («файл:строка:литерал»). */
export interface HardcodeViolation {
  /** Путь файла относительно корня сканирования. */
  file: string;
  line: number;
  column: number;
  /** Исходный текст литерала (как написан: `5`, `5.0`, `0x5`, `1_000`). */
  literal: string;
  /** Числовое значение литерала; null для нарушений сканирования. */
  value: number | null;
  kind: HardcodeViolationKind;
  message: string;
}

/**
 * Запись allowlist: явное освобождение конкретных числовых значений в
 * конкретном продуктовом файле. `pattern` — RegExp по маскированному тексту
 * строки (комментарии/строки уже стёрты): null = любая строка файла (допустимо
 * только для НЕигровых значений — алгоритмические константы PRNG/FNV,
 * структурные диапазоны; тест-аудит запрещает null-паттерн для игровых чисел).
 * Каждая запись обязана иметь обоснование (ссылка на ADR/структурная роль).
 */
export interface AllowlistEntry {
  /** Продуктовый файл относительно корня репозитория. */
  file: string;
  /** Освобождаемые числовые значения литералов. */
  values: readonly number[];
  /** Паттерн строки кода; null — любая строка файла (только неигровые значения). */
  pattern: RegExp | null;
  /** Обоснование: ADR-ссылка или структурная роль. */
  justification: string;
}

/**
 * Явный allowlist неигровых использований (AC-2). Расширение для сокрытия
 * игрового значения — нарушение духа правила (review); тест-аудит проверяет,
 * что игровые значения освобождаются только file+pattern записями.
 */
export const HARDCODE_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    file: 'src/engine/src/core/rng.ts',
    values: [0x6d2b79f5, 0x9e3779b9, 0x85ebca6b, 0x21f0aaad, 0x735a2d97, 61],
    pattern: null,
    justification: 'ADR-0006: алгоритмические константы mulberry32/splitmix32 (код PRNG дословно), не игровые величины',
  },
  {
    file: 'src/engine/src/core/rng.ts',
    values: [7, 14, 15, 16],
    pattern: null,
    justification: 'ADR-0006: битовые сдвиги mulberry32/splitmix32 (код PRNG дословно) — структурные, не игровые величины',
  },
  {
    file: 'src/engine/src/core/rng.ts',
    values: [1],
    pattern: /1 \| a/,
    justification: 'ADR-0006: mulberry32 дословно `Math.imul(a ^ (a >>> 15), 1 | a)`; не base_lock_limit',
  },
  {
    file: 'src/engine/src/core/rng.ts',
    values: [4294967296],
    pattern: null,
    justification: 'ADR-0006: 2^32 — нормализация uint32 → float [0,1); структурный диапазон, не игровое значение',
  },
  {
    file: 'src/engine/src/core/rng-draws.ts',
    values: [4294967296],
    pattern: null,
    justification: 'ADR-0006: 2^32 — диапазон rejection sampling (контракт nextInt); структурный, не игровое значение',
  },
  {
    file: 'src/engine/src/core/rng-draws.ts',
    values: [1],
    pattern: /bound < 1/,
    justification: 'Структурная нижняя граница домена nextInt [0, bound) (контракт ADR-0006); не base_lock_limit',
  },
  {
    file: 'src/engine/src/core/journal.ts',
    values: [0x811c9dc5, 0x01000193],
    pattern: null,
    justification: 'ADR-0010: FNV-1a offset basis (2166136261) и prime (16777619) — константы хеш-алгоритма, не игровые величины',
  },
  {
    file: 'src/engine/src/core/journal.ts',
    values: [256],
    pattern: /SEGMENT_SIZE = 256/,
    justification: 'ADR-0010: размер сегмента журнала — структурный чанк персистентной структуры, не игровое значение',
  },
  {
    file: 'src/engine/src/core/journal.ts',
    values: [1],
    pattern: /j\.length \+ 1/,
    justification: 'Структурное приращение длины журнала (appendEvent, ADR-0010); не base_lock_limit',
  },
  {
    file: 'src/engine/src/core/state.ts',
    values: [2],
    pattern: /RUN_STATE_VERSION = 2/,
    justification: 'ADR-0010/ADR-0009 (миграция run-002): версия схемы RunState — структурная константа версионирования, не combo_scores.set.2',
  },
  // ─── Структурный нуль после tables.knight_trigger (classes-001, ADR-0008) ───
  // Производная копия шкалы §6.1 вводит порог 0 («всегда», уровень 5) и ключ 0;
  // collectGameValues добавляет 0 в множество игровых значений. Структурные нули
  // engine (индексы/счётчики/пустые значения/нормализация uint32/базовый уровень 0)
  // существовали до шкалы и не являются порогами Рыцаря. Освобождаются ТОЛЬКО
  // file+pattern (тест-аудит AC-2); игровая роль нуля вне паттерна — нарушение.
  {
    file: 'src/engine/src/core/journal.ts',
    values: [0],
    pattern: /length: 0|length === 0|let i = 0|let s = 0|let k = 0|let index = 0|>>> 0/,
    justification: 'Структурные нули журнала (ADR-0010): пустая длина/счётчики циклов/нормализация FNV >>>0; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/core/mode-equality.ts',
    values: [0],
    pattern: /let i = 0|let index = 0|let seg = 0|\.pos = 0/,
    justification: 'Структурные нули обхода/курсора mode-equality (ADR-0002): индексы/позиция; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/rewards/generate.ts',
    values: [0, 1, 2],
    pattern: /index < 0|length === 0|options\[0\]|options\[1\]|options\[2\]/,
    justification: 'Структурные индексы стадии B алтаря (ADR-0009 §2/B1, RULES §9.2): позиция категории в кортеже 0..2, проверка пустого пула; не игровые значения single_face/set/quad',
  },
  {
    file: 'src/engine/src/core/policy.ts',
    values: [0],
    pattern: /length === 0|length !== 0|let i = 0|hp > 0/,
    justification: 'Структурные нули policy (ADR-0002): пустой стол/партия, счётчик цикла; story-010: граница живучести врага hp>0 в enemyFacesWindow (R6 — мёртв при hp≤0, RULES.md §5/Q12, не порог knight_trigger)',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [0],
    pattern: /length !== 0|length === 0|length > 0|players <= 0|level: 0|iceCounter: 0|initiative\[0\]|D6_FACES\[0\]|floors\[0\]|firstFloor\[0\]|>>> 0|idx >= 0|, 0\);|let splitCount = 0|removed\.size === 0|\?\? 0|hpLoss === 0|scoring === 0/,
    justification: 'Структурные нули reducer (ADR-0002/0010): пустые проверки/индексы/базовый уровень 0/счётчик Ледяного 0/нормализация сида; story-004 — начальные суммы reduce/счётчики раскола и сравнения «урона/зачётных нет» (EVALUATE_ROLL); не порог knight_trigger',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [1],
    pattern: /splitCount \+= 1/,
    justification: 'Структурный инкремент счётчика расколов Обсидианового в журнале EVALUATE_ROLL (story-004); не base_lock_limit',
  },
  {
    file: 'src/engine/src/core/replay.ts',
    values: [0],
    pattern: /length === 0|actions\[0\]|let i = 0/,
    justification: 'Структурные нули replay (ADR-0010): пустой журнал/первый экшен/счётчик цикла; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/core/rng.ts',
    values: [0],
    pattern: /\| 0|>>> 0/,
    justification: 'ADR-0006: нормализация uint32 (|0 / >>>0) в mulberry32/splitmix32 — структурная, не порог knight_trigger',
  },
  {
    file: 'src/engine/src/core/run.ts',
    values: [0],
    pattern: /floorIndex === 0|restKinds\[0\]/,
    justification: 'Структурные нули generateRun (ADR-0010): индекс этажа 0/первый набор видов; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/core/state.ts',
    values: [0],
    pattern: /BLANK_SEED = 0|out\[combo\] = 0|current: 0|locked: 0|gold: 0|floor: 0/,
    justification: 'Структурные нули blank-state (ADR-0002/0010): placeholder-сид/базовый уровень прокачки 0/пустой банк/золото/этаж; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/damage/compute-damage.ts',
    values: [0],
    pattern: /mage_multiplier\[0\]|value: 0|let total = 0/,
    justification: 'Структурные нули computeDamage (ADR-0007/0008): базовый уровень 0 шкалы Мага §6.2 (mage_multiplier[0], classes-003)/обнуление иммунитетом/фильтром/сумма; не порог knight_trigger. Индексы DOUBLE/output_range удалены миграцией адресации 2026-11-26 (registry.tables.damage_multipliers).',
  },
  {
    file: 'src/engine/src/damage/damage-journal.ts',
    values: [0],
    pattern: /amount: 0|locked === 0/,
    justification: 'Структурные нули damage-journal (story-009): нулевое событие сгорания/пустая закреплённая часть; не порог knight_trigger. Граница ghost_threshold снята миграцией адресации 2026-11-26 (damage_multipliers.ghost_threshold_per_floor).',
  },
  {
    file: 'src/engine/src/classes/electrify-blood.ts',
    values: [0],
    pattern: /let sum = 0|let count = 0|let total = 0|\?\? 0/,
    justification: 'Структурные нули electrify-blood (classes-005, ADR-0002/0008): начальные суммы/счётчик набора/аккумулятор вкладов по владельцу; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/classes/electrify-blood.ts',
    values: [1],
    pattern: /count \+= 1/,
    justification: 'Структурное приращение счётчика наэлектризованных костей electrify-blood (classes-005, ADR-0002): count++ по костям набора; не base_lock_limit',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [0],
    pattern: /hp <= 0/,
    justification: 'Структурный нуль границы жизни BLOOD_MAGIC_TARGET (classes-005, RULES §5/Q12): мёртв при hp≤0, не порог knight_trigger',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [1],
    pattern: /PENCIL_EXTRA_LOCKS = 1/,
    justification: 'turn-machine-006 E14: слот Карандаша «даёт ещё одно закрепление» (RULES.md §3.4 [УТОЧНЕНО], registry items.pencil.notes) — единица поверх базового лимита; сам лимит читается из registry.constants.base_lock_limit, не хардкод (ADR-0008)',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [1],
    pattern: /locksUsed: battle\.charges\.locksUsed \+ 1/,
    justification: 'turn-machine-006: структурное приращение счётчика зарядов закреплений за бой (принятый LOCK расходует один заряд); лимит — registry.constants.base_lock_limit, не хардкод (ADR-0008)',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [0],
    pattern: /current: 0, locked: 0|result\.total === 0|locked > 0|total: 0|dealt === 0/,
    justification: 'turn-machine-007/008: структурные нули RECORD/сгорания (обнуление обеих частей банка §3.4 п.1/§3.5 — схема blank-state; «урона нет» — сохранение ссылки battle без аллокации; пустой итог locked-прогона; «закрепа нет» — hasStrike §3.5); не порог knight_trigger (ADR-0008)',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [0],
    pattern: /hp > 0|heal > 0|for \(let i = 0|for \(let die = 0|let sum = 0|let attackDealt = 0|take >= 0|endedIndex < 0|\? 0|slice\(0,/,
    justification: 'turn-machine-009: структурные нули цепочки конца хода §3.7 (endTurnChain) — граница живучести hp>0/hp≤0 (Q12, не потолок), инициализация счётчиков/сумм, индексы обходов цикла и очереди Кофе, начало среза; величин из реестра (knight_trigger/base_lock_limit) здесь нет (ADR-0008)',
  },
  {
    file: 'src/engine/src/core/reducer.ts',
    values: [1],
    pattern: /let take = -1|take \+ 1|take - 1|endedIndex \+ 1/,
    justification: 'turn-machine-009: структурные единицы endTurnChain — страж «не найдено» (-1), сдвиг указателя очереди Кофе/старта обхода инициативы (+1/-1); не base_lock_limit (ADR-0008)',
  },
  {
    file: 'src/engine/src/scoring/score-roll.ts',
    values: [0],
    pattern: /slice\(0,|let i = 0|let k = 0|let bestCount = 0|let total = 0/,
    justification: 'Структурные нули scoreRoll (ADR-0008): срез граней/счётчики циклов/начальные суммы; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/scoring/validate-breakdown.ts',
    values: [0],
    pattern: /slice\(0,|n < 0|let i = 0|entryFaces\[0\]/,
    justification: 'Структурные нули validateBreakdown (ADR-0002): срез граней/нижняя граница индекса/счётчик/первая грань; не порог knight_trigger',
  },
  {
    file: 'src/engine/src/turn/turn-start.ts',
    values: [0],
    pattern: /hp > 0|hp <= 0|length === 0|length !== 0|missing <= 0|let i = 0|D6_FACES\[0\]|iceCounter: 0|let dealt = 0|take >= 0/,
    justification: 'Структурные нули turn-start (story-003/011, RULES §3.1/§3.8/§5/Q12): граница жизни hp≤0, проверки пустого стола/очереди, недостающие слоты, счётчики обхода, индекс домена граней, накопитель dealt, сброс счётчика Ледяного, страж «живой записи Кофе не найдено» (findIndex → -1); не порог knight_trigger',
  },
  {
    file: 'src/engine/src/turn/turn-start.ts',
    values: [1],
    pattern: /start \+ 1|take \+ 1/,
    justification: 'Структурные единицы advanceTurn (story-003/011, §3.7 шаг 7/§3.8): сдвиг курсора инициативы (следующий индекс после активного) и указателя очереди Кофе (хвост после потреблённой записи); не base_lock_limit',
  },
  // ─── Шкалы прокачки §7 (combo-upgrades-001, ADR-0008) ───
  // Таблица множителей и предельный уровень адресуются реестром
  // (tables.upgrade_multipliers / upgrades); в модуле остаются только structural
  // ноль (граница домена уровней) и единица шага повышения.
  {
    file: 'src/engine/src/upgrades/scales.ts',
    values: [0],
    pattern: /BASE_LEVEL = 0/,
    justification: 'combo-upgrades-001: структурный нуль — нижняя граница домена уровней шкалы §7 (0 = отсутствие прокачки, TR-combo-005) и базовый индекс производной шкалы реестра; не игровое значение таблиц (ADR-0008)',
  },
  {
    file: 'src/engine/src/upgrades/scales.ts',
    values: [1],
    pattern: /level \+ 1/,
    justification: 'combo-upgrades-001: единица шага повышения — applyUpgrade поднимает шкалу ровно на один уровень §7 (0→1→…→предел из tables.upgrade_multipliers); не base_lock_limit и не множитель таблицы (ADR-0008)',
  },
  {
    file: 'src/engine/src/run/generate-enemy.ts',
    values: [0],
    pattern: /pool\.length === 0/,
    justification: 'run-floors-enemies-001 (ADR-0009 §2): структурная проверка пустого пула перед nextInt (guard непустого пула); 0 — длина массива реестра, не порог knight_trigger (ADR-0008)',
  },
  {
    file: 'src/engine/src/dice/types.ts',
    values: [0],
    pattern: /hp <= 0|position < 0|\? iceRolls : 0/,
    justification: 'custom-dice-001: структурные нули dice/types — граница жизни hp≤0 (Q12/§5, не порог knight_trigger), нижняя граница индекса слота руки, счётчик не-Ледяного «0/не значим» (§12); величина ice_rolls передаётся от вызывающего значением реестра, литералом не хардкодится (ADR-0008)',
  },
];

/**
 * Маскирует не-код символы исходника (комментарии, содержимое строк,
 * regex-литералы, статические части шаблонных строк). Разделители строк и
 * `${`/`}` интерполяций остаются кодом; код внутри интерполяций сканируется.
 * Возвращает маску той же длины, что и исходник (1 = код).
 *
 * Лексер переиспользован из engine-isolation-scanner.ts (story-001) без
 * изменений — единая конвенция сканирования репозитория.
 */
function maskNonCode(src: string): Uint8Array {
  const n = src.length;
  const mask = new Uint8Array(n).fill(1);
  let i = 0;
  /** Последний значимый токен — для различения regex-литерала и деления. */
  let prev = '';

  const idChar = /[A-Za-z0-9_$]/;
  // Позиции, в которых '/' начинает regex-литерал, а не оператор деления.
  const regexAfterKeyword: Record<string, true> = {
    return: true, typeof: true, instanceof: true, in: true, of: true,
    new: true, delete: true, void: true, throw: true, case: true, do: true,
    else: true, yield: true, await: true, if: true, while: true, for: true,
    switch: true, catch: true,
  };
  const regexAfterPunct: Record<string, true> = {
    '(': true, ',': true, '=': true, ':': true, '[': true, '!': true,
    '&': true, '|': true, '?': true, '{': true, '}': true, ';': true,
    '=>': true, '~': true, '^': true, '%': true, '*': true, '+': true,
    '-': true, '<': true, '>': true,
  };

  /** Сканирует шаблонную строку от открывающей ` (интерполяции — рекурсивно). */
  function scanTemplate(): void {
    mask[i] = 1;
    i += 1;
    while (i < n) {
      if (src[i] === '\\') {
        mask[i] = 0;
        if (i + 1 < n) mask[i + 1] = 0;
        i += 2;
        continue;
      }
      if (src[i] === '`') {
        mask[i] = 1;
        i += 1;
        return;
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        mask[i] = 1;
        mask[i + 1] = 1;
        i += 2;
        scanCode(true);
        continue;
      }
      mask[i] = 0;
      i += 1;
    }
  }

  /**
   * Сканирует код до конца файла или до закрывающей `}` интерполяции
   * (`inInterpolation`), учитывая вложенность фигурных скобок.
   */
  function scanCode(inInterpolation: boolean): void {
    let braces = 0;
    while (i < n) {
      const c = src[i];
      const c2 = i + 1 < n ? src[i + 1] : '';
      if (c === '/' && c2 === '/') {
        while (i < n && src[i] !== '\n') {
          mask[i] = 0;
          i += 1;
        }
        continue;
      }
      if (c === '/' && c2 === '*') {
        mask[i] = 0;
        mask[i + 1] = 0;
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
          mask[i] = 0;
          i += 1;
        }
        if (i < n) {
          mask[i] = 0;
          mask[i + 1] = 0;
          i += 2;
        }
        continue;
      }
      if (c === '"' || c === "'") {
        mask[i] = 1;
        i += 1;
        while (i < n && src[i] !== c) {
          if (src[i] === '\\') {
            mask[i] = 0;
            i += 1;
            if (i < n) mask[i] = 0;
          } else {
            mask[i] = 0;
          }
          i += 1;
        }
        if (i < n) {
          mask[i] = 1;
          i += 1;
        }
        prev = 'string';
        continue;
      }
      if (c === '`') {
        scanTemplate();
        prev = 'string';
        continue;
      }
      if (c === '/' && (prev === '' || regexAfterKeyword[prev] === true || regexAfterPunct[prev] === true)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') {
            j += 2;
            continue;
          }
          if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          else if (src[j] === '/' && !inClass) {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          for (let k = i; k <= j; k += 1) mask[k] = 0;
          j += 1;
          while (j < n && /[a-z]/i.test(src[j])) {
            mask[j] = 0;
            j += 1;
          }
          i = j;
          prev = 'regex';
          continue;
        }
        // Не regex-литерал — обычный оператор деления.
      }
      if (idChar.test(c)) {
        let j = i;
        while (j < n && idChar.test(src[j])) j += 1;
        prev = src.slice(i, j);
        i = j;
        continue;
      }
      mask[i] = 1;
      if (c === '{') {
        braces += 1;
        prev = c;
        i += 1;
        continue;
      }
      if (c === '}') {
        if (inInterpolation && braces === 0) {
          i += 1;
          return;
        }
        braces -= 1;
        prev = c;
        i += 1;
        continue;
      }
      if (c === '=' && c2 === '>') {
        mask[i + 1] = 1;
        prev = '=>';
        i += 2;
        continue;
      }
      if ((c === '+' && c2 === '+') || (c === '-' && c2 === '-')) {
        mask[i + 1] = 1;
        prev = c + c2;
        i += 2;
        continue;
      }
      if (!/\s/.test(c)) prev = c;
      i += 1;
    }
  }

  scanCode(false);
  return mask;
}

/** Текст, где не-код символы заменены пробелами (переносы строк сохранены). */
function maskedText(src: string, mask: Uint8Array): string {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    out += mask[i] === 1 ? src[i] : src[i] === '\n' ? '\n' : ' ';
  }
  return out;
}

/** Числовой ключ объекта yaml (`1`, `5`, …) — грань/уровень/этаж таблицы. */
const NUMERIC_KEY = /^(0|[1-9][0-9]*)$/;

/**
 * Собирает множество игровых числовых значений из entities.yaml (AC-1):
 * constants.value (active) + все числовые значения tables.values (active)
 * рекурсивно, включая числовые ключи объектов (грани/уровни/этажи) и вложенные
 * hp/dice/очки/множители. Deprecated-записи не добавляют значений; числа из
 * notes/строк не извлекаются. Формулы (output_range/expression) — метаданные,
 * в множество не входят (единственный владелец арифметики — канон).
 *
 * Возвращает Map значение → пути-источники в yaml (для сообщения нарушения).
 * Отсутствующий yaml/секции/некорректные значения — loud-ошибка (fail-closed).
 */
export function collectGameValues(yamlPath: string): Map<number, string[]> {
  if (!existsSync(yamlPath)) {
    throw new Error(`registry-hardcode-guard: entities.yaml не найден: ${yamlPath}`);
  }
  const doc = parse(readFileSync(yamlPath, 'utf8')) as {
    constants?: unknown;
    tables?: unknown;
  };
  if (!Array.isArray(doc.constants) || doc.constants.length === 0) {
    throw new Error('registry-hardcode-guard: секция constants отсутствует или пуста в entities.yaml');
  }
  if (!Array.isArray(doc.tables) || doc.tables.length === 0) {
    throw new Error('registry-hardcode-guard: секция tables отсутствует или пуста в entities.yaml');
  }

  const out = new Map<number, string[]>();
  const add = (value: number, source: string): void => {
    const list = out.get(value);
    if (list === undefined) out.set(value, [source]);
    else if (!list.includes(source)) list.push(source);
  };

  /** Рекурсивный обход values таблицы: числа, числовые ключи, вложенность. */
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        throw new Error(`registry-hardcode-guard: неконечное число в ${path}`);
      }
      add(node, path);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (NUMERIC_KEY.test(key)) add(Number(key), `${path}.${key}`);
        walk(value, `${path}.${key}`);
      }
    }
    // Строки/boolean/null — не числовые игровые значения (notes и пр.).
  };

  for (const entry of doc.constants as Array<{ name?: unknown; status?: unknown; value?: unknown }>) {
    if (entry.status !== 'active' && entry.status !== 'deprecated') {
      throw new Error(`registry-hardcode-guard: constants.${String(entry.name)}: неизвестный status '${String(entry.status)}'`);
    }
    if (entry.status === 'deprecated') continue;
    if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
      throw new Error(`registry-hardcode-guard: constants.${String(entry.name)}: value должен быть конечным числом`);
    }
    add(entry.value, `constants.${String(entry.name)}`);
  }

  for (const entry of doc.tables as Array<{ name?: unknown; status?: unknown; values?: unknown }>) {
    if (entry.status !== 'active' && entry.status !== 'deprecated') {
      throw new Error(`registry-hardcode-guard: tables.${String(entry.name)}: неизвестный status '${String(entry.status)}'`);
    }
    if (entry.status === 'deprecated') continue;
    if (entry.values === null || typeof entry.values !== 'object' || Array.isArray(entry.values)) {
      throw new Error(`registry-hardcode-guard: tables.${String(entry.name)}: values должен быть объектом`);
    }
    walk(entry.values, `tables.${String(entry.name)}`);
  }

  return out;
}

/**
 * Числовые литералы кода: hex/binary/octal, десятичные (включая `5.`, `.5`,
 * экспоненту) с разделителями `_`. BigInt (`5n`) отсекается guard'ом следующего
 * символа (engine — JSON-числа, ADR-0002).
 */
const NUMERIC_LITERAL =
  /(?:0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9][0-9_]*)?)/g;

/** Символы идентификатора — литерал не может быть частью имени/BigInt. */
const ID_CHAR = /[A-Za-z0-9_$]/;

/** Освобождён ли литерал явной записью allowlist (файл + значение + паттерн строки). */
function isAllowlisted(
  file: string,
  value: number,
  lineCode: string,
  allowlist: readonly AllowlistEntry[],
): boolean {
  for (const entry of allowlist) {
    if (entry.file !== file || !entry.values.includes(value)) continue;
    if (entry.pattern === null || entry.pattern.test(lineCode)) return true;
  }
  return false;
}

/**
 * Сканирует один продуктовый исходник на игровые числовые литералы вне
 * Registry (ADR-0008). Упоминания в комментариях/строках/regex-литералах не
 * считаются; числовое равенство учитывает формы записи (`5`/`5.0`/`0x5`/`5e0`).
 * `file` — путь для сопоставления с allowlist и отчёта. Нестираемый синтаксис
 * и отсутствие stripTypeScriptTypes — fail-closed нарушение.
 */
export function scanSource(
  source: string,
  file: string,
  gameValues: ReadonlyMap<number, readonly string[]>,
  allowlist: readonly AllowlistEntry[] = HARDCODE_ALLOWLIST,
): HardcodeViolation[] {
  if (typeof stripTypes !== 'function') {
    return [{
      file,
      line: 1,
      column: 1,
      literal: '',
      value: null,
      kind: 'unsupported-syntax',
      message: 'node:module.stripTypeScriptTypes недоступен (требуется Node ≥22.13); скан хардкода невозможен',
    }];
  }
  let js: string;
  try {
    // .tsx: stripTypeScriptTypes не понимает JSX (падает как на нестираемом
    // синтаксисе) — файл предварительно транслируется esbuild (jsx automatic,
    // dev-only инфраструктура, та же трансляция, что в vite-сборке app).
    // Номера строк после трансляции смещаются; allowlist-паттерны для .tsx
    // сопоставляются с текстом строк транслированного кода.
    js = /\.tsx$/.test(file) ? transformSync(source, { loader: 'tsx', jsx: 'automatic', format: 'esm' }).code : stripTypes(source, { mode: 'strip' });
  } catch (error) {
    return [{
      file,
      line: 1,
      column: 1,
      literal: '',
      value: null,
      kind: 'unsupported-syntax',
      message: `Не удалось стереть типы (нестираемый синтаксис): ${String(error)}; скан хардкода fail-closed`,
    }];
  }

  const code = maskedText(js, maskNonCode(js));
  const lines = code.split('\n');
  const lineStarts: number[] = [0];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === '\n') lineStarts.push(i + 1);
  }

  const violations: HardcodeViolation[] = [];
  let lineIdx = 0;
  NUMERIC_LITERAL.lastIndex = 0;
  for (let m = NUMERIC_LITERAL.exec(code); m !== null; m = NUMERIC_LITERAL.exec(code)) {
    const start = m.index;
    const raw = m[0];
    const end = start + raw.length;
    // Литерал не должен быть частью идентификатора (`a5`, `x_1`) или BigInt (`5n`).
    if (start > 0 && ID_CHAR.test(code[start - 1])) continue;
    if (end < code.length && ID_CHAR.test(code[end])) continue;
    const value = Number(raw.replace(/_/g, ''));
    if (!Number.isFinite(value) || !gameValues.has(value)) continue;

    while (lineIdx + 1 < lineStarts.length && lineStarts[lineIdx + 1] <= start) lineIdx += 1;
    const line = lineIdx + 1;
    const column = start - lineStarts[lineIdx] + 1;
    if (isAllowlisted(file, value, lines[lineIdx], allowlist)) continue;

    const sources = gameValues.get(value) ?? [];
    const shown = sources.slice(0, 3).join(', ');
    const more = sources.length > 3 ? `, … (+${sources.length - 3})` : '';
    violations.push({
      file,
      line,
      column,
      literal: raw,
      value,
      kind: 'hardcoded-game-value',
      message: `Хардкод игрового значения ${value} (литерал ${raw}) вне Registry (ADR-0008); источник: ${shown}${more} — брать из Registry (design/registry/entities.yaml)`,
    });
  }
  return violations;
}

/**
 * Продуктовые файлы каталога: `.ts`/`.tsx` без `*.test.*`/`*.spec.*` и
 * тестовых фикстур (`__tests__`/`__fixtures__`), рекурсивно; node_modules/dist
 * пропускаются. Конвенция репозитория — tests/README.md (colocated-тесты).
 */
function collectProductFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist'
          || entry.name === '__tests__' || entry.name === '__fixtures__') continue;
        walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Сканирует продуктовые исходники каталога как engine/app-продукт (тесты и
 * фикстуры исключаются конвенцией). Позиции нарушений — относительно `dir`.
 * Используется мутационной проверкой чувствительности на временных фикстурах.
 */
export function scanDirectory(
  dir: string,
  gameValues: ReadonlyMap<number, readonly string[]>,
  allowlist: readonly AllowlistEntry[] = HARDCODE_ALLOWLIST,
): HardcodeViolation[] {
  return collectProductFiles(dir).flatMap((file) =>
    scanSource(readFileSync(file, 'utf8'), relative(dir, file), gameValues, allowlist),
  );
}

/**
 * Полная статическая проверка запрета хардкода от корня репозитория (AC-1/2):
 * множество игровых значений из design/registry/entities.yaml + продуктовые
 * исходники src/engine/src (кроме сгенерированного data/registry.ts —
 * легитимного носителя значений) и src/app/src. Пустой массив = хардкода нет.
 */
export function scanProductSources(
  repoRoot: string,
  yamlPath: string = join(repoRoot, 'design', 'registry', 'entities.yaml'),
): HardcodeViolation[] {
  const gameValues = collectGameValues(yamlPath);
  const violations: HardcodeViolation[] = [];
  const roots = [
    join(repoRoot, 'src', 'engine', 'src'),
    join(repoRoot, 'src', 'app', 'src'),
  ];
  for (const root of roots) {
    const prefix = relative(repoRoot, root);
    for (const file of collectProductFiles(root)) {
      const rel = relative(root, file);
      // Сгенерированный Registry — единственный легитимный носитель игровых
      // чисел (ADR-0008); из скана исключается.
      if (rel === join('data', 'registry.ts')) continue;
      const reportPath = join(prefix, rel).split('\\').join('/');
      violations.push(...scanSource(readFileSync(file, 'utf8'), reportPath, gameValues));
    }
  }
  return violations;
}
