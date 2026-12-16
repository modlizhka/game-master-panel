// Каркас диспетчеризации reducer — единственная форма перехода (ADR-0002,
// ревизии 2026-11-16/2026-11-20; story-006 эпика foundation-engine-core).
//
// Контракт:
// - reduce(state, action): Transition — чистая функция; одинаковые (state, action)
//   дают одинаковый результат; нет часов/DOM/глобального RNG (ADR-0001/0002).
// - Transition = { state, rejected: string | null } — единственная форма; журнал
//   часть RunState, отдельного потока events нет (architecture.md Phase 4).
// - Замкнутый union Action (19 типов, action.ts); exhaustive switch с never-проверкой
//   в default: добавление типа без обработчика — ошибка компиляции.
// - Фазовая проверка ДО обработчика: действие легально только в своей фазе
//   (инвариант architecture.md Phase 4); вне фазы — reject.
// - Reject возвращает ТОТ ЖЕ объект state (referentially equal), непустую русскую
//   причину; RNG и журнал не меняются. RNG продвигается только принятыми
//   действиями, которым нужна случайность.
// - Режим костей — app-local (ADR-0002): поля режима в RunState нет; источник
//   граней фиксируется типом действия (ROLL/ENTER_FACES) в журнале Action.
//   SET_AUTO_ROLLS — настройка app, не игровое действие и не режим костей.
//
// SCOPE story-006/008: каркас диспетчеризации и фазовые gate; story-008 добавляет
// gate покрытия ENTER_FACES и потребление RNG-потоков (ROLL → playerRolls,
// ENTER_FACES не двигает потоки; ADR-0006). Поведенческое наполнение обработчиков
// (обязательства §3.3, исходы REROLL §3.4, тело оценки §3.2, конец хода §3.7) —
// Core-эпики; rollPolicy — story-007 (единый источник состава броска). INIT_RUN
// handler реализован здесь (story-002 эпика foundation-replay, ADR-0010/0006):
// конфигурация партии E24 и генерация контента узлов ВНУТРИ reduce (мировой RNG),
// фаза «Алтарь». Генератор стадии A — `run/generate.ts`, канон каркаса §8.1 и
// переходник скелет→финальная схема — `core/run.ts`; порядок «стадия A → стадия B»
// оркестрирует только этот обработчик (ADR-0009 §5).
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних
// модулей engine; DOM/Storage/сети/сторонних библиотек нет.

import { appendEvent } from './journal';
import type { GameEvent } from './journal';
import { burnoutPending, clockRerollGate, countScoringFaces, enemyFacesWindow, rollPolicy } from './policy';
import { createRngStreams } from './rng';
import type { RngState } from './rng';
import { nextInt } from './rng-draws';
import { generateRun } from '../run/generate';
import { isTerminalBossNode, pendingGeneratedMap } from './run';
import { applyAltar, fillRunContent } from '../rewards/generate';
import { scoreRoll } from '../scoring/score-roll';
import { validateBreakdown } from '../scoring/validate-breakdown';
import { applyEnchantment, clearEnchantment, enchantRejection } from '../classes/enchantment';
import { bloodHealAmount } from '../classes/electrify-blood';
import { isFirstPersonalRoll, knightInstant, markKnightFirstRoll } from '../classes/knight';
import { tickBurn } from '../classes/burn';
import { applyBattleEnd, applyRecordReset } from '../classes/enchant-transition';
import { buildDamageContext } from '../damage/damage-context';
import { computeDamage, isUndeadMonster } from '../damage/compute-damage';
import type { DamageContext, DamageInstanceResult, InstantEffect } from '../damage/compute-damage';
import {
  recordDamageEvents,
  burnDamageEvents,
  emptyBurnEvent,
  enemyAttackEvent,
  thornsEvent,
  undeadSelfDamageEvent,
} from '../damage/damage-journal';
import { applyIncomingDamage, undeadSelfDamage } from '../damage/apply-incoming-damage';
import { registry } from '../data/registry';
import type { ItemId } from '../data/registry';
import { createInitialState } from './state';
import type { Action, ActionType, EnemyDieId } from './action';
import type { Bank, BattleState, Breakdown, CharacterId, CharacterState, ClassId, DieId, DieInstance, Face, Phase, RunState } from './state';

/**
 * Единственная форма результата перехода (ADR-0002, architecture.md Phase 4).
 * `state` — новый снимок; при reject — тот же объект (referentially equal).
 * `rejected` — непустая русская причина отказа; null при успехе. Отдельного
 * потока событий нет: журнал — часть RunState.
 */
export type Transition = {
  readonly state: RunState;
  readonly rejected: string | null;
};

/** Русские названия фаз для причин отказа (панель показывает причину ГМу). */
const PHASE_NAMES: Readonly<Record<Phase, string>> = {
  setup: 'настройка забега',
  altar: 'Алтарь',
  roll: 'бросок',
  accepted: 'принят, не оценён',
  choice: 'точка выбора',
  node: 'узел маршрута',
  lost: 'поражение',
};

/**
 * Фазовые окна действий — инвариант «действие легально только в своей фазе»
 * (architecture.md Phase 4). Источник окон:
 * - INIT_RUN — blank-state до конфигурации (architecture.md Initialization order);
 * - ROLL/ENTER_FACES — фаза броска (§3.1, Phase doc state.ts);
 * - EVALUATE_ROLL/ENCHANT/GM_OVERRIDE/FISHING_ROD/CHEAT_FACE — окно «принят,
 *   не оценён» (TR-ux-011, ADR-0002 ревизия 2026-11-20);
 * - RECORD/REROLL/LOCK — точка выбора (§3.4);
 * - GUM_FACE — до броска (RULES.md §11, E9); USE_CONSUMABLE — любой момент
 *   своего хода (RULES.md §11); CLOCK_REROLL — окно до оценки, вместо сгорания
 *   при 0 зачётных (§3.5, E8: предложение до сгорания);
 * - BLOOD_MAGIC_TARGET — цель Мага в конце хода (§6.3); ENTER_ENEMY_FACES —
 *   ручной ввод граней врага при auto-rolls off (E3, ADR-0002): окно — фаза
 *   незавершённого хода 'choice' (атака текущего конца хода ещё не разыграна;
 *   после RECORD/сгорания цепочка уже катает грани мировым RNG — вне окна
 *   фазовый reject, story-010); исполняет applyEnemyFaces pending-каналом
 *   шага 2 endTurnChain;
 * - NODE_ACTION — небоевой узел маршрута (§9); NEW_RUN — экран поражения (§5.4).
 * SET_AUTO_ROLLS — настройка app (E3), фазового окна нет: доступна в любой фазе.
 */
const LEGAL_PHASES: Readonly<Record<ActionType, readonly Phase[]>> = {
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
  // story-004 rewards-events (срез): выбор Алтаря §9.2 легален в фазе 'altar'
  // наряду с небоевыми узлами 'node'.
  NODE_ACTION: ['node', 'altar'],
  SET_AUTO_ROLLS: ['setup', 'altar', 'roll', 'accepted', 'choice', 'node', 'lost'],
  NEW_RUN: ['lost'],
};

/**
 * Каркасный фазовый переход принятого действия. Обработчики story-006 выполняют
 * только переход фазы; поведенческое наполнение (обязательства/оценка/конец хода)
 * — Core-эпики. Переходы, зафиксированные каноном:
 * - INIT_RUN: настройка → Алтарь (architecture.md Initialization order);
 * - ROLL/ENTER_FACES: бросок → «принят, не оценён» (TR-ux-011);
 * - EVALUATE_ROLL: закрытие окна → точка выбора (каркасная запись; фактическую
 *   фазу вычисляет applyEvaluateRoll — story-004: 'choice' по классификации
 *   обязательства §3.3 либо 'accepted' — предшественник сгорания §3.5);
 * - REROLL: каркасное окно для вырожденного случая (пустой состав — броска
 *   нет); основные исходы §3.4 п.2 (R4) вычисляет applyReroll (story-005):
 *   0 зачётных среди переброшенных → «принят, не оценён» как предшественник
 *   сгорания §3.5 (обработчик — turn-machine-008), иначе → точка выбора;
 * - RECORD: точка выбора → атомарная цепочка конца хода §3.7 → ожидание
 *   броска следующего хода (поведение §3.4 п.1 — applyRecord story-007,
 *   цепочка — endTurnChain story-009; значение 'roll' — хвост цепочки
 *   NEXT_PHASE.RECORD, выдуманных фаз нет);
 * - NEW_RUN: поражение → настройка нового забега (§5.4).
 * Действия без смены фазы (LOCK, окна до оценки, расходники, NODE_ACTION,
 * настройка) возвращают текущую фазу.
 */
const NEXT_PHASE: Readonly<Partial<Record<ActionType, Phase>>> = {
  INIT_RUN: 'altar',
  ROLL: 'accepted',
  ENTER_FACES: 'accepted',
  EVALUATE_ROLL: 'choice',
  REROLL: 'accepted',
  RECORD: 'roll',
  NEW_RUN: 'setup',
};

/** Русские строки журнала принятых действий (формирует engine, ADR-0001). */
const ACTION_JOURNAL_TEXT: Readonly<Record<ActionType, string>> = {
  INIT_RUN: 'Забег инициализирован',
  ROLL: 'Бросок костей (виртуальный)',
  ENTER_FACES: 'Бросок костей (физический ввод)',
  EVALUATE_ROLL: 'Оценка броска',
  ENTER_ENEMY_FACES: 'Ввод граней врага',
  RECORD: 'Запись результата',
  REROLL: 'Переброс незачётных костей',
  LOCK: 'Закрепление банка',
  GM_OVERRIDE: 'Оверрайд разбивки ГМа',
  ENCHANT: 'Зачарование кости',
  FISHING_ROD: 'Удочка: замена грани',
  CHEAT_FACE: 'Кубик мошенника: выбор грани',
  GUM_FACE: 'Жвачка: выбор грани',
  USE_CONSUMABLE: 'Использование расходника',
  CLOCK_REROLL: 'Часы: переброс вместо сгорания',
  BLOOD_MAGIC_TARGET: 'Магия крови: выбор цели',
  NODE_ACTION: 'Действие узла маршрута',
  SET_AUTO_ROLLS: 'Переключение автоматических бросков',
  NEW_RUN: 'Новый забег',
};

/** Допустимые классы персонажей (замкнутый ClassId state.ts; RULES.md §6). */
const VALID_CLASS_IDS: readonly ClassId[] = ['knight', 'mage'];

/**
 * Схема CharacterId партии (контракт engine-core 005/006): позиционные
 * идентификаторы `char-a`, `char-b`, … по порядку players/classes. Инициатива
 * INIT_RUN — точная перестановка этих ID (AC-1 story-002 foundation-replay).
 * Буквы — структурные метки позиций, не игровые значения (ADR-0008).
 */
function partyCharacterIds(players: number): CharacterId[] {
  return Array.from({ length: players }, (_, i) => `char-${String.fromCharCode(97 + i)}`);
}

/**
 * Валидация INIT_RUN (AC-3 story-002): возвращает русскую причину отказа либо
 * null. Выполняется ДО любого потребления RNG и appendEvent — reject сохраняет
 * blank-state referentially equal (контракт engine-core 006). Проверки:
 * материализованный целочисленный сид (ADR-0010/0006); players 1..party_max
 * (реестр); classes.length === players и известные ClassId; initiative — точная
 * перестановка CharacterId партии; повторный INIT_RUN в сконфигурированном
 * забеге (партия уже есть) отклоняется.
 */
function validateInitRun(state: RunState, action: Extract<Action, { type: 'INIT_RUN' }>): string | null {
  if (state.party.length !== 0) {
    return 'Забег уже сконфигурирован: повторный INIT_RUN недоступен';
  }
  const { players, classes, seed, initiative } = action;
  if (typeof seed !== 'number' || !Number.isInteger(seed)) {
    return 'Недопустимый сид: ожидается целое число (материализация — ответственность app)';
  }
  const partyMax = registry.constants.party_max;
  if (typeof players !== 'number' || !Number.isInteger(players) || players <= 0 || players > partyMax) {
    return `Недопустимое число игроков: ожидается целое 1..${partyMax} (реестр party_max)`;
  }
  if (classes.length !== players) {
    return 'Число классов не совпадает с числом игроков';
  }
  for (const cls of classes) {
    if (!VALID_CLASS_IDS.includes(cls)) {
      return `Неизвестный класс персонажа: ${String(cls)}`;
    }
  }
  const ids = partyCharacterIds(players);
  if (initiative.length !== players) {
    return 'Инициатива должна быть точной перестановкой партии (неверная длина)';
  }
  const seen = new Set<CharacterId>();
  for (const id of initiative) {
    if (!ids.includes(id)) {
      return `Инициатива содержит неизвестный ID персонажа: ${String(id)}`;
    }
    if (seen.has(id)) {
      return `Инициатива содержит дубль ID персонажа: ${String(id)}`;
    }
    seen.add(id);
  }
  return null;
}

/**
 * Конфигурация партии по E24 (RULES.md §3.8/§5, AC-1 story-002): персонажи в
 * порядке players/classes с позиционными CharacterId; HP-база из реестра
 * (calculated_character_hp/max_character_hp, ADR-0008), уровень прокачки 0
 * (базовое состояние §6/§7), без дебаффов/предметов. Инициатива — валидированная
 * перестановка; активный персонаж — первый в инициативе. Выдача 50 золота и
 * выбор усиления Алтаря (§9.2) — NODE_ACTION/Feature rewards, не INIT_RUN.
 */
function configureParty(action: Extract<Action, { type: 'INIT_RUN' }>): {
  party: CharacterState[];
  initiative: readonly CharacterId[];
  active: CharacterId;
} {
  const ids = partyCharacterIds(action.players);
  const baseHp = registry.constants.max_character_hp;
  const party: CharacterState[] = ids.map((id, i) => ({
    id,
    class: action.classes[i],
    level: 0,
    hp: baseHp,
    calculatedHp: baseHp,
    debuffs: [],
    inventory: [],
  }));
  const initiative = [...action.initiative];
  return { party, initiative, active: initiative[0] };
}

