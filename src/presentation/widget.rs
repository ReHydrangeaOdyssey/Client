use super::{
    Outcome,
    animation::{Matrix, multiply},
    animation_source::num,
    widget_source::FIELDS,
};
use serde_json::{Value, json};

fn sample(node: &Value, frames: &Value, frame: f64) -> Outcome {
    let mut state = node["base"].clone();
    let Some(frames) = frames.as_array().filter(|f| !f.is_empty()) else {
        return Ok(state);
    };
    let mut i = 0;
    while i + 1 < frames.len() && num(frames[i + 1].get("frameid"), 0.0)? <= frame {
        i += 1;
    }
    let a = &frames[i];
    let b = frames.get(i + 1).unwrap_or(a);
    let span = num(b.get("frameid"), 0.0)? - num(a.get("frameid"), 0.0)?;
    // UI time uses unittime; unknown nonlinear tween types hold the source frame.
    let r = if span > 0.0 && num(a.get("tweenType"), 0.0)? == 0.0 {
        ((frame - num(a.get("frameid"), 0.0)?) / span).clamp(0.0, 1.0)
    } else {
        0.0
    };
    for (src, dst) in FIELDS {
        if let Some(value) = a.get(src) {
            let start = num(Some(value), 0.0)?;
            state[dst] = json!(super::lerp(start, num(b.get(src), start)?, r));
        }
    }
    if let Some(visible) = a.get("visible") {
        state["visible"] = visible.clone();
    }
    Ok(state)
}
struct Evaluation<'a> {
    nodes: &'a [Value],
    tracks: &'a Value,
    frame: f64,
    draw: Vec<Value>,
}
impl Evaluation<'_> {
    fn visit(
        &mut self,
        index: usize,
        parent: Matrix,
        offset: [f64; 2],
        alpha: f64,
        depth: usize,
    ) -> Result<(), &'static str> {
        if depth > self.nodes.len() {
            return Err("Cyclic widget hierarchy");
        }
        let n = self.nodes.get(index).ok_or("Invalid widget node")?;
        let v = sample(n, &self.tracks[index.to_string()], self.frame)?;
        if v["visible"] != true {
            return Ok(());
        }
        // UI rotation is clockwise degrees, converted to radians before affine composition.
        let radians = -num(v.get("rotation"), 0.0)? * std::f64::consts::PI / 180.0;
        let (s, c) = radians.sin_cos();
        let sx = num(v.get("sx"), 1.0)?;
        let sy = num(v.get("sy"), 1.0)?;
        let m = multiply(
            parent,
            [
                sx * c,
                sx * s,
                -sy * s,
                sy * c,
                num(v.get("x"), 0.0)? + offset[0],
                num(v.get("y"), 0.0)? + offset[1],
            ],
        );
        // Opacity composes multiplicatively; a loading bar's width is its percent of authored width.
        let opacity = alpha * num(v.get("opacity"), 255.0)? / 255.0;
        let fraction = if n["kind"] == "LoadingBar" {
            num(n.get("percent"), 100.0)? / 100.0
        } else {
            1.0
        };
        let width = num(n.get("width"), 1.0)? * fraction;
        let height = num(n.get("height"), 1.0)?;
        if !n["sprite"].is_null() && fraction > 0.0 {
            // Scale source sprite dimensions to the animated widget rectangle.
            let sw = num(n["sprite"].get("width"), 1.0)?;
            let sh = num(n["sprite"].get("height"), 1.0)?;
            if sw <= 0.0 || sh <= 0.0 {
                return Err("Invalid widget sprite dimensions");
            }
            self.draw.push(json!({"nodeIndex":index,"matrix":multiply(m,[width/sw,0.0,0.0,height/sh,0.0,0.0]),"fraction":fraction,"tint":[1.0,1.0,1.0,opacity]}));
        }
        let children = n["children"].as_array().ok_or("Invalid widget children")?;
        let offset = [
            -width * num(n.get("ax"), 0.5)?,
            -height * num(n.get("ay"), 0.5)?,
        ];
        for child in children {
            self.visit(
                child.as_u64().ok_or("Invalid widget child")? as usize,
                m,
                offset,
                opacity,
                depth + 1,
            )?;
        }
        Ok(())
    }
}
pub fn pose(model: &Value, action: &Value, elapsed: f64) -> Outcome {
    let unit = num(action.get("unit"), 1.0 / 60.0)?;
    let duration = num(action.get("duration"), 1.0)?;
    if unit <= 0.0 || duration < 1.0 {
        return Err("Invalid widget timing");
    }
    // Logical frame = floor(elapsed / unittime); non-looping actions hold duration - 1.
    let logical = (elapsed / unit).floor().max(0.0);
    let looping = action["loop"] == true;
    let frame = if looping {
        logical % duration
    } else {
        logical.min(duration - 1.0)
    };
    let mut evaluation = Evaluation {
        nodes: model["nodes"].as_array().ok_or("Invalid widget nodes")?,
        tracks: &action["tracks"],
        frame,
        draw: Vec::new(),
    };
    evaluation.visit(
        model["tree"].as_u64().ok_or("Invalid widget root")? as usize,
        [
            1.0,
            0.0,
            0.0,
            1.0,
            -num(model.get("width"), 1280.0)? / 2.0,
            -num(model.get("height"), 720.0)? / 2.0,
        ],
        [0.0, 0.0],
        1.0,
        0,
    )?;
    Ok(json!({"draw":evaluation.draw,"finished":!looping && logical>=duration}))
}
