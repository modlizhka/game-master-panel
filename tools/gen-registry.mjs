#!/usr/bin/env node
// Генератор типизированного Registry (ADR-0008, ревизия 2026-11-20;
// foundation-registry story-001).
//
// Читает design/registry/entities.yaml (yaml@2 — dev-зависимость корневого
// пакета, вне engine) и создаёт src/engine/src/data/registry.ts — статический
// типизированный объект без runtime YAML-парсера в engine.
//
// Инварианты вывода:
// - детерминизм: ключи объектов сортированы на всех уровнях (числовые ключи —
//   по возрастанию), фиксированный порядок секций, LF, без timestamp/случайности;
//   повторный запуск на тех же данных даёт побайтово идентичный файл;
// - в артефакт попадают только записи status: active;
// - formulas — только метаданные/ссылки; expression эмитируется ИСКЛЮЧИТЕЛЬНО
//   строковым литералом, исполняемый код из expression-строк не генерируется;
// - канон design/RULES.md не читается и не парсится (вариант B отклонён);
//   единственный вход — entities.yaml; сверка tables с каноном живёт только
//   в tests/unit/engine/registry_tables_sync.test.ts;
// - программный API typescript не импортируется (недоступен до 7.1).
//
// Запуск: node tools/gen-registry.mjs [--yaml <путь>] [--out <путь>]
// Флаги — для тестируемости (временные копии); пути по умолчанию — репозиторные.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_YAML = resolve(repoRoot, 'design/registry/entities.yaml');
const DEFAULT_OUT = resolve(repoRoot, 'src/engine/src/data/registry.ts');

/** Loud-ошибка контракта генератора: молча создать пустой модуль нельзя. */
function fail(message) {
  throw new Error(`gen-registry: ${message}`);
}

// ─── Разбор входа ────────────────────────────────────────────────────────────

/** Обязательная непустая секция-массив entities.yaml. */
function requireSection(doc, section) {
  const list = doc[section];
  if (!Array.isArray(list) || list.length === 0) {
    fail(`секция '${section}' отсутствует или пуста в entities.yaml`);
  }
  return list;
}

/** Active-записи секции; deprecated не эмитируются, неизвестный статус — ошибка. */
function activeEntries(list, section) {
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (entry.status !== 'active' && entry.status !== 'deprecated') {
      fail(`секция '${section}': неизвестный status '${entry.status}' у записи '${entry.name}'`);
    }
    if (entry.status === 'deprecated') continue;
    if (typeof entry.name !== 'string' || entry.name === '') {
      fail(`секция '${section}': запись без имени`);
    }
    if (seen.has(entry.name)) {
      fail(`секция '${section}': дубликат имени '${entry.name}'`);
    }
    seen.add(entry.name);
    out.push(entry);
  }
  if (out.length === 0) fail(`секция '${section}': нет active-записей`);
  return out;
}

/** Служебные поля реестра — не эмитируются, но допустимы в записях. */
const BOOKKEEPING = { name: true, status: true, source: true, referenced_by: true, added: true, revised: true };

/** Поля записи вне служебных и разрешённых — схема ушла вперёд, падать loudly. */
function checkKeys(entry, allowed, section) {
  for (const key of Object.keys(entry)) {
    if (!Object.hasOwn(BOOKKEEPING, key) && !Object.hasOwn(allowed, key)) {
      fail(`секция '${section}', запись '${entry.name}': неизвестное поле '${key}'`);
    }
  }
}

function requireString(value, what) {
  if (typeof value !== 'string' || value === '') fail(`${what}: ожидается непустая строка`);
  return value;
}

function requireStringArray(value, what) {
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) {
    fail(`${what}: ожидается массив строк`);
  }
  return value;
}

// ─── Извлечение секций Registry ──────────────────────────────────────────────

/** constants: имя → value (число из записи; unit/notes — служебные). */
function buildConstants(entries) {
  const out = {};
  for (const entry of entries) {
    checkKeys(entry, { value: true, unit: true, notes: true }, 'constants');
    if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
      fail(`constants.${entry.name}: value должен быть конечным числом`);
    }
    out[entry.name] = entry.value;
  }
  return out;
}

