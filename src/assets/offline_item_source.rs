use crate::quest::data::OfflineItem;
use std::collections::BTreeMap;

pub(super) const HEADER: [&str; 3] = ["ID", "Name", "Description"];

pub fn known_name(id: u32) -> Option<&'static str> {
    match id {
        1 => Some("聖王石"),
        2 => Some("ゴールド"),
        3 => Some("騎士ポイント"),
        4 => Some("騎士メダル"),
        _ => None,
    }
}

pub fn parse(text: &str) -> Result<BTreeMap<String, OfflineItem>, String> {
    let mut result = BTreeMap::new();
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    for [id, name, description] in crate::serialization::csv::records(text, HEADER)? {
        let value = crate::serialization::json::canonical_u32(&id)?;
        if value == 0 {
            return Err("invalid_offline_item: zero ID".into());
        }
        let expected = known_name(value);
        if expected.is_some_and(|expected| name != expected) {
            return Err("invalid_offline_item: known item name mismatch".into());
        }
        if result
            .insert(id, OfflineItem { name, description })
            .is_some()
        {
            return Err("invalid_offline_item: duplicate ID".into());
        }
    }
    if result.is_empty() {
        return Err("invalid_offline_item: empty CSV".into());
    }
    Ok(result)
}
