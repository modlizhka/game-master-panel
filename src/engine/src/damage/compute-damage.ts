// Единый расчёт урона врагу — computeDamage (RULES.md §4, TR-damage-order-001/003/004;
// story-001 эпика damage-order). Источник порядка и типов — канон design/RULES.md §4
// («Урон врагу»: фиксированный порядок множителей/фильтров и закрытая таблица типов);
// шкалы прокачки — §7. ADR-0007 (ревизия 2026-11-20: computeDamage — единственный расчёт,
// превью=факт через ОДНУ buildDamageContext; база по экземплярам; ровно один тип;
// splitDraw — сырая грань д6 раскола из reducer, undefined в превью), ADR-0008 (числа
// data-driven из Registry), ADR-0002 (чистая детерминированная функция).
//
// Инварианты:
// - Чистая функция: не мутирует ctx/breakdown/upgrades/enemy/modifiers, не читает
//   RNG/часы/DOM; одинаковый ctx → идентичный сериализуемый DamageResult (ADR-0002/0006).
//   Случайный раскол Обсидианового принадлежит reducer (splitDraw уже извлечён, ADR-0006);
//   story-005: при tableDice situational-экземпляр/раскол/признак разрушения вычисляются
//   здесь по готовому splitDraw; модуль RNG не читает и не потребляет.
// - База строится ПО ЭКЗЕМПЛЯРАМ разбивки, не по просуммированному банку:
//   база = Σ (очки экземпляра × множитель прокачки СВОЕГО экземпляра). Множитель
//   относится только к очкам своего экземпляра (§4 [УТОЧНЕНО]). Одиночные зачётные
//   грани используют собственные шкалы ones/fives, а Сет/Каре/Роял единиц/пятёрки —
//   общие шкалы Сета/Каре/Рояла (§7 [ДОПУЩЕНИЕ]). Уровень 0 = базовый ×1.
// - Каждый экземпляр урона имеет РОВНО один тип из закрытого перечня damage_types
//   (physical/fire/cold/holy). Соответствие источников типам — таблица §4; смешанных
//   источников нет. Стеклянный — множитель, тип наследуется от комбинации (не отдельный
//   тип). Магия крови — лечение, тип не назначается и урон по врагу не создаёт.
// - Конвейер §4 фиксирован и каждый шаг — отдельная чистая функция:
//   база → пассивные → временные → ситуативные → Крестик → иммунитет → уязвимость →
//   фильтр Призрачного. Перестановка наблюдаемо меняет результат (табличные тесты).
//   Группы E4 детализированы (story-002): Пиво ×2 только у активного/использовавшего
//   (E18, не стакается), ситуативные кубики ×2 к СВОЕЙ комбинации по BreakdownEntry.dice
//   (single — не комбинация, множителя нет; стаки ×2×2). Крестик/святой/иммунитет/
//   уязвимость детализированы (story-003): Крестик ×2 по нежити в ход владельца → holy;
//   иммунитет обнуляет экземпляр совпадающего типа (причина immune); уязвимость ×2/×5
//   ДО фильтра, включая мгновенные; разновидности — реестр entities (immune_to/
//   vulnerable_to); нежить — MonsterId homunculus/draugr (§8.3, isUndeadMonster);
//   Крестик у активного — inventory cross + ход владельца (crossApplies). Фильтр
//   Призрачного детализирован (story-004): порог коэффициент×этаж к КАЖДОМУ экземпляру
//   (запись/Рыцарь/закреплённое сгорание), после уязвимости, не к атакам врага;
//   Бронированный/Избитый — изменение HP, не множитель урона. Стеклянный/Обсидиановый
//   детализированы (story-005): ситуативный ×2 к СВОЕЙ комбинации наносится мгновенно
//   (отдельный экземпляр), стаки ×2×2; порядок E4 урон→банк→разрушение (здесь величина и
//   признак, удаление/банк — reducer); раскол Обсидианового при splitDraw===1 — урон
//   грань×obsidian_split_multiplier отдельным physical-экземпляром, кубик выводится;
//   splitDraw undefined (превью) — раскол не показывается, RNG не потреблён. Рыцарь E6
//   детализирован (story-006): величина = полная сумма разбивки (Σ прокачанных очков
//   всех зачётных экземпляров, комбинации И одиночные), поставленная контекстом как
//   amount; проходит ПОЛНЫЙ конвейер множителей (группы E4 → Крестик → иммунитет →
//   уязвимость → фильтр) отдельным physical-экземпляром, очки разбивки остаются в банке
//   (начисление — turn-machine-004). Прочие мгновенные (Оледенение/Поджигание/
//   Электризация/Ледяной/Магмовый) — величина из граней (§6.3/§12), без множителей банка;
//   Магия крови — лечение, тип не назначается и урон по врагу не создаёт (reducer
//   classes-005). Сборка контекста/превью (story-008) — соседняя story.
// - Игровые числа не хардкодятся (ADR-0008, hardcode guard): шкалы — registry.upgrades,
//   типы — registry.damageTypes, множители/порог конвейера §4/§8.3/§10/§11 —
//   registry.tables.damage_multipliers (см. константы ниже). Новых округлений/капов/
//   множителей модуль не вводит.
//
// Чистый TypeScript без runtime-зависимостей (ADR-0001): импорты только соседних модулей
// engine (core/state — типы, data/registry). DOM/Storage/сети/сторонних библиотек нет.

