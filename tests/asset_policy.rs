use reorsg_client::assets::browser_policy::{dictionary, local_path, manifest, resolve};
use serde_json::json;

#[test]
fn asset_operation_journal_binds_backup_and_destinations_to_the_operation() {
    use reorsg_client::assets::browser_policy::dispatch;
    let hash = "a".repeat(64);
    let mut record = json!({
        "schema_version":2, "operation_id":5, "kind":"multi_path_import", "phase":"staged",
        "entries":[
            {"destination_path":"./assets/a.png","new_sha256":hash,"new_size_bytes":2,
             "previous_existed":true,"backup_path":"./cache/temp/asset_ops/5/backup/0",
             "previous_sha256":hash},
            {"destination_path":"./assets/b.png","new_sha256":hash,"new_size_bytes":2,
             "previous_existed":false,"backup_path":null,"previous_sha256":null}
        ]
    });
    let validate = |record: &serde_json::Value, id| {
        dispatch("assetOperationJournal", &json!([record.to_string(), id]))
    };
    assert!(validate(&record, 5).is_ok());
    assert!(validate(&record, 6).is_err());
    record["entries"][0]["backup_path"] = json!("./cache/temp/asset_ops/6/backup/0");
    assert!(validate(&record, 5).is_err());
    record["entries"][0]["backup_path"] = json!("./cache/temp/asset_ops/5/backup/0");
    record["entries"][1]["destination_path"] = json!("./assets/a.png");
    assert!(validate(&record, 5).is_err());
    record["entries"][1]["destination_path"] = json!("./assets/dict/active.json");
    assert!(validate(&record, 5).is_err());
}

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
    assert!(!local_path("scene/ti\ttle.json"));
    assert!(!local_path("pkg/game.wasm\n"));
    for path in [
        "dict/sample.png",
        "asset_dictionary/sample.png",
        "quest/sample.png",
    ] {
        assert!(dictionary(&entry(path), "png").is_err());
    }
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
    let effects = json!({"fixture_hca.hca":{"path":"sound/fixture.hca","paths":{}}});
    let find = |reference| {
        reorsg_client::assets::browser_policy::dispatch(
            "effectReferenceText",
            &json!([effects.to_string(), reference]),
        )
        .unwrap()
    };
    assert_eq!(find("fixture"), json!(["./assets/sound/fixture.hca"]));
    assert_eq!(find("./assets/sound/fixture.hca"), find("fixture"));
    assert_eq!(find("./assets/elsewhere.hca"), json!([]));
    let mut invalid = dictionary.clone();
    invalid["bad.hca"] = json!({"path":"../secret.hca","paths":{}});
    assert!(voice_reference("vo_char_1001_013", &invalid).is_err());
}
#[test]
fn release_source_pins_identity_and_download_urls() {
    use reorsg_client::assets::release_source::{dictionary_asset, manifest_asset, metadata_url};
    use serde_json::json;
    let source = json!({"schema_version":1,"release_id":42,"release_tag":"synthetic"});
    assert!(
        metadata_url(&source)
            .unwrap()
            .as_str()
            .unwrap()
            .ends_with("/releases/42")
    );
    let base = "https://github.com/ReHydrangeaOdyssey/GameAssets/releases/download/synthetic";
    let manifest_url = format!("{base}/game_assets_manifest.json");
    let dictionary_url = format!("{base}/asset_dictionary_sha256.json");
    let metadata = json!({"id":42,"tag_name":"synthetic","assets":[
        {"name":"game_assets_manifest.json","browser_download_url":manifest_url},
        {"name":"asset_dictionary_sha256.json","browser_download_url":dictionary_url}
    ]});
    assert_eq!(manifest_asset(&source, &metadata).unwrap(), manifest_url);
    assert_eq!(
        dictionary_asset(&source, &metadata).unwrap(),
        dictionary_url
    );
    let mut wrong = metadata.clone();
    wrong["tag_name"] = json!("another");
    assert!(manifest_asset(&source, &wrong).is_err());
    wrong = metadata.clone();
    wrong["assets"][0]["browser_download_url"] = json!("https://untrusted.invalid/data");
    assert!(manifest_asset(&source, &wrong).is_err());
    wrong = metadata.clone();
    wrong["id"] = json!(43);
    assert!(manifest_asset(&source, &wrong).is_err());
    wrong = metadata.clone();
    wrong["assets"]
        .as_array_mut()
        .unwrap()
        .push(metadata["assets"][0].clone());
    assert!(manifest_asset(&source, &wrong).is_err());
    for invalid in [
        json!({"base_url":"https://example.invalid/","ref":"old"}),
        json!({"schema_version":1,"release_id":0,"release_tag":"tag"}),
        json!({"schema_version":1,"release_id":9007199254740992u64,"release_tag":"tag"}),
        json!({"schema_version":1,"release_id":1,"release_tag":""}),
        json!({"schema_version":1,"release_id":1,"release_tag":"tag","url":"extra"}),
    ] {
        assert!(metadata_url(&invalid).is_err());
    }
}
#[test]
fn distribution_wire_validation_rejects_duplicate_keys() {
    use reorsg_client::assets::browser_policy::dispatch;
    let hash = "a".repeat(64);
    let text = format!(
        r#"{{"version":"{hash}","files":[{{"path":"a.js","path":"b.js","size_bytes":1,"sha256":"{hash}"}}]}}"#
    );
    assert_eq!(dispatch("manifest", &json!([text])), Err("invalid_json"));
}
#[test]
fn schema_two_static_manifest_checks_build_id_and_root_paths() {
    use reorsg_client::assets::browser_policy::dispatch;
    let mut input = json!({"schema_version":2,"client_build_id":7,"files":[{
        "path":"./app.js","size_bytes":0,"sha256":"a".repeat(64),"required_for":"client"
    }]});
    let validate =
        |value: &serde_json::Value| dispatch("staticManifestV2", &json!([value.to_string()]));
    assert_eq!(validate(&input).unwrap()["client_build_id"], 7);
    input["client_build_id"] = json!(1u64 << 48);
    assert!(validate(&input).is_err());
    input["client_build_id"] = json!(7);
    input["files"][0]["path"] = json!("./../app.js");
    assert!(validate(&input).is_err());
    input["files"][0]["path"] = json!("./app.js");
    input["files"][0]["required_for"] = json!("quest");
    assert!(validate(&input).is_err());
}
#[test]
fn dictionary_digest_list_covers_exactly_the_six_expected_paths() {
    use reorsg_client::assets::browser_policy::dispatch;
    let mut files: Vec<_> = ["png", "jpg", "hca", "usm", "plist", "exportjson"]
        .into_iter()
        .map(|ext| json!({"path":format!("{ext}/assets_dict.json"),"sha256":"a".repeat(64)}))
        .collect();
    let validate = |files: &[serde_json::Value]| {
        dispatch(
            "dictionaryDigests",
            &json!([json!({"files":files}).to_string()]),
        )
    };
    assert_eq!(validate(&files).unwrap()["png"], "a".repeat(64));
    assert!(validate(&files[..5]).is_err());
    files[5] = files[0].clone();
    assert!(validate(&files).is_err());
    files[5]["path"] = json!("../exportjson/assets_dict.json");
    assert!(validate(&files).is_err());
}
#[test]
fn raw_dictionary_validation_rejects_duplicate_paths_before_resolution() {
    use reorsg_client::assets::browser_policy::dispatch;
    let duplicate = r#"{"sample.png":{"path":"one.png","path":"two.png","paths":{}}}"#;
    assert!(dispatch("dictionaryText", &json!([duplicate, "png"])).is_err());
    assert!(dispatch("dictionaryText", &json!(["{}", "png"])).is_ok());
    let colliding_names = json!({
        "Sample.PNG": {"path":"one.png","paths":{}},
        "sample.png": {"path":"two.png","paths":{}},
    });
    assert!(dispatch("dictionary", &json!([colliding_names, "png"])).is_err());
    let colliding_paths = json!({
        "one.png": {"path":"Art/WORK.PNG","paths":{}},
        "two.png": {"path":"Art/work.png","paths":{}},
    });
    assert!(dispatch("dictionary", &json!([colliding_paths, "png"])).is_err());
    assert_eq!(
        dispatch("assetPathKey", &json!(["Art/WORK.PNG"])).unwrap(),
        "Art/work.png"
    );
}

