// СГЕНЕРИРОВАНО tools/gen-registry.mjs из design/registry/entities.yaml — НЕ РЕДАКТИРОВАТЬ ВРУЧНУЮ.
// ADR-0008: data-driven Registry; детерминированный вывод
// (сортировка ключей, без timestamp). Регенерация: node tools/gen-registry.mjs.
// formulas — только метаданные/ссылки; исполняемый код из expression-строк не генерируется.
// Канон design/RULES.md генератором не парсится; сверка tables/generation с
// каноном — tests/unit/engine/registry_tables_sync.test.ts.
// generation.pools/tables (ADR-0009 §7) — упорядоченные массивы: позиция =
// канонический порядок строк §8.2–§8.4, поле id — закрытый union литералов.

/** Закрытый union идентификаторов предметов (active-записи items в entities.yaml). */
export type ItemId = "armor" | "beer" | "cheat_die" | "clock" | "coffee" | "cross" | "dart" | "donut" | "fishing_rod" | "glass_die" | "gum" | "ice_die" | "ketamine" | "magma_die" | "numerator" | "obsidian_die" | "pencil" | "stone_die";

/** Закрытый union шкал прокачки §7 (комбинации + одиночные зачётные грани). */
export type ComboType = "big_straight" | "fives" | "ones" | "quad" | "royal" | "set" | "small_straight";

/** Закрытый перечень типов урона (entities.damage_types, порядок yaml). */
export type DamageType = "cold" | "fire" | "holy" | "physical";

/** Имена active-формул (метаданные/ссылки, без исполняемого кода). */
export type FormulaName = "calculated_character_hp" | "compute_damage" | "ghost_threshold" | "score_roll";

/** Имена active-разновидностей врагов (damage_types промотирован в damageTypes). */
export type EntityName = "burning_variant" | "frozen_variant" | "ghost_variant";

/** Предмет реестра: категория, уникальность в забеге, описание для ховер-модалок app. */
export interface ItemDef {
  readonly category: string;
  readonly notes: string;
  readonly unique_per_run: boolean;
}

/** Формула-метаданные: имя, ссылка на канон, переменные, диапазон, заметки.
 * expression — только строковый литерал-метаданные, никогда исполняемый код. */
export interface FormulaRef {
  readonly expression?: string;
  readonly name: FormulaName;
  readonly notes: string;
  readonly output_range: readonly [number | null, number | null];
  readonly referenced_by: readonly string[];
  readonly source: string;
  readonly variables: readonly string[];
}

/** Разновидность врага: иммунитет/уязвимость (тип урона) и фильтр входящего урона. */
export interface EntityRef {
  readonly damage_filter?: string;
  readonly immune_to?: DamageType;
  readonly vulnerable_to?: DamageType;
}

/** Типизированный Registry (ADR-0008 Key Interfaces): данные из entities.yaml.
 * upgrades — множители по уровням 0..N (индекс = уровень; уровень 0 = базовый ×1). */
