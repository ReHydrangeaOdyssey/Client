use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::{quest::data::CharacterLoadout, serialization::csv};

const MAX_ATTRIBUTE: u8 = 3;
const MAX_SPEED: u8 = 32;
const MAX_BP: u8 = 99;
pub(super) const HEADER: [&str; 14] = [
    "ID",
    "Attribute",
    "BP",
    "HP",
    "Attack",
    "Defence",
    "Speed",
    "Skill",
    "UF",
    "Tactics1",
    "Tactics2",
    "Characteristic",
    "KnightSkill",
    "SupportSkill",
];

#[derive(Serialize)]
pub struct CharacterSource {
    pub id: u32,
    pub attribute: u8,
    pub bp: u8,
    pub hp: u32,
    pub attack: u16,
    pub defense: u16,
    pub speed: u8,
    pub loadout: CharacterLoadout,
}

impl CharacterSource {
    pub fn battle_stats(
        &self,
    ) -> Result<game_logic::model::PartyCharacterStatus, game_logic::Error> {
        use game_logic::model::{PartyCharacterStatus, SpeedRank};

        // Initial maximum HP is the source HP converted once to battle f32.
        Ok(PartyCharacterStatus {
            id: self.id,
            max_hp: self.hp as f32,
            attack: f32::from(self.attack),
            defense: f32::from(self.defense),
            speed: SpeedRank::try_from(u32::from(self.speed))?,
        })
    }
}

pub(super) fn collection_name(character_id: u32, collections: &Value) -> Option<&str> {
    // Display lookup: base = ID % 10000; file = base / 1000; index = (base % 1000) - 1.
    let base = character_id % 10_000;
    let file = match base / 1_000 {
        1 => "CUT",
        2 => "STICK",
        3 => "HIT",
        4 => "SHOOT",
        _ => return None,
    };
    let index = base.rem_euclid(1_000).checked_sub(1)? as usize;
    collections[file]["unitList"]
        .as_array()?
        .get(index)?
        .get("charaName")?
        .as_str()
}

#[cfg(test)]
mod tests {
    use super::collection_name;
    use serde_json::json;

    #[test]
    fn names_use_only_the_base_id_and_the_matching_collection() {
        let collections = json!({
            "CUT": {"unitList": [{"charaName": "Cut name"}]},
            "STICK": {"unitList": [{"charaName": "Stick name"}, {"charaName": 42}]},
        });
        assert_eq!(collection_name(1_311_001, &collections), Some("Cut name"));
        assert_eq!(collection_name(12_001, &collections), Some("Stick name"));
        for id in [1_000, 1_002, 2_002, 3_001] {
            assert_eq!(collection_name(id, &collections), None);
        }
    }
}

pub fn parse(text: &str) -> Result<BTreeMap<u32, CharacterSource>, String> {
    let mut records = BTreeMap::new();
    for row in csv::records(text, HEADER)? {
        let [
            id,
            attribute,
            bp,
            hp,
            attack,
            defense,
            speed,
            skill,
            uf,
            tactics1,
            tactics2,
            characteristic,
            knight_skill,
            support_skill,
        ] = row;
        let record = CharacterSource {
            id: csv::integer(&id)?,
            attribute: csv::integer(&attribute)?,
            bp: csv::integer(&bp)?,
            hp: csv::integer(&hp)?,
            attack: csv::integer(&attack)?,
            defense: csv::integer(&defense)?,
            speed: csv::integer(&speed)?,
            loadout: CharacterLoadout {
                skill: csv::integer(&skill)?,
                uf: csv::integer(&uf)?,
                tactics1: csv::integer(&tactics1)?,
                tactics2: csv::integer(&tactics2)?,
                characteristic: csv::integer(&characteristic)?,
                knight_skill: csv::integer(&knight_skill)?,
                support_skill: csv::integer(&support_skill)?,
            },
        };
        if record.loadout.has_duplicate_skills() {
            return Err(format!(
                "invalid_csv: CharacterID={} duplicate SkillID",
                record.id
            ));
        }
        if record.id == u32::MAX
            || record.attribute > MAX_ATTRIBUTE
            || record.speed > MAX_SPEED
            || record.bp > MAX_BP
            || record.hp == 0
            || record.loadout.skill_ids().is_empty()
            || record.loadout.skill_ids().contains(&u32::MAX)
        {
            return Err(format!(
                "invalid_csv: CharacterID={} invalid value",
                record.id
            ));
        }
        if records.insert(record.id, record).is_some() {
            return Err("invalid_csv: duplicate CharacterID".into());
        }
    }
    if records.is_empty() {
        return Err("invalid_csv: empty Character master".into());
    }
    Ok(records)
}
