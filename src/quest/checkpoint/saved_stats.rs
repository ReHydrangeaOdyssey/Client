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
        validate_combatant(
            &ally.state,
            &mapping,
            sources,
            format_args!("Character {}", ally.character_id),
            "master",
            || source.battle_stats().map_err(|error| error.to_string()),
        )?;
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
        validate_combatant(
            &enemy.state,
            &skills,
            sources,
            format_args!("enemy {}", enemy.enemy_id),
            "definition",
            || source.battle_stats(enemy.enemy_id),
        )?;
    }
    Ok(())
}

fn validate_combatant(
    state: &CombatantState,
    skills: &SkillMapping,
    sources: &Sources,
    actor: std::fmt::Arguments<'_>,
    speed_source: &str,
    battle_stats: impl FnOnce() -> Result<game_logic::model::PartyCharacterStatus, String>,
) -> Result<(), String> {
    state.validate_sources(skills, sources)?;
    if state.skill_gauge > skills.gauge_limit() {
        return Err(format!("Saved Quest {actor} exceeds its Skill gauge limit"));
    }
    let stats = battle_stats()?;
    if u32::from(state.speed_base) != stats.speed as u32 {
        return Err(format!(
            "Saved Quest {actor} base speed does not match its {speed_source}"
        ));
    }
    if !(0.0..=stats.max_hp).contains(&state.hp.value()) {
        return Err(format!("Saved Quest {actor} HP exceeds its valid range"));
    }
    Ok(())
}
