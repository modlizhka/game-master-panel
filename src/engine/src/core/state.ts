// Схема RunState и blank-state конструктор (ADR-0002/0008/0010; story-005
// эпика foundation-engine-core). Источник схемы — architecture.md Phase 4
// («RunState (схема, сериализуемая)»); канон — design/RULES.md.
//
// Инварианты:
// - Сериализуемость: только JSON-значения (number/string/boolean/null/массивы/
//   объекты); функций, Date, undefined и Symbol в схеме нет.
// - Общий стол и банк — поля верхнего уровня RunState, не привязаны к владельцу
//   текущего хода (RULES.md §2, TR-turn-machine-002).
// - HP (Q12, RULES.md §5): hp может быть отрицательным, дробным и выше
//   calculatedHp; клампинга и поля максимума у персонажей нет. calculatedHp —
//   база (100 + бонусы Лат), не потолок; вычисление базы — реестр/Core
//   (ADR-0008), здесь числовые потолки не хардкодятся. У врагов максимум
//   сохраняется (§5) — поле maxHp есть только в EnemyState.
// - DieInstance хранит грань/тип/владельца/зачарование+Маг/счётчик Ледяного/
//   затопление/временность (RULES.md §2/§12, TR-custom-dice-001); зачётность —
//   свойство грани (1/5, §1), выводима предикатом isScoringFace, не хранимое поле.
// - createInitialState(version) — blank-state без партии/маршрута; конфигурация
//   и generateRun — только внутри обработчика INIT_RUN (foundation-replay,
//   ADR-0010). Неизвестная/несовместимая версия → отказ с русской причиной.
//   Отдельного экспортированного канала конфигурации/мутации партии нет.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только
// соседних модулей engine (rng/journal/registry); DOM/Storage/сети нет.

import { createRngStreams } from './rng';
import type { RngStreams } from './rng';
import { emptyJournal } from './journal';
import type { Journal } from './journal';
import { registry } from '../data/registry';
import type { ComboType, ItemId, Registry } from '../data/registry';

/**
 * Текущая версия схемы RunState (ADR-0010: версионирование явное, миграции явные).
 * 2 (ADR-0009 Migration п.3, run-floors-enemies story-002): `MapNode` —
 * discriminated union по `kind` с ОБЯЗАТЕЛЬНЫМ контентом узла (стадия A: враг/тип
 * ивента), добавлен сериализуемый флаг терминального исхода `runComplete`.
 * Записи v1 (каркасный `MapNode` {id,kind,floor,revealed} без контента) отклоняются
 * версионным гейтом `createInitialState` → `replay` с русской причиной и 0 вызовами
 * reduce; миграции v1→v2 нет — сохранённых записей v1 не существует (ADR-0009
 * Consequences, ADR-0010).
 */
export const RUN_STATE_VERSION = 2;

/** Идентификатор персонажа партии (значения присваивает обработчик INIT_RUN). */
export type CharacterId = string;

/** Идентификатор экземпляра кубика на столе (устойчив при мутациях экземпляра). */
export type DieId = string;

/** Идентификатор узла маршрута (generateRun — внутри обработчика INIT_RUN). */
export type NodeId = string;

/** Идентификатор артефакта (реестр items, category=artifact; RULES.md §10). */
export type ArtifactId = string;

/** Грань кубика: д6 — 1..6; временный Дротик — д20 (RULES.md §11/§8.3). */
export type Face = number;

/** Классы персонажей (RULES.md §6): Рыцарь и Маг; повторы классов разрешены (§5). */
export type ClassId = 'knight' | 'mage';

