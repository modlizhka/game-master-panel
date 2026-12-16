import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { isUndeadMonster } from '../../../src/engine/src/damage/compute-damage';
import type { LocationId, MonsterId } from '../../../src/engine/src/core/state';
import { registry as artifact } from '../../../src/engine/src/data/registry';

// CI-тест сверки tables реестра с каноном (решение автора A, ADR-0008).
// tables — производные копии; канон design/RULES.md — владелец истины.
// Правка канона без синхронизации tables валит этот тест (цель — падать loudly).

const root = resolve(__dirname, '../../..');
const canon = readFileSync(resolve(root, 'design/RULES.md'), 'utf8');
const registry = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
const tables: Record<string, { values: unknown; derived_from: string }> = Object.fromEntries(
  (registry.tables as Array<{ name: string; values: unknown; derived_from: string }>).map((t) => [t.name, t]),
);

/** Извлекает markdown-таблицу, следующую за маркером (заголовок/жирный текст). */
function tableAfter(marker: string, canonText: string = canon): string[][] {
  const idx = canonText.indexOf(marker);
  if (idx === -1) throw new Error(`Канон: маркер не найден: ${marker}`);
  const lines = canonText.slice(idx).split('\n');
  const rows: string[][] = [];
  let started = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('|')) {
      started = true;
      const cells = trimmed.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.every((c) => /^[-: ]+$/.test(c))) continue; // разделитель
      rows.push(cells);
    } else if (started && trimmed !== '') {
      break;
    }
  }
  if (rows.length < 2) throw new Error(`Канон: таблица пуста после маркера: ${marker}`);
  return rows.slice(1); // без шапки
}

/**
 * Разбор строк таблицы §6.1 «Уровень | Условие» в производную копию
 * knight_trigger: 0 — «только первый бросок в бою» (сентинел 'first'),
 * 1 — «бросает все 5 костей» (ровно dice_count), 2–4 — «бросает хотя бы N
 * костей», 5 — «всегда» (порог 0: любое число костей). Нераспознанное
 * условие — loud-ошибка, значение не выдумывается.
 */
function knightScaleFromRows(rows: string[][]): Record<number, number | string> {
  const fromCanon: Record<number, number | string> = {};
  for (const [level, condition] of rows) {
    const lvl = Number(level);
    if (condition.includes('первый бросок')) {
      fromCanon[lvl] = 'first';
    } else if (condition.includes('всегда')) {
      fromCanon[lvl] = 0;
    } else {
      const m = condition.match(/(\d+)\s+кост/);
      if (!m) throw new Error(`Канон §6.1: не распознано условие: ${condition}`);
      fromCanon[lvl] = Number(m[1]);
    }
  }
  return fromCanon;
}

/**
 * Числовые слова канона (§10/§11/§12 пишут множитель словом: «двойной урон», «вдвое»,
 * «удвоен») → число. Нераспознанное слово — loud-ошибка, значение не выдумывается.
 */
const WORD_MULTIPLIER: Readonly<Record<string, number>> = {
  двойной: 2,
  тройной: 3,
  удвоен: 2,
  утроен: 3,
  вдвое: 2,
  втрое: 3,
};

/** Число из первой строки канона, подходящей под паттерн (группа 1); нет строки — ошибка. */
function canonNumber(pattern: RegExp, what: string, canonText: string = canon): number {
  const m = pattern.exec(canonText);
  if (!m) throw new Error(`Канон: не найдено числовое основание «${what}»`);
  return Number(m[1]);
}

/** Множитель, записанный словом (WORD_MULTIPLIER); нераспознанное слово — ошибка. */
function canonWord(pattern: RegExp, what: string, canonText: string = canon): number {
  const m = pattern.exec(canonText);
  if (!m) throw new Error(`Канон: не найдено словесное основание «${what}»`);
  const value = WORD_MULTIPLIER[m[1]];
  if (value === undefined) throw new Error(`Канон: «${what}»: нераспознанное слово-множитель '${m[1]}'`);
  return value;
}

/**
 * Нумерованный список канона после маркера (строки `1. Гомункул (нежить)`):
 * порядок = номера строк канона, `note` — текст в скобках (признак нежити).
 * Нарушение нумерации/пустой список — loud-ошибка (значение не выдумывается).
 */
function numberedListAfter(marker: string, canonText: string = canon): Array<{ name: string; note: string }> {
  const idx = canonText.indexOf(marker);
  if (idx === -1) throw new Error(`Канон: маркер не найден: ${marker}`);
  const rows: Array<{ name: string; note: string }> = [];
  for (const line of canonText.slice(idx + marker.length).split('\n')) {
    const m = /^(\d+)\.\s+(.+?)\s*$/.exec(line.trim());
    if (!m) {
      if (rows.length > 0 && line.trim() !== '') break;
      continue;
    }
    if (Number(m[1]) !== rows.length + 1) throw new Error(`Канон: сбой нумерации списка: ${line}`);
    const text = m[2];
    const par = /\(([^)]*)\)/.exec(text);
    rows.push({ name: par ? text.slice(0, par.index).trim() : text, note: par ? par[1].trim() : '' });
  }
  if (rows.length === 0) throw new Error(`Канон: пустой список после маркера: ${marker}`);
  return rows;
}

/** Форма секции generation в yaml (для тестовых мутаций — writable). */
interface GenerationShape {
  pools: Record<string, GenerationRecord & { [key: string]: unknown }>;
  tables: Record<string, GenerationRecord & { [key: string]: unknown }>;
}

/** Запись generation (pools|tables) из entities.yaml: metadata + values[]. */
interface GenerationRecord {
  derived_from: string;
  referenced_by?: string[];
  notes?: string;
  values: Array<Record<string, unknown>>;
}

/** Одна секция generation по имени (loud-ошибка при отсутствии). */
function generationRecord(group: 'pools' | 'tables', name: string): GenerationRecord {
  const gen = registry.generation as Record<'pools' | 'tables', Record<string, GenerationRecord>>;
  const record = gen?.[group]?.[name];
  if (!record) throw new Error(`entities.yaml: generation.${group}.${name} отсутствует`);
  return record;
}

