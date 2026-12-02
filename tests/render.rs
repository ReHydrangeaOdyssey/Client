use reorsg_client::presentation::render::dispatch;
use serde_json::json;

fn view() -> serde_json::Value {
    json!({"scale":1,"cx":640,"cy":360,"left":0,"top":0,"width":1280,"height":720})
}
#[test]
fn renderer_emits_two_triangles_and_inverts_hit_coordinates() {
    let node = json!({"matrix":[1,0,0,1,0,0],"geometry":{"width":100,"height":80,"patches":[{"x":0,"y":0,"width":100,"height":80,"u0":0,"v0":0,"u1":1,"v1":1}]}});
    let plan = dispatch(
        "draw",
        &json!([node,view(),{"width":1280,"height":720},2560]),
    )
    .unwrap();
    assert_eq!(plan["scissor"], json!([0.0, 0.0, 2560.0, 1440.0]));
    let vertices = plan["patches"][0]["vertices"].as_array().unwrap();
    assert_eq!(vertices.len(), 24);
    assert_eq!(vertices[0], json!(-0.078125));
    assert_eq!(
        dispatch("hit", &json!([node,view(),{"left":10,"top":20},700,380])).unwrap(),
        json!(true)
    );
    assert_eq!(
        dispatch("hit", &json!([node,view(),{"left":10,"top":20},700.1,380])).unwrap(),
        json!(false)
    );
}
#[test]
fn wheel_requires_one_visible_group() {
    let group = json!({"px":0,"py":0,"width":100,"height":100,"x":3,"y":4});
    let input = json!([view(),{"left":0,"top":0},640,360,10,20,[["a",group]],{"a":true}]);
    assert_eq!(
        dispatch("wheel", &input).unwrap(),
        json!({"name":"a","x":13.0,"y":24.0})
    );
    let mut ambiguous = input;
    ambiguous[6] = json!([["a", group], ["b", group]]);
    ambiguous[7]["b"] = json!(true);
    assert!(dispatch("wheel", &ambiguous).unwrap().is_null());
}
