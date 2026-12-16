// Каркас policy — чистые предикаты движка (ADR-0002, ревизия 2026-11-16:
// rollPolicy принимает ВЕСЬ RunState; story-007 эпика foundation-engine-core).
// Источник сигнатур — architecture.md Phase 4 («Публичные функции движка»):
// rollPolicy(state)/legalActions(state)/suggestions(state). Канон — design/RULES.md
// (§1 атомарный ввод, §3.1 состав броска, §8.4 локации, §10 артефакты, §12
// Каменный/затопление).
//
// Контракт:
// - Все три функции чистые: одинаковый state → одинаковый результат; state не
//   мутируется; RNG не продвигается (policy — не действие; RNG продвигают только
//   принятые действия, ADR-0002/0006).
// - rollPolicy — ЕДИНЫЙ источник состава броска: gate покрытия ENTER_FACES
//   (story-008) сверяет ключи ввода с requiredDice; второй реализации
//   классификации набора в reducer нет и быть не должно (control-manifest).
// - legalActions — подмножество замкнутого union Action (19 типов, action.ts);
//   запрещённое действие пропуска (R1) не возвращается никогда: фаза без
//   легальных действий даёт пустой массив, не четвёртое действие точки выбора.
// - Policy читает ВЕСЬ RunState: phase/table/battle(локация, артефакты активного
//   персонажа)/active. Изменение любого из этих полей меняет выход. Таблица
//   обязательств §3.3 наполнена story-001 turn-machine (2026-11-24): классификация
//   (0 незачётных/Дубль E1 → вся рука без Каменного; 3–4 незачётных → только
//   незачётные; 1–2 без Дубля → точка выбора), предикаты recordAllowed/choicePoint
//   (Нумератор при Дубле) и состав requiredDice по обязательству. Исходы REROLL
//   §3.4 и оркестрация цикла R3 (EVALUATE_ROLL) — stories 004/005 (turn-machine);
//   гейт/предложение Часов E8 (clockRerollGate/suggestions, story-008) наполнены
//   здесь — единый источник для reducer и legalActions. Удочка E23 — Feature.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine; DOM/Storage/сети/сторонних библиотек нет.

import { ACTION_TYPES } from './action';
import type { ActionType } from './action';
import type { GameEvent } from './journal';
import { isScoringFace } from './state';
import type { CharacterId, DieId, Face, LocationId, Phase, RunState } from './state';
import { registry } from '../data/registry';
import type { ItemId } from '../data/registry';

/**
 * Состав броска — выход rollPolicy(state) (architecture.md Phase 4).
 * requiredDice — упорядоченный набор идентификаторов костей, который ОБЯЗАН
 * покрыть атомарный физический ввод ENTER_FACES (RULES.md §1: частичный ввод
 * запрещён). Gate story-008 сверяет ключи faces ровно с этим набором —
 * единственный источник допустимого состава, классификация в reducer не
 * дублируется (ADR-0002: reducer потребляет поля этого выхода).
 *
 * Правило состава (RULES.md §3.1 п.3 + §3.3, story-001 turn-machine): в фазе
 * 'roll' — каркасное правило (§3.1): стол пуст → вся доступная рука (размер
 * полной руки — registry.constants.dice_count, идентификаторы слотов `hand-N`);
 * стол непуст → незачётные кости стола (зачётность — предикат isScoringFace,
 * §1); в фазе 'choice' на непустом столе — состав переброса по обязательству
 * §3.3 (reroll-all → все кости без Каменного/затопленных, банк сохраняется
 * R3/§3.6; иначе → незачётные). Каменный (§12, E2) и затопленные (§8.4) не
 * бросаются и в покрытие не входят никогда; в распознавании Дубля их грани
 * учитываются (E2, пример `1,1,1,2,2` с Каменным на 2 → Дубль). В остальных
 * фазах набор пуст; пустой стол в 'choice' — вырожденный каркасный случай
 * без обязательств (костей на классификацию нет).
 *
 * Контекстные поля (phase/active/location/artifacts) — прочитанный ВЕСЬ
 * RunState (ADR-0002, вопрос 25): они входят в выход, поэтому изменение
 * фазы/активного персонажа/локации/артефактов меняет RollPolicy. Нумератор
 * влияет на recordAllowed (§3.3); Часы/Карандаш/Пустыня/класс — соседние
 * stories turn-machine.
 */
