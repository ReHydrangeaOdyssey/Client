use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source<'a> {
    schema_version: u32,
    commit_sha: &'a str,
    release_tag: Value,
}

pub fn source(value: &Value) -> Result<Value, &'static str> {
    validate_source(value)?;
    Ok(value.clone())
}

pub(crate) fn validate_source(value: &Value) -> Result<(), &'static str> {
    let record = Source::deserialize(value).map_err(|_| "Invalid game_assets_source.json")?;
    if record.schema_version != 2 || !valid_identity(record.commit_sha, &record.release_tag) {
        return Err("Invalid game_assets_source.json");
    }
    Ok(())
}

pub(crate) fn valid_identity(commit: &str, tag: &Value) -> bool {
    commit_sha(commit) && (tag.is_null() || tag.as_str().is_some_and(|value| !value.is_empty()))
}

pub fn commit_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
