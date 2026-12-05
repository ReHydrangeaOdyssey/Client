use crate::assets::game_assets::Sources;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    Left,
    Right,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub quest_id: u32,
    pub enemy_id: u32,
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
        let selections: Self = crate::serialization::json::parse(text)?;
        let mut keys = BTreeSet::new();
        if selections.schema_version != 1
            || selections.selections.iter().any(|selection| {
                selection.armature_name.is_empty()
                    || !keys.insert((
                        selection.quest_id,
                        selection.enemy_id,
                        selection.orientation,
                    ))
            })
        {
            return Err("Invalid or duplicate enemy display selection".into());
        }
        Ok(selections)
    }

    pub fn resolve<'a>(
        &'a self,
        sources: &Sources,
        models: &BTreeMap<u32, BTreeSet<String>>,
        quest_id: u32,
        enemy_id: u32,
        orientation: Orientation,
    ) -> Option<&'a Selection> {
        sources
            .quest_enemies
            .get(&quest_id)?
            .get(&enemy_id.to_string())?;
        let selection = self.selections.iter().find(|selection| {
            selection.quest_id == quest_id
                && selection.enemy_id == enemy_id
                && selection.orientation == orientation
        })?;
        models
            .get(&selection.structure_ref)?
            .contains(&selection.armature_name)
            .then_some(selection)
    }
}
