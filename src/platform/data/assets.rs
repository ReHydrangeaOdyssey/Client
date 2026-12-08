use crate::quest::checkpoint::{ActionStep, NormalAction, PendingTurnReaction, RestoredWave};
use crate::quest::runtime::queue::Side;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn validate_character_name_collection(name: &str, text: &str) -> String {
    crate::platform::response(
        crate::assets::character_source::parse_name_collection(name, text)
            .map(|_| serde_json::Value::Null),
    )
}

#[wasm_bindgen]
pub struct AssetImportIndex(crate::assets::browser_policy::DictionaryImportIndex);

#[wasm_bindgen]
impl AssetImportIndex {
    #[wasm_bindgen(constructor)]
    pub fn new(text: &str, extension: &str) -> Result<AssetImportIndex, JsValue> {
        crate::assets::browser_policy::DictionaryImportIndex::new(text, extension)
            .map(Self)
            .map_err(JsValue::from_str)
    }

    pub fn plan(&self, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str::<[serde_json::Value; 4]>(input)
                .map_err(|_| "Invalid asset import arguments")
                .and_then(|[name, size, digest, group]| self.0.plan(&name, &size, &digest, &group)),
        )
    }
    pub fn preflight(&self, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str::<[serde_json::Value; 2]>(input)
                .map_err(|_| "Invalid asset import arguments")
                .and_then(|[name, size]| self.0.preflight(&name, &size)),
        )
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct StaticSourcesCore(crate::assets::static_sources::StaticSources);
#[wasm_bindgen]
impl StaticSourcesCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn insert(&mut self, path: &str, bytes: &[u8]) -> String {
        self.0.insert(path, bytes).to_string()
    }
    pub fn finish(&self) -> String {
        self.0.finish().to_string()
    }
    pub fn declare_missing_scene(&mut self, path: &str) {
        self.0.declare_missing_scene(path);
    }
}

#[wasm_bindgen]
pub fn image_source(method: &str, input: &str) -> String {
    crate::serialization::value::response(
        serde_json::from_str(input)
            .map_err(|_| "Invalid image source arguments")
            .and_then(|a| crate::assets::image_source::dispatch(method, &a)),
    )
}

