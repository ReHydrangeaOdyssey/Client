use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

struct Visibility<'a> {
    models: &'a Value,
    overrides: &'a Value,
    hidden_by: BTreeMap<String, Vec<String>>,
    shown_by: BTreeMap<String, Vec<String>>,
    visible: BTreeMap<String, bool>,
    groups: BTreeMap<String, bool>,
    visiting: BTreeSet<String>,
}
impl Visibility<'_> {
    fn active(&mut self, reference: &str) -> Result<bool, &'static str> {
        let model = self
            .models
            .get(reference)
            .ok_or("Unknown Scene visibility reference")?;
        Ok(model["on"] == true && self.visible(reference)?)
    }
    fn any_active(&mut self, triggers: Vec<String>) -> Result<bool, &'static str> {
        for reference in triggers {
            if self.active(&reference)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
    fn group(&mut self, name: &str) -> Result<bool, &'static str> {
        if let Some(value) = self.groups.get(name) {
            return Ok(*value);
        }
        let key = format!("group:{name}");
        if !self.visiting.insert(key.clone()) {
            return Err("Cyclic Scene visibility");
        }
        let value = if let Some(value) = self.overrides.get(name).filter(|v| !v.is_null()) {
            value.as_bool().ok_or("Invalid Scene visibility override")?
        } else if let Some(triggers) = self.shown_by.get(name) {
            self.any_active(triggers.clone())?
        } else {
            true
        };
        self.visiting.remove(&key);
        self.groups.insert(name.to_owned(), value);
        Ok(value)
    }
    fn visible(&mut self, reference: &str) -> Result<bool, &'static str> {
        if let Some(value) = self.visible.get(reference) {
            return Ok(*value);
        }
        if !self.visiting.insert(reference.to_owned()) {
            return Err("Cyclic Scene visibility");
        }
        let model = self
            .models
            .get(reference)
            .ok_or("Unknown Scene visibility reference")?;
        let parent = model["parent"].as_str().unwrap_or_default().to_owned();
        let group = model["group"].as_str().unwrap_or_default().to_owned();
        let triggers = self.hidden_by.get(reference).cloned().unwrap_or_default();
        let value = (parent.is_empty() || self.active(&parent)?)
            && !self.any_active(triggers)?
            && (group.is_empty() || self.group(&group)?);
        self.visiting.remove(reference);
        self.visible.insert(reference.to_owned(), value);
        Ok(value)
    }
}
pub fn evaluate(input: &Value) -> Result<Value, &'static str> {
    let models = input["models"]
        .as_object()
        .ok_or("Invalid Scene visibility models")?;
    let mut state = Visibility {
        models: &input["models"],
        overrides: &input["overrides"],
        hidden_by: BTreeMap::new(),
        shown_by: BTreeMap::new(),
        visible: BTreeMap::new(),
        groups: BTreeMap::new(),
        visiting: BTreeSet::new(),
    };
    for (reference, model) in models {
        if model["kind"] != "toggle button" {
            continue;
        }
        if let Some(events) = model["data"]["events"].as_array() {
            for event in events {
                let triggers = match event["type"].as_str() {
                    Some("hide") => &mut state.hidden_by,
                    Some("show_scroll_group") => &mut state.shown_by,
                    _ => continue,
                };
                let key = event
                    .get("target")
                    .filter(|v| !v.is_null())
                    .unwrap_or(&event["group"])
                    .as_str()
                    .ok_or("Invalid visibility event target")?;
                triggers
                    .entry(key.to_owned())
                    .or_default()
                    .push(reference.clone());
            }
        }
    }
    for reference in models.keys() {
        state.visible(reference)?;
    }
    for name in input["groups"]
        .as_array()
        .ok_or("Invalid Scene visibility groups")?
    {
        state.group(name.as_str().ok_or("Invalid Scene group")?)?;
    }
    Ok(
        json!({"visible":state.visible.into_iter().collect::<Vec<_>>(),"groupVisibility":state.groups.into_iter().collect::<Vec<_>>()}),
    )
}
