use serde_json::{Value, json};

pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    match method {
        "select_external" => {
            let candidates: std::collections::BTreeSet<&str> = a[0]
                .as_array()
                .ok_or("Invalid atlas candidates")?
                .iter()
                .map(|v| v.as_str().ok_or("Invalid atlas candidate"))
                .collect::<Result<_, _>>()?;
            if candidates.len() != 1 {
                return Err("External atlas reference is unresolved or ambiguous");
            }
            Ok(json!(candidates.first()))
        }
        "atlas" => {
            let embedded = [&a[0]["metadata"], &a[0]].into_iter().find_map(|v| {
                ["textureImageData", "textureData", "imageData"]
                    .into_iter()
                    .find_map(|key| v.get(key))
            });
            let source = &a[1];
            if source["texture"] == "embedded"
                || (source.get("texture").is_none() && embedded.is_some())
            {
                return Ok(json!({"embedded":embedded.ok_or("Embedded atlas image missing")?}));
            }
            if embedded.is_some() {
                return Err("Atlas storage disagrees with explicit external source");
            }
            let file = source["plist"].as_str().ok_or("Invalid plist source")?;
            let basename = file.rsplit('/').next().unwrap_or(file);
            let stem = basename
                .rsplit_once('.')
                .filter(|(_, extension)| extension.eq_ignore_ascii_case("plist"))
                .map_or(basename, |(stem, _)| stem);
            let mut names: Vec<_> = [
                source.get("image"),
                a[0]["metadata"].get("realTextureFileName"),
                a[0]["metadata"].get("textureFileName"),
            ]
            .into_iter()
            .flatten()
            .cloned()
            .collect();
            names.extend([json!(format!("{stem}.png")), json!(format!("{stem}.jpg"))]);
            Ok(json!({"names":names}))
        }
        "external" => {
            let name = a[1]
                .as_str()
                .filter(|s| super::browser_policy::local_path(s))
                .ok_or("Unsafe external atlas reference")?;
            let extension = name.rsplit('.').next().unwrap_or(name).to_ascii_lowercase();
            if !["png", "jpg"].contains(&extension.as_str()) {
                return Err("Unsupported external atlas image format");
            }
            let file = a[0].as_str().ok_or("Invalid plist source")?;
            let directory = file.rfind('/').map_or("", |index| &file[..=index]);
            Ok(json!({"file":format!("{directory}{name}"),"extension":extension}))
        }
        "bounds" => {
            let number = |v: &Value| {
                v.as_f64()
                    .filter(|v| v.is_finite())
                    .ok_or("Invalid atlas bounds")
            };
            let width = number(&a[1])?;
            let height = number(&a[2])?;
            for g in a[0].as_array().ok_or("Invalid atlas bounds")? {
                // Crop end coordinates = crop origin + stored extent on each axis.
                if number(&g["x"])? + number(&g["sw"])? > width
                    || number(&g["y"])? + number(&g["sh"])? > height
                {
                    return Err("Atlas crop exceeds image");
                }
            }
            Ok(Value::Null)
        }
        "source" => {
            if a[0]["type"] != "plist_sprite"
                || !a[0]["sprite"].is_string()
                || a[0].get("texture").is_some_and(|texture| {
                    ![json!("embedded"), json!("external")].contains(texture)
                })
            {
                return Err("Invalid plist source");
            }
            Ok(Value::Null)
        }
        _ => Err("Unknown image source operation"),
    }
}

pub fn mime(extension: &str, bytes: &[u8]) -> Result<&'static str, &'static str> {
    match extension {
        "png" if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) => Ok("image/png"),
        "jpg" if bytes.starts_with(&[255, 216, 255]) => Ok("image/jpeg"),
        _ => Err("Invalid PNG/JPG signature"),
    }
}
