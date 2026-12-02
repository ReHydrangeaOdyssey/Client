use reorsg_client::ui::visibility::evaluate;
use serde_json::json;

#[test]
fn active_toggles_control_groups_and_overrides_break_dependencies() {
    let mut input = json!({"models":{
        "toggle":{"kind":"toggle button","on":false,"data":{"events":[{"type":"show_scroll_group","group":"items"}]}},
        "item":{"kind":"image","group":"items","data":{}}
    },"groups":["items"],"overrides":{}});
    assert_eq!(
        evaluate(&input).unwrap()["groupVisibility"],
        json!([["items", false]])
    );
    input["models"]["toggle"]["on"] = json!(true);
    assert_eq!(
        evaluate(&input).unwrap()["visible"][0],
        json!(["item", true])
    );
    input["models"]["toggle"]["group"] = json!("items");
    assert_eq!(evaluate(&input), Err("Cyclic Scene visibility"));
    input["overrides"]["items"] = json!(true);
    assert!(evaluate(&input).is_ok());
}
