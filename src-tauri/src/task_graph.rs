use std::collections::{BTreeMap, BTreeSet};
use serde::Serialize;
use serde_json::Value;
use crate::{state_files::{array, strings, Error, Result}, chain_store};

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Graph {
    pub parents_map: BTreeMap<String, Vec<String>>,
    pub links: Vec<Link>,
    pub order: Vec<String>,
    pub cycle_task_ids: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Link { pub from: String, pub to: String, pub pass_parameters: bool }

pub(crate) fn build(cards: &[Value], chains: &Value, layout: &Value) -> Graph {
    let ids: BTreeMap<_, _> = cards.iter().filter_map(|card| card["id"].as_str())
        .map(|id| (id.to_ascii_lowercase(), id.to_owned())).collect();
    let canonical = |id: &str| ids.get(&id.to_ascii_lowercase()).cloned().unwrap_or_else(|| id.trim().to_owned());
    let mut parents = BTreeMap::new();
    let mut pass = BTreeMap::new();
    let add = |parents: &mut Vec<String>, parent: &str| {
        let id = canonical(parent);
        if !id.is_empty() && !parents.contains(&id) { parents.push(id); }
    };
    for card in cards {
        if let Some(id) = card["id"].as_str() {
            let parents = parents.entry(canonical(id)).or_insert_with(Vec::new);
            for p in strings(&card["dependsOn"]).iter().chain(&strings(&card["parentIds"])) { add(parents,p); }
        }
    }
    for chain in array(chains) {
        if chain["enabled"] == false { continue; }
        for link in chain_store::links(chain) {
            let to = canonical(&link.to);
            let from = canonical(&link.from);
            if let Some(parents) = parents.get_mut(&to) {
                add(parents,&from);
                let prior = pass.entry((from,to)).or_insert(false);
                *prior |= link.pass_parameters;
            }
        }
    }
    if let Some(overrides) = layout["parents"].as_object() {
        for (child,list) in overrides {
            if let Some(parents) = parents.get_mut(&canonical(child)) {
                parents.clear();
                for parent in strings(list) { add(parents,&parent); }
            }
        }
    }
    let mut links = Vec::new();
    for (to, dependencies) in &parents {
        for from in dependencies {
            let key = (from.clone(), to.clone());
            let pass_parameters = pass.get(&key).copied().unwrap_or(true);
            links.push(Link { from: key.0, to: key.1, pass_parameters });
        }
    }
    let mut remaining: BTreeSet<_> = ids.into_values().collect();
    let mut order = Vec::new();
    while !remaining.is_empty() {
        let ready: Vec<_> = remaining.iter().filter(|id| !parents[*id].iter().any(|parent| remaining.contains(parent))).cloned().collect();
        if ready.is_empty() { break; }
        for task in &ready { remaining.remove(task); }
        order.extend(ready);
    }
    let cycle_task_ids: Vec<_> = remaining.into_iter().collect();
    order.extend(cycle_task_ids.iter().cloned());
    Graph { parents_map: parents, links, order, cycle_task_ids }
}

impl Graph {
    pub fn acyclic(&self) -> Result<()> {
        if self.cycle_task_ids.is_empty() { Ok(()) }
        else { Err(Error::invalid("连接会形成循环上下级依赖，已取消")) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cycle_and_layout_override() {
        let cards = vec![json!({"id":"a","dependsOn":["B"]}),json!({"id":"b","dependsOn":["a"]})];
        assert!(build(&cards,&json!([]),&json!({})).acyclic().is_err());
        let graph = build(&cards,&json!([]),&json!({"parents":{"a":[]}}));
        assert_eq!(graph.order,vec!["a","b"]);
        graph.acyclic().unwrap();
    }
}
