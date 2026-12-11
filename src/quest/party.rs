//! Offline equipment belongs to the saved party, independently of Server ownership.
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const SCHEMA_VERSION: u32 = 3;
pub const MAX_REVISION: u64 = MAX_SAFE_INTEGER;
pub(crate) const UNSUPPORTED_SCHEMA: &str = "unsupported Quest party schema";
const SLOT_COUNT: usize = 2;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuestPartyData {
    pub schema_version: u32,
    pub revision: u64,
    pub formation_id: u32,
    pub members: Vec<Member>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub formation_id: u32,
    pub members: Vec<Member>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Member {
    pub character_id: u32,
    pub position_no: u8,
    pub ability_ids: [u32; SLOT_COUNT],
}

impl QuestPartyData {
    pub(crate) fn parse_saved(text: &str) -> Result<Self, String> {
        let value: serde_json::Value = crate::serialization::json::parse(text)?;
        if !value.is_object() {
            return Err("invalid Quest party data".into());
        }
        if value["schema_version"].as_u64() != Some(u64::from(SCHEMA_VERSION)) {
            return Err(UNSUPPORTED_SCHEMA.into());
        }
        serde_json::from_value(value).map_err(|error| error.to_string())
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            formation_id: self.formation_id,
            members: self.members.clone(),
        }
    }

    pub fn validate(&self, sources: &crate::assets::game_assets::Sources) -> Result<(), String> {
        if self.schema_version != SCHEMA_VERSION || !(1..=MAX_REVISION).contains(&self.revision) {
            return Err("invalid Quest party schema or revision".into());
        }
        validate_members(self.formation_id, &self.members, sources)
    }
}

impl Snapshot {
    pub fn validate_structure(&self) -> Result<(), String> {
        validate_member_structure(&self.members)
    }

    pub fn validate(&self, sources: &crate::assets::game_assets::Sources) -> Result<(), String> {
        validate_members(self.formation_id, &self.members, sources)
    }
}

pub(super) fn validate_member_structure(members: &[Member]) -> Result<(), String> {
    if !(1..=game_logic::formation::MAX_PARTY_SIZE).contains(&members.len()) {
        return Err("invalid Quest party member count".into());
    }
    let mut characters = BTreeSet::new();
    let mut positions = super::placement::OccupiedSlots::default();
    for member in members {
        if member.character_id == u32::MAX
            || !positions.insert(member.position_no)
            || member.ability_ids.contains(&u32::MAX)
            || (member.ability_ids[0] != 0 && member.ability_ids[0] == member.ability_ids[1])
        {
            return Err("invalid Quest party member or equipment".into());
        }
        if !characters.insert(crate::assets::character_source::base_character_id(
            member.character_id,
        )) {
            return Err("同じキャラクターは、別バージョンを含めて1体だけ配置できます。".into());
        }
    }
    Ok(())
}

fn validate_members(
    formation_id: u32,
    members: &[Member],
    sources: &crate::assets::game_assets::Sources,
) -> Result<(), String> {
    validate_member_structure(members)?;
    let formation = sources
        .formations
        .get(&formation_id)
        .ok_or("unknown Quest Formation")?;
    for member in members {
        let character = sources
            .characters
            .get(&member.character_id)
            .ok_or("unknown Quest Character")?;
        if !formation.positions.contains_key(&member.position_no) {
            return Err("unoccupied Quest Formation position".into());
        }
        let mut groups = [None; SLOT_COUNT];
        for (slot, id) in member
            .ability_ids
            .iter()
            .enumerate()
            .filter(|(_, id)| **id != 0)
        {
            let ability = sources.abilities.get(id).ok_or("unknown Quest Ability")?;
            let invalid = "invalid Quest Ability attribute or duplicate effect";
            if !ability.allowed_attributes.contains(&character.attribute) {
                return Err(invalid.into());
            }
            let group = Some(effect_group(ability)?);
            if groups[..slot].contains(&group) {
                return Err(invalid.into());
            }
            groups[slot] = group;
        }
    }
    Ok(())
}

fn effect_group(ability: &crate::assets::ability_source::AbilitySource) -> Result<&str, String> {
    let effect = ability.effect.as_str();
    if ability.condition == "SCALE_WITH_ALLY_KO_COUNT" {
        return match effect {
            "SELF_BUFF_ATK" | "SELF_BUFF_DEF" => Ok("ALLY_KO_STAT"),
            _ => Err("unsupported KO Ability combination".into()),
        };
    }
    Ok(match effect {
        "SELF_BUFF_ATK"
        | "SELF_BUFF_DEF"
        | "SELF_BUFF_ATK_DEF"
        | "FRIEND_ONE_BUFF_ATK"
        | "FRIEND_ONE_BUFF_DEF"
        | "ALL_FRIEND_BUFF_ATK"
        | "ALL_FRIEND_BUFF_DEF" => "BUFF",
        "ENEMY_ONE_DEBUFF_ATK"
        | "ENEMY_ONE_DEBUFF_DEF"
        | "ALL_ENEMY_DEBUFF_ATK"
        | "ALL_ENEMY_DEBUFF_DEF" => "DEBUFF",
        "SELF_BUFF_NORMAL_ATTACK_DAMAGE" | "ENEMY_ONE_DAMAGE_X2" => "DAMAGE_INCREASE",
        "SELF_EVADE"
        | "SELF_RESIST_SILENCE"
        | "SELF_RESIST_NO_AREA_ATTACK"
        | "SELF_RESIST_BLIND" => "AVOIDANCE",
        "ENEMY_INFLICT_COMA"
        | "ENEMY_INFLICT_POISON"
        | "ENEMY_INFLICT_NO_AREA_ATTACK"
        | "ENEMY_INFLICT_BLIND" => "STATUS_ATTACK",
        "FRIEND_HEAL_HP" | "SELF_HEAL_HP" => "HEAL",
        _ => effect,
    })
}
