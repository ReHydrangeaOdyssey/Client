use super::{PENDING_REWARD, commit, history, preflight, preflight_with_inventory, receipt};
use crate::quest::storage::{economy_inventory, pending};
use serde_json::{Value, json};

fn snapshot(state: &Value, inventory: &Value) -> Result<Value, &'static str> {
    Ok(json!({"inventory":inventory, "balances":state["balances"], "history":history(state)?}))
}

pub(in crate::quest) fn economy_snapshot(state: &Value) -> Result<Value, &'static str> {
    snapshot(state, economy_inventory(state)?)
}

pub(in crate::quest) fn inventory(state: &Value) -> Result<&Value, &'static str> {
    if pending(state)? {
        return Err(PENDING_REWARD);
    }
    economy_inventory(state)
}

pub(in crate::quest) fn receipt_snapshot(
    state: &Value,
    args: &Value,
) -> Result<Value, &'static str> {
    let inventory = economy_inventory(state)?;
    let receipt = receipt(state, &args[0])?;
    if args[1] == true {
        let mut result = snapshot(state, inventory)?;
        result["receipt"] = receipt;
        Ok(result)
    } else if receipt.is_null() {
        Ok(Value::Null)
    } else {
        Ok(json!({"inventory":inventory, "receipt":receipt}))
    }
}

pub(in crate::quest) fn inventory_quote(
    state: &Value,
    args: &Value,
) -> Result<Value, &'static str> {
    let inventory = inventory(state)?;
    let quote = if args[0].is_null() {
        Value::Null
    } else {
        preflight_with_inventory(state, args, || Ok(inventory))?
    };
    Ok(json!({"inventory":inventory, "quote":quote}))
}

pub(in crate::quest) fn commit_quoted(
    state: &mut Value,
    args: &Value,
) -> Result<Value, &'static str> {
    preflight(state, &args[0])?;
    let receipt = commit(state, &args[1])?;
    Ok(json!({"receipt":receipt, "inventory":economy_inventory(state)?}))
}