/**
 * Классификация обязательств §3.3 — замкнутый union (RULES.md §3.3/E1):
 * - 'reroll-all' — «Перебросить все»: 0 незачётных (все кости зачётные) ИЛИ Дубль
 *   (две незачётные с равными гранями при любом числе костей, E1); состав — вся
 *   доступная рука без Каменного/затопленных, банк сохраняется (R3/§3.6);
 * - 'reroll-unscoring' — 3–4 незачётные без Дубля: обязан перебросить их;
 * - 'choice' — точка выбора (1–2 незачётные без Дубля, §3.4) либо вырожденный
 *   каркасный случай пустого стола (костей на классификацию нет).
 */
export type Obligation = 'reroll-all' | 'reroll-unscoring' | 'choice';

export interface RollPolicy {
  /** Фаза, в которой вычислен состав (контекст всего RunState, не только стола). */
  readonly phase: Phase;
  /** Активный персонаж хода — владелец контекста броска (класс/инвентарь — Core). */
  readonly active: CharacterId;
  /** Локация текущего боя (§8.4; Пустыня скрывает грани); null — боя нет. */
  readonly location: LocationId | null;
  /** Артефакты активного персонажа (§10: Нумератор/Часы/Карандаш и др.). */
  readonly artifacts: readonly ItemId[];
  /**
   * Требуемый набор покрытия ENTER_FACES: порядок костей стола/руки. В фазе
   * 'roll' — каркасное правило §3.1 (пустой стол → рука dice_count; иначе
   * незачётные без Каменного/затопленных). В фазе 'choice' на непустом столе —
   * состав обязательного/добровольного переброса по классификации §3.3:
   * reroll-all → все кости без Каменного/затопленных; иначе → незачётные.
   * В остальных фазах и на пустом столе 'choice' — пусто.
   */
  readonly requiredDice: readonly DieId[];
  /** Классификация обязательств §3.3 по фактическому столу (E1: Дубль — при любом числе костей). */
  readonly obligation: Obligation;
  /** Дубль (E1/§3.6): ≥2 незачётных костей с равными гранями; грани Каменного/затопленных учитываются (E2, пример `1,1,1,2,2`). */
  readonly isDouble: boolean;
  /**
   * Доступность RECORD (§3.3/R1): точка выбора (1–2 незачётных без Дубля) ИЛИ
   * Дубль при Нумераторе у активного персонажа (инвентарь, §10). Нумератор
   * снимает только обязательство Дубля — остальные проверки не отменяет.
   */
  readonly recordAllowed: boolean;
  /** Точка выбора §3.4 (три действия) — истинна ровно при obligation === 'choice'. */
  readonly choicePoint: boolean;
}

/**
 * Каркасное предложение движка (architecture.md Phase 4: Удочка E23, Часы E8).
 * action — тип действия из замкнутого union, которое движок предлагает ГМу;
 * reason — русская причина предложения для панели. Поведенческое наполнение
 * (когда предлагать Удочку/Часы) — DEFERRED Core-эпик turn-machine; каркас
 * возвращает пустой список, когда предлагать нечего.
 */
export interface Suggestion {
  readonly action: ActionType;
  readonly reason: string;
}

/**
 * Фазовые окна легальности для policy — та же карта, что LEGAL_PHASES reducer
 * (story-006): инвариант «действие легально только в своей фазе»
 * (architecture.md Phase 4). LEGAL_PHASES в reducer.ts не экспортирован, а
 * карта каркаса живёт здесь; окна синхронны (тест сверяет legalActions с
 * поведением reduce по всей матрице фаза × тип). Обязательства §3.3 окна не
 * сдвигают (story-001): они гейтятся предикатами rollPolicy внутри
 * legalActions/obligationRejection reducer'а; лимиты зарядов/класс —
 * соседние stories turn-machine.
 */
