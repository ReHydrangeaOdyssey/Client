use super::super::Catalog;
use serde_json::{Value, json};

impl Catalog {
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
}
