//! Canonical TH9-19 Clash of Clans schema mirroring `src/schema.py` 1-to-1.

pub const PLAYABLE_GRID_SIZE: usize = 44;
pub const HALF_GRID: i32 = 22;
pub const NATIVE_GRID_STEP_X: f64 = 28.0;
pub const NATIVE_GRID_STEP_Y: f64 = 21.0;

pub const FAMILIES: [&str; 50] = [
    "air_defense",
    "air_sweeper",
    "archer_tower",
    "army_camp",
    "b_o_b_s_hut",
    "barracks",
    "blacksmith",
    "bomb_tower",
    "builder_s_hut",
    "cannon",
    "clan_castle",
    "crafting_station",
    "dark_barracks",
    "dark_elixir_drill",
    "dark_elixir_storage",
    "dark_spell_factory",
    "eagle_artillery",
    "elixir_collector",
    "elixir_storage",
    "firespitter",
    "gold_mine",
    "gold_storage",
    "guardian",
    "helper_hut",
    "hero_flag",
    "hero_hall",
    "hidden_tesla",
    "inferno_tower",
    "laboratory",
    "monolith",
    "mortar",
    "multi_archer_tower",
    "multi_gear_tower",
    "pet_house",
    "revenge_tower",
    "ricochet_cannon",
    "scattershot",
    "spell_factory",
    "spell_tower",
    "super_wizard_tower",
    "town_hall",
    "wall",
    "wizard_tower",
    "workshop",
    "x_bow",
    "giga_bomb",
    "spiky_tower",
    "firecracker_tower",
    "guardian_shrine",
    "squad_barracks",
];

pub const WALL_CLASS_ID: usize = 41;

pub const MODE_VOCAB: [&str; 14] = [
    "archer",
    "cannon",
    "earthquake",
    "ground",
    "ground_air",
    "invisibility",
    "multi",
    "poison",
    "rage",
    "single",
    "normal",
    "burst",
    "double",
    "fast",
];

pub const HERO_VOCAB: [&str; 6] = [
    "archer_queen",
    "barbarian_king",
    "dragon_duke",
    "grand_warden",
    "minion_prince",
    "royal_champion",
];

pub const GUARDIAN_VOCAB: [&str; 4] = ["none", "logger", "longshot", "smasher"];

pub const CRAFTED_DEFENSE_VOCAB: [&str; 13] = [
    "none",
    "air_bombs",
    "bomb_hive",
    "cake_a_pult",
    "crusher_mortar",
    "flame_spinner",
    "hero_bell",
    "hero_hunter",
    "hook_tower",
    "hot_candle",
    "lava_launcher",
    "light_beam",
    "roaster",
];

pub const TH_VARIANT_VOCAB: [&str; 4] = ["none", "barbarian", "archer", "wizard"];

pub fn footprint_tiles(family: &str) -> usize {
    match family {
        "guardian" => 0,
        "wall" => 1,
        // Hero flags are 2x2 in Clash of Clans (hero_flags.csv) and the detector predicts
        // integer 2x2 ground centers; using 1 here forced half-tile parity and shifted
        // every flag by +/-0.5 tiles on both axes.
        "air_sweeper" | "b_o_b_s_hut" | "builder_s_hut" | "hero_flag" | "hidden_tesla"
        | "inferno_tower" | "spell_tower" | "giga_bomb" => 2,
        "army_camp" | "eagle_artillery" | "hero_hall" | "town_hall" | "workshop" => 4,
        _ => 3,
    }
}

pub fn allowed_mode_indices(family: &str) -> Option<&'static [usize]> {
    match family {
        "inferno_tower" => Some(&[9, 6]),          // single, multi
        "x_bow" => Some(&[3, 4]),                  // ground, ground_air
        "multi_gear_tower" => Some(&[0, 1]),       // archer, cannon
        "spell_tower" => Some(&[8, 7, 5, 2]),      // rage, poison, invisibility, earthquake
        "mortar" => Some(&[10, 11]),               // normal, burst
        "cannon" => Some(&[10, 12]),               // normal, double
        "archer_tower" => Some(&[10, 13]),         // normal, fast
        _ => None,
    }
}

pub fn allowed_heading_bins(family: &str) -> Option<&'static [usize]> {
    match family {
        "air_sweeper" => Some(&[0, 1, 2, 3, 4, 5, 6, 7]),
        "firespitter" => Some(&[0, 2, 4, 6]),
        _ => None,
    }
}