const POLICY_LEGAL_PHASES: Readonly<Record<ActionType, readonly Phase[]>> = {
  INIT_RUN: ['setup'],
  ROLL: ['roll'],
  ENTER_FACES: ['roll'],
  EVALUATE_ROLL: ['accepted'],
  ENTER_ENEMY_FACES: ['choice'],
  RECORD: ['choice'],
  REROLL: ['choice'],
  LOCK: ['choice'],
  GM_OVERRIDE: ['accepted'],
  ENCHANT: ['accepted'],
  FISHING_ROD: ['accepted'],
  CHEAT_FACE: ['accepted'],
  GUM_FACE: ['roll'],
  USE_CONSUMABLE: ['roll', 'accepted', 'choice'],
  CLOCK_REROLL: ['accepted'],
  BLOOD_MAGIC_TARGET: ['choice'],
  // Синхронно LEGAL_PHASES в core/reducer (story-004 срез, altar §9.2).
  NODE_ACTION: ['node', 'altar'],
  SET_AUTO_ROLLS: ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'],
  NEW_RUN: ['lost'],
};

/** Предикат окна Алтаря §9.2: текущий узел — altar, партия конфигурирована. */
function altarAvailable(state: RunState): boolean {
  if (state.party.length === 0) {
    return false;
  }
  const node = state.map.floors.flat().find((n) => n.id === state.node);
  return node !== undefined && node.kind === 'altar';
}

/** Префикс идентификатора слота полной руки (пустой стол, RULES.md §3.1). */
const HAND_SLOT_PREFIX = 'hand-';

/** Идентификатор Нумератора (§3.3/§10, реестр items.numerator): снимает обязательство Дубля. */
const NUMERATOR_ITEM: ItemId = 'numerator';

/** Идентификатор Часов (§3.5 [УТОЧНЕНО]/§10, реестр items.clock): переброс вместо сгорания, 1/бой (E8). */
const CLOCK_ITEM: ItemId = 'clock';

/** Артефакты активного персонажа: inventory, отфильтрованный категорией реестра. */
function activeArtifacts(state: RunState): readonly ItemId[] {
  const character = state.party.find((c) => c.id === state.active);
  if (character === undefined) return [];
  return character.inventory.filter((item) => registry.items[item].category === 'artifact');
}

/**
 * Состав броска и обязательства §3.3 по ВЕСЬЕМУ RunState (ADR-0002, ревизия
 * 2026-11-16 — вопрос 25 закрыт; наполнение story-001 turn-machine): фаза, стол,
 * бой (локация), активный персонаж (артефакты) — не только стол. Чистая функция:
 * state не мутируется, RNG не продвигается; повторный вызов с тем же state даёт
 * тот же RollPolicy. ЕДИНЫЙ источник классификации граней: reducer и
 * legalActions потребляют ВЫХОД (obligation/isDouble/recordAllowed/choicePoint,
 * requiredDice), второй реализации классификации в движке нет (control-manifest).
 *
 * Таблица §3.3 «Проверка обязательств (выбора у игрока нет)»:
 * - 0 незачётных (все кости зачётные) → «Перебросить все»: вся доступная рука
 *   без Каменного/затопленных, банк сохраняется (R3; цикл замыкается броском);
 * - Дубль — ≥2 незачётных костей с равными гранями при ЛЮБОМ числе костей на
 *   столе (E1, §3.6) → тоже «Перебросить все»; грани Каменного/затопленных
 *   учитываются при распознавании (E2, пример `1,1,1,2,2` с Каменным на 2),
 *   но в состав переброса не входят;
 * - 3–4 незачётных без Дубля → «перебросить их»: состав — только незачётные;
 * - 1–2 незачётных без Дубля → ТОЧКА ВЫБОРА (§3.4, три действия);
 * - пустой стол — вырожденный каркасный случай: костей на классификацию нет,
 *   обязательство не возникает (точка выбора без обязательств).
 *
 * Нумератор (§3.3/§10): при Дубле снимает обязательство переброса и разрешает
 * RECORD (recordAllowed); вне Дубля ничего не отменяет — запись при 3–4
 * незачётных недоступна и с Нумератором.
 */
