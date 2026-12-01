use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use crate::{card_parser::Card, feedback_parser::Feedback, state_files::{now, text}};

pub(crate) const STATUS: [&str; 8] = ["Waiting", "Running", "Stale", "Completed", "Blocked", "TimedOut", "Stopped", "Invalid"];

pub(crate) fn blank_state() -> Value {
    let at = now();
    json!({"firstSeenAt":at,"watchStartedAt":at,"lastStatus":"Waiting","lastCheckedAt":null,
        "lastChangedAt":null,"stopped":false,"started":false,"scheduledAt":null,"completedAt":null,
        "blockedAt":null,"archived":false,"executionRequested":false,"snapshot":Feedback::default()})
}

pub(crate) fn normalize_state(document: &Value) -> Value {
    let mut state = blank_state();
    if let Some(saved) = document.get("state").or_else(|| document.get("State")).and_then(Value::as_object) {
        for (key, value) in saved {
            let Some(first) = key.chars().next() else { continue; };
            let name = first.to_ascii_lowercase().to_string() + &key[first.len_utf8()..];
            state[&name] = value.clone();
        }
    }
    if let Some(status) = state["lastStatus"].as_u64().and_then(|n| STATUS.get(n as usize)) {
        state["lastStatus"] = json!(status);
    }
    if let Some(stored)=state["snapshot"].as_object() {
        let mut snapshot=json!(Feedback::default());
        for (key,value) in stored {
            if let Some(first)=key.chars().next() {
                let name=first.to_ascii_lowercase().to_string()+&key[first.len_utf8()..];
                snapshot[&name]=value.clone();
            }
        }
        if let Some(status)=snapshot["terminalStatus"].as_u64().and_then(|n|STATUS.get(n as usize)) {
            snapshot["terminalStatus"]=json!(status);
        }
        state["snapshot"]=snapshot;
    } else { state["snapshot"]=json!(Feedback::default()); }
    state
}

pub(crate) fn parse_time(value: &Value) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value.as_str()?).ok().map(|time| time.with_timezone(&Utc))
}

pub(crate) struct Gate<'a> {
    pub start_required: bool,
    pub blocked_by: &'a [String],
    pub cycle: bool,
    pub parameter_errors: &'a [String],
}

pub(crate) struct Observation {
    pub exists: bool,
    pub modified_at: Option<DateTime<Utc>>,
    pub feedback: Option<Feedback>,
    pub warning: Option<String>,
    pub truncated: bool,
}

pub(crate) fn evaluate(card: &Card, state: &mut Value, read: Observation, current: DateTime<Utc>, gate: Gate<'_>) -> Option<String> {
    let iso = current.to_rfc3339_opts(chrono::SecondsFormat::Millis,true);
    let status = text(state,"lastStatus");
    let (next, message) = if state["stopped"] == true { ("Stopped",None) }
    else if gate.cycle { ("Blocked",Some("任务依赖存在循环，已停止调度".into())) }
    else if parse_time(&state["scheduledAt"]).is_some_and(|at| at > current) { ("Waiting",Some("计划启动中".into())) }
    else if gate.start_required { ("Waiting",Some("等待手动启动".into())) }
    else if !gate.blocked_by.is_empty() { ("Waiting",Some(format!("等待前置任务完成：{}",gate.blocked_by.join("、")))) }
    else if !gate.parameter_errors.is_empty() { ("Waiting",Some(format!("等待有效输入参数：{}",gate.parameter_errors.join("；")))) }
    else if matches!(status.as_str(),"Completed"|"TimedOut") { (status.as_str(),None) }
    else {
        state["lastCheckedAt"] = json!(iso);
        state["lastReadTruncated"] = json!(read.truncated);
        let mut terminal = None;
        if let Some(feedback) = read.feedback {
            terminal = match feedback.terminal_status.as_deref() {
                Some("Completed") => {
                    if state["completedAt"].is_null() { state["completedAt"] = json!(iso); }
                    state["blockedAt"] = Value::Null;
                    Some("Completed")
                }
                Some("Blocked") => {
                    if state["blockedAt"].is_null() { state["blockedAt"] = json!(iso); }
                    state["completedAt"] = Value::Null;
                    Some("Blocked")
                }
                _ => { state["blockedAt"] = Value::Null; None }
            };
            state["lastChangedAt"] = json!(read.modified_at.unwrap_or(current).to_rfc3339());
            state["snapshot"] = json!(feedback);
        }
        let watch = parse_time(&state["watchStartedAt"]).unwrap_or(current);
        let change = parse_time(&state["lastChangedAt"]).unwrap_or(current);
        let watched = current.signed_duration_since(watch).num_seconds() as f64 / 3600.0;
        let unchanged = current.signed_duration_since(change).num_seconds() as f64 / 60.0;
        if let Some(terminal) = terminal { (terminal,read.warning) }
        else if watched > card.value("maxWatchHours").as_f64().unwrap_or(30.0) { ("TimedOut",read.warning) }
        else if !read.exists { ("Waiting",read.warning) }
        else if read.warning.is_some() && !read.truncated { (status.as_str(),read.warning) }
        else if unchanged > card.value("staleAfterMinutes").as_f64().unwrap_or(30.0) { ("Stale",read.warning) }
        else { ("Running",read.warning) }
    };
    state["lastStatus"] = json!(next);
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_status_and_flags_survive() {
        let state = normalize_state(&json!({"State":{"Started":true,"LastStatus":3,"Archived":true}}));
        assert_eq!(state["lastStatus"],"Completed");
        assert_eq!(state["started"],true);
        assert_eq!(state["archived"],true);
    }
}
