use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    schema_version: u32,
    commit_sha: String,
    release_tag: Value,
}

pub fn source(value: &Value) -> Result<Value, &'static str> {
    let record: Source =
        serde_json::from_value(value.clone()).map_err(|_| "Invalid game_assets_source.json")?;
    if record.schema_version != 2
        || !commit_sha(&record.commit_sha)
        || (!record.release_tag.is_null() && record.release_tag.as_str().is_none_or(str::is_empty))
    {
        return Err("Invalid game_assets_source.json");
    }
    Ok(value.clone())
}

pub fn commit_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
