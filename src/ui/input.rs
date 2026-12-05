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
                if self.pointer.is_none() && hits.len() == 1 {
                    self.pointer = Some(json!({"id":a[0],"ref":hits[0]}));
                    Ok(json!(true))
                } else {
                    Ok(json!(false))
                }
            }
            "matches" => Ok(json!(
                self.pointer.as_ref().is_some_and(|p| p["id"] == a[0])
            )),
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