/**
 * Грань д6 из draw потока игрока (ADR-0006, story-008): nextInt(bound) даёт
 * значение [0, bound), грань = value + base. Домен граней data-driven из реестра
 * (ключи tables.combo_scores.set — полный набор граней д6 §1, ADR-0008): bound —
 * число граней, base — минимальная грань; игровые литералы не хардкодятся.
 */
const D6_FACES: readonly number[] = Object.keys(registry.tables.combo_scores.set)
  .map(Number)
  .sort((a, b) => a - b);
const D6_BOUND = D6_FACES.length;
const D6_BASE = D6_FACES[0];

/** Закрытый домен граней д6 для проверки ручного ввода врага (story-010, §8.3 E3). */
const D6_FACE_SET: ReadonlySet<number> = new Set<number>(D6_FACES);

/**
 * Gate покрытия ENTER_FACES (story-008 AC-1, ADR-0002/RULES.md §1): ключи ввода
 * сверяются с выходом rollPolicy(state) — ЕДИНЫМ источником состава броска
 * (story-007). Точное совпадение наборов: ни неполный, ни избыточный ввод, ни
 * Каменный/затопленный в покрытии (их исключает сам rollPolicy). Классификацию
 * обязательства reducer не реализует — второй реализации набора здесь нет.
 * Возвращает русскую причину отказа либо null; выполняется ДО любого потребления
 * RNG и appendEvent (reject сохраняет state referentially equal).
 */
function validateEnterFaces(state: RunState, faces: Readonly<Record<DieId, Face>>): string | null {
  const required = rollPolicy(state).requiredDice;
  const inputIds = Object.keys(faces);
  const requiredSet = new Set<DieId>(required);
  const coversExactly =
    inputIds.length === required.length &&
    inputIds.every((id) => requiredSet.has(id)) &&
    required.every((id) => Object.prototype.hasOwnProperty.call(faces, id));
  if (!coversExactly) {
    return 'Ввод не покрывает обязательный набор костей';
  }
  return null;
}

/**
 * Атомарное обновление стола гранями броска (story-008): покрытые кости стола
 * получают новую грань (id/владелец/тип сохраняются — мутация экземпляра, не
 * создание нового); кости набора, отсутствующие на столе (слоты пустой руки
 * hand-N при пустом столе), материализуются обычными д6 владельца хода.
 * Иммутабельно: новый массив, затронутые экземпляры — новые объекты; входной
 * стол не мутируется. Каменный/затопленный в набор не входят (rollPolicy) и
 * остаются прежними.
 */
function applyFacesToTable(state: RunState, byId: ReadonlyMap<DieId, Face>): readonly DieInstance[] {
  const present = new Set<DieId>(state.table.map((d) => d.id));
  const updated = state.table.map((d) => {
    const face = byId.get(d.id);
    return face === undefined ? d : { ...d, face };
  });
  const added: DieInstance[] = [];
  for (const [id, face] of byId) {
    if (present.has(id)) continue;
    added.push({
      id,
      face,
      type: 'normal',
      owner: state.active,
      enchant: null,
      enchantOwner: null,
      iceCounter: 0,
      flooded: false,
      temporary: false,
    });
  }
  return [...updated, ...added];
}

/**
 * Виртуальный бросок (story-008 AC-2, ADR-0006): потребляет ТОЛЬКО
 * rng.playerRolls — nextInt(bound=6) на каждую кость состава rollPolicy,
 * грань = value + base. Мировой поток не тронут (не зависит от бросков игрока);
 * обновлённый playerRolls записывается в RunState.rng, world — тот же объект.
 * Стол обновляется атомарно, фаза «принят, не оценён» (оценку запускает явный
 * EVALUATE_ROLL; тело оценки §3.2 — DEFERRED Core dice-scoring).
 */
function applyVirtualRoll(state: RunState): RunState {
  const required = rollPolicy(state).requiredDice;
  let stream: RngState = state.rng.playerRolls;
  const byId = new Map<DieId, Face>();
  for (const id of required) {
    const draw = nextInt(stream, D6_BOUND);
    stream = draw.stream;
    byId.set(id, draw.value + D6_BASE);
  }
  const table = applyFacesToTable(state, byId);
  return {
    ...state,
    table,
    rng: { world: state.rng.world, playerRolls: stream },
    phase: 'accepted',
  };
}

/** Позиционный идентификатор кости броска (контракт scoreRoll/validateBreakdown). */
function positionalDieId(index: number): DieId {
  return `die-${index}`;
}

/**
 * Разбивка ГМа с идентификаторами стола → позиционные die-N для validateBreakdown
 * (story-003). Вход ссылается на кости стола; предикат адресует кости броска
 * позиционно (индекс в массиве граней). Кость вне стола → null (нелегальная ссылка).
 */
function toPositionalBreakdown(b: Breakdown, tableToIndex: ReadonlyMap<DieId, number>): Breakdown | null {
  const mapId = (id: DieId): DieId | null => {
    const idx = tableToIndex.get(id);
    return idx === undefined ? null : positionalDieId(idx);
  };
  const out: Breakdown[number][] = [];
  for (const entry of b) {
    if (entry.kind === 'single') {
      const die = mapId(entry.die);
      if (die === null) return null;
      out.push({ ...entry, die });
    } else {
      const dice: DieId[] = [];
      for (const id of entry.dice) {
        const mapped = mapId(id);
        if (mapped === null) return null;
        dice.push(mapped);
      }
      out.push({ ...entry, dice });
    }
  }
  return out;
}

/**
 * Замена грани кости стола с инвалидацией оверрайда (story-003, ADR-0002 ревизия
 * 2026-11-20). Иммутабельно: затронутый экземпляр — новый объект (id/владелец/тип
 * сохраняются), входной стол не мутируется. Если грань фактически изменилась и был
 * выбран оверрайд — он инвалидируется (overrideBreakdown=null → авто-разбивка новых
 * фактических граней), журнал фиксирует инвалидацию. Замена на ту же грань оверрайд
 * не инвалидирует (грани не изменились). Полная механика Удочки/Мошенника (заряды,
 * сброс зачарования, превращение типа) — Feature artifacts/dice-types, не здесь.
 */
function replaceFaceInvalidating(
  state: RunState,
  target: DieId,
  newFace: Face,
  actionType: ActionType,
): { state: RunState; changed: boolean } {
  let changed = false;
  const table = state.table.map((d) => {
    if (d.id !== target) return d;
    const { face } = d;
    if (face === newFace) return d;
    changed = true;
    return { ...d, face: newFace };
  });
  if (!changed) return { state, changed: false };
  let next: RunState = { ...state, table };
  if (state.overrideBreakdown != null) {
    next = { ...next, overrideBreakdown: null };
    const journal = appendEvent(state.journal, {
      type: actionType,
      text: 'Оверрайд ГМа инвалидирован: замена грани, авто-разбивка новых граней',
    });
    next = { ...next, journal };
  }
  return { state: next, changed: true };
}

/**
 * Обработчик GM_OVERRIDE (story-003, RULES.md §1/ADR-0002 ревизия 2026-11-20).
 * Окно «принят, не оценён» проверяется фазовым gate reduce (LEGAL_PHASES). Выбор
 * канонической разбивки тех же фактических граней стола; зачётность/обязательства
 * не пересчитываются (свойство грани). Пустая разбивка или повторный выбор
 * авто-разбивки — отмена → авто (overrideBreakdown=null). Нелегальная разбивка →
 * reject referentially equal (state/RNG/журнал не меняются). Начисление банка по
 * выбранной разбивке — turn-machine EVALUATE_ROLL, не здесь.
 * Gate Пустыни (story-004 dice-scoring, RULES.md §8.4/Q9/E22): в Пустыне грани
 * скрыты, оверрайд недоступен — reject ДО validateBreakdown/отмены (state
 * referentially equal, RNG/журнал не меняются). Видимость — scoring/visibility.ts.
 */
function applyGmOverride(state: RunState, action: Extract<Action, { type: 'GM_OVERRIDE' }>): Transition {
  // Пустыня (§8.4): грани скрыты → оверрайд недоступен с русской причиной.
  if (state.battle?.location === 'desert') {
    return { state, rejected: 'Оверрайд недоступен в Пустыне: грани скрыты' };
  }
  const faces = state.table.map(({ face }) => face);
  const positionalAuto = scoreRoll(faces).breakdown;
  // Авто-разбивка в идентификаторах стола (для сверки «повторный выбор авто»):
  // позиционные die-N → фактические id костей стола.
  const indexToId = new Map<DieId, DieId>(state.table.map((d, i) => [positionalDieId(i), d.id]));
  const tableAuto: Breakdown = positionalAuto.map((e) =>
    e.kind === 'single'
      ? { ...e, die: indexToId.get(e.die) ?? e.die }
      : { ...e, dice: e.dice.map((id) => indexToId.get(id) ?? id) },
  );
  const isAuto = action.breakdown.length === 0
    || JSON.stringify(action.breakdown) === JSON.stringify(tableAuto);
  if (isAuto) {
    const journal = appendEvent(state.journal, {
      type: action.type,
      text: 'Оверрайд ГМа: выбрана автоматическая разбивка (отмена)',
    });
    return { state: { ...state, overrideBreakdown: null, journal }, rejected: null };
  }
  // Разбивка ГМа ссылается на идентификаторы стола → позиционные die-N для предиката.
  const tableToIndex = new Map<DieId, number>(state.table.map((d, i) => [d.id, i]));
  const positional = toPositionalBreakdown(action.breakdown, tableToIndex);
  if (positional === null || !validateBreakdown(faces, positional)) {
    return { state, rejected: 'Нелегальная разбивка ГМа: нарушение предиката легальности §1' };
  }
  const journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
  });
  return { state: { ...state, overrideBreakdown: action.breakdown, journal }, rejected: null };
}

/**
 * Обработчик ENCHANT — окно Мага (story-002 classes-enchantments, RULES.md
 * §6.2/§6.3, ADR-0002 ревизия 2026-11-20). Фазовый gate 'accepted' проверяет
 * reduce (LEGAL_PHASES); окно сосуществует с GM_OVERRIDE/FISHING_ROD/CHEAT_FACE.
 * enchant:null — пропуск (журнал; окно закрывает EVALUATE_ROLL, отсутствие
 * ENCHANT до оценки равнозначно null). enchant задан: кость вне стола — no-op
 * (журнал, конвенция каркасных обработчиков окна); затопленная/Ледяной для
 * Оледенения/Поджигания — reject русской причиной (state referentially equal,
 * RNG/журнал/окно не меняются, §6.3/§8.4/E20). Легально → скалярная перезапись
 * enchant+enchantOwner (ровно одно зачарование, E19 — активный Маг); Оледенение
 * наносит мгновенный урон сразу при наложении (грань кости, холод) через
 * computeDamage на единой сборке контекста БЕЗ множителей банка (ADR-0007),
 * HP врага уменьшается без клампинга (Q12), событие урона журналируется
 * отдельно (damage-order-009). Замена прежнего зачарования эффект старого типа
 * не вызывает. Переброс снимает зачарование (clearEnchantment, classes/enchantment);
 * оркестрация ROLL/REROLL/CLOCK_REROLL — turn-machine-005/008. Множитель Мага §6.2
 * и повторные Маги E19 — story-003. Айсберг (E7, §8.4, classes-006): Оледенение
 * немедленно тушит горящие кости стола (burning → null); Поджигание в Айсберге
 * отклоняется (окно не расходуется).
 */
function applyEnchant(state: RunState, action: Extract<Action, { type: 'ENCHANT' }>): Transition {
  // Пропуск окна Мага (enchant:null): журнал, состояние костей не меняется.
  if (action.enchant === null) {
    const journal = appendEvent(state.journal, {
      type: action.type,
      text: 'Маг: зачарование пропущено',
    });
    return { state: { ...state, journal }, rejected: null };
  }
  const target = state.table.find((d) => d.id === action.die);
  // Кость вне стола — no-op (журнал): конвенция каркасных обработчиков окна
  // (CHEAT_FACE/FISHING_ROD), ссылка не создаёт кость и не меняет стол.
  if (target === undefined) {
    const journal = appendEvent(state.journal, {
      type: action.type,
      text: ACTION_JOURNAL_TEXT[action.type],
    });
    return { state: { ...state, journal }, rejected: null };
  }
  const reason = enchantRejection(target, action.enchant, state.battle?.location ?? null);
  if (reason !== null) {
    return { state, rejected: reason };
  }
  // Единая сборка контекста урона (ADR-0007): applyEnchantment обнуляет разбивку
  // и передаёт Оледенение отдельным мгновенным эффектом с множителем Мага §6.2
  // по enchantOwner (ownerState.level, classes-003), без множителей банка.
  const ctx = buildDamageContext(state);
  const ownerState = state.party.find((p) => p.id === state.active) ?? null;
  const { die: enchanted, damage } = applyEnchantment(target, action.enchant, state.active, ownerState, ctx);
  // Айсберг (E7, §8.4, classes-006): наложение Оледенения немедленно тушит
  // горящие кости стола (burning → null). Вне Айсберга/при прочих зачарованиях
  // стол не трогается; незатронутые кости сохраняют ссылку (без аллокаций).
  const extinguish = action.enchant === 'frozen' && state.battle?.location === 'iceberg';
  const table = state.table.map((d) => {
    if (d.id === target.id) return enchanted;
    if (extinguish && d.enchant === 'burning') return clearEnchantment(d);
    return d;
  });
  let journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: { die: target.id, enchant: action.enchant, enchantOwner: state.active },
  });
  let next: RunState = { ...state, table, journal };
  // Оледенение: мгновенный урон применяется к HP врага сразу при наложении.
  if (damage !== null && state.battle !== null) {
    for (const event of recordDamageEvents(damage, ctx.enemy)) {
      journal = appendEvent(journal, event);
    }
    next = {
      ...next,
      journal,
      battle: { ...state.battle, enemy: { ...state.battle.enemy, hp: state.battle.enemy.hp - damage.total } },
    };
  }
  return { state: next, rejected: null };
}

