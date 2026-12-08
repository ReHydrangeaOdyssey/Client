use reorsg_client::ui::runtime::Runtime;
use reorsg_client::ui::scene::{Scene, Transition};
use serde_json::json;
use std::collections::BTreeMap;

#[test]
fn scene_accepts_multiple_bgm_registrations_and_chooses_the_first_true_route() {
    let mut scene = json!({"version":2,"scene":"title",
        "assets":{"bgm":{"one":{"file":"./assets/audio/one.hca"}},"se":{},"background":{},"animation":{},
          "ui":{"image":{},"button":{},"toggle button":{},"window":{}}},
        "asset_order":[],"critical":[],"prefetch":[]});
    assert!(Scene::parse(&scene.to_string(), "title").is_ok());
    scene["assets"]["bgm"]["two"] = json!({"file":"./assets/audio/two.hca"});
    assert!(Scene::parse(&scene.to_string(), "title").is_ok());
    let bgm = &scene["assets"]["bgm"];
    assert_eq!(
        reorsg_client::ui::scene::select_bgm(bgm, None).unwrap(),
        json!(null)
    );
    assert_eq!(
        reorsg_client::ui::scene::select_bgm(bgm, Some("two")).unwrap(),
        "bgm.two"
    );
    assert!(reorsg_client::ui::scene::select_bgm(bgm, Some("unknown")).is_err());
    scene["assets"]["bgm"]["two"]["file"] = json!("./assets/../two.hca");
    assert!(Scene::parse(&scene.to_string(), "title").is_err());

    let transition: Transition = serde_json::from_value(json!({"mode":"conditional","routes":[
        {"condition":"first","scene":"home"},{"condition":"second","scene":"options"}
    ]}))
    .unwrap();
    let first_only = BTreeMap::from([("first".into(), true)]);
    assert_eq!(
        transition.resolve(&first_only).unwrap().as_deref(),
        Some("home")
    );
    let all_false = BTreeMap::from([("first".into(), false), ("second".into(), false)]);
    assert_eq!(transition.resolve(&all_false).unwrap(), None);
}

#[test]
fn transition_tickets_and_activation_gates_reject_repetition() {
    let mut state = Runtime::default();
    assert!(
        state
            .call(
                "setIndex",
                &json!([{"scenes":[{"scene_name":"title","scene_id":1}]},{"title":"000000000001"}])
            )
            .is_err()
    );
    state
        .call(
            "setIndex",
            &json!([{"scenes":[{"scene_name":"title","scene_id":187_957_198_079_504u64}]}]),
        )
        .unwrap();
    state.call("beginActivation", &json!([1])).unwrap();
    assert!(state.call("beginActivation", &json!([2])).is_err());
    let ticket = state
        .call("beginTransition", &json!(["title", "version", 0]))
        .unwrap();
    assert!(
        state
            .call("beginTransition", &json!(["title", "version", 0]))
            .is_err()
    );
    state.call("finishTransition", &json!([ticket])).unwrap();
    assert!(
        state
            .call("beginTransition", &json!(["title", "version", 0]))
            .is_err()
    );
    state.call("finishActivation", &json!([])).unwrap();
    assert!(state.call("beginActivation", &json!([1])).is_err());
    state.call("beginActivation", &json!([2])).unwrap();
    state.call("setJsonOwnsTransition", &json!([true])).unwrap();
    assert!(
        state
            .call("beginTransition", &json!(["title", "version", 0]))
            .is_err()
    );
    state
        .call("setJsonOwnsTransition", &json!([false]))
        .unwrap();
    let current = state
        .call("beginTransition", &json!(["title", "version", 0]))
        .unwrap();
    assert!(state.call("finishTransition", &json!([ticket])).is_err());
    assert_eq!(state.call("isPending", &json!([current])).unwrap(), true);
}