export type Registry = {
  readonly constants: { readonly base_lock_limit: number; readonly dice_count: number; readonly max_character_hp: number; readonly obsidian_split_multiplier: number; readonly party_max: number };
  readonly damageTypes: readonly ["physical", "fire", "cold", "holy"];
  readonly entities: Readonly<Record<EntityName, EntityRef>>;
  readonly formulas: Readonly<Record<FormulaName, FormulaRef>>;
  readonly generation: { readonly pools: { readonly enemy_variants: readonly ({ readonly canon_name: string; readonly id: "armored_variant" | "bruised_variant" | "burning_variant" | "frozen_variant" | "ghost_variant" | "spiky_variant"; readonly phase: string })[]; readonly locations: readonly ({ readonly canon_name: string; readonly id: "cursed_house" | "desert" | "glade" | "iceberg" | "swamp" | "volcano" })[]; readonly monsters: readonly ({ readonly canon_name: string; readonly id: "brute" | "cobra" | "draugr" | "giant_rat" | "goblin" | "homunculus"; readonly undead: boolean })[]; readonly reward_categories: readonly ({ readonly canon_name: string; readonly id: "artifact" | "consumable" | "die"; readonly unique_per_run: boolean })[] }; readonly tables: { readonly altar_gold: readonly ({ readonly gold: number; readonly id: "altar" })[]; readonly enemy_variant_modifiers: readonly ({ readonly hp_divide_by_floor: boolean; readonly hp_multiply: number; readonly id: "armored_variant" | "bruised_variant" })[]; readonly reward_gold: readonly ({ readonly gold: number; readonly id: "boss" | "monster" })[]; readonly shop_prices: readonly ({ readonly gold: number; readonly id: "artifact" | "consumable" | "die" })[]; readonly treasury_gold: readonly ({ readonly gold: number; readonly id: "treasury" })[] } };
  readonly items: Readonly<Record<ItemId, ItemDef>>;
  readonly tables: { readonly combo_scores: { readonly big_straight: number; readonly quad: Readonly<Record<number, number>>; readonly royal: Readonly<Record<number, number>>; readonly set: Readonly<Record<number, number>>; readonly small_straight: number }; readonly damage_multipliers: { readonly beer_multiplier: number; readonly cross_multiplier: number; readonly ghost_threshold_per_floor: number; readonly holy_multiplier: number; readonly ketamine_divisor: number; readonly situational_die_multiplier: number; readonly vulnerability_multiplier: number }; readonly dice_types: { readonly ice_rolls: number; readonly obsidian_split_chance_denominator: number }; readonly enemy_slots: Readonly<Record<number, { readonly boss: { readonly dice: number; readonly hp: number }; readonly fight1: { readonly dice: number; readonly hp: number }; readonly fight2: { readonly dice: number; readonly hp: number } }>>; readonly knight_trigger: Readonly<Record<number, number | string>>; readonly mage_multiplier: Readonly<Record<number, number>>; readonly single_face_scores: Readonly<Record<number, number>>; readonly upgrade_multipliers: Readonly<Record<number, number>> };
  readonly upgrades: Readonly<Record<ComboType, readonly number[]>>;
};

