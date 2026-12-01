use std::path::Path;
use serde_json::{json, Value};
use crate::state_files::{self as files, id, Error, Result};

fn all(root:&Path)->Result<(std::path::PathBuf,Value)> {
    let path=files::state_path(root,"task-exec-settings.json")?;
    let map=files::optional_json(&path,json!({}))?;
    if !map.is_object() { return Err(Error::invalid("执行设置覆盖文件必须为对象")); }
    Ok((path,map))
}

pub(crate) fn get(root:&Path,task:&str)->Result<Value> {
    let task=id(task)?;
    let (_,all)=all(root)?;
    if let Some(value)=all.get(task) { return Ok(value.clone()); }
    files::optional_json(&files::state_path(root,format!("exec/{task}.json"))?,Value::Null)
}

pub(crate) fn prepare(previous:&Value,request:&Value)->Result<Value> {
    let mut value=if previous.is_object() {previous.clone()} else {json!({})};
    let mut changed=false;
    for key in ["agent","mode","model","effort","permission"] {
        let field=request[key].as_str().map(str::trim).filter(|s|!s.is_empty()).map(|s|json!(s))
            .unwrap_or_else(||if key=="mode" {json!("cli")} else {Value::Null});
        if field.as_str().is_some_and(|v|v.chars().any(char::is_control)||v.len()>256) {
            return Err(Error::invalid("执行设置字段无效"));
        }
        changed |= value[key]!=field;
        value[key]=field;
    }
    let auto=value["permission"]=="auto";
    if auto && request["riskConfirmed"]!=true { return Err(Error::invalid("全部自动批准需要风险确认")); }
    changed |= value["riskConfirmed"]!=auto;
    value["riskConfirmed"]=json!(auto);
    if changed || value["updatedAt"].is_null() { value["updatedAt"]=json!(files::now()); }
    Ok(value)
}

pub(crate) fn save(root:&Path,task:&str,request:&Value)->Result<Value> {
    let task=id(task)?;
    let (path,mut map)=all(root)?;
    let value=prepare(&map[task],request)?;
    map[task]=value.clone();
    files::write_json(&path,&map)?;
    Ok(value)
}

pub(crate) fn delete(root:&Path,task:&str)->Result<bool> {
    let task=id(task)?;
    let (path,mut map)=all(root)?;
    let previous=map.as_object_mut().unwrap().remove(task);
    if previous.is_some() { files::write_json(&path,&map)?; }
    let legacy=files::state_path(root,format!("exec/{task}.json"))?;
    let legacy_exists=legacy.is_file();
    if legacy_exists { files::delete_file(&legacy)?; }
    Ok(previous.is_some() || legacy_exists)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_stable_update_and_enforces_risk_confirmation() {
        let dir=tempfile::tempdir().unwrap();
        assert!(save(dir.path(),"a",&json!({"permission":"auto"})).is_err());
        let patch=json!({"agent":"codex","permission":"ask"});
        assert_eq!(save(dir.path(),"a",&patch).unwrap(),save(dir.path(),"a",&patch).unwrap());
        assert!(delete(dir.path(),"a").unwrap());
    }
}