/**
 * Обработчик BLOOD_MAGIC_TARGET — цель Магии крови (story-005 classes-enchantments,
 * RULES.md §6.3/§5, E19). Фазовый gate 'choice' (конец хода, LEGAL_PHASES) проверяет
 * reduce; окно конца хода оркеструет turn-machine-009. Цель выбирает Маг-владелец
 * зачарования (action.target; повторные Маги E19 — каждый выбирает свою цель).
 * Мёртвый (hp ≤ 0) → reject «Магия крови не воскрешает мёртвого» referentially
 * equal (state/RNG/журнал не меняются, воскрешения нет §5). Цель вне партии —
 * no-op (журнал, конвенция каркасных обработчиков окна ENCHANT/CHEAT_FACE:
 * ссылка не создаёт персонажа и не меняет состояние). Живой персонаж лечится
 * на сумму граней окровавленных костей × множитель Мага по enchantOwner
 * (bloodHealAmount, §6.2/E19): HP += величина БЕЗ потолка (Q12: calculatedHp —
 * база, не максимум). Тип урона не назначается, через computeDamage урона не
 * проходит (не урон по врагу). Фаза не меняется (NEXT_PHASE нет).
 */
function applyBloodMagicTarget(state: RunState, action: Extract<Action, { type: 'BLOOD_MAGIC_TARGET' }>): Transition {
  const target = state.party.find((p) => p.id === action.target);
  if (target === undefined) {
    const journal = appendEvent(state.journal, {
      type: action.type,
      text: ACTION_JOURNAL_TEXT[action.type],
    });
    return { state: { ...state, journal }, rejected: null };
  }
  if (target.hp <= 0) {
    return { state, rejected: 'Магия крови не воскрешает мёртвого' };
  }
  const heal = bloodHealAmount(state.table, state.party);
  const party = state.party.map((p) => (p.id === target.id ? { ...p, hp: p.hp + heal } : p));
  const journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: { target: target.id, heal },
  });
  return { state: { ...state, party, journal }, rejected: null };
}

/**
 * Gate обязательств §3.3 для RECORD/REROLL/LOCK (story-001 turn-machine,
 * ADR-0002): reducer потребляет ПОЛЯ выхода rollPolicy(state) (recordAllowed/
 * choicePoint/obligation/isDouble) — грани здесь не перечитываются, второй
 * реализации классификации нет (единый источник, control-manifest; тот же
 * предикат, что в legalActions — reject и легальность не расходятся).
 * Семантика (§3.3/R1/R3/E1, §3.6):
 * - RECORD — только при recordAllowed: точка выбора (1–2 незачётных без Дубля)
 *   ИЛИ Дубль с Нумератором у активного персонажа; при 3–4 незачётных запись
 *   запрещена и без Нумератора, и с ним;
 * - REROLL — легален в точке выбора и при любом обязательстве (§3.4 п.2):
 *   обязательство ограничивает СОСТАВ переброса (requiredDice), а не действие;
 *   цикл R3 замыкается именно броском — возврата к проверке без него нет;
 * - LOCK — только в точке выбора (§3.4 п.3); при обязательстве закрепление
 *   закрыто.
 * Нарушение — непустая русская причина; state возвращается ТОМ ЖЕ объектом
 * (referentially equal), RNG/журнал не тронуты (контракт reject, ADR-0002).
 * Каркасные NEXT_PHASE переходы сохранены для прочих действий (оркестрация
 * EVALUATE_ROLL/RECORD — turn-machine-004/007, начисление банка/урона здесь
 * нет); исходы REROLL поведенческие — applyReroll (story-005).
 */
function obligationRejection(state: RunState, type: ActionType): string | null {
  if (type !== 'RECORD' && type !== 'LOCK') return null; // REROLL легален при любом обязательстве
  const policy = rollPolicy(state);
  if (type === 'RECORD') {
    if (policy.recordAllowed) return null;
    if (policy.isDouble) {
      return 'Дубль на столе: обязателен переброс всей руки без Каменного; запись доступна только с Нумератором (§3.3)';
    }
    if (policy.obligation === 'reroll-all') {
      return 'Все кости на столе зачётные: обязателен переброс всей руки без Каменного с сохранением банка (§3.3), запись недоступна';
    }
    return 'На столе 3–4 незачётные кости: обязателен их переброс, запись недоступна (§3.3)';
  }
  if (policy.choicePoint) return null;
  return 'Выбора у игрока нет: обязателен переброс костей; закрепление доступно только в точке выбора (§3.3/§3.4)';
}

/**
 * Обработчик REROLL — полный набор и три исхода §3.4 п.2 (R4) (story-005
 * turn-machine; RULES.md §3.4 п.2/§3.3, ADR-0002, цикл R3, readings R4/R3 из
 * docs/OPEN_QUESTIONS.md). Состав берётся из rollPolicy(state).requiredDice —
 * единого источника состава броска (story-001): в точке выбора это ПОЛНЫЙ набор
 * незачётных костей (без Каменных/затопленных — E2/§8.4), при обязательстве —
 * состав обязательства (reroll-all — вся рука без Каменного). У действия нет
 * payload костей: канал сузить набор или включить зачётную грань отсутствует,
 * состав продиктован policy (ADR-0002 «обязательные броски используют состав,
 * продиктованный обязательством»), second classification в reducer нет.
 * Виртуальный бросок (паттерн applyVirtualRoll, ADR-0006): потребляет ТОЛЬКО
 * rng.playerRolls — nextInt на каждую кость состава; world сохраняется по
 * ссылке. Переброс снимает зачарование переброшенных костей (clearEnchantment,
 * classes-002, §3.2 «если кость перебросили» — включая Поджигание; без второй
 * классификации: фаза/журнал ниже). Кости вне состава сохраняются по ссылке —
 * Каменный/затопленные остаются той же гранью (E2/§8.4). Замена граней
 * инвалидирует оверрайд ГМа (контракт story-003: граней нет тех же — авто
 * разбивка новых). Банк не обнуляется и не закрепляется (закрепление — только
 * LOCK, story-006; история сохранённых в банке экземпляров не переписывается).
 * Исходы §3.4 п.2 (R4) — по числу зачётных среди НОВЫХ граней переброшенных
 * (countScoringFaces — единый источник §1 через предикат policy):
 * - ни одной зачётной → предшественник сгорания §3.5 (реализация —
 *   turn-machine-008): фаза 'accepted' — окно до оценки, где легальны
 *   EVALUATE_ROLL (классификация §3.2 п.4 — turn-machine-004) и CLOCK_REROLL
 *   (E8 — предложение до сгорания); журнал фиксирует классификацию сгорания
 *   (params: исход, состав, число зачётных — consumes 004/008);
 * - часть зачётных → фаза 'choice' — возврат в точку выбора (§3.4 п.2);
 * - все зачётные → возврат к ПРОВЕРКЕ обязательств (фаза 'choice', новый стол
 *   классифицируется rollPolicy): при обязательстве reroll-all RECORD/LOCK
 *   закрыты gate'ом obligationRejection — единственный выход окна REROLL
 *   (цикл R3 замыкается броском — сюда уже выполнен: потоки продвинуты, грани
 *   заменены, возврата к проверке без броска нет); при остаточных незачётных
 *   гранях Каменных/затопленных костей — точка выбора с тремя действиями.
 * Вырожденный случай: пустой состав (пустой стол «каркасной» точки выбора либо
 * все незачётные — Каменные/затопленные) — броска нет: каркасный переход
 * NEXT_PHASE, стол/RNG/оверрайд не тронуты.
 */
function applyReroll(state: RunState, action: Extract<Action, { type: 'REROLL' }>): Transition {
  const composition = rollPolicy(state).requiredDice;
  if (composition.length === 0) {
    const journal = appendEvent(state.journal, {
      type: action.type,
      text: ACTION_JOURNAL_TEXT[action.type],
    });
    return { state: { ...state, phase: NEXT_PHASE[action.type] ?? state.phase, journal }, rejected: null };
  }
  let rolls: RngState = state.rng.playerRolls;
  const drawn = new Map<DieId, Face>();
  for (const id of composition) {
    const draw = nextInt(rolls, D6_BOUND);
    rolls = draw.stream;
    drawn.set(id, draw.value + D6_BASE);
  }
  let facesChanged = false;
  const table = state.table.map((d) => {
    const newFace = drawn.get(d.id);
    if (newFace === undefined) return d;
    const { face: current } = d;
    if (newFace !== current) facesChanged = true;
    return { ...clearEnchantment(d), face: newFace };
  });
  const total = composition.length;
  const scoring = countScoringFaces([...drawn.values()]);
  const unscoring = total - scoring;
  let rolled: RunState = {
    ...state,
    table,
    rng: { world: state.rng.world, playerRolls: rolls },
  };
  let journal = state.journal;
  if (facesChanged && state.overrideBreakdown != null) {
    rolled = { ...rolled, overrideBreakdown: null };
    journal = appendEvent(journal, {
      type: action.type,
      text: 'Оверрайд ГМа инвалидирован: замена граней перебросом, авто-разбивка новых граней',
    });
  }
  // Исходы R4 (без числовых литералов ADR-0008): сгорание ⟺ зачётных ровно
  // столько, сколько не зачётных == весь состав; все зачётные ⟺ scoring === total.
  const burnout = unscoring === total;
  const allScoring = scoring === total;
  const phase: Phase = burnout ? 'accepted' : 'choice';
  const outcome = burnout ? 'burnout' : allScoring ? 'obligation' : 'partial';
  const text = burnout
    ? 'Переброс: ни одной зачётной среди переброшенных — банк сгорает (§3.4 п.2, §3.5)'
    : allScoring
      ? 'Переброс: все переброшенные кости зачётные — банк сохранён, возврат к проверке обязательств (§3.4 п.2, §3.3/R3)'
      : 'Переброс: часть переброшенных костей зачётные — возврат в точку выбора (§3.4 п.2)';
  const params: Record<string, string | number | boolean> = allScoring
    ? { outcome, rerolled: total, scoring, obligation: rollPolicy(rolled).obligation }
    : { outcome, rerolled: total, scoring };
  journal = appendEvent(journal, { type: action.type, text, params });
  return { state: { ...rolled, phase, journal }, rejected: null };
}

/**
 * Карандаш (E14, RULES.md §3.4 [УТОЧНЕНО]/§10): itemId реестра items.pencil —
 * артефакт АКТИВНОГО персонажа (inventory §5: личные предметы). Значение —
 * идентификатор, не игровое число (ADR-0008).
 */
const PENCIL_ITEM: ItemId = 'pencil';

/**
 * Слот Карандаша (E14): «Карандаш даёт ещё одно закрепление» — единица поверх
 * базового лимита. Сам базовый лимит читается из реестра
 * (registry.constants.base_lock_limit, ADR-0008), отдельного числового поля для
 * бонуса Карандаша в реестре нет (items.pencil несёт category/notes), поэтому
 * каноническая единица объявлена здесь и освобождена записью allowlist'а
 * сканера хардкода (файл + паттерн строки, не глобальное сокрытие).
 */
const PENCIL_EXTRA_LOCKS = 1;

/**
 * Лимит закреплений за бой (E14): base_lock_limit из реестра + слот Карандаша у
 * активного персонажа. Артефакты берутся из поля выхода rollPolicy(state) —
 * единого источника контекста активного персонажа (ADR-0002: reducer потребляет
 * ВЫХОД policy, второй обход party здесь нет); Карандаш у другого персонажа
 * слота не даёт (§10: артефакт действует на владельца).
 */
function lockLimit(state: RunState): number {
  let limit = registry.constants.base_lock_limit;
  if (rollPolicy(state).artifacts.includes(PENCIL_ITEM)) limit += PENCIL_EXTRA_LOCKS;
  return limit;
}

/**
 * Снимок разбивки банка при закреплении (E14): глубокая копия сериализуемого
 * Breakdown — копируются массив и вложенные наборы костей экземпляров, поэтому
 * закреплённый снимок не разделяет изменяемые ссылки с «живой» разбивкой
 * текущего банка (серии бросков после закрепления его не касаются). Пустая
 * разбивка → пустой снимок; null остаётся маркером «закрепления ещё не было»
 * (схема Bank.lockedBreakdown: Breakdown | null).
 */
function snapshotBreakdown(breakdown: Breakdown): Breakdown {
  return breakdown.map((entry) => (entry.kind === 'combo' ? { ...entry, dice: [...entry.dice] } : { ...entry }));
}

/**
 * Обработчик LOCK — закрепление текущего банка §3.4 п.3 (story-006
 * turn-machine; RULES.md §3.4 [УТОЧНЕНО] E14/R5, ADR-0002/0008). Закрепление
 * делает текущий банк несгораемым: Bank.locked = Bank.current,
 * Bank.lockedBreakdown = снимок Bank.breakdown; множители НЕ применяются —
 * фиксируется только текущий банк. Повторное закрепление в пределах лимита
 * ОБНОВЛЯЕТ снимок текущим банком ЦЕЛИКОМ, ничего не прибавляя к прежнему
 * закреплённому (пример канона: накидал 100 → закрепил → ещё 100 → повторное
 * фиксирует 200, не 300).
 * Gate по слоям: фаза 'choice' — LEGAL_PHASES (проверка до обработчика),
 * точка выбора своего хода — obligationRejection (единый предикат с
 * legalActions, вызывается до диспетчеризации: вне точки выбора LOCK уже
 * отклонён), лимит E14 — здесь: израсходованные заряды ≥ lockLimit → отказ с
 * русской причиной, state ТОТ ЖЕ объект (referentially equal), RNG/журнал не
 * тронуты (контракт reject, ADR-0002). Зарядов боя нет (state.battle === null —
 * каркасные состояния вне боя): счётчик отсутствует, лимит неприменим; в бою
 * принятый LOCK расходует ровно один заряд (сброс charges — при начале нового
 * боя, Feature run).
 * LOCK не создаёт бросок и не завершает ход: фаза остаётся 'choice', активный
 * персонаж, номер хода, стол, партия и банк (current/breakdown) сохраняются по
 * ссылке, RNG не продвигается (случайность действию не нужна, ADR-0006),
 * журнал пополняется русской записью (ACTION_JOURNAL_TEXT.LOCK).
 * Сгорание закрепа (урон = закреплённая часть, обнуление обеих частей §3.5/R5)
 * — turn-machine-008; обнуление закреплённого при ЗАПИСИ — turn-machine-007.
 */
