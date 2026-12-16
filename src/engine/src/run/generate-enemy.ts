// Генерация содержимого боевого узла (RULES.md §8.2–§8.4; ADR-0009 Accepted
// 2026-12-09 — стадия A, шаги A1–A2; story-001 эпика run-floors-enemies).
//
// Протокол розыгрышей (ADR-0009 §2): боевой/босс-узел потребляет мировой
// RNG-поток ТРЕМЯ независимыми nextInt в фиксированном порядке —
// монстр → разновидность → локация (GDD run-floors-enemies: «независимо
// выбираются монстр, разновидность и локация»). Порядок — контракт схемы:
// перестановка меняет выборки и ломает воспроизводимость, поэтому ловится
// мутационным тестом.
//
// Этаж и слот (EnemySlot) — ПОЗИЦИЯ узла в каркасе §8.1, они не розыгрываются
// (ADR-0009 §2 «Вывод слота и характеристик врага»): hp0 и число д6 берутся из
// `tables.enemy_slots[floor][slot]` (§8.2), поверх — модификатор разновидности из
// `generation.tables.enemy_variant_modifiers` (§8.3: Бронированный ×2, Избитый ÷
// номер этажа). Дробное значение хранится как есть, без округления
// (docs/OPEN_QUESTIONS.md «Отклонено» п.2; GDD run-floors-enemies AC).
// Разновидность всегда есть: варианта «без разновидности» в каноне нет —
// [ДОПУЩЕНИЕ], закреплено ADR-0009 §1 (EnemyContent.variant: EnemyVariantId).
//
// Локация принадлежит КОНТЕНТУ узла (ADR-0009 §1 EnemyContent.location);
// `BattleState.location` заполняется из контента при начале боя (§4) — стадия A
// отдельного поля боя не создаёт.
//
// Пулы — производные копии реестра (ADR-0008 вариант A; ADR-0009 §7):
// `generation.pools.monsters` / `.enemy_variants` / `.locations` — УПОРЯДОЧЕННЫЕ
// МАССИВЫ (ADR-0009 Risks: «пулы — только readonly массивы … не Object.keys»);
// позиция элемента = порядок строки §8.2–§8.4, поэтому индекс nextInt не зависит
// от порядка ключей. Поле `id` генератор эмитит закрытым union литералов, и
// идентификаторы совместимы с замкнутыми union core/state.ts (MonsterId/LocationId
// и EntityName-канал разновидностей) БЕЗ приведения типов. В модуле нет ни одного
// литерального списка монстров/разновидностей/локаций и ни одного игрового числа
// (AC-5); реестр инжектится параметром (ADR-0009 Key Interfaces «чистая инъекция
// reg» — детерминированные тесты альтернативных таблиц без патчей импорта).
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine; DOM/Storage/сети/сторонних библиотек/часов/Math.random нет
// (сканер изоляции ADR-0001 проверяет файл). Функция чистая: входной RngState не
// мутируется, мировой поток продвигается ровно на три розыгрыша; поток бросков
// игрока (playerRolls) не затрагивается (ADR-0006).
//
// Миграция маршрута — run-floors-enemies story-002 (выполнена): каркасный pre-roll
// `nextInt(world, dice_count)` из core/run.ts УДАЛЁН, его позицию в мировом потоке
// заняли реальные розыгрыши A2/A3; наполнение MapNode даёт стадия A
// (run/generate.ts), вызывающая этот модуль один раз на боевой узел (один вызов =
// один узел = ровно 3 розыгрыша A2). Типы схемы `EnemyContent`/`EnemySlot`
// перенесены в core/state.ts (ADR-0009 §1) и ре-экспортируются здесь — публичный
// контракт модуля story-001 сохранён, второй копии полей нет.

import { nextInt } from '../core/rng-draws';
import type { DrawResult } from '../core/rng-draws';
import type { RngState } from '../core/rng';
import type { EnemyContent, EnemySlot, EnemyState } from '../core/state';
import type { Registry } from '../data/registry';

export type { EnemyContent, EnemySlot } from '../core/state';

/** Результат генерации узла: контент, снимок врага и продвинутый мировой поток. */
export interface GeneratedEnemy {
  /** Содержимое узла (ADR-0009 §1) — ложится в скелет `content.enemy`. */
  readonly content: EnemyContent;
  /** Снимок врага для начала боя (ADR-0009 §4): hp = maxHp, без розыгрышей. */
  readonly enemy: EnemyState;
  /** Мировой поток после ровно трёх розыгрышей (вход не мутирован). */
  readonly world: RngState;
}

/** Запись `generation.tables.enemy_variant_modifiers` (§8.3). */
type VariantModifier = Registry['generation']['tables']['enemy_variant_modifiers'][number];

