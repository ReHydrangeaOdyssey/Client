//! Validated draw tables; persistence adapters must commit the whole operation atomically.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const OWNERSHIP_LIMIT: u32 = 1_000;
const TEN_DRAWS: u32 = 10;
const HOLY_STONE_ITEM: u32 = 1;
const KNIGHT_POINT_ITEM: u32 = 3;
const HOLY_STONE_COST: u32 = 5;
const KNIGHT_POINT_COST: u32 = 300;

#[derive(Clone, Copy, Deserialize, Serialize)]
pub enum Currency {
    HolyStone,
    KnightPoint,
}

impl Currency {
    pub fn cost(self, draws: u32) -> Result<(u32, u32), String> {
        if !matches!(draws, 1 | TEN_DRAWS) {
            return Err("invalid_gacha_draw_count".into());
        }
        let (item, unit_cost) = match self {
            Self::HolyStone => (HOLY_STONE_ITEM, HOLY_STONE_COST),
            Self::KnightPoint => (KNIGHT_POINT_ITEM, KNIGHT_POINT_COST),
        };
        // No bulk discount: required currency = number of draws * unit cost.
        Ok((item, draws * unit_cost))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Table {
    #[serde(rename = "R")]
    pub rare: Vec<u32>,
    #[serde(rename = "SR")]
    pub super_rare: Vec<u32>,
    #[serde(rename = "SSR")]
    pub super_super_rare: Vec<u32>,
    #[serde(rename = "UR")]
    pub ultra_rare: Vec<u32>,
}

pub fn identity(path: &str) -> Result<(Currency, u32), String> {
    let file = path
        .strip_prefix("./assets/gacha/")
        .and_then(|v| v.strip_suffix(".json"))
        .ok_or("invalid_gacha_path")?;
    let (currency, id) = if let Some(id) = file.strip_prefix("gacha_rare_") {
        (Currency::HolyStone, id)
    } else if let Some(id) = file.strip_prefix("gacha_normal_") {
        (Currency::KnightPoint, id)
    } else {
        return Err("invalid_gacha_path".into());
    };
    Ok((currency, crate::serialization::json::canonical_u32(id)?))
}

impl Table {
    pub fn contains_character(&self, id: u32) -> bool {
        [
            &self.rare,
            &self.super_rare,
            &self.super_super_rare,
            &self.ultra_rare,
        ]
        .iter()
        .any(|entries| entries.contains(&id))
    }

    pub fn validate(&self, characters: &BTreeSet<u32>) -> Result<BTreeSet<String>, String> {
        let mut seen = BTreeSet::new();
        let mut blockers = BTreeSet::new();
        for entries in [
            &self.rare,
            &self.super_rare,
            &self.super_super_rare,
            &self.ultra_rare,
        ] {
            if entries.is_empty() {
                return Err("invalid_gacha: empty rarity".into());
            }
            for id in entries {
                if !characters.contains(id) {
                    return Err("invalid_gacha: unknown CharacterID".into());
                }
                // Input duplicates are not authorization to invent weighted or cross-rarity rules.
                if !seen.insert(*id) {
                    return Err("invalid_gacha: duplicate CharacterID".into());
                }
            }
        }
        blockers.insert("gacha_ownership_commit_unavailable".into());
        Ok(blockers)
    }
}