/**
 * Фаза забега/хода — замкнутый union инфраструктурного контракта. Поведенческое
 * наполнение фазовых переходов — Core-эпик turn-machine; здесь схема и имена
 * документированных фаз (architecture.md Data Flow, control-manifest, RULES.md §3):
 * - 'setup'    — blank-state до INIT_RUN (architecture.md Initialization order);
 * - 'altar'    — «Алтарь» после INIT_RUN (RULES.md §9.2, control-manifest);
 * - 'roll'     — фаза броска: начало хода, ожидание ROLL/ENTER_FACES (§3.1);
 * - 'accepted' — «принят, не оценён»: окно Мага/Удочки/GM_OVERRIDE до EVALUATE_ROLL
 *                (TR-ux-011, ADR-0002 ревизия 2026-11-20);
 * - 'choice'   — точка выбора: RECORD/REROLL/LOCK (§3.4);
 * - 'node'     — небоевой узел маршрута: ивент/костёр/магазин (§9, NODE_ACTION);
 * - 'lost'     — экран поражения: полегла вся партия (§5.4, NEW_RUN).
 */
export type Phase = 'setup' | 'altar' | 'roll' | 'accepted' | 'choice' | 'node' | 'lost';

/** Тип кубика (RULES.md §12; временный Дротик — §11, флаг temporary). */
export type DieType =
  | 'normal'   // обычный д6
  | 'glass'    // Стеклянный (registry items: glass_die)
  | 'ice'      // Ледяной (ice_die)
  | 'magma'    // Магмовый (magma_die)
  | 'obsidian' // Обсидиановый (obsidian_die)
  | 'cheat'    // Кубик мошенника (cheat_die)
  | 'stone'    // Каменный (stone_die)
  | 'dart';    // Дротик — временный кубик (dart)

/** Зачарования (RULES.md §6.3): Поджигание/Оледенение/Электризация/Магия крови. */
export type EnchantId = 'burning' | 'frozen' | 'electrified' | 'blood';

/** Дебаффы персонажа: «В говно» от двух Пив подряд за бой (RULES.md §11, E18). */
export type DebuffId = 'drunk';

/**
 * Экземпляр кубика на общем столе (RULES.md §2/§12, TR-custom-dice-001).
 * Мутации экземпляра (таяние/раскол/затопление/замена грани) сохраняют id и
 * владельца — новый экземпляр не создаётся (custom-dice GDD, E13).
 * Зачётность не хранится: выводима из грани предикатом isScoringFace (§1).
 */
export interface DieInstance {
  /** Устойчивый идентификатор экземпляра (сохраняется при мутациях). */
  readonly id: DieId;
  /** Выпавшая грань. */
  readonly face: Face;
  /** Тип кубика (§12). */
  readonly type: DieType;
  /** Владелец — персонаж партии (кубики — личная собственность, §5). */
  readonly owner: CharacterId;
  /** Наложенное зачарование (§6.3); null — нет зачарования. */
  readonly enchant: EnchantId | null;
  /** Маг, чьё зачарование наложено (E19: модификаторы того Мага); null — нет. */
  readonly enchantOwner: CharacterId | null;
  /** Счётчик оставшихся бросков Ледяного (§12: 3 броска, 0 — растаял). */
  readonly iceCounter: number;
  /** Затоплен в Болоте (§8.4): не занимает слот, не бросается, не зачаровывается. */
  readonly flooded: boolean;
  /** Временный кубик (Дротик/Шипы, §8.3): исчезает со стола после броска. */
  readonly temporary: boolean;
}

/**
 * Зачётность — свойство грани, не разбивки (RULES.md §1, control-manifest):
 * зачётные одиночные грани адресуются реестром (tables.single_face_scores,
 * синхронизирован с каноном 1/5). GM_OVERRIDE не меняет зачётность.
 */
export function isScoringFace(face: Face): boolean {
  return registry.tables.single_face_scores[face] !== undefined;
}

/** Экземпляр разбивки: комбинация (§1) с участвующими кубиками и очками. */
export interface ComboBreakdownEntry {
  readonly kind: 'combo';
  readonly combo: ComboType;
  readonly dice: readonly DieId[];
  readonly score: number;
}

/** Экземпляр разбивки: одиночная зачётная грань (§1). */
export interface SingleBreakdownEntry {
  readonly kind: 'single';
  readonly face: Face;
  readonly die: DieId;
  readonly score: number;
}

/** Разбивка броска по экземплярам комбинаций и зачётных граней (RULES.md §1/§4). */
export type BreakdownEntry = ComboBreakdownEntry | SingleBreakdownEntry;

