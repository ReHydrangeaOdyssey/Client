//! Snapshot envelope only. State and wave-plan adapters must additionally validate
//! every common battle field and master reference before constructing a runtime.
use crate::quest::data::{F32Bits, U64Decimal};
use crate::quest::runtime::{PANEL_COUNT, Panel};
use game_logic::pseudorandom::Random;
use serde::{Deserialize, Serialize};

mod combatant_state;
mod damage_math;
mod drop_runtime;
mod encode;
mod initial_plan;
mod initial_wave;
mod knockout_stats;
mod ko_ability;
mod next_wave;
mod normal_counter;
mod normal_cover;
mod normal_evasion;
mod normal_hit;
mod normal_modifiers;
mod normal_priority;
mod normal_pursuit;
mod normal_status;
mod periodic_heal;
mod placement;
mod revival;
mod rewards;
mod roster;
mod saved_party;
mod saved_stats;
mod skill_attack;
mod skill_effects;
mod skill_reactions;
mod skill_targets;
mod special_skill;
mod stats;
mod support_skill;
mod turn_update;
mod view;
mod wave_actions;
mod wave_end;
pub use combatant_state::{
    RestoredCombatant, SavedNextAttack, SavedTemporarySkill, restore_combatant,
    validate_combatant_states,
};
pub use initial_plan::{InitialPlan, plan_initial_waves};
pub use initial_wave::{InitialWaveInput, prepare_initial_wave};
pub use normal_counter::{NormalCounterResult, SecondaryHitResult};
pub use normal_cover::NormalTargets;
pub use normal_hit::{NormalHitModifiers, NormalHitResult};
pub use placement::{
    Drop as PlannedDrop, EnemyIdentity, PlannedEnemy, WavePlan, validate_wave_plans,
};
pub use roster::{PlacedCombatant, RestoredRoster, restore_roster};
pub use saved_party::validate_saved_party;
pub use saved_stats::validate_saved_stats;
pub use skill_attack::AttackSkillHit;
pub use skill_targets::{AttackSkillTargets, SkillTargetCell};
pub use support_skill::AllySkillResult;
pub use turn_update::{PendingTurnReaction, PoisonOutcome};
pub use wave_actions::{
    ActionStep, ManualAction, NormalAction, RegisteredAction, SkillReservation,
};
pub use wave_end::{WaveEndDecision, WaveEndReadiness};

pub struct RestoredWave {
    pub wave_index: u32,
    current_turn: u64,
    pub plans: Vec<WavePlan>,
    pub controls: WaveControls,
    pub queues: crate::quest::runtime::queue::Queues,
    pub roster: RestoredRoster,
    pub drops: DropHistory,
    metadata: crate::quest::metadata::Metadata,
    ko_abilities: ko_ability::KoAbilities,
    healing_abilities: periodic_heal::HealingAbilities,
    knockout_stats: knockout_stats::KnockoutStats,
    turn_heals: Vec<periodic_heal::HealEvent>,
    action_heals: Vec<periodic_heal::HealEvent>,
    quest_id: u32,
    awaiting_wave_checkpoint: bool,
    checkpoint_basis: serde_json::Value,
    reserved_skills: std::collections::BTreeMap<u32, SkillReservation>,
    active_skill: Option<SkillReservation>,
    active_normal: Option<wave_actions::ActiveNormal>,
    pending_turn_reactions: Vec<(u32, turn_update::ReactionKind)>,
    combo: crate::quest::runtime::Combo,
    ending: wave_end::State,
}

impl RestoredWave {
    pub fn awaiting_checkpoint(&self) -> bool {
        self.awaiting_wave_checkpoint
    }