import type { Breakdown, BreakdownEntry, CharacterId, CharacterState, DieId, DieInstance, MonsterId } from '../core/state';
import type { ComboType, DamageType } from '../data/registry';
import { registry } from '../data/registry';

/** Закрытый union типов урона из реестра (damage_types, §4). Реэкспорт для потребителя. */
export type { DamageType } from '../data/registry';

/**
 * Уровни прокачки по шкалам §7 (индекс = шкала ComboType, значение = уровень 0..5).
 * Совпадает с формой blankUpgrades в core/state.ts; выдача уровней — Feature
 * combo-upgrades, здесь применение из контекста.
 */
export type UpgradeLevels = Readonly<Record<ComboType, number>>;

/**
 * Источник мгновенного эффекта (story-006 детализирует величины). Тип урона назначается
 * computeDamage по таблице §4 (instantDamageType), а не передаётся произвольно — это
 * исключает смешанные типы. Рыцарь (knight, E6) — особый: величина = полная сумма
 * разбивки броска и ПОЛНЫЙ конвейер множителей банка (story-006); прочие мгновенные —
 * величина из граней, без множителей банка. Магия крови (blood) — лечение, тип не
 * назначается и урон по врагу не создаёт.
 */
export type InstantSource =
  | 'knight'       // Рыцарь (E6) — физический; величина = полная сумма разбивки (story-006)
  | 'burning'      // Поджигание — огонь
  | 'frozen'       // Оледенение — холод
  | 'electrified'  // Электризация — физический
  | 'blood'        // Магия крови — лечение, тип не назначается
  | 'ice'          // Ледяной (грань при ЗАПИСИ) — холод
  | 'magma'        // Магмовый (грань при ЗАПИСИ) — огонь
  | 'obsidian'     // Обсидиановый (комбинация и раскол) — физический
  | 'dart';        // Дротик — физический

/**
 * Мгновенный эффект как отдельный элемент контекста (не подставляется в базу банка).
 * Величину поставляет контекст (классы/зачарования/кубики, story-006). Для Рыцаря E6
 * amount — ПОЛНАЯ сумма разбивки броска (Σ очков всех зачётных экземпляров, комбинации
 * И одиночные грани, уже с прокачкой своих экземпляров, §4/§6.1); computeDamage применяет
 * к ней полный конвейер множителей (группы E4 → Крестик → иммунитет → уязвимость →
 * фильтр), очки разбивки при этом остаются в банке (начисление — turn-machine-004).
 * Прочие мгновенные (Оледенение/Поджигание/Электризация/Ледяной/Магмовый) — величина из
 * граней (§6.3/§12), множителями банка (Пиво/Стеклянный/прокачка комбинаций) НЕ
 * умножаются (§4). Тип назначается по источнику (таблица §4); Магия крови — лечение.
 *
 * mageMultiplier (classes-003, §6.2/E19): множитель прокачки Мага-владельца зачарования
 * (enchantOwner), адресованный реестром tables.mage_multiplier[owner.level] (уровень 0 = ×1).
 * Применяется ТОЛЬКО к instant-зачарованиям (burning/frozen/electrified) как отдельный
 * множитель ДО конвейера §4 — НЕ входит в группы банка (пассивные/временные/ситуативные)
 * и не умножает запись/Рыцаря/Ледяной/Магмовый/Обсидиановый/Дротик. Читается по
 * enchantOwner кости (E19: при замене другим Магом — новый Маг), не по активному
 * персонажу хода. undefined — множителя нет (×1): эффект без Мага-владельца.
 */
export interface InstantEffect {
  readonly source: InstantSource;
  readonly amount: number;
  /** Множитель Мага §6.2 по enchantOwner (classes-003); только instant-зачарования, не банк. */
  readonly mageMultiplier?: number;
}

/**
 * Множитель группы E4. Аддитивный бонус (add) и мультипликативный (multiply) делают
 * порядок групп наблюдаемо различимым (перестановка меняет результат). Пиво (E18) и
 * ситуативные кубики (E4) — НЕ generic-элементы этих списков: они адресуются полями
 * контекста (activeCharacter/beerCharacters/multiplierDice) и применяются внутри
 * своих групп с таргетингом (story-002); урон→банк→разрушение кубиков — story-005.
 */
export interface Modifier {
  readonly add?: number;
  readonly multiply?: number;
}

/**
 * Явные группы множителей E4 (не плоский список): пассивные (прокачка уже в базе;
 * контекст/надетые артефакты) → временные (расходники/Пиво, способности) → ситуативные
 * (кубики Стеклянный/Обсидиановый). Применяются строго в этом порядке после базы.
 */
export interface ModifierGroups {
  readonly passive: readonly Modifier[];
  readonly temporary: readonly Modifier[];
  readonly situational: readonly Modifier[];
}

/**
 * Контекст врага/цели для расчёта урона по врагу. Поля — разрешённые защиты и признаки,
 * которые сборщик контекста (buildDamageContext, story-008) извлекает из EnemyState +
 * реестра entities. crossActive — применимость удвоения Крестика (ход владельца + Крестик
 * у активного персонажа); детализация условий — story-003. hasGhostFilter — наличие
 * фильтра Призрачного (damage_filter ghost_threshold у ghost_variant).
 */