/** Разбивка банка (GM_OVERRIDE оперирует тем же типом; architecture.md Phase 4). */
export type Breakdown = readonly BreakdownEntry[];

/**
 * Общий банк партии (RULES.md §2, поле верхнего уровня RunState):
 * current — накопленные очки текущей серии бросков; locked — закреплённая
 * (несгораемая) часть; lockedBreakdown — снимок разбивки на момент закрепления
 * (E14: повторное закрепление фиксирует текущий банк целиком); breakdown —
 * разбивка текущего банка по экземплярам (§4: множители применяются поэкземплярно).
 */
export interface Bank {
  readonly current: number;
  readonly locked: number;
  readonly lockedBreakdown: Breakdown | null;
  readonly breakdown: Breakdown;
}

/**
 * Персонаж партии (architecture.md Phase 4: hp, calculatedHp, class, level,
 * debuffs, inventory). HP-инварианты Q12: hp хранится как есть — отрицательный,
 * дробный и выше calculatedHp допустим; поля максимума/потолка нет.
 * calculatedHp — база (100 + бонусы Лат, реестр calculated_character_hp),
 * не потолок; вычисление — foundation-registry/Core (ADR-0008).
 */
export interface CharacterState {
  readonly id: CharacterId;
  readonly class: ClassId;
  /** Уровень прокачки класса (§6: Рыцарь — условие мгновенного урона, Маг — множитель). */
  readonly level: number;
  /** Текущее HP: без клампинга, отрицательное/дробное/выше calculatedHp допустимо (Q12). */
  readonly hp: number;
  /** Расчётное здоровье — база вычисления величин, не потолок (§5). */
  readonly calculatedHp: number;
  readonly debuffs: readonly DebuffId[];
  /** Личные предметы: артефакты/расходники/кубики (реестр items; передавать нельзя, §5). */
  readonly inventory: readonly ItemId[];
}

/** Монстры (RULES.md §8.2): Гомункул/Драугр (нежить)/Гиганская крыса/Кобра/Амбал/Гоблин. */
export type MonsterId = 'homunculus' | 'draugr' | 'giant_rat' | 'cobra' | 'brute' | 'goblin';

/** Локации (§8.4): Вулкан/Айсберг/Болото/Проклятый старый дом/Полянка/Пустыня. */
export type LocationId = 'volcano' | 'iceberg' | 'swamp' | 'cursed_house' | 'glade' | 'desert';

/**
 * Разновидность врага (§8.3). Активные разновидности с иммунитетом/уязвимостью —
 * реестр entities (EntityName: burning/frozen/ghost); полный перечень §8.3
 * (включая Шипастого/Бронированного/Избитого) адресуется строковым идентификатором.
 */
export type EnemyVariantId = string;

/**
 * Враг (§8.2). В отличие от персонажей, у врагов максимум здоровья сохраняется
 * (§5: Бронированный ×2, Избитый ÷ этаж) — поле maxHp только здесь.
 */
export interface EnemyState {
  readonly monster: MonsterId;
  readonly variant: EnemyVariantId | null;
  readonly hp: number;
  readonly maxHp: number;
  /** Число кубиков д6 врага (§8.2: Nд6 — сумма граней). */
  readonly diceCount: number;
}

/**
 * Заряды «раз за бой» (сбрасываются при начале боя): закрепления (E14: базовый
 * лимит base_lock_limit + Карандаш), Часы (E8), Удочка (§10), Кубик мошенника (E9).
 * Поведенческие лимиты и поэкземплярный учёт — Core-эпики.
 */
export interface BattleCharges {
  readonly locksUsed: number;
  readonly clockRerollUsed: boolean;
  readonly fishingRodUsed: boolean;
  readonly cheatFaceUsed: boolean;
}

