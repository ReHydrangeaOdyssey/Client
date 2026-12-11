use super::Outcome;
use crate::serialization::value::number;
use serde_json::{Value, json};

pub(super) fn batch(values: &Value) -> Outcome {
    let batch = values.as_array().ok_or("Invalid animation geometry")?;
    Ok(json!(
        batch.iter().map(geometry).collect::<Result<Vec<_>, _>>()?
    ))
}

pub(super) fn geometry(a: &Value) -> Outcome {
    let num = |v: &Value| number(v).ok_or("Invalid animation geometry");
    let width = num(&a[1])?;
    let height = num(&a[2])?;
    // Centered quad translation = ((0.5 - pivot_x) * width, (0.5 - pivot_y) * height).
    let offset = json!([
        1,
        0,
        0,
        1,
        (0.5 - num(&a[3])?) * width,
        (0.5 - num(&a[4])?) * height
    ]);
    let matrix = super::animation::dispatch("multiply", &json!([a[0], offset]))?;
    let mut geometry = super::scene_geometry::dispatch(
        "imageGeometry",
        &json!([{"width":width,"height":height},{}]),
    )?;
    let fraction = num(&a[5])?;
    for patch in geometry["patches"]
        .as_array_mut()
        .ok_or("Invalid animation geometry")?
    {
        // Loading-bar UV extent = full texture U extent * visible fraction.
        patch["u1"] = json!(num(&patch["u1"])? * fraction);
    }
    Ok(json!({"matrix":matrix,"geometry":geometry}))
}
