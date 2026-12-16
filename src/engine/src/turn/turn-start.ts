// Начало хода §3.1 — оркестрация turn-machine (story-003 эпика turn-machine;
// TR-turn-machine-003, ADR-0002/0006). Канон: design/RULES.md §3.1 (шаги
// 1 эффект локации → 2 восполнение руки E1 → 3 выбор костей), §3.8 (ход по
// кругу, мёртвые пропускаются), §5 (смерть одного выбивает из инициативы,
// забег продолжается; полная гибель — экран поражения R7/§5.4), §8.4 (урон
// локации в начале каждого своего хода).
//
// Инварианты:
// - Эффекты локаций (Вулкан/Айсберг/Болото/Проклятый дом) и д6 урона —
//   Feature run.locationEffects (architecture.md Phase 4, OUT OF SCOPE здесь):
//   контракт потребления — опциональный параметр locationEffect {rawDamage};
//   величина already вычислена вызывающим из МИРОВОГО RNG (ADR-0006) до входа
//   в оркестрацию, поэтому сам enter_turn не двигает ни один поток: тот же
//   (state, effect) → тот же результат (replay, AC-5). Локация читается из
//   battle.location для контекста журнала.
// - Порядок шагов неизменен: урон локации (шаг 1) ДО восполнения (шаг 2) и ДО
//   выбора костей (шаг 3); политика броска вычисляется по состоянию ПОСЛЕ
//   восполнения — единый источник состава rollPolicy (control-manifest: второй
//   классификации в движке нет).
// - R7: погибший на шаге 1 активный персонаж удаляется из инициативы и СВОЙ
//   ХОД НЕ ПРОДОЛЖАЕТ; ход переходит следующему живому (§3.8). Гибель одного
//   не очищает забег (§5); полная гибель партии → фаза 'lost' (сброс забега
//   выполняется только NEW_RUN, §5.4). Полная цепочка конца хода (§3.7 шаг 5) —
//   story-009; смерть от иных источников — тоже она.
// - E1: восполнение выполняется в начале хода ЛЮБОГО игрока (не только владельца
//   выведенного кубика); до восполнения рука усечена, обязательства/комбинации
//   по фактическому числу костей (§3.1 п.2 — rollPolicy/scoreRoll читают стол).
//   Выведенный слот на неполном столе восполняется ОБЫЧНЫМ кубиком владельца
//   хода; на пустом/«сброшенном» столе (после RECORD остаются только Каменные)
//   усечения в столе нет — полную руку материализует ENTER_FACES/ROLL (reducer,
//   story-008), восполнение здесь не вводит лишних костей.
// - Иммутабельность: входной state не мутируется; новые значения только на
//   затронутых ветках (party / table / initiative / active / phase / journal),
//   остальные ссылки структурно разделяются; rng в выходе — тот же объект
//   (эффект уже отражён в переданном состоянии).
// - Числа data-driven (ADR-0008): размер руки — registry.constants.dice_count;
//   домен граней — keys tables.combo_scores.set; зачётность — isScoringFace
//   (registry.tables.single_face_scores); новых игровых литералов модуль не
//   вводит.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только
// соседних модулей engine (core/state, core/policy, core/journal,
// damage/apply-incoming-damage, data/registry); DOM/Storage/сети/Math.random/
// времени нет. Internal (ADR-0002): не экспортируется из публичного index
// пакета — вызывается reducer-цепочкой начала/конца хода (story-009), не app.

import { appendEvent } from '../core/journal';
import { rollPolicy } from '../core/policy';
import type { RollPolicy } from '../core/policy';
import { isScoringFace } from '../core/state';
import type { CharacterId, DieId, DieInstance, Face, RunState } from '../core/state';
import { applyIncomingDamage } from '../damage/apply-incoming-damage';
import { registry } from '../data/registry';

/**
 * Эффект локации на шаге 1 §3.1 — контракт Feature run.locationEffects
 * (architecture.md Phase 4). rawDamage — базовый урон (д6 Вулкана/Айсберга уже
 * извлечён вызывающим из МИРОВОГО потока, ADR-0006); прочие стороны эффектов
 * (−1 счётчик Ледяным на столе, затопление Болота) Feature run выполняет над
 * состоянием ДО передачи сюда — оркестрация сохраняет переданный стол.
 */
export interface LocationEffect {
  readonly rawDamage: number;
}