export interface EnemyContext {
  readonly floor: number;
  readonly isUndead: boolean;
  readonly immuneTo: DamageType | null;
  readonly vulnerableTo: DamageType | null;
  readonly hasGhostFilter: boolean;
  readonly crossActive: boolean;
}

/**
 * Контекст расчёта урона (ADR-0007 Key Interfaces). Превью и факт собираются ОДНОЙ
 * buildDamageContext(state) (story-008); различие только в splitDraw. computeDamage
 * принимает готовый ctx и не мутирует его.
 */
export interface DamageContext {
  readonly breakdown: Breakdown;
  readonly upgrades: UpgradeLevels;
  readonly instant: readonly InstantEffect[];
  readonly enemy: EnemyContext;
  readonly modifiers: ModifierGroups;
  /**
   * Активный персонаж (делающий запись общего банка). Пиво и личные кубики/артефакты
   * учитываются только его набора (E4/E18); сборка из RunState — buildDamageContext
   * (story-008). undefined — персонаж не задан, Пиво не применяется.
   */
  readonly activeCharacter?: CharacterId;
  /**
   * Персонажи с активным Пивом (флаг — Feature consumables). Временный ×2 применяется,
   * только если activeCharacter сам использовал Пиво (E18): Пиво неактивного запись
   * не усиливает. Не стакается: повторное Пиво не даёт ×4 (дебаф «В говно» — consumables).
   */
  readonly beerCharacters?: readonly CharacterId[];
  /**
   * Кубики-множители (Стеклянный/Обсидиановый) активного игрока на столе (E4: кубики
   * уникальны для каждого игрока; фильтрация по владельцу — buildDamageContext).
   * Ситуативный ×2 к очкам СВОЕЙ комбинации за каждый такой кубик в BreakdownEntry.dice
   * (стаки ×2×2); одиночная зачётная грань (single) — не комбинация, множителя нет.
   * Мгновенный урон/разрушение/раскол — story-005; здесь правило группы и стаков.
   */
  readonly multiplierDice?: readonly DieId[];
  /**
   * Кубики-множители стола с типом/гранью (Стеклянный/Обсидиановый) для story-005:
   * ситуативный ×2 к СВОЕЙ комбинации наносится мгновенно (отдельный экземпляр),
   * раскол Обсидианового и признак разрушения/раскола. Тип (glass/obsidian) и грань
   * кубика читаются отсюда; сборка из RunState.table — buildDamageContext (story-008).
   * undefined — story-005 не активен (только правило группы ×2 к записи, story-002).
   */
  readonly tableDice?: readonly DieInstance[];
  /**
   * СЫРАЯ грань д6 раскола Обсидианового (1..6), уже извлечённая reducer из мирового RNG
   * (ADR-0006); undefined в превью (раскол не показывается, RNG не потреблён). story-005:
   * раскол при грани===1, урон грань×obsidian_split_multiplier отдельным экземпляром.
   */
  readonly splitDraw?: number;
}

/** Причина обнуления экземпляра (для журнала, story-009): иммунитет или фильтр Призрачного. */
export type ZeroReason = 'immune' | 'ghost';

/**
 * Поэкземплярный итог урона. base — база после прокачки своего экземпляра (для записи)
 * либо величина мгновенного эффекта (для Рыцаря E6 — полная сумма разбивки с прокачкой,
 * story-006); amount — итог после всего конвейера §4; type — ровно один тип (может стать
 * holy после Крестика); zeroReason — причина обнуления либо null.
 * situationalDie/breaksDie/splitsDie — story-005 (опциональны; присутствуют только у
 * ситуативных/раскол-экземпляров): кубик-множитель, признак разрушения/раскола для reducer.
 */
export interface DamageInstanceResult {
  readonly origin: 'record' | 'instant';
  readonly source: 'record' | InstantSource;
  readonly type: DamageType;
  readonly base: number;
  readonly amount: number;
  readonly zeroReason: ZeroReason | null;
  /** Кубик-множитель (Стеклянный/Обсидиановый), породивший ситуативный/раскол-экземпляр (story-005). */
  readonly situationalDie?: DieId;
  /** Признак E4: кубик ломается и исчезает со стола ПОСЛЕ урона комбинации и обновления банка (reducer). */
  readonly breaksDie?: boolean;
  /** Признак раскола Обсидианового: splitDraw===1, кубик выводится (reducer); отдельный экземпляр урона. */
  readonly splitsDie?: boolean;
}

/**
 * Результат единственного расчёта урона (ADR-0007). Поэкземплярные итоги (в порядке
 * разбивки, затем мгновенные) и их сумма; сериализуем (только JSON-значения). Обнулённые
 * экземпляры сохраняются с причиной (журнал — story-009).
 */
export interface DamageResult {
  readonly instances: readonly DamageInstanceResult[];
  readonly total: number;
}

// ─── Data-driven числовые источники (ADR-0008; игровых литералов нет) ───

/**
 * Крестик ×2 по нежити в свой ход (§4, §10). Значение адресуется собственной записью
 * реестра tables.damage_multipliers.cross_multiplier; совпадение со шкалой прокачки §7
 * каналом связи не является (ADR-0008, вариант A).
 */
