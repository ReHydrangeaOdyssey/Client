use reorsg_client::assets::browser_policy::dispatch;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, path::Path};

const EXTENSIONS: [&str; 6] = ["exportjson", "hca", "jpg", "plist", "png", "usm"];
const AUXILIARY_EXTENSIONS: [&str; 4] = ["css", "html", "js", "json"];

fn verified_file(root: &Path, entry: &Value) -> Result<Vec<u8>, String> {
    let path = entry["path"].as_str().ok_or("Invalid manifest path")?;
    let bytes = fs::read(root.join(path.strip_prefix("./").unwrap_or(path)))
        .map_err(|error| format!("{path}: {error}"))?;
    if entry["size_bytes"].as_u64() != Some(bytes.len() as u64)
        || entry["sha256"].as_str() != Some(&format!("{:x}", Sha256::digest(&bytes)))
    {
        return Err(format!("{path}: publication_integrity_mismatch"));
    }
    Ok(bytes)
}

fn asset_key(path: &str) -> Result<String, String> {
    dispatch("assetPathKey", &json!([path]))?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Invalid asset path key".to_owned())
}

fn dictionary_paths(root: &Path) -> Result<BTreeSet<String>, String> {
    let mut paths = BTreeSet::new();
    for extension in EXTENSIONS.into_iter().chain(AUXILIARY_EXTENSIONS) {
        let path = root.join(extension).join("assets_dict.json");
        let text =
            fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        let entries = dispatch("dictionaryReleaseText", &json!([text, extension]))
            .map_err(|error| format!("{}: {error}", path.display()))?;
        if AUXILIARY_EXTENSIONS.contains(&extension) {
            continue;
        }
        for entry in entries.as_array().ok_or("Invalid dictionary path result")? {
            paths.insert(asset_key(entry.as_str().ok_or("Invalid dictionary path")?)?);
        }
    }
    Ok(paths)
}

pub(crate) fn verify(build: &Path, manifest: &Value, dictionary: &Path) -> Result<(), String> {
    let dictionary_manifest = dictionary.join("asset_dictionary_manifest.json");
    if dictionary_manifest.is_file() {
        let text = fs::read_to_string(dictionary_manifest).map_err(|error| error.to_string())?;
        let dictionary_manifest = dispatch("dictionaryManifestV1", &json!([text]))?;
        if !manifest["supported_dictionary_schema_versions"]
            .as_array()
            .is_some_and(|schemas| {
                schemas.contains(&dictionary_manifest["dictionary_schema_version"])
            })
        {
            return Err("dictionary_schema_unsupported".to_owned());
        }
        for item in dictionary_manifest["files"]
            .as_array()
            .ok_or("Invalid dictionary manifest")?
        {
            verified_file(dictionary, item)?;
        }
    }
    let paths = dictionary_paths(dictionary)?;
    let entries = manifest["files"]
        .as_array()
        .ok_or("Invalid Build manifest")?;
    for item in entries {
        let path = item["path"].as_str().ok_or("Invalid Build path")?;
        if let Some(relative) = path.strip_prefix("./assets/")
            && asset_key(relative).is_ok_and(|key| paths.contains(&key))
        {
            return Err(format!("{path}: dictionary_managed_path_conflict"));
        }
        if item["kind"] != "scene_json" {
            continue;
        }
        let name = path
            .strip_prefix("./assets/scene/")
            .and_then(|path| path.strip_suffix(".json"))
            .ok_or("Invalid Scene path")?;
        let text = String::from_utf8(verified_file(build, item)?)
            .map_err(|error| format!("{path}: {error}"))?;
        let references = dispatch("sceneDictionaryPaths", &json!([text, name]))
            .map_err(|error| format!("{path}: {error}"))?;
        for reference in references
            .as_array()
            .ok_or("Invalid Scene asset references")?
        {
            let reference = reference.as_str().ok_or("Invalid Scene asset reference")?;
            let extension = reference
                .rsplit('.')
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase();
            if EXTENSIONS.contains(&extension.as_str())
                && !reference
                    .strip_prefix("./assets/")
                    .and_then(|path| asset_key(path).ok())
                    .is_some_and(|key| paths.contains(&key))
            {
                return Err(format!(
                    "{path}: dictionary_scene_path_unavailable: {reference}"
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publication_checks_scene_paths_without_reading_user_asset_bytes() {
        let root = std::env::temp_dir().join(format!("reorsg-publication-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let scene_root = root.join("assets/scene");
        fs::create_dir_all(&scene_root).unwrap();
        let scene = json!({"version":2,"scene":"title","assets":{
            "bgm":{},"se":{},"background":{"main":{"file":"./assets/ui/title.png"}},"animation":{},
            "ui":{"image":{},"button":{},"toggle button":{},"window":{}}
        },"asset_order":[],"critical":["background.main"],"prefetch":[]})
        .to_string();
        let scene_path = scene_root.join("title.json");
        fs::write(&scene_path, &scene).unwrap();
        let manifest = json!({"files":[{"path":"./assets/scene/title.json","kind":"scene_json",
            "size_bytes":scene.len(),"sha256":format!("{:x}", Sha256::digest(scene.as_bytes()))}]});
        for extension in EXTENSIONS.into_iter().chain(AUXILIARY_EXTENSIONS) {
            let directory = root.join(extension);
            fs::create_dir(&directory).unwrap();
            fs::write(directory.join("assets_dict.json"), "{}").unwrap();
        }
        let missing = verify(&root, &manifest, &root);
        fs::write(
            root.join("png/assets_dict.json"),
            r#"{"title.png":{"path":"ui/title.png","paths":{}}}"#,
        )
        .unwrap();
        let available = verify(&root, &manifest, &root);
        for extension in EXTENSIONS.into_iter().chain(AUXILIARY_EXTENSIONS) {
            let directory = root.join(extension);
            fs::remove_file(directory.join("assets_dict.json")).unwrap();
            fs::remove_dir(directory).unwrap();
        }
        fs::remove_file(scene_path).unwrap();
        fs::remove_dir(scene_root).unwrap();
        fs::remove_dir(root.join("assets")).unwrap();
        fs::remove_dir(root).unwrap();
        assert!(
            missing
                .unwrap_err()
                .contains("dictionary_scene_path_unavailable")
        );
        assert!(available.is_ok(), "{available:?}");
    }
}