/** Параметры enterTurn: эффект локации опционален (Полянка/вне боя — null/нет). */
export interface EnterTurnOptions {
  readonly locationEffect?: LocationEffect | null;
}

/** Результат начала хода: состояние после шагов 1–3 и наблюдаемые следы. */
export interface TurnStartResult {
  /** Состояние после шага 1–2 (и после R7-продвижения), готовое к броску. */
  readonly state: RunState;
  /** Фактический урон локации активному после Кетамина (0 — эффекта не было). */
  readonly dealt: number;
  /** Идентификаторы восполненных обычными кубиками слотов (E1, шаг 2). */
  readonly refilled: readonly DieId[];
  /** Шаг 3: состав броска/обязательства — rollPolicy по финальному состоянию. */
  readonly policy: RollPolicy;
  /** Гибель активного на шаге 1 (R7): id погибшего, null — выжил. */
  readonly died: CharacterId | null;
  /** R7 с продвижением: true — погибший свой ход НЕ продолжил, активен другой. */
  readonly advanced: boolean;
  /** Полная гибель партии на шаге 1: true — фаза 'lost' (§5.4). */
  readonly lost: boolean;
}

/** Размер полной руки — реестр dice_count (ADR-0008); рука может быть усечена (E1). */
const DICE_COUNT = registry.constants.dice_count;

/**
 * Домен граней д6 data-driven из реестра (keys tables.combo_scores.set —
 * та же конвенция, что D6_FACES в core/reducer.ts и scoring/score-roll.ts).
 */
const D6_FACES: readonly Face[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);

/**
 * Грань восполняемого кубика: первая незачётная грань домена (зачётность —
 * предикат isScoringFace по реестру, §1). Свежий кубик НЕ был в броске и не
 * должен приносить очки: незачётная грань включает его в requiredDice текущего
 * хода (шаг 3) и в покрытие ENTER_FACES. Фолбэк на первую грань домена
 * недостижим при каноне 1/5 (зачётных ровно две).
 */
const REFILL_FACE: Face = D6_FACES.find((face) => !isScoringFace(face)) ?? D6_FACES[0];

/** Жив ли персонаж партии (hp ≤ 0 — мёртв, Q12 без клампинга, §5). */
function isAlive(state: RunState, id: CharacterId): boolean {
  const character = state.party.find((c) => c.id === id);
  return character !== undefined && character.hp > 0;
}

/**
 * Первый живой в порядке инициативы, начиная с индекса fromIndex (по кругу;
 * мёртвые пропускаются, §3.8). Пустой порядок/нет живых — null (проверка
 * гибели партии — ответственность вызывающего).
 */
function nextAliveFrom(
  state: RunState,
  order: readonly CharacterId[],
  fromIndex: number,
): CharacterId | null {
  if (order.length === 0) return null;
  const start = ((fromIndex % order.length) + order.length) % order.length;
  for (let i = 0; i < order.length; i++) {
    const candidate = order[(start + i) % order.length];
    if (candidate !== undefined && isAlive(state, candidate)) return candidate;
  }
  return null;
}

/**
 * Шаг 2 §3.1 — восполнение руки (E1; контракт Feature dice-types, здесь
 * функция по table-представлению выведенных слотов: RunState не несёт
   отдельного инвентаря рук, кубики — экземпляры стола с владельцем).
 *
 * Правила (RULES.md §3.1 п.2, §8.4, §12):
 * - слот занимает кубик, НЕ затопленный (затопленный «не занимает слот» и
 *   подлежит восполнению как выведенный) и НЕ временный (Дротик — ситуативная
 *   кость, не слот руки);
 * - Каменный слот занимает до конца боя (§12, E2: слот/грань сохраняются при
 *   RECORD-сбросе) и восстановлению обычным кубиком не подлежит;
 * - восполняются недостающие слоты (dice_count − занятые), кубик — обычный д6
 *   владельца хода (state.active) с незачётной гранью REFILL_FACE — начальный
 *   placeholder «не в броске», покрывается ENTER_FACES этого хода;
 * - пустой или «сброшенный» стол (живых костей нет — только Каменные после
 *   RECORD): бросается полная виртуальная рука hand-N (материализация
 *   reducer'ом), усечения в столе не представлен — восполнение no-op;
 * - детерминировано: идентификаторы `refill-<длина стола + k>`, грань/тип —
 *   реестр-производные; RNG не потребляется (AC-5).
 *
 * Вход не мутируется; журнал не пополняется (событие HAND_REFILL пишет
 * enterTurn — оркестратор хода).
 */