export function rollPolicy(state: RunState): RollPolicy {
  const requiredDice: DieId[] = [];
  // Классификация §3.3 — единственный проход по столу (guardrail O(кости)).
  // allUnscoring — все незачётные кости (счёт строки «3–4 незачётные» и Дубля,
  // E2); unscoring — только перебрасываемые (Каменный/затопленные исключены).
  const allUnscoring: DieId[] = [];
  const unscoring: DieId[] = [];
  const unscoringFaces = new Set<Face>();
  let isDouble = false;
  for (const die of state.table) {
    if (isScoringFace(die.face)) continue;
    if (unscoringFaces.has(die.face)) isDouble = true;
    unscoringFaces.add(die.face);
    allUnscoring.push(die.id);
    if (die.type === 'stone' || die.flooded) continue;
    unscoring.push(die.id);
  }
  // «≥3 незачётных» без числовых литералов (ADR-0008): деструктурирование
  // третьего элемента — undefined ровно при 1–2 незачётных.
  const [, , thirdUnscoring] = allUnscoring;
  let obligation: Obligation;
  if (isDouble) {
    obligation = 'reroll-all'; // Дубль (E1) — приоритет над строкой 3–4: «при любом числе костей».
  } else if (allUnscoring.length === 0) {
    obligation = state.table.length === 0 ? 'choice' : 'reroll-all'; // 0 незачётных на непустом столе.
  } else if (thirdUnscoring !== undefined) {
    obligation = 'reroll-unscoring'; // 3–4 незачётных без Дубля.
  } else {
    obligation = 'choice'; // 1–2 незачётных без Дубля → точка выбора (§3.4).
  }
  const choicePoint = obligation === 'choice';
  const artifacts = activeArtifacts(state);
  // §3.3: Нумератор снимает обязательство переброса при Дубле; остальные
  // проверки легальности записи (3–4 незачётных) не отменяет.
  const recordAllowed = choicePoint || (isDouble && artifacts.includes(NUMERATOR_ITEM));
  // Бросок ожидается в фазе 'roll' (§3.1); в фазах вне roll/choice покрытие пусто.
  if (state.phase === 'roll') {
    if (state.table.length === 0) {
      // Пустой стол → вся доступная рука; размер — реестр dice_count (ADR-0008).
      for (let i = 0; i < registry.constants.dice_count; i++) {
        requiredDice.push(`${HAND_SLOT_PREFIX}${i}`);
      }
    } else {
      // Непустой стол → только незачётные кости (§3.1 п.3); Каменный не
      // переворачивается (§12, E2), затопленный не бросается (§8.4).
      for (const die of state.table) {
        if (die.type === 'stone' || die.flooded) continue;
        if (!isScoringFace(die.face)) requiredDice.push(die.id);
      }
    }
  } else if (state.phase === 'choice' && state.table.length !== 0) {
    // §3.3 в точке проверки: состав обязательного (или добровольного при точке
    // выбора) переброса. «Перебросить все» — вся доступная рука без
    // Каменного/затопленных (§3.6, банк сохраняется); иначе — только
    // незачётные кости. Классификация не меняет банк/фазу (bank — поле
    // верхнего уровня RunState, §2).
    if (obligation === 'reroll-all') {
      for (const die of state.table) {
        if (die.type === 'stone' || die.flooded) continue;
        requiredDice.push(die.id);
      }
    } else {
      for (const id of unscoring) requiredDice.push(id);
    }
  }
  return {
    phase: state.phase,
    active: state.active,
    location: state.battle === null ? null : state.battle.location,
    artifacts,
    requiredDice,
    obligation,
    isDouble,
    recordAllowed,
    choicePoint,
  };
}

