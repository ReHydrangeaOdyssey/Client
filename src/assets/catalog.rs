use super::game_assets::{self, Sources};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub struct Catalog {
    candidate: Option<Sources>,
    party_ready: bool,
    status: Value,
}
impl Default for Catalog {
    fn default() -> Self {
        Self {
            candidate: None,
            party_ready: false,
            status: json!({"ok":false,"error":"ゲームデータが未取得です。","kind":"missing"}),
        }
    }
}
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
                "skill_quest_logic":hash(super::skill_quest_logic::KIND, None)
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
    pub fn status(&self) -> Value {
        self.status.clone()
    }
    pub fn set_status(&mut self, value: Value) {
        self.status = value;
    }
    pub fn ids(&self, quest: bool) -> Value {
        let Some(candidate) = &self.candidate else {
            return json!([]);
        };
        if quest {
            json!(candidate.quest_paths.keys().collect::<Vec<_>>())
        } else {
            json!(candidate.characters.keys().collect::<Vec<_>>())
        }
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
        use super::skill_code::{AttackRange, MainEffect};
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

    pub fn gacha_ready(&self, kind: &str, id: u32) -> Value {
        if !["rare", "normal"].contains(&kind) || id != 0 {
            return json!({"ok":false,"kind":"not_in_scope"});
        }
        let path = format!("./assets/gacha/gacha_{kind}_0.json");
        let blockers = self
            .candidate
            .as_ref()
            .and_then(|candidate| candidate.gacha_blockers.get(&path));
        if let Some(blockers) = blockers
            && self.candidate.as_ref().is_some_and(|candidate| {
                candidate.blockers.iter().all(|reason| {
                    !matches!(
                        reason.as_str(),
                        "missing_character_csv" | "missing_offline_item_csv"
                    )
                })
            })
            && !blockers.iter().any(|reason| reason.starts_with("missing_"))
            && let Some(diagnostic) = blockers
                .iter()
                .find(|reason| reason.starts_with("invalid_gacha"))
        {
            return json!({"ok":false,"kind":"invalid_published_data","path":path,"diagnostic":diagnostic,"blockers":blockers,
                "error":"配布元のガチャデータに不正があります。配布元の修正が必要です。"});
        }
        match self.gacha_table(kind, id) {
            Ok(_) => json!({"ok":true,"path":path}),
            Err(error) => json!({"ok":false,"kind":"unavailable","path":path,"error":error,
                "blockers":blockers}),
        }
    }

    pub fn revision_feature_status(&self) -> Value {
        let quest = self.revision_quest_status();
        if quest["ok"] != true {
            return quest;
        }
        ["normal", "rare"]
            .into_iter()
            .map(|kind| self.gacha_ready(kind, 0))
            .find(|ready| ready["kind"] == "invalid_published_data")
            .unwrap_or_else(|| json!({"ok":true}))
    }
    pub fn gacha_draw_input(
        &self,
        kind: &str,
        id: u32,
        awards: Option<&[u32]>,
    ) -> Result<Value, String> {
        let (table, hash, currency) = self.gacha_table(kind, id)?;
        if awards.is_some_and(|ids| ids.iter().any(|id| !table.contains_character(*id))) {
            return Err("Offline draw includes a CharacterID outside the verified table".into());
        }
        Ok(json!({"table":table,"table_sha256":hash,"currency":currency}))
    }

    pub fn gacha_draw(&self, kind: &str, id: u32, count: u32, seed: u64) -> Result<Value, String> {
        let (table, hash, currency) = self.gacha_table(kind, id)?;
        let awards = table.draw(currency, count, seed)?;
        Ok(json!({"character_ids":awards,"table_sha256":hash,
            "table_path":format!("./assets/gacha/gacha_{kind}_{id}.json")}))
    }

    fn gacha_table(
        &self,
        kind: &str,
        id: u32,
    ) -> Result<
        (
            &super::gacha_source::Table,
            &str,
            super::gacha_source::Currency,
        ),
        String,
    > {
        if !matches!(kind, "rare" | "normal") || id != 0 {
            return Err("Offline draw table is outside the supported scope".into());
        }
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified offline draw data is unavailable")?;
        let path = format!("./assets/gacha/gacha_{kind}_{id}.json");
        let blockers = sources
            .gacha_blockers
            .get(&path)
            .ok_or("Offline draw table is unavailable")?;
        if let Some(reason) = blockers.first() {
            return Err(format!("Offline draw table is unavailable: {reason}"));
        }
        let table = sources
            .gacha_tables
            .get(&path)
            .ok_or("Offline draw table is unavailable")?;
        let hash = sources
            .gacha_table_fingerprints
            .get(&path)
            .ok_or("Offline draw table fingerprint is unavailable")?;
        let (currency, _) = super::gacha_source::identity(&path)?;
        Ok((table, hash, currency))
    }
    pub fn validate(&mut self, manifest: &str, files: &str) -> Result<Value, String> {
        let manifest = game_assets::manifest(manifest)?;
        let inputs: BTreeMap<String, Option<String>> =
            serde_json::from_str(files).map_err(|e| e.to_string())?;
        let mut invalid_text = std::collections::BTreeSet::new();
        let files = inputs
            .into_iter()
            .filter_map(|(path, text)| match text {
                Some(text) => Some((path, text)),
                None => {
                    invalid_text.insert(path);
                    None
                }
            })
            .collect();
        let sources = game_assets::sources_with_invalid_text(&manifest, &files, &invalid_text)?;
        self.party_ready = ["character_csv", "ability_csv", "formation_csv"]
            .iter()
            .all(|kind| manifest.files.iter().any(|e| e.kind == *kind));
        let usable = sources.blockers.is_empty();
        let mut result = json!({
            "ok": usable,
            "blockers": sources.blockers,
            "quest_blockers": sources.quest_blockers,
            "gacha_blockers": sources.gacha_blockers,
        });
        if !usable {
            result["kind"] = json!("missing");
            result["code"] = json!("GAME_DATA_MISSING");
            result["error"] = json!("必要なゲームデータがありません。");
        }
        self.candidate = Some(sources);
        self.status = result.clone();
        Ok(result)
    }
    pub(crate) const PARTY_MASTERS_UNAVAILABLE: &str = "編成を検証するMasterが未取得です。";

    pub fn party(&self, text: &str) -> Result<Value, String> {
        let party = crate::quest::party::QuestPartyData::parse_saved(text)?;
        let candidate = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        party.validate(candidate)?;
        serde_json::to_value(party).map_err(|e| e.to_string())
    }

    pub fn party_character_abilities(&self) -> Result<Value, String> {
        self.party_choices(&Value::Null)
    }

    pub fn party_choices(&self, collections: &Value) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        let characters = sources
            .characters
            .values()
            .map(|character| {
                let name = super::character_source::collection_name(character.id, collections);
                let label = name.map_or_else(
                    || format!("Character ID {}", character.id),
                    |name| format!("{name} (BP {}, ID {})", character.bp, character.id),
                );
                json!({"character_id":character.id,"attribute":character.attribute,"label":label})
            })
            .collect::<Vec<_>>();
        let abilities = sources.abilities.iter()
            .map(|(id, ability)| json!({
                "ability_id":id,"name":ability.name,"allowed_attributes":ability.allowed_attributes
            }))
            .collect::<Vec<_>>();
        let formations = sources
            .formations
            .iter()
            .map(|(id, formation)| {
                json!({"formation_id":id,"name":formation.name,
                    "positions":formation.positions.keys().copied().collect::<Vec<_>>()})
            })
            .collect::<Vec<_>>();
        Ok(json!({"characters":characters,"abilities":abilities,"formations":formations}))
    }
    pub fn initial_economy_state(&self) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        crate::quest::storage::initial_state(sources).map_err(str::to_owned)
    }
    pub fn item_balances(&self, state: &Value) -> Result<Value, String> {
        use crate::quest::data::MAX_OFFLINE_AMOUNT;
        use std::collections::BTreeSet;

        crate::quest::storage::economy_inventory(state)?;
        let master = self.candidate.as_ref().map(|sources| &sources.items);
        let balances = state["balances"]
            .as_object()
            .ok_or("不正なItem残高です。")?;
        let ids = balances
            .keys()
            .chain(master.into_iter().flat_map(|items| items.keys()))
            .map(|key| crate::serialization::json::canonical_u32(key))
            .chain((1..=4).map(Ok))
            .collect::<Result<BTreeSet<_>, _>>()?;
        let mut display = Vec::new();
        for id in ids {
            if id == 0 {
                return Err("不正なItem IDです。".into());
            }
            let key = id.to_string();
            let amount = balances
                .get(&key)
                .map_or(Some(0), |amount| amount.as_u64())
                .filter(|amount| *amount <= MAX_OFFLINE_AMOUNT)
                .ok_or("不正なItem残高です。")?;
            display.push(json!({"item_id":id,"name":self.offline_item_label(id),"amount":amount}));
        }
        Ok(json!(display))
    }
    pub fn offline_item_label(&self, id: u32) -> String {
        if let Some(item) = self
            .candidate
            .as_ref()
            .and_then(|sources| sources.items.get(&id.to_string()))
        {
            if item.name.trim().is_empty() {
                return format!("Item #{id}");
            }
            return item.name.clone();
        }
        super::offline_item_source::known_name(id)
            .map_or_else(|| format!("Item #{id}（Master未収録）"), str::to_owned)
    }
    pub fn quest_reward_capacity(&self, id: u32, party_text: &str) -> Result<Value, String> {
        use crate::quest::reward_capacity::{equipped_rewards, upper_bound_for};

        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or("編成を検証するMasterが未取得です。")?;
        let waves = sources
            .quest_waves
            .get(&id)
            .ok_or("検証済みのQuest配置がありません。")?;
        let enemies = sources
            .quest_enemies
            .get(&id)
            .ok_or("検証済みのQuest敵データがありません。")?;
        let fixed = sources
            .rewards
            .get(&id.to_string())
            .ok_or("検証済みの固定報酬がありません。")?;
        let party: crate::quest::party::QuestPartyData =
            crate::serialization::json::parse(party_text)?;
        party.validate(sources)?;
        let snapshot = party.snapshot();
        sources.validate_party_skill_logic(&snapshot)?;
        let (levels, members) = equipped_rewards(&snapshot, sources)?;
        let capacity = upper_bound_for(waves, enemies, fixed, &levels, &members)?;
        serde_json::to_value(capacity).map_err(|error| error.to_string())
    }
    pub fn update_enemy_display(
        &self,
        saved: &str,
        selection: &str,
        models: &str,
    ) -> Result<Value, String> {
        use crate::quest::enemy_display::Selections;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("検証済みのQuestデータがありません。")?;
        let mut saved = Selections::parse(saved)?;
        let selection = crate::serialization::json::parse(selection)?;
        saved.replace(selection, sources, &registered_models(models)?)?;
        serde_json::to_value(saved).map_err(|error| error.to_string())
    }

    pub fn resolve_enemy_display(
        &self,
        saved: &str,
        key: &str,
        models: &str,
    ) -> Result<Value, String> {
        let saved = crate::quest::enemy_display::Selections::parse(saved)?;
        let (quest_id, enemy_id, orientation) = crate::serialization::json::parse(key)?;
        let Some(sources) = &self.candidate else {
            return Ok(Value::Null);
        };
        serde_json::to_value(saved.resolve(
            sources,
            &registered_models(models)?,
            quest_id,
            enemy_id,
            orientation,
        ))
        .map_err(|error| error.to_string())
    }

    pub fn update_character_display(
        &self,
        saved: &str,
        selection: &str,
        models: &str,
        remove: bool,
    ) -> Result<Value, String> {
        use crate::quest::character_display::Selections;
        let mut saved = Selections::parse(saved)?;
        if remove {
            let (id, orientation) = crate::serialization::json::parse(selection)?;
            saved.remove(id, orientation);
        } else {
            let sources = self
                .candidate
                .as_ref()
                .ok_or("Verified Character data is unavailable")?;
            let selection = crate::serialization::json::parse(selection)?;
            saved.replace(selection, sources, &registered_models(models)?)?;
        }
        serde_json::to_value(saved).map_err(|error| error.to_string())
    }

    pub fn resolve_character_display(
        &self,
        saved: &str,
        key: &str,
        models: &str,
    ) -> Result<Value, String> {
        let saved = crate::quest::character_display::Selections::parse(saved)?;
        let (id, orientation) = crate::serialization::json::parse(key)?;
        if !self
            .candidate
            .as_ref()
            .is_some_and(|sources| sources.characters.contains_key(&id))
        {
            return Ok(Value::Null);
        }
        serde_json::to_value(saved.resolve(id, orientation, &registered_models(models)?))
            .map_err(|error| error.to_string())
    }
}

fn registered_models(
    text: &str,
) -> Result<BTreeMap<u32, crate::quest::character_display::RegisteredModel>, String> {
    let models: BTreeMap<String, crate::quest::character_display::RegisteredModel> =
        crate::serialization::json::parse(text)?;
    models
        .into_iter()
        .map(|(id, names)| crate::serialization::json::canonical_u32(&id).map(|id| (id, names)))
        .collect()
}