/**
 * Состояние боя (architecture.md Phase 4: enemy, location, charges,
 * enemyDiceHistory; classes-001: knightFirstRoll). enemyDiceHistory — грани д6
 * последнего завершённого хода врага для Удочки (§10); очищается при начале боя.
 * knightFirstRoll — per-Рыцарь флаг «первый ЛИЧНЫЙ бросок в этом бою ещё не
 * сделан» (§6.1, TR-classes-001): ключ — CharacterId, true — первый бросок
 * доступен. Сериализуемый Record; несколько Рыцарьев (§5, повторные классы)
 * независимы. Инициализация при начале боя и отметка броска —
 * classes/knight.ts (initKnightFirstRoll/markKnightFirstRoll); отсутствие
 * ключа трактуется как «первый бросок доступен» (legacy-состояния без поля).
 */
export interface BattleState {
  readonly enemy: EnemyState;
  readonly location: LocationId;
  readonly charges: BattleCharges;
  readonly enemyDiceHistory: readonly Face[];
  readonly knightFirstRoll: Readonly<Record<CharacterId, boolean>>;
  /**
   * Грани атаки врага, поставленные действием ENTER_ENEMY_FACES (story-010
   * turn-machine; RULES.md §8.3 E3, ADR-0002 ревизия 2026-11-20). Это НЕ поле
   * режима «Автоматические броски» (оно app-local и в RunState не входит,
   * ADR-0002) — здесь сериализуемые ДАННЫЕ ВВОДА текущего события атаки
   * (аналог канала overrideBreakdown: принятый staged-ввод ГМа). Presence —
   * ручной канал для ближайшего конца хода: шаг 2 endTurnChain потребляет
   * грани (RNG не двигает) и снимает поле; при R6-пропуске ввод тоже
   * аннулируется (события атаки нет); при завершении боя уходит вместе с
   * BattleState — новый бой начинается без pending (история/ввод не текучи
   * между боями). Отсутствие (undefined/null) — источник граней мировой RNG
   * (автоброски). Ключи — EnemyDieId (action.ts), значения — грань д6.
   */
  readonly pendingEnemyFaces?: Readonly<Record<string, Face>> | null;
}

/** Тип узла маршрута (§8.1): Алтарь/Бой/Ивент/Костёр/Босс. */
export type NodeKind = 'altar' | 'battle' | 'event' | 'campfire' | 'boss';

/**
 * Слот боевого узла этажа — ключ таблицы реестра `enemy_slots` (RULES.md §8.2).
 * Выводится из ПОЗИЦИИ узла в каркасе §8.1 (первый Бой → `fight1`, второй →
 * `fight2`, Босс → `boss`), из RNG не розыгрывается (ADR-0009 §1/§2). Ключи —
 * только реестр (ADR-0008): второго списка слотов нет.
 */
export type EnemySlot = keyof Registry['tables']['enemy_slots'][number];

/**
 * Контент боевого/босс-узла (ADR-0009 §1; RULES.md §8.2–§8.4): монстр,
 * разновидность и локация выбраны НЕЗАВИСИМО стадией A (три nextInt мирового
 * потока, порядок A2). `maxHp`/`diceCount` выведены из
 * `enemy_slots[floor][slot]` с модификатором разновидности (§8.3). Локация
 * принадлежит контенту узла: `BattleState.location` заполняется при начале боя
 * (ADR-0009 §4), отдельного поля боя в стадии A нет.
 */
export interface EnemyContent {
  readonly monster: MonsterId;
  readonly variant: EnemyVariantId;
  readonly location: LocationId;
  /** enemy_slots[floor][slot].hp с модификатором разновидности (§8.3). */
  readonly maxHp: number;
  /** enemy_slots[floor][slot].dice — число д6 атаки (§8.2), не сумма граней. */
  readonly diceCount: number;
}

/**
 * Предвычисленный сундук боевого/босс-узла (§9.1, ADR-0009 §1). Золото — не в
 * контенте: выдача читает таблицу реестра в момент начисления (ADR-0009 §7).
 * Наполняет стадия B (rewards-001): до неё поле сериализуемо равно null —
 * «узел наполнен стадией A, награда ещё не разыграна».
 */
export interface ChestContent {
  readonly category: 'die' | 'consumable' | 'artifact';
  readonly itemId: ItemId;
}

