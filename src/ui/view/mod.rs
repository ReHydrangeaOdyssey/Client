mod actions;
mod drawing;
mod prepare;

use crate::serialization::value::{Outcome, number};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub struct View {
    models: BTreeMap<String, Value>,
    groups: BTreeMap<String, Value>,
    overrides: BTreeMap<String, bool>,
    order: Vec<String>,
    started: BTreeMap<String, f64>,
}
impl View {
    pub fn validate_definition(scene: &Value) -> Result<(), &'static str> {
        Self::prepare(scene).map(drop)
    }

    pub fn initial_progress_asset_paths(scene: &Value) -> Outcome {
        use super::scene::{collect_placed_dictionary_paths, select_bgm};

        let view = Self::prepare(scene)?;
        let visibility = view.visibility()?;
        let mut paths = BTreeSet::new();
        let critical = scene["critical"]
            .as_array()
            .ok_or("Invalid Scene critical references")?;
        for entry in visibility["visible"]
            .as_array()
            .ok_or("Invalid Scene visibility")?
        {
            if (entry[1] == true || critical.contains(&entry[0]))
                && let Some(reference) = entry[0].as_str()
                && let Some(model) = view.models.get(reference)
            {
                collect_placed_dictionary_paths(&model["data"], &mut paths);
            }
        }
        let selected = select_bgm(&scene["assets"]["bgm"], None)?;
        for reference in critical.iter().chain(std::iter::once(&selected)) {
            if let Some((kind @ ("bgm" | "se"), name)) = reference
                .as_str()
                .and_then(|reference| reference.split_once('.'))
            {
                collect_placed_dictionary_paths(&scene["assets"][kind][name], &mut paths);
            }
        }
        Ok(json!(paths))
    }

    pub fn snapshot(&self) -> Value {
        json!({"models":self.models.iter().collect::<Vec<_>>(),"groups":self.groups.iter().collect::<Vec<_>>(),"order":self.order,"overrides":self.overrides})
    }
    fn visibility(&self) -> Outcome {
        self.visibility_for(&self.models)
    }
    fn visibility_for(&self, models: &BTreeMap<String, Value>) -> Outcome {
        super::visibility::evaluate(
            &json!({"models":models,"groups":self.groups.keys().collect::<Vec<_>>(),"overrides":self.overrides}),
        )
    }
    pub fn call(&mut self, method: &str, a: &Value) -> Outcome {
        let reference = a[0].as_str().unwrap_or_default();
        match method {
            "initialize" => {
                *self = Self::prepare(&a[0])?;
                Ok(self.snapshot())
            }
            "snapshot" => Ok(self.snapshot()),
            "visibility" => self.visibility(),
            "loadPlan" => self.load_plan(&a[0], &a[1], a[2] == true, a[3] == true),
            "events" => {
                self.events(&a[0])?;
                Ok(Value::Null)
            }
            "togglePlan" => self.toggle_plan(reference),
            "toggle" => self.toggle(reference),
            "scroll" => {
                let x = number(&a[1]).ok_or("Invalid scroll request")?;
                let y = number(&a[2]).ok_or("Invalid scroll request")?;
                let g = self
                    .groups
                    .get_mut(reference)
                    .ok_or("Invalid scroll request")?;
                // Explicit offsets preserve authored coordinates; no inferred drag bounds.
                if g["scroll_x"] == true {
                    g["x"] = json!(x);
                }
                if g["scroll_y"] == true {
                    g["y"] = json!(y);
                }
                Ok(Value::Null)
            }
            "enable" => {
                let model = self
                    .models
                    .get_mut(reference)
                    .ok_or("Invalid button enable request")?;
                if !a[1].is_boolean()
                    || !matches!(model["kind"].as_str(), Some("button" | "toggle button"))
                {
                    return Err("Invalid button enable request");
                }
                model["enabled"] = a[1].clone();
                Ok(Value::Null)
            }
            "sprite" => self.sprite(reference, &a[1]),
            "spriteNode" => self.sprite_node(reference, &a[1], &a[2]),
            "spriteNodes" => self.sprite_nodes(&a[0], &a[1]),
            "animationTime" => self.animation_time(reference, &a[1]),
            "scrollNode" => self.scroll_node(reference, &a[1]),
            "scrollNodes" => self.scroll_nodes(reference, &a[1]),
            _ => Err("Unknown Scene view operation"),
        }
    }
}
