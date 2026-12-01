use std::{collections::{BTreeMap,BTreeSet}, path::Path};
use serde_json::{json, Value};
use crate::state_files::{self as files, id, strings, Error, Result};

pub(crate) fn load(root: &Path) -> Result<Value> {
    let data = files::optional_json(&files::state_path(root,"tags.json")?,json!({}))?;
    if !data.is_object() { return Err(Error::invalid("标签文件必须为对象")); }
    Ok(data)
}
fn save(root: &Path,data: &Value) -> Result<()> { files::write_json(&files::state_path(root,"tags.json")?,data) }

fn normalize(text: &str) -> Result<String> {
    let text=text.trim();
    if text.is_empty() || text.encode_utf16().count()>30 || text.chars().any(char::is_control) {
        return Err(Error::invalid("标签须为 1 到 30 个字符"));
    }
    Ok(text.into())
}

pub(crate) fn merged(card_tags: &Value, stored: &Value) -> Vec<String> {
    let mut seen=BTreeSet::new();
    strings(card_tags).into_iter().chain(strings(stored)).filter_map(|text|normalize(&text).ok())
        .filter(|text|seen.insert(text.to_lowercase())).take(10).collect()
}

pub(crate) fn assign(root: &Path,task: &str,tags: &Value) -> Result<Value> {
    id(task)?;
    let mut seen=BTreeSet::new();
    let mut values=Vec::new();
    for tag in tags.as_array().ok_or_else(|| Error::invalid("标签需为数组"))? {
        let tag=normalize(tag.as_str().ok_or_else(|| Error::invalid("标签须为字符串"))?)?;
        if seen.insert(tag.to_lowercase()) { values.push(tag); }
    }
    if values.len()>10 { return Err(Error::invalid("每张卡片最多 10 个标签")); }
    let mut stored=load(root)?;
    stored[task]=json!(values);
    save(root,&stored)?;
    Ok(stored[task].clone())
}

pub(crate) fn counts(tasks: &[Value]) -> Vec<Value> {
    let mut counts = BTreeMap::<String,(String,usize)>::new();
    for task in tasks {
        for tag in merged(&task["tags"],&Value::Null) {
            counts.entry(tag.to_lowercase()).or_insert((tag,0)).1 += 1;
        }
    }
    let mut entries: Vec<_> = counts.into_values().collect();
    entries.sort_by(|a,b|b.1.cmp(&a.1).then_with(||a.0.cmp(&b.0)));
    entries.into_iter().map(|(tag,count)|json!({"name":tag,"tag":tag,"count":count})).collect()
}

pub(crate) fn transform(root: &Path,sources: &[String],target: Option<&str>) -> Result<()> {
    if sources.is_empty() { return Err(Error::invalid("请选择要操作的标签")); }
    let sources=sources.iter().map(|t|normalize(t).map(|t|t.to_lowercase())).collect::<Result<BTreeSet<_>>>()?;
    let target=target.map(normalize).transpose()?;
    let mut data=load(root)?;
    if let Some(map)=data.as_object_mut() {
        for value in map.values_mut() {
            let tags: Vec<_>=strings(value).into_iter().filter_map(|tag|{
                if sources.contains(&tag.to_lowercase()) { target.clone() } else { Some(tag) }
            }).collect();
            *value=json!(merged(&json!(tags),&Value::Null));
        }
    }
    save(root,&data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rename_deduplicates_overrides() {
        let dir=tempfile::tempdir().unwrap();
        assign(dir.path(),"a",&json!([" app ","APP","Web"])).unwrap();
        transform(dir.path(),&["app".into()],Some("web")).unwrap();
        assert_eq!(load(dir.path()).unwrap()["a"],json!(["web"]));
    }
}
