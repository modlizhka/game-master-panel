// Оценка одного завершённого броска — scoreRoll (RULES.md §1, TR-dice-scoring-002/004/010;
// story-001 эпика dice-scoring). Источник алгоритма — канон design/RULES.md §1
// («Оценка броска», алгоритм максимальной суммы); architecture.md Phase 4
// («scoreRoll(faces) — чистая функция от граней»). ADR-0002 (детерминизм),
// ADR-0007 (оценщик возвращает базу без множителей; умножение — только computeDamage),
// ADR-0008 (числа data-driven из Registry, локальных коэффициентов оценки нет).
//
// Инварианты:
// - Чистая функция: не мутирует вход, не читает RNG/часы/DOM; одинаковые грани →
//   идентичный сериализуемый результат (ADR-0002/0006). Начисление банка, сгорание и
//   классификация обязательств — НЕ здесь (turn-machine EVALUATE_ROLL / rollPolicy).
// - Результат сериализуем (только JSON-значения): сумма, типизированные экземпляры
//   Breakdown (переиспользуются из core/state.ts), участвующие кости и незачётный остаток.
// - Ни одна кость не входит в два экземпляра; каждая кость — ровно в одном экземпляре
//   или в остатке; сумма очков экземпляров = возвращённой сумме.
// - Зачётность — свойство грани (isScoringFace, §1), не разбивки.
// - Усечённая рука и пустой набор (E1, §3.1; story-002 dice-scoring): вход —
//   фактический массив граней, его длина может быть меньше dice_count (выведенные/
//   затопленные кубики) или 0. Стрит проверяется ТОЛЬКО при faces.length ===
//   dice_count И последовательности всех dice_count граней — при усечённой руке
//   ветвь стрита недостижима ни при каких гранях. Группы (Сет/Каре/Роял) и
//   одиночные оцениваются по фактическому набору; размеры групп адресуются
//   dice_count, не литералами. Пустой/незачётный набор → Breakdown пуст, сумма 0,
//   остаток = все кости. Оценщик НЕ классифицирует сгорание (§3.5) и Дубль (§3.3) —
//   это turn-machine (rollPolicy); здесь поставляются зачётность и незачётный
//   остаток, по которому машина хода классифицирует Дубль при любом числе костей.
// - Игровые числа не хардкодятся: размер руки — registry.constants.dice_count; домен
//   граней д6 и очки комбинаций/одиночных — registry.tables (ADR-0008). Структурные
//   размеры групп и составы стритов выводятся из домена граней и dice_count, а не
//   литералами (hardcode guard, tests/unit/engine/support/registry-hardcode-guard.ts).
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine (core/state, data/registry).

import { isScoringFace } from '../core/state';
import type { Breakdown, ComboBreakdownEntry, DieId, Face, SingleBreakdownEntry } from '../core/state';
import { registry } from '../data/registry';

/**
 * Незачётная кость остатка (§1 шаг 4): очков не даёт, но остаётся частью стола
 * (§2). Хранит идентичность кости и грань без очков — по остатку машина хода
 * классифицирует Дубль/обязательства (turn-machine rollPolicy, не оценщик).
 */
export interface LeftoverDie {
  readonly die: DieId;
  readonly face: Face;
}

/**
 * Сериализуемый результат оценки одного броска (TR-dice-scoring-002): сумма,
 * типизированные экземпляры разбивки, участвующие кости и незачётный остаток.
 * `breakdown` переиспользует Breakdown из core/state.ts (экземпляры хранятся
 * раздельно для поэкземплярной прокачки §4/§7, ADR-0007); сумма — база без
 * множителей (умножение выполняет только computeDamage).
 */
export interface ScoreRollResult {
  /** Сумма очков броска = Σ очков экземпляров (база, без множителей). */
  readonly total: number;
  /** Экземпляры комбинаций и одиночных зачётных граней (§1). */
  readonly breakdown: Breakdown;
  /** Незачётные кости, не вошедшие в экземпляры и не дающие очков (§1 шаг 4). */
  readonly leftover: readonly LeftoverDie[];
}

/**
 * Домен граней д6 data-driven из реестра (ключи tables.combo_scores.set — полный
 * набор граней §1, ADR-0008; та же конвенция, что D6_FACES в core/reducer.ts).
 * Игровые литералы граней не хардкодятся.
 */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

/** Размер полной руки — реестр dice_count (ADR-0008); рука может быть усечена (E1). */
const DICE_COUNT = registry.constants.dice_count;

/**
 * Составы стритов выводятся из домена граней и dice_count, а не литералами (§1):
 * Малый стрит — первые dice_count граней домена (1..5), Большой — последние
 * dice_count граней (2..6). Стрит возможен только при участии всех dice_count костей.
 */
const SMALL_STRAIGHT_FACES: readonly number[] = D6_FACES.slice(0, DICE_COUNT);
const BIG_STRAIGHT_FACES: readonly number[] = D6_FACES.slice(D6_FACES.length - DICE_COUNT);

/**
 * Групповые комбинации по убыванию размера (§1): Роял > Каре > Сет. Требуемый
 * размер GROUP_COMBOS[k] = dice_count - k (Роял = dice_count, Каре = dice_count-1,
 * Сет = dice_count-2); размеры выводятся из dice_count, не литералами (ADR-0008).
 */