function applyLock(state: RunState, action: Extract<Action, { type: 'LOCK' }>): Transition {
  const limit = lockLimit(state);
  const battle = state.battle;
  const used = battle === null ? null : battle.charges.locksUsed;
  if (used !== null && used >= limit) {
    return {
      state,
      rejected: `Лимит закреплений исчерпан: за бой доступно не более ${limit} (§3.4 п.3/E14; Карандаш даёт ещё одно)`,
    };
  }
  const { current, breakdown } = state.bank;
  const bank: Bank = { ...state.bank, locked: current, lockedBreakdown: snapshotBreakdown(breakdown) };
  const nextBattle: BattleState | null = battle === null
    ? null
    : { ...battle, charges: { ...battle.charges, locksUsed: battle.charges.locksUsed + 1 } };
  const journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: nextBattle === null
      ? { locked: current }
      : { locked: current, locksUsed: nextBattle.charges.locksUsed },
  });
  // Фаза/активный персонаж/стол/RNG — сохранены (LOCK вне цикла броска, §3.4 п.3).
  return { state: { ...state, bank, battle: nextBattle, journal }, rejected: null };
}

/**
 * Обработчик RECORD — ЗАПИСАТЬ §3.4 п.1 (story-007 turn-machine; RULES.md
 * §3.4 п.1/§4/§12 E2/§8.4 Q9; TR-turn-machine-009; ADR-0002/0007). Урон врагу
 * равен текущему банку с множителями §4: ОДИН computeDamage на ЕДИНОЙ сборке
 * buildDamageContext(state) — превью damage-order-008 (previewDamage) и факт
 * записи считают один и тот же контекст при неизменном состоянии (AC-5,
 * ADR-0007: bank.current как величина урона не читается, второй формулы/
 * второго расчёта в обработчике нет). Мгновенные величины (Электризация —
 * classes-005, Ледяной/Магмовый — Feature dice-types) резолвятся расширением
 * ЭТОЙ единой сборки владеющими stories (шапка damage-context.ts), не
 * отдельным прогоном здесь: на Core-срезе instant пуст, превью=факт сохранён.
 * Gate по слоям: фаза 'choice' — LEGAL_PHASES (до обработчика), легальность
 * записи — obligationRejection (recordAllowed: точка выбора 1–2 незачётных
 * ИЛИ Дубль с Нумератором; 3–4 незачётные/обязательство без Нумератора —
 * reject с русской причиной, state referentially equal; единый предикат с
 * legalActions §3.3, вызывается до диспетчеризации).
 * Переходы §3.4 п.1 (иммутабельно, новые значения только на затронутых ветках):
 * - HP врага уменьшается на итог computeDamage БЕЗ клампинга (Q12); урон
 *   банком создаётся ТОЛЬКО при RECORD (другие действия банк в урон не
 *   конвертируют); без боя (battle null) HP не меняется и события урона не
 *   создаются (конвенция EVALUATE_ROLL/ENCHANT), обнуление/сброс фазы
 *   сохраняются; нулевой итог — battle той же ссылкой (без аллокации);
 * - банк обнуляется ПОЛНОСТЬЮ: Bank.current=0, breakdown=[] и закреплённая
 *   часть locked=0, lockedBreakdown=null (§3.4 п.1: при записи сгорает и
 *   закреп; схема blank-state/story-006);
 * - стол сбрасывается ЯВНЫМ переходом applyRecordReset (classes-007, E2):
 *   сброшенные кости уходят вместе с зачарованиями, Каменный остаётся той же
 *   ссылкой (слот/грань/enchant до конца боя), второй реализации сброса нет;
 * - Пустыня (§8.4, Q9/E22): при ЗАПИСИ устанавливается desertRevealed=true
 *   (раскрытие разбивки/суммы; предикат видимости — scoring/visibility,
 *   расчёт урона видимость не меняет); вне Пустыни поле не трогается;
 * - журнал: русская строка действия (ACTION_JOURNAL_TEXT.RECORD, params —
 *   итог урона) + отдельное событие на каждый экземпляр урона записи
 *   (recordDamageEvents, damage-order-009), порядок «действие → урон» как в
 *   ENCHANT/EVALUATE_ROLL; reject журнал не пополняет (ADR-0002);
 * - хвост конца хода: ЗАМЫКАЕТСЯ атомарной цепочкой endTurnChain §3.7
 *   (story-009: отсутствие второго тика Поджигания R8 → атака врага → Шипы/
 *   самоурон E5 → Проклятый дом → смерть партии → смерть врага → инициатива →
 *   Болото) ВНУТРИ ЭТОГО ЖЕ reduce — наблюдаемого промежуточного состояния
 *   нет (TR-ux-021). Запись сама случайности не потребляет (раскол
 *   Обсидианового извлечён при оценке story-004); мировой RNG двигает только
 *   атака врага шага 2 цепочки (ADR-0006).
 */
function applyRecord(state: RunState, action: Extract<Action, { type: 'RECORD' }>): Transition {
  // Единая сборка и единственный расчёт (ADR-0007): тот же контекст, который
  // читает previewDamage (damage-order-008); превью = факт при неизменном state.
  const ctx = buildDamageContext(state);
  const result = computeDamage(ctx);
  const battle = state.battle;
  const nextBattle: BattleState | null =
    battle === null || result.total === 0
      ? battle
      : { ...battle, enemy: { ...battle.enemy, hp: battle.enemy.hp - result.total } };
  // Обнуление обеих частей банка (§3.4 п.1): текущей И закреплённой (R5-схема).
  const bank: Bank = { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] };
  let next: RunState = { ...state, bank, battle: nextBattle };
  // Q9/E22: раскрытие Пустыни при ЗАПИСИ (вне Пустыни поле не трогается).
  if (battle !== null && battle.location === 'desert' && next.desertRevealed !== true) {
    next = { ...next, desertRevealed: true };
  }
  // Явный переход classes-007: сброс стола, Каменный той же ссылкой (E2).
  next = applyRecordReset(next);
  let journal = appendEvent(next.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: { damage: result.total },
  });
  if (battle !== null) {
    for (const event of recordDamageEvents(result, ctx.enemy)) {
      journal = appendEvent(journal, event);
    }
  }
  // Хвост: атомарная цепочка конца хода §3.7 (story-009) — в этом же reduce.
  // story-010 ручной канал: pending ENTER_ENEMY_FACES потребляется однократно —
  // снимается с BattleState и подаётся шагу 2 как attackFaces (цепочка применяет
  // урон, RNG не двигается); без pending — автоцепочка, поведение story-009
  // (мировой RNG). При R6-пропуске шага 2 ввод аннулируется вместе с pending.
  const pendingFaces = next.battle?.pendingEnemyFaces ?? null;
  let chainState: RunState = { ...next, journal };
  if (pendingFaces !== null && chainState.battle !== null) {
    const { pendingEnemyFaces: _consumedFaces, ...battleCleared } = chainState.battle;
    void _consumedFaces;
    chainState = { ...chainState, battle: battleCleared };
  }
  return { state: endTurnChain(chainState, pendingFaces === null ? {} : { attackFaces: pendingFaces }).state, rejected: null };
}

/**
 * Обработчик EVALUATE_ROLL — суб-порядок §3.2 в ОДНОМ атомарном reduce
 * (story-004 turn-machine; RULES.md §3.2/§3.3/§6.1–6.3, §4 E4/E6, §12;
 * ADR-0002 ревизия 2026-11-20 + ADR-0007; TR-turn-machine-004, TR-dice-scoring-003,
 * TR-ux-021 — наблюдаемого промежуточного состояния нет).
 * Фазовый gate 'accepted' (окно «принят, не оценён») проверяет reduce
 * (LEGAL_PHASES); окно Мага к этому моменту закрыто: ENCHANT уже наложен в окне
 * (classes-002), пропуск = отсутствие ENCHANT; Оледенение нанесло урон сразу
 * при наложении — здесь второго урона Оледенения нет. Порядок шагов фиксирован:
 * (а) оценка/банк → (в) Стеклянный/Обсидиановый (урон → банк → разрушение/раскол)
 * → (г) мгновенный Рыцарь → (д) тик Поджигания → (е) сгорание/обязательство.
 * Перестановка/пропуск шагов запрещены (control-manifest), каждый шаг — отдельная
 * запись журнала в этом же порядке (damage-order-009), replay воспроизводим.
 *
 * (а) Оценка по ФАКТИЧЕСКИМ граням стола (после всех замен; GM_OVERRIDE при замене
 * уже инвалидирован — story-003): разбивка = overrideBreakdown ?? авто scoreRoll,
 * пересчёта задним числом нет. Авто-разбивка переводится из позиционных die-N в
 * идентификаторы стола (банк/таргетинг E4 адресуют реальные экземпляры). Банк:
 * current += сумма выбранной разбивки, breakdown += экземпляры РАЗДЕЛЬНО
 * (поэкземплярно, без свёртки в число — TR-dice-scoring-003, §4 поэкземплярная
 * прокачка). Оверрайд потреблён: overrideBreakdown=null (иначе превью RECORD
 * видело бы разбивку одного броска вместо всего банка).
 *
 * (в) Стеклянный/Обсидиановый — мгновенный урон своей комбинации через
 * computeDamage на фактическом контексте (tableDice/multiplierDice из единой
 * buildDamageContext; величина × ситуативные множители, стаки ×2×2). Порядок E4:
 * урон комбинации → обновление банка → разрушение/раскол. Комбинация с кубиком-
 * множителем банкуется с ситуативными множителями (канон §4: `1,1,1,5,2`, одна 1 —
 * Стеклянный → мгновенно 200, банк 205; две 1 — Стеклянные → мгновенно 400, банк
 * 405): умноженная величина — base ситуативного экземпляра computeDamage (единый
 * источник стаков, второй формулы ×2 в reducer нет). Разрушенный Стеклянный
 * выводится со стола; Обсидиановый выводится ТОЛЬКО при расколе (нерасколовшийся
 * остаётся). Раскол: splitDraw = nextInt(world, D6_BOUND) + D6_BASE — МИРОВОЙ RNG
 * (ADR-0006), и world продвигается РОВНО на один draw и ТОЛЬКО при фактическом
 * срабатывании Обсидианового (участие в комбинации определяет computeDamage —
 * второй классификации/проверки граней в reducer нет); без срабатывания world
 * сохраняется тем же объектом. При расколе (splitDraw === минимальная грань домена)
 * отдельный экземпляр грань×obsidian_split_multiplier считает computeDamage.
 *
 * (г) Рыцарь E6: предикат knightInstant (classes-001: первый ЛИЧНЫЙ бросок/порог
 * уровня, число костей броска — незатопленные кости стола) → instant source
 * 'knight' с amount = полная сумма разбивки с прокачкой своих экземпляров (Σ base
 * экземпляров записи из computeDamage — единый источник шкал §7). computeDamage
 * прогоняет её полным конвейером множителей банка; ОЧКИ ОСТАЮТСЯ В БАНКЕ (урон —
 * дополнительный, банк не снимается). markKnightFirstRoll отмечает личный бросок
 * независимо от срабатывания (classes-001).
 *
 * (д) Тик Поджигания R8 — tickBurn на столе ПОСЛЕ разрушения/раскола: горящие
 * кости → мгновенный огонь по врагу (Σ граней × множитель Мага владельца), без
 * множителей банка; без горящих костей тика нет (пустой результат, HP не меняется).
 * Оледенение с горящих уже снято заменой при наложении (classes-002).
 *
 * HP врага уменьшается на сумму мгновенных экземпляров (ситуативные + раскол +
 * Рыцарь + тик) без клампинга (Q12); урон ЗАПИСИ (record-экземпляры) здесь врагу
 * НЕ наносится — запись выполняет RECORD (turn-machine-007). Без боя (battle null)
 * HP/события урона не создаются, механика банка/стола/классификации сохраняется.
 * RNG: playerRolls не тронут (оценка не бросок), world — только раскол.
 *
 * (е) Сгорание: 0 зачётных граней броска (countScoringFaces — единый предикат §1,
 * второй классификации в reducer нет) → предшественник §3.5: фаза 'accepted'
 * (окно Часов E8 и дооценки), классификация outcome:'burnout' в журнале (паттерн
 * story-005). Исполнение (turn-machine-008): повторный EVALUATE_ROLL в состоянии с
 * маркером burnoutPending исполняет §3.5 в applyBurnout (закреп → computeDamage на
 * locked-канале, обе части в 0, стол сохранён R2, хвост конца хода); без закрепа —
 * урон 0 без вызова, нулевое событие emptyBurnEvent. CLOCK_REROLL (E8) перехватывает
 * до исполнения (то же окно). Иначе → классификация обязательства rollPolicy на
 * НОВОМ столе (после вывода кубиков): фаза 'choice'; при reroll-all/reroll-unscoring
 * RECORD/LOCK закрыты gate'ом obligationRejection (цикл R3 замыкается броском).
 */