/**
 * Три варианта Алтаря §9.2 (ADR-0009 §1). Индекс опции фиксирован:
 * 0 = артефакт, 1 = расходник, 2 = кость; null — пул пуст, вариант некликабелен
 * (политика, аналог E21). Наполнение — стадия B (rewards-001); стадия A эмитит
 * `[null, null, null]` (скелет несёт маркер `{ pending: 'altar' }`).
 */
export interface AltarContent {
  readonly options: readonly [ItemId | null, ItemId | null, ItemId | null];
}

/**
 * Замкнутый union типов ивент-узла §9.4 (ADR-0009 §1). `GeneratedEventKind`
 * (схема контента) и `NodeEventKind` (payload действия, action.ts) — РАЗНЫЕ
 * замкнутые множества; маппинг фиксирует ADR-0009 §6.
 */
export type GeneratedEventKind = 'shop' | 'treasury' | 'oracle' | 'vagrant' | 'market' | 'camp';

/**
 * Упорядоченный пул A3-розыгрыша (тип ивента, ADR-0009 §2): позиция элемента =
 * порядок строк канона §9.4 (Магазин/Сокровищница/Оракул/Бродяга/Чёрный рынок/
 * Лагерь беженцев) и строки таблицы маппинга §6 — равномерный `nextInt` по
 * размеру пула [ДОПУЩЕНИЕ E15, закреплено ADR-0009 §3]. Единственный источник
 * перечисления ВРЕМЕНИ стадии A: `generation.pools.events` (ADR-0009 §7) —
 * prerequisite эпика rewards-events и в реестре ещё НЕ закрыт
 * (design/registry/entities.yaml, примечание «Пробел ADR-0009 §7 по наградам …
 * НЕ закрывается здесь»); при появлении пула генератор читает реестр, а список
 * остаётся владельцем union-типа. Изменение состава = ревизия union + версии схемы.
 */
export const GENERATED_EVENT_KINDS: readonly GeneratedEventKind[] = [
  'shop',
  'treasury',
  'oracle',
  'vagrant',
  'market',
  'camp',
];

/**
 * Ивент-узел §9.4 (ADR-0009 §1): тип выбран стадией A; `offer` — стадия B в
 * фиксированном порядке категорий [artifact, consumable, die] (магазин — до 3
 * предметов, Сокровищница — 0/1 артефакт, остальные ивенты — пустой). null до
 * rewards-001: розыгрышей товара стадия A не делает.
 */
export interface EventContent {
  readonly event: GeneratedEventKind;
  readonly offer: readonly ItemId[] | null;
}

/** Контент узла по типу (ADR-0009 §1) — именованные, переиспользуются в MapNode. */
export type AltarNodeContent = { readonly altar: AltarContent };
export type BattleNodeContent = { readonly enemy: EnemyContent; readonly chest: ChestContent | null };
export type EventNodeContent = { readonly event: EventContent };
export type CampfireNodeContent = { readonly campfire: true };

/** Финальный контент узла (то, что лежит в RunState.map; ADR-0009 §1). */
export type NodeContent =
  | AltarNodeContent
  | BattleNodeContent
  | EventNodeContent
  | CampfireNodeContent;

/** Общие поля узла маршрута (ADR-0009 §1): контент не входит в базу по type. */
export interface NodeBase {
  readonly id: NodeId;
  readonly floor: number;
  /** Флаг раскрытия Оракулом/прохождением; контент существует всегда (§8.1). */
  readonly revealed: boolean;
}

/**
 * Узел маршрута со скрытым содержимым (ADR-0009 §1): discriminated union по
 * `kind` — strict-тип запрещает невалидные пары «тип узла ↔ контент», сужение
 * `node.kind` даёт типизированный `node.content` без type guards. Поле `content`
 * ОБЯЗАТЕЛЬНО (промежуточный скелет в `RunState.map` не попадает); `revealed` —
 * только видимость карты, не наличие данных (§8.1: содержимое «Ивент»/«Бой»
 * генерируется заранее и скрыто, пока Оракул не открыл этаж).
 */