    /// Applies foreground time before processing an input or a speed change.
    pub fn advance_wait(&mut self, foreground_seconds: f32) -> Result<(), game_logic::Error> {
        use game_logic::model::StatusAbnormalityID;

        if !self.accepts_action_registration() {
            return Ok(());
        }
        let speed = self.controls.speed_multiplier;
        let play = self.controls.play_time_enabled;
        self.queues
            .advance_registration(foreground_seconds, speed, play)?;
        self.sync_registration_timer()?;
        for (enemy, side) in [
            (false, &mut self.roster.allies),
            (true, &mut self.roster.enemies),
        ] {
            for placed in side {
                let battle = &mut placed.battle;
                let actor = &battle.actor;
                if actor.hp.current_hp == 0.0 {
                    continue;
                }
                let coma = actor
                    .status_abnormalities
                    .iter()
                    .any(|status| status.status_id == StatusAbnormalityID::Coma);
                battle.timing.advance(
                    foreground_seconds,
                    speed,
                    play,
                    coma,
                    enemy,
                    actor.attack,
                )?;
            }
        }
        Ok(())
    }

    fn sync_registration_timer(&mut self) -> Result<(), game_logic::Error> {
        self.controls.enemy_registration_remaining_seconds =
            F32Bits::new(self.queues.enemy_registration_remaining())
                .map_err(|_| game_logic::Error::InvalidValue("enemy registration timer"))?;
        Ok(())
    }
}

/// Builds the Wave state after the caller verifies the fingerprints from the active catalog.
pub fn restore_wave(
    snapshot: &serde_json::Value,
    quest: &str,
    metadata: &str,
    sources: &crate::assets::game_assets::Sources,
    ally_owner_id: u64,
    enemy_owner_id: u64,
) -> Result<RestoredWave, String> {
    if snapshot["schema_version"].as_u64() != Some(u64::from(SCHEMA_VERSION)) {
        return Err("Unsupported checkpoint schema; saved data was preserved".into());
    }
    validate_scheduling(snapshot)?;
    let controls = restore_wave_controls(snapshot)?;
    let quest_id = u32::deserialize(&snapshot["quest_id"]).map_err(|error| error.to_string())?;
    let mut queues = crate::quest::runtime::queue::Queues::new(controls.panels);
    queues
        .restore_enemy_registration(controls.enemy_registration_remaining_seconds.value())
        .map_err(|error| error.to_string())?;
    Ok(RestoredWave {
        wave_index: u32::deserialize(&snapshot["resume_wave_index"])
            .map_err(|error| error.to_string())?,
        current_turn: 0,
        plans: placement::restore_wave_plans(snapshot, quest, metadata)?,
        controls,
        queues,
        roster: restore_roster(snapshot, sources, ally_owner_id, enemy_owner_id)?,
        drops: DropHistory::deserialize(snapshot).map_err(|error| error.to_string())?,
        metadata: crate::quest::metadata::Metadata::parse(quest_id, metadata)?,
        ko_abilities: ko_ability::from_sources(sources),
        healing_abilities: periodic_heal::from_sources(sources),
        knockout_stats: knockout_stats::from_sources(sources),
        turn_heals: Vec::new(),
        action_heals: Vec::new(),
        quest_id,
        awaiting_wave_checkpoint: false,
        checkpoint_basis: snapshot.clone(),
        reserved_skills: Default::default(),
        active_skill: None,
        active_normal: None,
        pending_turn_reactions: Default::default(),
        combo: Default::default(),
        ending: Default::default(),
    })
}