const CROSS_MULTIPLIER = registry.tables.damage_multipliers.cross_multiplier;

/**
 * Уязвимость к совпавшей стихии ×2 (§4 «итог экземпляра ×2», §8.3 Пылающий/Замороженный).
 * Поле реестра tables.damage_multipliers.vulnerability_multiplier.
 */
const VULNERABILITY_MULTIPLIER = registry.tables.damage_multipliers.vulnerability_multiplier;

/**
 * Пиво ×2 у персонажа, который его использовал, на 1 ход, без стаков (§11, E18).
 * Поле реестра tables.damage_multipliers.beer_multiplier.
 */
const BEER_MULTIPLIER = registry.tables.damage_multipliers.beer_multiplier;

/**
 * Ситуативный множитель ×2 Стеклянного/Обсидианового к очкам СВОЕЙ комбинации, со
 * стаками ×2×2 (§4 E4, §12). Поле реестра
 * tables.damage_multipliers.situational_die_multiplier.
 */
const SITUATIONAL_DIE_MULTIPLIER = registry.tables.damage_multipliers.situational_die_multiplier;

/**
 * Множитель святой уязвимости ×5 (§4 «×5 для святого», §8.3 Призрачный). Поле реестра
 * tables.damage_multipliers.holy_multiplier — адрес канона, а не size руки §1
 * (constants.dice_count). Святой урон — только от удвоения Крестика по нежити в свой
 * ход (§4); против Призрачного не-нежити holy недостижим.
 */
const HOLY_MULTIPLIER = registry.tables.damage_multipliers.holy_multiplier;

/**
 * Коэффициент порога Призрачного на этаж: порог = коэффициент × этаж (§4 «если итог <
 * 50 × этаж», §8.3). Поле реестра tables.damage_multipliers.ghost_threshold_per_floor;
 * formulas.ghost_threshold — метаданные формулы (expression не исполняется, ADR-0008) и
 * значением больше не адресуется.
 */
const GHOST_BASE = registry.tables.damage_multipliers.ghost_threshold_per_floor;

/**
 * Зачётные одиночные грани из реестра (tables.single_face_scores, §1), по возрастанию.
 * Номиналы адресуются реестром, не литералами; используются для выбора шкалы ones/fives.
 */
const SCORING_FACES: readonly number[] = Object.keys(registry.tables.single_face_scores)
  .map(Number)
  .sort((a, b) => a - b);

/** Номинал единиц (наименьшая зачётная грань) — шкала ones (§7). */
const ONES_FACE = Math.min(...SCORING_FACES);

/**
 * Грань раскола Обсидианового (шанс 1/6): раскол при сырой грани д6 === минимальной грани
 * домена (1). Минимум адресуется реестром (tables.single_face_scores, наименьшая зачётная
 * грань = 1), не литералом (ADR-0008); сравнение === ONES_FACE эквивалентно «грань===1».
 */
const SPLIT_FACE = ONES_FACE;

/**
 * Нежить по MonsterId (§8.2/§8.3 [ДОПУЩЕНИЕ]: Гомункул и Драугр). Каноническое
 * отображение для EnemyContext.isUndead (сборка — buildDamageContext, story-008);
 * прочие монстры (крыса/кобра/амбал/гоблин) нежитью не считаются — Крестик их
 * не удваивает и святого против них нет (§4).
 */
export function isUndeadMonster(monster: MonsterId): boolean {
  return monster === 'homunculus' || monster === 'draugr';
}

/**
 * Крестик активен для записи (§4): пассивный артефакт `cross` в inventory АКТИВНОГО
 * персонажа (делающего запись общего банка) и ход владельца Крестика. Артефакты —
 * личная собственность (§5): Крестик неактивного персонажа запись не удваивает.
 * Канонический предикат для EnemyContext.crossActive (сборка — buildDamageContext,
 * story-008); заряды/принадлежность — Feature artifacts (вне damage-order).
 */
export function crossApplies(
  activeCharacter: CharacterState | null,
  crossOwner: CharacterId | null,
): boolean {
  return activeCharacter !== null
    && crossOwner !== null
    && activeCharacter.id === crossOwner
    && activeCharacter.inventory.includes('cross');
}

/**
 * Шкала прокачки экземпляра (§7): комбинация — своя шкала (set/quad/royal/стриты);
 * одиночная зачётная грань — собственная шкала ones/fives, НЕ шкала группы аналогичного
 * номинала. Сет/Каре/Роял единиц/пятёрки попадают под общие шкалы Сета/Каре/Рояла.
 */
function scaleOf(entry: BreakdownEntry): ComboType {
  if (entry.kind === 'combo') return entry.combo;
  return entry.face === ONES_FACE ? 'ones' : 'fives';
}

/**
 * База экземпляра = очки × множитель прокачки СВОЕГО экземпляра (§4). Уровень 0 = ×1
 * (registry.upgrades[scale][0]); множитель не применяется к соседним экземплярам.
 */
function instanceBase(entry: BreakdownEntry, upgrades: UpgradeLevels): number {
  const scale = scaleOf(entry);
  const level = upgrades[scale];
  return entry.score * registry.upgrades[scale][level];
}

