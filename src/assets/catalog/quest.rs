use super::Catalog;
use crate::assets::game_assets::Sources;
use serde_json::{Value, json};

mod battle;
mod inputs;
mod presentation;

pub(super) fn invalid_quest_input<'a>(
    blockers: impl Iterator<Item = &'a String>,
) -> Option<&'a String> {
    blockers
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
}

impl Catalog {
    fn verified_quest_sources(&self) -> Result<&Sources, &'static str> {
        self.candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")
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
        let path = &candidate.quest_paths[&id];
        Self::quest_file_failure(id, path, |path| {
            self.status["failures"]
                .as_array()?
                .iter()
                .find(|failure| failure["path"] == path)
        })
        .cloned()
        .unwrap_or_else(|| Self::known_quest_readiness(candidate, id))
    }

    fn quest_file_failure<'a>(
        id: u32,
        path: &str,
        lookup: impl Fn(&str) -> Option<&'a Value>,
    ) -> Option<&'a Value> {
        let metadata = format!("./assets/data/quest_metadata/{id}.json");
        [path, metadata.as_str()]
            .into_iter()
            .filter_map(lookup)
            .min_by_key(|failure| failure["kind"] != "invalid_published_data")
    }

    fn known_quest_readiness(candidate: &Sources, id: u32) -> Value {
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
        if let Some(diagnostic) = invalid_quest_input(blockers.iter().copied()) {
            let mut failure = json!({"ok":false,"kind":"invalid_published_data","code":"QUEST_PUBLISHED_DATA_INVALID",
                "diagnostic":diagnostic,"blockers":blockers,
                "error":"配布元のクエストデータに不正があります。配布元の修正が必要です。"});
            if diagnostic.starts_with("invalid_quest_definition:") {
                failure["path"] = json!(candidate.quest_paths[&id]);
            } else if diagnostic.starts_with("invalid_quest_metadata:")
                || diagnostic == "quest_metadata_definition_mismatch"
            {
                failure["path"] = json!(format!("./assets/data/quest_metadata/{id}.json"));
            }
            return failure;
        }
        json!({"ok":false,"kind":"unsupported","blockers":blockers,
            "error":"このQuestの開始に必要なデータが不足しているか、参照が一致していません。"})
    }
    pub fn quest_entries(&self) -> Value {
        let Some(candidate) = &self.candidate else {
            return json!([]);
        };
        let failures: std::collections::BTreeMap<_, _> = self.status["failures"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|failure| Some((failure["path"].as_str()?, failure)))
            .collect();
        Value::Array(
            candidate
                .quest_paths
                .iter()
                .map(|(&id, path)| {
                    let failure =
                        Self::quest_file_failure(id, path, |path| failures.get(path).copied());
                    let readiness = failure
                        .cloned()
                        .unwrap_or_else(|| Self::known_quest_readiness(candidate, id));
                    let wave_count = candidate
                        .quest_waves
                        .get(&id)
                        .filter(|_| !failures.contains_key(path.as_str()))
                        .map(Vec::len);
                    json!({"quest_id":id,"wave_count":wave_count,"readiness":readiness})
                })
                .collect(),
        )
    }

    pub fn revision_quest_status(&self) -> Value {
        self.revision_quests(false)
    }

    pub(super) fn revision_quests(&self, allow_unavailable_quests: bool) -> Value {
        let Some(candidate) = &self.candidate else {
            return self.status();
        };
        for (&id, path) in &candidate.quest_paths {
            let mut readiness = Self::known_quest_readiness(candidate, id);
            if allow_unavailable_quests
                && candidate
                    .blockers
                    .iter()
                    .all(|reason| reason == "missing_quest_json")
                && candidate.quest_blockers.get(&id).is_some_and(|blockers| {
                    !blockers.is_empty()
                        && blockers.iter().all(|reason| {
                            matches!(
                                reason.as_str(),
                                "unavailable_quest_definition" | "unavailable_quest_metadata"
                            )
                        })
                })
            {
                // Initial setup can defer a Quest that could not be acquired. Updates use the strict gate.
                continue;
            }
            if readiness["ok"] != true {
                readiness["quest_id"] = json!(id);
                if readiness["path"].is_null() {
                    readiness["path"] = json!(path);
                }
                return readiness;
            }
        }
        json!({"ok":true})
    }
}
