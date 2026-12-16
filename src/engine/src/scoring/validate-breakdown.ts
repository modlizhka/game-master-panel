// Предикат легальности разбивки для GM_OVERRIDE — validateBreakdown (RULES.md §1,
// TR-dice-scoring-006/007; story-003 эпика dice-scoring). Источник — канон
// design/RULES.md §1 («Оверрайд ГМа»: допустимы любые канонические разбивки тех же
// граней) и GDD dice-scoring (предикат: каждая зачётная грань покрыта ровно одним
// экземпляром; экземпляр удовлетворяет условиям типа; незачётные не входят в
// одиночные экземпляры; двойное использование кости запрещено). ADR-0002
// (детерминизм/чистота), ADR-0008 (числа data-driven из Registry).
//
// Контракт идентичности костей: вход — массив граней ОДНОГО завершённого броска;
// кость адресуется позиционным идентификатором `die-N` (N — индекс в faces), та же
// конвенция, что scoreRoll (core/reducer при вызове отображает идентификаторы стола
// в позиционные). Разбивка ссылается на кости броска, не на произвольные id.
//
// Инварианты:
// - Чистая функция: не мутирует вход, не читает RNG/часы/DOM; одинаковые
//   (faces, b) → одинаковый boolean (ADR-0002). Сложность O(кости + экземпляры).
// - Каждая кость броска входит не более чем в один экземпляр (двойное использование
//   запрещено); ссылка на кость вне броска нелегальна.
// - Каждая зачётная грань (isScoringFace, 1/5) покрыта РОВНО одним экземпляром
//   (одиночным или в составе комбинации); незачётная кость может не входить ни в
//   один экземпляр (остаток).
// - Одиночный экземпляр — только зачётная грань, совпадающая с фактической гранью
//   кости, очки = registry.tables.single_face_scores[грань]. Незачётная грань
//   одиночным экземпляром не адресуется («незачётные в экземпляры не входят»).
// - Комбинация удовлетворяет условиям типа §1: Сет/Каре/Роял — группа одинаковых
//   граней соответствующего размера (размеры выводятся из dice_count); стрит —
//   только при участии всех dice_count костей и точном составе (Малый/Большой).
//   Незачётные грани могут образовывать комбинацию (напр. Сет двоек — канон §1);
//   очки комбинации = registry.tables.combo_scores по типу и грани/составу.
// - Игровые числа не хардкодятся: dice_count, домен граней, очки — реестр
//   (ADR-0008); размеры групп/составы стритов выводятся, не литералы.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine (core/state, data/registry).

import { isScoringFace } from '../core/state';
import type { Breakdown, DieId, Face } from '../core/state';
import { registry } from '../data/registry';

/** Размер полной руки — реестр dice_count (ADR-0008); рука может быть усечена (E1). */
const DICE_COUNT = registry.constants.dice_count;

/**
 * Домен граней д6 data-driven из реестра (ключи tables.combo_scores.set — полный
 * набор граней §1; та же конвенция, что score-roll.ts/reducer.ts).
 */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

/**
 * Составы стритов выводятся из домена граней и dice_count (§1): Малый — первые
 * dice_count граней домена (1..5), Большой — последние dice_count граней (2..6).
 */
const SMALL_STRAIGHT_FACES: readonly number[] = D6_FACES.slice(0, DICE_COUNT);
const BIG_STRAIGHT_FACES: readonly number[] = D6_FACES.slice(D6_FACES.length - DICE_COUNT);

/** Превышение длины домена граней над dice_count (д6: домен = dice_count+1 → 1). */
const DOMAIN_EXTRA = D6_FACES.length - DICE_COUNT;

/**
 * Требуемые размеры групповых комбинаций (§1): Роял = dice_count, Каре =
 * dice_count-1, Сет = dice_count-2. Размеры выводятся из dice_count и DOMAIN_EXTRA,
 * не числовыми литералами (hardcode guard, ADR-0008).
 */
