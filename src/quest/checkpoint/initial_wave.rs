use super::{
    AutoMode, DropHistory, MAX_SAFE_INTEGER, PlacedCombatant, RestoredCombatant, RestoredRoster,
    RestoredWave, SCHEMA_VERSION, WaveControls, next_wave::build_wave_enemies, plan_initial_waves,
};
use crate::{
    assets::game_assets::Sources,
    quest::{
        data::{F32Bits, U64Decimal},
        metadata::Metadata,
        party::Snapshot,
        runtime::{ALLY_PLAYER_ID, ENEMY_PLAYER_ID, order, queue::Queues},
    },
};
use game_logic::{
    model::{AbilityBattleState, CharacterAttribute, CharacterBattle, HitPoints, SkillBattleState},
    pseudorandom::Random,
};
use serde_json::{Value, json};

pub struct InitialWaveInput<'a> {
    pub quest_id: u32,
    pub run_id: u64,
    pub seed: u64,
    pub auto_mode: AutoMode,
    pub speed: u8,
    pub party: &'a Snapshot,
    pub party_revision: u64,
    pub quest: &'a str,
    pub metadata: &'a str,
    pub fingerprints: Value,
}

/// Stages the first Wave after verified catalog inputs and before accepting battle input.
pub fn prepare_initial_wave(
    input: InitialWaveInput<'_>,
    sources: &Sources,
    opening: impl FnOnce(&mut RestoredRoster, &mut Random) -> Result<(), String>,
) -> Result<RestoredWave, String> {
    input.party.validate(sources)?;
    if !(1..=MAX_SAFE_INTEGER).contains(&input.run_id)
        || !(1..=crate::quest::party::MAX_REVISION).contains(&input.party_revision)
        || !matches!(input.speed, 1 | 2 | 4)
    {
        return Err("Invalid Quest start settings or identity".into());
    }
    let definitions = sources
        .quest_enemies
        .get(&input.quest_id)
        .ok_or("Missing Quest enemies")?;
    let metadata = Metadata::parse(input.quest_id, input.metadata)?;
    let allies = build_allies(input.party, sources)?;
    let initial = plan_initial_waves(
        input.quest_id,
        input.quest,
        input.metadata,
        input.seed,
        allies.len() as u32 + 1,
    )?;
    let enemies = build_wave_enemies(&initial.waves[0], definitions, u64::from(ENEMY_PLAYER_ID))
        .map_err(|error| error.to_string())?;
    let mut roster = RestoredRoster { allies, enemies };
    let mut random = initial.random;
    apply_opening_buffs(&mut roster, sources)?;
    opening(&mut roster, &mut random)?;
    initialize_order(
        &mut roster,
        &sources.formations[&input.party.formation_id],
        &mut random,
    )?;
    let mut drops = DropHistory {
        drop_slot_count: 0,
        drop_results: vec![],
        drop_evaluated_enemies: vec![],
        final_wave_guaranteed_drop_reserved: initial.guaranteed_drop_reserved,
        final_wave_guaranteed_drop_claimed: false,
    };
    for enemy in roster
        .enemies
        .iter()
        .filter(|placed| placed.battle.actor.hp.current_hp == 0.0)
    {
        super::drop_runtime::evaluate_enemy(
            &mut drops,
            &initial.waves,
            &metadata,
            1,
            enemy.instance_id,
            &mut random,
        )
        .map_err(|error| error.to_string())?;
    }
    let queues = Queues::new(initial.panels);
    let basis = json!({
        "schema_version": SCHEMA_VERSION, "quest_id":input.quest_id, "quest_run_id":input.run_id,
        "quest_initial_seed":U64Decimal(input.seed), "party_snapshot":input.party,
        "party_revision":input.party_revision,"wave_plans":initial.waves,"current_turn":0,
        "formation_fingerprint_sha256":input.fingerprints["formation_fingerprint_sha256"],
        "quest_definition_fingerprint_sha256":input.fingerprints["quest_definition_fingerprint_sha256"],
        "calculation_master_fingerprints":input.fingerprints["calculation_master_fingerprints"],
        "display_metadata_fingerprints":input.fingerprints["display_metadata_fingerprints"],
        "last_ally_attacker_character_id":null,"opening_abilities_applied":true,
        "action_queue":[],"skill_queue":[],"reserved_actions":[],"ally_hit_combo":0
    });
    Ok(RestoredWave {
        wave_index: 1,
        plans: initial.waves,
        controls: WaveControls {
            random,
            panels: initial.panels,
            auto_mode: input.auto_mode,
            speed_multiplier: input.speed,
            enemy_registration_remaining_seconds: F32Bits::new(
                queues.enemy_registration_remaining(),
            )?,
            play_time_enabled: true,
        },
        queues,
        roster,
        drops,
        metadata,
        quest_id: input.quest_id,
        awaiting_wave_checkpoint: true,
        checkpoint_basis: basis,
        reserved_skills: Default::default(),
        active_skill: None,
        active_normal: None,
        pending_turn_reactions: Default::default(),
        combo: Default::default(),
        ending: Default::default(),
    })
}