/** items: ItemDef (category/unique_per_run/notes — данные для engine/app). */
function buildItems(entries) {
  const out = {};
  for (const entry of entries) {
    checkKeys(entry, { category: true, unique_per_run: true, notes: true }, 'items');
    out[entry.name] = {
      category: requireString(entry.category, `items.${entry.name}.category`),
      notes: requireString(entry.notes, `items.${entry.name}.notes`),
      unique_per_run: (() => {
        if (typeof entry.unique_per_run !== 'boolean') {
          fail(`items.${entry.name}.unique_per_run: ожидается boolean`);
        }
        return entry.unique_per_run;
      })(),
    };
  }
  return out;
}

/**
 * formulas: именованные метаданные/ссылки (name/source/referenced_by/variables/
 * output_range/notes; expression — только строковый литерал-метаданные).
 * Исполняемый код из expression не генерируется: единственный расчёт —
 * computeDamage/scoreRoll в engine (Core-эпики).
 */
function buildFormulas(entries) {
  const out = {};
  for (const entry of entries) {
    checkKeys(entry, { variables: true, output_range: true, notes: true, expression: true }, 'formulas');
    const ref = {
      name: entry.name,
      notes: requireString(entry.notes, `formulas.${entry.name}.notes`),
      output_range: (() => {
        const r = entry.output_range;
        if (
          !Array.isArray(r) || r.length !== 2 ||
          r.some((x) => x !== null && (typeof x !== 'number' || !Number.isFinite(x)))
        ) {
          fail(`formulas.${entry.name}.output_range: ожидается [min, max] (число|null)`);
        }
        return [r[0], r[1]];
      })(),
      referenced_by: requireStringArray(entry.referenced_by, `formulas.${entry.name}.referenced_by`),
      source: requireString(entry.source, `formulas.${entry.name}.source`),
      variables: requireStringArray(entry.variables, `formulas.${entry.name}.variables`),
    };
    if (entry.expression !== undefined) {
      // Строка-метаданные; никогда не исполняемый код (ADR-0008).
      ref.expression = requireString(entry.expression, `formulas.${entry.name}.expression`);
    }
    out[entry.name] = ref;
  }
  return out;
}

/** Поля attributes разновидностей, эмитируемые в EntityRef (закрытая схема). */
const ENTITY_ATTRS = { immune_to: true, vulnerable_to: true, damage_filter: true };

/**
 * entities: разновидности (burning/frozen/ghost_variant). Запись damage_types
 * промотируется в top-level damageTypes и не дублируется в entities.
 * effect_source — служебная ссылка на канон, в артефакт не эмитируется.
 */
function buildEntities(entries, damageTypes) {
  const out = {};
  for (const entry of entries) {
    if (entry.name === 'damage_types') continue;
    checkKeys(entry, { attributes: true, notes: true }, 'entities');
    const attrs = entry.attributes;
    if (attrs === null || typeof attrs !== 'object' || Array.isArray(attrs)) {
      fail(`entities.${entry.name}.attributes: ожидается объект`);
    }
    const ref = {};
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'effect_source') continue;
      if (!Object.hasOwn(ENTITY_ATTRS, key)) {
        fail(`entities.${entry.name}.attributes: неизвестное поле '${key}'`);
      }
      if (key === 'damage_filter') {
        ref.damage_filter = requireString(value, `entities.${entry.name}.damage_filter`);
      } else {
        requireString(value, `entities.${entry.name}.${key}`);
        if (!damageTypes.includes(value)) {
          fail(`entities.${entry.name}.${key}: '${value}' вне закрытого перечня damageTypes`);
        }
        ref[key] = value;
      }
    }
    out[entry.name] = ref;
  }
  if (Object.keys(out).length === 0) fail('entities: нет active-разновидностей');
  return out;
}

/** damageTypes: закрытый перечень из entities.damage_types.attributes.types (порядок yaml). */
function buildDamageTypes(entries) {
  const record = entries.find((e) => e.name === 'damage_types');
  if (!record) fail("entities: запись 'damage_types' отсутствует — damageTypes не из чего строить");
  const types = record.attributes?.types;
  if (!Array.isArray(types) || types.length === 0 || types.some((t) => typeof t !== 'string' || t === '')) {
    fail('entities.damage_types.attributes.types: ожидается непустой массив строк');
  }
  if (new Set(types).size !== types.length) fail('entities.damage_types: дубликаты типов');
  return [...types];
}