/**
 * Guard непустого пула (ADR-0009 §2) — общий для всей стадии A: перед КАЖДЫМ
 * nextInt размер пула пересчитывается и обязан быть непустым; при длине 0 розыгрыш
 * НЕ выполняется, а модуль падает loudly с русской причиной — вместо запрещённого
 * `nextInt(bound=0)` (контракт ADR-0006 «bound ≥ 1»). Пустой массив не эмитирует
 * и генератор (ADR-0008 первая линия); это вторая, продуктовая. Экспортируется
 * для A3 (run/generate.ts: пул типов ивента) — второго варианта guard нет.
 */
export function drawIndex(world: RngState, pool: readonly unknown[], poolName: string): DrawResult {
  if (pool.length === 0) {
    throw new Error(
      `Пустой пул реестра '${poolName}' (RULES.md §8.2–§8.4): розыгрыш nextInt запрещён (ADR-0009)`,
    );
  }
  return nextInt(world, pool.length);
}

/**
 * Итоговый maxHp узла: hp0 × hp_multiply и, при hp_divide_by_floor, ÷ номер
 * текущего этажа (делитель — этаж узла 1..5 из каркаса §8.1, не функция
 * округления). Разновидности без записи в таблице (Пылающий/Замороженный/
 * Шипастый/Призрачный) maxHp не меняют: их эффекты относятся к боевой фазе
 * (run-floors-enemies story-005) и в контент узла не входят.
 */
function modifiedHp(baseHp: number, floor: number, modifier: VariantModifier | undefined): number {
  if (modifier === undefined) return baseHp;
  const multiplied = baseHp * modifier.hp_multiply;
  return modifier.hp_divide_by_floor ? multiplied / floor : multiplied;
}

/**
 * Генерирует содержимое ОДНОГО боевого узла: монстра, разновидность, локацию и
 * итоговые maxHp/diceCount. Чистая функция `(world, floor, slot, reg)`: одинаковые
 * входной поток, позиция и реестр дают идентичный результат без побочных
 * эффектов; продвигает только мировой поток (3 × nextInt, порядок A2), никогда не
 * поток бросков игрока (ADR-0006).
 *
 * Вызывается генерацией забега (ADR-0009 стадия A) в каноническом порядке обхода:
 * этажи 1→5, внутри этажа узлы слева направо. «Просмотр» узла генерации не
 * вызывает — содержимое создаётся один pass при INIT_RUN (§8.1), поэтому смена
 * порядка просмотра не меняет выборки (AC-4).
 *
 * @throws Error с русской причиной, если этаж не входит в ключи `enemy_slots`
 * (§8.2) или хотя бы один из трёх пулов пуст; розыгрышей при отказе нет.
 */
export function generateEnemy(
  world: RngState,
  floor: number,
  slot: EnemySlot,
  reg: Registry,
): GeneratedEnemy {
  // Позиционные входы проверяются ДО розыгрышей: отказ не двигает поток.
  const floors = Object.keys(reg.tables.enemy_slots).map(Number);
  if (!floors.includes(floor)) {
    throw new Error(
      `Этаж ${String(floor)} вне таблицы enemy_slots (§8.2): боевой узел не из каркаса §8.1`,
    );
  }
  const pools = reg.generation.pools;
  const monsters = pools.monsters;
  const variants = pools.enemy_variants;
  const locations = pools.locations;

  // A2: три независимых розыгрыша мирового потока, порядок фиксирован ADR-0009.
  const monsterDraw = drawIndex(world, monsters, 'generation.pools.monsters');
  const variantDraw = drawIndex(monsterDraw.stream, variants, 'generation.pools.enemy_variants');
  const locationDraw = drawIndex(variantDraw.stream, locations, 'generation.pools.locations');

  const monster = monsters[monsterDraw.value];
  const variant = variants[variantDraw.value];
  const location = locations[locationDraw.value];
  const slotRow = reg.tables.enemy_slots[floor][slot];
  const modifier = reg.generation.tables.enemy_variant_modifiers.find(
    (entry) => entry.id === variant.id,
  );
  const maxHp = modifiedHp(slotRow.hp, floor, modifier);
  const content: EnemyContent = {
    monster: monster.id,
    variant: variant.id,
    location: location.id,
    maxHp,
    diceCount: slotRow.dice,
  };
  return {
    content,
    // Враг создаётся полным: hp = maxHp (RULES.md §8.2; начало боя — ADR-0009 §4,
    // розыгрышей не требует). Поля перечислены явно: location в EnemyState нет,
    // она остаётся в контенте узла (ADR-0009 §1).
    enemy: {
      monster: content.monster,
      variant: content.variant,
      hp: maxHp,
      maxHp,
      diceCount: content.diceCount,
    },
    world: locationDraw.stream,
  };
}