export function refillHand(state: RunState): {
  readonly state: RunState;
  readonly refilled: readonly DieId[];
} {
  const occupied = state.table.filter((d) => !d.flooded && !d.temporary);
  const live = occupied.filter((d) => d.type !== 'stone');
  if (live.length === 0) return { state, refilled: [] };
  const missing = DICE_COUNT - occupied.length;
  if (missing <= 0) return { state, refilled: [] };
  const added: DieInstance[] = [];
  const refilled: DieId[] = [];
  for (let i = 0; i < missing; i++) {
    const id: DieId = `refill-${state.table.length + i}`;
    refilled.push(id);
    added.push({
      id,
      face: REFILL_FACE,
      type: 'normal',
      owner: state.active,
      enchant: null,
      enchantOwner: null,
      iceCounter: 0,
      flooded: false,
      temporary: false,
    });
  }
  return { state: { ...state, table: [...state.table, ...added] }, refilled };
}

/**
 * Продвижение хода §3.7 шаг 7 / §3.8 (story-011): очередь Кофе (E17) старшая —
 * первый ЖИВОЙ элемент coffeeQueue получает дополнительный ход СРАЗУ после
 * текущего (FIFO: голова раньше хвоста, Кофе стакается — несколько записей дают
 * несколько подрядных ходов; инициатива не вращается, пока очередь непуста,
 * поэтому враг между текущим и дополнительным ходом не ходит). Мёртвые записи
 * очереди выбывают (R7, hp≤0 не воскрешаются); живых записей нет — очередь
 * очищается и ход идёт по кругу. Иначе — следующий живой по инициативе, мёртвые
 * пропущены (§3.8). Фаза/стол/банк/партия не изменяются; проверка гибели партии
 * — enterTurn/story-009 (живых нет — состояние без изменений). Активный не найден
 * в инициативе — обход с начала. TURN_PASS журналируется только при фактической
 * смене активного, COFFEE_TURN — при потреблении записи Кофе.
 */
export function advanceTurn(state: RunState): RunState {
  let current = state;
  const queue = current.coffeeQueue;
  if (queue.length !== 0) {
    const take = queue.findIndex((id) => isAlive(current, id));
    if (take >= 0) {
      const next = queue[take] as CharacterId;
      const remaining = queue.slice(take + 1);
      return {
        ...current,
        coffeeQueue: remaining,
        active: next,
        journal: appendEvent(current.journal, {
          type: 'COFFEE_TURN',
          text: 'Кофе (E17): дополнительный ход начинается сразу после текущего, враг между ходами не ходит',
          params: { character: next, queueRemaining: remaining.length },
        }),
      };
    }
    current = { ...current, coffeeQueue: [] };
  }
  const start = current.initiative.indexOf(current.active);
  const next = nextAliveFrom(current, current.initiative, start + 1);
  if (next === null || next === current.active) return current;
  return {
    ...current,
    active: next,
    journal: appendEvent(current.journal, {
      type: 'TURN_PASS',
      text: 'Ход переходит следующему живому персонажу',
      params: { from: current.active, to: next },
    }),
  };
}

/**
 * Начало хода §3.1 (шаги 1→2→3) с R7-обработкой гибели активного на шаге 1.
 *
 * 1. Эффект локации (контракт Feature run.locationEffects, параметр
 *    locationEffect): урон активному через applyIncomingDamage (сырое значение
 *    д6 — мировой RNG вызывающего, ADR-0006; Кетамин/самоурон — контракт
 *    damage-order-007). Локация — контекст боя battle.location.
 * 2. R7 (§5/§3.8): hp активного ≤ 0 после шага 1 → погибший удаляется из
 *    инициативы, СВОЙ ход не продолжается (восполнение/бросок мёртвому не
 *    выполняются); живой партией — активный продвигается к следующему живому,
 *    шаги 2–3 продолжаются для нового владельца хода (его ход начался
 *    продвинутым, §3.1/§3.8; д6 локации на ЕГО ход извлекает вызывающий).
 *    Живых нет → фаза 'lost' (шаги 2–3 пропускаются; обнуление забега —
 *    NEW_RUN, §5.4). Гибель одного забег не очищает (§5).
 * 3. Восполнение руки (E1, refillHand) — в начале хода ЛЮБОГО игрока.
 * 4. Выбор костей (шаг 3 §3.1) — rollPolicy по финальному состоянию: пустой/
 *    сброшенный стол → вся рука (hand-N по dice_count), иначе незачётные кости
 *    стола; Каменный/затопленные в состав не входят никогда (E2/§8.4).
 *
 * Чистота: вход не мутируется; rng в выходе структурно тот же (модуль не
 * извлекает случайность — единственная скрытая недетерминированность
 * исключена); повторный вызов с теми же (state, options) даёт равный результат
 * и равный хеш журнала (replay/AC-5). Фаза/легальность входа гарантирует
 * вызывающая цепочка (состояние начала хода phase 'roll'; полная увязка с
 * endTurnChain — story-009).
 */