/**
 * Тип урона источника по таблице §4 (закрытый перечень damage_types). Ровно один тип;
 * смешанных источников нет. Магия крови — лечение, тип не назначается (null). Стеклянный
 * здесь отсутствует: он множитель, тип наследуется от комбинации (story-005), а не источник.
 */
function instantDamageType(source: InstantSource): DamageType | null {
  switch (source) {
    case 'knight':
    case 'electrified':
    case 'obsidian':
    case 'dart':
      return 'physical';
    case 'burning':
    case 'magma':
      return 'fire';
    case 'frozen':
    case 'ice':
      return 'cold';
    case 'blood':
      return null;
  }
}

/**
 * Множитель прокачки Мага §6.2 (classes-003, TR-classes-004) по уровню enchantOwner.
 * Чистая функция O(1): шкала адресуется реестром registry.tables.mage_multiplier[level]
 * (производная копия канона §6.2, CI-сверка registry_tables_sync; дробный ×1.5 как есть,
 * без округления). Уровень 0 = базовый ×1 (материализован генератором из notes записи).
 * Не-Маг (class !== 'mage') и неизвестный уровень шкалы → ×1 (базовый, значение не
 * выдумывается): множитель принадлежит только Магу-владельцу зачарования. Применяется
 * к instant-зачарованиям (burning/frozen/electrified) и лечению Магии крови по
 * enchantOwner кости (E19), НЕ к банку/Рыцарю и НЕ по активному персонажу хода.
 * Уровень берётся из CharacterState.level владельца (enchantOwner), не активного хода.
 */
export function mageMultiplier(owner: CharacterState | null): number {
  if (owner === null || owner.class !== 'mage') return registry.tables.mage_multiplier[0];
  const multiplier = registry.tables.mage_multiplier[owner.level];
  return multiplier ?? registry.tables.mage_multiplier[0];
}

// ─── Шаги конвейера §4 (каждый — отдельная чистая функция над экземпляром) ───

/** Рабочее значение экземпляра при проходе конвейера (не мутирует вход). */
interface Working {
  readonly value: number;
  readonly type: DamageType;
  readonly zeroReason: ZeroReason | null;
}

/** Применяет модификаторы одной группы последовательно: add, затем multiply. */
function applyModifiers(value: number, modifiers: readonly Modifier[]): number {
  let v = value;
  for (const m of modifiers) {
    if (m.add !== undefined) v += m.add;
    if (m.multiply !== undefined) v *= m.multiply;
  }
  return v;
}

/**
 * Ситуативные кубики (E4): ×2 к очкам СВОЕЙ комбинации за каждый кубик-множитель,
 * фактически участвующий в экземпляре (BreakdownEntry.dice ∩ multiplierDice); стаки ×2×2.
 * Обособленная зачётная грань (single) — не комбинация (§1/§12), множителя не даёт.
 * Кубик вне комбинации (и незачётный) множителя не даёт. Множитель адресуется реестром
 * (tables.damage_multipliers.situational_die_multiplier), не литералом (ADR-0008).
 */
function applySituationalDice(value: number, ctx: DamageContext, entry: BreakdownEntry): number {
  if (entry.kind !== 'combo' || ctx.multiplierDice === undefined) return value;
  let v = value;
  for (const die of entry.dice) {
    if (ctx.multiplierDice.includes(die)) v *= SITUATIONAL_DIE_MULTIPLIER;
  }
  return v;
}

/**
 * Группы множителей E4 строго в порядке пассивные → временные → ситуативные (§4).
 * Применяются к базе записи поэкземплярно; мгновенные эффекты (кроме Рыцаря E6,
 * story-006) множителями банка не умножаются. Временная группа: generic-модификаторы,
 * затем Пиво ×2 только у использовавшего (E18). Ситуативная: generic-модификаторы,
 * затем кубики ×2 к СВОЕЙ комбинации со стаками (E4). Порядок наблюдаемо различим
 * при add/multiply (story-002); перестановка групп меняет результат.
 */
function applyModifierGroups(w: Working, ctx: DamageContext, entry: BreakdownEntry): Working {
  let v = w.value;
  v = applyModifiers(v, ctx.modifiers.passive);
  v = applyModifiers(v, ctx.modifiers.temporary);
  // Пиво (E18): ×2 только если activeCharacter сам использовал (у неактивного — не
  // усиливает запись общего банка); булева проверка — не стакается (2 Пива ≠ ×4,
  // дебаф «В говно» — Feature consumables). Множитель — beer_multiplier реестра (§11).
  if (ctx.activeCharacter !== undefined && ctx.beerCharacters?.includes(ctx.activeCharacter) === true) {
    v *= BEER_MULTIPLIER;
  }
  v = applyModifiers(v, ctx.modifiers.situational);
  v = applySituationalDice(v, ctx, entry);
  return { ...w, value: v };
}

/**
 * Крестик (§4, story-003): пассивный артефакт активного персонажа (inventory cross);
 * если враг — нежить (MonsterId homunculus/draugr, §8.3) и ход владельца → ×2, и
 * получивший удвоение экземпляр становится святым (holy). Шаг ДО иммунитета/
 * уязвимости/фильтра; новый источник святого не вводится. Условия применимости
 * разрешает контекст: crossActive — crossApplies (Крестик у активного + ход
 * владельца), isUndead — isUndeadMonster; сборка — buildDamageContext (story-008).
 */