fn apply_opening_buffs(roster: &mut RestoredRoster, sources: &Sources) -> Result<(), String> {
    use crate::assets::ability_source::Magnitude;
    for placed in roster.allies.iter_mut().chain(&mut roster.enemies) {
        let actor = &mut placed.battle.actor;
        if actor.hp.current_hp <= 0.0 {
            continue;
        }
        for state in &mut actor.ability_states {
            if state.ability_id == 0 {
                continue;
            }
            let source = sources
                .abilities
                .get(&state.ability_id)
                .ok_or("Missing Quest Ability")?;
            if source.condition != "ALWAYS" {
                continue;
            }
            let values = source.battle_values();
            let magnitude = values.and_then(|value| value.magnitude);
            let (attack, defense) = match (source.effect.as_str(), magnitude) {
                ("SELF_BUFF_ATK", Some(Magnitude::StatCorrection(attack))) => (attack, 0.0),
                ("SELF_BUFF_DEF", Some(Magnitude::StatCorrection(defense))) => (0.0, defense),
                ("SELF_BUFF_ATK_DEF", Some(Magnitude::AttackAndDefense { attack, defense })) => {
                    (attack, defense)
                }
                ("SELF_BUFF_ATK" | "SELF_BUFF_DEF" | "SELF_BUFF_ATK_DEF", _) => {
                    return Err("Missing Quest opening Ability magnitude".into());
                }
                _ => continue,
            };
            // Opening corrections add the magnitude from each equipped Ability.
            actor.buff_debuff_effect.attack_buff += attack;
            actor.buff_debuff_effect.defense_buff += defense;
            state.activation_count = state
                .activation_count
                .checked_add(1)
                .ok_or("Quest Ability activation counter overflow")?;
            state.activated_this_turn = true;
        }
        game_logic::status_abnormality::update_buff_state(actor);
    }
    Ok(())
}

fn initialize_order(
    roster: &mut RestoredRoster,
    formation: &crate::assets::formation_source::Formation,
    random: &mut Random,
) -> Result<(), String> {
    use crate::assets::formation_source::corrected_speed;
    let mut timing = Vec::new();
    for (ally, placed) in roster
        .allies
        .iter_mut()
        .map(|placed| (true, placed))
        .chain(roster.enemies.iter_mut().map(|placed| (false, placed)))
    {
        let battle = &mut placed.battle;
        let actor = &battle.actor;
        let correction = if ally {
            formation
                .quest_correction(placed.formation_slot, actor.attribute as u8)?
                .formation
        } else {
            Default::default()
        };
        battle.timing.speed_current = corrected_speed(battle.timing.speed_base, &correction)?;
        if actor.hp.current_hp > 0.0 {
            let buff = &actor.buff_debuff_effect;
            // Effective stat = base × (1 + Formation) × (1 + clamp(buff − debuff, −1, 3)).
            timing.push(order::InitialActor {
                timing: &mut battle.timing,
                attack: actor.attack
                    * (1.0 + correction.attack)
                    * (1.0 + (buff.attack_buff - buff.attack_debuff).clamp(-1.0, 3.0)),
                defense: actor.defense
                    * (1.0 + correction.defense)
                    * (1.0 + (buff.defense_buff - buff.defense_debuff).clamp(-1.0, 3.0)),
                base_attack: actor.attack,
            });
        }
    }
    order::initialize(&mut timing, false, random).map_err(|error| error.to_string())
}

fn build_allies(party: &Snapshot, sources: &Sources) -> Result<Vec<PlacedCombatant>, String> {
    let mut members: Vec<_> = party.members.iter().collect();
    members.sort_by_key(|member| member.position_no);
    members
        .into_iter()
        .enumerate()
        .map(|(index, member)| {
            let source = &sources.characters[&member.character_id];
            let stats = source.battle_stats().map_err(|error| error.to_string())?;
            let mapping = source.loadout.quest_mapping()?;
            let slot = |skill_id| SkillBattleState {
                skill_id,
                activation_count: 0,
            };
            Ok(PlacedCombatant {
                instance_id: index as u32 + 1,
                formation_slot: member.position_no,
                occupied_slots: vec![member.position_no],
                battle: RestoredCombatant {
                    actor: CharacterBattle {
                        id: stats.id,
                        attribute: CharacterAttribute::try_from(u32::from(source.attribute))
                            .map_err(|error| error.to_string())?,
                        hp: HitPoints {
                            max_hp: stats.max_hp,
                            current_hp: stats.max_hp,
                        },
                        attack: stats.attack,
                        defense: stats.defense,
                        speed: stats.speed,
                        bp: u16::from(source.bp),
                        skill_state: slot(mapping.skill1_id.unwrap_or(0)),
                        uf_skill_state: mapping.skill2_id.map(slot),
                        ability_states: member
                            .ability_ids
                            .iter()
                            .map(|&ability_id| AbilityBattleState {
                                ability_id,
                                ..Default::default()
                            })
                            .collect(),
                        owner_player_id: u64::from(ALLY_PLAYER_ID),
                        ..Default::default()
                    },
                    timing: order::Timing::new(source.speed, source.speed)
                        .map_err(|error| error.to_string())?,
                    individual_turn_count: 0,
                    skill_gauge: 0,
                    temporary_skills: vec![],
                    next_normal_attack: vec![],
                },
            })
        })
        .collect()
}