/**
 * Число зачётных граней среди данных (RULES.md §1: зачётность — свойство грани
 * 1/5; предикат isScoringFace — единый источник, control-manifest). Story-005
 * (turn-machine): исходы REROLL §3.4 п.2 (R4) считают зачётные среди НОВЫХ
 * граней переброса; reducer подаёт собственные вытянутые значения (не стол) и
 * получает число из policy — второй реализации классификации граней в теле
 * reducer нет (скан hasSecondClassification policy_scaffold). Чистая функция:
 * state не читает, RNG не двигает.
 */
export function countScoringFaces(faces: readonly Face[]): number {
  return faces.filter((face) => isScoringFace(face)).length;
}

/**
 * Маркер предшественника сгорания §3.5 (turn-machine-008): последний ивент
 * журнала классифицирован исходом `outcome: 'burnout'` — его пишут предсказатель
 * оценки (story-004: 0 зачётных в броске, фаза остаётся 'accepted') и исход
 * «ни одной зачётной среди переброшенных» (story-005: REROLL/CLOCK_REROLL,
 * §3.4 п.2/R4). Классификация всегда ЗАМЫКАЕТ окно действия, поэтому любое
 * принятое действие между классификацией и исполнением (Удочка, Оверрайд,
 * расходник) стирает маркер последней записью — дооценка возможна только
 * заново, исполнение сгорания привязано к классификации. Чистый предикат:
 * state не мутируется, RNG не двигается; tail пуст при ровно заполненном
 * сегменте — событие читается из последнего завершённого сегмента (ADR-0010).
 */
export function burnoutPending(state: RunState): boolean {
  const { tail, segments } = state.journal;
  let source: readonly GameEvent[] = tail;
  if (tail.length === 0) {
    // Хвост пуст при ровно заполненном сегменте (appendEvent, ADR-0010):
    // событие читается из последнего завершённого сегмента.
    for (const segment of segments) {
      if (segment.length !== 0) source = segment;
    }
  }
  let last: GameEvent | undefined;
  for (const event of source) last = event;
  return last !== undefined && last.params?.outcome === 'burnout';
}

/**
 * Гейт CLOCK_REROLL — Часы (E8, RULES.md §3.5 [УТОЧНЕНО]; TR-turn-machine-010,
 * TR-artifacts-004): ЕДИНЫЙ источник легальности/состава переброса Часов для
 * reducer и legalActions/suggestions (конвенция obligationRejection/rollPolicy —
 * вторая реализация в reducer запрещена). Выход:
 * - rejection — непустая русская причина отказа (действие нелегально);
 * - rejection === null && canReroll === false — вырожденный no-op: броска без
 *   зачётных граней нет (пустой стол каркасного окна), часов не тратятся
 *   (каркасный переход без граней/RNG, конвенция вырожденного REROLL story-005);
 * - canReroll === true — переброс разрешён, composition — состав костей:
 *   ВСЕ незачётные кости стола без Каменного/затопленных (E2/§8.4; §3.4 п.2
 *   «Игрок перебрасывает все незачётные кости» — обязательство §3.3 при сгорании
 *   не наступает, §3.2 п.4 раньше п.5, поэтому состав — не reroll-all).
 * Гейт-условия (все обязательны): позиция сгорания — 0 зачётных граней стола
 * ЛИБО маркер предшественника burnoutPending (исход REROLL §3.4 п.2: зачётных
 * нет СРЕДИ ПЕРЕБРОШЕННЫХ, старые зачётные кости на столе remain — R4); бой
 * (заряды E8 живут в BattleCharges — вне боя «1 раз за бой» невыразим);
 * !charges.clockRerollUsed (лимит 1/бой); Часы в inventory активного
 * (§10: артефакт действует на владельца; артефакты — из выхода rollPolicy,
 * единый источник).
 */
export interface ClockGate {
  readonly canReroll: boolean;
  readonly composition: readonly DieId[];
  readonly rejection: string | null;
}

