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
    let viewport = dispatch("viewport", &json!([720, 1280, {"top":30,"bottom":10}])).unwrap();
    assert_eq!(viewport["top"], json!(447.5));
    assert_eq!(viewport["cy"], json!(650.0));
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

#[test]
fn scaled_window_reflows_patches_and_uses_the_same_extent_for_hit_testing() {
    use reorsg_client::presentation::render;
    let data = json!({"px":0,"py":0,"sx":2,"sy":0.5,"rotate":0,
        "size":{"width":200,"height":160},"slice":{"left":10,"right":10,"top":20,"bottom":20},
        "fill":"stretch","alpha":"source"});
    let geometry = dispatch("windowGeometry", &json!([{"width":100,"height":80},data])).unwrap();
    let matrix = dispatch("windowTransform", &json!([data])).unwrap();
    assert_eq!(matrix, json!([1.0, 0.0, -0.0, 1.0, 0.0, 0.0]));
    assert_eq!(geometry["width"], 400.0);
    assert_eq!(geometry["height"], 80.0);
    assert_eq!(geometry["patches"][0]["width"], 10.0);
    assert_eq!(geometry["patches"][0]["height"], 20.0);
    let node = json!({"matrix":matrix,"geometry":geometry});
    let view = dispatch("viewport", &json!([1280, 720, {}])).unwrap();
    let origin = json!({"left":0,"top":0});
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 773, 386])).unwrap(),
        true
    );
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 774, 386])).unwrap(),
        false
    );
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 773, 387])).unwrap(),
        false
    );
}
