use std::{collections::BTreeSet, path::Path};
use serde_json::{json, Value};
use crate::{state_files::{self as files, array, id, strings, Result}, task_graph::Link};

pub(crate) fn links(chain: &Value) -> Vec<Link> {
    let mut seen = BTreeSet::new();
    let mut links = Vec::new();
    for entry in array(&chain["links"]).iter().take(500) {
        let Some(from) = entry["from"].as_str().and_then(|v| id(v).ok()) else { continue; };
        let Some(to) = entry["to"].as_str().and_then(|v| id(v).ok()) else { continue; };
        if !from.eq_ignore_ascii_case(to) && seen.insert((from.to_ascii_lowercase(),to.to_ascii_lowercase())) {
            links.push(Link { from: from.into(), to: to.into(),pass_parameters: entry["passParameters"]!=false });
        }
    }
    if links.is_empty() {
        let ids = strings(&chain["taskIds"]);
        for pair in ids.windows(2) {
            if pair.iter().all(|name| id(name).is_ok()) && !pair[0].eq_ignore_ascii_case(&pair[1]) {
                links.push(Link { from:pair[0].clone(),to:pair[1].clone(),pass_parameters:true });
            }
        }
    }
    links
}

pub(crate) fn normalize(input: &Value) -> Value {
    let list = input.as_array().map(Vec::as_slice).unwrap_or_else(|| array(&input["chains"]));
    let mut seen=BTreeSet::new();
    let mut output=Vec::new();
    for item in list.iter().filter(|v|v.is_object()).take(100) {
        let chain_id=item["id"].as_str().and_then(|name|id(name).ok()).map(str::to_owned)
            .unwrap_or_else(||format!("chain-{}",uuid::Uuid::new_v4()));
        if !seen.insert(chain_id.clone()) { continue; }
        let mut tasks: Vec<String> = Vec::new();
        let edges = links(item);
        for name in strings(&item["taskIds"]).into_iter().filter(|value|id(value).is_ok()).take(200)
            .chain(edges.iter().flat_map(|edge|[edge.from.clone(),edge.to.clone()])) {
            if !tasks.iter().any(|id|id.eq_ignore_ascii_case(&name)) { tasks.push(name); }
        }
        let name = item["name"].as_str().map(str::trim).filter(|s|!s.is_empty()).map(|s|s.chars().take(100).collect::<String>())
            .unwrap_or_else(||format!("串联 {}",output.len()+1));
        output.push(json!({"id":chain_id,"name":name,"taskIds":tasks,"links":edges,"enabled":item["enabled"]!=false,"updatedAt":item["updatedAt"]}));
    }
    json!(output)
}

pub(crate) fn load(root: &Path) -> Result<Value> {
    Ok(normalize(&files::optional_json(&files::state_path(root,"chains.json")?,json!([]))?))
}
pub(crate) fn save(root: &Path, value: &Value) -> Result<()> { files::write_json(&files::state_path(root,"chains.json")?,value) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upgrades_ordered_chains() {
        let value=normalize(&json!([{"id":"chain","taskIds":["one","two"]}]));
        assert_eq!(value[0]["links"][0],json!({"from":"one","to":"two","passParameters":true}));
    }
}