/** tables: производные копии канона (вариант A) — имя → values как есть. */
function buildTables(entries) {
  const out = {};
  for (const entry of entries) {
    checkKeys(entry, { values: true, derived_from: true, notes: true }, 'tables');
    requireString(entry.derived_from, `tables.${entry.name}.derived_from`);
    const values = entry.values;
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      fail(`tables.${entry.name}.values: ожидается объект`);
    }
    out[entry.name] = values;
  }
  return out;
}

/**
 * Запись пула генерации (ADR-0009 §7): plain-объект с непустой строкой id и
 * скалярными полями. Поле `id` эмитится ЗАКРЫТЫМ union литералов — продуктивный
 * код получает идентификаторы, совместимые с замкнутыми union core/state.ts
 * (MonsterId/LocationId/EntityName): правка пула без правки схемы — ошибка
 * typecheck, а не тихая строка. Прочие поля — typeOf по значению.
 */
function poolRecord(values, index, path) {
  const record = values[index];
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    fail(`${path}[${index}]: ожидается запись пула (объект)`);
  }
  requireString(record.id, `${path}[${index}].id`);
  for (const [key, value] of Object.entries(record)) {
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (kind === 'object' || kind === 'array' || kind === 'function' || kind === 'undefined') {
      fail(`${path}[${index}].${key}: ожидается скаляр (string/number/boolean/null)`);
    }
    if (kind === 'number' && !Number.isFinite(value)) {
      fail(`${path}[${index}].${key}: ожидается конечное число`);
    }
  }
  return record;
}

/**
 * Одна секция generation (pools|tables): имя → { derived_from, values[] }.
 * Guard непустого пула на уровне данных (ADR-0009 §2): пустой values —
 * loud-ошибка генерации, а не эмит `[]`, который в рантайме означал бы
 * запрещённый `nextInt(bound=0)`.
 */
function buildGenerationGroup(group, path, doc) {
  if (group === null || typeof group !== 'object' || Array.isArray(group)) {
    fail(`секция '${path}' отсутствует или некорректна в entities.yaml (ADR-0009 §7)`);
  }
  for (const key of Object.keys(group)) {
    if (!IDENT.test(key)) fail(`${path}: недопустимое имя записи '${key}'`);
  }
  const out = {};
  for (const key of Object.keys(group).sort()) {
    const entry = group[key];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`${path}.${key}: ожидается запись с derived_from и values`);
    }
    for (const field of Object.keys(entry)) {
      if (!Object.hasOwn(BOOKKEEPING, field) && !GENERATION_FIELDS[field]) {
        fail(`${path}.${key}: неизвестное поле '${field}'`);
      }
    }
    requireString(entry.derived_from, `${path}.${key}.derived_from`);
    if (!/^design\/RULES\.md §/.test(entry.derived_from)) {
      fail(`${path}.${key}.derived_from: ожидается ссылка 'design/RULES.md §…' (вариант A)`);
    }
    if (entry.referenced_by !== undefined) {
      requireStringArray(entry.referenced_by, `${path}.${key}.referenced_by`);
    }
    if (entry.notes !== undefined) requireString(entry.notes, `${path}.${key}.notes`);
    const values = entry.values;
    if (!Array.isArray(values) || values.length === 0) {
      fail(`${path}.${key}.values: ожидается непустой упорядоченный массив (guard ADR-0009 §2)`);
    }
    const records = values.map((_, index) => poolRecord(values, index, `${path}.${key}.values`));
    if (new Set(records.map((r) => r.id)).size !== records.length) {
      fail(`${path}.${key}.values: дубликаты id в пуле (${records.map((r) => r.id).join(', ')})`);
    }
    const shapes = new Set(records.map((r) => Object.keys(r).sort().join(',')));
    if (shapes.size !== 1) {
      fail(`${path}.${key}.values: записи обязаны иметь одинаковый набор полей, найдено ${[...shapes].join(' | ')}`);
    }
    // В артефакт идёт только упорядоченный массив записей (порядок = канон
    // §8.2–§8.4); derived_from/notes остаются служебными полями yaml (прецедент
    // buildTables: metadata в Registry не эмитится).
    out[key] = records;
    doc.poolIds[key] = records.map((r) => r.id);
  }
  return out;
}