export function clockRerollGate(state: RunState): ClockGate {
  const idle = { canReroll: false, composition: [] as readonly DieId[], rejection: null };
  const scored: Face[] = [];
  for (const die of state.table) scored.push(die.face);
  // Позиция сгорания: 0 зачётных граней стола (свежий бросок до оценки или
  // предшественник 004) ЛИБО маркер классификации (REROLL/CLOCK_REROLL исход
  // «ни одной зачётной среди переброшенных» — на столе остаются старые
  // зачётные кости, счёт по R4, §3.4 п.2).
  const position = burnoutPending(state) || (state.table.length !== 0 && countScoringFaces(scored) === 0);
  if (!position) {
    if (state.table.length === 0) {
      return idle; // броска нет — ни сгорания, ни переброса (вырожденный no-op)
    }
    return {
      canReroll: false,
      composition: [],
      rejection: 'На столе есть зачётные грани: сгорания нет — Часы применяются только вместо сгорания при 0 зачётных (§3.5, E8)',
    };
  }
  // Позиция сгорания; маркер REROLL-предшественника легален и при старых
  // зачётных костях на столе (счёт R4 — среди переброшенных).
  if (state.battle === null) {
    return {
      canReroll: false,
      composition: [],
      rejection: 'Часы действуют в бою: состояние боя отсутствует, заряд E8 недоступен (§3.5)',
    };
  }
  if (state.battle.charges.clockRerollUsed) {
    return {
      canReroll: false,
      composition: [],
      rejection: 'Часы уже использованы: переброс вместо сгорания доступен один раз за бой (§3.5, E8)',
    };
  }
  if (!rollPolicy(state).artifacts.includes(CLOCK_ITEM)) {
    return {
      canReroll: false,
      composition: [],
      rejection: 'У активного персонажа нет Часов: переброс вместо сгорания выполняет владелец Часов (§10, E8)',
    };
  }
  const composition: DieId[] = [];
  for (const die of state.table) {
    if (die.type === 'stone' || die.flooded) continue;
    if (!isScoringFace(die.face)) composition.push(die.id);
  }
  if (composition.length === 0) {
    return {
      canReroll: false,
      composition: [],
      rejection: 'Перебросу Часов нечего: незачётные кости на столе выведены из состава (Каменный/затопленные, E2/§8.4)',
    };
  }
  return { canReroll: true, composition, rejection: null };
}

/**
 * Окно ручного ввода граней врага — ENTER_ENEMY_FACES (story-010 turn-machine;
 * RULES.md §8.3 E3/§3.7 R6, ADR-0002 ревизия 2026-11-20): ЕДИНЫЙ предикат для
 * reducer (enemyFacesRejection мёртвого врага) и legalActions (матрица
 * legalActions ≡ reduce не расходится). true — событие атаки текущего конца
 * хода существует или ввод vacuous (вне боя состава кубиков нет, каркасное
 * окно контракта story-006); false — бой живой с повергнутым врагом (R6: шаг 2
 * пропускается, атака не совершает хода, ввод не требуется — reject).
 * Покрытие состава (diceCount) и домен граней — payload-гейт reducer, как
 * validateEnterFaces поверх rollPolicy: legalActions faces не видит.
 * mode-составляющей нет: флаг «Автоматические броски» app-local (ADR-0002) и
 * в предикат не входит.
 */
export function enemyFacesWindow(state: RunState): boolean {
  return state.battle === null || state.battle.enemy.hp > 0;
}