export type MapNode = NodeBase & (
  | { readonly kind: 'altar'; readonly content: AltarNodeContent }
  | { readonly kind: 'battle'; readonly content: BattleNodeContent }
  | { readonly kind: 'boss'; readonly content: BattleNodeContent }
  | { readonly kind: 'event'; readonly content: EventNodeContent }
  | { readonly kind: 'campfire'; readonly content: CampfireNodeContent }
);

/**
 * Промежуточный вывод стадии A (ADR-0009 §1): run-portion контента, наградовые
 * слоты пусты (`altar` помечен pending, сундук/offer ещё не разыграны). В
 * `RunState.map` НЕ ложится — только вход стадии B / адаптера pending.
 */
export type SkeletonNode = NodeBase & (
  | { readonly kind: 'altar'; readonly content: { readonly pending: 'altar' } }
  | { readonly kind: 'battle'; readonly content: { readonly enemy: EnemyContent } }
  | { readonly kind: 'boss'; readonly content: { readonly enemy: EnemyContent } }
  | { readonly kind: 'event'; readonly content: { readonly event: GeneratedEventKind } }
  | { readonly kind: 'campfire'; readonly content: { readonly campfire: true } }
);

/** Скелет забега — вывод стадии A `run/generate.generateRun` (ADR-0009 §1). */
export interface RunSkeleton {
  readonly floors: readonly (readonly SkeletonNode[])[];
}

/**
 * Сгенерированный маршрут (generateRun — ВНУТРИ обработчика INIT_RUN,
 * ADR-0010; эпик foundation-replay). floors — узлы по этажам в порядке
 * прохождения (§8.1: этажи 1→5, внутри этажа узлы слева направо).
 */
export interface GeneratedMap {
  readonly floors: readonly (readonly MapNode[])[];
}

/** Флаги этажа (E18): Пиво на этом этаже блокирует Кетамин (§11). */
export interface FloorFlags {
  readonly beerUsed: boolean;
}

/**
 * RunState — сериализуемая схема забега (architecture.md Phase 4, ADR-0002).
 * Стол и банк — общие поля верхнего уровня (§2). Журнал — часть состояния
 * (структурно-разделяемый, ADR-0010). Режим костей — app-local, поля режима нет
 * (TR-ux-020): источник граней фиксируется типом действия в журнале Action.
 */
export interface RunState {
  readonly version: number;
  readonly seed: number;
  /** Раздельные seeded-потоки (ADR-0006): мировой и поток бросков игрока. */
  readonly rng: RngStreams;
  readonly phase: Phase;
  readonly active: CharacterId;
  readonly initiative: readonly CharacterId[];
  /** Очередь дополнительных ходов от Кофе (E17, §3.8). */
  readonly coffeeQueue: readonly CharacterId[];
  /** Общий стол партии (§2) — не привязан к владельцу текущего хода. */
  readonly table: readonly DieInstance[];
  /** Общий банк партии (§2) — не привязан к владельцу текущего хода. */
  readonly bank: Bank;
  readonly party: readonly CharacterState[];
  /** Общий кошелёк партии (§5). */
  readonly gold: number;
  /** 7 шкал прокачки комбинаций (§7), общие для партии; уровень 0 — базовый ×1. */
  readonly upgrades: Readonly<Record<ComboType, number>>;
  readonly floor: number;
  readonly node: NodeId;
  readonly map: GeneratedMap;
  /**
   * Терминальный исход «успех после босса 5 этажа» (RULES.md §8.1, GDD
   * run-floors-enemies AC «признаёт успех только после последнего босса»;
   * run-floors-enemies story-002). Флаг, а НЕ фаза: `Phase` / `LEGAL_PHASES` /
   * `POLICY_LEGAL_PHASES` — замороженная матрица фазовых окон (ADR-0002), успех
   * не вводит новое окно легальности действий. Устанавливается шагом 6
   * endTurnChain (§3.7, смерть врага → бой завершён) только когда завершённый бой
   * шёл в терминальном узле маршрута (core/run.ts `isTerminalBossNode`: последний
   * узел последнего этажа, kind `boss`); до последнего босса недостижим, гибель
   * на боссе — фаза 'lost' (§5.4), не успех. Сериализуем, сбрасывается NEW_RUN.
   */
  readonly runComplete: boolean;
  /** Уникальность артефактов в забеге (E12/E15). */
  readonly seenArtifacts: readonly ArtifactId[];
  readonly battle: BattleState | null;
  readonly floorFlags: FloorFlags;
  readonly journal: Journal;
  /**
   * Выбранная оверрайдом ГМа разбивка текущего броска в окне «принят, не оценён»
   * (GM_OVERRIDE, RULES.md §1/ADR-0002 ревизия 2026-11-20; story-003 dice-scoring).
   * Ссылается на идентификаторы костей стола; сериализуема (Breakdown). null или
   * отсутствие поля — автоматическая разбивка (scoreRoll по фактическим граням);
   * начальное состояние поля не несёт. Замена грани (FISHING_ROD/CHEAT_FACE)
   * инвалидирует оверрайд → авто новых граней. Начисление банка по выбранной
   * разбивке — turn-machine EVALUATE_ROLL, не здесь.
   */
  readonly overrideBreakdown?: Breakdown | null;
  /**
   * Флаг раскрытия Пустыни (RULES.md §8.4, Q9/E22; story-004 dice-scoring).
   * Сериализуемый boolean: true — грани/разбивка/сумма раскрыты. Устанавливается
   * при ЗАПИСИ (RECORD, §3.4) и при сгорании (§3.5) оркестрацией turn-machine-007/008;
   * здесь — контракт поля и движковый предикат видимости (scoring/visibility.ts).
   * Отсутствие поля / false — не раскрыто (Пустыня скрывает до раскрытия). Вне
   * Пустыни поле на видимость не влияет (всё видно). Начальное состояние поля не несёт.
   */
  readonly desertRevealed?: boolean;
}

