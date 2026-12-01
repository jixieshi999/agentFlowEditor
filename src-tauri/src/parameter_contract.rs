use serde_json::Value;
use crate::state_files::{array, Error, Result};

const RULES: &[&str] = &["type", "properties", "required", "additionalProperties", "items", "enum", "const",
    "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "description", "title", "$schema"];
const TYPES: &[&str] = &["object", "array", "null", "integer", "number", "string", "boolean"];

pub(crate) fn assert_schema(schema: &Value, depth: usize) -> Result<()> {
    let schema = schema.as_object().filter(|_| depth <= 20)
        .ok_or_else(|| Error::invalid("参数 Schema 必须为对象且嵌套不超过 20 层"))?;
    for (key, value) in schema {
        let valid = match key.as_str() {
            "type" => value.as_str().is_some_and(|t| TYPES.contains(&t)),
            "required" => value.as_array().is_some_and(|items| items.iter().all(Value::is_string)),
            "properties" => {
                for child in value.as_object().ok_or_else(|| Error::invalid("properties 必须为对象"))?.values() {
                    assert_schema(child, depth + 1)?;
                }
                true
            }
            "items" => { assert_schema(value, depth + 1)?; true }
            "additionalProperties" if !value.is_boolean() => { assert_schema(value, depth + 1)?; true }
            "enum" => value.as_array().is_some_and(|items| !items.is_empty()),
            "minimum" | "maximum" => value.is_number(),
            "minLength" | "maxLength" | "minItems" | "maxItems" => value.as_u64().is_some(),
            rule => RULES.contains(&rule),
        };
        if !valid { return Err(Error::invalid(format!("参数 Schema 规则无效：{key}"))); }
    }
    Ok(())
}

pub(crate) fn validate(value: &Value, schema: &Value, path: &str, errors: &mut Vec<String>) {
    if !schema.is_object() || errors.len() >= 30 { return; }
    if let Some(kind) = schema["type"].as_str() {
        let valid = match kind {
            "object" => value.is_object(), "array" => value.is_array(), "null" => value.is_null(),
            "integer" => value.as_f64().is_some_and(|number| number.fract() == 0.0),
            "number" => value.is_number(), "string" => value.is_string(), "boolean" => value.is_boolean(),
            _ => false,
        };
        if !valid { errors.push(format!("{path} 应为 {kind}")); return; }
    }
    if schema["enum"].as_array().is_some_and(|choices| !choices.iter().any(|choice| eq(choice, value))) {
        errors.push(format!("{path} 不在允许值中"));
    }
    if schema.get("const").is_some_and(|constant| !eq(constant, value)) {
        errors.push(format!("{path} 与固定值不符"));
    }
    if let Some(object) = value.as_object() {
        for key in array(&schema["required"]).iter().filter_map(Value::as_str) {
            if !object.contains_key(key) { errors.push(format!("{path}.{key} 为必填项")); }
            if errors.len() >= 30 { return; }
        }
        for (key, child) in object {
            let child_path = format!("{path}.{key}");
            if let Some(rule) = schema["properties"].get(key) { validate(child, rule, &child_path, errors); }
            else if schema["additionalProperties"] == false { errors.push(format!("{child_path} 不允许额外字段")); }
            else { validate(child, &schema["additionalProperties"], &child_path, errors); }
            if errors.len() >= 30 { return; }
        }
    }
    if let Some(items) = value.as_array() {
        for (index, item) in items.iter().enumerate() {
            validate(item, &schema["items"], &format!("{path}[{index}]"), errors);
            if errors.len() >= 30 { return; }
        }
        if !in_range(items.len() as f64, schema, "minItems", "maxItems") {
            errors.push(format!("{path} 数组长度不符"));
        }
    }
    if let Some(string) = value.as_str() {
        if !in_range(string.encode_utf16().count() as f64, schema, "minLength", "maxLength") {
            errors.push(format!("{path} 字符串长度不符"));
        }
    }
    if let Some(number) = value.as_f64() {
        if !in_range(number, schema, "minimum", "maximum") { errors.push(format!("{path} 数值超出范围")); }
    }
    errors.truncate(30);
}

fn eq(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => left.len() == right.len() && left.iter().zip(right).all(|(a,b)| eq(a,b)),
        (Value::Object(left), Value::Object(right)) => left.len() == right.len() && left.iter().all(|(k,v)| right.get(k).is_some_and(|w| eq(v,w))),
        _ => left == right,
    }
}

fn in_range(number: f64, schema: &Value, min: &str, max: &str) -> bool {
    number >= schema[min].as_f64().unwrap_or(f64::NEG_INFINITY) && number <= schema[max].as_f64().unwrap_or(f64::INFINITY)
}

pub(crate) fn output(document: &Value, card: &Value) -> Vec<String> {
    let mut errors = Vec::new();
    let parameters = if let Some(parameters) = document.get("parameters") {
        if document["schema"] != 1 || document.get("taskId").is_some_and(|task| {
            !task.as_str().zip(card["id"].as_str()).is_some_and(|(a,b)| a.eq_ignore_ascii_case(b))
        }) { errors.push("参数文档 schema 或 taskId 不符".into()); }
        parameters
    } else { document };
    if !parameters.is_object() { errors.push("parameters 必须为 JSON 对象".into()); }
    if !card["parameterVersion"].is_null() && document["version"] != card["parameterVersion"] {
        errors.push("参数文档版本不符".into());
    }
    validate(parameters, &card["outputSchema"], "$.parameters", &mut errors);
    errors
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn validates_nested_and_rejects_unknown_rules() {
        let schema = json!({"type":"object","required":["data"],"properties":{
            "data":{"type":"array","items":{"type":"integer","minimum":1},"minItems":1}}, "additionalProperties":false});
        assert_schema(&schema, 0).unwrap();
        let mut errors = vec![];
        validate(&json!({"data":[1, 2.0]}), &schema, "$", &mut errors);
        assert!(errors.is_empty());
        validate(&json!({"data":[0],"unknown":true}), &schema, "$", &mut errors);
        assert_eq!(errors.len(), 2);
        assert!(assert_schema(&json!({"$ref":"remote"}), 0).is_err());
    }
}
