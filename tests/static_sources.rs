use reorsg_client::assets::static_sources::StaticSources;

#[test]
fn static_sources_reject_malformed_json_and_missing_scene_files() {
    let mut sources = StaticSources::default();
    assert_eq!(
        sources.insert("broken.json", b"{")["error"],
        "invalid_json_or_encoding"
    );
    let mut sources = StaticSources::default();
    sources.insert("runtime_config.json", br#"{"entry_scene":"title"}"#);
    sources.insert(
        "assets/scene/scene_index.json",
        br#"{"scenes":[{"scene_name":"title","scene_id":1}]}"#,
    );
    assert_eq!(sources.finish()["error"], "unresolved_scene");
}

#[test]
fn empty_static_scene_set_requires_explicit_null_entry() {
    let mut sources = StaticSources::default();
    sources.insert("runtime_config.json", br#"{}"#);
    sources.insert("assets/scene/scene_index.json", br#"{"scenes":[]}"#);
    assert_eq!(sources.finish()["ok"], false);
    sources.insert("runtime_config.json", b"\xef\xbb\xbf{\"entry_scene\":null}");
    assert_eq!(sources.finish()["ok"], true);
}
