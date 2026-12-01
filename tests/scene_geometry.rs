use reorsg_client::presentation::scene_geometry::dispatch;
use serde_json::json;

#[test]
fn affine_projection_round_trips_and_singular_matrix_is_not_inverted() {
    let matrix = dispatch(
        "transform",
        &json!([{"px":13,"py":-7,"sx":2,"sy":3,"rotate":0,"flip_x":true}]),
    )
    .unwrap();
    let projected = dispatch("point", &json!([matrix, 5, 9])).unwrap();
    assert_eq!(projected, json!({"x":3.0,"y":20.0}));
    assert_eq!(
        dispatch("inversePoint", &json!([matrix, 3, 20])).unwrap(),
        json!({"x":5.0,"y":9.0})
    );
    assert_eq!(
        dispatch("inversePoint", &json!([[1, 2, 2, 4, 0, 0], 3, 20])).unwrap(),
        json!(null)
    );
}

#[test]
fn viewport_and_nine_slice_keep_authored_geometry() {
    let viewport = dispatch("viewport", &json!([720, 1280, {}])).unwrap();
    assert_eq!(viewport["top"], json!(875.0));
    assert_eq!(viewport["height"], json!(405.0));
    let geometry = dispatch("windowGeometry", &json!([
        {"width":100,"height":80},
        {"size":{"width":200,"height":160},"slice":{"left":10,"right":10,"top":20,"bottom":20},"fill":"repeat","alpha":"source"}
    ])).unwrap();
    assert_eq!(geometry["patches"].as_array().unwrap().len(), 9);
    assert_eq!(geometry["patches"][4]["repeatX"], json!(2.25));
    assert_eq!(geometry["patches"][4]["repeatY"], json!(3.0));
    assert_eq!(geometry["patches"][4]["u0"], json!(0.1));
    assert!(
        dispatch(
            "imageGeometry",
            &json!([{"width":100,"height":80},{"uv":{"u0":0.5,"v0":0,"u1":0.5,"v1":1}}])
        )
        .is_err()
    );
}
