use crate::quest::{
    metadata::{Metadata, Wave},
    runtime::placement::BOARD_SIZE,
};
use crate::serialization::json;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

mod drops;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WavePlan {
    pub wave_index: u32,
    pub enemies: Vec<PlannedEnemy>,
}

#[derive(Deserialize, PartialEq, Serialize)]
pub struct EnemyIdentity {
    pub character_instance_id: u32,
    pub enemy_id: u32,
    pub formation_slot_id: u8,
    pub occupied_slots: Vec<u8>,
}

#[derive(Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Drop {
    pub probability: f32,
    pub count: u64,
}

#[derive(Deserialize, Serialize)]
pub struct PlannedEnemy {
    #[serde(flatten)]
    pub identity: EnemyIdentity,
    pub drop: BTreeMap<String, Drop>,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub bosstype: Option<u8>,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub source_candidate_index: Option<usize>,
}

pub fn validate_wave_plans(snapshot: &str, quest: &str, metadata: &str) -> Result<(), String> {
    let snapshot: Value = json::parse(snapshot)?;
    restore_wave_plans(&snapshot, quest, metadata).map(|_| ())
}

pub(super) fn restore_wave_plans(
    snapshot: &Value,
    quest: &str,
    metadata: &str,
) -> Result<Vec<WavePlan>, String> {
    let quest: Value = json::parse(quest)?;
    let quest_id = u32::deserialize(&snapshot["quest_id"]).map_err(|_| "Invalid saved QuestID")?;
    let metadata = Metadata::parse(quest_id, metadata)?;
    let plans: Vec<WavePlan> = serde_json::from_value(snapshot["wave_plans"].clone())
        .map_err(|error| error.to_string())?;
    let resume =
        u32::deserialize(&snapshot["resume_wave_index"]).map_err(|_| "Invalid resume Wave")?;
    if resume == 0
        || resume as usize > plans.len()
        || plans.len()
            != quest
                .as_object()
                .ok_or("Invalid Quest definition")?
                .keys()
                .filter(|key| key.starts_with("wave"))
                .count()
    {
        return Err("Quest checkpoint Wave count mismatch".into());
    }
    let mut instances = BTreeSet::new();
    for ally in snapshot["ally_states"]
        .as_array()
        .ok_or("Missing ally states")?
    {
        let id = serde_json::from_value::<u32>(ally["character_instance_id"].clone())
            .map_err(|error| error.to_string())?;
        if id == 0 || !instances.insert(id) {
            return Err("Invalid or duplicate Quest ally instance".into());
        }
    }
    for (index, plan) in plans.iter().enumerate() {
        if u64::from(plan.wave_index) != index as u64 + 1 {
            return Err("Quest checkpoint Wave order mismatch".into());
        }
        let key = format!("wave{}", plan.wave_index);
        validate_wave(
            plan,
            &quest[&key]["placement"],
            metadata
                .wave(plan.wave_index)
                .ok_or("Missing saved Quest Wave metadata")?,
            &mut instances,
        )?;
        if plan.wave_index == resume {
            validate_enemy_states(&snapshot["enemy_states"], plan)?;
        }
    }
    drops::validate(snapshot, &plans, &metadata, resume)?;
    Ok(plans)
}

pub(super) fn validate_wave(
    plan: &WavePlan,
    placement: &Value,
    metadata: &Wave,
    instances: &mut BTreeSet<u32>,
) -> Result<(), String> {
    let bad = || {
        format!(
            "Quest checkpoint placement mismatch in Wave {}",
            plan.wave_index
        )
    };
    let count = plan.enemies.len() as u64;
    let fixed = match placement["mode"].as_str() {
        Some("fixed")
            if placement["slots"]
                .as_object()
                .is_some_and(|slots| slots.len() as u64 == count) =>
        {
            true
        }
        Some("auto")
            if placement["min_count"]
                .as_u64()
                .zip(placement["max_count"].as_u64())
                .is_some_and(|(min, max)| (min..=max).contains(&count)) =>
        {
            false
        }
        _ => return Err(bad()),
    };
    if count == 0 || count > u64::from(BOARD_SIZE) {
        return Err(bad());
    }
    let mut occupied = BTreeSet::new();
    for enemy in &plan.enemies {
        let id = &enemy.identity;
        if id.character_instance_id == 0
            || !instances.insert(id.character_instance_id)
            || id
                .occupied_slots
                .iter()
                .any(|slot| !(1..=BOARD_SIZE).contains(slot) || !occupied.insert(*slot))
        {
            return Err(bad());
        }
        let mut slots = vec![id.formation_slot_id];
        let (source, visual) = match (fixed, metadata, enemy.source_candidate_index) {
            (true, Wave::Fixed { slots: visual }, None) => {
                let slot = id.formation_slot_id.to_string();
                let source = &placement["slots"][&slot];
                let multi: Vec<u8> =
                    serde_json::from_value(source["multi"].clone()).map_err(|_| bad())?;
                slots.extend(multi);
                slots.sort_unstable();
                (source, visual.get(&slot).ok_or_else(bad)?)
            }
            (false, Wave::Auto { candidates }, Some(index)) => (
                &placement["candidates"][index],
                candidates.get(index).ok_or_else(bad)?,
            ),
            _ => return Err(bad()),
        };
        let drops = serde_json::from_value::<BTreeMap<String, Drop>>(source["drop"].clone())
            .map_err(|_| bad())?;
        if source["id"].as_u64() != Some(u64::from(id.enemy_id))
            || slots != id.occupied_slots
            || drops != enemy.drop
            || visual.bosstype != enemy.bosstype
        {
            return Err(bad());
        }
    }
    Ok(())
}

fn validate_enemy_states(states: &Value, plan: &WavePlan) -> Result<(), String> {
    let bad = "Quest checkpoint enemy states do not match the saved placement";
    let states: Vec<EnemyIdentity> = serde_json::from_value(states.clone()).map_err(|_| bad)?;
    let mut instances = BTreeSet::new();
    if states.len() != plan.enemies.len()
        || states.iter().any(|state| {
            !instances.insert(state.character_instance_id)
                || !plan.enemies.iter().any(|enemy| enemy.identity == *state)
        })
    {
        return Err(bad.into());
    }
    Ok(())
}