pub fn merge_parents(family: &str) -> &'static [(&'static str, usize)] {
    match family {
        "multi_archer_tower" => &[("archer_tower", 2)],
        "ricochet_cannon" => &[("cannon", 2)],
        "multi_gear_tower" => &[("archer_tower", 1), ("cannon", 1)],
        "super_wizard_tower" => &[("wizard_tower", 2)],
        "firecracker_tower" => &[("archer_tower", 1), ("scattershot", 1)],
        _ => &[],
    }
}

pub fn is_supercharge_eligible(family: &str, level: i64) -> bool {
    matches!(
        (family, level),
        ("mortar", 18)
            | ("inferno_tower", 12)
            | ("bomb_tower", 13)
            | ("scattershot", 7)
            | ("monolith", 5)
            | ("revenge_tower", 2)
            | ("firespitter", 3)
            | ("super_wizard_tower", 2)
    )
}

pub fn max_walls_for_th(th: i32) -> usize {
    match th {
        9 => 250,
        10 => 275,
        11..=13 => 300,
        14..=18 => 325,
        19 => 350,
        _ => 350,
    }
}

pub fn max_hero_flags_for_th(th: i32) -> usize {
    match th {
        9 | 10 => 2,
        11 | 12 => 3,
        _ => 4,
    }
}

pub fn is_defense_family(family: &str) -> bool {
    matches!(
        family,
        "air_defense"
            | "air_sweeper"
            | "archer_tower"
            | "bomb_tower"
            | "cannon"
            | "eagle_artillery"
            | "firespitter"
            | "hidden_tesla"
            | "inferno_tower"
            | "monolith"
            | "mortar"
            | "multi_archer_tower"
            | "multi_gear_tower"
            | "revenge_tower"
            | "ricochet_cannon"
            | "scattershot"
            | "spell_tower"
            | "super_wizard_tower"
            | "wizard_tower"
            | "x_bow"
            | "giga_bomb"
            | "spiky_tower"
            | "firecracker_tower"
            | "crafting_station"
            | "town_hall"
    )
}

/// Authoritative maximum building level per family (matching `studio-catalog.json` TH19 inventory).
///
/// Used to mask `attr_level` logits so blurry video frames can never emit nonexistent levels
/// (such as Lv 3 `firecracker_tower` or Lv 2 `guardian_shrine`).
pub fn max_level_for_family(family: &str) -> Option<usize> {
    match family {
        "air_defense" => Some(17),
        "air_sweeper" => Some(7),
        "archer_tower" => Some(21),
        "army_camp" => Some(14),
        "b_o_b_s_hut" => Some(1),
        "barracks" => Some(19),
        "blacksmith" => Some(10),
        "bomb_tower" => Some(13),
        "builder_s_hut" => Some(9),
        "cannon" => Some(21),
        "clan_castle" => Some(15),
        "crafting_station" => Some(1),
        "dark_barracks" => Some(13),
        "dark_elixir_drill" => Some(12),
        "dark_elixir_storage" => Some(14),
        "dark_spell_factory" => Some(8),
        "eagle_artillery" => Some(7),
        "elixir_collector" => Some(18),
        "elixir_storage" => Some(20),
        "firespitter" => Some(3),
        "gold_mine" => Some(18),
        "gold_storage" => Some(20),
        "helper_hut" => Some(1),
        "hero_flag" => Some(1),
        "hero_hall" => Some(13),
        "hidden_tesla" => Some(18),
        "inferno_tower" => Some(12),
        "laboratory" => Some(17),
        "monolith" => Some(5),
        "mortar" => Some(18),
        "multi_archer_tower" => Some(5),
        "multi_gear_tower" => Some(4),
        "pet_house" => Some(12),
        "revenge_tower" => Some(2),
        "ricochet_cannon" => Some(5),
        "scattershot" => Some(7),
        "spell_factory" => Some(10),
        "spell_tower" => Some(4),
        "super_wizard_tower" => Some(2),
        "town_hall" => Some(19),
        "wall" => Some(20),
        "wizard_tower" => Some(17),
        "workshop" => Some(9),
        "x_bow" => Some(14),
        "giga_bomb" => Some(4),
        "spiky_tower" => Some(2),
        "firecracker_tower" => Some(2),
        "guardian_shrine" => Some(1),
        "squad_barracks" => Some(12),
        _ => None,
    }
}
