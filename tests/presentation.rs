use reorsg_client::presentation::quest::QuestPresentation;
use serde_json::json;

#[test]
fn foreground_clock_scales_jump_and_clear_keeps_request_generation() {
    let mut view = QuestPresentation::default();
    view.call("addCharacter", &json!([1,{"x":0.0,"y":0.0}]))
        .unwrap();
    view.call("advance", &json!([0])).unwrap();
    view.call("changeSpeed", &json!([0, 2])).unwrap();
    view.call("beginRequest", &json!([1, 1])).unwrap();
    view.call("jump", &json!([1,1,{"x":100.0,"y":0.0}]))
        .unwrap();
    view.call("advance", &json!([50])).unwrap();
    let character = view.call("character", &json!([1])).unwrap();
    assert_eq!(character["current"], json!({"x":50.0,"y":120.0}));
    assert!(view.call("advance", &json!([49])).is_err());
    view.call("setForeground", &json!([false])).unwrap();
    view.call("clear", &json!([])).unwrap();
    view.call("addCharacter", &json!([1,{"x":0.0,"y":0.0}]))
        .unwrap();
    assert!(view.call("beginRequest", &json!([1, 1])).is_err());
}
