use super::{Definition, runtime::placement::Placement};
use crate::serialization::json::{canonical_u32, parse};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Metadata {
    schema_version: u32,
    quest_id: u32,
    enemy_metadata: BTreeMap<String, Enemy>,
    waves: BTreeMap<String, Wave>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Enemy {
    pub objecttype: u8,
    #[serde(deserialize_with = "super::data::present_option")]
    pub animationeffect: Option<i32>,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum Wave {
    Fixed { slots: BTreeMap<String, Slot> },
    Auto { candidates: Vec<Slot> },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    #[serde(deserialize_with = "super::data::present_option")]
    pub bosstype: Option<u8>,
}

impl Metadata {
    pub fn parse(id: u32, text: &str) -> Result<Self, String> {
        let data: Self = parse(text)?;
        if data.schema_version != 1 || data.quest_id != id {
            return Err("invalid_quest_metadata_identity".into());
        }
        for (key, enemy) in &data.enemy_metadata {
            canonical_u32(key)?;
            if enemy.objecttype > 2 {
                return Err("invalid_enemy_metadata".into());
            }
        }
        for (key, wave) in &data.waves {
            let suffix = key.strip_prefix("wave").ok_or("invalid_metadata_wave")?;
            if canonical_u32(suffix)? == 0 {
                return Err("invalid_metadata_wave".into());
            }
            let valid = |slot: &Slot| slot.bosstype.is_none_or(|value| value <= 3);
            let valid_slots = match wave {
                Wave::Fixed { slots } => {
                    for key in slots.keys() {
                        canonical_u32(key)?;
                    }
                    slots.values().all(valid)
                }
                Wave::Auto { candidates } => candidates.iter().all(valid),
            };
            if !valid_slots {
                return Err("invalid_placement_metadata".into());
            }
        }
        Ok(data)
    }

    pub fn enemy(&self, id: u32) -> Option<&Enemy> {
        self.enemy_metadata.get(&id.to_string())
    }

    pub fn wave(&self, index: u32) -> Option<&Wave> {
        self.waves.get(&format!("wave{index}"))
    }

    pub fn matches_definition(&self, definition: &Definition) -> bool {
        self.enemy_metadata
            .keys()
            .eq(definition.enemy_status.keys())
            && self.waves.len() == definition.waves.len()
            && definition
                .waves
                .iter()
                .enumerate()
                .all(
                    |(index, placement)| match (self.wave((index + 1) as u32), placement) {
                        (Some(Wave::Fixed { slots }), Placement::Fixed(enemies)) => {
                            slots.len() == enemies.len()
                                && enemies
                                    .iter()
                                    .all(|enemy| slots.contains_key(&enemy.slot.to_string()))
                        }
                        (
                            Some(Wave::Auto { candidates }),
                            Placement::Auto {
                                candidates: enemies,
                                ..
                            },
                        ) => candidates.len() == enemies.len(),
                        _ => false,
                    },
                )
    }
}
