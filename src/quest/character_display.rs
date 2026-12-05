use super::enemy_display::Orientation;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub struct ModelRegistry {
    identities: BTreeMap<u32, String>,
    active: BTreeMap<u32, BTreeSet<String>>,
}

impl ModelRegistry {
    pub fn register(
        &mut self,
        id: u32,
        fingerprint: &str,
        armatures: BTreeSet<String>,
    ) -> Result<(), String> {
        if !crate::assets::browser_policy::hash(&serde_json::json!(fingerprint))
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
            self.active.remove(&id);
            return Err("Display model registration ID is bound to different content".into());
        }
        self.identities
            .entry(id)
            .or_insert_with(|| fingerprint.to_owned());
        self.active.insert(id, armatures);
        Ok(())
    }

    pub fn invalidate(&mut self, id: u32) {
        self.active.remove(&id);
    }

    pub fn active(&self) -> &BTreeMap<u32, BTreeSet<String>> {
        &self.active
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub character_id: u32,
    pub orientation: Orientation,
    pub structure_ref: u32,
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
        models: &BTreeMap<u32, BTreeSet<String>>,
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
        models: &BTreeMap<u32, BTreeSet<String>>,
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
    models: &BTreeMap<u32, BTreeSet<String>>,
) -> bool {
    models
        .get(&selection.structure_ref)
        .is_some_and(|names| names.contains(&selection.armature_name))
}