function applyEvaluateRoll(state: RunState, action: Extract<Action, { type: 'EVALUATE_ROLL' }>): Transition {
  // Исполнение сгорания §3.5 (turn-machine-008): повторная оценка в состоянии-
  // предшественнике (маркер burnoutPending — последний ивент журнала классифицирован
  // исходом 'burnout': story-004 «0 зачётных в броске» или story-005 «ни одной зачётной
  // среди переброшенных») НЕ перечитывает стол: закреплённый урон (один computeDamage
  // на locked-канале buildDamageContext) → обе части банка в 0 → стол сохранён (R2)
  // → хвост-предшественник конца хода (фаза как NEXT_PHASE.RECORD; endTurnChain
  // §3.7 — story-009). Второго тика Поджигания/начисления банка/раскола здесь нет —
  // суб-порядок §3.2 выполнен классификацией; перехват Часов (E8) — CLOCK_REROLL
  // ДО этого исполнения (тот же маркер, окно 'accepted').
  if (burnoutPending(state)) {
    return applyBurnout(state, action);
  }
  const faces = state.table.map(({ face }) => face);
  const indexToId = new Map<DieId, DieId>(state.table.map((d, i) => [positionalDieId(i), d.id]));
  const auto: Breakdown = scoreRoll(faces).breakdown.map((e) =>
    e.kind === 'single'
      ? { ...e, die: indexToId.get(e.die) ?? e.die }
      : { ...e, dice: e.dice.map((id) => indexToId.get(id) ?? id) },
  );
  const selected: Breakdown = state.overrideBreakdown ?? auto;
  const baseCtx = buildDamageContext(state);
  const factCtx: DamageContext = { ...baseCtx, breakdown: selected, instant: [] };

  // Первый проход (без раскола): срабатывание Обсидианового и базы записи для
  // величины Рыцаря. splitDraw извлекается только при срабатывании (world не
  // расходуется на превью/отсутствие комбинации с Обсидиановым).
  const first = computeDamage(factCtx);
  const obsidianTriggered = first.instances.some((i) => i.origin === 'instant' && i.source === 'obsidian');
  let world: RngState = state.rng.world;
  let splitDraw: number | undefined;
  if (obsidianTriggered) {
    const draw = nextInt(world, D6_BOUND);
    world = draw.stream;
    splitDraw = draw.value + D6_BASE;
  }

  const activeCharacter = state.party.find((p) => p.id === state.active) ?? null;
  const battle = state.battle;
  const knightFires = activeCharacter !== null && battle !== null && knightInstant(
    activeCharacter,
    state.table.filter((d) => !d.flooded).length,
    isFirstPersonalRoll(battle, activeCharacter.id),
  );
  const knightAmount = first.instances.reduce((sum, i) => (i.origin === 'record' ? sum + i.base : sum), 0);
  const instant: readonly InstantEffect[] = knightFires ? [{ source: 'knight', amount: knightAmount }] : [];
  const evaluated = computeDamage({ ...factCtx, splitDraw, instant });

  // Ситуативные экземпляры (Стеклянный/Обсидиановый + раскол): умноженные очки
  // комбинации для банка и набор выводимых кубиков (E4 — после урона и банка).
  const multiplied = new Map<DieId, number>();
  const removed = new Set<DieId>();
  const situational: DamageInstanceResult[] = [];
  let splitCount = 0;
  for (const inst of evaluated.instances) {
    if (inst.situationalDie === undefined) continue;
    situational.push(inst);
    if (inst.splitsDie === true) {
      removed.add(inst.situationalDie);
      splitCount += 1;
    } else {
      multiplied.set(inst.situationalDie, inst.base);
      if (inst.source !== 'obsidian') removed.add(inst.situationalDie);
    }
  }
  const bankEntries: Breakdown = selected.map((entry) => {
    if (entry.kind !== 'combo') return entry;
    for (const id of entry.dice) {
      const score = multiplied.get(id);
      if (score !== undefined) return { ...entry, score };
    }
    return entry;
  });
  const baseSum = selected.reduce((sum, e) => sum + e.score, 0);
  const bankedSum = bankEntries.reduce((sum, e) => sum + e.score, 0);
  const bank: Bank = {
    ...state.bank,
    current: state.bank.current + bankedSum,
    breakdown: [...state.bank.breakdown, ...bankEntries],
  };
  const table = removed.size === 0 ? state.table : state.table.filter((d) => !removed.has(d.id));

  const knightInstance = evaluated.instances.find((i) => i.origin === 'instant' && i.source === 'knight');
  const situationalTotal = situational.reduce((sum, i) => sum + i.amount, 0);
  const knightTotal = knightInstance?.amount ?? 0;
  const burn = tickBurn(table, state.party, factCtx);
  const hpLoss = situationalTotal + knightTotal + burn.total;
  const knightFirstRoll = battle === null || activeCharacter === null
    ? null
    : markKnightFirstRoll(battle, activeCharacter);
  // Иммутабельность без лишних аллокаций: бой меняется только при мгновенном
  // уроне либо отметке первого броска Рыцаря; иначе — та же ссылка.
  const nextBattle: BattleState | null = battle === null ? null
    : hpLoss === 0 && knightFirstRoll === battle.knightFirstRoll ? battle
    : {
      ...battle,
      enemy: hpLoss === 0 ? battle.enemy : { ...battle.enemy, hp: battle.enemy.hp - hpLoss },
      knightFirstRoll: knightFirstRoll ?? battle.knightFirstRoll,
    };

  // Журнал суб-порядка (фиксированный порядок, damage-order-009): оценка/банк →
  // ситуативный урон → обновление банка/вывод кубиков (E4) → Рыцарь → тик → исход.
  let journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: {
      score: baseSum,
      banked: bankedSum,
      entries: bankEntries.length,
      override: state.overrideBreakdown != null,
    },
  });
  if (battle !== null) {
    for (const event of recordDamageEvents({ instances: situational, total: situationalTotal }, baseCtx.enemy)) {
      journal = appendEvent(journal, event);
    }
  }
  if (situational.length > 0) {
    journal = appendEvent(journal, {
      type: action.type,
      text: 'Ситуативные кубики: урон комбинации нанесён, банк обновлён, кубики выведены (E4: урон → банк → разрушение)',
      params: { bankBonus: bankedSum - baseSum, destroyed: removed.size, split: splitCount },
    });
  }
  if (battle !== null && knightInstance !== undefined) {
    for (const event of recordDamageEvents({ instances: [knightInstance], total: knightTotal }, baseCtx.enemy)) {
      journal = appendEvent(journal, event);
    }
  }
  if (battle !== null) {
    for (const event of recordDamageEvents(burn, baseCtx.enemy)) {
      journal = appendEvent(journal, event);
    }
  }

  const evaluatedState: RunState = {
    ...state,
    table,
    bank,
    battle: nextBattle,
    rng: world === state.rng.world ? state.rng : { world, playerRolls: state.rng.playerRolls },
    overrideBreakdown: null,
  };
  const scoring = countScoringFaces(faces);
  // Сгорание — исход БРОСКА без зачётных граней (§3.2 п.4). Пустой стол — не
  // бросок: вырожденное состояние каркаса классифицируется rollPolicy (пустой
  // стол в 'choice' — без обязательств), сгорания и конца хода из него нет.
  if (faces.length !== 0 && scoring === 0) {
    // Предшественник сгорания §3.5 (обработчик — turn-machine-008): фаза
    // 'accepted' (окно Часов E8), банк не обнулён, закреплённый урон не нанесён.
    // Исполнение §3.5 — повторный EVALUATE_ROLL (маркер burnoutPending →
    // applyBurnout выше) либо перехват CLOCK_REROLL (E8) до него.
    journal = appendEvent(journal, {
      type: action.type,
      text: 'Бросок без единой зачётной грани: сгорание (§3.2 п.4, §3.5)',
      params: { outcome: 'burnout', scoring },
    });
    return { state: { ...evaluatedState, phase: 'accepted', journal }, rejected: null };
  }
  const policy = rollPolicy({ ...evaluatedState, phase: 'choice' });
  const text = policy.obligation === 'reroll-all'
    ? 'Обязательство: переброс всей руки без Каменного, банк сохраняется (§3.3/R3)'
    : policy.obligation === 'reroll-unscoring'
      ? 'Обязательство: переброс незачётных костей (§3.3: 3–4 незачётные)'
      : 'Точка выбора: запись, переброс незачётных или закрепление (§3.4)';
  journal = appendEvent(journal, {
    type: action.type,
    text,
    params: {
      outcome: policy.obligation === 'choice' ? 'choice' : 'obligation',
      obligation: policy.obligation,
      scoring,
    },
  });
  return { state: { ...evaluatedState, phase: 'choice', journal }, rejected: null };
}

/**
 * Обработчик сгорания §3.5 (turn-machine-008; RULES.md §3.5 [УТОЧНЕНО]/§3.4 п.2
 * R4/R5, docs/OPEN_QUESTIONS.md R2/R5, ADR-0002/0007; TR-turn-machine-010).
 * Исполняется ВТОРЫМ EVALUATE_ROLL в состоянии-предшественнике: маркер
 * burnoutPending (policy — последний ивент журнала outcome 'burnout',
 * классификация story-004 «0 зачётных в броске» или story-005/008 «ни одной
 * зачётной среди переброшенных»). Суб-порядок §3.2 выполнен классификацией
 * (начисление/ситуативные/Рыцарь/тик уже в журнале и банке); здесь ВТОРОГО
 * начисления, второго тика Поджигания (control-manifest: запрещено) и
 * потребления RNG нет (world и playerRolls — те же объекты).
 * Переходы §3.5 (иммутабельно, новые значения только на затронутых ветках):
 * - урон = закреплённая часть с множителями §4: ОДИН computeDamage на
 *   locked-канале единой сборки buildDamageContext — breakdown заменяется на
 *   Bank.lockedBreakdown (мгновенных эффектов нет: instant пуст, второй
 *   формулы нет, ADR-0007); закреплённый урон — отдельный physical-экземпляр,
 *   проходит Крестик/иммунитет/уязвимость/фильтр Призрачного конвейером
 *   computeDamage (damage-order-003/004, AC-4/R5); enemy.hp -= итог без
 *   клампинга (Q12) только при ненулевом итоге (нулевой итог/нет боя — бой
 *   той же ссылкой);
 * - без закрепа (locked=0 или снимка нет) — урон 0 БЕЗ вызова computeDamage
 *   (GDD edge case: «не создаёт положительный урон из пустого банка»), ход
 *   всё равно завершается (QA AC-1);
 * - обе части банка обнуляются: current=0, locked=0, lockedBreakdown=null,
 *   breakdown=[] (§3.5/R5 — сгорает и закреплённое);
 * - стол НЕ сбрасывается (R2): state.table остаётся ТЕМ ЖЕ объектом —
 *   следующий персонаж бросает только незачётные кости стола (rollPolicy
 *   §3.1 в фазе 'roll'); вся рука — лишь при пустом/сброшенном столе;
 * - Пустыня (§8.4/Q9/E22): раскрытие и при сгорании («раскрытие — при ЗАПИСИ
 *   и при сгорании, так как сгорание завершает ход без записи»);
 * - журнал: событие действия (русская строка §3.5, params locked/итог) +
 *   поэкземплярные события закрепа burnEvents (damage-order-009); пустой
 *   закреп — единственная нулевая запись emptyBurnEvent («Сгорание:
 *   закреплённая часть пуста, урон 0»), не пропускается; без боя события
 *   урона не создаются (конвенция RECORD);
 * - хвост: ЗАМЫКАЕТСЯ атомарной цепочкой endTurnChain §3.7 (story-009) в
 *   этом же reduce (переход активного/атака врага/проверки смерти — она же;
 *   без RNG в самом сгорании, мировой поток двигает только шаг 2 цепочки).
 */
function applyBurnout(state: RunState, action: Extract<Action, { type: 'EVALUATE_ROLL' }>): Transition {
  const battle = state.battle;
  const { locked, lockedBreakdown } = state.bank;
  // Единая сборка locked-каналом (ADR-0007): тот же enemy-контекст, что читает
  // превью, разбивка — закреплённый снимок (null → пусто).
  const lockedCtx: DamageContext = { ...buildDamageContext(state), breakdown: lockedBreakdown ?? [], instant: [] };
  // ОДИН computeDamage — только при реальном закрепе (без закрепа вызова нет).
  const hasStrike = locked > 0 && lockedBreakdown !== null;
  const strike = hasStrike ? computeDamage(lockedCtx) : { instances: [], total: 0 };
  const dealt = strike.total;
  const nextBattle: BattleState | null =
    battle === null || dealt === 0
      ? battle
      : { ...battle, enemy: { ...battle.enemy, hp: battle.enemy.hp - dealt } };
  const burnedBank: Bank = { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] };
  let next: RunState = { ...state, bank: burnedBank, battle: nextBattle };
  if (battle !== null && battle.location === 'desert' && next.desertRevealed !== true) {
    next = { ...next, desertRevealed: true };
  }
  let journal = appendEvent(next.journal, {
    type: action.type,
    text: 'Сгорание §3.5: урон закреплённой частью банка, обе части обнулены, конец хода (стол сохранён, R2)',
    params: { outcome: 'burnout-executed', locked, damage: dealt },
  });
  if (battle !== null) {
    // Контракт damage-journal (story-009): пустая закреплённая часть — единственная
    // нулевая запись emptyBurnEvent («Сгорание: закреплённая часть пуста, урон 0»),
    // закреп > 0 — поэкземплярные burnDamageEvents (обнулённые иммунитетом/фильтром
    // — с русской причиной, AC-4/R5); пропуск нулевого события запрещён.
    const strikeEvents = hasStrike ? burnDamageEvents(strike, lockedCtx.enemy) : [emptyBurnEvent()];
    for (const event of strikeEvents) {
      journal = appendEvent(journal, event);
    }
  }
  // Хвост: атомарная цепочка конца хода §3.7 (story-009) — в этом же reduce;
  // стол — state.table той же ссылкой, сброса нет (R2, цепочку не трогает).
  // story-010 ручной канал: pending ENTER_ENEMY_FACES потребляется однократно —
  // снимается с BattleState и подаётся шагу 2 как attackFaces (цепочка применяет
  // урон, RNG не двигается); без pending — автоцепочка, поведение story-009
  // (мировой RNG). При R6-пропуске шага 2 ввод аннулируется вместе с pending.
  const pendingFaces = next.battle?.pendingEnemyFaces ?? null;
  let chainState: RunState = { ...next, journal };
  if (pendingFaces !== null && chainState.battle !== null) {
    const { pendingEnemyFaces: _consumedFaces, ...battleCleared } = chainState.battle;
    void _consumedFaces;
    chainState = { ...chainState, battle: battleCleared };
  }
  return { state: endTurnChain(chainState, pendingFaces === null ? {} : { attackFaces: pendingFaces }).state, rejected: null };
}