#[test]
fn import_resolves_all_paths_of_the_matching_or_explicitly_selected_group() {
    use reorsg_client::assets::browser_policy::dispatch;
    let source_hash = "a".repeat(64);
    let custom_hash = "b".repeat(64);
    let paths = json!(["backdrop/sample.png", "portrait/sample.png"]);
    let text = json!({
        "sample.png": {"path":"","paths":{(source_hash.clone()):paths}},
        "single.png": {"path":"single.png","paths":{},"sha256":source_hash},
    })
    .to_string();
    let plan = |name: &str, size, hash: &str, selection: Option<&str>| {
        dispatch(
            "dictionaryImportPlan",
            &json!([text, name, size, hash, selection]),
        )
    };
    assert_eq!(
        plan("sample.png", 0, "", None).unwrap()["reason"],
        "empty_file"
    );
    assert_eq!(
        plan("SAMPLE.PNG", 1, &custom_hash, None).unwrap()["status"],
        "selection_required"
    );
    assert_eq!(
        plan("sample.png", 1, &custom_hash, None).unwrap()["status"],
        "selection_required"
    );
    assert_eq!(
        plan("sample.png", 1, &source_hash, None).unwrap()["paths"],
        paths
    );
    assert_eq!(
        plan("sample.png", 1, &custom_hash, Some(&source_hash)).unwrap()["paths"],
        paths
    );
    assert!(plan("sample.png", 1, &custom_hash, Some(&custom_hash)).is_err());
    assert_eq!(
        plan("single.png", 1, &custom_hash, None).unwrap()["paths"],
        json!(["single.png"])
    );
}
