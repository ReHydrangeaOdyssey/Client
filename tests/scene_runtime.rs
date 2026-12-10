use reorsg_client::ui::runtime::Runtime;
use reorsg_client::ui::scene::{Scene, Transition};
use serde_json::json;
use std::collections::BTreeMap;

#[test]
fn title_removes_gameplay_buttons_and_their_scene_references() {
    let mut scene = json!({"version":2,"scene":"title","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"window":{},"toggle button":{},"button":{
            "draw":{"transition":{"mode":"normal","scene":"gacha"}},
            "sign_in":{"transition":{"mode":"normal","scene":"login"}}
        }}
    },"asset_order":["ui.button.draw","ui.button.sign_in"],
      "critical":["ui.button.draw"],"prefetch":["ui.button.draw"],
      "scroll_groups":{"menu":{"members":["ui.button.draw","ui.button.sign_in"]}}});
    let parsed = Scene::parse(&scene.to_string(), "title").unwrap();
    assert!(!parsed.assets.ui.button.contains_key("draw"));
    assert!(parsed.assets.ui.button.contains_key("sign_in"));
    assert_eq!(parsed.asset_order, ["ui.button.sign_in"]);
    assert!(parsed.critical.is_empty());
    assert!(parsed.prefetch.is_empty());
    assert_eq!(
        parsed.scroll_groups["menu"]["members"],
        json!(["ui.button.sign_in"])
    );
    scene["scene"] = json!("home");
    let parsed = Scene::parse(&scene.to_string(), "home").unwrap();
    assert!(parsed.assets.ui.button.contains_key("draw"));
}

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

#[test]
fn hidden_event_buttons_require_valid_scene_routes_before_they_are_shown() {
    let mut scene = json!({"version":2,"scene":"title","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"button":{},"window":{},"toggle button":{"parent":{
            "default":"off","events":[{"type":"show","asset":{"group":"button","name":"revealed",
                "layer":1,"data":{"transition":{"mode":"conditional","routes":[
                    {"condition":"ready","scene":"title"}
                ]}}
            }}]
        }}}
    },"asset_order":["ui.toggle button.parent"],"critical":[],"prefetch":[]});
    let mut state = Runtime::default();
    state
        .call(
            "setIndex",
            &json!([{"scenes":[{
                "scene_name":"title","scene_id":187_957_198_079_504u64
            }]}]),
        )
        .unwrap();
    assert!(Scene::parse(&scene.to_string(), "title").is_ok());
    let issue = state.call("transitionIssue", &json!([scene, []])).unwrap();
    assert_eq!(issue["reference"], "ui.button.revealed");
    assert_eq!(issue["missingCondition"], true);
    assert!(
        state
            .call("transitionIssue", &json!([scene, ["ready"]]))
            .unwrap()
            .is_null()
    );
    let routes = &mut scene["assets"]["ui"]["toggle button"]["parent"]["events"][0]["asset"]["data"]
        ["transition"]["routes"];
    routes[0]["scene"] = json!("missing");
    let parsed = Scene::parse(&scene.to_string(), "title").unwrap();
    let issue = state.transition_issue(&parsed, None).unwrap();
    assert_eq!(issue["missingScene"], true);
    assert_eq!(issue["missingCondition"], false);
    scene["assets"]["ui"]["toggle button"]["parent"]["events"][0]["asset"]["data"]["transition"] = json!({
        "mode":"conditional","routes":[{"condition":"invalid condition","scene":"title"}]
    });
    assert!(
        Scene::parse(&scene.to_string(), "title")
            .err()
            .unwrap()
            .contains("ui.button.revealed: invalid conditional route")
    );
}
