use std::collections::BTreeSet;
use serde_json::{json, Value};
use crate::{state_files::strings, task_graph};

pub(crate) fn acyclic(parents: &Value) -> crate::state_files::Result<()> {
    let mut nodes = BTreeSet::new();
    if let Some(map) = parents.as_object() {
        for (child, values) in map {
            nodes.insert(child.clone());
            nodes.extend(strings(values));
        }
    }
    let cards: Vec<_> = nodes.into_iter().map(|id| json!({"id":id})).collect();
    task_graph::build(&cards, &json!([]), &json!({"parents":parents})).acyclic()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catches_layout_cycles_even_before_cards_exist() {
        assert!(acyclic(&json!({"one":["two"],"two":["ONE"]})).is_err());
    }
}