export function enterTurn(state: RunState, options: EnterTurnOptions = {}): TurnStartResult {
  const effect = options.locationEffect ?? null;
  let current = state;
  let dealt = 0;

  // Шаг 1 §3.1: эффект локации на активного (world RNG — у вызывающего).
  if (effect !== null) {
    const applied = applyIncomingDamage(current, current.active, effect.rawDamage);
    dealt = applied.dealt;
    const location = current.battle === null ? '' : current.battle.location;
    current = {
      ...applied.state,
      journal: appendEvent(applied.state.journal, {
        type: 'LOCATION_DAMAGE',
        text: 'Эффект локации нанёс урон активному персонажу',
        params: {
          location,
          target: current.active,
          raw: effect.rawDamage,
          dealt,
        },
      }),
    };
  }

  // R7 (§5/§3.8): гибель активного на шаге 1 — выбывание из инициативы,
  // ход не продолжается, переходит следующему живому; все мертвы → 'lost'.
  let died: CharacterId | null = null;
  let advanced = false;
  const activeCharacter = current.party.find((c) => c.id === current.active);
  if (activeCharacter !== undefined && activeCharacter.hp <= 0) {
    died = activeCharacter.id;
    const deadIndex = current.initiative.indexOf(died);
    const remaining = current.initiative.filter((id) => id !== died);
    current = {
      ...current,
      initiative: remaining,
      journal: appendEvent(current.journal, {
        type: 'CHARACTER_DEATH',
        text: 'Персонаж погиб от эффекта локации и выбывает из инициативы',
        params: { character: died, cause: 'location' },
      }),
    };
    const survivorsExist = current.party.some((c) => c.hp > 0);
    if (!survivorsExist) {
      // Полная гибель партии (§5.4): экран поражения; обнуление — NEW_RUN.
      current = {
        ...current,
        phase: 'lost',
        journal: appendEvent(current.journal, {
          type: 'RUN_LOST',
          text: 'Партия погибла полностью — забег обнуляется',
          params: { lost: true },
        }),
      };
      return {
        state: current,
        dealt,
        refilled: [],
        policy: rollPolicy(current),
        died,
        advanced: false,
        lost: true,
      };
    }
    // Продвижение к следующему живому после позиции погибшего (свой ход
    // не продолжается; мёртвые остальные пропускаются, §3.8).
    const next = nextAliveFrom(current, remaining, deadIndex);
    if (next !== null) {
      const from = died;
      current = {
        ...current,
        active: next,
        journal: appendEvent(current.journal, {
          type: 'TURN_PASS',
          text: 'Ход переходит следующему живому персонажу',
          params: { from, to: next, cause: 'r7' },
        }),
      };
      advanced = true;
    }
  }

  // Шаг 2 §3.1 (E1): восполнение выведенных слотов в начале хода ЛЮБОГО
  // игрока — обычными кубиками владельца хода.
  const refill = refillHand(current);
  current = refill.state;
  if (refill.refilled.length !== 0) {
    current = {
      ...current,
      journal: appendEvent(current.journal, {
        type: 'HAND_REFILL',
        text: 'Восполнение руки: выведенные слоты заменены обычными кубиками',
        params: {
          owner: current.active,
          count: refill.refilled.length,
          dice: refill.refilled.join(','),
        },
      }),
    };
  }

  // Шаг 3 §3.1: выбор костей — единый источник состава rollPolicy по
  // состоянию ПОСЛЕ шагов 1–2 (стол пуст/сброшен → рука, иначе незачётные).
  const policy = rollPolicy(current);
  return { state: current, dealt, refilled: refill.refilled, policy, died, advanced, lost: false };
}
