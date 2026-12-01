use std::{collections::BTreeSet, path::Path};
use serde_json::{json, Value};
use crate::{canvas_layout, state_files::{self as files, id, strings, Result}};

fn path(root: &Path) -> Result<std::path::PathBuf> {
    let current = files::state_path(root, "board-layout.json")?;
    let legacy = files::state_path(root, "layout.json")?;
    Ok(if !current.exists() && legacy.exists() { legacy } else { current })
}

pub(crate) fn normalize(raw: &Value) -> Value {
    let mut output = json!({"order":strings(&raw["order"]),"parents":{}});
    if let Some(parents) = raw["parents"].as_object() {
        for (child, values) in parents {
            if id(child).is_err() { continue; }
            let mut seen = BTreeSet::new();
            let list: Vec<_> = strings(values).into_iter().filter(|parent| {
                id(parent).is_ok() && !child.eq_ignore_ascii_case(parent) && seen.insert(parent.to_ascii_lowercase())
            }).collect();
            output["parents"][child] = json!(list);
        }
    }
    if let Some(positions) = raw["positions"].as_object() {
        for (task, point) in positions {
            if id(task).is_err() { continue; }
            if let (Some(x), Some(y)) = (point["x"].as_f64(), point["y"].as_f64()) {
                output["positions"][task] = json!({"x":(x+0.5).floor(),"y":(y+0.5).floor()});
            }
        }
    }
    if matches!(raw["layoutMode"].as_str(),Some("serpentine"|"fan"|"layered"|"freeform")) {
        output["layoutMode"] = raw["layoutMode"].clone();
    }
    output
}

pub(crate) fn load(root: &Path) -> Result<Value> {
    Ok(normalize(&files::optional_json(&path(root)?,json!({}))?))
}

pub(crate) fn save(root: &Path, raw: &Value) -> Result<Value> {
    let mut layout = normalize(raw);
    canvas_layout::acyclic(&layout["parents"])?;
    layout["updatedAt"] = json!(files::now());
    files::write_json(&path(root)?,&layout)?;
    Ok(layout)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guards_cycles_and_round_trips_positions() {
        let dir = tempfile::tempdir().unwrap();
        assert!(save(dir.path(),&json!({"parents":{"a":["b"],"b":["a"]}})).is_err());
        save(dir.path(),&json!({"order":["a"],"positions":{"a":{"x":2.6,"y":3.4}},"layoutMode":"freeform"})).unwrap();
        assert_eq!(load(dir.path()).unwrap()["positions"]["a"],json!({"x":3.,"y":3.}));
    }
}