const GROUP_SIZE: Readonly<Record<'royal' | 'quad' | 'set', number>> = {
  royal: DICE_COUNT,
  quad: DICE_COUNT - DOMAIN_EXTRA,
  set: DICE_COUNT - DOMAIN_EXTRA - DOMAIN_EXTRA,
};

/** Индекс кости из позиционного идентификатора die-N; null для чужого формата. */
function dieIndex(id: DieId, count: number): number | null {
  const prefix = 'die-';
  if (!id.startsWith(prefix)) return null;
  const n = Number(id.slice(prefix.length));
  if (!Number.isInteger(n) || n < 0 || n >= count) return null;
  return n;
}

/** Равенство отсортированных наборов граней (состав стрита). */
function sameSortedFaces(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Предикат легальности разбивки `b` для броска с гранями `faces` (RULES.md §1,
 * GM_OVERRIDE). Возвращает true, если разбивка канонически допустима для этих
 * граней, иначе false. Чистая функция (не мутирует вход, не читает RNG/часы);
 * одинаковые входы → одинаковый результат. Начисление банка/оценка — не здесь.
 *
 * Правила (GDD dice-scoring + §1):
 * - кости адресуются позиционно die-N (N — индекс в faces); ссылка вне броска или
 *   двойное использование кости → false;
 * - каждая зачётная грань (1/5) покрыта ровно одним экземпляром; незачётная может
 *   остаться вне экземпляров (остаток);
 * - одиночный экземпляр — зачётная грань, совпадающая с гранью кости, очки реестра;
 * - комбинация — группа одинаковых граней размера типа (Сет/Каре/Роял) либо стрит
 *   всем составом dice_count; очки реестра по типу и грани/составу.
 */
export function validateBreakdown(faces: readonly Face[], b: Breakdown): boolean {
  const count = faces.length;
  const used = new Array<boolean>(count).fill(false);
  const covered = new Array<boolean>(count).fill(false);

  for (const entry of b) {
    if (entry.kind === 'single') {
      const idx = dieIndex(entry.die, count);
      if (idx === null || used[idx]) return false;
      const face = faces[idx];
      // Одиночный экземпляр — только зачётная грань, совпадающая с фактической.
      if (!isScoringFace(entry.face) || entry.face !== face) return false;
      if (entry.score !== registry.tables.single_face_scores[entry.face]) return false;
      used[idx] = true;
      covered[idx] = true;
      continue;
    }

    // Комбинация: собираем индексы костей, проверяем отсутствие двойного использования.
    const indices: number[] = [];
    for (const id of entry.dice) {
      const idx = dieIndex(id, count);
      if (idx === null || used[idx]) return false;
      indices.push(idx);
    }
    const entryFaces = indices.map((i) => faces[i]);

    if (entry.combo === 'small_straight' || entry.combo === 'big_straight') {
      // Стрит — только при участии всех dice_count костей и точном составе (§1).
      if (count !== DICE_COUNT || indices.length !== DICE_COUNT) return false;
      const sorted = [...entryFaces].sort((x, y) => x - y);
      const expected = entry.combo === 'small_straight' ? SMALL_STRAIGHT_FACES : BIG_STRAIGHT_FACES;
      if (!sameSortedFaces(sorted, expected)) return false;
      if (entry.score !== registry.tables.combo_scores[entry.combo]) return false;
    } else if (entry.combo === 'set' || entry.combo === 'quad' || entry.combo === 'royal') {
      // Сет/Каре/Роял — группа одинаковых граней соответствующего размера (§1).
      if (indices.length !== GROUP_SIZE[entry.combo]) return false;
      const face = entryFaces[0];
      if (!entryFaces.every((f) => f === face)) return false;
      if (entry.score !== registry.tables.combo_scores[entry.combo][face]) return false;
    } else {
      // Иной тип (одиночные шкалы ones/fives не являются комбинациями §1) — нелегально.
      return false;
    }

    for (const idx of indices) {
      used[idx] = true;
      covered[idx] = true;
    }
  }

  // Каждая зачётная грань покрыта ровно одним экземпляром (used исключает дубли).
  for (let i = 0; i < count; i++) {
    if (isScoringFace(faces[i]) && !covered[i]) return false;
  }
  return true;
}