#[wasm_bindgen]
pub fn image_mime(extension: &str, bytes: &[u8]) -> Result<String, JsValue> {
    crate::assets::image_source::mime(extension, bytes)
        .map(str::to_owned)
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn local_asset_path(path: &str) -> bool {
    crate::assets::browser_policy::local_path(path)
}
#[wasm_bindgen]
pub fn safe_scene_asset(path: &str) -> bool {
    crate::assets::browser_policy::safe_asset(path)
}
#[wasm_bindgen]
pub fn asset_policy(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "Invalid asset policy input")
        .and_then(|a| crate::assets::browser_policy::dispatch(method, &a));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
#[derive(Default)]
pub struct GameAssetsCore(crate::assets::catalog::Catalog);

#[wasm_bindgen]
pub struct QuestWaveCore {
    wave: RestoredWave,
    normal_action: Option<NormalAction>,
    reactions: Vec<PendingTurnReaction>,
    clock: crate::presentation::clock::ForegroundClock,
}

impl QuestWaveCore {
    fn turn_reaction_view(&self) -> serde_json::Value {
        serde_json::Value::Array(
            self.reactions
                .iter()
                .map(|reaction| {
                    serde_json::json!({
                        "instance_id": reaction.instance_id,
                        "wake": reaction.woke,
                        "poison": reaction.poison_damage > 0.0,
                        "released_statuses": reaction.released_statuses
                    })
                })
                .collect(),
        )
    }

    fn new(wave: RestoredWave) -> Self {
        Self {
            wave,
            normal_action: None,
            reactions: Vec::new(),
            clock: Default::default(),
        }
    }
}

#[wasm_bindgen]
impl QuestWaveCore {
    pub fn set_clock_foreground(&mut self, foreground: bool) {
        self.clock.set_foreground(foreground);
    }

    pub fn tick_clock(&mut self, now: f64) -> Result<(), JsValue> {
        let elapsed = self.clock.sample(now).map_err(JsValue::from_str)?;
        if elapsed > 0.0 {
            self.advance_wait(elapsed as f32)?;
        }
        Ok(())
    }

    pub fn change_battle_speed_at(&mut self, now: f64, speed: u8) -> Result<(), JsValue> {
        if !matches!(speed, 1 | 2 | 4) {
            return Err(JsValue::from_str("Quest battle speed is invalid"));
        }
        self.tick_clock(now)?;
        self.set_battle_speed(speed)
    }

    pub fn cycle_battle_speed_at(&mut self, now: f64) -> Result<(), JsValue> {
        let speed = match self.wave.controls.speed_multiplier {
            1 => 2,
            2 => 4,
            _ => 1,
        };
        self.change_battle_speed_at(now, speed)
    }

    pub fn battle_view(&self) -> String {
        self.wave.battle_view().to_string()
    }
    pub fn presentation_roster(&self) -> String {
        self.wave.presentation_roster().to_string()
    }

    pub fn take_turn_heals(&mut self) -> String {
        self.wave.take_turn_heals().to_string()
    }

    pub fn take_action_heal_display(&mut self) -> String {
        self.wave.take_action_heal_display().to_string()
    }

    pub fn advance_wait(&mut self, foreground_seconds: f32) -> Result<(), JsValue> {
        self.wave
            .advance_wait(foreground_seconds)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn set_battle_speed(&mut self, speed: u8) -> Result<(), JsValue> {
        self.wave
            .set_battle_speed(speed)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn set_battle_auto(&mut self, enabled: bool) -> Result<(), JsValue> {
        self.wave
            .set_battle_auto(enabled)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn toggle_battle_auto(&mut self) -> Result<(), JsValue> {
        self.set_battle_auto(matches!(
            self.wave.controls.auto_mode,
            crate::quest::checkpoint::AutoMode::Manual
        ))
    }

    pub fn register_normal_action(&mut self, manual: Option<u32>) -> Result<Option<u32>, JsValue> {
        self.wave
            .register_normal_action(manual)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn take_normal_action(&mut self) -> String {
        crate::platform::response(
            self.wave
                .take_normal_action()
                .map(|action| {
                    let Some(action) = action else {
                        return serde_json::Value::Null;
                    };
                    let summary = serde_json::json!({
                        "instance_id": action.instance_id,
                        "ally": action.side == Side::Ally,
                        "panel": action.panel.tray_type()
                    });
                    self.normal_action = Some(action);
                    summary
                })
                .map_err(|error| error.to_string()),
        )
    }

    pub fn complete_normal_action(&mut self) -> String {
        crate::platform::response((|| {
            let action = self
                .normal_action
                .as_ref()
                .ok_or("No active Quest normal action")?;
            let (reactions, cover_knockout) = self
                .wave
                .complete_normal_action_with_cover(action.clone())
                .map_err(|error| error.to_string())?;
            self.reactions = reactions;
            self.normal_action = None;
            Ok(serde_json::json!({
                "reactions": self.turn_reaction_view(),
                "cover_knockout": cover_knockout
            }))
        })())
    }

    pub fn begin_forced_turn(&mut self) -> String {
        crate::platform::response((|| {
            let Some(reactions) = self
                .wave
                .begin_forced_turn()
                .map_err(|error| error.to_string())?
            else {
                return Ok(serde_json::Value::Null);
            };
            self.reactions = reactions;
            Ok(self.turn_reaction_view())
        })())
    }

    pub fn resolve_turn_wake(&mut self, instance_id: u32) -> Result<bool, JsValue> {
        let Some(reaction) = self.reactions.iter_mut().find(|reaction| reaction.woke) else {
            return Ok(false);
        };
        if reaction.instance_id != instance_id {
            return Err(JsValue::from_str("Quest wake reaction is out of order"));
        }
        self.wave
            .resolve_turn_wake(reaction)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn resolve_turn_poison(&mut self, instance_id: u32) -> String {
        crate::platform::response((|| {
            let Some(reaction) = self
                .reactions
                .iter_mut()
                .find(|reaction| reaction.poison_damage > 0.0)
            else {
                return Ok(serde_json::Value::Null);
            };
            if reaction.instance_id != instance_id {
                return Err("Quest poison reaction is out of order".into());
            }
            let outcome = self
                .wave
                .resolve_turn_poison(reaction, false)
                .map_err(|error| error.to_string())?;
            Ok(outcome.map_or(serde_json::Value::Null, |outcome| outcome.battle_record()))
        })())
    }

    pub fn wave_index(&self) -> u32 {
        self.wave.wave_index
    }
    pub fn quest_id(&self) -> u32 {
        self.wave.quest_id()
    }
    pub fn awaiting_checkpoint(&self) -> bool {
        self.wave.awaiting_checkpoint()
    }
    pub fn matches_committed_checkpoint(&self, checkpoint: &str) -> String {
        crate::platform::response(
            self.wave
                .matches_committed_checkpoint(checkpoint)
                .map(|()| serde_json::Value::Null),
        )
    }
    pub fn retry_identity(&self) -> String {
        crate::serialization::value::response(self.wave.retry_identity())
    }
    pub fn evaluate_wave_end(&mut self, readiness: &str, now: Option<f64>) -> String {
        crate::platform::response((|| {
            let readiness = crate::serialization::json::parse(readiness)?;
            if let Some(now) = now {
                // Sample before the state change, so stopped time is excluded on same-Wave return.
                let elapsed = self.clock.sample(now)?;
                if elapsed > 0.0 {
                    self.wave
                        .advance_wait(elapsed as f32)
                        .map_err(|error| error.to_string())?;
                }
            }
            let decision = self
                .wave
                .evaluate_wave_end(readiness)
                .map_err(|error| error.to_string())?;
            serde_json::to_value(decision).map_err(|error| error.to_string())
        })())
    }

    pub fn retire_remaining_objects(&mut self, final_wave: bool) -> String {
        crate::platform::response(
            self.wave
                .retire_for_clear(final_wave)
                .map(|objects| serde_json::json!(objects))
                .map_err(|error| error.to_string()),
        )
    }

    pub fn encode_checkpoint(&self, wave_digest: &str) -> Result<String, JsValue> {
        self.wave
            .encode_next_checkpoint(wave_digest)
            .map_err(|error| JsValue::from_str(&error))
    }

    pub fn confirm_checkpoint(
        &mut self,
        wave_digest: &str,
        committed: &str,
    ) -> Result<(), JsValue> {
        self.wave
            .confirm_next_checkpoint(wave_digest, committed)
            .map_err(|error| JsValue::from_str(&error))
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct DisplayModelRegistry(crate::quest::character_display::ModelRegistry);

#[wasm_bindgen]
impl DisplayModelRegistry {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_session(
        &mut self,
        id: u32,
        model: &str,
        characters: &str,
        enemies: &str,
        restore: bool,
    ) -> String {
        use crate::quest::{character_display, enemy_display};
        crate::platform::response((|| {
            let model = crate::serialization::json::parse(model)?;
            let characters = character_display::Selections::parse(characters)?;
            let enemies = enemy_display::Selections::parse(enemies)?;
            self.0
                .register_session(id, model, &characters, &enemies, restore)?;
            Ok(serde_json::Value::Null)
        })())
    }

    pub fn invalidate(&mut self, id: u32) {
        self.0.invalidate(id);
    }

    pub fn active(&self) -> String {
        serde_json::json!(self.0.active()).to_string()
    }
}

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn initial_quest_inputs(&self, quest_id: u32, manifest: &str) -> String {
        crate::platform::response(self.0.initial_quest_inputs(quest_id, manifest))
    }

    pub fn prepare_initial_quest_wave(
        &self,
        input: &str,
        quest: &str,
        metadata: &str,
    ) -> Result<QuestWaveCore, JsValue> {
        self.0
            .prepare_initial_quest_wave(input, quest, metadata)
            .map(QuestWaveCore::new)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn prepare_next_quest_wave(&self, wave: &mut QuestWaveCore) -> Result<(), JsValue> {
        self.0
            .prepare_next_quest_wave(&mut wave.wave)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn prepare_quest_normal_targets(
        &self,
        wave: &mut QuestWaveCore,
        origin: Option<u8>,
    ) -> String {
        crate::platform::response((|| {
            let action = wave
                .normal_action
                .as_ref()
                .ok_or("No active Quest normal action")?;
            self.0
                .prepare_quest_normal_targets(&mut wave.wave, action, origin)
        })())
    }

    pub fn apply_quest_normal_hit(&self, wave: &mut QuestWaveCore, index: u32) -> String {
        crate::platform::response((|| {
            let action = wave
                .normal_action
                .as_ref()
                .ok_or("No active Quest normal action")?;
            self.0
                .apply_quest_normal_hit(&mut wave.wave, action, index as usize)
        })())
    }
    pub fn reserve_quest_ally_skill(&self, wave: &mut QuestWaveCore, instance: u32) -> String {
        crate::platform::response(self.0.reserve_quest_ally_skill(&mut wave.wave, instance))
    }
    pub fn select_quest_action(&self, wave: &mut QuestWaveCore, manual: &str) -> String {
        crate::platform::response(
            crate::serialization::json::parse(manual)
                .and_then(|manual| self.0.select_quest_action(&mut wave.wave, manual)),
        )
    }
    pub fn quest_battle_view(&self, wave: &QuestWaveCore) -> String {
        crate::platform::response(self.0.quest_battle_view(&wave.wave))
    }
    pub fn quest_battle_hud(&self, wave: &QuestWaveCore) -> Result<String, JsValue> {
        self.0
            .quest_battle_hud(&wave.wave)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn execute_quest_ally_skill(&self, wave: &mut QuestWaveCore) -> String {
        crate::platform::response(self.0.execute_quest_ally_skill(&mut wave.wave))
    }
    pub fn take_quest_action(&self, wave: &mut QuestWaveCore) -> String {
        crate::platform::response((|| {
            let Some(action) = wave
                .wave
                .take_normal_action()
                .map_err(|error| error.to_string())?
            else {
                return Ok(serde_json::Value::Null);
            };
            let skill = self.0.execute_quest_enemy_skill(&mut wave.wave, &action)?;
            let summary = serde_json::json!({
                "instance_id": action.instance_id,
                "ally": action.side == Side::Ally,
                "panel": action.panel.tray_type(),
                "skill": skill
            });
            wave.normal_action = Some(action);
            Ok(summary)
        })())
    }
    pub fn begin_quest_step(&self, wave: &mut QuestWaveCore) -> String {
        crate::platform::response(self.0.begin_quest_step(&mut wave.wave).map(|step| match step {
            Some(ActionStep::AllySkill(skill)) => serde_json::json!({"kind":"ally_skill","skill":skill}),
            Some(ActionStep::Normal { action, enemy_skill }) => {
                let result = serde_json::json!({
                    "kind":"normal",
                    "instance_id": action.instance_id,
                    "ally": action.side == Side::Ally,
                    "panel": action.panel.tray_type(),
                    "enemy_skill": enemy_skill,
                });
                wave.normal_action = Some(action);
                result
            }
            Some(ActionStep::ForcedTurn(reactions)) => {
                wave.reactions = reactions;
                serde_json::json!({"kind":"forced_turn","reactions":wave.turn_reaction_view()})
            }
            None => serde_json::Value::Null,
        }))
    }
    pub fn final_quest_rewards(&self, wave: &QuestWaveCore) -> String {
        crate::platform::response(self.0.final_quest_rewards(&wave.wave))
    }
    pub fn quest_checkpoint_inputs(&self, checkpoint: &str, manifest: &str) -> String {
        crate::platform::response(self.0.quest_checkpoint_inputs(checkpoint, manifest))
    }
    pub fn revision_feature_status(&self) -> String {
        self.0.revision_feature_status().to_string()
    }
    pub fn verify_quest_resume(&self, checkpoint: &str, quest: &str, metadata: &str) -> String {
        match self.0.verify_quest_resume(checkpoint, quest, metadata) {
            Ok(status) => status.to_string(),
            Err(error) => crate::platform::response(Err(error)),
        }
    }
    pub fn restore_quest_wave(
        &self,
        checkpoint: &str,
        quest: &str,
        metadata: &str,
    ) -> Result<QuestWaveCore, JsValue> {
        self.0
            .restore_quest_wave(checkpoint, quest, metadata)
            .map(QuestWaveCore::new)
            .map_err(|error| JsValue::from_str(&error))
    }
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn status(&self) -> String {
        self.0.status().to_string()
    }
    pub fn set_status(&mut self, value: &str) -> Result<(), JsValue> {
        self.0.set_status(
            serde_json::from_str(value)
                .map_err(|_| JsValue::from_str("Invalid GameAssets status"))?,
        );
        Ok(())
    }
    pub fn ids(&self, quest: bool) -> String {
        self.0.ids(quest).to_string()
    }
    pub fn quest_ready(&self, id: &str) -> String {
        self.0
            .quest_ready(&serde_json::from_str(id).unwrap_or(serde_json::Value::Null))
            .to_string()
    }
    pub fn quest_entries(&self) -> String {
        self.0.quest_entries().to_string()
    }
    pub fn quest_attack_effect(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
        display: &str,
        available: &str,
    ) -> String {
        let result = (|| {
            let display = crate::serialization::json::parse(display)?;
            let available: Option<serde_json::Value> =
                crate::serialization::json::parse(available)?;
            self.0
                .quest_attack_effect(quest_id, actor_id, ally, display, available.as_ref())
        })();
        crate::platform::response(result)
    }
    pub fn quest_skill_timing(&self, skill_id: u32) -> String {
        crate::platform::response(self.0.quest_skill_timing(skill_id))
    }
    pub fn quest_skill_voice(&self, skill_id: u32) -> String {
        crate::platform::response(
            self.0
                .quest_skill_voice(skill_id)
                .map(|voice| serde_json::json!(voice)),
        )
    }
    pub fn gacha_ready(&self, kind: &str, id: u32) -> String {
        self.0.gacha_ready(kind, id).to_string()
    }
    pub fn gacha_draw_input(&self, kind: &str, id: u32, awards: &str) -> String {
        let result = crate::serialization::json::parse::<Option<Vec<u32>>>(awards)
            .and_then(|awards| self.0.gacha_draw_input(kind, id, awards.as_deref()));
        crate::platform::response(result)
    }
    pub fn gacha_draw(&self, kind: &str, id: u32, count: u32, seed: &str) -> String {
        let result = serde_json::from_value::<crate::quest::data::U64Decimal>(
            serde_json::Value::String(seed.into()),
        )
        .map_err(|error| error.to_string())
        .and_then(|seed| self.0.gacha_draw(kind, id, count, seed.0));
        crate::platform::response(result)
    }
    pub fn initial_economy_state(&self) -> String {
        crate::platform::response(self.0.initial_economy_state())
    }
    pub fn item_balances(&self, state: &str) -> String {
        let result =
            crate::serialization::json::parse(state).and_then(|state| self.0.item_balances(&state));
        crate::platform::response(result)
    }
    pub fn offline_item_label(&self, id: u32) -> String {
        self.0.offline_item_label(id)
    }
    pub fn quest_reward_capacity(&self, id: &str, party_text: &str) -> String {
        let result = serde_json::from_str::<u32>(id)
            .map_err(|_| "不正なQuestIDです。".to_owned())
            .and_then(|id| self.0.quest_reward_capacity(id, party_text));
        crate::platform::response(result)
    }
    pub fn update_enemy_display(&self, saved: &str, selection: &str, models: &str) -> String {
        crate::platform::response(self.0.update_enemy_display(saved, selection, models))
    }
    pub fn resolve_enemy_display(&self, saved: &str, key: &str, models: &str) -> String {
        crate::platform::response(self.0.resolve_enemy_display(saved, key, models))
    }
    pub fn update_character_display(
        &self,
        saved: &str,
        selection: &str,
        models: &str,
        remove: bool,
    ) -> String {
        crate::platform::response(
            self.0
                .update_character_display(saved, selection, models, remove),
        )
    }
    pub fn resolve_character_display(&self, saved: &str, key: &str, models: &str) -> String {
        crate::platform::response(self.0.resolve_character_display(saved, key, models))
    }
    pub fn validate(&mut self, manifest: &str, files: &str) -> String {
        if let Ok(manifest) = crate::assets::game_assets::manifest(manifest)
            && let Ok(files) =
                serde_json::from_str::<std::collections::BTreeMap<String, Option<String>>>(files)
        {
            let files = files
                .into_iter()
                .filter_map(|(path, text)| text.map(|text| (path, text)))
                .collect();
            let (diagnostics, invalid_csv) =
                crate::assets::master_diagnostics::inspect(&manifest, &files);
            if let Some(first) = diagnostics.first() {
                return serde_json::json!({
                    "ok": false, "error": "マスターデータに重複IDがあります。",
                    "kind": "corrupt", "dataType": "game_assets", "diagnostic": "duplicate_id",
                    "path": first.path, "masterDiagnostics": diagnostics, "invalidCsv": invalid_csv
                })
                .to_string();
            }
            if let Some(first) = invalid_csv.first() {
                return serde_json::json!({
                    "ok": false, "kind": "corrupt", "dataType": "game_assets",
                    "diagnostic": "invalid_csv", "path": first.path, "invalidCsv": invalid_csv
                })
                .to_string();
            }
        }
        match self.0.validate(manifest,files) {
            Ok(value)=>value,
            Err(error)=>serde_json::json!({"ok":false,"error":"ゲームデータが破損しています。データを再ダウンロードしてください。","kind":"corrupt","dataType":"game_assets","path":"game_assets_manifest.json","diagnostic":error}),
        }.to_string()
    }
    pub fn party_character_abilities(&self, collections: Vec<String>) -> String {
        use crate::assets::character_source::{COLLECTION_FILES, parse_name_collection};
        let collections = COLLECTION_FILES
            .into_iter()
            .zip(collections)
            .filter_map(|(name, text)| {
                parse_name_collection(name, &text)
                    .ok()
                    .map(|value| (name.trim_end_matches(".json").into(), value))
            })
            .collect::<serde_json::Map<String, serde_json::Value>>();
        crate::platform::response(self.0.party_choices(&collections.into()))
    }
    pub fn party(&self, text: &str) -> String {
        match self.0.party(text) {
            Ok(value) => serde_json::json!({"ok":true,"value":value}),
            Err(error) => {
                let code = match error.as_str() {
                    crate::quest::party::UNSUPPORTED_SCHEMA => "QUEST_PARTY_SCHEMA_UNSUPPORTED",
                    crate::assets::catalog::Catalog::PARTY_MASTERS_UNAVAILABLE => {
                        "QUEST_PARTY_MASTER_UNAVAILABLE"
                    }
                    _ => "QUEST_PARTY_INVALID",
                };
                serde_json::json!({"ok":false,"error":error,"code":code})
            }
        }
        .to_string()
    }
}
