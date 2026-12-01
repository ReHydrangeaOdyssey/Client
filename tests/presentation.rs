use reorsg_client::presentation::{geometry, quest::QuestPresentation};
use serde_json::json;

#[test]
fn projection_and_hit_radius_keep_boundary_rules() {
    let world = json!({"x":-288.0,"y":4.0});
    let origin = json!({"x":0.0,"y":0.0});
    let size = json!({"width":1280.0,"height":720.0});
    let camera = json!({"x":300.0,"y":-50.0,"scale":1.5});
    let projected =
        geometry::dispatch("fieldPosition", &json!([world, origin, size, camera])).unwrap();
    assert_eq!(projected, json!({"x":508.0,"y":316.0}));
    assert_eq!(
        geometry::dispatch("fieldPointer", &json!([projected, origin, size, camera])).unwrap(),
        world
    );
    assert_eq!(
        geometry::body_hit(&json!({"x":96.0,"y":0.0}), &origin, &origin).unwrap(),
        json!(9216.0)
    );
    assert_eq!(
        geometry::dispatch(
            "nearestFace",
            &json!([origin,[{"id":1,"position":{"x":120.0,"y":0.0}}]])
        )
        .unwrap(),
        json!(null)
    );
}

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