pub(super) const SCHEMA_VERSION: u32 = 4;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_DROP_SLOTS: usize = 4;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Checkpoint<State, WavePlan> {
    pub schema_version: u32,
    pub quest_id: u32,
    pub quest_run_id: u64,
    pub resume_wave_index: u32,
    pub quest_initial_seed: U64Decimal,
    pub prng_state: U64Decimal,
    pub formation_fingerprint_sha256: String,
    pub wave_definition_fingerprint_sha256: String,
    pub quest_definition_fingerprint_sha256: String,
    pub calculation_master_fingerprints: CalculationFingerprints,
    pub display_metadata_fingerprints: DisplayFingerprints,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub last_ally_attacker_character_id: Option<u32>,
    pub current_turn: u64,
    pub party_snapshot: crate::quest::party::Snapshot,
    pub party_revision: u64,
    pub ally_states: Vec<Combatant<State>>,
    pub enemy_states: Vec<Combatant<State>>,
    pub wave_plans: Vec<WavePlan>,
    pub final_wave_guaranteed_drop_reserved: bool,
    pub final_wave_guaranteed_drop_claimed: bool,
    pub ally_hit_combo: u8,
    pub action_queue: Vec<serde_json::Value>,
    pub skill_queue: Vec<serde_json::Value>,
    pub reserved_actions: Vec<serde_json::Value>,
    pub quest_auto_mode: AutoMode,
    pub quest_speed_multiplier: u8,
    pub enemy_registration_remaining_seconds: F32Bits,
    pub play_time_enabled: bool,
    pub panel_slots: [PanelSlot; crate::quest::runtime::PANEL_COUNT],
    pub opening_abilities_applied: bool,
    pub drop_results: Vec<DropResult>,
    pub drop_slot_count: u8,
    pub drop_evaluated_enemies: Vec<EvaluatedEnemy>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct CalculationFingerprints {
    pub character: String,
    pub skill: String,
    pub ability: String,
    pub quest_rewards: String,
    pub offline_item: String,
    pub quest_metadata: String,
    pub skill_quest_logic: String,
}

impl CalculationFingerprints {
    fn valid(&self) -> bool {
        [
            &self.character,
            &self.skill,
            &self.ability,
            &self.quest_rewards,
            &self.offline_item,
            &self.quest_metadata,
            &self.skill_quest_logic,
        ]
        .into_iter()
        .all(|hash| valid_sha256(hash))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DisplayFingerprints {
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub character_quest_display: Option<String>,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub skill_quest_display: Option<String>,
}

impl DisplayFingerprints {
    fn valid(&self) -> bool {
        [
            self.character_quest_display.as_deref(),
            self.skill_quest_display.as_deref(),
        ]
        .into_iter()
        .flatten()
        .all(valid_sha256)
    }
}

fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

/// Extracts the exact UTF-8 object bytes, including internal JSON whitespace.
pub fn raw_wave_bytes(quest_json: &str, wave_index: u32) -> Result<&[u8], String> {
    use serde_json::value::RawValue;
    use std::collections::BTreeMap;

    if wave_index == 0 {
        return Err("wave numbers start at 1".into());
    }
    // Check duplicate keys before selecting a byte range from the original input.
    crate::serialization::json::parse::<serde_json::Value>(quest_json)?;
    let source: BTreeMap<String, &RawValue> =
        serde_json::from_str(quest_json).map_err(|error| error.to_string())?;
    let wave = source
        .get(&format!("wave{wave_index}"))
        .map(|value| value.get())
        .filter(|value| value.starts_with('{'))
        .ok_or("missing or invalid wave object")?;
    Ok(wave.as_bytes())
}

/// Resolves the files whose raw contents must match the saved checkpoint.
pub fn input_entries<'a>(
    snapshot: &serde_json::Value,
    manifest: &'a crate::assets::game_assets::Manifest,
    reward_sources: &std::collections::BTreeMap<
        String,
        crate::assets::game_assets::QuestRewardSource,
    >,
) -> Result<Vec<&'a crate::assets::game_assets::Entry>, String> {
    let id = snapshot["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("invalid checkpoint QuestID")?;
    let calculation = &snapshot["calculation_master_fingerprints"];
    let reward_source = reward_sources
        .get(&id.to_string())
        .ok_or("Quest reward source is unavailable")?;
    if calculation["quest_rewards"].as_str() != Some(reward_source.sha256.as_str()) {
        return Err("Quest checkpoint reward source fingerprint mismatch".into());
    }
    let display = &snapshot["display_metadata_fingerprints"];
    for key in ["character_quest_display", "skill_quest_display"] {
        if display.get(key).is_none() {
            return Err(format!(
                "Missing Quest checkpoint display fingerprint: {key}"
            ));
        }
    }
    let mut entries = Vec::new();
    for (kind, path, expected, optional) in [
        (
            "quest_json",
            Some(format!("./assets/quest/{id}.json")),
            &snapshot["quest_definition_fingerprint_sha256"],
            false,
        ),
        (
            "quest_metadata_json",
            Some(format!("./assets/data/quest_metadata/{id}.json")),
            &calculation["quest_metadata"],
            false,
        ),
        (
            "formation_csv",
            None,
            &snapshot["formation_fingerprint_sha256"],
            false,
        ),
        ("character_csv", None, &calculation["character"], false),
        ("skill_csv", None, &calculation["skill"], false),
        (
            crate::assets::skill_quest_logic::KIND,
            None,
            &calculation["skill_quest_logic"],
            false,
        ),
        ("ability_csv", None, &calculation["ability"], false),
        (
            "quest_rewards_json",
            Some(reward_source.path.clone()),
            &calculation["quest_rewards"],
            false,
        ),
        (
            "offline_item_csv",
            None,
            &calculation["offline_item"],
            false,
        ),
        (
            "character_quest_display_json",
            None,
            &display["character_quest_display"],
            true,
        ),
        (
            "skill_quest_display_json",
            None,
            &display["skill_quest_display"],
            true,
        ),
    ] {
        let entry = manifest.files.iter().find(|entry| {
            entry.kind == kind && path.as_ref().is_none_or(|path| entry.path == *path)
        });
        match (entry, expected.as_str()) {
            (Some(entry), Some(hash)) if entry.sha256 == hash => entries.push(entry),
            (None, None) if optional && expected.is_null() => {}
            _ => return Err(format!("Quest checkpoint input mismatch: {kind}")),
        }
    }
    Ok(entries)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Combatant<State> {
    pub character_instance_id: u32,
    pub character_id: u32,
    pub formation_slot_id: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occupied_slots: Option<Vec<u8>>,
    pub state: State,
}
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoMode {
    Manual,
    Auto,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PanelSlot {
    pub index: u8,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub effect: Option<PanelEffect>,
}

fn panels_in_order(panels: &[PanelSlot; crate::quest::runtime::PANEL_COUNT]) -> bool {
    panels
        .iter()
        .enumerate()
        .all(|(index, panel)| usize::from(panel.index) == index)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub enum PanelEffect {
    #[serde(rename = "skill_gauge_up")]
    SkillGaugeUp,
    #[serde(rename = "normal_attack_damage_1_5")]
    NormalAttackDamageOneAndHalf,
    #[serde(rename = "normal_attack_damage_2_0")]
    NormalAttackDamageDouble,
}

impl PanelSlot {
    fn runtime_panel(self) -> Panel {
        match self.effect {
            None => Panel::None,
            Some(PanelEffect::SkillGaugeUp) => Panel::SkillGaugeUp,
            Some(PanelEffect::NormalAttackDamageOneAndHalf) => Panel::DamageOneAndHalf,
            Some(PanelEffect::NormalAttackDamageDouble) => Panel::DamageDouble,
        }
    }
}

/// Wave controls are assigned directly from the checkpoint before battle input is enabled.
pub struct WaveControls {
    pub random: Random,
    pub panels: [Panel; PANEL_COUNT],
    pub auto_mode: AutoMode,
    pub speed_multiplier: u8,
    pub enemy_registration_remaining_seconds: F32Bits,
    pub play_time_enabled: bool,
}

#[derive(Deserialize)]
struct SavedWaveControls {
    prng_state: U64Decimal,
    panel_slots: [PanelSlot; PANEL_COUNT],
    quest_auto_mode: AutoMode,
    quest_speed_multiplier: u8,
    enemy_registration_remaining_seconds: F32Bits,
    play_time_enabled: bool,
}

pub fn restore_wave_controls(snapshot: &serde_json::Value) -> Result<WaveControls, &'static str> {
    let error = "Invalid saved Quest Wave controls";
    let saved = SavedWaveControls::deserialize(snapshot).map_err(|_| error)?;
    if !panels_in_order(&saved.panel_slots)
        || !matches!(saved.quest_speed_multiplier, 1 | 2 | 4)
        || saved.enemy_registration_remaining_seconds.value() < 0.0
    {
        return Err(error);
    }
    Ok(WaveControls {
        random: Random::from_state(saved.prng_state.0),
        panels: saved.panel_slots.map(PanelSlot::runtime_panel),
        auto_mode: saved.quest_auto_mode,
        speed_multiplier: saved.quest_speed_multiplier,
        enemy_registration_remaining_seconds: saved.enemy_registration_remaining_seconds,
        play_time_enabled: saved.play_time_enabled,
    })
}
#[derive(Clone, Deserialize, Serialize)]
pub struct DropHistory {
    pub drop_slot_count: usize,
    pub drop_results: Vec<DropResult>,
    pub drop_evaluated_enemies: Vec<EvaluatedEnemy>,
    pub final_wave_guaranteed_drop_reserved: bool,
    pub final_wave_guaranteed_drop_claimed: bool,
}

pub(super) fn validate_drop_carryover(
    previous: &serde_json::Value,
    next: &serde_json::Value,
) -> Result<(), &'static str> {
    let invalid = "Questの確定済みドロップ記録が以前の保存内容と一致しません";
    let previous = DropHistory::deserialize(previous).map_err(|_| invalid)?;
    let next = DropHistory::deserialize(next).map_err(|_| invalid)?;
    if !next.drop_results.starts_with(&previous.drop_results)
        || (previous.final_wave_guaranteed_drop_claimed && !next.final_wave_guaranteed_drop_claimed)
    {
        return Err(invalid);
    }
    let evaluated: std::collections::BTreeSet<_> = next.drop_evaluated_enemies.iter().collect();
    if !previous
        .drop_evaluated_enemies
        .iter()
        .all(|enemy| evaluated.contains(enemy))
    {
        return Err(invalid);
    }
    Ok(())
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DropResult {
    pub wave_index: u32,
    pub enemy_position: u8,
    pub item_id: u32,
    pub count: u64,
}
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct EvaluatedEnemy {
    pub wave_index: u32,
    pub enemy_position: u8,
}

impl<State, WavePlan> Checkpoint<State, WavePlan> {
    pub fn validate_envelope(&self) -> Result<(), String> {
        self.party_snapshot.validate_structure()?;
        if !(1..=crate::quest::party::MAX_REVISION).contains(&self.party_revision)
            || self.party_snapshot.members.len() != self.ally_states.len()
            || self.party_snapshot.members.iter().any(|member| {
                self.ally_states
                    .iter()
                    .filter(|actor| {
                        actor.character_id == member.character_id
                            && actor.formation_slot_id == member.position_no
                    })
                    .count()
                    != 1
            })
        {
            return Err("checkpoint party/state mismatch".into());
        }
        if self.schema_version != SCHEMA_VERSION
            || !(1..=MAX_SAFE_INTEGER).contains(&self.quest_run_id)
            || self.resume_wave_index == 0
            || self.resume_wave_index as usize > self.wave_plans.len()
            || self.ally_states.is_empty()
            || self.ally_states.len() > game_logic::formation::MAX_PARTY_SIZE
            || self.enemy_states.is_empty()
            || self.enemy_states.len() > usize::from(crate::quest::runtime::placement::BOARD_SIZE)
        {
            return Err("invalid checkpoint identity or combatant count".into());
        }
        if !self.action_queue.is_empty()
            || !self.skill_queue.is_empty()
            || !self.reserved_actions.is_empty()
            || self.ally_hit_combo != 0
            || self.current_turn != 0
            || !self.opening_abilities_applied
            || !matches!(self.quest_speed_multiplier, 1 | 2 | 4)
            || self.enemy_registration_remaining_seconds.value() < 0.0
        {
            return Err("checkpoint is not a saved wave-start boundary".into());
        }
        for hash in [
            &self.formation_fingerprint_sha256,
            &self.wave_definition_fingerprint_sha256,
            &self.quest_definition_fingerprint_sha256,
        ] {
            if !valid_sha256(hash) {
                return Err("invalid input fingerprint".into());
            }
        }
        if !self.calculation_master_fingerprints.valid()
            || !self.display_metadata_fingerprints.valid()
        {
            return Err("invalid input fingerprint".into());
        }
        if self.last_ally_attacker_character_id.is_some_and(|id| {
            self.party_snapshot
                .members
                .iter()
                .filter(|member| member.character_id == id)
                .count()
                != 1
        }) {
            return Err("invalid last ally attacker".into());
        }
        if !panels_in_order(&self.panel_slots) {
            return Err("invalid panel order".into());
        }
        self.validate_drops()?;
        let mut instances = std::collections::BTreeSet::new();
        for side in [&self.ally_states, &self.enemy_states] {
            let mut occupied = std::collections::BTreeSet::new();
            for actor in side {
                if actor.character_instance_id == 0
                    || !instances.insert(actor.character_instance_id)
                {
                    return Err("invalid or duplicate combatant instance".into());
                }
                let slots = actor
                    .occupied_slots
                    .clone()
                    .unwrap_or_else(|| vec![actor.formation_slot_id]);
                if !slots.contains(&actor.formation_slot_id)
                    || slots.iter().any(|slot| {
                        !(1..=crate::quest::runtime::placement::BOARD_SIZE).contains(slot)
                            || !occupied.insert(*slot)
                    })
                {
                    return Err("invalid checkpoint occupancy".into());
                }
            }
        }
        Ok(())
    }
    pub fn validate_party(
        &self,
        sources: &crate::assets::game_assets::Sources,
        ability_ids: impl Fn(&State) -> Vec<u32>,
    ) -> Result<(), String> {
        self.validate_envelope()?;
        self.party_snapshot.validate(sources)?;
        for member in &self.party_snapshot.members {
            let actor = self
                .ally_states
                .iter()
                .find(|actor| actor.character_id == member.character_id)
                .ok_or("missing party combatant")?;
            let expected: Vec<_> = member
                .ability_ids
                .iter()
                .copied()
                .filter(|id| *id != 0)
                .collect();
            if ability_ids(&actor.state) != expected {
                return Err("checkpoint Ability state/slot order mismatch".into());
            }
        }
        Ok(())
    }
    fn validate_drops(&self) -> Result<(), String> {
        if self.drop_results.len() > MAX_DROP_SLOTS
            || self.drop_results.len() != usize::from(self.drop_slot_count)
            || self.final_wave_guaranteed_drop_claimed && !self.final_wave_guaranteed_drop_reserved
        {
            return Err("invalid checkpoint drop state".into());
        }
        let mut evaluated = std::collections::BTreeSet::new();
        for enemy in &self.drop_evaluated_enemies {
            if enemy.wave_index == 0
                || enemy.wave_index > self.resume_wave_index
                || !(1..=crate::quest::runtime::placement::BOARD_SIZE)
                    .contains(&enemy.enemy_position)
                || !evaluated.insert(enemy)
            {
                return Err("invalid evaluated enemy".into());
            }
        }
        for drop in &self.drop_results {
            if drop.item_id == 0
                || !(1..=super::data::MAX_OFFLINE_AMOUNT).contains(&drop.count)
                || !evaluated.contains(&EvaluatedEnemy {
                    wave_index: drop.wave_index,
                    enemy_position: drop.enemy_position,
                })
            {
                return Err("drop has no evaluated enemy".into());
            }
        }
        Ok(())
    }
}

fn validate_wave_start(snapshot: &serde_json::Value) -> Result<(), &'static str> {
    let invalid = "Invalid Quest checkpoint Wave-start boundary; saved data was preserved";
    if snapshot["quest_id"]
        .as_u64()
        .is_none_or(|id| u32::try_from(id).is_err())
        || snapshot["resume_wave_index"]
            .as_u64()
            .is_none_or(|index| index == 0 || u32::try_from(index).is_err())
        || snapshot["opening_abilities_applied"].as_bool() != Some(true)
        || snapshot["ally_hit_combo"].as_u64() != Some(0)
        || ["action_queue", "skill_queue", "reserved_actions"]
            .iter()
            .any(|key| !snapshot[key].as_array().is_some_and(Vec::is_empty))
    {
        return Err(invalid);
    }
    U64Decimal::deserialize(&snapshot["quest_initial_seed"]).map_err(|_| invalid)?;
    for key in [
        "formation_fingerprint_sha256",
        "wave_definition_fingerprint_sha256",
        "quest_definition_fingerprint_sha256",
    ] {
        if !snapshot[key].as_str().is_some_and(valid_sha256) {
            return Err(invalid);
        }
    }
    restore_wave_controls(snapshot)?;
    Ok(())
}

#[derive(Deserialize)]
struct SavedTiming {
    speed_base: u8,
    speed_current: u8,
    order_score: F32Bits,
    remaining_wait_seconds: F32Bits,
    remaining_wait_max_seconds: F32Bits,
    act_time_enabled: bool,
}

pub fn restore_timing(
    state: &serde_json::Value,
) -> Result<crate::quest::runtime::order::Timing, &'static str> {
    let invalid = "Invalid saved Quest combatant timing";
    let saved = SavedTiming::deserialize(state).map_err(|_| invalid)?;
    let mut timing =
        crate::quest::runtime::order::Timing::new(saved.speed_base, saved.speed_current)
            .map_err(|_| invalid)?;
    let remaining = saved.remaining_wait_seconds.value();
    let maximum = saved.remaining_wait_max_seconds.value();
    if remaining < 0.0 || maximum < remaining {
        return Err(invalid);
    }
    timing.remaining = remaining;
    timing.maximum = maximum;
    timing.score = saved.order_score.value();
    timing.enabled = saved.act_time_enabled;
    Ok(timing)
}

/// Validate the scheduling wire contract without inventing defaults for older Schema 4 data.
/// Full state/master adapters must also check HP against resolved maximum HP and effect references.
pub fn validate_scheduling(snapshot: &serde_json::Value) -> Result<(), &'static str> {
    validate_wave_start(snapshot)?;
    let error = "Quest保存データの行動順・HP形式が不正です。保存データを保持しました。";
    let float = |value: &serde_json::Value| {
        serde_json::from_value::<F32Bits>(value.clone())
            .map(F32Bits::value)
            .map_err(|_| error)
    };
    if snapshot["current_turn"].as_u64() != Some(0) {
        return Err(error);
    }
    let calculation: CalculationFingerprints =
        serde_json::from_value(snapshot["calculation_master_fingerprints"].clone())
            .map_err(|_| error)?;
    let display: DisplayFingerprints =
        serde_json::from_value(snapshot["display_metadata_fingerprints"].clone())
            .map_err(|_| error)?;
    if !calculation.valid() || !display.valid() {
        return Err(error);
    }
    let attacker = snapshot
        .get("last_ally_attacker_character_id")
        .ok_or(error)?;
    if !attacker.is_null() {
        let id = attacker
            .as_u64()
            .filter(|id| u32::try_from(*id).is_ok())
            .ok_or(error)?;
        for roster in [
            &snapshot["party_snapshot"]["members"],
            &snapshot["ally_states"],
        ] {
            if roster
                .as_array()
                .ok_or(error)?
                .iter()
                .filter(|actor| actor["character_id"].as_u64() == Some(id))
                .count()
                != 1
            {
                return Err(error);
            }
        }
    }
    let wave = u32::deserialize(&snapshot["resume_wave_index"]).map_err(|_| error)?;
    for (side, ally) in [("ally_states", true), ("enemy_states", false)] {
        let actors = snapshot[side]
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or(error)?;
        for actor in actors {
            let state = &actor["state"];
            restore_timing(state)?;
            let turn_count =
                u32::deserialize(&state["individual_turn_count"]).map_err(|_| error)?;
            if float(&state["hp"])? < 0.0 || !valid_individual_turn_count(turn_count, ally, wave) {
                return Err(error);
            }
        }
    }
    Ok(())
}

fn valid_individual_turn_count(count: u32, ally: bool, wave: u32) -> bool {
    count == 0 || (ally && wave > 1)
}
