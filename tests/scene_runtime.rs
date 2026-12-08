use reorsg_client::ui::runtime::Runtime;
use serde_json::json;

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
