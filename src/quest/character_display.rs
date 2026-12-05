use super::enemy_display::Orientation;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub struct ModelRegistry {
    identities: BTreeMap<u32, String>,
    active: BTreeMap<u32, RegisteredModel>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RegisteredModel {
    pub structure_sha256: String,
    pub armatures: BTreeSet<String>,
}

impl RegisteredModel {
    pub(super) fn matches(&self, fingerprint: &str, armature: &str) -> bool {
        self.structure_sha256 == fingerprint && self.armatures.contains(armature)
    }
}

pub(super) fn valid_fingerprint(value: &str) -> bool {
    crate::assets::browser_policy::hash(&serde_json::json!(value))
}

impl ModelRegistry {
    pub fn register_session(
        &mut self,
        id: u32,
        model: RegisteredModel,
        characters: &Selections,
        enemies: &super::enemy_display::Selections,
        restore: bool,
    ) -> Result<(), String> {
        let mut saved = characters
            .selections
            .iter()
            .filter(|entry| entry.structure_ref == id)
            .map(|entry| entry.structure_sha256.as_str())
            .chain(enemies.fingerprints(id))
            .peekable();
        if restore {
            if saved.peek().is_none() || saved.any(|hash| hash != model.structure_sha256) {
                return Err("Saved display selections do not match the resupplied model".into());
            }
        } else if saved.peek().is_some() || self.identities.contains_key(&id) {
            return Err("Display model registration ID is already in use".into());
        }
        self.register(id, &model.structure_sha256, model.armatures)
    }

    fn register(
        &mut self,
        id: u32,
        fingerprint: &str,
        armatures: BTreeSet<String>,
    ) -> Result<(), String> {
        if !valid_fingerprint(fingerprint)
            || armatures.is_empty()
            || armatures.iter().any(String::is_empty)
        {
            return Err("Invalid display model registration".into());
        }
        if self
            .identities
            .get(&id)
            .is_some_and(|previous| previous != fingerprint)
        {
            return Err("Display model registration ID is bound to different content".into());
        }
        self.identities
            .entry(id)
            .or_insert_with(|| fingerprint.to_owned());
        self.active.insert(
            id,
            RegisteredModel {
                structure_sha256: fingerprint.to_owned(),
                armatures,
            },
        );
        Ok(())
    }

    pub fn invalidate(&mut self, id: u32) {
        self.active.remove(&id);
    }

    pub fn active(&self) -> &BTreeMap<u32, RegisteredModel> {
        &self.active
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub character_id: u32,
    pub orientation: Orientation,
    pub structure_ref: u32,
    pub structure_sha256: String,
    pub armature_name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selections {
    schema_version: u32,
    selections: Vec<Selection>,
}

impl Selections {
    pub fn parse(text: &str) -> Result<Self, String> {
        let document: Self = crate::serialization::json::parse(text)?;
        let mut keys = BTreeSet::new();
        if document.schema_version != 2
            || document.selections.iter().any(|entry| {
                entry.character_id == u32::MAX
                    || entry.armature_name.is_empty()
                    || !valid_fingerprint(&entry.structure_sha256)
                    || !keys.insert((entry.character_id, entry.orientation))
            })
        {
            return Err("Invalid or duplicate character display selection".into());
        }
        Ok(document)
    }

    pub fn replace(
        &mut self,
        selection: Selection,
        sources: &crate::assets::game_assets::Sources,
        models: &BTreeMap<u32, RegisteredModel>,
    ) -> Result<(), String> {
        if selection.armature_name.is_empty()
            || !sources.characters.contains_key(&selection.character_id)
            || !matches_registered_model(&selection, models)
        {
            return Err(
                "Character display selection references an unavailable model or Armature".into(),
            );
        }
        self.remove(selection.character_id, selection.orientation);
        self.selections.push(selection);
        Ok(())
    }

    pub fn remove(&mut self, character_id: u32, orientation: Orientation) {
        self.selections
            .retain(|entry| entry.character_id != character_id || entry.orientation != orientation);
    }

    pub fn resolve(
        &self,
        character_id: u32,
        orientation: Orientation,
        models: &BTreeMap<u32, RegisteredModel>,
    ) -> Option<&Selection> {
        self.selections.iter().find(|entry| {
            entry.character_id == character_id
                && entry.orientation == orientation
                && matches_registered_model(entry, models)
        })
    }
}

fn matches_registered_model(
    selection: &Selection,
    models: &BTreeMap<u32, RegisteredModel>,
) -> bool {
    models
        .get(&selection.structure_ref)
        .is_some_and(|model| model.matches(&selection.structure_sha256, &selection.armature_name))
}