/** Идентификатор по каноническому имени; неизвестное имя — loud-ошибка. */
function idFor(map: Readonly<Record<string, string>>, name: string, what: string): string {
  const id = map[name];
  if (!id) throw new Error(`Канон ${what}: неизвестное имя '${name}'`);
  return id;
}

/**
 * Имена пулов: канон §8.2 (рус.) → id замкнутого union MonsterId. Значения
 * карты проверяются компилятором против core/state.ts: правка union без правки
 * пула (или наоборот) — ошибка typecheck этого теста, а не тихий дрейф.
 */
const MONSTER_ID_BY_CANON: Readonly<Record<string, MonsterId>> = {
  Гомункул: 'homunculus',
  Драугр: 'draugr',
  'Гиганская крыса': 'giant_rat',
  Кобра: 'cobra',
  Амбал: 'brute',
  Гоблин: 'goblin',
};

/** Канон §8.4 (рус.) → id замкнутого union LocationId (core/state.ts). */
const LOCATION_ID_BY_CANON: Readonly<Record<string, LocationId>> = {
  Вулкан: 'volcano',
  Айсберг: 'iceberg',
  Болото: 'swamp',
  'Проклятый старый дом': 'cursed_house',
  Полянка: 'glade',
  Пустыня: 'desert',
};

/**
 * Канон §8.3 (рус.) → id разновидности. Суффикс `_variant` — существующий
 * канал реестра: защитные разновидности СОВПАДАЮТ с именами entities
 * (EntityName burning_variant/frozen_variant/ghost_variant), которые читает
 * damage/damage-context.ts; spiky/armored/bruised записей entities не имеют
 * (боевой защиты нет). Второй схемы имён не вводится.
 */
const VARIANT_ID_BY_CANON: Readonly<Record<string, string>> = {
  Пылающий: 'burning_variant',
  Замороженный: 'frozen_variant',
  Шипастый: 'spiky_variant',
  Бронированный: 'armored_variant',
  Призрачный: 'ghost_variant',
  Избитый: 'bruised_variant',
};

/**
 * Фаза применения эффекта разновидности (§8.3) из текста канона:
 * hp (модификатор maxHp при генерации) → retaliation (ответный урон) →
 * damage_filter (порог Призрачного) → elemental_bonus (доп. урон стихией).
 * Нераспознанный эффект — loud-ошибка: фаза не выдумывается.
 */
function phaseFromCanonEffect(effect: string): string {
  if (/здоровье/.test(effect)) return 'hp';
  if (/в ответ/.test(effect)) return 'retaliation';
  if (/меньше\s*\d+/.test(effect)) return 'damage_filter';
  if (/имунитет|иммунитет/.test(effect) && /урона?\s+(огнём|холодом)/.test(effect)) return 'elemental_bonus';
  throw new Error(`Канон §8.3: не распознана фаза эффекта: ${effect}`);
}

/**
 * Количественные наречия канона §12 («трижды») → число. Нераспознанное слово —
 * loud-ошибка: значение не выдумывается (прецедент WORD_MULTIPLIER).
 */
const WORD_COUNT: Readonly<Record<string, number>> = {
  дважды: 2,
  трижды: 3,
  четырежды: 4,
  пятьжды: 5,
};

/** Число из словесного количества §12 (группа 1 — наречие). */
function canonCountWord(pattern: RegExp, what: string, canonText: string = canon): number {
  const m = pattern.exec(canonText);
  if (!m) throw new Error(`Канон: не найдено основание «${what}»`);
  const value = WORD_COUNT[m[1]];
  if (value === undefined) throw new Error(`Канон: «${what}»: нераспознанное слово-количество '${m[1]}'`);
  return value;
}

/**
 * Числа нестандартных кубиков из канона §12: счётчик бросков Ледяного («можно
 * бросить лишь трижды») и знаменатель шанса раскола Обсидианового («шанс
 * расколоться 1/6»). Урон раскола («выпавшая грань × 6») — ДРУГОЙ адрес
 * (constants.obsidian_split_multiplier), здесь не извлекается.
 */
function diceTypesFromCanon(canonText: string = canon): Record<string, number> {
  return {
    ice_rolls: canonCountWord(/Ледяной\s*\|[^|\n]*можно бросить лишь ([а-яёА-ЯЁ]+)/, '§12 Ледяной', canonText),
    obsidian_split_chance_denominator: canonNumber(/Обсидиановый\s*\|[^|\n]*шанс расколоться 1\/(\d+)/, '§12 Обсидиановый', canonText),
  };
}


/** Верхняя граница этажей из производной копии §8.2 (для сверки диапазона формулы порога). */
function floorsFromEnemySlots(): number {
  const slots = (tables.enemy_slots.values as Record<string, unknown>);
  return Math.max(...Object.keys(slots).map(Number));
}

/**
 * Извлечение множителей конвейера урона из канона (парсинг канона разрешён ТОЛЬКО
 * в этом тесте, ADR-0008 вариант A). Каждое поле обязано иметь СВОЁ основание:
 * cross/vulnerability/holy/situational/ghost — строки fenced-блока §4, beer/ketamine —
 * строки таблицы §11 (канон пишет их словом). Пропущенное основание — loud-ошибка.
 */
function damageMultipliersFromCanon(canonText: string = canon): Record<string, number> {
  return {
    cross_multiplier: canonNumber(/→ Крестик: ×(\d+) по нежити/, '§4 Крестик', canonText),
    vulnerability_multiplier: canonNumber(/итог экземпляра ×(\d+) \(×\d+ для святого\)/, '§4 уязвимость', canonText),
    holy_multiplier: canonNumber(/итог экземпляра ×\d+ \(×(\d+) для святого\)/, '§4 святой', canonText),
    situational_die_multiplier: canonNumber(/Ситуативный множитель ×(\d+) применяется/, '§4 E4 кубики', canonText),
    beer_multiplier: canonWord(/Пиво\s*\|[^|\n]*наносит (\S+) урон/, '§11 Пиво', canonText),
    ketamine_divisor: canonWord(/Кетамин\s*\|[^|\n]*урон (\S+) на/, '§11 Кетамин', canonText),
    ghost_threshold_per_floor: canonNumber(/фильтр Призрачного врага: если итог < (\d+) × этаж/, '§4 фильтр', canonText),
  };
}

