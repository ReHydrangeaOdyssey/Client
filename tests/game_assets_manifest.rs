use reorsg_client::assets::game_assets::manifest;
use serde_json::json;

fn entry(kind: &str, path: &str) -> String {
    json!({"schema_version":1,"files":[{"kind":kind,"path":path,"size_bytes":1,"sha256":"a".repeat(64)}]}).to_string()
}

#[test]
fn numeric_masters_require_kind_directories() {
    for kind in ["character", "skill", "ability", "tactics"] {
        let name = format!("{kind}_csv");
        assert!(
            manifest(&entry(
                &name,
                &format!("./assets/data/{kind}/{kind}_master.csv")
            ))
            .is_ok()
        );
        assert!(manifest(&entry(&name, &format!("./assets/data/{kind}_master.csv"))).is_err());
        assert!(manifest(&entry(&name, "./assets/data/other.csv")).is_err());
    }
    assert!(
        manifest(&entry(
            "formation_csv",
            "./assets/data/formation/formation.csv"
        ))
        .is_ok()
    );
    assert!(manifest(&entry("formation_csv", "./assets/formation/formation.csv")).is_err());
    assert!(manifest(&entry("offline_item_csv", "./assets/data/items.csv")).is_ok());
    assert!(manifest(&entry("enemy_json", "./assets/enemies.json")).is_err());
}
