use reorsg_client::assets::browser_policy::{dictionary, local_path, manifest, resolve};
use serde_json::json;

#[test]
fn dictionary_cannot_grant_managed_or_traversing_paths() {
    assert_eq!(dictionary(&json!({}), "png").unwrap(), json!([]));
    let entry = |path| json!({"hero.png":{"path":path,"paths":{}}});
    assert_eq!(
        dictionary(&entry("character/hero.png"), "png").unwrap(),
        json!(["character/hero.png"])
    );
    for path in [
        "../hero.png",
        "scene/hero.png",
        "assets/hero.png",
        "character/hero.jpg",
    ] {
        assert!(dictionary(&entry(path), "png").is_err());
    }
    assert!(!local_path("https://host.invalid/a"));
    assert!(!local_path("a%2fb"));
}
#[test]
fn dependency_resolution_rejects_ambiguous_neighbor_folders() {
    let paths = json!([
        "./assets/unit/textures/hero.png",
        "./assets/unit/images/hero.png"
    ]);
    assert_eq!(
        resolve(
            "hero.png",
            "./assets/unit/animation/unit.ExportJson",
            paths.as_array().unwrap()
        ),
        Err("Ambiguous animation dependency")
    );
    assert_eq!(
        resolve(
            "textures/hero.png",
            "./assets/unit/animation/unit.ExportJson",
            paths.as_array().unwrap()
        )
        .unwrap(),
        json!("./assets/unit/textures/hero.png")
    );
}
#[test]
fn distribution_plan_separates_game_files_from_managed_assets() {
    let hash = "a".repeat(64);
    let value = json!({"version":hash,"files":[{"path":"web/a.js","sha256":hash,"size_bytes":0},{"path":"assets/scene/a.json","sha256":hash,"size_bytes":2}]});
    let plan = manifest(&value).unwrap();
    assert_eq!(plan["files"][0]["parts"], json!(["game", "web", "a.js"]));
    assert_eq!(plan["files"][0]["content_type"], "text/javascript");
    assert_eq!(
        plan["files"][1]["parts"],
        json!(["assets", "scene", "a.json"])
    );
}
#[test]
fn voice_names_resolve_only_through_valid_dictionary_entries() {
    use reorsg_client::assets::browser_policy::voice_reference;
    use serde_json::json;
    let dictionary = json!({"vo_char_1001_013_hca.hca":{"path":"sound/voice/vo_char_1001_013_hca.hca","paths":{}}});
    let paths = json!(["./assets/sound/voice/vo_char_1001_013_hca.hca"]);
    assert_eq!(
        voice_reference("voice/vo_char_1001_013_hca.hca", &dictionary).unwrap(),
        paths
    );
    assert_eq!(
        voice_reference("vo_char_1001_013", &dictionary).unwrap(),
        paths
    );
    assert!(voice_reference("missing", &dictionary).is_err());
    let mut invalid = dictionary.clone();
    invalid["bad.hca"] = json!({"path":"../secret.hca","paths":{}});
    assert!(voice_reference("vo_char_1001_013", &invalid).is_err());
}