/**
 * Мутации строк канона по одному полю damage_multipliers: проверка, что сверка
 * чувствительна к правке каждого канонического основания, а не только таблицы целиком.
 */
const DAMAGE_MULTIPLIER_MUTATIONS: ReadonlyArray<{ field: string; from: string; to: string; expected: number }> = [
  { field: 'cross_multiplier', from: '→ Крестик: ×2 по нежити', to: '→ Крестик: ×3 по нежити', expected: 3 },
  { field: 'vulnerability_multiplier', from: 'итог экземпляра ×2 (×5 для святого)', to: 'итог экземпляра ×3 (×5 для святого)', expected: 3 },
  { field: 'holy_multiplier', from: '(×5 для святого)', to: '(×6 для святого)', expected: 6 },
  { field: 'situational_die_multiplier', from: 'Ситуативный множитель ×2 применяется', to: 'Ситуативный множитель ×3 применяется', expected: 3 },
  { field: 'beer_multiplier', from: 'комбинация наносит двойной урон', to: 'комбинация наносит тройной урон', expected: 3 },
  { field: 'ketamine_divisor', from: 'получаемый урон вдвое', to: 'получаемый урон втрое', expected: 3 },
  { field: 'ghost_threshold_per_floor', from: 'если итог < 50 × этаж', to: 'если итог < 60 × этаж', expected: 60 },
];

