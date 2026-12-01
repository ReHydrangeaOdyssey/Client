use reorsg_client::presentation::{
    animation::{easing, multiply},
    animation_source::parse,
};

#[test]
fn affine_composition_and_easing_preserve_endpoints() {
    assert_eq!(
        multiply(
            [2.0, 0.0, 0.0, 3.0, 10.0, 20.0],
            [1.0, 0.0, 0.0, 1.0, 5.0, 7.0]
        ),
        [2.0, 0.0, 0.0, 3.0, 20.0, 41.0]
    );
    for code in 1..=12 {
        assert!(easing(f64::from(code), 0.0).abs() < 1e-12);
        assert!((easing(f64::from(code), 1.0) - 1.0).abs() < 1e-12);
    }
    assert_eq!(easing(4.0, 0.5), 0.25);
}

#[test]
fn invalid_bone_graph_is_rejected_before_evaluation() {
    assert!(
        parse(br#"{"armature_data":[{"name":"a","bone_data":[{"name":"b","parent":"b"}]}]}"#)
            .is_err()
    );
    let model = parse(
        br#"{"armature_data":[{"name":"a","bone_data":[{"name":"b","parent":"c"},{"name":"c"}]}]}"#,
    )
    .unwrap();
    assert_eq!(model["armatures"][0]["order"], serde_json::json!([1, 0]));
}
