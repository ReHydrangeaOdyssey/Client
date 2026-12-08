use super::{asset_path_key, local_path};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn dependency_search_folders(base: &str, paths: &BTreeSet<&str>) -> BTreeSet<String> {
    let directory = &base[..base.rfind('/').map_or(0, |i| i + 1)];
    let mut folders = BTreeSet::from([directory.to_owned()]);
    let children = |root: &str, folders: &mut BTreeSet<String>| {
        for path in paths {
            if let Some(rest) = path.strip_prefix(root)
                && let Some(slash) = rest.find('/')
            {
                folders.insert(format!("{root}{}", &rest[..slash + 1]));
            }
        }
    };
    children(directory, &mut folders);
    let parts: Vec<&str> = directory.trim_end_matches('/').split('/').collect();
    if parts.len() > 2
        && [
            "export",
            "exportjson",
            "json",
            "armature",
            "armatures",
            "animation",
            "animations",
            "res",
            "resources",
            "texture",
            "textures",
            "atlas",
            "atlases",
            "image",
            "images",
            "sprites",
            "assets",
        ]
        .contains(&parts.last().unwrap_or(&"").to_ascii_lowercase().as_str())
    {
        let parent = format!("{}/", parts[..parts.len() - 1].join("/"));
        folders.insert(parent.clone());
        children(&parent, &mut folders);
    }
    folders
}

pub fn resolve(reference: &str, base: &str, paths: &[Value]) -> Result<Value, &'static str> {
    let reference = reference.replace('\\', "/");
    if !local_path(&reference) || reference.chars().any(char::is_control) {
        return Err("Unsafe dependency reference");
    }
    let paths: BTreeSet<&str> = paths
        .iter()
        .map(|p| p.as_str().ok_or("Invalid dependency path"))
        .collect::<Result<_, _>>()?;
    let mut canonical = BTreeMap::new();
    for path in &paths {
        if canonical.insert(asset_path_key(path), *path).is_some() {
            return Err("Ambiguous animation dependency");
        }
    }
    let folders = dependency_search_folders(base, &paths);
    for part in [
        reference.as_str(),
        reference.rsplit('/').next().unwrap_or_default(),
    ] {
        let mut matches = folders.iter().filter_map(|folder| {
            canonical
                .get(asset_path_key(&format!("{folder}{part}")).as_ref())
                .copied()
        });
        if let Some(path) = matches.next() {
            if matches.next().is_some() {
                return Err("Ambiguous animation dependency");
            }
            return Ok(json!(path));
        }
    }
    Ok(Value::Null)
}