/**
 * Конец хода §3.7 — атомарная цепочка семи шагов (turn-machine-009; RULES.md
 * §3.7/§3.8 [УТОЧНЕНО] R6/R7/E5/E17/Q8; ADR-0002/0006/0007; TR-turn-machine-011,
 * TR-ux-021 — наблюдаемого промежуточного состояния нет: вся цепочка исполняется
 * ВНУТРИ одного reduce как хвост RECORD/сгорания). Порядок фиксирован, без
 * перестановки и без проверки смерти после каждого события (control-manifest):
 *
 * 1. Поджигание — В ЦЕПОЧКЕ НЕ ТИКАЕТ: §3.7 шаг 1 устарел, тик выполняется
 *    ровно один раз после каждого броска (R8, classes-004/turn-machine-004 —
 *    EVALUATE_ROLL); второго тика здесь нет (запрещено manifest).
 * 2. Враг атакует персонажа, чей ход закончился (state.active на входе).
 *    HP врага ≤ 0 → шаг пропускается (R6), последующие шаги НЕ сдвигаются.
 *    Грани: auto — МИРОВОЙ RNG nextInt(world, 6) + base на каждый кубик
 *    enemy.diceCount (ADR-0006; поток игрока не трогается); ручной канал
 *    options.attackFaces — контракт story-010 ENTER_ENEMY_FACES (auto-rolls
 *    off, E3), RNG не потребляется. raw = сумма граней + options.attackModifiers
 *    (модификаторы нежити/разновидности — контракт-параметр Feature run).
 *    Урон активному — applyIncomingDamage (damage-order-007, Кетамин/без
 *    клампинга), событие enemyAttackEvent (damage-order-009 — отдельная запись).
 *    enemyDiceHistory (AC-4, story-010) = фактические грани д6 атаки независимо
 *    от источника (RNG/attackFaces), замена последнего завершённого хода.
 * 3. Шипастый: ответный урон options.thornsRaw (Feature run: д6×этаж, мировой
 *    RNG вне цепочки) тому же персонажу — даже если враг мёртв (R6, AC-2).
 *    Самоурон нежити E5: undeadSelfDamage по dealt шага 2 (Крестик + нежить);
 *    величина — ровно фактический урон персонажу (модификаторы персонажа/
 *    местности повторно НЕ применяются), физический, не святой, отдельным
 *    экземпляром минусуется из HP врага (стакается с Шипами, damage-order-007).
 *    Без атаки (R6/нет боя) dealt нет — самоурона нет.
 * 4. Проклятый старый дом: лечение нежити (isUndeadMonster) величиной
 *    options.locationHeal (10% maxHp — Feature run) ТОЛЬКО при HP врага > 0;
 *    HP ≤ 0 → шаг пропускается (канон §3.7 п.4), бой завершается на шаге 6.
 *    Локация читается из battle.location — вне Проклятого дома параметр не
 *    действует (вторая реализация величины запрещена).
 * 5. Проверка смерти партии: все hp ≤ 0 → фаза 'lost' (обнуление забега —
 *    NEW_RUN, §5.4; цепочка здесь завершается — шагов 6/7 нет); смерть одного
 *    выбивает из инициативы (R7), забег продолжается. Новые трупы журналируются
 *    CHARACTER_DEATH; проверка выполняется ОДИН РАЗ здесь, а не после каждого
 *    события урона выше (control-manifest, AC-4 edge).
 * 6. Проверка смерти врага: HP ≤ 0 → бой завершён (applyBattleEnd classes-007:
 *    стол очищается ПОЛНОСТЬЮ включая Каменный, battle → null) и награда §9.1
 *    ОДНИМ событием battle-reward; «однократно» структурно: после шага 6 боя
 *    нет, повторный вход цепочки награду не эмитирует. Выдача содержимого
 *    (золото/сундук) — Feature rewards, контракт — событие/завершение боя.
 * 7. Инициатива §3.8: очередь Кофе (E17) старшая — дополнительный ход сразу
 *    после текущего, враг между ходами НЕ ходит (шаг 2 уже выполнен один раз),
 *    Кофе стакается (очередь потребляется по одному живому элементу; мёртвые
 *    записи выбывают); иначе ход следующему живому по инициативе, мёртвые
 *    пропущены (R7; шаг отсчитывается от позиции завершившего ход до фильтра).
 *    Хвост — состояние ожидания броска следующего хода (фаза NEXT_PHASE.RECORD
 *    = 'roll', состав — rollPolicy story-003, enterTurn-предшественник).
 *    Болото (Q8): затопление первого нестандартного кубика (Feature run) —
 *    СТРОГО после шага 7: цепочка не читается завершённой на шаге 7.
 *
 * Чистота (ADR-0002): вход не мутируется, новые значения только на затронутых
 * ветках; случайность — только мировой RNG шага 2 (детерминирована сидом);
 * RNG игрока (playerRolls) цепочкой не двигается никогда. Reject-каналов нет:
 * вызывается только из хвостов принятых RECORD/сгорания. Локальные помощники
 * живучести — второй копии предикатов turn/turn-start.ts нет (hp > 0, §5);
 * модуль NOT imported в reducer-граф ради замораженных мутационных харнессов.
 * Internal (ADR-0002): экспортируется для тестов соседних stories, из
 * публичного index пакета не re-экспортируется.
 */
export interface EndTurnChainOptions {
  /** Ручной ввод граней атаки врага (контракт story-010 ENTER_ENEMY_FACES); отсутствие — auto-rolls мировой RNG. */
  readonly attackFaces?: Readonly<Record<EnemyDieId, Face>>;
  /** Модификаторы атаки нежити/разновидности к сумме граней (контракт Feature run; RULES.md §8.3/§8.4). */
  readonly attackModifiers?: number;
  /** Ответный урон Шипастого (Feature run: д6×этаж из мирового RNG); отсутствие — шипов нет. */
  readonly thornsRaw?: number;
  /** Лечение нежити в Проклятом доме (Feature run: 10% maxHp); применяется только при HP врага > 0. */
  readonly locationHeal?: number;
  /** Затопляемый в Болоте первый нестандартный кубик (Q8, Feature run, ≤1/бой); строго после шага 7. */
  readonly swampFloodDie?: DieId;
}

/** Наблюдаемые следы цепочки §3.7 (атомарный результат для оркестраторов/тестов). */
export interface EndTurnChainResult {
  /** Состояние после всех выполненных шагов (фаза 'roll' или 'lost'). */
  readonly state: RunState;
  /** Шаг 2 выполнен (враг атаковал; R6-пропуск — false). */
  readonly attacked: boolean;
  /** Шаг 6 выполнен: бой завершён, награда эмитирована однократно. */
  readonly battleEnded: boolean;
  /** Шаг 5: партия погибла полностью — фаза 'lost', шагов 6/7 нет. */
  readonly lost: boolean;
  /** Шаг 7: потребован дополнительный ход из очереди Кофе (E17). */
  readonly extraTurn: boolean;
}

/** Жив ли персонаж (hp > 0 — Q12 без клампинга, §5; тот же предикат, что turn-start). */
function isChainAlive(state: RunState, id: CharacterId): boolean {
  const character = state.party.find((c) => c.id === id);
  return character !== undefined && character.hp > 0;
}

/** Первый живой в порядке инициативы от индекса (по кругу, мёртвые пропущены, §3.8). */
function nextAliveInChain(
  state: RunState,
  order: readonly CharacterId[],
  fromIndex: number,
): CharacterId | null {
  if (order.length === 0) return null;
  const start = ((fromIndex % order.length) + order.length) % order.length;
  for (let i = 0; i < order.length; i++) {
    const candidate = order[(start + i) % order.length];
    if (candidate !== undefined && isChainAlive(state, candidate)) return candidate;
  }
  return null;
}

/** Сумма вручную введённых граней врага (детерминированный обход по ключам). */
function sumEnemyFaces(faces: Readonly<Record<EnemyDieId, Face>>): number {
  let sum = 0;
  for (const id of Object.keys(faces).sort()) {
    const face = faces[id];
    if (face !== undefined) sum += face;
  }
  return sum;
}

/** Фактические грани д6 ручного состава врага (тот же детерминированный обход
 * по ключам, что sumEnemyFaces: история и сумма согласованы по порядку, AC-4). */
function collectEnemyFaces(faces: Readonly<Record<EnemyDieId, Face>>): Face[] {
  const out: Face[] = [];
  for (const id of Object.keys(faces).sort()) {
    const face = faces[id];
    if (face !== undefined) out.push(face);
  }
  return out;
}

/**
 * Gate ENTER_ENEMY_FACES (story-010; RULES.md §8.3 E3/§3.7, ADR-0002 ревизия
 * 2026-11-20): атомарный ПОЛНЫЙ состав кубиков врага текущего события (атака;
 * Шипы — отдельный канал, не часть броска атаки) — число ключей обязано ровно
 * совпадать с enemy.diceCount: неполный и избыточный ввод отклоняются (частичный
 * состав запрещён control-manifest), грани — только домен д6 реестра (ADR-0008).
 * Мёртвый враг (hp ≤ 0): шаг 2 пропускается (R6), атака не совершает хода и
 * ручной ввод не требуется — reject. Вне боя (battle = null) состава кубиков
 * нет: ввод принимается как настройка окна без канала (конвенция полной
 * фазовой матрицы reducer_contract, story-006 AC-4). Возвращает русскую причину
 * либо null; выполняется ДО appendEvent — reject сохраняет state referentially
 * equal (ADR-0002).
 */
function enemyFacesRejection(state: RunState, faces: Readonly<Record<EnemyDieId, Face>>): string | null {
  const battle = state.battle;
  if (battle === null) return null;
  if (!enemyFacesWindow(state)) {
    return 'Враг повергнут (§3.7/R6): атака не совершает хода, ручной ввод граней не требуется';
  }
  const ids = Object.keys(faces);
  if (ids.length !== battle.enemy.diceCount) {
    return `Ввод не покрывает полный состав кубиков врага текущего события: требуется ровно ${battle.enemy.diceCount} граней д6 (§8.3/E3)`;
  }
  for (const id of ids) {
    const face = faces[id];
    if (face === undefined || !D6_FACE_SET.has(face)) {
      return 'Грань врага вне домена д6: допустимы только грани кубиков врага (§8.3/E3)';
    }
  }
  return null;
}

/**
 * Обработчик ENTER_ENEMY_FACES — ручной ввод граней атаки врага (story-010;
 * RULES.md §8.3 E3/§3.7, ADR-0002 ревизия 2026-11-20 + ADR-0006; TR-run-006,
 * TR-turn-machine-011). Действие меняет ТОЛЬКО источник граней: принятый
 * полный состав публикуется в battle.pendingEnemyFaces (сериализуемые данные
 * ввода текущего события, аналог staged-канала overrideBreakdown — НЕ режим:
 * флаг «Автоматические броски» app-local и в RunState не входит, ADR-0002;
 * SET_AUTO_ROLLS не меняет state/RNG/журнал — замороженный контракт story-006).
 * Хвосты RECORD/сгорания снимают pending и подают его шагом 2 endTurnChain как
 * options.attackFaces (цепочка применяет урон; enemyDiceHistory заполняется
 * фактическими гранями, AC-4). Потоки НЕ двигаются (грани явные, ADR-0006);
 * фаза не меняется (окно — незавершённый ход 'choice', LEGAL_PHASES); журнал —
 * русская запись действия с числом поставленных кубиков.
 * Gate auto-rolls off — по контексту (вторая ветвь «уточнить» Implementation
 * Notes): в авто-режиме ход завершается RECORD/сгоранием, шаг 2 уже катает
 * грани мировым RNG, и ENTER_ENEMY_FACES попадает ВНЕ окна 'choice' — фазовый
 * reject; панель в on-режиме ручной ввод не показывает (ux master-panel).
 * Повторный полный ввод ЗАМЕЩает pending (атомарность: composition целиком).
 */
function applyEnemyFaces(state: RunState, action: Extract<Action, { type: 'ENTER_ENEMY_FACES' }>): Transition {
  const rejection = enemyFacesRejection(state, action.faces);
  if (rejection !== null) {
    return { state, rejected: rejection };
  }
  const journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: { dice: Object.keys(action.faces).length },
  });
  const battle = state.battle;
  const nextBattle = battle === null ? battle : { ...battle, pendingEnemyFaces: action.faces };
  return { state: { ...state, battle: nextBattle, journal }, rejected: null };
}