function applyCross(w: Working, enemy: EnemyContext): Working {
  if (enemy.isUndead && enemy.crossActive) {
    return { ...w, value: w.value * CROSS_MULTIPLIER, type: 'holy' };
  }
  return w;
}

/**
 * Иммунитет разновидности (§4/§8.3, story-003): тип источника совпал с immune_to
 * разновидности → весь экземпляр обнуляется (burning_variant immune_to fire: огонь
 * по Пылающему → 0; frozen_variant immune_to cold: холод по Замороженному → 0).
 * Шаг между Крестиком и уязвимостью; обнулённый экземпляр сохраняется с причиной
 * immune для журнала (story-009) и не перетирает уже зафиксированную причину
 * (симметрично фильтру: первое обнуление фиксирует причину). Поля EnemyContext —
 * из реестра entities (buildDamageContext, story-008).
 */
function applyImmunity(w: Working, enemy: EnemyContext): Working {
  if (enemy.immuneTo !== null && enemy.immuneTo === w.type && w.zeroReason === null) {
    return { ...w, value: 0, zeroReason: 'immune' };
  }
  return w;
}

/**
 * Уязвимость разновидности (§4/§8.3, story-003): тип совпал с vulnerable_to → итог
 * экземпляра ×2 (противоположная стихия: холод по Пылающему, огонь по Замороженному)
 * либо ×5 (святой по Призрачному — ghost_variant vulnerable_to holy). Применяется
 * и к мгновенным эффектам: они отдельные экземпляры, но уязвимость — свойство
 * защитника (запрет множителей банка касается банка). Шаг ДО фильтра Призрачного:
 * проверяется величина, которую враг фактически получает (контроль §4: 80×2=160 ≥
 * 150 проходит). holy достижим только от Крестика по нежити в свой ход — против
 * Призрачного не-нежити ×5 недостижим. Поля EnemyContext — из реестра entities.
 */
function applyVulnerability(w: Working, enemy: EnemyContext): Working {
  if (enemy.vulnerableTo !== null && enemy.vulnerableTo === w.type) {
    const multiplier = w.type === 'holy' ? HOLY_MULTIPLIER : VULNERABILITY_MULTIPLIER;
    return { ...w, value: w.value * multiplier };
  }
  return w;
}

/**
 * Фильтр Призрачного (§4/§8.3, ADR-0007, story-004): итог экземпляра < порог
 * (коэффициент × этаж) → урон 0, причина ghost. Коэффициент — реестр
 * (tables.damage_multipliers.ghost_threshold_per_floor), не литерал (ADR-0008).
 *
 * Применяется к КАЖДОМУ экземпляру отдельно (runPipeline прогоняет запись/мгновенные
 * независимо): к урону записи (Breakdown банка), к мгновенному урону Рыцаря (E6) и к
 * закреплённому урону при сгорании (lockedBreakdown — тот же physical-экземпляр записи).
 * Отфильтрованный экземпляр не отменяет действие и не обнуляет другие события того же
 * хода; очистка банка при записи/сгорании следует канону независимо от фильтрации.
 *
 * Шаг ПОСЛЕ уязвимости: проверяется величина, которую враг фактически получает
 * (контроль §4: этаж 3, холод 80 по Пылающему → ×2=160 ≥ 150 → 160). Обнулённый
 * иммунитетом экземпляр сохраняет причину immune (guard zeroReason === null — первое
 * обнуление фиксирует причину, симметрично applyImmunity; ghost не перетирает immune).
 *
 * Бронированный/Избитый изменяют HP врага при генерации (Feature run), а не входящий
 * урон: computeDamage не добавляет множитель от этих разновидностей (одинаковый входной
 * урон → одинаковый результат). Фильтр только к урону по врагу; атаки врага по персонажу
 * идут через applyIncomingDamage (story-007), где фильтр Призрачного не применяется.
 */
function applyGhostFilter(w: Working, enemy: EnemyContext): Working {
  const threshold = GHOST_BASE * enemy.floor;
  if (enemy.hasGhostFilter && w.zeroReason === null && w.value < threshold) {
    return { ...w, value: 0, zeroReason: 'ghost' };
  }
  return w;
}

/**
 * Прогон одного экземпляра по фиксированному конвейеру §4. entry — экземпляр разбивки
 * для записи (банк): группы E4 применяются поэкземплярно (Пиво E18, кубики к своей
 * комбинации). entry === null — мгновенный эффект: прочим мгновенным множители банка
 * не применяются; Рыцарь E6 (story-006) передаёт bankMultipliers — величину после групп
 * E4 к полной сумме разбивки (knightBankMultipliers). Порядок шагов канонический и
 * единственный (перестановка меняет результат); все экземпляры — запись/мгновенные/
 * ситуативные — проходят одни и те же шаги Крестик→иммунитет→уязвимость→фильтр.
 */
function runPipeline(
  value: number,
  type: DamageType,
  ctx: DamageContext,
  entry: BreakdownEntry | null,
  bankMultipliers?: number,
): Working {
  let w: Working = { value: bankMultipliers ?? value, type, zeroReason: null };
  if (entry !== null) w = applyModifierGroups(w, ctx, entry);
  w = applyCross(w, ctx.enemy);
  w = applyImmunity(w, ctx.enemy);
  w = applyVulnerability(w, ctx.enemy);
  w = applyGhostFilter(w, ctx.enemy);
  return w;
}

