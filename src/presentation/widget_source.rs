use super::{
    Outcome,
    animation_source::{list, num, object},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const FIELDS: [(&str, &str); 6] = [
    ("positionx", "x"),
    ("positiony", "y"),
    ("scalex", "sx"),
    ("scaley", "sy"),
    ("rotation", "rotation"),
    ("opacity", "opacity"),
];
fn visible(v: Option<&Value>, fallback: bool) -> Result<bool, &'static str> {
    match v {
        None => Ok(fallback),
        Some(Value::Bool(v)) => Ok(*v),
        Some(v) if v == 1 => Ok(true),
        Some(v) if v == 0 => Ok(false),
        Some(Value::String(v)) if ["True", "true", "1"].contains(&v.as_str()) => Ok(true),
        Some(Value::String(v)) if ["False", "false", "0"].contains(&v.as_str()) => Ok(false),
        _ => Err("Invalid widget visibility"),
    }
}
fn identifiers(v: &Value, track: bool) -> Vec<String> {
    let text = |v: &Value| {
        v.as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string())
    };
    let mut ids = Vec::new();
    if let Some(name) = v.get("name") {
        let id = text(name);
        if !id.is_empty() {
            ids.push(id);
        }
    }
    if let Some(tag) = v.get(if track { "ActionTag" } else { "actiontag" }) {
        ids.push(format!("tag:{}", text(tag)));
    }
    ids
}
fn reference(o: &Value) -> Outcome {
    for key in [
        "fileNameData",
        "textureData",
        "backGroundImageData",
        "normalData",
        "pressedData",
        "disabledData",
        "fileName",
        "texture",
    ] {
        let v = &o[key];
        let path = if v.is_string() { v } else { &v["path"] };
        if path.is_null() || path == false || path == 0 || path == "" || path == "None" {
            continue;
        }
        if !path.is_string() {
            return Err("Invalid widget image");
        }
        return Ok(path.clone());
    }
    Ok(Value::Null)
}
fn visit(
    value: &Value,
    parent: Option<usize>,
    nodes: &mut Vec<Value>,
    ids: &mut BTreeMap<String, Vec<usize>>,
) -> Result<usize, &'static str> {
    object(value)?;
    let default = json!({});
    let o = value
        .get("options")
        .filter(|v| !v.is_null())
        .unwrap_or(&default);
    object(o)?;
    let kind = value["classname"].as_str().unwrap_or_default();
    if !["Panel", "ImageView", "Button", "LoadingBar"].contains(&kind) {
        return Err("Unsupported widget");
    }
    let mut base = json!({"visible":visible(o.get("visible"),true)?});
    for (source, target, default) in [
        ("x", "x", 0.0),
        ("y", "y", 0.0),
        ("scaleX", "sx", 1.0),
        ("scaleY", "sy", 1.0),
        ("rotation", "rotation", 0.0),
        ("opacity", "opacity", 255.0),
    ] {
        base[target] = json!(num(o.get(source), default)?);
    }
    let width = num(o.get("width"), 1.0)?;
    let height = num(o.get("height"), 1.0)?;
    let percent = num(o.get("percent"), 100.0)?;
    if width <= 0.0
        || height <= 0.0
        || !(0.0..=255.0).contains(&num(base.get("opacity"), 255.0)?)
        || !(0.0..=100.0).contains(&percent)
    {
        return Err("Invalid widget bounds or opacity");
    }
    let index = nodes.len();
    nodes.push(json!({"parent":parent,"options":o,"kind":kind,"children":[],"image":reference(o)?,"width":width,"height":height,"ax":num(o.get("anchorPointX"),0.5)?,"ay":num(o.get("anchorPointY"),0.5)?,"z":num(o.get("ZOrder"),0.0)?,"percent":percent,"base":base}));
    for id in identifiers(o, false) {
        ids.entry(id).or_default().push(index);
    }
    let mut children = Vec::new();
    for child in list(&value["children"])? {
        children.push(visit(child, Some(index), nodes, ids)?);
    }
    children.sort_by(|a, b| {
        nodes[*a]["z"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&nodes[*b]["z"].as_f64().unwrap_or_default())
    });
    nodes[index]["children"] = json!(children);
    Ok(index)
}
fn frames(t: &Value, duration: &mut f64) -> Result<Vec<Value>, &'static str> {
    let mut frames = Vec::new();
    let mut seen = BTreeSet::new();
    for f in list(&t["actionframelist"])? {
        object(f)?;
        let frame = num(f.get("frameid"), 0.0)?;
        if !(0.0..=9_007_199_254_740_991.0).contains(&frame)
            || frame.fract() != 0.0
            || !seen.insert(frame as u64)
        {
            return Err("Invalid widget keyframe");
        }
        let mut v = json!({"frameid":frame,"tweenType":num(f.get("tweenType"),0.0)?});
        for (key, _) in FIELDS {
            if let Some(value) = f.get(key) {
                v[key] = json!(num(Some(value), 0.0)?);
            }
        }
        if let Some(opacity) = v.get("opacity")
            && !(0.0..=255.0).contains(&num(Some(opacity), 0.0)?)
        {
            return Err("Invalid widget opacity");
        }
        if f.get("visible").is_some() {
            v["visible"] = json!(visible(f.get("visible"), true)?);
        }
        *duration = duration.max(frame + 1.0);
        frames.push(v);
    }
    frames.sort_by(|a, b| {
        a["frameid"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&b["frameid"].as_f64().unwrap_or_default())
    });
    Ok(frames)
}
pub fn parse(root: &Value) -> Outcome {
    let mut nodes = Vec::new();
    let mut ids = BTreeMap::new();
    let tree = visit(&root["widgetTree"], None, &mut nodes, &mut ids)?;
    let width = num(root.get("designWidth"), 1280.0)?;
    let height = num(root.get("designHeight"), 720.0)?;
    if width <= 0.0 || height <= 0.0 {
        return Err("Invalid widget design size");
    }
    let mut actions = Vec::new();
    let mut names = BTreeSet::new();
    for raw in list(&root["animation"]["actionlist"])? {
        object(raw)?;
        let name = raw["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing or duplicate UI action")?;
        if !names.insert(name) {
            return Err("Missing or duplicate UI action");
        }
        let unit = num(raw.get("unittime"), 1.0 / 60.0)?;
        if !(1.0 / 240.0..=60.0).contains(&unit) {
            return Err("Invalid widget unittime");
        }
        let mut duration = 1.0;
        let mut tracks = Vec::new();
        let mut seen = BTreeSet::new();
        for t in list(&raw["actionnodelist"])? {
            object(t)?;
            let mut matches = BTreeSet::new();
            for id in identifiers(t, true) {
                if let Some(nodes) = ids.get(&id) {
                    matches.extend(nodes.iter().copied());
                }
            }
            if matches.len() != 1 {
                return Err("Missing or ambiguous widget track");
            }
            let node = *matches.first().ok_or("Missing widget track")?;
            if !seen.insert(node) {
                return Err("Duplicate widget track");
            }
            tracks.push(json!([node, frames(t, &mut duration)?]));
        }
        actions.push(json!([name,{"duration":duration,"unit":unit,"loop":visible(raw.get("loop").filter(|v|!v.is_null()),false)?,"tracks":tracks}]));
    }
    Ok(json!({"tree":tree,"nodes":nodes,"actions":actions,"width":width,"height":height}))
}