/** Registry из design/registry/entities.yaml (коммитится; CI-сверка дрейфа — story-002). */
export const registry: Registry = {
  constants: {
    base_lock_limit: 1,
    dice_count: 5,
    max_character_hp: 100,
    obsidian_split_multiplier: 6,
    party_max: 4,
  },
  damageTypes: [
    "physical",
    "fire",
    "cold",
    "holy",
  ],
  entities: {
    burning_variant: {
      immune_to: "fire",
      vulnerable_to: "cold",
    },
    frozen_variant: {
      immune_to: "cold",
      vulnerable_to: "fire",
    },
    ghost_variant: {
      damage_filter: "ghost_threshold",
      vulnerable_to: "holy",
    },
  },
  formulas: {
    calculated_character_hp: {
      expression: "100 + armor_bonus",
      name: "calculated_character_hp",
      notes: "Расчётное здоровье персонажа: RULES.md §5 и §10. armor_bonus = 20 × этаж при Латах, иначе 0 (таблица §10, этаж 1..5 по §8.2). Это база вычисления величин, не потолок: текущее HP может быть выше расчётного. Восстановление после босса (§5) доводит HP до расчётного, не уменьшая более высокое текущее; лечение на отдыхе (§9.3) — 50% расчётного; Пончик (§11) лечит без ограничения. Заменяет устаревшую запись character_max_hp.",
      output_range: [
        100,
        200,
      ],
      referenced_by: [
        "design/gdd/turn-machine.md",
        "design/gdd/run-floors-enemies.md",
        "design/gdd/artifacts.md",
        "design/gdd/consumables.md",
        "design/gdd/rewards-events.md",
      ],
      source: "design/RULES.md",
      variables: [
        "armor_bonus",
      ],
    },
    compute_damage: {
      name: "compute_damage",
      notes: "Фиксированный порядок групп множителей (E4): пассивные (прокачка, контекст, надетые артефакты) → временные (расходники/Пиво, способности) → ситуативные (кубики: Стеклянный/Обсидиановый ×2 к своей комбинации, стаки при двух кубиках). Множитель прокачки — к очкам своего экземпляра. Мгновенный урон Рыцаря (E6) = полная сумма разбивки броска, умножается прокачкой и любыми множителями, считается после всех модификаторов; прочие мгновенные эффекты (Оледенение, Поджигание, Электризация, Магия крови, Ледяной, Магмовый) — отдельно, без множителей банка. После Крестика (×2 по нежити → святой) идут иммунитет и уязвимость (×2/×5, включая мгновенные), затем фильтр Призрачного (уязвимость до фильтра). Самоурон нежити от Крестика (E5) = урон, нанесённый персонажу (с модификаторами нежити, без множителей персонажа/местности), стакается с Шипами, святым не становится. Типы — damage_types (§4). Кап не вводится (null). Превью и факт — один расчёт; в Пустыне превью скрыто (Q9/E22).",
      output_range: [
        0,
        null,
      ],
      referenced_by: [
        "design/gdd/damage-order.md",
        "design/gdd/turn-machine.md",
        "design/gdd/classes-enchantments.md",
        "design/gdd/combo-upgrades.md",
        "design/gdd/run-floors-enemies.md",
        "design/gdd/artifacts.md",
        "design/gdd/consumables.md",
        "design/gdd/custom-dice.md",
      ],
      source: "design/RULES.md",
      variables: [
        "breakdown",
        "combo_upgrade_levels",
        "instant_effects",
        "enemy_context",
      ],
    },
    ghost_threshold: {
      expression: "50 * floor",
      name: "ghost_threshold",
      notes: "Порог Призрачного врага: RULES.md §4 и §8.3, floor = 1..5 (§8.2). Применяется к каждому источнику урона отдельно: запись, мгновенный урон Рыцаря, закреплённая часть при сгорании.",
      output_range: [
        50,
        250,
      ],
      referenced_by: [
        "design/gdd/damage-order.md",
        "design/gdd/run-floors-enemies.md",
      ],
      source: "design/RULES.md",
      variables: [
        "floor",
      ],
    },
    score_roll: {
      name: "score_roll",
      notes: "Разбор одного броска на экземпляры комбинаций с максимальной суммой: RULES.md §1. Возвращает очки, разбивку и зачётность. gm_override — действие GM_OVERRIDE (§1): выбор канонической разбивки тех же граней в окне после принятия броска и до оценки; обязательства и сгорание не меняются, в Пустыне недоступен. output_range — сумма одного броска без множителей прокачки; банк аккумулирует несколько бросков и этим диапазоном не ограничен.",
      output_range: [
        0,
        1000,
      ],
      referenced_by: [
        "design/gdd/dice-scoring.md",
        "design/gdd/turn-machine.md",
        "design/gdd/combo-upgrades.md",
        "design/gdd/custom-dice.md",
        "design/gdd/rewards-events.md",
      ],
      source: "design/RULES.md",
      variables: [
        "faces",
        "gm_override",
      ],
    },
  },
  generation: {
    pools: {
      enemy_variants: [
        {
          canon_name: "Пылающий",
          id: "burning_variant",
          phase: "elemental_bonus",
        },
        {
          canon_name: "Замороженный",
          id: "frozen_variant",
          phase: "elemental_bonus",
        },
        {
          canon_name: "Шипастый",
          id: "spiky_variant",
          phase: "retaliation",
        },
        {
          canon_name: "Бронированный",
          id: "armored_variant",
          phase: "hp",
        },
        {
          canon_name: "Призрачный",
          id: "ghost_variant",
          phase: "damage_filter",
        },
        {
          canon_name: "Избитый",
          id: "bruised_variant",
          phase: "hp",
        },
      ],
      locations: [
        {
          canon_name: "Вулкан",
          id: "volcano",
        },
        {
          canon_name: "Айсберг",
          id: "iceberg",
        },
        {
          canon_name: "Болото",
          id: "swamp",
        },
        {
          canon_name: "Проклятый старый дом",
          id: "cursed_house",
        },
        {
          canon_name: "Полянка",
          id: "glade",
        },
        {
          canon_name: "Пустыня",
          id: "desert",
        },
      ],
      monsters: [
        {
          canon_name: "Гомункул",
          id: "homunculus",
          undead: true,
        },
        {
          canon_name: "Драугр",
          id: "draugr",
          undead: true,
        },
        {
          canon_name: "Гиганская крыса",
          id: "giant_rat",
          undead: false,
        },
        {
          canon_name: "Кобра",
          id: "cobra",
          undead: false,
        },
        {
          canon_name: "Амбал",
          id: "brute",
          undead: false,
        },
        {
          canon_name: "Гоблин",
          id: "goblin",
          undead: false,
        },
      ],
      reward_categories: [
        {
          canon_name: "Кость",
          id: "die",
          unique_per_run: false,
        },
        {
          canon_name: "Расходник",
          id: "consumable",
          unique_per_run: false,
        },
        {
          canon_name: "Артефакт",
          id: "artifact",
          unique_per_run: true,
        },
      ],
    },
    tables: {
      altar_gold: [
        {
          gold: 50,
          id: "altar",
        },
      ],
      enemy_variant_modifiers: [
        {
          hp_divide_by_floor: false,
          hp_multiply: 2,
          id: "armored_variant",
        },
        {
          hp_divide_by_floor: true,
          hp_multiply: 1,
          id: "bruised_variant",
        },
      ],
      reward_gold: [
        {
          gold: 10,
          id: "monster",
        },
        {
          gold: 50,
          id: "boss",
        },
      ],
      shop_prices: [
        {
          gold: 100,
          id: "artifact",
        },
        {
          gold: 20,
          id: "consumable",
        },
        {
          gold: 50,
          id: "die",
        },
      ],
      treasury_gold: [
        {
          gold: 50,
          id: "treasury",
        },
      ],
    },
  },
  items: {
    armor: {
      category: "artifact",
      notes: "Латы: +20×этаж к текущему HP; утрата вычитает только бонус (E16). RULES.md §10.",
      unique_per_run: true,
    },
    beer: {
      category: "consumable",
      notes: "Пиво: ×2 у использующего, 1 ход, не стакается; 2 подряд → дебафф «В говно», пропуск хода (E18). RULES.md §11.",
      unique_per_run: false,
    },
    cheat_die: {
      category: "die",
      notes: "Мошенник: выбор грани после броска, 1/бой, зачарование не сбрасывается (E9). RULES.md §12.",
      unique_per_run: false,
    },
    clock: {
      category: "artifact",
      notes: "Часы: переброс ещё раз вместо сгорания при 0 зачётных, как REROLL, 1/бой (E8). RULES.md §3.5, §10.",
      unique_per_run: true,
    },
    coffee: {
      category: "consumable",
      notes: "Кофе: доп. ход сразу после текущего, враг не ходит, стакается (E17). RULES.md §3.8, §11.",
      unique_per_run: false,
    },
    cross: {
      category: "artifact",
      notes: "Крестик: ×2 по нежити в свой ход → святой; самоурон нежити = урон по персонажу, стакается с Шипами, не святой (E5). RULES.md §4, §10.",
      unique_per_run: true,
    },
    dart: {
      category: "consumable",
      notes: "Дротик: д20 урона, временный кубик (исчезает после броска), физический (E3). RULES.md §11.",
      unique_per_run: false,
    },
    donut: {
      category: "consumable",
      notes: "Пончик: +10 HP без потолка. RULES.md §11.",
      unique_per_run: false,
    },
    fishing_rod: {
      category: "artifact",
      notes: "Удочка: замена грани своего кубика гранью д6 врага (кроме Каменного/временных), 1/бой; возврат из Болота (Каменный не вытягивается); игра предлагает при незачётных (E3/E23). RULES.md §10.",
      unique_per_run: true,
    },
    glass_die: {
      category: "die",
      notes: "Стеклянный: ×2 к своей комбинации мгновенно, стаки; ломается после учёта и обновления банка (E4). RULES.md §12.",
      unique_per_run: false,
    },
    gum: {
      category: "consumable",
      notes: "Жвачка: выбор грани до броска, как переброс, зачарование сбрасывается, 1 бросок (E9). RULES.md §11.",
      unique_per_run: false,
    },
    ice_die: {
      category: "die",
      notes: "Ледяной: 3 броска, холод=грань при ЗАПИСИ; нельзя заморозить и поджечь (E20); Вулкан −1/ход. RULES.md §12.",
      unique_per_run: false,
    },
    ketamine: {
      category: "consumable",
      notes: "Кетамин: ÷2 входящий урон владельца, весь бой; Пиво на этаже отключает защиту; без эффекта расходуется (E18). RULES.md §11.",
      unique_per_run: false,
    },
    magma_die: {
      category: "die",
      notes: "Магмовый: огонь=грань при ЗАПИСИ; превращение в Обсидиановый от Оледенения (вода — заготовка) (E13). RULES.md §12.",
      unique_per_run: false,
    },
    numerator: {
      category: "artifact",
      notes: "Нумератор: RECORD при Дубле вместо обязательного переброса. RULES.md §3.3, §10.",
      unique_per_run: true,
    },
    obsidian_die: {
      category: "die",
      notes: "Обсидиановый: урон своей комбинации (стаки); раскол 1/6 → урон грань×6, кубик выводится (E4). RULES.md §12.",
      unique_per_run: false,
    },
    pencil: {
      category: "artifact",
      notes: "Карандаш: +1 закрепление (итого 2); повторное обновляет текущий банк (E14). RULES.md §3.4, §10.",
      unique_per_run: true,
    },
    stone_die: {
      category: "die",
      notes: "Каменный: не переворачивается, переброс только на следующий ход; в зачёт идёт; затопленный Удочкой не вытягивается (E2). RULES.md §3.3, §12.",
      unique_per_run: false,
    },
  },
  tables: {
    combo_scores: {
      big_straight: 250,
      quad: {
        1: 200,
        2: 40,
        3: 60,
        4: 80,
        5: 100,
        6: 120,
      },
      royal: {
        1: 1000,
        2: 200,
        3: 300,
        4: 400,
        5: 500,
        6: 600,
      },
      set: {
        1: 100,
        2: 20,
        3: 30,
        4: 40,
        5: 50,
        6: 60,
      },
      small_straight: 125,
    },
    damage_multipliers: {
      beer_multiplier: 2,
      cross_multiplier: 2,
      ghost_threshold_per_floor: 50,
      holy_multiplier: 5,
      ketamine_divisor: 2,
      situational_die_multiplier: 2,
      vulnerability_multiplier: 2,
    },
    dice_types: {
      ice_rolls: 3,
      obsidian_split_chance_denominator: 6,
    },
    enemy_slots: {
      1: {
        boss: {
          dice: 2,
          hp: 200,
        },
        fight1: {
          dice: 1,
          hp: 100,
        },
        fight2: {
          dice: 1,
          hp: 150,
        },
      },
      2: {
        boss: {
          dice: 3,
          hp: 400,
        },
        fight1: {
          dice: 2,
          hp: 200,
        },
        fight2: {
          dice: 2,
          hp: 300,
        },
      },
      3: {
        boss: {
          dice: 4,
          hp: 600,
        },
        fight1: {
          dice: 3,
          hp: 300,
        },
        fight2: {
          dice: 3,
          hp: 450,
        },
      },
      4: {
        boss: {
          dice: 5,
          hp: 800,
        },
        fight1: {
          dice: 4,
          hp: 400,
        },
        fight2: {
          dice: 4,
          hp: 600,
        },
      },
      5: {
        boss: {
          dice: 6,
          hp: 1000,
        },
        fight1: {
          dice: 5,
          hp: 500,
        },
        fight2: {
          dice: 5,
          hp: 750,
        },
      },
    },
    knight_trigger: {
      0: "first",
      1: 5,
      2: 4,
      3: 3,
      4: 2,
      5: 0,
    },
    mage_multiplier: {
      0: 1,
      1: 1.5,
      2: 2,
      3: 3,
      4: 4,
      5: 5,
    },
    single_face_scores: {
      1: 10,
      5: 5,
    },
    upgrade_multipliers: {
      1: 2,
      2: 3,
      3: 4,
      4: 5,
      5: 10,
    },
  },
  upgrades: {
    big_straight: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
    fives: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
    ones: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
    quad: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
    royal: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
    set: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
    small_straight: [
      1,
      2,
      3,
      4,
      5,
      10,
    ],
  },
};