/**
 * Ситуативные кубики Стеклянный/Обсидиановый (story-005, E4/§12): для каждого кубика-
 * множителя, фактически участвующего в учтённой КОМБИНАЦИИ (BreakdownEntry.dice ∩
 * tableDice), — отдельный мгновенный экземпляр урона величиной в очки своей комбинации
 * с ситуативными множителями (×2 за каждый кубик-множитель комбинации, стаки ×2×2).
 * Стеклянный наследует тип комбинации (запись — physical); Обсидиановый — physical
 * (комбинация и раскол, таблица §4). Оба подлежат иммунитету/уязвимости/фильтру как
 * отдельные экземпляры (runPipeline). Одиночная зачётная грань (single) — не комбинация,
 * не срабатывает. Кубик ломается (breaksDie) только ПОСЛЕ урона комбинации и обновления
 * банка (E4) — здесь величина и признак, удаление/банк — reducer (turn-machine-004).
 *
 * Раскол Обсидианового: при ctx.splitDraw===1 (сырая грань д6 из мирового RNG reducer,
 * ADR-0006) — отдельный physical-экземпляр урон = грань кубика × obsidian_split_multiplier,
 * кубик выводится (splitsDie). splitDraw undefined (превью) → раскол не показывается,
 * RNG не потреблён; нерасколовшийся Обсидиановый остаётся на столе (splitsDie нет).
 * Величины/множитель адресуются реестром (situational_die_multiplier,
 * obsidian_split_multiplier), не литералами.
 */
function situationalDiceInstances(ctx: DamageContext): DamageInstanceResult[] {
  const out: DamageInstanceResult[] = [];
  if (ctx.tableDice === undefined) return out;
  for (const entry of ctx.breakdown) {
    if (entry.kind !== 'combo') continue; // single — не комбинация (§1/§12), не срабатывает
    // Ситуативные множители своей комбинации: ×2 за каждый кубик-множитель комбинации (стаки).
    let situational = entry.score;
    for (const die of entry.dice) {
      if (ctx.multiplierDice?.includes(die) === true) situational *= SITUATIONAL_DIE_MULTIPLIER;
    }
    for (const dieId of entry.dice) {
      const die = ctx.tableDice.find((d) => d.id === dieId);
      if (die === undefined || (die.type !== 'glass' && die.type !== 'obsidian')) continue;
      // Тип: Обсидиановый — physical (таблица §4); Стеклянный — множитель, наследует тип
      // комбинации (урон записи — physical). Оба — отдельные экземпляры полного конвейера.
      const comboType: DamageType = 'physical';
      const w = runPipeline(situational, comboType, ctx, null);
      out.push({
        origin: 'instant',
        source: die.type === 'obsidian' ? 'obsidian' : 'record',
        type: w.type,
        base: situational,
        amount: w.value,
        zeroReason: w.zeroReason,
        situationalDie: dieId,
        breaksDie: true, // E4: разрушение после урона комбинации и обновления банка (reducer)
      });
      // Раскол Обсидианового (1/6 по сиду): splitDraw===1 → отдельный экземпляр грань×6, кубик выводится.
      if (die.type === 'obsidian' && ctx.splitDraw === SPLIT_FACE) {
        const splitAmount = die.face * registry.constants.obsidian_split_multiplier;
        const sw = runPipeline(splitAmount, 'physical', ctx, null);
        out.push({
          origin: 'instant',
          source: 'obsidian',
          type: sw.type,
          base: splitAmount,
          amount: sw.value,
          zeroReason: sw.zeroReason,
          situationalDie: dieId,
          splitsDie: true,
        });
      }
    }
  }
  return out;
}

/**
 * Группы множителей банка к мгновенному урону Рыцаря E6 (story-006, §4/§6.1). Рыцарь —
 * единственный мгновенный эффект, который умножается множителями банка: величина = полная
 * сумма разбивки (effect.amount, Σ прокачанных очков всех зачётных экземпляров — прокачка
 * комбинаций уже учтена в сумме). Порядок групп E4 тот же, что у записи (пассивные →
 * временные → ситуативные): generic-модификаторы и Пиво активного (E18) применяются ОДИН
 * раз ко всей сумме; ситуативные кубики (Стеклянный/Обсидиановый) — ×2 к вкладу СВОЕЙ
 * комбинации (BreakdownEntry.dice ∩ multiplierDice, стаки ×2×2), single — не комбинация,
 * множителя не даёт. Очки разбивки остаются в банке (начисление — turn-machine-004);
 * здесь только величина урона. Множители адресованы реестром
 * (tables.damage_multipliers.beer_multiplier, situational_die_multiplier), не литералом.
 */