/** Конец хода §3.7 — см. шапку endTurnChain. */
export function endTurnChain(
  state: RunState,
  options: EndTurnChainOptions = {},
): EndTurnChainResult {
  const ended = state.active;
  const originalInitiative = state.initiative;
  const aliveAtEntry = new Set<CharacterId>(
    state.party.filter((c) => c.hp > 0).map((c) => c.id),
  );
  const inParty = state.party.some((c) => c.id === ended);
  let current: RunState = state;
  const event = (e: GameEvent): void => {
    current = { ...current, journal: appendEvent(current.journal, e) };
  };

  // Шаг 1 §3.7 — Поджигание: ВТОРОГО тика нет (R8: ровно один тик после
  // броска в EVALUATE_ROLL; устаревший текст шага не реализуется).

  // Шаг 2: атака врага по завершившему ход (R6: HP ≤ 0 — пропуск).
  let attacked = false;
  let attackDealt = 0;
  const entryBattle = current.battle;
  if (entryBattle !== null && entryBattle.enemy.hp > 0 && inParty) {
    let raw = options.attackModifiers ?? 0;
    let world: RngState = current.rng.world;
    const autoRolls = options.attackFaces === undefined;
    const rolledFaces: Face[] = [];
    if (autoRolls) {
      for (let die = 0; die < entryBattle.enemy.diceCount; die++) {
        const draw = nextInt(world, D6_BOUND);
        world = draw.stream;
        const face = draw.value + D6_BASE;
        rolledFaces.push(face);
        raw += face;
      }
    } else {
      rolledFaces.push(...collectEnemyFaces(options.attackFaces));
      raw += sumEnemyFaces(options.attackFaces);
    }
    const applied = applyIncomingDamage(current, ended, raw);
    attackDealt = applied.dealt;
    let advanced = autoRolls
      ? { ...applied.state, rng: { world, playerRolls: applied.state.rng.playerRolls } }
      : applied.state;
    // AC-4 (story-010, ADR-0002): enemyDiceHistory — ФАКТИЧЕСКИЕ грани д6
    // атаки независимо от источника (мировой RNG/ENTER_ENEMY_FACES), замена
    // последнего хода (не накопление); enemy/charges — те же ссылки.
    const historyBattle = advanced.battle;
    if (historyBattle !== null) {
      advanced = { ...advanced, battle: { ...historyBattle, enemyDiceHistory: rolledFaces } };
    }
    current = advanced;
    event(enemyAttackEvent(ended, applied.dealt));
    attacked = true;
  }

  // Шаг 3: Шипастый (ответный урон — даже при мёртвом враге, AC-2) + E5
  // (самоурон нежити = dealt атаки; без атаки самоурона нет).
  if (current.battle !== null && inParty && options.thornsRaw !== undefined) {
    const thorned = applyIncomingDamage(current, ended, options.thornsRaw);
    current = thorned.state;
    event(thornsEvent(ended, thorned.dealt));
  }
  if (attacked) {
    const self = undeadSelfDamage(current, ended, attackDealt);
    const battle = current.battle;
    if (self !== null && battle !== null) {
      current = {
        ...current,
        battle: { ...battle, enemy: { ...battle.enemy, hp: battle.enemy.hp - self.amount } },
      };
      event(undeadSelfDamageEvent(self.amount));
    }
  }

  // Шаг 4: Проклятый старый дом — лечение нежити только при HP > 0.
  {
    const battle = current.battle;
    const heal = options.locationHeal;
    if (
      battle !== null &&
      battle.location === 'cursed_house' &&
      battle.enemy.hp > 0 &&
      isUndeadMonster(battle.enemy.monster) &&
      heal !== undefined &&
      heal > 0
    ) {
      current = {
        ...current,
        battle: { ...battle, enemy: { ...battle.enemy, hp: battle.enemy.hp + heal } },
      };
      event({
        type: 'house-heal',
        text: `Проклятый старый дом: нежить восстанавливает здоровье (+${heal})`,
        params: { monster: battle.enemy.monster, amount: heal },
      });
    }
  }

  // Шаг 5: проверка смерти партии (единственная для событий 2–4; R7 —
  // выбывание из инициативы, гибель одного не обнуляет забег).
  for (const fallen of current.party) {
    if (fallen.hp <= 0 && aliveAtEntry.has(fallen.id)) {
      event({
        type: 'CHARACTER_DEATH',
        text: 'Персонаж погиб в конце хода и выбывает из инициативы',
        params: { character: fallen.id, cause: 'end-turn' },
      });
    }
  }
  const survivors = originalInitiative.filter((id) => isChainAlive(current, id));
  if (survivors.length !== originalInitiative.length) {
    current = { ...current, initiative: survivors };
  }
  if (current.party.length > 0 && !current.party.some((c) => c.hp > 0)) {
    current = { ...current, phase: 'lost' };
    event({
      type: 'RUN_LOST',
      text: 'Партия погибла полностью — забег обнуляется',
      params: { lost: true },
    });
    return { state: current, attacked, battleEnded: false, lost: true, extraTurn: false };
  }

  // Шаг 6: проверка смерти врага — бой завершён, награда однократно (§9.1).
  let battleEnded = false;
  {
    const battle = current.battle;
    if (battle !== null && battle.enemy.hp <= 0) {
      const monster = battle.enemy.monster;
      current = applyBattleEnd(current);
      event({
        type: 'battle-reward',
        text: 'Враг уничтожен: награда за бой (§9.1), бой завершён',
        params: { monster, reward: true },
      });
      battleEnded = true;
      // Успех забега (RULES.md §8.1, GDD run-floors-enemies AC «признаёт успех
      // только после последнего босса»; run-floors-enemies story-002): бой
      // завершён в ТЕРМИНАЛЬНОМ узле маршрута (последний узел последнего этажа,
      // вид `boss`) — единственный путь пометить забег успешным. Механизм —
      // сериализуемый флаг `RunState.runComplete`, а НЕ новая фаза: Phase /
      // LEGAL_PHASES / POLICY_LEGAL_PHASES — замороженная матрица фазовых окон
      // (ADR-0002), а успех не вводит нового окна легальности действий. Гибель
      // партии на этом же боссе — поражение шагом 5 (§5.4, экран NEW_RUN), ветки
      // 6 нет: успех и поражение взаимоисключающи.
      if (isTerminalBossNode(current)) {
        current = { ...current, runComplete: true };
        event({
          type: 'run-complete',
          text: 'Босс последнего этажа повержен — забег завершён успешно (§8.1)',
          params: { node: current.node, success: true },
        });
      }
    }
  }

  // Шаг 7: инициатива §3.8 — Кофе (E17) старшая (доп. ход сразу, враг между
  // ходами не ходит, очередь стакается), иначе следующий живой по кругу.
  let extraTurn = false;
  const queue = current.coffeeQueue;
  if (queue.length > 0) {
    let take = -1;
    for (let i = 0; i < queue.length; i++) {
      const candidate = queue[i];
      if (candidate !== undefined && isChainAlive(current, candidate)) {
        take = i;
        break;
      }
    }
    if (take >= 0) {
      const next = queue[take] as CharacterId;
      current = { ...current, coffeeQueue: queue.slice(take + 1), active: next };
      event({
        type: 'COFFEE_TURN',
        text: 'Кофе (E17): дополнительный ход начинается сразу после текущего, враг между ходами не ходит',
        params: { character: next, ended, queueRemaining: queue.length - take - 1 },
      });
      extraTurn = true;
    } else {
      // Все записи очереди мертвы — выбывают (R7), продвижение по инициативе.
      current = { ...current, coffeeQueue: [] };
    }
  }
  if (!extraTurn) {
    const order = current.initiative;
    const endedIndex = originalInitiative.indexOf(ended);
    const start = endedIndex < 0
      ? 0
      : originalInitiative.slice(0, endedIndex + 1).filter((id) => isChainAlive(current, id)).length;
    const next = nextAliveInChain(current, order, start);
    if (next !== null && next !== current.active) {
      const from = current.active;
      current = { ...current, active: next };
      event({
        type: 'TURN_PASS',
        text: 'Ход переходит следующему живому персонажу',
        params: { from, to: next },
      });
    }
  }
  // Хвост: ожидание броска следующего хода (та же фаза-значение, что
  // NEXT_PHASE.RECORD; состав — rollPolicy story-003 на следующем ROLL).
  current = { ...current, phase: NEXT_PHASE.RECORD ?? 'roll' };

  // Болото (Q8) — после шага 7: цепочка НЕ читается завершённой на шаге 7.
  if (options.swampFloodDie !== undefined) {
    const target = current.table.find((d) => d.id === options.swampFloodDie && !d.flooded);
    if (target !== undefined) {
      current = {
        ...current,
        table: current.table.map((d) => (d === target ? { ...d, flooded: true } : d)),
      };
      event({
        type: 'swamp-flood',
        text: 'Болото: первый нестандартный кубик затапливается в конце хода (§8.4/Q8)',
        params: { die: target.id },
      });
    }
  }
  return { state: current, attacked, battleEnded, lost: false, extraTurn };
}

/**
 * Обработчик CLOCK_REROLL — Часы (E8) §3.5 [УТОЧНЕНО] (turn-machine-008;
 * RULES.md §3.5/§3.4 п.2 R4/§10, TR-turn-machine-010, TR-artifacts-004;
 * ADR-0002/0006). «Если после броска нет ни одной зачётной грани, владелец
 * Часов может вместо сгорания перебросить ещё раз — один раз за бой».
 * Легальность/состав — clockRerollGate (core/policy, единый предикат с
 * legalActions/suggestions, вторая реализация запрещена): позиция сгорания
 * (0 зачётных граней ИЛИ маркер предшественника — исход REROLL §3.4 п.2,
 * старые зачётные кости на столе не мешают), бой (заряды BattleCharges),
 * !clockRerollUsed, владение (items.clock у активного, §10). Вне окна 'accepted'
 * — фазовый reject reduce; отказ — тот же объект state, RNG/журнал не тронуты.
 * Вырожденный no-op (броска нет — пустой стол каркасного окна без маркера):
 * переход без граней/RNG/заряда (конвенция вырожденного REROLL story-005,
 * синхронно legalActions).
 * Переброс семантически = REROLL §3.4 п.2 (R4): состав — ВСЕ незачётные кости
 * стола без Каменного/затопленных (E2/§8.4; сгорание наступает до проверки
 * обязательств §3.2 п.4<п.5, поэтому состав — не «Перебросить все»); потребляет
 * ТОЛЬКО rng.playerRolls (nextInt на кость состава, world той же ссылкой,
 * ADR-0006); зачарование переброшенных костей снимается (clearEnchantment,
 * §3.2 «если кость перебросили»); замена граней инвалидирует оверрайд ГМа
 * (контракт story-003); кости вне состава сохраняются по ссылке.
 * Исходы R4 (счёт countScoringFaces среди НОВЫХ граней состава): 0 зачётных →
 * снова сгорание — предшественник §3.5 (фаза 'accepted', маркер outcome
 * 'burnout'; часы уже израсходованы, следующий EVALUATE_ROLL исполняет §3.5);
 * часть → 'choice'; все → 'choice' с повторной проверкой обязательств (R3).
 * Принятое действие расходует ЕДИНСТВЕННЫЙ заряд боя: charges.clockRerollUsed
 * = true («повторные Часы сверх 1/бой» — reject). Журнал: русская строка
 * действия (ACTION_JOURNAL_TEXT.CLOCK_REROLL «Часы: переброс вместо сгорания»)
 * → инвалидация оверрайда (при заменах) → классификация исхода (потребитель —
 * 004/008-маркер). Банк при перебросе не трогается (начисление/сгорание —
 * EVALUATE_ROLL §3.2/§3.5).
 */
function applyClockReroll(state: RunState, action: Extract<Action, { type: 'CLOCK_REROLL' }>): Transition {
  const gate = clockRerollGate(state);
  if (gate.rejection !== null) {
    return { state, rejected: gate.rejection };
  }
  const battle = state.battle;
  if (!gate.canReroll || battle === null) {
    const noop = appendEvent(state.journal, {
      type: action.type,
      text: ACTION_JOURNAL_TEXT[action.type],
    });
    return { state: { ...state, phase: NEXT_PHASE[action.type] ?? state.phase, journal: noop }, rejected: null };
  }
  const clockIds = gate.composition;
  let clockStream: RngState = state.rng.playerRolls;
  const clockDrawn = new Map<DieId, Face>();
  for (const dieId of clockIds) {
    const draw = nextInt(clockStream, D6_BOUND);
    clockStream = draw.stream;
    clockDrawn.set(dieId, draw.value + D6_BASE);
  }
  let clockFacesChanged = false;
  const clockTable = state.table.map((d) => {
    const nextFace = clockDrawn.get(d.id);
    if (nextFace === undefined) return d;
    const { face: currentFace } = d;
    if (nextFace !== currentFace) clockFacesChanged = true;
    return { ...clearEnchantment(d), face: nextFace };
  });
  // Заряд E8 расходуется принятым перебросом (1 раз за бой, E8).
  let clockRolled: RunState = {
    ...state,
    table: clockTable,
    battle: { ...battle, charges: { ...battle.charges, clockRerollUsed: true } },
    rng: { world: state.rng.world, playerRolls: clockStream },
  };
  let journal = appendEvent(state.journal, {
    type: action.type,
    text: ACTION_JOURNAL_TEXT[action.type],
    params: { clockRerollUsed: true, rerolled: clockIds.length },
  });
  if (clockFacesChanged && state.overrideBreakdown != null) {
    clockRolled = { ...clockRolled, overrideBreakdown: null };
    journal = appendEvent(journal, {
      type: action.type,
      text: 'Оверрайд ГМа инвалидирован: замена граней перебросом Часов, авто-разбивка новых граней',
    });
  }
  const clockTotal = clockIds.length;
  const clockScoring = countScoringFaces([...clockDrawn.values()]);
  // Исходы R4 (паттерн story-005, без числовых литералов ADR-0008): сгорание
  // ⟺ зачётных среди переброшенных ровно столько, сколько не зачётных == весь
  // состав; все зачётные ⟺ clockScoring === clockTotal.
  const clockBurnout = clockTotal - clockScoring === clockTotal;
  const clockAllScoring = clockScoring === clockTotal;
  const clockPhase: Phase = clockBurnout ? 'accepted' : 'choice';
  const clockOutcome = clockBurnout ? 'burnout' : clockAllScoring ? 'obligation' : 'partial';
  const clockText = clockBurnout
    ? 'Переброс Часов: ни одной зачётной среди переброшенных — банк сгорает (§3.4 п.2, §3.5)'
    : clockAllScoring
      ? 'Переброс Часов: все переброшенные кости зачётные — банк сохранён, возврат к проверке обязательств (§3.4 п.2, §3.3/R3)'
      : 'Переброс Часов: часть переброшенных костей зачётные — возврат в точку выбора (§3.4 п.2)';
  const clockParams: Record<string, string | number | boolean> = clockAllScoring
    ? { outcome: clockOutcome, rerolled: clockTotal, scoring: clockScoring, obligation: rollPolicy(clockRolled).obligation }
    : { outcome: clockOutcome, rerolled: clockTotal, scoring: clockScoring };
  journal = appendEvent(journal, { type: action.type, text: clockText, params: clockParams });
  return { state: { ...clockRolled, phase: clockPhase, journal }, rejected: null };
}