describe('registry tables sync with canon (ADR-0008, вариант A)', () => {
  test('single_face_scores = канон §1 (зачётные одиночные грани)', () => {
    const rows = tableAfter('**Зачётные одиночные грани:**');
    const fromCanon: Record<number, number> = {};
    for (const [face, score] of rows) fromCanon[Number(face)] = Number(score);
    expect(tables.single_face_scores.values).toEqual(fromCanon);
  });

  test('combo_scores = канон §1 (комбинации за один бросок)', () => {
    const rows = tableAfter('**Комбинации за один бросок:**');
    const nameMap: Record<string, string> = {
      'Сет': 'set', 'Каре': 'quad', 'Роял': 'royal',
      'Малый стрит': 'small_straight', 'Большой стрит': 'big_straight',
    };
    const fromCanon: Record<string, unknown> = {};
    for (const [name, , scores] of rows) {
      const key = nameMap[name];
      if (!key) throw new Error(`Канон: неизвестная комбинация: ${name}`);
      if (scores.includes('→')) {
        const perFace: Record<number, number> = {};
        for (const pair of scores.split(',')) {
          const [face, value] = pair.split('→').map((s) => Number(s.trim()));
          perFace[face] = value;
        }
        fromCanon[key] = perFace;
      } else {
        fromCanon[key] = Number(scores);
      }
    }
    expect(tables.combo_scores.values).toEqual(fromCanon);
  });

  test('upgrade_multipliers = канон §7 (прокачка комбинаций)', () => {
    const rows = tableAfter('## 7. Прокачка комбинаций');
    const fromCanon: Record<number, number> = {};
    for (const [level, mult] of rows) fromCanon[Number(level)] = Number(mult.replace('×', ''));
    expect(tables.upgrade_multipliers.values).toEqual(fromCanon);
  });

  test('enemy_slots = канон §8.2 (параметры врагов по этажам)', () => {
    const rows = tableAfter('### 8.2 Параметры врагов по этажам');
    const fromCanon: Record<number, unknown> = {};
    const parseSlot = (cell: string) => {
      const m = cell.match(/^(\d+) HP, (\d+)д6$/);
      if (!m) throw new Error(`Канон §8.2: не распознан слот: ${cell}`);
      return { hp: Number(m[1]), dice: Number(m[2]) };
    };
    for (const [floor, f1, f2, boss] of rows) {
      fromCanon[Number(floor)] = {
        fight1: parseSlot(f1), fight2: parseSlot(f2), boss: parseSlot(boss),
      };
    }
    expect(tables.enemy_slots.values).toEqual(fromCanon);
  });

  test('knight_trigger = канон §6.1 (шкала условия Рыцаря)', () => {
    const fromCanon = knightScaleFromRows(tableAfter('### 6.1 Рыцарь'));
    expect(tables.knight_trigger.values).toEqual(fromCanon);
    // Уровень 1 «все 5» = dice_count реестра (data-driven, не литерал).
    const diceCount = (registry.constants as Array<{ name: string; value: number }>)
      .find((c) => c.name === 'dice_count')!.value;
    expect(fromCanon[1]).toBe(diceCount);
    // Производная копия ссылается именно на §6.1 (вариант A).
    expect(tables.knight_trigger.derived_from).toMatch(/^design\/RULES\.md §6\.1/);
  });

  test('mage_multiplier = канон §6.2 (шкала множителя Мага)', () => {
    const rows = tableAfter('### 6.2 Маг');
    const fromCanon: Record<number, number> = {};
    for (const [level, mult] of rows) fromCanon[Number(level)] = Number(mult.replace('×', ''));
    // Дробный ×1.5 хранится как есть (без округления); уровни 1–5 из канона.
    expect(tables.mage_multiplier.values).toEqual(fromCanon);
    expect(fromCanon[1]).toBe(1.5);
    // Производная копия ссылается именно на §6.2 (вариант A).
    expect(tables.mage_multiplier.derived_from).toMatch(/^design\/RULES\.md §6\.2/);
  });

  test('мутация канона §6.1 без синхронизации knight_trigger → сверка падает; откат чист', () => {
    // QA classes-001 AC-4: правка канона без синхронизации tables валит CI-сверку.
    // Мутации — во временных копиях (os.tmpdir) с полным откатом (rmSync);
    // реальные канон/реестр не изменяются.
    const dir = mkdtempSync(join(tmpdir(), 'gm-tables-sync-knight-'));
    try {
      const values = tables.knight_trigger.values as Record<number, number | string>;
      const baseline = knightScaleFromRows(tableAfter('### 6.1 Рыцарь'));
      expect(values).toEqual(baseline);

      // 1) Канон изменён (граница уровня 2: «хотя бы 4» → «хотя бы 5»), tables
      //    остались прежними → производная копия расходится с каноном.
      const from = '| 2       | бросает хотя бы 4 кости    |';
      const to = '| 2       | бросает хотя бы 5 кости    |';
      expect(canon.includes(from), 'строка канона §6.1 для мутации').toBe(true);
      const mutatedCanonPath = join(dir, 'RULES-mutated.md');
      writeFileSync(mutatedCanonPath, canon.replace(from, to), 'utf8');
      const mutatedCanon = readFileSync(mutatedCanonPath, 'utf8');
      const mutatedScale = knightScaleFromRows(tableAfter('### 6.1 Рыцарь', mutatedCanon));
      expect(mutatedScale).not.toEqual(values); // сверка обязана упасть
      expect(mutatedScale[2]).not.toBe(values[2]);

      // 2) Копия tables изменена без правки канона → то же расхождение.
      const mutatedYamlPath = join(dir, 'entities-mutated.yaml');
      const doc = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
      const entry = (doc.tables as Array<{ name: string; values: Record<number, unknown> }>)
        .find((t) => t.name === 'knight_trigger')!;
      entry.values[2] = (entry.values[2] as number) + 1;
      writeFileSync(mutatedYamlPath, JSON.stringify(doc), 'utf8');
      const mutatedTables = Object.fromEntries(
        (parse(readFileSync(mutatedYamlPath, 'utf8')).tables as Array<{ name: string; values: unknown }>)
          .map((t) => [t.name, t.values]),
      );
      expect(mutatedTables.knight_trigger).not.toEqual(baseline);

      // Откат: реальные канон/реестр не тронуты, сверка снова чиста.
      expect(knightScaleFromRows(tableAfter('### 6.1 Рыцарь'))).toEqual(values);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('мутация канона §6.2 без синхронизации mage_multiplier → сверка падает; откат чист', () => {
    // QA classes-003 AC-5: правка канона без синхронизации tables валит CI-сверку.
    // Мутации — во временных копиях (os.tmpdir) с полным откатом (rmSync);
    // реальные канон/реестр не изменяются.
    const mageScale = (text: string): Record<number, number> => {
      const out: Record<number, number> = {};
      for (const [level, mult] of tableAfter('### 6.2 Маг', text)) out[Number(level)] = Number(mult.replace('×', ''));
      return out;
    };
    const dir = mkdtempSync(join(tmpdir(), 'gm-tables-sync-mage-'));
    try {
      const values = tables.mage_multiplier.values as Record<number, number>;
      const baseline = mageScale(canon);
      expect(values).toEqual(baseline);

      // 1) Канон изменён (уровень 2: ×2 → ×3), tables остались прежними → расхождение.
      const from = '| 2       | ×2        |';
      const to = '| 2       | ×3        |';
      expect(canon.includes(from), 'строка канона §6.2 для мутации').toBe(true);
      const mutatedCanonPath = join(dir, 'RULES-mutated.md');
      writeFileSync(mutatedCanonPath, canon.replace(from, to), 'utf8');
      const mutatedCanon = readFileSync(mutatedCanonPath, 'utf8');
      const mutatedScale = mageScale(mutatedCanon);
      expect(mutatedScale).not.toEqual(values); // сверка обязана упасть
      expect(mutatedScale[2]).not.toBe(values[2]);

      // 2) Копия tables изменена без правки канона → то же расхождение.
      const mutatedYamlPath = join(dir, 'entities-mutated.yaml');
      const doc = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
      const entry = (doc.tables as Array<{ name: string; values: Record<number, unknown> }>)
        .find((t) => t.name === 'mage_multiplier')!;
      entry.values[2] = (entry.values[2] as number) + 1;
      writeFileSync(mutatedYamlPath, JSON.stringify(doc), 'utf8');
      const mutatedTables = Object.fromEntries(
        (parse(readFileSync(mutatedYamlPath, 'utf8')).tables as Array<{ name: string; values: unknown }>)
          .map((t) => [t.name, t.values]),
      );
      expect(mutatedTables.mage_multiplier).not.toEqual(baseline);

      // Откат: реальные канон/реестр не тронуты, сверка снова чиста.
      expect(mageScale(canon)).toEqual(values);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ─── damage_multipliers (rules-audit-core 2026-11-26, ВОПРОС 1, вариант A) ───

  test('damage_multipliers = канон §4/§11 (множители конвейера урона; не §7 и не §1)', () => {
    const fromCanon = damageMultipliersFromCanon();
    expect(tables.damage_multipliers.values).toEqual(fromCanon);
    // Производная копия ссылается на §4 — владелец порядка/множителей (вариант A).
    expect(tables.damage_multipliers.derived_from).toMatch(/^design\/RULES\.md §4/);
    // Артефакт Registry несёт те же значения (yaml → генератор → артефакт, без дрейфа).
    expect(artifact.tables.damage_multipliers).toEqual(fromCanon);
    // Формула порога (нынешний канал GHOST_BASE) обязана совпадать с явным коэффициентом:
    // миграция адресации formulas.ghost_threshold → damage_multipliers поведение не меняет.
    const ghost = registry.formulas
      .find((f: { name: string }) => f.name === 'ghost_threshold')!;
    expect(ghost.output_range[0]).toBe(fromCanon.ghost_threshold_per_floor);
    expect(ghost.output_range[1])
      .toBe(fromCanon.ghost_threshold_per_floor * floorsFromEnemySlots());
    const expressionCoefficient = /^(\d+)\s*\*\s*floor$/.exec(String(ghost.expression));
    if (!expressionCoefficient) throw new Error(`Реестр: ghost_threshold.expression не вида "N * floor"`);
    expect(Number(expressionCoefficient[1])).toBe(fromCanon.ghost_threshold_per_floor);
  });

  test('damage_multipliers сверяются с перекрёстными строками канона (§8.3/§10/§12)', () => {
    const values = tables.damage_multipliers.values as Record<string, number>;
    // §8.3 Пылающий/Замороженный: «множитель x2» — то же число, что §4 для уязвимости.
    expect(canonNumber(/Пылающий\s*\|[^|\n]*множитель x(\d+)/, '§8.3 Пылающий')).toBe(values.vulnerability_multiplier);
    expect(canonNumber(/Замороженный\s*\|[^|\n]*множитель x(\d+)/, '§8.3 Замороженный'))
      .toBe(values.vulnerability_multiplier);
    // §8.3 Призрачный: «меньше 50 × текущий этаж» и «множитель x5» — те же числа, что §4.
    expect(canonNumber(/Призрачный\s*\|[^|\n]*меньше (\d+) × текущий этаж/, '§8.3 Призрачный порог'))
      .toBe(values.ghost_threshold_per_floor);
    expect(canonNumber(/Призрачный\s*\|[^|\n]*множитель x(\d+)/, '§8.3 Призрачный множитель')).toBe(values.holy_multiplier);
    // §10 Крестик (словесная форма «удвоен») и §12 Стеклянный/Обсидиановый («двойной»,
    // «Множитель ×2 — к очкам своей комбинации») — то же число, что §4.
    expect(canonWord(/Крестик\s*\|[^|\n]*в свой ход (\S+)/, '§10 Крестик')).toBe(values.cross_multiplier);
    expect(canonWord(/Стеклянный\s*\|[^|\n]*наносит (\S+) урон/, '§12 Стеклянный'))
      .toBe(values.situational_die_multiplier);
    expect(canonNumber(/Множитель ×(\d+) — к очкам своей комбинации/, '§12 Обсидиановый'))
      .toBe(values.situational_die_multiplier);
  });

  test('damage_multipliers НЕ зависят от §7 и §1: совпадение значения — не канал связи', () => {
    const baseline = damageMultipliersFromCanon();
    // Правка шкалы прокачки §7 (уровень 1: ×2 → ×3) не трогает множители конвейера §4/§11,
    // хотя число 2 в них сейчас совпадает. Строки §7 для мутации уникальны.
    expect(canon.includes('| 1       | ×2              |'), 'строка канона §7 для мутации').toBe(true);
    expect(damageMultipliersFromCanon(canon.replace('| 1       | ×2              |', '| 1       | ×3              |')))
      .toEqual(baseline);
    // Правка размера руки §1 («В игре 5 шестигранных костей») не трогает святой ×5
    // (§4/§8.3), хотя 5 сейчас совпадает с dice_count.
    expect(canon.includes('В игре 5 шестигранных костей'), 'строка канона §1 для мутации').toBe(true);
    expect(damageMultipliersFromCanon(canon.replace('В игре 5 шестигранных костей', 'В игре 6 шестигранных костей')))
      .toEqual(baseline);
    // Обратная связка: правка §4 (×5 → ×6 для святого) меняет множитель, НЕ совпадая с §1.
    const mutatedHoly = damageMultipliersFromCanon(canon.replace('(×5 для святого)', '(×6 для святого)'));
    expect(mutatedHoly.holy_multiplier).toBe(6);
    expect(mutatedHoly.holy_multiplier).not.toBe(registry.constants.find((c: { name: string }) => c.name === 'dice_count').value);
  });

  test('мутация канона §4/§11 без синхронизации damage_multipliers → сверка падает; откат чист', () => {
    // QA rules-audit-core AC: правка канона без синхронизации tables валит CI-сверку.
    // Мутации — во временных копиях (os.tmpdir) с полным откатом (rmSync);
    // реальные канон/реестр не изменяются.
    const dir = mkdtempSync(join(tmpdir(), 'gm-tables-sync-damage-'));
    try {
      const values = tables.damage_multipliers.values as Record<string, number>;
      const baseline = damageMultipliersFromCanon();
      expect(values).toEqual(baseline);

      for (const { field, from, to, expected } of DAMAGE_MULTIPLIER_MUTATIONS) {
        // 1) Канон изменён, tables остались прежними → расхождение по этому полю.
        expect(canon.includes(from), `строка канона для мутации ${field}`).toBe(true);
        const mutatedCanonPath = join(dir, `RULES-${field}.md`);
        writeFileSync(mutatedCanonPath, canon.replace(from, to), 'utf8');
        const mutated = damageMultipliersFromCanon(readFileSync(mutatedCanonPath, 'utf8'));
        expect(mutated[field], `канон § после мутации ${field}`).toBe(expected);
        expect(mutated, `сверка damage_multipliers после мутации ${field}`).not.toEqual(values);
        expect(mutated[field]).not.toBe(values[field]);

        // 2) Копия tables изменена без правки канона → то же расхождение.
        const doc = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
        const docEntry = (doc.tables as Array<{ name: string; values: Record<string, number> }>)
          .find((t) => t.name === 'damage_multipliers')!;
        docEntry.values[field] = docEntry.values[field] + 1;
        const mutatedYamlPath = join(dir, `entities-${field}.yaml`);
        writeFileSync(mutatedYamlPath, stringify(doc), 'utf8');
        const mutatedDoc = parse(readFileSync(mutatedYamlPath, 'utf8'));
        const mutatedTableList = mutatedDoc.tables as Array<{ name: string; values: Record<string, number> }>;
        const mutatedValues = mutatedTableList.find((t) => t.name === 'damage_multipliers')!.values;
        expect(mutatedValues[field]).not.toBe(baseline[field]);
      }

      // Откат: реальные канон/реестр не тронуты, сверка снова чиста.
      expect(damageMultipliersFromCanon()).toEqual(values);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('закрытая схема damage_multipliers: генератор падает на лишнем/отсутствующем/нечисловом поле', () => {
    // Вариант A: имена полей — контракт продуктового кода (миграция адресации). Генератор
    // обязан отказать, а не эмитировать артефакт без поля (молча отсутствующее поле = баг).
    const dir = mkdtempSync(join(tmpdir(), 'gm-damage-multipliers-schema-'));
    try {
      const cases: ReadonlyArray<[string, (entry: { values: Record<string, unknown> }) => void, RegExp]> = [
        ['unknown-field', (entry) => { entry.values.sneaky_multiplier = 2; }, /неизвестное поле 'sneaky_multiplier'/],
        ['missing-field', (entry) => { delete entry.values.holy_multiplier; }, /damage_multipliers\.values\.holy_multiplier/],
        ['non-number', (entry) => { entry.values.beer_multiplier = 'два'; }, /damage_multipliers\.values\.beer_multiplier/],
      ];
      for (const [name, mutate, expectedError] of cases) {
        const doc = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
        const entry = (doc.tables as Array<{ name: string; values: Record<string, unknown> }>)
          .find((t) => t.name === 'damage_multipliers')!;
        mutate(entry);
        const yamlCopy = join(dir, `${name}.yaml`);
        writeFileSync(yamlCopy, stringify(doc), 'utf8');
        const run = spawnSync(
          process.execPath,
          [join(root, 'tools', 'gen-registry.mjs'), '--yaml', yamlCopy, '--out', join(dir, `${name}.ts`)],
          { cwd: root, encoding: 'utf8', timeout: 30_000 },
        );
        expect(run.status, `генератор на ${name}`).not.toBe(0);
        expect(run.stderr).toMatch(expectedError);
      }
      // Контроль положительный: не мутированный yaml генерируется и совпадает с артефактом.
      const ok = spawnSync(
        process.execPath,
        [join(root, 'tools', 'gen-registry.mjs'), '--out', join(dir, 'registry.ts')],
        { cwd: root, encoding: 'utf8', timeout: 30_000 },
      );
      expect(ok.status).toBe(0);
      expect(readFileSync(join(dir, 'registry.ts'), 'utf8')).toBe(
        readFileSync(resolve(root, 'src/engine/src/data/registry.ts'), 'utf8'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ─── dice_types (custom-dice-001 prerequisite, AC-5; вариант A) ───

  test('dice_types = канон §12 (счётчик Ледяного, знаменатель раскола)', () => {
    const fromCanon = diceTypesFromCanon();
    expect(tables.dice_types.values).toEqual(fromCanon);
    expect(artifact.tables.dice_types).toEqual(fromCanon);
    expect(tables.dice_types.derived_from).toMatch(/^design\/RULES\.md §12/);
    // Знаменатель — НЕ множитель урона раскола: разные адреса, совпадение случайно.
    const splitMultiplier = (registry.constants as Array<{ name: string; value: number }>)
      .find((c) => c.name === 'obsidian_split_multiplier')!.value;
    expect(fromCanon.obsidian_split_chance_denominator).toBe(splitMultiplier);
    expect(tables.dice_types.derived_from).not.toContain('выпавшая грань');
  });

  test('мутация канона §12 без синхронизации dice_types → сверка падает; откат чист', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-tables-sync-dice-'));
    try {
      const baseline = diceTypesFromCanon();
      expect(tables.dice_types.values).toEqual(baseline);
      const cases: ReadonlyArray<[string, string, string, number]> = [
        ['ice_rolls', 'можно бросить лишь трижды', 'можно бросить лишь дважды', 2],
        ['obsidian_split_chance_denominator', 'шанс расколоться 1/6', 'шанс расколоться 1/8', 8],
      ];
      for (const [field, from, to, expected] of cases) {
        expect(canon.includes(from), `строка канона для мутации ${field}`).toBe(true);
        const path = join(dir, `RULES-${field}.md`);
        writeFileSync(path, canon.replace(from, to), 'utf8');
        const mutated = diceTypesFromCanon(readFileSync(path, 'utf8'));
        expect(mutated[field], `канон после мутации ${field}`).toBe(expected);
        expect(mutated, `сверка dice_types после мутации ${field}`).not.toEqual(baseline);
      }
      // Обратная связка: правка множителя урона раскола (§12 «выпавшая грань × 6»)
      // НЕ меняет dice_types — канал другой (constants.obsidian_split_multiplier).
      expect(canon.includes('урон = выпавшая грань × 6'), 'строка канона урона раскола').toBe(true);
      expect(diceTypesFromCanon(canon.replace('урон = выпавшая грань × 6', 'урон = выпавшая грань × 7')))
        .toEqual(baseline);
      // Откат: реальный канон не тронут.
      expect(diceTypesFromCanon()).toEqual(baseline);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir), 'временный каталог мутаций удалён').toBe(false);
    }
  });

  test('все tables имеют derived_from на канон', () => {
    for (const t of registry.tables as Array<{ name: string; derived_from: string }>) {
      expect(t.derived_from, t.name).toMatch(/^design\/RULES\.md §/);
    }
  });

  // ─── generation.pools / generation.tables (ADR-0009 §7; run-floors-enemies-001) ───

  test('monsters = канон §8.2: порядок, имена, признак нежити (guard непустого пула)', () => {
    const rows = numberedListAfter('**Монстры:**');
    const pool = generationRecord('pools', 'monsters');
    expect(pool.derived_from).toMatch(/^design\/RULES\.md §8\.2/);
    expect(rows.length, 'канон §8.2 обязан давать непустой упорядоченный пул').toBeGreaterThan(0);
    // Порядок и имена — дословно нумерованный список §8.2.
    expect(pool.values.map((v) => v.canon_name), 'canon_name по порядку §8.2')
      .toEqual(rows.map((r) => r.name));
    expect(pool.values.map((v) => v.id), 'id по порядку §8.2')
      .toEqual(rows.map((r) => idFor(MONSTER_ID_BY_CANON, r.name, '§8.2')));
    // Нежить — скобочный маркер §8.2 («Гомункул (нежить)», «Драугр (нежить)»).
    expect(pool.values.map((v) => v.undead)).toEqual(rows.map((r) => r.note.includes('нежить')));
    // Перекрёстная строка §8.3 «Нежить — Гомункул и Драугр [ДОПУЩЕНИЕ]» — то же множество.
    const line = /Нежить — ([^\[]+)\[/.exec(canon);
    if (!line) throw new Error('Канон §8.3: строка «Нежить — …» не найдена');
    expect(pool.values.filter((v) => v.undead).map((v) => v.canon_name).sort())
      .toEqual(line[1].split(' и ').map((name) => name.trim()).sort());
    // Артефакт Registry = производная копия yaml (без дрейфа), id — замкнутый union.
    expect(artifact.generation.pools.monsters).toEqual(pool.values);
    const ids: readonly MonsterId[] = artifact.generation.pools.monsters.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('enemy_variants = канон §8.3: порядок, имена, фаза применения, канал entities', () => {
    const rows = tableAfter('### 8.3 Разновидности врагов');
    const pool = generationRecord('pools', 'enemy_variants');
    expect(pool.derived_from).toMatch(/^design\/RULES\.md §8\.3/);
    expect(pool.values.map((v) => v.canon_name)).toEqual(rows.map(([name]) => name));
    expect(pool.values.map((v) => v.id)).toEqual(rows.map(([name]) => idFor(VARIANT_ID_BY_CANON, name, '§8.3')));
    expect(pool.values.map((v) => v.phase), 'фаза применения §8.3')
      .toEqual(rows.map(([, effect]) => phaseFromCanonEffect(effect)));
    // Защитные разновидности адресуются записями entities (единственный канал
    // иммунитета/уязвимости/фильтра — damage/damage-context.ts); прочие — нет.
    for (const [name, effect] of rows) {
      const id = idFor(VARIANT_ID_BY_CANON, name, '§8.3');
            // Защита (§8.3: иммунитет/уязвимость/фильтр) адресуются записью entities.
      expect(id in artifact.entities, `entities-запись для '${name}'`)
        .toBe(/имунитет|иммунитет|уязвимость|меньше\s*\d+/.test(effect));
    }
    expect(Object.keys(artifact.entities).sort()).toEqual(
      artifact.generation.pools.enemy_variants.filter((v) => v.id in artifact.entities).map((v) => v.id).sort(),
    );
  });

  test('locations = канон §8.4: порядок и имена локаций стадии A', () => {
    const rows = tableAfter('### 8.4 Локации');
    const pool = generationRecord('pools', 'locations');
    expect(pool.derived_from).toMatch(/^design\/RULES\.md §8\.4/);
    expect(pool.values.map((v) => v.canon_name)).toEqual(rows.map(([name]) => name));
    expect(pool.values.map((v) => v.id)).toEqual(rows.map(([name]) => idFor(LOCATION_ID_BY_CANON, name, '§8.4')));
    expect(artifact.generation.pools.locations).toEqual(pool.values);
    const ids: readonly LocationId[] = artifact.generation.pools.locations.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('enemy_variant_modifiers = канон §8.3: Бронированный ×2, Избитый ÷ этаж', () => {
    const rows = tableAfter('### 8.3 Разновидности врагов');
    const pool = generationRecord('tables', 'enemy_variant_modifiers');
    expect(pool.derived_from).toMatch(/^design\/RULES\.md §8\.3/);
    // Только разновидности, чей эффект §8.3 трогает «здоровье», в таблице модификаторов.
    const expected = rows
      .filter(([, effect]) => /здоровье/.test(effect))
      .map(([name, effect]) => {
        const multiply = /здоровье\s*×\s*(\d+)/.exec(effect);
        if (multiply) {
          return { id: idFor(VARIANT_ID_BY_CANON, name, '§8.3'), hp_multiply: Number(multiply[1]), hp_divide_by_floor: false };
        }
        if (/здоровье\s*÷\s*текущий этаж/.test(effect)) {
          // Делитель — номер этажа (вывод ADR-0009 §2); умножения нет → нейтральный ×1.
          return { id: idFor(VARIANT_ID_BY_CANON, name, '§8.3'), hp_multiply: 1, hp_divide_by_floor: true };
        }
        throw new Error(`Канон §8.3: не распознан модификатор здоровья: ${effect}`);
      });
    expect(pool.values).toEqual(expected);
    expect(artifact.generation.tables.enemy_variant_modifiers).toEqual(expected);
    // Целостность: id модификаторов входят в пул разновидностей.
    const variantIds = new Set(artifact.generation.pools.enemy_variants.map((v) => v.id));
    for (const modifier of artifact.generation.tables.enemy_variant_modifiers) {
      expect(variantIds.has(modifier.id), `modifier '${modifier.id}' вне пула §8.3`).toBe(true);
    }
  });

  test('признак нежити реестра совпадает с боевым предикатом engine (§8.3)', () => {
    // Второй источник признака нежити в engine отсутствует: таблицы монстров
    // (tables.monsters.undead) и isUndeadMonster обязаны совпадать по всему пулу.
    for (const monster of artifact.generation.pools.monsters) {
      expect(monster.undead, `undead '${monster.id}'`).toBe(isUndeadMonster(monster.id));
    }
  });

  test('мутация канона §8.2–§8.4 без синхронизации generation → сверка падает; откат чист', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-tables-sync-generation-'));
    try {
      const monsters = generationRecord('pools', 'monsters');
      const variants = generationRecord('pools', 'enemy_variants');
      const locations = generationRecord('pools', 'locations');
      const modifiers = generationRecord('tables', 'enemy_variant_modifiers');
      const baseline = {
        monsters: monsters.values.map((v) => `${v.canon_name}:${v.undead}`).join(','),
        variants: variants.values.map((v) => `${v.id}:${v.phase}`).join(','),
        locations: locations.values.map((v) => String(v.canon_name)).join(','),
        modifiers: modifiers.values.map((v) => `${v.id}:${v.hp_multiply}/${v.hp_divide_by_floor}`).join(','),
      };

      const cases: ReadonlyArray<{
        name: string; from: string; to: string;
        derive: (text: string) => string; field: keyof typeof baseline;
      }> = [
        {
          name: 'монстр §8.2 переименован',
          from: '5. Амбал', to: '5. Тролль', field: 'monsters',
          derive: (text) => numberedListAfter('**Монстры:**', text)
            .map((r) => `${r.name}:${r.note.includes('нежить')}`).join(','),
        },
        {
          name: 'разновидность §8.3 меняет фазу (Шипастый → здоровье)',
          from: '| Шипастый      | наносит урон в ответ в размере д6 × текущий этаж |',
          to: '| Шипастый      | текущее здоровье × 2 |',
          field: 'variants',
          derive: (text) => tableAfter('### 8.3 Разновидности врагов', text)
            .map(([name, effect]) => `${idFor(VARIANT_ID_BY_CANON, name, '§8.3')}:${phaseFromCanonEffect(effect)}`).join(','),
        },
        {
          name: 'локация §8.4 переименована',
          from: '| Полянка              | без особенностей',
          to: '| Лужайка              | без особенностей',
          field: 'locations',
          derive: (text) => tableAfter('### 8.4 Локации', text).map(([name]) => name).join(','),
        },
        {
          name: 'Бронированный §8.3 ×2 → ×3',
          from: '| Бронированный | текущее здоровье × 2', to: '| Бронированный | текущее здоровье × 3',
          field: 'modifiers',
          derive: (text) => tableAfter('### 8.3 Разновидности врагов', text)
            .filter(([, effect]) => /здоровье/.test(effect))
            .map(([name, effect]) => {
              const m = /здоровье\s*×\s*(\d+)/.exec(effect);
              return m
                ? `${idFor(VARIANT_ID_BY_CANON, name, '§8.3')}:${m[1]}/false`
                : `${idFor(VARIANT_ID_BY_CANON, name, '§8.3')}:1/true`;
            }).join(','),
        },
      ];

      for (const { name, from, to, derive, field } of cases) {
        expect(canon.includes(from), `строка канона для мутации: ${name}`).toBe(true);
        const mutatedPath = join(dir, `RULES-${String(field)}.md`);
        writeFileSync(mutatedPath, canon.replace(from, to), 'utf8');
        const mutated = derive(readFileSync(mutatedPath, 'utf8'));
        // Сверка обязана упасть: производная копия осталась прежней.
        expect(mutated, `канон после мутации '${name}'`).not.toBe(baseline[field]);
      }

      // Обратная сторона: правка копии yaml без правки канона — то же расхождение.
      const doc = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
      // Копия ушла вперёд канона: первые две записи пула меняются местами —
      // порядок canon_name/id перестаёт совпадать с нумерованным списком §8.2.
      const gen = doc.generation as { pools: { monsters: { values: Array<Record<string, unknown>> } } };
      [gen.pools.monsters.values[0], gen.pools.monsters.values[1]] =
        [gen.pools.monsters.values[1], gen.pools.monsters.values[0]];
      const mutatedYaml = join(dir, 'entities-mutated.yaml');
      writeFileSync(mutatedYaml, stringify(doc), 'utf8');
      const mutatedPool = (parse(readFileSync(mutatedYaml, 'utf8')).generation as {
        pools: { monsters: { values: Array<{ canon_name: string; undead: boolean }> } };
      }).pools.monsters.values.map((v) => `${v.canon_name}:${v.undead}`).join(',');
      // Копия ушла вперёд канона: порядок id не совпадает с каноническим
      // (сверка `pool.values.map(id) === rows.map(idFor(…))` обязана упасть).
      expect(mutatedPool).not.toBe(baseline.monsters);
      expect(mutatedPool.split(',')).toHaveLength(baseline.monsters.split(',').length);

      // Откат: реальные канон/реестр не тронуты.
      expect(numberedListAfter('**Монстры:**').map((r) => `${r.name}:${r.note.includes('нежить')}`).join(','))
        .toBe(baseline.monsters);
      expect(generationRecord('pools', 'monsters').values.map((v) => `${v.canon_name}:${v.undead}`).join(','))
        .toBe(baseline.monsters);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir), 'временный каталог мутаций удалён').toBe(false);
    }
  });

  test('генератор падает на нарушенном контракте generation (пустой пул, дубликат id, нет derived_from)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gm-generation-schema-'));
    try {
      const cases: ReadonlyArray<[string, (gen: GenerationShape) => void, RegExp]> = [
        ['empty-pool', (gen) => { gen.pools.monsters.values = []; }, /generation\.pools\.monsters\.values: ожидается непустой упорядоченный массив/],
        ['duplicate-id', (gen) => { gen.pools.monsters.values[1].id = gen.pools.monsters.values[0].id as string; }, /дубликаты id в пуле/],
        ['missing-id', (gen) => { delete gen.pools.locations.values[0].id; }, /ожидается непустая строка/],
        ['ragged-shape', (gen) => { gen.pools.monsters.values[0].extra = 1; }, /одинаковый набор полей/],
        ['no-derived-from', (gen) => { gen.pools.monsters.derived_from = 'design/RULES.md 8.2'; }, /derived_from: ожидается ссылка/],
        ['unknown-field', (gen) => { gen.pools.monsters.weight = 3; }, /неизвестное поле 'weight'/],
        ['object-values', (gen) => { gen.pools.locations.values = { 1: { id: 'volcano' } } as unknown as Array<Record<string, unknown>>; }, /ожидается непустой упорядоченный массив/],
      ];
      for (const [name, mutate, expectedError] of cases) {
        const doc = parse(readFileSync(resolve(root, 'design/registry/entities.yaml'), 'utf8'));
        mutate(doc.generation as GenerationShape);
        const yamlCopy = join(dir, `${name}.yaml`);
        writeFileSync(yamlCopy, stringify(doc), 'utf8');
        const run = spawnSync(
          process.execPath,
          [join(root, 'tools', 'gen-registry.mjs'), '--yaml', yamlCopy, '--out', join(dir, `${name}.ts`)],
          { cwd: root, encoding: 'utf8', timeout: 30_000 },
        );
        expect(run.status, `генератор на ${name}`).not.toBe(0);
        expect(run.stderr).toMatch(expectedError);
        expect(existsSync(join(dir, `${name}.ts`)), `${name}: артефакт не создан`).toBe(false);
      }

      // Положительный контроль: не мутированный yaml генерируется и совпадает с артефактом.
      const ok = spawnSync(
        process.execPath,
        [join(root, 'tools', 'gen-registry.mjs'), '--out', join(dir, 'registry.ts')],
        { cwd: root, encoding: 'utf8', timeout: 30_000 },
      );
      expect(ok.status).toBe(0);
      expect(readFileSync(join(dir, 'registry.ts'), 'utf8')).toBe(
        readFileSync(resolve(root, 'src/engine/src/data/registry.ts'), 'utf8'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir), 'временный каталог удалён').toBe(false);
    }
  });

  test('все записи generation имеют derived_from на канон', () => {
    const gen = registry.generation as Record<'pools' | 'tables', Record<string, GenerationRecord>>;
    for (const group of ['pools', 'tables'] as const) {
      for (const [name, record] of Object.entries(gen[group])) {
        expect(record.derived_from, `generation.${group}.${name}`).toMatch(/^design\/RULES\.md §/);
        expect(Array.isArray(record.values), `generation.${group}.${name}.values — массив`).toBe(true);
        expect(record.values.length, `generation.${group}.${name} непустой`).toBeGreaterThan(0);
      }
    }
  });
});