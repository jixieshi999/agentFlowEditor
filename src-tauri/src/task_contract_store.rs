use std::path::Path;
use serde_json::{json, Value};
use crate::{parameter_contract, state_files::{self as files, id, Error, Result}};

pub(crate) fn normalize(input: &Value) -> Result<Value> {
    let mut result=json!({});
    for key in ["inputSchema","outputSchema","parameterVersion","inputVersions","requireInputParameters","maxRetries","retryDelaySeconds"] {
        let Some(value)=input.get(key) else { continue; };
        match key {
            "inputSchema" | "outputSchema" if !value.is_null() => parameter_contract::assert_schema(value,0)?,
            "parameterVersion" if !value.is_null() => {
                let version=value.as_str().filter(|value|value.encode_utf16().count()<=64)
                    .ok_or_else(||Error::invalid("参数版本必须是最多 64 字符的字符串"))?.trim();
                result[key]=if version.is_empty() { Value::Null } else { json!(version) };
                continue;
            }
            "inputVersions" => {
                let map=value.as_object().ok_or_else(||Error::invalid("输入版本必须为对象"))?;
                for (task,version) in map {
                    id(task)?;
                    if !version.as_str().is_some_and(|s|!s.trim().is_empty() && s.encode_utf16().count()<=64) {
                        return Err(Error::invalid("输入版本无效"));
                    }
                }
            }
            "requireInputParameters" if !value.is_boolean() => return Err(Error::invalid("requireInputParameters 必须为布尔值")),
            "maxRetries" | "retryDelaySeconds" => {
                let max=if key=="maxRetries" {10} else {3600};
                if !value.as_u64().is_some_and(|v|v<=max) { return Err(Error::invalid(format!("{key} 超出范围"))); }
            }
            _ => {}
        }
        result[key]=value.clone();
    }
    Ok(result)
}

pub(crate) fn load(root:&Path,task:&str)->Result<Value> {
    let task=id(task)?.to_ascii_lowercase();
    let main=files::optional_json(&files::state_path(root,"task-contracts.json")?,json!({}))?;
    if let Some(value)=main.get(&task) { return normalize(value); }
    normalize(&files::optional_json(&files::state_path(root, format!("contracts/{task}.json"))?,json!({}))?)
}

pub(crate) fn save(root:&Path,task:&str,value:&Value)->Result<Value> {
    let task=id(task)?.to_ascii_lowercase();
    let path=files::state_path(root,"task-contracts.json")?;
    let mut all=files::optional_json(&path,json!({}))?;
    let result=normalize(value)?;
    all.as_object_mut().ok_or_else(||Error::invalid("契约文件必须为对象"))?.insert(task,result.clone());
    files::write_json(&path,&all)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignores_unknown_fields_and_normalizes_version() {
        let dir=tempfile::tempdir().unwrap();
        save(dir.path(),"Task",&json!({"parameterVersion":" v1 ","unrelated":17})).unwrap();
        assert_eq!(load(dir.path(),"task").unwrap(),json!({"parameterVersion":"v1"}));
    }
}