/**
 * Единственный переход состояния (ADR-0002). Чистая функция: одинаковые
 * (state, action) → одинаковый Transition. Фазовая проверка выполняется ДО
 * обработчика; нелегальное действие возвращает тот же объект state и русскую
 * причину, не меняя RNG/журнал. Exhaustive switch: добавление типа в union без
 * обработчика даёт ошибку компиляции (never-проверка в default).
 */
export function reduce(state: RunState, action: Action): Transition {
  // Фазовый gate — до обработчика (инвариант architecture.md Phase 4).
  const legalPhases = LEGAL_PHASES[action.type];
  if (!legalPhases.includes(state.phase)) {
    return {
      state,
      rejected: `Действие ${action.type} недоступно в фазе «${PHASE_NAMES[state.phase]}»`,
    };
  }

  // SET_AUTO_ROLLS — настройка app (E3, ADR-0002): не игровое действие и не режим
  // костей; поля режима в RunState нет, журнал не пополняется («не логируется как
  // игровое действие»). Принятое действие всё равно возвращает НОВЫЙ иммутабельный
  // снимок (контракт AC-2/AC-4): копия без смены фазы, RNG и журнал те же по ссылке.
  if (action.type === 'SET_AUTO_ROLLS') {
    return { state: { ...state }, rejected: null };
  }

  // Каркасный обработчик: фазовый переход + запись в журнал. Поведенческое
  // наполнение (оценка/обязательства/конец хода) — Core-эпики; gate покрытия и
  // потребление RNG (ROLL/ENTER_FACES) — story-008 ниже.
  switch (action.type) {
    case 'INIT_RUN': {
      // Обработчик INIT_RUN (story-002 foundation-replay, ADR-0010/0006):
      // конфигурация партии E24 + generateRun ВНУТРИ reduce (мировой RNG).
      // Валидация ДО любого потребления RNG/appendEvent — reject сохраняет
      // blank-state referentially equal (контракт engine-core 006).
      const reason = validateInitRun(state, action);
      if (reason !== null) {
        return { state, rejected: reason };
      }
      const seed = action.seed as number; // валидирован: целое число (validateInitRun)
      const streams = createRngStreams(seed);
      if (!streams.ok) {
        return { state, rejected: streams.reason };
      }
      // generateRun — единственный вызов стадии A, внутри обработчика (ADR-0010 C1):
      // мировой поток derive(seed, SPLIT_WORLD), розыгрыши A2 (монстр/разновидность/
      // локация) и A3 (тип ивента) по таблице ADR-0009 §2; pre-roll каркаса удалён.
      // playerRolls генерацией не затрагивается (ADR-0006). Скелет стадии A в
      // состояние НЕ ложится: pendingGeneratedMap даёт финальную схему MapNode с
      // обязательным content, где наградовые слоты (сундук/опции Алтаря/offer) ещё
      // null — их разыгрывает стадия B fillRunContent (rewards-001); порядок
      // «стадия A → стадия B» задаёт этот обработчик, run→rewards не импортируется
      // (ADR-0009 §5).
      const generated = generateRun(seed, registry);
      // Стадия B (ADR-0009 §2): наполнение алтаря опциями §9.2 — сразу после
      // скелета A, до записи в RunState; мировой поток продолжается от вывода A.
      const stageB = fillRunContent(pendingGeneratedMap(generated.skeleton), generated.world, registry, []);
      const map = stageB.map;
      const { party, initiative, active } = configureParty(action);
      const firstFloor = map.floors[0];
      const firstNode = firstFloor[0];
      const initText = ACTION_JOURNAL_TEXT.INIT_RUN;
      const journal = appendEvent(state.journal, {
        type: action.type,
        text: initText,
        params: { seed: streams.streams.world.seed, players: action.players },
      });
      return {
        state: {
          ...state,
          seed: seed >>> 0,
          rng: { world: stageB.world, playerRolls: streams.streams.playerRolls },
          phase: 'altar',
          active,
          initiative,
          party,
          floor: firstNode.floor,
          node: firstNode.id,
          map,
          runComplete: false,
          journal,
        },
        rejected: null,
      };
    }
    case 'ROLL': {
      // story-008 (ADR-0006): виртуальный бросок потребляет только playerRolls;
      // мировой поток не тронут; фаза «принят, не оценён», журнал принятых.
      const rolled = applyVirtualRoll(state);
      const journal = appendEvent(state.journal, {
        type: action.type,
        text: ACTION_JOURNAL_TEXT[action.type],
      });
      return { state: { ...rolled, journal }, rejected: null };
    }
    case 'ENTER_FACES': {
      // story-008 (ADR-0002/RULES.md §1): gate покрытия ДО любого потребления
      // RNG/appendEvent — неполный/избыточный ввод отклоняется без изменения
      // state/RNG/журнала. Полный набор → стол атомарно обновлён явными гранями,
      // потоки НЕ двигаются (world и playerRolls те же объекты), фаза accepted.
      const reason = validateEnterFaces(state, action.faces);
      if (reason !== null) {
        return { state, rejected: reason };
      }
      const byId = new Map<DieId, Face>(Object.entries(action.faces));
      const table = applyFacesToTable(state, byId);
      const journal = appendEvent(state.journal, {
        type: action.type,
        text: ACTION_JOURNAL_TEXT[action.type],
      });
      return {
        state: { ...state, table, phase: 'accepted', journal },
        rejected: null,
      };
    }
    case 'FISHING_ROD': {
      // story-003 контракт инвалидации (ADR-0002): замена грани инвалидирует оверрайд.
      // Полная механика Удочки (§10: грань из истории врага, заряды, сброс зачарования,
      // превращение типа) — Feature artifacts/dice-types. Здесь: при доступной истории
      // врага грань цели заменяется; без истории (враг ещё не бросал) замена не выполняется.
      const history = state.battle?.enemyDiceHistory ?? [];
      if (action.source !== 'swamp' && history.length > 0) {
        const idx = action.source.index;
        const newFace = idx >= 0 && idx < history.length ? history[idx] : undefined;
        if (newFace !== undefined) {
          const { state: replaced } = replaceFaceInvalidating(state, action.target, newFace, action.type);
          const journal = appendEvent(replaced.journal, {
            type: action.type,
            text: ACTION_JOURNAL_TEXT[action.type],
          });
          return { state: { ...replaced, journal }, rejected: null };
        }
      }
      const journal = appendEvent(state.journal, {
        type: action.type,
        text: ACTION_JOURNAL_TEXT[action.type],
      });
      return { state: { ...state, journal }, rejected: null };
    }
    case 'CHEAT_FACE': {
      // story-003 контракт инвалидации (ADR-0002): выбор грани Мошенника меняет грань
      // кости → оверрайд инвалидируется (авто новых граней). Полная механика (заряды,
      // зачарование не сбрасывается E9) — Feature artifacts/dice-types.
      const { face: newFace } = action;
      const { state: replaced } = replaceFaceInvalidating(state, action.die, newFace, action.type);
      const journal = appendEvent(replaced.journal, {
        type: action.type,
        text: ACTION_JOURNAL_TEXT[action.type],
      });
      return { state: { ...replaced, journal }, rejected: null };
    }
    case 'GM_OVERRIDE':
      return applyGmOverride(state, action);
    case 'ENCHANT':
      return applyEnchant(state, action);
    case 'BLOOD_MAGIC_TARGET':
      return applyBloodMagicTarget(state, action);
    case 'EVALUATE_ROLL':
      // Story-004 (turn-machine): полный суб-порядок §3.2 в applyEvaluateRoll
      // (оценка/банк → Стеклянный/Обсидиановый E4 → Рыцарь E6 → тик R8 →
      // сгорание-предшественник/обязательство) — атомарно, одним reduce.
      // Story-008 (turn-machine): повторная оценка в предшественнике сгорания
      // (маркер burnoutPending) исполняет §3.5 — applyBurnout (закреп →
      // обнуление обеих частей, стол сохранён R2, хвост конца хода).
      return applyEvaluateRoll(state, action);
    case 'ENTER_ENEMY_FACES':
      // Story-010 (turn-machine): ручной ввод граней врага — applyEnemyFaces
      // (gate атомарного полного состава §8.3/E3, R6-отклонение мёртвого,
      // pending-канал шага 2; RNG/потоки не двигаются, фаза не меняется).
      return applyEnemyFaces(state, action);
    case 'RECORD':
    case 'REROLL':
    case 'LOCK':
    case 'GUM_FACE':
    case 'USE_CONSUMABLE':
    case 'CLOCK_REROLL':
    case 'NODE_ACTION': {
      // Gate обязательств §3.3 (story-001): поля rollPolicy(state) — единый
      // источник с legalActions; reject сохраняет state referentially equal.
      const rejection = obligationRejection(state, action.type);
      if (rejection !== null) {
        return { state, rejected: rejection };
      }
      // Story-005 (turn-machine): REROLL — поведенческие исходы §3.4 п.2 (R4)
      // в applyReroll (виртуальный бросок состава rollPolicy, снятие
      // зачарований, классификация исхода); прочие действия группы —
      // каркасные переходы ниже.
      // Алтарь §9.2 (rewards story-004 срез): NODE_ACTION {event:'altar'} в
      // фазе 'altar' — выбор усиления (+50 золота реестра, предмет владельцу,
      // переход routeSuccessor → следующий бой, фаза 'roll'). Прочие ивенты на
      // Алтаре недоступны; altar-payload вне узла отсекает applyAltar.
      if (action.type === 'NODE_ACTION' && action.payload.event === 'altar') {
        const outcome = applyAltar(state, action.payload);
        if (!outcome.applied) {
          return { state, rejected: outcome.reason };
        }
        const altarOwner = typeof action.payload.params?.owner === 'string' ? action.payload.params.owner : state.active;
        const journal = appendEvent(outcome.state.journal, {
          type: 'NODE_ACTION',
          text: 'Алтарь: выбрано усиление (§9.2)',
          params: { category: String(action.payload.params?.category ?? ''), owner: altarOwner },
        });
        return { state: { ...outcome.state, journal }, rejected: null };
      }
      if (action.type === 'NODE_ACTION' && state.phase === 'altar') {
        return { state, rejected: 'На узле Алтарь доступен только выбор усиления (§9.2)' };
      }
      if (action.type === 'REROLL') {
        return applyReroll(state, action);
      }
      // Story-006 (turn-machine): LOCK — закреплённый банк §3.4 п.3 (E14/R5) в
      // applyLock (снимок текущего банка целиком, лимит зарядов закреплений,
      // фаза/активный/RNG сохранены); прочие действия группы — каркасные
      // переходы ниже.
      if (action.type === 'LOCK') {
        return applyLock(state, action);
      }
      // Story-007 (turn-machine): RECORD — ЗАПИСАТЬ §3.4 п.1 в applyRecord
      // (урон банком одним computeDamage на единой сборке ADR-0007, обнуление
      // обеих частей банка, сброс стола кроме Каменного E2, раскрытие Пустыни
      // Q9; хвост — состояние-предшественник конца хода, endTurnChain §3.7 —
      // story-009); прочие действия группы — каркасные переходы ниже.
      if (action.type === 'RECORD') {
        return applyRecord(state, action);
      }
      // Story-008 (turn-machine): CLOCK_REROLL — Часы E8 §3.5 [УТОЧНЕНО] в
      // applyClockReroll (гейт clockRerollGate: позиция сгорания + бой + заряд
      // 1/бой + владение; перехват ДО сгорания; переброс семантически = REROLL
      // §3.4 п.2/R4 с составом незачётных без Каменного/затопленных, снятие
      // зачарований, playerRolls); прочие действия группы — каркасные переходы
      // ниже. Исполнение сгорания §3.5 — повторный EVALUATE_ROLL в
      // предшественнике (applyEvaluateRoll → applyBurnout по маркеру).
      if (action.type === 'CLOCK_REROLL') {
        return applyClockReroll(state, action);
      }
      const nextPhase = NEXT_PHASE[action.type] ?? state.phase;
      const journal = appendEvent(state.journal, {
        type: action.type,
        text: ACTION_JOURNAL_TEXT[action.type],
      });
      return {
        state: { ...state, phase: nextPhase, journal },
        rejected: null,
      };
    }
    case 'NEW_RUN': {
      // Обработчик NEW_RUN (story-004 foundation-replay, ADR-0010/0002, RULES §5.4):
      // полный сброс забега. Gate — фаза 'lost' (LEGAL_PHASES): канонически 'lost'
      // означает «полегла вся партия» (state.ts Phase doc); проверка смерти hp≤0 и
      // переход в 'lost' — §3.7 шаг 5, Core turn-machine (вне скоупа). Результат
      // точно равен blank-state createInitialState(version): прогресс/этажи/инвентарь/
      // прокачка (upgrades=0 по всем шкалам §7)/gold/map/battle/сид/rng обнулены.
      // Контракт журнала — segment (решение 2026-12-14, утверждено пользователем):
      // NEW_RUN начинает НОВУЮ пустую хеш-цепочку (journal := blank.state.journal),
      // граница нового забега — INIT_RUN; прежняя цепочка не переносится и событие
      // сброса не аппендится — иначе replay записи от blank-state (serializeRun
      // несёт только actionLog нового забега) не воспроизводит live-журнал.
      // Видимое игроку уведомление о сбросе — канал app/UI, намеренно вне
      // персистентного журнала. Action-лог store не трогается (владелец — store,
      // вне engine). Новый забег конфигурируется только последующим INIT_RUN
      // (story-002).
      const blank = createInitialState(state.version);
      if (!blank.ok) {
        return { state, rejected: blank.reason };
      }
      return { state: blank.state, rejected: null };
    }
    default: {
      // Exhaustive-проверка: при добавлении типа в union без обработчика здесь
      // возникает ошибка компиляции (тип не сводится к never).
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}