/** Поля записей generation, эмитируемые в артефакт (помимо служебных). */
const GENERATION_FIELDS = { values: true, derived_from: true, referenced_by: true, notes: true };

/**
 * Секция generation (ADR-0009 §7): `pools` — упорядоченные массивы-пулы
 * розыгрышей стадии A/B, `tables` — именованные таблицы генерации. В артефакт
 * попадают сами массивы `values` (порядок = каноническая позиция строки;
 * служебные derived_from/notes остаются в yaml — прецедент buildTables,
 * где metadata тоже не эмитится). `poolIds` — закрытый набор id-union по имени
 * пула для вывода типов (typeOfPool).
 */
function buildGeneration(doc) {
  const state = { poolIds: {} };
  const generation = doc.generation;
  if (generation === null || typeof generation !== 'object' || Array.isArray(generation)) {
    fail("секция 'generation' отсутствует или некорректна в entities.yaml (ADR-0009 §7)");
  }
  for (const field of Object.keys(generation)) {
    if (field !== 'pools' && field !== 'tables') {
      fail(`generation: неизвестная группа '${field}' (допустимы pools, tables)`);
    }
  }
  const out = {
    pools: buildGenerationGroup(generation.pools, 'generation.pools', state),
    tables: buildGenerationGroup(generation.tables, 'generation.tables', state),
  };
  return { generation: out, poolIds: state.poolIds };
}

/**
 * Имена шкал одиночных зачётных граней (Единицы/Пятёрки, RULES.md §7 через
 * tables.single_face_scores). Структурные идентификаторы репозитория, не
 * игровые числа: сами грани берутся из данных yaml. Неизвестная грань —
 * loud-ошибка, имя не выдумывается.
 */
const FACE_SCALE_NAMES = new Map([
  [1, 'ones'],
  [5, 'fives'],
]);

const NUM_KEY = /^(0|[1-9][0-9]*)$/;

/** Числовые ключи объекта по возрастанию; нечисловой ключ — ошибка контракта. */
function numericKeysSorted(obj, what) {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!NUM_KEY.test(key)) fail(`${what}: ожидается числовой ключ, найдено '${key}'`);
  }
  return keys.sort((a, b) => Number(a) - Number(b));
}

/**
 * upgrades: 7 шкал §7 — ключи tables.combo_scores (5 комбинаций) + шкалы
 * одиночных зачётных граней tables.single_face_scores. Множители уровней 1–N —
 * tables.upgrade_multipliers.values; базовый уровень 0 = ×1 берётся из notes
 * записи (TR-combo-005: отсутствие записи = базовое состояние), не выдумывается.
 */