const GROUP_COMBOS = ['royal', 'quad', 'set'] as const;
type GroupCombo = (typeof GROUP_COMBOS)[number];

/** Позиционный идентификатор кости броска (вход — грани, идентичность по индексу). */
function dieId(index: number): DieId {
  return `die-${index}`;
}

/** Равенство наборов граней (массивы уже отсортированы по возрастанию). */
function sameFaces(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Оценивает один завершённый бросок по алгоритму максимальной суммы §1:
 * 1. все dice_count костей образуют стрит → берётся стрит, ничего больше;
 * 2. иначе самая большая группа одинаковых граней (Роял/Каре/Сет по размеру),
 *    кости изымаются; второго Сета в броске из dice_count костей быть не может;
 * 3. оставшиеся кости — одиночные зачётные грани (isScoringFace);
 * 4. незачётный остаток очков не даёт.
 *
 * Чистая функция от граней: не мутирует вход, не читает RNG/часы; детерминированный
 * канонический приоритет при равенстве (стрит > группа максимального размера >
 * одиночные). Очки — registry.tables.combo_scores/single_face_scores; локальных
 * коэффициентов нет. Начисление банка — turn-machine EVALUATE_ROLL, не здесь.
 *
 * E1 (усечённая рука/пустой набор, story-002): вход — фактический массив граней
 * (длина ≤ dice_count, может быть 0). Стрит — только при faces.length ===
 * dice_count И последовательности всех dice_count граней; при <dice_count ветвь
 * стрита недостижима. Группы и одиночные оцениваются по фактическому набору.
 * Пустой/незачётный набор → пустая разбивка, сумма 0, остаток = все кости;
 * сгорание/Дубль классифицирует turn-machine (rollPolicy), не оценщик.
 */
export function scoreRoll(faces: readonly Face[]): ScoreRollResult {
  // Шаг 1: стрит только при участии всех dice_count костей, образующих последовательность.
  if (faces.length === DICE_COUNT) {
    const sorted = [...faces].sort((a, b) => a - b);
    const straight = sameFaces(sorted, SMALL_STRAIGHT_FACES)
      ? 'small_straight'
      : sameFaces(sorted, BIG_STRAIGHT_FACES)
        ? 'big_straight'
        : null;
    if (straight !== null) {
      const dice = faces.map((_, i) => dieId(i));
      const entry: ComboBreakdownEntry = {
        kind: 'combo',
        combo: straight,
        dice,
        score: registry.tables.combo_scores[straight],
      };
      return { total: entry.score, breakdown: [entry], leftover: [] };
    }
  }

  // Группировка индексов костей по грани (O(кости), без числовых литералов).
  const indicesByFace = new Map<Face, number[]>();
  for (let i = 0; i < faces.length; i++) {
    const face = faces[i];
    const bucket = indicesByFace.get(face);
    if (bucket === undefined) indicesByFace.set(face, [i]);
    else bucket.push(i);
  }

  // Шаг 2: самая большая группа одинаковых граней; при равенстве размера — первая
  // встреченная грань (детерминированно). Группа ≥3 единственна в броске из dice_count.
  let groupFace: Face | null = null;
  let groupIndices: readonly number[] = [];
  let bestCount = 0;
  for (const [face, indices] of indicesByFace) {
    if (indices.length > bestCount) {
      bestCount = indices.length;
      groupFace = face;
      groupIndices = indices;
    }
  }

  // Классификация размера группы: dice_count - k === bestCount → GROUP_COMBOS[k].
  // Размеры ниже Сета (bestCount < dice_count - (GROUP_COMBOS.length - 1)) группы не дают.
  let groupCombo: GroupCombo | null = null;
  if (groupFace !== null) {
    for (let k = 0; k < GROUP_COMBOS.length; k++) {
      if (DICE_COUNT - k === bestCount) {
        groupCombo = GROUP_COMBOS[k];
        break;
      }
    }
  }

  const breakdown: (ComboBreakdownEntry | SingleBreakdownEntry)[] = [];
  const leftover: LeftoverDie[] = [];
  let total = 0;

  if (groupCombo !== null && groupFace !== null) {
    const entry: ComboBreakdownEntry = {
      kind: 'combo',
      combo: groupCombo,
      dice: groupIndices.map(dieId),
      score: registry.tables.combo_scores[groupCombo][groupFace],
    };
    breakdown.push(entry);
    total += entry.score;
  }

  // Шаги 3–4: кости вне группы — одиночные зачётные или незачётный остаток.
  const inGroup = new Set<DieId>(groupCombo === null ? [] : groupIndices.map(dieId));
  for (let i = 0; i < faces.length; i++) {
    const id = dieId(i);
    if (inGroup.has(id)) continue;
    const face = faces[i];
    if (isScoringFace(face)) {
      const entry: SingleBreakdownEntry = {
        kind: 'single',
        face,
        die: id,
        score: registry.tables.single_face_scores[face],
      };
      breakdown.push(entry);
      total += entry.score;
    } else {
      leftover.push({ die: id, face });
    }
  }

  return { total, breakdown, leftover };
}