/**
 * Результат createInitialState (ADR-0010): blank-state указанной версии либо
 * отказ с непустой русской причиной; молчаливого создания текущей версии при
 * несовместимости нет.
 */
export type InitialStateResult =
  | { readonly ok: true; readonly state: RunState }
  | { readonly ok: false; readonly reason: string };

/** Placeholder-сид blank-state: материализуется обработчиком INIT_RUN (ADR-0010). */
const BLANK_SEED = 0;

/** Пустые шкалы прокачки: все 7 шкал реестра на уровне 0 (базовый ×1). */
function blankUpgrades(): Record<ComboType, number> {
  const out = {} as Record<ComboType, number>;
  for (const combo of Object.keys(registry.upgrades) as ComboType[]) out[combo] = 0;
  return out;
}

/**
 * Конструирует blank-state схемы указанной версии (ADR-0010): без
 * сконфигурированной партии/маршрута/боя; конфигурация партии и generateRun —
 * только через обязательный первый INIT_RUN внутри reduce (foundation-replay).
 * Неизвестная/несовместимая версия → отказ с русской причиной, состояние не
 * создаётся. Отдельного экспортированного канала конфигурации партии нет.
 */
export function createInitialState(version: number): InitialStateResult {
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return { ok: false, reason: 'Недопустимая версия состояния: ожидается целое число' };
  }
  if (version !== RUN_STATE_VERSION) {
    return { ok: false, reason: 'Неизвестная версия состояния' };
  }
  const rng = createRngStreams(BLANK_SEED);
  if (!rng.ok) {
    // Недостижимо: BLANK_SEED — целое число (контракт normalizeSeed, story-002).
    throw new Error(rng.reason);
  }
  return {
    ok: true,
    state: {
      version: RUN_STATE_VERSION,
      seed: BLANK_SEED,
      rng: rng.streams,
      phase: 'setup',
      active: '',
      initiative: [],
      coffeeQueue: [],
      table: [],
      bank: { current: 0, locked: 0, lockedBreakdown: null, breakdown: [] },
      party: [],
      gold: 0,
      upgrades: blankUpgrades(),
      floor: 0,
      node: '',
      map: { floors: [] },
      runComplete: false,
      seenArtifacts: [],
      battle: null,
      floorFlags: { beerUsed: false },
      journal: emptyJournal(),
    },
  };
}
