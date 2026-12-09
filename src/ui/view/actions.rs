use super::View;
use crate::serialization::value::Outcome;
use serde_json::{Value, json};
use std::collections::BTreeSet;

impl View {
    pub(super) fn validate_events(&self, scene: &Value) -> Result<(), &'static str> {
        for (reference, model) in &self.models {
            let mut seen = BTreeSet::new();
            if let Some(se) = model["data"]["se"].as_str().filter(|s| !s.is_empty())
                && scene["assets"]["se"].get(se).is_none()
            {
                return Err("Unknown Scene SE");
            }
            if let Some(events) = model["data"]["events"].as_array() {
                for event in events {
                    let kind = event["type"].as_str().unwrap_or_default();
                    let group = event["group"].as_str().unwrap_or_default();
                    match model["kind"].as_str() {
                        Some("button") => {
                            if ![
                                "show_scroll_group",
                                "hide_scroll_group",
                                "toggle_scroll_group",
                            ]
                            .contains(&kind)
                                || !self.groups.contains_key(group)
                                || !seen.insert(group)
                                || (model["group"] == group && kind != "hide_scroll_group")
                            {
                                return Err("Invalid button scroll event");
                            }
                        }
                        Some("toggle button") => match kind {
                            "hide" => {
                                let target = event["target"]
                                    .as_str()
                                    .ok_or("Invalid toggle hide target")?;
                                let model = self
                                    .models
                                    .get(target)
                                    .ok_or("Invalid toggle hide target")?;
                                if !model["parent"].is_null() || target == reference {
                                    return Err("Invalid toggle hide target");
                                }
                            }
                            "show_scroll_group" => {
                                if !self.groups.contains_key(group) || model["group"] == group {
                                    return Err("Invalid toggle scroll event");
                                }
                            }
                            "show" => {}
                            _ => return Err("Invalid toggle event"),
                        },
                        _ => return Err("Events require a button"),
                    }
                }
            }
        }
        self.visibility()?;
        Ok(())
    }
    pub(super) fn events(&mut self, events: &Value) -> Result<(), &'static str> {
        let visibility = self.visibility()?;
        let pairs: Vec<(String, bool)> =
            serde_json::from_value(visibility["groupVisibility"].clone())
                .map_err(|_| "Invalid group visibility")?;
        let groups: std::collections::BTreeMap<String, bool> = pairs.into_iter().collect();
        let mut pending = self.overrides.clone();
        let mut seen = BTreeSet::new();
        for event in events.as_array().ok_or("Invalid scroll events")? {
            let group = event["group"].as_str().ok_or("Invalid scroll event")?;
            if !self.groups.contains_key(group) || !seen.insert(group) {
                return Err("Invalid scroll event");
            }
            let value = match event["type"].as_str() {
                Some("show_scroll_group") => true,
                Some("hide_scroll_group") => false,
                Some("toggle_scroll_group") => !pending
                    .get(group)
                    .or_else(|| groups.get(group))
                    .copied()
                    .unwrap_or(false),
                _ => return Err("Unsupported button event"),
            };
            pending.insert(group.to_owned(), value);
        }
        self.overrides = pending;
        Ok(())
    }
    fn active_toggle(&self, reference: &str) -> Result<&Value, &'static str> {
        let model = self.models.get(reference).ok_or("Toggle unavailable")?;
        if model["kind"] != "toggle button"
            || model["enabled"] == false
            || !self.visibility()?["visible"]
                .as_array()
                .is_some_and(|nodes| {
                    nodes
                        .iter()
                        .any(|entry| entry[0] == reference && entry[1] == true)
                })
        {
            return Err("Toggle unavailable");
        }
        Ok(model)
    }

    pub(super) fn toggle_plan(&self, reference: &str) -> Outcome {
        let model = self.active_toggle(reference)?;
        let mut pending = Vec::new();
        if model["on"] != true {
            for (name, child) in &self.models {
                if child["critical"] == true {
                    let mut parent = child["parent"].as_str();
                    while let Some(p) = parent.filter(|p| *p != reference) {
                        let model = self.models.get(p).ok_or("Unknown toggle parent")?;
                        if model["on"] != true {
                            break;
                        }
                        parent = model["parent"].as_str();
                    }
                    if parent == Some(reference) {
                        pending.push(name);
                    }
                }
            }
        }
        Ok(json!(pending))
    }
    pub(super) fn toggle(&mut self, reference: &str) -> Outcome {
        let model = self.active_toggle(reference)?;
        if let Some(group) = model["data"]["group"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        {
            for (name, other) in &mut self.models {
                if other["data"]["group"] == group {
                    other["on"] = json!(name == reference);
                }
            }
        } else {
            let on = model["on"] != true;
            self.models.get_mut(reference).ok_or("Toggle unavailable")?["on"] = json!(on);
        }
        Ok(self.models[reference]["on"].clone())
    }
}
