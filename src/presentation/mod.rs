pub mod animation;
pub mod animation_assets;
pub mod animation_source;
pub mod atlas;
pub mod camera;
pub mod characters;
pub mod clock;
pub mod geometry;
pub mod quest;
pub mod render;
pub mod scene_geometry;
pub mod widget;
pub mod widget_source;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub type Outcome = Result<Value, &'static str>;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

pub fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|v| v.is_finite())
}
pub fn integer(value: &Value) -> Option<f64> {
    number(value).filter(|v| v.fract() == 0.0)
}
pub fn safe_integer(value: &Value) -> Option<f64> {
    integer(value).filter(|v| v.abs() <= 9_007_199_254_740_991.0)
}
pub fn point(value: &Value) -> Option<Point> {
    Some(Point {
        x: number(&value["x"])?,
        y: number(&value["y"])?,
    })
}
pub fn response(outcome: Outcome) -> String {
    match outcome {
        Ok(value) => json!({"ok": true, "value": value}),
        Err(error) => json!({"ok": false, "error": error}),
    }
    .to_string()
}
pub fn lerp(start: f64, end: f64, p: f64) -> f64 {
    // Linear interpolation = start + (end - start) * normalized elapsed time.
    start + (end - start) * p
}