function knightBankMultipliers(amount: number, ctx: DamageContext): number {
  let v = amount;
  v = applyModifiers(v, ctx.modifiers.passive);
  v = applyModifiers(v, ctx.modifiers.temporary);
  // Пиво (E18): ×2 только у активного/использовавшего, один раз ко всей сумме Рыцаря.
  const beerActive = ctx.activeCharacter !== undefined
    && ctx.beerCharacters?.includes(ctx.activeCharacter) === true;
  if (beerActive) {
    v *= BEER_MULTIPLIER;
  }
  v = applyModifiers(v, ctx.modifiers.situational);
  // Ситуативные кубики (E4): ×2 к вкладу СВОЕЙ комбинации, стаки ×2×2. Кубик умножает
  // вклад комбинации ПОСЛЕ временной группы (Пиво), т.к. ситуативная группа идёт после
  // временной (§4); прокачка комбинации уже в её базе (instanceBase). Вклад уже учтён в
  // сумме — заменяем его умноженным (прибавка = умноженный − исходный). single — не
  // комбинация (§1/§12), множителя не даёт. Множитель адресован реестром
  // (tables.damage_multipliers.situational_die_multiplier).
  if (ctx.multiplierDice !== undefined) {
    for (const entry of ctx.breakdown) {
      if (entry.kind !== 'combo') continue;
      let multiplied = instanceBase(entry, ctx.upgrades);
      if (beerActive) multiplied *= BEER_MULTIPLIER; // вклад после временной группы (Пиво)
      const contribution = multiplied;
      let hasMultiplier = false;
      for (const die of entry.dice) {
        if (ctx.multiplierDice.includes(die)) {
          multiplied *= SITUATIONAL_DIE_MULTIPLIER;
          hasMultiplier = true;
        }
      }
      if (hasMultiplier) v += multiplied - contribution;
    }
  }
  return v;
}

/**
 * Единственный расчёт урона врагу (ADR-0007): чистая функция от готового DamageContext.
 * База по экземплярам разбивки (прокачка только к своему), типы по таблице §4, фиксированный
 * конвейер §4. Не мутирует ctx/RNG; одинаковый ctx → идентичный сериализуемый результат.
 * Превью и факт используют один расчёт (сборка контекста — buildDamageContext, story-008).
 */
export function computeDamage(ctx: DamageContext): DamageResult {
  const instances: DamageInstanceResult[] = [];

  // Запись (банк): каждый экземпляр разбивки — отдельный экземпляр урона физического типа
  // (§4: урон ЗАПИСИ/закреплённого сгорания — физический), база по своему экземпляру.
  for (const entry of ctx.breakdown) {
    const base = instanceBase(entry, ctx.upgrades);
    const w = runPipeline(base, 'physical', ctx, entry);
    instances.push({
      origin: 'record',
      source: 'record',
      type: w.type,
      base,
      amount: w.value,
      zeroReason: w.zeroReason,
    });
  }

  // Ситуативные кубики Стеклянный/Обсидиановый (story-005): мгновенный урон своей комбинации
  // отдельными экземплярами + раскол Обсидианового (splitDraw из reducer). Порядок E4:
  // урон комбинации → банк → разрушение/раскол (здесь величина и признак; reducer применяет).
  for (const inst of situationalDiceInstances(ctx)) instances.push(inst);

  // Мгновенные эффекты (story-006): отдельные экземпляры, тип по источнику (§4).
  // Рыцарь E6 — особый: величина = полная сумма разбивки (поставлена контекстом как
  // amount, Σ прокачанных очков всех зачётных экземпляров), проходит ПОЛНЫЙ конвейер
  // множителей банка (группы E4: прокачка уже в сумме + Пиво активного + ситуативные
  // кубики → Крестик → иммунитет → уязвимость → фильтр) отдельным physical-экземпляром.
  // Очки разбивки остаются в банке (начисление — turn-machine-004); здесь величина урона.
  // Прочие мгновенные — величина из граней, множителями банка НЕ умножаются, но
  // иммунитет/уязвимость/фильтр действуют (свойство защитника, story-003/004). Магия
  // крови — лечение (null), урон по врагу не создаёт и конвейер урона не проходит
  // (лечение применяет reducer, classes-005). Множитель Мага §6.2 (classes-003, E19):
  // instant-зачарования (burning/frozen/electrified) несут множитель своего Мага
  // (effect.mageMultiplier по enchantOwner, ×1 при отсутствии) — отдельный множитель
  // ДО конвейера §4, НЕ группа банка; Ледяной/Магмовый/Обсидиановый/Дротик/Рыцарь —
  // не зачарования Мага, множитель к ним не применяется.
  for (const effect of ctx.instant) {
    const type = instantDamageType(effect.source);
    if (type === null) continue; // Магия крови — лечение, не урон по врагу
    // Рыцарь E6: группы множителей банка к полной сумме разбивки (прокачка комбинаций уже
    // в amount; generic-группы/Пиво — один раз, ситуативные кубики — к вкладу своей
    // комбинации). Прочие мгновенные множителями банка не умножаются (bankMultipliers нет).
    const bank = effect.source === 'knight' ? knightBankMultipliers(effect.amount, ctx) : undefined;
    const mageEnchant = effect.source === 'burning' || effect.source === 'frozen' || effect.source === 'electrified';
    const base = mageEnchant ? effect.amount * (effect.mageMultiplier ?? registry.tables.mage_multiplier[0]) : effect.amount;
    const w = runPipeline(base, type, ctx, null, bank);
    instances.push({
      origin: 'instant',
      source: effect.source,
      type: w.type,
      base,
      amount: w.value,
      zeroReason: w.zeroReason,
    });
  }

  let total = 0;
  for (const instance of instances) total += instance.amount;
  return { instances, total };
}