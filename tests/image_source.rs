use reorsg_client::assets::image_source::{dispatch, mime};
use serde_json::json;

#[test]
fn atlas_source_rejects_conflicting_storage_and_unsafe_references() {
    let source = json!({"type":"plist_sprite","plist":"./assets/a.plist","sprite":"frame"});
    assert!(dispatch("source", &json!([source])).is_ok());
    for texture in [json!(null), json!("unknown"), json!(1)] {
        let mut invalid = source.clone();
        invalid["texture"] = texture;
        assert!(dispatch("source", &json!([invalid])).is_err());
    }
    let plist = json!({"metadata":{"imageData":[1,2,3]}});
    assert_eq!(
        dispatch("atlas", &json!([plist,{"plist":"./assets/a.plist"}])).unwrap()["embedded"],
        json!([1, 2, 3])
    );
    assert!(dispatch("atlas", &json!([plist,{"texture":"external"}])).is_err());
    assert!(dispatch("select_external", &json!([[]])).is_err());
    assert!(dispatch("select_external", &json!([["a.png", "a.jpg"]])).is_err());
    assert_eq!(
        dispatch("select_external", &json!([["a.png", "a.png"]])).unwrap(),
        "a.png"
    );
    assert!(dispatch("external", &json!(["./assets/a.plist", "../b.png"])).is_err());
    assert_eq!(
        dispatch("external", &json!(["./assets/a.plist", "b.png"])).unwrap()["file"],
        "./assets/b.png"
    );
}

#[test]
fn image_signature_and_atlas_crop_must_match_source() {
    assert_eq!(
        mime("png", &[137, 80, 78, 71, 13, 10, 26, 10]),
        Ok("image/png")
    );
    assert!(mime("jpg", &[137, 80, 78, 71, 13, 10, 26, 10]).is_err());
    assert!(mime("png", &[137, 80]).is_err());
    let crop = json!({"x":4,"y":2,"sw":6,"sh":8});
    assert!(dispatch("bounds", &json!([[crop], 10, 10])).is_ok());
    assert!(dispatch("bounds", &json!([[crop], 9, 10])).is_err());
}
