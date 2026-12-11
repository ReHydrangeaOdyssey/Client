use serde_json::{Value, json};

struct PressedPointer {
    id: Value,
    reference: Value,
}

impl PressedPointer {
    fn snapshot(&self) -> Value {
        json!({"id": self.id, "ref": self.reference})
    }
}

#[derive(Default)]
pub struct Input {
    pointer: Option<PressedPointer>,
}
impl Input {
    fn owner(&self, id: &Value) -> Option<&PressedPointer> {
        self.pointer.as_ref().filter(|pointer| &pointer.id == id)
    }

    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        match method {
            "pointer" => Ok(self
                .pointer
                .as_ref()
                .map_or(Value::Null, PressedPointer::snapshot)),
            "available" => Ok(json!(self.pointer.is_none() && a[0] == false && a[1] == 0)),
            "press" => {
                let hits = a[1].as_array().ok_or("Invalid pointer hits")?;
                let target = match hits.as_slice() {
                    [reference] => Some(reference.clone()),
                    [] if a[2] == true => Some(json!("start_game")),
                    _ => None,
                };
                if let (None, Some(reference)) = (&self.pointer, target) {
                    self.pointer = Some(PressedPointer {
                        id: a[0].clone(),
                        reference,
                    });
                    Ok(json!(true))
                } else {
                    Ok(json!(false))
                }
            }
            "matches" => Ok(json!(self.owner(&a[0]).is_some())),
            "referenceFor" => Ok(self
                .owner(&a[0])
                .map_or(Value::Null, |pointer| pointer.reference.clone())),
            "release" => {
                if self.owner(&a[0]).is_none() {
                    return Ok(Value::Null);
                }
                let pointer = self.take_pointer();
                Ok(json!({"pointer":pointer,"valid":a[1] == false && a[2] == true && a[3] == true}))
            }
            "cancel" => Ok(self.take_pointer()),
            _ => Err("Unknown pointer operation"),
        }
    }

    fn take_pointer(&mut self) -> Value {
        self.pointer
            .take()
            .map_or(Value::Null, |pointer| pointer.snapshot())
    }
}