/**
 * Легальные типы действий в текущем состоянии — вычисляет движок, не UI
 * (architecture.md Phase 4). Подмножество замкнутого union (ACTION_TYPES,
 * порядок Phase 4); запрещённое действие пропуска (R1) не возвращается
 * никогда — фаза без легальных действий даёт пустой массив, четвёртого
 * действия точки выбора нет (§3.4/R1).
 *
 * Фазовые окна POLICY_LEGAL_PHASES (синхронны LEGAL_PHASES reducer) плюс
 * state-gate INIT_RUN (обязательный первый action из blank-state, ADR-0010)
 * и обязательства §3.3 (story-001 turn-machine, единый источник — выход
 * rollPolicy(state), второй классификации нет):
 * - RECORD — только при recordAllowed (точка выбора 1–2 незачётных ИЛИ Дубль
 *   с Нумератором у активного персонажа); запись при 3–4 незачётных и при
 *   0 незачётных без Нумератора недоступна (§3.3 «выбора у игрока нет»);
 * - REROLL — в точке выбора И при любом обязательстве (§3.4 п.2; обязательный
 *   переброс не маскируется под свободное решение — он тот же REROLL с более
 *   широким requiredDice, а RECORD/LOCK закрыты);
 * - LOCK — только в точке выбора (§3.4 п.3); при обязательстве закрепление
 *   закрыто — возврат к проверке без броска невозможен (R3);
 * - CLOCK_REROLL — Часы (E8, turn-machine-008): позиция сгорания + бой +
 *   неиспользованный заряд + владение (clockRerollGate — единый предикат с
 *   reducer); вырожденный no-op (броска нет) легален в окне каркасно
 *   (конвенция матрицы legalActions ≡ reduce, story-007 scaffold);
 * - ENTER_ENEMY_FACES — ручной ввод врага (E3, story-010): тот же оконный
 *   предикат enemyFacesWindow, что читает reducer (повергнутый враг в бою →
 *   ввод не требуется, нелегален).
 * Прочие лимиты зарядов/артефакты — соседние stories turn-machine.
 */
export function legalActions(state: RunState): ActionType[] {
  const legal: ActionType[] = [];
  const policy = rollPolicy(state);
  for (const type of ACTION_TYPES) {
    if (!POLICY_LEGAL_PHASES[type].includes(state.phase)) continue;
    // INIT_RUN — только из blank-state: партия уже сконфигурирована → нелегален
    // (синхронно validateInitRun reducer, ADR-0010 «обязательный первый INIT_RUN»).
    if (type === 'INIT_RUN' && state.party.length !== 0) continue;
    // §3.3 (story-001): RECORD/LOCK гейтятся предикатами rollPolicy — тем же,
    // что читает reducer (matrix legalActions ≡ reduce не расходится).
    if (type === 'RECORD' && !policy.recordAllowed) continue;
    if (type === 'LOCK' && !policy.choicePoint) continue;
    // E8 (story-008): CLOCK_REROLL — тот же гейт, что исполняет reducer
    // (clockRerollGate.rejection === null ⇔ действие не отклоняется).
    if (type === 'CLOCK_REROLL' && clockRerollGate(state).rejection !== null) continue;
    // E3/R6 (story-010): ENTER_ENEMY_FACES — тот же оконный предикат, что
    // enemyFacesRejection reducer (повергнутый враг в бою → ввод не требуется).
    if (type === 'ENTER_ENEMY_FACES' && !enemyFacesWindow(state)) continue;
    // §9.2 (rewards story-004 срез): NODE_ACTION в фазе 'altar' легален только
    // на сконфигурированной партии с текущим узлом-Алтарем — тот же предикат
    // структуры, что проверяет applyAltar (синхрон матрицы ≡ reduce). В фазе
    // 'node' — каркасное окно без изменения (vacuous-приём, прецедент 006/010).
    if (type === 'NODE_ACTION' && state.phase === 'altar' && !altarAvailable(state)) continue;
    legal.push(type);
  }
  return legal;
}

/**
 * Предложения движка ГМу (Удочка E23, Часы E8 — architecture.md Phase 4).
 * Наполнение turn-machine-008 (E8): в позиции сгорания (0 зачётных граней или
 * классифицированный предшественник §3.5) с неиспользованным зарядом Часов у
 * владельца — предложение CLOCK_REROLL («предложение до сгорания»). Гейт — тот
 * же clockRerollGate, что исполняет reducer и считает legalActions (вторая
 * реализация условий запрещена). Чистая функция: state не мутируется, RNG не
 * продвигается; action — только тип замкнутого union (R1).
 * Предложение Удочки E23 (незачётные + артефакт) — Feature artifacts, DEFERRED.
 */
export function suggestions(state: RunState): Suggestion[] {
  const gate = clockRerollGate(state);
  if (gate.canReroll) {
    return [{
      action: 'CLOCK_REROLL',
      reason: 'Ни одной зачётной грани: сгорание §3.5; Часы позволяют переброс ещё раз — один раз за бой (E8)',
    }];
  }
  return [];
}
