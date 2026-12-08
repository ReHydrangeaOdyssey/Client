use super::Catalog;
use crate::assets::game_assets;
use serde::Deserialize;
use serde_json::{Value, json};

impl Catalog {
    pub fn initial_quest_inputs(&self, quest_id: u32, manifest: &str) -> Result<Value, String> {
        let candidate = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        if self.quest_ready(&json!(quest_id))["ok"] != true {
            return Err("Quest data has unresolved references".into());
        }
        let manifest = game_assets::manifest(manifest)?;
        let hash = |kind: &str, path: Option<&str>| {
            manifest
                .files
                .iter()
                .find(|entry| entry.kind == kind && path.is_none_or(|path| entry.path == path))
                .map(|entry| entry.sha256.as_str())
        };
        let quest_path = candidate
            .quest_paths
            .get(&quest_id)
            .ok_or("Unknown QuestID")?;
        let metadata_path = format!("./assets/data/quest_metadata/{quest_id}.json");
        let reward = candidate
            .quest_reward_sources
            .get(&quest_id.to_string())
            .ok_or("Quest reward source is unavailable")?;
        let fingerprints = json!({
            "quest_id":quest_id,
            "formation_fingerprint_sha256":hash("formation_csv", None),
            "quest_definition_fingerprint_sha256":hash("quest_json", Some(quest_path)),
            "calculation_master_fingerprints":{
                "character":hash("character_csv", None), "skill":hash("skill_csv", None),
                "ability":hash("ability_csv", None), "quest_rewards":reward.sha256,
                "offline_item":hash("offline_item_csv", None),
                "quest_metadata":hash("quest_metadata_json", Some(&metadata_path)),
                "skill_quest_logic":hash(crate::assets::skill_quest_logic::KIND, None)
            },
            "display_metadata_fingerprints":{
                "character_quest_display":hash("character_quest_display_json", None),
                "skill_quest_display":hash("skill_quest_display_json", None)
            }
        });
        let entries = crate::quest::checkpoint::input_entries(
            &fingerprints,
            &manifest,
            &candidate.quest_reward_sources,
        )?;
        Ok(json!({"entries":entries,"fingerprints":fingerprints}))
    }

    pub fn prepare_initial_quest_wave(
        &self,
        input: &str,
        quest: &str,
        metadata: &str,
    ) -> Result<crate::quest::checkpoint::RestoredWave, String> {
        use crate::quest::{
            checkpoint::{self, AutoMode, InitialWaveInput},
            data::U64Decimal,
            party::Snapshot,
        };
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Start {
            quest_id: u32,
            run_id: u64,
            epoch_microseconds: U64Decimal,
            auto_mode: AutoMode,
            speed: u8,
            party_snapshot: Snapshot,
            party_revision: u64,
            fingerprints: Value,
        }

        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let start: Start = crate::serialization::json::parse(input)?;
        if self.quest_ready(&json!(start.quest_id))["ok"] != true {
            return Err("Quest data has unresolved references".into());
        }
        sources.validate_party_skill_logic(&start.party_snapshot)?;
        checkpoint::prepare_initial_wave(
            InitialWaveInput {
                quest_id: start.quest_id,
                run_id: start.run_id,
                seed: crate::quest::runtime::initial_seed(start.epoch_microseconds.0),
                auto_mode: start.auto_mode,
                speed: start.speed,
                party: &start.party_snapshot,
                party_revision: start.party_revision,
                quest,
                metadata,
                fingerprints: start.fingerprints,
            },
            sources,
            |_, _| Ok(()),
        )
    }

    pub fn verify_quest_resume(
        &self,
        checkpoint: &str,
        quest: &str,
        metadata: &str,
    ) -> Result<Value, String> {
        let restored = self.restore_quest_wave(checkpoint, quest, metadata)?;
        Ok(json!({"ok": true, "value": {"wave_index": restored.wave_index}}))
    }

    pub fn restore_quest_wave(
        &self,
        checkpoint: &str,
        quest: &str,
        metadata: &str,
    ) -> Result<crate::quest::checkpoint::RestoredWave, String> {
        use crate::quest::{checkpoint, runtime};
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let snapshot = crate::serialization::json::parse(checkpoint)?;
        checkpoint::restore_wave(
            &snapshot,
            quest,
            metadata,
            sources,
            u64::from(runtime::ALLY_PLAYER_ID),
            u64::from(runtime::ENEMY_PLAYER_ID),
        )
    }

