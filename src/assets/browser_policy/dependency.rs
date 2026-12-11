use super::{asset_path_key, local_path};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Included, Unbounded};

fn dependency_search_folders(base: &str, paths: &BTreeSet<&str>) -> BTreeSet<String> {
    let directory = &base[..base.rfind('/').map_or(0, |i| i + 1)];
    let mut folders = BTreeSet::from([directory.to_owned()]);
    let children = |root: &str, folders: &mut BTreeSet<String>| {
        // A shared prefix occupies a contiguous range in the path index.
        for path in paths.range::<str, _>((Included(root), Unbounded)) {
            let Some(rest) = path.strip_prefix(root) else {
                break;
            };
            if let Some(slash) = rest.find('/') {
                folders.insert(format!("{root}{}", &rest[..slash + 1]));
            }
        }
    };
    children(directory, &mut folders);
    if let Some((parent, leaf)) = directory.trim_end_matches('/').rsplit_once('/')
        && parent.contains('/')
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
        .iter()
        .any(|name| name.eq_ignore_ascii_case(leaf))
    {
        let parent = format!("{parent}/");
        folders.insert(parent.clone());
        children(&parent, &mut folders);
    }
    folders
}

pub fn resolve(reference: &str, base: &str, paths: &[Value]) -> Result<Value, &'static str> {
    let reference = checked_reference(reference)?;
    let paths = paths
        .iter()
        .map(|p| p.as_str().ok_or("Invalid dependency path"))
        .collect::<Result<BTreeSet<_>, _>>()?;
    DependencyResolver::new(base, paths)?.resolve_checked(&reference)
}

fn checked_reference(reference: &str) -> Result<String, &'static str> {
    let reference = reference.replace('\\', "/");
    if !local_path(&reference) || reference.chars().any(char::is_control) {
        return Err("Unsafe dependency reference");
    }
    Ok(reference)
}

pub(crate) struct DependencyResolver {
    canonical: BTreeMap<String, String>,
    folders: BTreeSet<String>,
}

impl DependencyResolver {
    pub(crate) fn new(base: &str, paths: BTreeSet<&str>) -> Result<Self, &'static str> {
        let mut canonical = BTreeMap::new();
        for path in &paths {
            if canonical
                .insert(asset_path_key(path).into_owned(), (*path).to_owned())
                .is_some()
            {
                return Err("Ambiguous animation dependency");
            }
        }
        Ok(Self {
            canonical,
            folders: dependency_search_folders(base, &paths),
        })
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn lookup(
        resolver: &Result<Self, &'static str>,
        reference: &str,
    ) -> Result<Value, &'static str> {
        let reference = checked_reference(reference)?;
        resolver
            .as_ref()
            .map_err(|error| *error)?
            .resolve_checked(&reference)
    }

    fn resolve_checked(&self, reference: &str) -> Result<Value, &'static str> {
        for part in [reference, reference.rsplit('/').next().unwrap_or_default()] {
            let mut matches = self.folders.iter().filter_map(|folder| {
                self.canonical
                    .get(asset_path_key(&format!("{folder}{part}")).as_ref())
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
}
