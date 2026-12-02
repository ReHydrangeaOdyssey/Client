//! Published Ability classifications are validated separately from battle conversion.
use serde::Serialize;
use std::collections::BTreeMap;

const MAX_INTENSITY_LEVEL: u8 = 7;
const MAX_PROBABILITY_LEVEL: u8 = 5;
const EFFECTS: &[&str] = &[
    "SELF_BUFF_ATK",
    "SELF_BUFF_DEF",
    "SELF_BUFF_ATK_DEF",
    "SELF_BUFF_NORMAL_ATTACK_DAMAGE",
    "FRIEND_ONE_BUFF_ATK",
    "FRIEND_ONE_BUFF_DEF",
    "ALL_FRIEND_BUFF_ATK",
    "ALL_FRIEND_BUFF_DEF",
    "ENEMY_ONE_DEBUFF_ATK",
    "ENEMY_ONE_DEBUFF_DEF",
    "ALL_ENEMY_DEBUFF_ATK",
    "ALL_ENEMY_DEBUFF_DEF",
    "IGNORE_ENEMY_DEF",
    "ENEMY_ONE_DAMAGE_X2",
    "SELF_DAMAGE_X2",
    "SELF_BUFF_FLAT_SKILL_DAMAGE",
    "FOLLOW_UP_ATTACK",
    "PRIORITIZE_PINCH_ENEMY",
    "PRIORITIZE_DEF_DOWN_ENEMY",
    "IGNORE_ENEMY_TAUNT",
    "IGNORE_ENEMY_EVASION",
    "IGNORE_ENEMY_COUNTER",
    "SELF_EVADE",
    "SELF_COUNTER",
    "SELF_EVADE_COUNTER",
    "COVER_FRIEND",
    "SELF_TAKE_ALL_DAMAGE",
    "SELF_SURVIVE_HP1",
    "ENEMY_INFLICT_COMA",
    "ENEMY_INFLICT_POISON",
    "ENEMY_INFLICT_NO_AREA_ATTACK",
    "ENEMY_INFLICT_BLIND",
    "SELF_RESIST_SILENCE",
    "SELF_RESIST_NO_AREA_ATTACK",
    "SELF_RESIST_BLIND",
    "FRIEND_HEAL_HP",
    "SELF_HEAL_HP",
    "BUFF_QUEST_EPISODE_PT",
    "BUFF_QUEST_GOLD",
];
const CONDITIONS: &[&str] = &[
    "ALWAYS",
    "ON_SELF_PINCH",
    "ON_SELF_HP_FULL",
    "SCALE_WITH_ALLY_KO_COUNT",
    "ON_SELF_KO",
    "ON_ATTACK",
    "ON_ALLY_ATTACK",
    "ON_ENEMY_ATTACK",
    "ON_FRIEND_PINCH",
    "ON_INCOMING_DAMAGE",
    "ON_LETHAL_DAMAGE",
    "ON_STATUS_INFLICT_ATTEMPT",
    "PERIODIC",
    "ON_GUILD_CB",
    "ON_QUEST_REWARD",
];

#[derive(Serialize)]
pub struct AbilitySource {
    pub effect: String,
    pub condition: String,
    pub effect_level: u8,
    pub allowed_attributes: Vec<u8>,
}

pub fn parse(text: &str) -> Result<BTreeMap<u32, AbilitySource>, String> {
    let header = [
        "ID",
        "Name",
        "Description",
        "Effect",
        "Condition",
        "EffectLevel",
        "Attribute",
    ];
    let mut result = BTreeMap::new();
    for [id, name, description, effect, condition, level, attribute] in
        crate::serialization::csv::records(text, header)?
    {
        let id = crate::serialization::csv::integer(&id)?;
        if id == 0 || id == u32::MAX {
            return Err("invalid_ability: reserved ID".into());
        }
        let effect_level = crate::serialization::csv::integer(&level)?;
        if !name.is_empty() || !description.is_empty() {
            return Err("invalid_ability: published names must be empty".into());
        }
        if !EFFECTS.contains(&effect.as_str()) || !CONDITIONS.contains(&condition.as_str()) {
            return Err("invalid_ability: unknown classification".into());
        }
        let max_level = if has_intensity(&effect) {
            MAX_INTENSITY_LEVEL
        } else {
            MAX_PROBABILITY_LEVEL
        };
        if effect_level > max_level {
            return Err("invalid_ability: level out of range".into());
        }
        let allowed_attributes = match attribute.as_str() {
            "" => vec![0, 1, 2, 3],
            "0" => vec![0],
            "1" => vec![1],
            "2" => vec![2],
            "3" => vec![3],
            _ => return Err("invalid_ability: attribute".into()),
        };
        let value = AbilitySource {
            effect,
            condition,
            effect_level,
            allowed_attributes,
        };
        if result.insert(id, value).is_some() {
            return Err("invalid_ability: duplicate ID".into());
        }
    }
    if result.is_empty() {
        return Err("invalid_ability: empty CSV".into());
    }
    Ok(result)
}

fn has_intensity(effect: &str) -> bool {
    matches!(
        effect,
        "SELF_BUFF_ATK"
            | "SELF_BUFF_DEF"
            | "SELF_BUFF_ATK_DEF"
            | "SELF_BUFF_NORMAL_ATTACK_DAMAGE"
            | "FRIEND_ONE_BUFF_ATK"
            | "FRIEND_ONE_BUFF_DEF"
            | "ALL_FRIEND_BUFF_ATK"
            | "ALL_FRIEND_BUFF_DEF"
            | "ENEMY_ONE_DEBUFF_ATK"
            | "ENEMY_ONE_DEBUFF_DEF"
            | "ALL_ENEMY_DEBUFF_ATK"
            | "ALL_ENEMY_DEBUFF_DEF"
            | "SELF_BUFF_FLAT_SKILL_DAMAGE"
            | "FRIEND_HEAL_HP"
            | "SELF_HEAL_HP"
            | "BUFF_QUEST_EPISODE_PT"
            | "BUFF_QUEST_GOLD"
    )
}
