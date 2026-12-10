use serde_json::{Value, json};

#[derive(Default)]
pub struct Input {
    pointer: Option<Value>,
}
impl Input {
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        match method {
            "pointer" => Ok(self.pointer.clone().unwrap_or(Value::Null)),
            "available" => Ok(json!(self.pointer.is_none() && a[0] == false && a[1] == 0)),
            "press" => {
                let hits = a[1].as_array().ok_or("Invalid pointer hits")?;
                let target = match hits.as_slice() {
                    [reference] => Some(reference.clone()),
                    [] if a[2] == true => Some(json!("start_game")),
                    _ => None,
                };
                if let (None, Some(reference)) = (&self.pointer, target) {
                    self.pointer = Some(json!({"id":a[0],"ref":reference}));
                    Ok(json!(true))
                } else {
                    Ok(json!(false))
                }
            }
            "matches" => Ok(json!(
                self.pointer.as_ref().is_some_and(|p| p["id"] == a[0])
            )),
            "referenceFor" => Ok(self
                .pointer
                .as_ref()
                .filter(|p| p["id"] == a[0])
                .map_or(Value::Null, |p| p["ref"].clone())),
            "release" => {
                if !self.pointer.as_ref().is_some_and(|p| p["id"] == a[0]) {
                    return Ok(Value::Null);
                }
                let pointer = self.pointer.take().unwrap_or(Value::Null);
                Ok(json!({"pointer":pointer,"valid":a[1] == false && a[2] == true && a[3] == true}))
            }
            "cancel" => Ok(self.pointer.take().unwrap_or(Value::Null)),
            _ => Err("Unknown pointer operation"),
        }
    }
}
