use super::combatant_state::CombatantState;
use crate::assets::game_assets::Sources;
use crate::quest::data::SkillMapping;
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
    state: CombatantState,
}

#[derive(Deserialize)]
struct Enemy {
    enemy_id: u32,
    state: CombatantState,
}

pub fn validate_saved_stats(snapshot: &Value, sources: &Sources) -> Result<(), String> {
    let stats = SavedStats::deserialize(snapshot).map_err(|error| error.to_string())?;
    for ally in stats.ally_states {
        let source = sources
            .characters
            .get(&ally.character_id)
            .ok_or("Unknown saved Quest Character")?;
        let mapping = source.loadout.quest_mapping()?;
        ally.state.validate_sources(&mapping, sources)?;
        if ally.state.skill_gauge > mapping.gauge_limit() {
            return Err(format!(
                "Saved Quest Character {} exceeds its Skill gauge limit",
                ally.character_id
            ));
        }
        let stats = source.battle_stats().map_err(|error| error.to_string())?;
        if u32::from(ally.state.speed_base) != stats.speed as u32 {
            return Err(format!(
                "Saved Quest Character {} base speed does not match its master",
                ally.character_id
            ));
        }
        if !(0.0..=stats.max_hp).contains(&ally.state.hp.value()) {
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
            skill1_id: (source.skill1 != 0).then_some(source.skill1),
            skill2_id: (source.skill2 != 0).then_some(source.skill2),
        };
        enemy.state.validate_sources(&skills, sources)?;
        if enemy.state.skill_gauge > skills.gauge_limit() {
            return Err(format!(
                "Saved Quest enemy {} exceeds its Skill gauge limit",
                enemy.enemy_id
            ));
        }
        let stats = source.battle_stats(enemy.enemy_id)?;
        if u32::from(enemy.state.speed_base) != stats.speed as u32 {
            return Err(format!(
                "Saved Quest enemy {} base speed does not match its definition",
                enemy.enemy_id
            ));
        }
        if !(0.0..=stats.max_hp).contains(&enemy.state.hp.value()) {
            return Err(format!(
                "Saved Quest enemy {} HP exceeds its valid range",
                enemy.enemy_id
            ));
        }
    }
    Ok(())
}
