use crate::assets::game_assets::Sources;
use crate::quest::data::{EnemySkill, F32Bits, SkillMapping};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct SavedStats {
    quest_id: u32,
    ally_states: Vec<Ally>,
    enemy_states: Vec<Enemy>,
}

#[derive(Deserialize)]
struct Ally {
    character_id: u32,
    state: State,
}

#[derive(Deserialize)]
struct Enemy {
    enemy_id: u32,
    state: State,
}

#[derive(Deserialize)]
struct State {
    hp: F32Bits,
    skill_gauge: u16,
}

pub fn validate_saved_stats(snapshot: &Value, sources: &Sources) -> Result<(), String> {
    let stats = SavedStats::deserialize(snapshot).map_err(|error| error.to_string())?;
    for ally in stats.ally_states {
        let source = sources
            .characters
            .get(&ally.character_id)
            .ok_or("Unknown saved Quest Character")?;
        if ally.state.skill_gauge > source.loadout.quest_mapping()?.gauge_limit() {
            return Err(format!(
                "Saved Quest Character {} exceeds its Skill gauge limit",
                ally.character_id
            ));
        }
        if !(0.0..=source.hp as f32).contains(&ally.state.hp.value()) {
            return Err(format!(
                "Saved Quest Character {} HP exceeds its valid range",
                ally.character_id
            ));
        }
    }
    let enemies = sources
        .quest_enemies
        .get(&stats.quest_id)
        .ok_or("Saved Quest enemy definitions are unavailable")?;
    for enemy in stats.enemy_states {
        let source = enemies
            .get(&enemy.enemy_id.to_string())
            .ok_or("Unknown saved Quest EnemyID")?;
        let skills = SkillMapping {
            skill1_id: enemy_skill_id(&source.skill1)?,
            skill2_id: enemy_skill_id(&source.skill2)?,
        };
        if enemy.state.skill_gauge > skills.gauge_limit() {
            return Err(format!(
                "Saved Quest enemy {} exceeds its Skill gauge limit",
                enemy.enemy_id
            ));
        }
        if !(0.0..=source.hp as f32).contains(&enemy.state.hp.value()) {
            return Err(format!(
                "Saved Quest enemy {} HP exceeds its valid range",
                enemy.enemy_id
            ));
        }
    }
    Ok(())
}

fn enemy_skill_id(skill: &EnemySkill) -> Result<Option<u32>, String> {
    match skill {
        EnemySkill::Id(0) => Ok(None),
        EnemySkill::Id(id) if *id != u32::MAX => Ok(Some(*id)),
        _ => Err("Saved Quest enemy has an unresolved Skill reference".into()),
    }
}
