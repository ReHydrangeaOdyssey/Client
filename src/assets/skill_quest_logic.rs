use super::{master_source::SkillSource, skill_code::MainEffect};
use serde::Deserialize;
use std::collections::BTreeMap;

pub const PATH: &str = "./assets/data/skill/skill_quest_logic.json";
pub const KIND: &str = "skill_quest_logic_json";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CalculationInput {
    FixedDamageAbility(bool),
    ReactionRatePermille(u16),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    schema_version: u8,
    skills: BTreeMap<String, Record>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Record {
    Fixed(FixedRecord),
    Reaction(ReactionRecord),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FixedRecord {
    main_effect: String,
    fixed_damage_ability_enabled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReactionRecord {
    main_effect: String,
    reaction_rate_permille: u16,
}

pub fn required(skill: &SkillSource) -> bool {
    match MainEffect::parse(&skill.main_effect) {
        Some(MainEffect::Attack(code)) => code.fixed_damage,
        Some(MainEffect::Counter | MainEffect::Taunt | MainEffect::FollowUpFriend) => true,
        _ => false,
    }
}

pub fn parse(
    text: &str,
    skills: &BTreeMap<u32, SkillSource>,
) -> Result<BTreeMap<u32, CalculationInput>, String> {
    let document: Document = crate::serialization::json::parse(text)?;
    if document.schema_version != 1 {
        return Err("invalid_skill_quest_logic_schema".into());
    }
    document
        .skills
        .into_iter()
        .map(|(key, record)| {
            let id = crate::serialization::json::canonical_u32(&key)?;
            let skill = skills
                .get(&id)
                .filter(|_| id > 0 && id < u32::MAX)
                .ok_or_else(|| format!("unknown_skill_quest_logic_id: {key}"))?;
            let effect = MainEffect::parse(&skill.main_effect);
            let value = match (effect, record) {
                (Some(MainEffect::Attack(code)), Record::Fixed(record))
                    if code.fixed_damage && record.main_effect == skill.main_effect =>
                {
                    CalculationInput::FixedDamageAbility(record.fixed_damage_ability_enabled)
                }
                (
                    Some(MainEffect::Counter | MainEffect::Taunt | MainEffect::FollowUpFriend),
                    Record::Reaction(record),
                ) if record.main_effect == skill.main_effect
                    && record.reaction_rate_permille <= 1000 =>
                {
                    CalculationInput::ReactionRatePermille(record.reaction_rate_permille)
                }
                _ => return Err(format!("invalid_skill_quest_logic_record: {key}")),
            };
            Ok((id, value))
        })
        .collect()
}
