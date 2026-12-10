use wasm_bindgen::prelude::*;

mod audio_dictionary;
mod quest_wave;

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
    pub fn candidate_paths(&self, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str::<[serde_json::Value; 2]>(input)
                .map_err(|_| "Invalid asset import arguments")
                .and_then(|[name, size]| self.0.candidate_paths(&name, &size)),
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
        let result = self.0.finish();
        if result["ok"] != true {
            return result.to_string();
        }
        // Browser-side validation previously normalized JSON numbers through Number.
        // Every 48-bit SceneID is exactly representable as f64.
        let validated = crate::ui::runtime::Runtime::parse_index(&result["value"], |value, id| {
            value.as_f64() == Some(id as f64)
        });
        match validated {
            Ok(_) => serde_json::json!({"ok":true}),
            Err(error) => serde_json::json!({
                "ok":false,"dataType":"scene","path":"assets/scene/scene_index.json","error":error
            }),
        }
        .to_string()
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
        selection: Option<String>,
    ) -> String {
        use crate::quest::{character_display, enemy_display};
        crate::platform::response((|| {
            let model = crate::serialization::json::parse(model)?;
            let characters = character_display::Selections::parse(characters)?;
            let enemies = enemy_display::Selections::parse(enemies)?;
            let selection = selection
                .as_deref()
                .map(crate::serialization::json::parse)
                .transpose()?;
            self.0
                .register_session(id, model, &characters, &enemies, restore, selection)?;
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
    pub fn revision_feature_status(&self, allow_unavailable_quests: Option<bool>) -> String {
        self.0
            .revision_feature_status(allow_unavailable_quests.unwrap_or(false))
            .to_string()
    }
    pub fn fixed_feature_diagnostic(&self, path: &str) -> String {
        crate::platform::response(
            self.0
                .fixed_feature_diagnostic(path)
                .map(|value| serde_json::json!(value)),
        )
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
    pub fn gacha_button_draw(&self, code: &str) -> String {
        use crate::assets::gacha_source::Currency;
        let result = crate::assets::gacha_source::button_draw(code)
            .ok_or_else(|| "Invalid Gacha button code".to_owned())
            .and_then(|(kind, draws)| {
                let (item_id, cost) = if kind == "rare" {Currency::HolyStone} else {Currency::KnightPoint}.cost(draws)?;
                Ok(serde_json::json!({"kind":kind,"id":0,"draws":draws,"item_id":item_id,"cost":cost}))
            });
        crate::platform::response(result)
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
    pub fn home_progress(&self, state: &str, collections: Vec<String>) -> String {
        crate::platform::response(crate::serialization::json::parse(state).and_then(|state| {
            self.0
                .home_progress(&state, &Self::name_collections(collections))
        }))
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
    pub fn remove_enemy_display(&self, saved: &str, key: &str) -> String {
        crate::platform::response(self.0.remove_enemy_display(saved, key))
    }
    pub fn enemy_display_choices(&self) -> String {
        serde_json::json!(self.0.enemy_display_choices()).to_string()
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
        self.validate_catalog_inputs(crate::assets::catalog::CatalogInputs::parse(
            manifest, files,
        ))
    }
    pub fn validate_file_entries(
        &mut self,
        manifest: &str,
        paths: Vec<String>,
        files: Vec<JsValue>,
    ) -> String {
        let inputs = (|| {
            let manifest = crate::assets::game_assets::manifest(manifest)?;
            if paths.len() != files.len() {
                return Err("Invalid catalog file entries".into());
            }
            let files = paths
                .into_iter()
                .zip(files)
                .map(|(path, value)| {
                    let text = if value.is_null() {
                        None
                    } else {
                        Some(value.as_string().ok_or("Invalid catalog file text")?)
                    };
                    Ok((path, text))
                })
                .collect::<Result<_, &str>>()?;
            Ok(crate::assets::catalog::CatalogInputs::from_files(
                manifest, files,
            ))
        })();
        self.validate_catalog_inputs(inputs)
    }
    fn validate_catalog_inputs(
        &mut self,
        inputs: Result<crate::assets::catalog::CatalogInputs, String>,
    ) -> String {
        let validated = inputs.and_then(|inputs| {
            let (diagnostics, invalid_csv) =
                crate::assets::master_diagnostics::inspect(&inputs.manifest, &inputs.files);
            if let Some(first) = diagnostics.first() {
                return Ok(serde_json::json!({
                    "ok": false, "error": "マスターデータに重複IDがあります。",
                    "kind": "corrupt", "dataType": "game_assets", "diagnostic": "duplicate_id",
                    "path": first.path, "masterDiagnostics": diagnostics, "invalidCsv": invalid_csv
                }));
            }
            if let Some(first) = invalid_csv.first() {
                return Ok(serde_json::json!({
                    "ok": false, "kind": "corrupt", "dataType": "game_assets",
                    "diagnostic": "invalid_csv", "path": first.path, "invalidCsv": invalid_csv
                }));
            }
            self.0.validate_inputs(&inputs)
        });
        match validated {
            Ok(value)=>value,
            Err(error)=>serde_json::json!({"ok":false,"error":"ゲームデータが破損しています。データを再ダウンロードしてください。","kind":"corrupt","dataType":"game_assets","path":"game_assets_manifest.json","diagnostic":error}),
        }.to_string()
    }
    pub fn party_character_abilities(&self, collections: Vec<String>) -> String {
        crate::platform::response(self.0.party_choices(&Self::name_collections(collections)))
    }
    pub fn character_choices(&self, collections: Vec<String>) -> String {
        serde_json::Value::Array(
            self.0
                .character_choices(&Self::name_collections(collections)),
        )
        .to_string()
    }
    fn name_collections(collections: Vec<String>) -> serde_json::Value {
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
        collections.into()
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
