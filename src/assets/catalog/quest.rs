use super::Catalog;
use serde_json::{Value, json};

mod battle;
mod inputs;

impl Catalog {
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
