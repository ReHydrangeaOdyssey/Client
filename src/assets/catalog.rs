use super::game_assets::{self, Sources};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

mod display_settings;
mod economy;
mod gacha;
mod quest;

pub(crate) struct CatalogInputs {
    pub(crate) manifest: game_assets::Manifest,
    pub(crate) files: BTreeMap<String, String>,
    invalid_text: BTreeSet<String>,
}

impl CatalogInputs {
    pub(crate) fn parse(manifest: &str, files: &str) -> Result<Self, String> {
        let manifest = game_assets::manifest(manifest)?;
        let inputs: BTreeMap<String, Option<String>> =
            serde_json::from_str(files).map_err(|error| error.to_string())?;
        let mut invalid_text = BTreeSet::new();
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
        Ok(Self {
            manifest,
            files,
            invalid_text,
        })
    }
}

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
    pub fn status(&self) -> Value {
        self.status.clone()
    }
    pub fn fixed_feature_diagnostic(&self, path: &str) -> Result<Option<&str>, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified GameAssets are unavailable")?;
        if path.starts_with("./assets/gacha/") {
            super::gacha_source::identity(path)?;
            return Ok(sources
                .gacha_blockers
                .get(path)
                .into_iter()
                .flatten()
                .find(|reason| reason.starts_with("invalid_gacha"))
                .map(String::as_str));
        }
        let metadata = path.starts_with("./assets/data/quest_metadata/");
        let id = if metadata {
            game_assets::quest_metadata_id(path)?
        } else {
            game_assets::quest_id(path)?
        };
        let blockers = sources
            .quest_blockers
            .get(&id)
            .into_iter()
            .flatten()
            .filter(|reason| {
                reason.as_str() == "quest_metadata_definition_mismatch"
                    || if metadata {
                        reason.starts_with("invalid_quest_metadata:")
                    } else {
                        reason.starts_with("invalid_quest_definition:")
                            || reason.starts_with("unresolved_enemy_skill:")
                    }
            });
        Ok(quest::invalid_quest_input(blockers).map(String::as_str))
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
    pub fn revision_feature_status(&self, allow_unavailable_quests: bool) -> Value {
        let quest = self.revision_quests(allow_unavailable_quests);
        if quest["ok"] != true {
            return quest;
        }
        ["normal", "rare"]
            .into_iter()
            .map(|kind| self.gacha_ready(kind, 0))
            .find(|ready| ready["kind"] == "invalid_published_data")
            .unwrap_or_else(|| json!({"ok":true}))
    }
    pub fn validate(&mut self, manifest: &str, files: &str) -> Result<Value, String> {
        self.validate_inputs(&CatalogInputs::parse(manifest, files)?)
    }

    pub(crate) fn validate_inputs(&mut self, inputs: &CatalogInputs) -> Result<Value, String> {
        let sources = game_assets::sources_with_invalid_text(
            &inputs.manifest,
            &inputs.files,
            &inputs.invalid_text,
        )?;
        self.party_ready = ["character_csv", "ability_csv", "formation_csv"]
            .iter()
            .all(|kind| inputs.manifest.files.iter().any(|e| e.kind == *kind));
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
        let characters = self.character_choices(collections);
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
    pub fn character_choices(&self, collections: &Value) -> Vec<Value> {
        self.candidate
            .iter()
            .flat_map(|sources| sources.characters.values())
            .map(|character| {
                let label = character.party_label(collections);
                json!({"character_id":character.id,"attribute":character.attribute,"label":label})
            })
            .collect()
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
}