function buildUpgrades(tableEntries) {
  const byName = Object.fromEntries(tableEntries.map((e) => [e.name, e]));
  const mult = byName.upgrade_multipliers;
  const combo = byName.combo_scores;
  const single = byName.single_face_scores;
  if (!mult) fail("tables: запись 'upgrade_multipliers' отсутствует — upgrades не из чего строить");
  if (!combo) fail("tables: запись 'combo_scores' отсутствует — шкалы комбинаций не из чего строить");
  if (!single) fail("tables: запись 'single_face_scores' отсутствует — шкалы одиночных граней не из чего строить");

  const baseMatch = /уровень\s*0\s*=\s*базовое состояние\s*\(×(\d+)/.exec(String(mult.notes ?? ''));
  if (!baseMatch) {
    fail("tables.upgrade_multipliers.notes: не найдено 'уровень 0 = базовое состояние (×N)' — базовый множитель не выдумывается");
  }
  const base = Number(baseMatch[1]);

  const levels = numericKeysSorted(mult.values, 'tables.upgrade_multipliers.values');
  levels.forEach((key, i) => {
    if (Number(key) !== i + 1) {
      fail(`tables.upgrade_multipliers.values: уровни должны быть 1..N без пропусков, найдено '${key}'`);
    }
    if (typeof mult.values[key] !== 'number' || !Number.isFinite(mult.values[key])) {
      fail(`tables.upgrade_multipliers.values[${key}]: ожидается число`);
    }
  });
  const scale = [base, ...levels.map((key) => mult.values[key])];

  const upgrades = {};
  for (const key of Object.keys(combo.values).sort()) {
    upgrades[key] = scale;
  }
  for (const face of numericKeysSorted(single.values, 'tables.single_face_scores.values')) {
    const name = FACE_SCALE_NAMES.get(Number(face));
    if (name === undefined) {
      fail(`tables.single_face_scores: нет имени шкалы для зачётной грани ${face} (FACE_SCALE_NAMES)`);
    }
    if (name in upgrades) fail(`upgrades: конфликт имён шкал '${name}'`);
    upgrades[name] = scale;
  }
  return upgrades;
}

/**
 * tables.mage_multiplier: шкала множителя Мага §6.2 как Record<уровень, множитель>
 * с материализованным уровнем 0. Множители уровней 1–N — values записи yaml
 * (дробный ×1.5 хранится как есть, без округления); базовый уровень 0 = ×1 берётся
 * из notes записи (отсутствие записи = базовое состояние, паттерн buildUpgrades),
 * не выдумывается. Канон генератором не парсится (вариант A); сверка values yaml с
 * каноном §6.2 — tests/unit/engine/registry_tables_sync.test.ts. Индекс = уровень
 * enchantOwner (E19); множитель применяется к instant-зачарованиям, не к банку/Рыцарю.
 */
function buildMageMultiplier(tableEntries) {
  const entry = tableEntries.find((e) => e.name === 'mage_multiplier');
  if (!entry) fail("tables: запись 'mage_multiplier' отсутствует — шкала Мага §6.2 не из чего строить");
  const baseMatch = /уровень\s*0\s*=\s*базовое состояние\s*\(×(\d+)/.exec(String(entry.notes ?? ''));
  if (!baseMatch) {
    fail("tables.mage_multiplier.notes: не найдено 'уровень 0 = базовое состояние (×N)' — базовый множитель не выдумывается");
  }
  const levels = numericKeysSorted(entry.values, 'tables.mage_multiplier.values');
  levels.forEach((key, i) => {
    if (Number(key) !== i + 1) {
      fail(`tables.mage_multiplier.values: уровни должны быть 1..N без пропусков, найдено '${key}'`);
    }
    if (typeof entry.values[key] !== 'number' || !Number.isFinite(entry.values[key])) {
      fail(`tables.mage_multiplier.values[${key}]: ожидается число`);
    }
  });
  // Уровень 0 (базовый ×1 из notes) + уровни 1..N из values; ключи — числа-уровни.
  const scale = { 0: Number(baseMatch[1]) };
  for (const key of levels) scale[key] = entry.values[key];
  return scale;
}

/**
 * закрытый набор полей tables.damage_multipliers (ADR-0008 вариант A;
 * rules-audit-core 2026-11-26): канонические множители конвейера §4/§8.3/§10/§11/§12,
 * которым запрещено адресоваться совпадением значения несвязанной записи (§7-уровень 1,
 * constants.dice_count, formulas.ghost_threshold.output_range). Имена полей — контракт
 * продуктового кода: лишний ключ, отсутствующий ключ или нечисловое значение —
 * loud-ошибка генерации, а не молча отсутствующее поле в артефакте.
 * Значения НЕ выводятся из канона (канон генератором не читается); их сверку с
 * конкретными строками §4/§8.3/§11 делает tests/unit/engine/registry_tables_sync.test.ts.
 */
const DAMAGE_MULTIPLIER_FIELDS = [
  'beer_multiplier',
  'cross_multiplier',
  'ghost_threshold_per_floor',
  'holy_multiplier',
  'ketamine_divisor',
  'situational_die_multiplier',
  'vulnerability_multiplier',
];

/**
 * tables.damage_multipliers: проверка закрытой схемы и детерминированная копия values
 * (ключи — по алфавиту, как эмитит сортировка вывода). Базовый ×1/×0 не материализуется:
 * это не шкала уровней, а именованные множители.
 */
function buildDamageMultipliers(tableEntries) {
  const entry = tableEntries.find((e) => e.name === 'damage_multipliers');
  if (!entry) {
    fail("tables: запись 'damage_multipliers' отсутствует — множители §4/§8.3 не из чего строить");
  }
  const values = entry.values;
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    fail('tables.damage_multipliers.values: ожидается объект именованных множителей');
  }
  for (const key of Object.keys(values).sort()) {
    if (!DAMAGE_MULTIPLIER_FIELDS.includes(key)) {
      fail(`tables.damage_multipliers.values: неизвестное поле '${key}' (закрытый набор ${DAMAGE_MULTIPLIER_FIELDS.join(', ')})`);
    }
  }
  const out = {};
  for (const key of DAMAGE_MULTIPLIER_FIELDS) {
    const value = values[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      fail(`tables.damage_multipliers.values.${key}: ожидается положительное конечное число`);
    }
    out[key] = value;
  }
  return out;
}

// ─── Детерминированный эмиттер TypeScript ────────────────────────────────────

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Литерал ключа объекта: числовой — как есть, идентификатор — без кавычек. */
function keyLiteral(key) {
  if (NUM_KEY.test(key)) return key;
  if (IDENT.test(key)) return key;
  return JSON.stringify(key);
}

/** Сравнение ключей: числовые по возрастанию раньше строковых, строки — по кодовым точкам. */
function compareKeys(a, b) {
  const an = NUM_KEY.test(a);
  const bn = NUM_KEY.test(b);
  if (an && bn) return Number(a) - Number(b);
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedEntries(obj) {
  return Object.entries(obj).sort(([a], [b]) => compareKeys(a, b));
}

/** Значение как TS-литерал: ключи сортированы, LF, без вычислений. */
function emitValue(value, indent) {
  const pad = '  '.repeat(indent);
  const padIn = '  '.repeat(indent + 1);
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`вывод: неконечное число ${value}`);
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map((x) => padIn + emitValue(x, indent + 1)).join(',\n')},\n${pad}]`;
  }
  if (typeof value === 'object') {
    const entries = sortedEntries(value);
    if (entries.length === 0) return '{}';
    const body = entries.map(([k, v]) => `${padIn}${keyLiteral(k)}: ${emitValue(v, indent + 1)}`).join(',\n');
    return `{\n${body},\n${pad}}`;
  }
  return fail(`вывод: неподдерживаемый тип значения '${typeof value}'`);
}

/** Plain-объект (не массив/null) — кандидат на запись пула. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Тип упорядоченного пула записей (generation.pools/tables, ADR-0009 §7):
 * `id` эмитится ЗАКРЫТЫМ union литералов (сортировка — прецедент unionOf),
 * остальные поля — union типов значений по записям. Порядок МАССИВА — канон
 * (позиция строки §8.2–§8.4), поэтому тип не содержит порядка, а данные
 * эмитятся как есть (emitValue массивов не сортирует).
 */
function typeOfPoolArray(records) {
  const keys = [...new Set(records.flatMap((r) => Object.keys(r)))].sort();
  const fields = keys.map((key) => {
    const type = key === 'id'
      ? unionOf(records.map((r) => r.id))
      : [...new Set(records.map((r) => typeOf(r[key])))].sort().join(' | ');
    return `readonly ${key}: ${type}`;
  });
  return `readonly ({ ${fields.join('; ')} })[]`;
}

/** TS-тип значения данных (для constants/tables/generation): точный, выводится из данных.
 * numericValueType — явный тип значения числового Record (например, union
 * 'number | string' для смешанной шкалы tables.knight_trigger): выводится из
 * ДАННЫХ записи, не из канона; без переопределения — union типов значений. */
function typeOf(value, numericValueType) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(isRecord)) return typeOfPoolArray(value);
    const types = [...new Set(value.map((item) => typeOf(item)))].sort();
    return `readonly (${types.join(' | ')})[]`;
  }
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  const entries = sortedEntries(value);
  if (entries.length === 0) return 'Readonly<Record<string, never>>';
  if (entries.every(([k]) => NUM_KEY.test(k))) {
    const types = numericValueType !== undefined
      ? [numericValueType]
      : [...new Set(entries.map(([, v]) => typeOf(v)))];
    return `Readonly<Record<number, ${types.join(' | ')}>>`;
  }
  const fields = entries.map(([k, v]) => `readonly ${keyLiteral(k)}: ${typeOf(v)}`).join('; ');
  return `{ ${fields} }`;
}

/** Закрытый union строковых литералов (сортировка для детерминизма). */
function unionOf(names) {
  return [...names].sort().map((n) => JSON.stringify(n)).join(' | ');
}

/** Сборка полного текста registry.ts (фиксированный порядок секций, без timestamp). */
function emitRegistry(data) {
  const itemNames = Object.keys(data.items);
  const comboNames = Object.keys(data.upgrades);
  const formulaNames = Object.keys(data.formulas);
  const entityNames = Object.keys(data.entities);
  // Смешанная шкала tables.knight_trigger (§6.1): уровень → число костей ИЛИ
  // сентинел 'first'. Union выводится из ДАННЫХ записи (число/строка), канон
  // генератором не парсится; переопределение даёт единый Record<number, …>
  // вместо точечных литеральных ключей.
  const knightTrigger = data.tables.knight_trigger;
  const tablesType = knightTrigger !== undefined
    ? typeOf({ ...data.tables, knight_trigger: null })
      .replace('readonly knight_trigger: null', `readonly knight_trigger: ${typeOf(knightTrigger, 'number | string')}`)
    : typeOf(data.tables);
  const lines = [
    '// СГЕНЕРИРОВАНО tools/gen-registry.mjs из design/registry/entities.yaml — НЕ РЕДАКТИРОВАТЬ ВРУЧНУЮ.',
    '// ADR-0008: data-driven Registry; детерминированный вывод',
    '// (сортировка ключей, без timestamp). Регенерация: node tools/gen-registry.mjs.',
    '// formulas — только метаданные/ссылки; исполняемый код из expression-строк не генерируется.',
    '// Канон design/RULES.md генератором не парсится; сверка tables/generation с',
    '// каноном — tests/unit/engine/registry_tables_sync.test.ts.',
    '// generation.pools/tables (ADR-0009 §7) — упорядоченные массивы: позиция =',
    '// канонический порядок строк §8.2–§8.4, поле id — закрытый union литералов.',
    '',
    '/** Закрытый union идентификаторов предметов (active-записи items в entities.yaml). */',
    `export type ItemId = ${unionOf(itemNames)};`,
    '',
    '/** Закрытый union шкал прокачки §7 (комбинации + одиночные зачётные грани). */',
    `export type ComboType = ${unionOf(comboNames)};`,
    '',
    '/** Закрытый перечень типов урона (entities.damage_types, порядок yaml). */',
    `export type DamageType = ${unionOf(data.damageTypes)};`,
    '',
    '/** Имена active-формул (метаданные/ссылки, без исполняемого кода). */',
    `export type FormulaName = ${unionOf(formulaNames)};`,
    '',
    '/** Имена active-разновидностей врагов (damage_types промотирован в damageTypes). */',
    `export type EntityName = ${unionOf(entityNames)};`,
    '',
    '/** Предмет реестра: категория, уникальность в забеге, описание для ховер-модалок app. */',
    'export interface ItemDef {',
    '  readonly category: string;',
    '  readonly notes: string;',
    '  readonly unique_per_run: boolean;',
    '}',
    '',
    '/** Формула-метаданные: имя, ссылка на канон, переменные, диапазон, заметки.',
    ' * expression — только строковый литерал-метаданные, никогда исполняемый код. */',
    'export interface FormulaRef {',
    '  readonly expression?: string;',
    '  readonly name: FormulaName;',
    '  readonly notes: string;',
    '  readonly output_range: readonly [number | null, number | null];',
    '  readonly referenced_by: readonly string[];',
    '  readonly source: string;',
    '  readonly variables: readonly string[];',
    '}',
    '',
    '/** Разновидность врага: иммунитет/уязвимость (тип урона) и фильтр входящего урона. */',
    'export interface EntityRef {',
    '  readonly damage_filter?: string;',
    '  readonly immune_to?: DamageType;',
    '  readonly vulnerable_to?: DamageType;',
    '}',
    '',
    '/** Типизированный Registry (ADR-0008 Key Interfaces): данные из entities.yaml.',
    ' * upgrades — множители по уровням 0..N (индекс = уровень; уровень 0 = базовый ×1). */',
    'export type Registry = {',
    `  readonly constants: ${typeOf(data.constants)};`,
    `  readonly damageTypes: readonly [${data.damageTypes.map((t) => JSON.stringify(t)).join(', ')}];`,
    '  readonly entities: Readonly<Record<EntityName, EntityRef>>;',
    '  readonly formulas: Readonly<Record<FormulaName, FormulaRef>>;',
    // generation — пулы/таблицы seeded-генерации (ADR-0009 §7): порядок массива
    // = каноническая позиция розыгрыша nextInt, поле id — закрытый union.
    `  readonly generation: ${typeOf(data.generation)};`,
    '  readonly items: Readonly<Record<ItemId, ItemDef>>;',
    `  readonly tables: ${tablesType};`,
    '  readonly upgrades: Readonly<Record<ComboType, readonly number[]>>;',
    '};',
    '',
    '/** Registry из design/registry/entities.yaml (коммитится; CI-сверка дрейфа — story-002). */',
    `export const registry: Registry = ${emitValue(data, 0)};`,
    '',
  ];
  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  let yamlPath = DEFAULT_YAML;
  let outPath = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--yaml' || arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined) fail(`аргумент ${arg} требует значение`);
      if (arg === '--yaml') yamlPath = resolve(value);
      else outPath = resolve(value);
      i += 1;
    } else {
      fail(`неизвестный аргумент '${arg}' (допустимы --yaml <путь>, --out <путь>)`);
    }
  }
  return { yamlPath, outPath };
}

function main() {
  const { yamlPath, outPath } = parseArgs(process.argv.slice(2));
  const doc = parse(readFileSync(yamlPath, 'utf8'));
  if (doc === null || typeof doc !== 'object') fail('entities.yaml: пустой или некорректный документ');

  const constants = buildConstants(activeEntries(requireSection(doc, 'constants'), 'constants'));
  const items = buildItems(activeEntries(requireSection(doc, 'items'), 'items'));
  const formulas = buildFormulas(activeEntries(requireSection(doc, 'formulas'), 'formulas'));
  const entityEntries = activeEntries(requireSection(doc, 'entities'), 'entities');
  const damageTypes = buildDamageTypes(entityEntries);
  const entities = buildEntities(entityEntries, damageTypes);
  const tableEntries = activeEntries(requireSection(doc, 'tables'), 'tables');
  const tables = buildTables(tableEntries);
  // generation (ADR-0009 §7): упорядоченные пулы/таблицы генерации + poolIds для
  // вывода закрытых union идентификаторов (порядок массива = порядок строк канона).
  const { generation } = buildGeneration(doc);
  // tables.mage_multiplier (§6.2): производная копия values yaml + материализованный
  // уровень 0 (базовый ×1 из notes, паттерн buildUpgrades). Канон не парсится.
  tables.mage_multiplier = buildMageMultiplier(tableEntries);
  // tables.damage_multipliers (§4/§8.3/§10/§11/§12): закрытая схема именованных
  // множителей конвейера урона — вместо адресации совпадением значения §7/§1/§8.2.
  // Канон не парсится; сверка значений со строками канона — registry_tables_sync.test.ts.
  tables.damage_multipliers = buildDamageMultipliers(tableEntries);
  const upgrades = buildUpgrades(tableEntries);

  // Фиксированный (алфавитный) порядок секций; порядок ключей damageTypes — из yaml.
  const content = emitRegistry({
    constants, damageTypes, entities, formulas, generation, items, tables, upgrades,
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content, 'utf8');
  process.stdout.write(`gen-registry: записан ${outPath}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