    pub fn prepare_next_quest_wave(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
    ) -> Result<(), String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        wave.prepare_next_wave(sources)
            .map_err(|error| error.to_string())
    }

    pub fn prepare_quest_normal_targets(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        action: &crate::quest::checkpoint::NormalAction,
        origin: Option<u8>,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let origin = origin
            .map(game_logic::formation::Position::new)
            .transpose()
            .map_err(|error| error.to_string())?;
        let targets = wave
            .prepare_normal_targets(action, origin, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(targets).map_err(|error| error.to_string())
    }

    pub fn final_quest_rewards(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        wave.final_rewards(sources)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn apply_quest_normal_hit(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        action: &crate::quest::checkpoint::NormalAction,
        index: usize,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let hit = wave
            .apply_prepared_normal_hit(action, index, Default::default(), sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(hit).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn begin_quest_step(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
    ) -> Result<Option<crate::quest::checkpoint::ActionStep>, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        wave.begin_action_step(sources)
            .map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn quest_battle_hud(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<String, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        Ok(wave.battle_hud(sources).to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn quest_battle_view(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        Ok(wave.battle_view_with_sources(Some(sources)))
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn select_quest_action(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        manual: Option<crate::quest::checkpoint::ManualAction>,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let selected = wave
            .select_action(manual, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(selected).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn reserve_quest_ally_skill(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        instance: u32,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let reservation = wave
            .reserve_castable_ally_skill(instance, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(reservation).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn execute_quest_ally_skill(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let cast = wave
            .execute_queued_ally_skill(sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(cast).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn execute_quest_enemy_skill(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        action: &crate::quest::checkpoint::NormalAction,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let cast = wave
            .execute_enemy_action_skill(action, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(cast).map_err(|error| error.to_string())
    }

    pub fn quest_checkpoint_inputs(
        &self,
        checkpoint: &str,
        manifest: &str,
    ) -> Result<Value, String> {
        let candidate = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let manifest = game_assets::manifest(manifest)?;
        let snapshot: Value = crate::serialization::json::parse(checkpoint)?;
        let quest_id =
            u32::deserialize(&snapshot["quest_id"]).map_err(|_| "Invalid saved QuestID")?;
        let readiness = self.quest_ready(&json!(quest_id));
        if readiness["ok"] != true {
            return Ok(json!({"blocked":readiness}));
        }
        if !candidate.quest_metadata.contains_key(&quest_id) {
            return Err("Verified Quest metadata is unavailable".into());
        }
        let entries = crate::quest::checkpoint::input_entries(
            &snapshot,
            &manifest,
            &candidate.quest_reward_sources,
        )?;
        crate::quest::checkpoint::validate_saved_party(&snapshot, candidate)?;
        let party = crate::quest::party::Snapshot::deserialize(&snapshot["party_snapshot"])
            .map_err(|error| error.to_string())?;
        if let Err(diagnostic) = candidate.validate_party_skill_logic(&party) {
            return Ok(
                json!({"blocked":{"ok":false,"kind":"invalid_published_data",
                "code":"QUEST_PUBLISHED_DATA_INVALID","diagnostic":diagnostic,
                "error":"編成で使用するSkillの計算用データが不足しています。"}}),
            );
        }
        crate::quest::checkpoint::validate_saved_stats(&snapshot, candidate)?;
        let wave_index = snapshot["resume_wave_index"]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .filter(|&value| value > 0)
            .ok_or("invalid checkpoint Wave index")?;
        let wave_digest = snapshot["wave_definition_fingerprint_sha256"]
            .as_str()
            .ok_or("missing checkpoint Wave fingerprint")?;
        Ok(json!({"entries":entries,"wave_index":wave_index,"wave_digest":wave_digest}))
    }

    pub fn quest_ready(&self, id: &Value) -> Value {
        let Some(candidate) = &self.candidate else {
            return self.status();
        };
        let Some(id) = id
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| candidate.quest_paths.contains_key(id))
        else {
            return json!({"ok":false,"kind":"missing","error":"指定されたQuestデータがありません。"});
        };
        let blockers: std::collections::BTreeSet<_> = candidate
            .blockers
            .iter()
            .chain(candidate.quest_blockers.get(&id).into_iter().flatten())
            .collect();
        if blockers.is_empty() {
            return json!({"ok":true});
        }
        if blockers.iter().any(|reason| reason.starts_with("missing_")) {
            return json!({"ok":false,"kind":"missing","code":"QUEST_DATA_MISSING","blockers":blockers,
                "error":"クエストの開始に必要な配布データがそろっていません。"});
        }
        if blockers
            .iter()
            .any(|reason| reason.starts_with("unavailable_"))
        {
            return json!({"ok":false,"kind":"unavailable","code":"QUEST_DATA_UNAVAILABLE","blockers":blockers,
                "error":"クエストの配布データを確認できませんでした。"});
        }
        if let Some(diagnostic) = blockers
            .iter()
            .filter(|reason| {
                reason.starts_with("invalid_quest_definition:")
                    || reason.starts_with("invalid_quest_metadata:")
                    || reason.starts_with("unresolved_enemy_skill:")
                    || reason.starts_with("invalid_skill_quest_logic:")
                    || matches!(
                        reason.as_str(),
                        "invalid_offline_reward"
                            | "quest_metadata_definition_mismatch"
                            | "quest_rewards_entry_missing"
                    )
            })
            .min_by_key(|reason| !reason.starts_with("invalid_quest_definition:"))
        {
            return json!({"ok":false,"kind":"invalid_published_data","code":"QUEST_PUBLISHED_DATA_INVALID",
                "diagnostic":diagnostic,"blockers":blockers,
                "error":"配布元のクエストデータに不正があります。配布元の修正が必要です。"});
        }
        json!({"ok":false,"kind":"unsupported","blockers":blockers,
            "error":"このQuestの開始に必要なデータが不足しているか、参照が一致していません。"})
    }
    pub fn quest_entries(&self) -> Value {
        let Some(candidate) = &self.candidate else {
            return json!([]);
        };
        Value::Array(
            candidate
                .quest_paths
                .keys()
                .map(|id| {
                    let readiness = self.quest_ready(&json!(id));
                    json!({"quest_id":id,"readiness":readiness})
                })
                .collect(),
        )
    }

    pub fn revision_quest_status(&self) -> Value {
        let Some(candidate) = &self.candidate else {
            return self.status();
        };
        for (&id, path) in &candidate.quest_paths {
            let mut readiness = self.quest_ready(&json!(id));
            if readiness["ok"] != true {
                readiness["quest_id"] = json!(id);
                readiness["path"] = json!(path);
                return readiness;
            }
        }
        json!({"ok":true})
    }

    pub fn quest_attack_effect(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
        mut display: Value,
        available: Option<&Value>,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let animationeffect = if ally {
            if !sources.characters.contains_key(&actor_id) {
                return Err("Unknown Quest CharacterID".into());
            }
            sources
                .character_attack_effects
                .get(&actor_id)
                .copied()
                .flatten()
        } else {
            sources
                .quest_metadata
                .get(&quest_id)
                .and_then(|metadata| metadata.enemy(actor_id))
                .ok_or("Verified Quest enemy metadata is unavailable")?
                .animationeffect
        };
        let input = display
            .as_object_mut()
            .ok_or("Invalid attack display input")?;
        input.insert("animationEffect".into(), json!(animationeffect));
        crate::presentation::attack_effect::select(&display, available).map_err(str::to_owned)
    }
    pub fn quest_skill_voice(&self, skill_id: u32) -> Result<Option<i32>, String> {
        let candidate = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        if !candidate.skill_battle_values.contains_key(&skill_id) {
            return Err("Unknown Quest SkillID".into());
        }
        Ok(candidate
            .skill_voices
            .get(&skill_id)
            .copied()
            .flatten()
            .filter(|voice| *voice > 0))
    }

    pub fn quest_skill_timing(&self, skill_id: u32) -> Result<Value, String> {
        use crate::assets::skill_code::{AttackRange, MainEffect};
        let candidate = self
            .candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")?;
        let source = candidate
            .skill_battle_values
            .get(&skill_id)
            .ok_or("Unknown Quest SkillID")?;
        let MainEffect::Attack(attack) = source.main else {
            return Err("Quest Skill has no attack timing".into());
        };
        let (gate, range) = match attack.range {
            AttackRange::Random { .. } => (1, "other"),
            AttackRange::Horizontal => (0, "horizontal_row"),
            AttackRange::Vertical => (0, "vertical_column"),
            AttackRange::Cross => (0, "cross_shape"),
            AttackRange::DiagonalCross => (0, "x_shape"),
            AttackRange::AllEnemies | AttackRange::OneEnemy => (0, "other"),
        };
        Ok(json!({"timingGate":gate,"range":range}))
    }
}
