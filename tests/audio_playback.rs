use reorsg_client::audio::playback::Mixer;
use serde_json::json;

#[test]
fn transition_invalidates_effects_but_keeps_background_music() {
    let mut mixer = Mixer::default();
    let bgm = mixer.call("begin", &json!(["bgm", "music", true])).unwrap();
    let se = mixer.call("begin", &json!(["se", "effect", true])).unwrap();
    assert_eq!(
        mixer.call("transition", &json!([])).unwrap(),
        json!([se["id"]])
    );
    assert_eq!(
        mixer
            .call("current", &json!([se["id"], se["epoch"]]))
            .unwrap(),
        false
    );
    assert_eq!(
        mixer
            .call("current", &json!([bgm["id"], bgm["epoch"]]))
            .unwrap(),
        true
    );
}

#[test]
fn stopped_effect_releases_capacity_and_pending_music_can_resume() {
    let mut mixer = Mixer::default();
    let first = mixer.call("begin", &json!(["se", "effect", true])).unwrap();
    for _ in 1..5 {
        mixer.call("begin", &json!(["se", "effect", true])).unwrap();
    }
    assert_eq!(
        mixer.call("begin", &json!(["se", "effect", true])).unwrap()["dropped"],
        true
    );
    mixer.call("stop", &json!([first["id"]])).unwrap();
    assert!(mixer.call("begin", &json!(["se", "effect", true])).unwrap()["id"].is_u64());
    assert_eq!(
        mixer
            .call("begin", &json!(["bgm", "music", false]))
            .unwrap()["pending"],
        true
    );
    assert_eq!(
        mixer
            .call("begin", &json!(["bgm", "music", false]))
            .unwrap()["duplicate"],
        true
    );
    mixer.call("clearPending", &json!([])).unwrap();
    assert!(mixer.call("begin", &json!(["bgm", "music", true])).unwrap()["id"].is_u64());
}
