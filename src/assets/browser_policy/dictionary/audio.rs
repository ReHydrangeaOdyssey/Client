use super::{asset_path_key, dictionary_name_key, dictionary_paths, entry_paths};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub struct AudioDictionary {
    paths: Vec<String>,
    names: BTreeMap<String, Vec<usize>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AudioReferenceKind {
    Voice,
    Effect,
}

impl AudioReferenceKind {
    pub fn from_voice(voice: bool) -> Self {
        if voice { Self::Voice } else { Self::Effect }
    }
}

impl AudioDictionary {
    pub fn new(text: &str) -> Result<Self, &'static str> {
        let data =
            crate::serialization::json::parse(text).map_err(|_| "Invalid AssetDictionary JSON")?;
        Self::from_value(&data)
    }

    pub(super) fn from_value(data: &Value) -> Result<Self, &'static str> {
        let paths: Vec<_> = dictionary_paths(data, "hca")?.into_iter().collect();
        let entries = data.as_object().ok_or("Invalid audio dictionary")?;
        let mut names = BTreeMap::new();
        for (name, entry) in entries {
            let indexes = entry_paths(entry)?
                .into_iter()
                .map(|path| {
                    paths
                        .binary_search(&path)
                        .map_err(|_| "Invalid AssetDictionary entry")
                })
                .collect::<Result<Vec<_>, _>>()?;
            names.insert(dictionary_name_key(name).into_owned(), indexes);
        }
        Ok(Self {
            paths: paths.into_iter().map(str::to_owned).collect(),
            names,
        })
    }

    pub fn paths(&self) -> &[String] {
        &self.paths
    }

    pub fn resolve(
        &self,
        reference: &str,
        kind: AudioReferenceKind,
    ) -> Result<Vec<String>, &'static str> {
        let voice = kind == AudioReferenceKind::Voice;
        let mut matches = BTreeSet::new();
        if !voice && let Some(path) = reference.strip_prefix("./assets/") {
            let key = asset_path_key(path);
            if let Some(index) = self
                .paths
                .iter()
                .position(|path| asset_path_key(path) == key)
            {
                matches.insert(index);
            }
        }
        let name = dictionary_name_key(reference);
        let logical = format!("{name}_hca.hca");
        let prefixed = voice
            .then(|| reference.strip_prefix("voice/"))
            .flatten()
            .map(dictionary_name_key);
        for key in [
            Some(name.as_ref()),
            Some(logical.as_str()),
            prefixed.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(indexes) = self.names.get(key) {
                matches.extend(indexes);
            }
        }
        if matches.is_empty() && voice {
            return Err("Voice reference is missing");
        }
        Ok(matches
            .into_iter()
            .map(|index| format!("./assets/{}", self.paths[index]))
            .collect())
    }
}
