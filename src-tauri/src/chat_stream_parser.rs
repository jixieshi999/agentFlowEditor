use std::collections::HashMap;
use serde_json::{json, Value};
use crate::agent_params;

#[derive(Clone)]
pub(crate) enum StreamEvent {
    Chunk(Value),
    Confirm(Value),
}

fn clamp_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_owned()
    } else {
        let mut s: String = text.chars().take(max_chars).collect();
        s.push('…');
        s
    }
}

fn opt_u64(val: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| val[*k].as_u64())
}

pub(crate) struct TraceCollector {
    agent: String,
    steps: Vec<Value>,
    index_by_key: HashMap<String, usize>,
    usage: Option<Value>,
}

impl TraceCollector {
    pub fn new(agent: &str) -> Self {
        Self {
            agent: agent.to_ascii_lowercase(),
            steps: Vec::new(),
            index_by_key: HashMap::new(),
            usage: None,
        }
    }

    pub fn set_usage(&mut self, raw: &Value) {
        if !raw.is_object() {
            return;
        }
        let input = opt_u64(raw, &["inputTokens", "input_tokens"]);
        let output = opt_u64(raw, &["outputTokens", "output_tokens"]);
        let cached = opt_u64(raw, &["cachedTokens", "cachedInputTokens", "cache_read_tokens"]);
        let thinking = opt_u64(raw, &["thinkingTokens", "reasoningOutputTokens", "thinking_tokens"]);
        let total = opt_u64(raw, &["totalTokens", "total_tokens"])
            .or_else(|| input.zip(output).map(|(i, o)| i + o));
        if input.is_none() && output.is_none() && total.is_none() {
            return;
        }
        let mut obj = json!({});
        if let Some(v) = input { obj["inputTokens"] = json!(v); }
        if let Some(v) = output { obj["outputTokens"] = json!(v); }
        if let Some(v) = cached { obj["cachedTokens"] = json!(v); }
        if let Some(v) = thinking { obj["thinkingTokens"] = json!(v); }
        if let Some(v) = total { obj["totalTokens"] = json!(v); }
        self.usage = Some(obj);
    }

    pub fn record_chunk(&mut self, ev: &Value) {
        let Some(map) = ev.as_object() else { return; };
        let kind = map.get("kind").and_then(Value::as_str).unwrap_or("raw");
        if kind == "delta" {
            return;
        }

        if kind == "tool_output" {
            if let (Some(item_id), Some(text)) = (
                map.get("itemId").and_then(Value::as_str),
                map.get("text").and_then(Value::as_str),
            ) {
                let key = format!("tool:{item_id}");
                if let Some(&idx) = self.index_by_key.get(&key) {
                    if let Some(step) = self.steps.get_mut(idx) {
                        let prev = step["detail"].as_str().unwrap_or("");
                        let merged = format!("{prev}{text}");
                        let trimmed = if merged.chars().count() > 2000 {
                            let skip = merged.chars().count() - 2000;
                            merged.chars().skip(skip).collect()
                        } else {
                            merged
                        };
                        step["detail"] = json!(trimmed);
                    }
                }
            }
            return;
        }

        if kind == "thought" || kind == "tool" {
            let item_id = map.get("itemId").and_then(Value::as_str).filter(|s| !s.is_empty());
            let key = item_id.map(|id| format!("{kind}:{id}"));
            if let Some(idx) = key.as_ref().and_then(|k| self.index_by_key.get(k)).copied() {
                if let Some(step) = self.steps.get_mut(idx) {
                    if let Some(title) = map.get("title").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        step["title"] = json!(clamp_chars(title, 200));
                    }
                    if let Some(status) = map.get("status").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        step["status"] = json!(status);
                    }
                    if kind == "thought" {
                        if let Some(text) = map.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            let replace = map.get("replace").and_then(Value::as_bool).unwrap_or(false);
                            let next = if replace {
                                clamp_chars(text, 2000)
                            } else {
                                clamp_chars(&format!("{}{}", step["text"].as_str().unwrap_or(""), text), 2000)
                            };
                            step["text"] = json!(next);
                        }
                    }
                    if let Some(detail) = map.get("detail").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        step["detail"] = json!(clamp_chars(detail, 2000));
                    }
                    return;
                }
            }
            if self.steps.len() >= 40 {
                return;
            }
            let mut step = json!({"kind": kind});
            if let Some(id) = item_id { step["id"] = json!(id); }
            if let Some(title) = map.get("title").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                step["title"] = json!(clamp_chars(title, 200));
            }
            if let Some(status) = map.get("status").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                step["status"] = json!(status);
            }
            if let Some(text) = map.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                step["text"] = json!(clamp_chars(text, 2000));
            }
            if let Some(detail) = map.get("detail").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                step["detail"] = json!(clamp_chars(detail, 2000));
            }
            let idx = self.steps.len();
            self.steps.push(step);
            if let Some(k) = key {
                self.index_by_key.insert(k, idx);
            }
            return;
        }

        if matches!(kind, "status" | "raw") {
            let Some(text) = map.get("text").and_then(Value::as_str) else { return; };
            let trimmed = text.trim();
            if trimmed.is_empty() || self.steps.len() >= 40 {
                return;
            }
            let stderr = map.get("stderr").and_then(Value::as_bool).unwrap_or(false);
            if kind == "raw" && !stderr && trimmed.starts_with('{') {
                return;
            }
            let mut step = json!({"kind": kind, "text": clamp_chars(trimmed, 500)});
            if stderr {
                step["stderr"] = json!(true);
            }
            self.steps.push(step);
        }
    }

    pub fn to_json(&self, duration_ms: u64) -> Option<Value> {
        if self.steps.is_empty() && self.usage.is_none() {
            return None;
        }
        let mut out = json!({
            "agent": self.agent,
            "durationMs": duration_ms,
            "steps": self.steps
        });
        if let Some(usage) = &self.usage {
            out["usage"] = usage.clone();
        }
        Some(out)
    }
}

fn session_regex() -> &'static regex::Regex {
    static SESSION: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    SESSION.get_or_init(|| {
        regex::Regex::new(
            r"(?i)\b(?:conversation|session|thread)(?:[ _-]*id)?\s*[:=_-]\s*([a-z0-9][a-z0-9_-]{7,159})\b",
        )
        .unwrap()
    })
}

fn tool_title(step_type: &str, tool_name: Option<&str>) -> String {
    if let Some(name) = tool_name.filter(|s| !s.is_empty()) {
        return name.to_owned();
    }
    match step_type {
        "command_execution" => "执行终端命令".into(),
        "file_edit" | "file_change" | "write_to_file" | "edit_file" => "编辑文件".into(),
        "read_file" => "读取文件".into(),
        "search" | "grep_search" | "find_by_name" => "检索工作区".into(),
        other if !other.is_empty() => other.to_owned(),
        _ => "工具调用".into(),
    }
}

pub(crate) struct StreamParser {
    agent: String,
    structured: bool,
    session: Option<String>,
    deltas: String,
    messages: Vec<String>,
    plain_stdout: Vec<String>,
    error_message: Option<String>,
    pub saw_init: bool,
    pub saw_result: bool,
    trace: TraceCollector,
}

impl StreamParser {
    pub fn new(agent: &str) -> Self {
        Self {
            agent: agent.to_ascii_lowercase(),
            structured: false,
            session: None,
            deltas: String::new(),
            messages: Vec::new(),
            plain_stdout: Vec::new(),
            error_message: None,
            saw_init: false,
            saw_result: false,
            trace: TraceCollector::new(agent),
        }
    }

    pub fn feed_line(&mut self, raw: &str, stderr: bool) -> Vec<Value> {
        let line = raw.trim_end_matches(['\r', '\n']);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        if stderr {
            if let Some(caps) = session_regex().captures(line) {
                if let Some(m) = caps.get(1) {
                    self.session = Some(m.as_str().to_owned());
                }
            }
            let ev = json!({"kind": "raw", "stderr": true, "text": line});
            self.trace.record_chunk(&ev);
            return vec![ev];
        }

        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
            let events = self.consume_event(Value::Object(map));
            for ev in &events {
                self.trace.record_chunk(ev);
            }
            return events;
        }

        self.plain_stdout.push(line.to_owned());
        if let Some(caps) = session_regex().captures(line) {
            if let Some(m) = caps.get(1) {
                self.session = Some(m.as_str().to_owned());
            }
        }
        let ev = json!({"kind": "raw", "stderr": false, "text": line});
        self.trace.record_chunk(&ev);
        vec![ev]
    }

    fn consume_event(&mut self, event: Value) -> Vec<Value> {
        self.structured = true;
        let mut out = Vec::new();

        let session_candidates = [
            event["thread_id"].as_str(),
            event["threadId"].as_str(),
            event["session_id"].as_str(),
            event["sessionId"].as_str(),
            event["conversation_id"].as_str(),
            event["conversationId"].as_str(),
            event["init"]["conversation_id"].as_str(),
            event["step_update"]["conversation_id"].as_str(),
            event["result"]["conversation_id"].as_str(),
        ];
        if let Some(found) = session_candidates.into_iter().flatten().find(|v| agent_params::valid_session(v)) {
            self.session = Some(found.to_owned());
        }

        // 1. Antigravity (`agy --output-format stream-json --print`)
        if let Some(ev_name) = event["event"].as_str() {
            match ev_name {
                "init" => {
                    self.saw_init = true;
                    let model = event["init"]["model"].as_str().unwrap_or("");
                    let label = if model.is_empty() {
                        "Antigravity 会话已初始化".to_owned()
                    } else {
                        format!("Antigravity 会话已初始化（模型: {model}）")
                    };
                    out.push(json!({"kind": "status", "text": label}));
                    return out;
                }
                "step_update" => {
                    let su = if event["step_update"].is_object() { &event["step_update"] } else { &event };
                    if su["usage"].is_object() {
                        self.trace.set_usage(&su["usage"]);
                    }
                    let step_type = su["step_type"].as_str().unwrap_or("").to_ascii_lowercase();
                    let item_id = su["step_index"].as_i64().map(|idx| format!("agy-step-{idx}"));
                    let state = match su["state"].as_str() {
                        Some("DONE") => "done",
                        Some("ERROR") => "error",
                        _ => "active",
                    };
                    if step_type == "user_input" {
                        if state == "done" {
                            out.push(json!({"kind": "status", "text": "正在等待模型思考..."}));
                        }
                        return out;
                    }
                    if step_type == "agent_response" {
                        if let Some(delta) = su["text_delta"].as_str().or_else(|| su["text"].as_str()) {
                            if !delta.is_empty() {
                                self.deltas.push_str(delta);
                                out.push(json!({"kind": "delta", "itemId": item_id, "text": delta}));
                            }
                        }
                        return out;
                    }
                    if matches!(step_type.as_str(), "thought" | "thinking" | "reasoning") {
                        let thought = su["text_delta"].as_str()
                            .or_else(|| su["thought_delta"].as_str())
                            .or_else(|| su["delta"].as_str())
                            .or_else(|| su["text"].as_str())
                            .or_else(|| su["content"].as_str())
                            .unwrap_or("");
                        if !thought.is_empty() {
                            out.push(json!({"kind": "thought", "itemId": item_id, "text": thought, "status": state}));
                        }
                        return out;
                    }
                    let title = tool_title(&step_type, su["tool_name"].as_str().or_else(|| su["name"].as_str()));
                    let detail = su["command"].as_str()
                        .or_else(|| su["text_delta"].as_str())
                        .or_else(|| su["output"].as_str())
                        .or_else(|| su["summary"].as_str())
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            if su["tool_input"].is_null() { String::new() } else { su["tool_input"].to_string() }
                        });
                    out.push(json!({"kind": "tool", "itemId": item_id, "title": title, "status": state, "detail": detail}));
                    return out;
                }
                "result" => {
                    self.saw_result = true;
                    let res = &event["result"];
                    if res["usage"].is_object() {
                        self.trace.set_usage(&res["usage"]);
                    } else if event["usage"].is_object() {
                        self.trace.set_usage(&event["usage"]);
                    }
                    let status = res["status"].as_str().or_else(|| event["status"].as_str()).unwrap_or("");
                    let reply = res.as_str()
                        .or_else(|| res["response"].as_str())
                        .or_else(|| event["response"].as_str())
                        .or_else(|| res["text"].as_str())
                        .unwrap_or("");
                    if status == "ERROR" {
                        let msg = res["error"].as_str()
                            .or_else(|| res["message"].as_str())
                            .or_else(|| (!reply.is_empty()).then_some(reply))
                            .or_else(|| event["error"].as_str())
                            .unwrap_or("CLI 返回错误状态");
                        self.error_message = Some(msg.to_owned());
                        out.push(json!({"kind": "status", "stderr": true, "text": format!("执行出错: {msg}")}));
                    } else if !reply.is_empty() {
                        self.messages.push(reply.to_owned());
                        if self.deltas.is_empty() {
                            out.push(json!({"kind": "delta", "text": reply, "replace": true}));
                        }
                    }
                    return out;
                }
                _ => {}
            }
        }

        // 2. Gemini / Codex CLI
        let ev_type = event["type"].as_str().unwrap_or("");
        match ev_type {
            "init" => {
                self.saw_init = true;
                out.push(json!({"kind": "status", "text": "Gemini 会话已初始化"}));
                return out;
            }
            "message" if event["role"] == "assistant" => {
                if let Some(content) = event["content"].as_str().filter(|s| !s.is_empty()) {
                    self.deltas.push_str(content);
                    out.push(json!({"kind": "delta", "text": content}));
                }
                return out;
            }
            "tool_use" => {
                let name = event["tool_name"].as_str().unwrap_or("tool");
                let detail = if event["parameters"].is_null() { String::new() } else { event["parameters"].to_string() };
                out.push(json!({"kind": "tool", "itemId": event["tool_id"], "title": format!("调用工具: {name}"), "status": "active", "detail": detail}));
                return out;
            }
            "tool_result" => {
                let name = event["tool_name"].as_str().or_else(|| event["status"].as_str()).unwrap_or("done");
                let status = if event["status"] == "error" { "error" } else { "done" };
                let detail = event["output"].as_str().unwrap_or("");
                out.push(json!({"kind": "tool", "itemId": event["tool_id"], "title": format!("工具结果: {name}"), "status": status, "detail": detail}));
                return out;
            }
            "thread.started" => {
                self.saw_init = true;
                out.push(json!({"kind": "status", "text": "Codex 会话已连接"}));
                return out;
            }
            "turn.started" => {
                out.push(json!({"kind": "status", "text": "Codex 开始推理..."}));
                return out;
            }
            "item.started" | "item.updated" | "item.completed" if event["item"].is_object() => {
                let item = &event["item"];
                let done = ev_type == "item.completed";
                let status = if item["status"] == "failed" { "error" } else if done { "done" } else { "active" };
                match item["type"].as_str().unwrap_or("") {
                    "reasoning" => {
                        if let Some(text) = item["text"].as_str().filter(|s| !s.is_empty()) {
                            out.push(json!({"kind": "thought", "itemId": item["id"], "text": text, "status": status, "replace": true}));
                        }
                    }
                    "command_execution" => {
                        let title = item["command"].as_str().map(|c| format!("执行命令: {c}")).unwrap_or_else(|| "执行命令".into());
                        let detail = item["aggregated_output"].as_str().unwrap_or("");
                        out.push(json!({"kind": "tool", "itemId": item["id"], "title": title, "status": status, "detail": detail}));
                    }
                    "file_change" => {
                        let changes = item["changes"].as_array().map(|arr| {
                            arr.iter().filter_map(|c| {
                                let p = c["path"].as_str()?;
                                let k = c["kind"].as_str().unwrap_or("edit");
                                Some(format!("{k} {p}"))
                            }).collect::<Vec<_>>().join("\n")
                        }).unwrap_or_default();
                        out.push(json!({"kind": "tool", "itemId": item["id"], "title": "修改工作区文件", "status": status, "detail": changes}));
                    }
                    "mcp_tool_call" => {
                        let title = format!("MCP 工具: {}/{}", item["server"].as_str().unwrap_or(""), item["tool"].as_str().unwrap_or(""));
                        out.push(json!({"kind": "tool", "itemId": item["id"], "title": title, "status": status}));
                    }
                    "agent_message" => {
                        if let Some(text) = item["text"].as_str().filter(|s| !s.is_empty()) {
                            if done {
                                self.messages.push(text.to_owned());
                            }
                            out.push(json!({"kind": "delta", "itemId": item["id"], "text": text, "replace": true}));
                        }
                    }
                    "error" => {
                        if let Some(msg) = item["message"].as_str() {
                            self.error_message = Some(msg.to_owned());
                            out.push(json!({"kind": "status", "stderr": true, "text": msg}));
                        }
                    }
                    _ => {}
                }
                return out;
            }
            "result" | "turn.completed" => {
                self.saw_result = true;
                if event["usage"].is_object() {
                    self.trace.set_usage(&event["usage"]);
                } else if event["stats"].is_object() {
                    self.trace.set_usage(&event["stats"]);
                }
                if let Some(reply) = event["response"].as_str().or_else(|| event["result"].as_str()) {
                    if self.messages.is_empty() && self.deltas.is_empty() {
                        self.messages.push(reply.to_owned());
                        out.push(json!({"kind": "delta", "text": reply, "replace": true}));
                    }
                }
                return out;
            }
            "error" => {
                if let Some(msg) = event["message"].as_str().or_else(|| event["error"]["message"].as_str()) {
                    self.error_message = Some(msg.to_owned());
                    out.push(json!({"kind": "status", "stderr": true, "text": msg}));
                }
                return out;
            }
            _ => {}
        }

        if let Some(text) = event["response"].as_str().or_else(|| event["result"].as_str()) {
            self.saw_result = true;
            self.messages.push(text.to_owned());
            out.push(json!({"kind": "delta", "text": text, "replace": true}));
        }
        let _ = &self.agent;
        out
    }

    pub fn finalize(&mut self, full_stdout: &str, full_stderr: &str) -> (String, Option<String>, Option<String>) {
        if !self.structured && self.plain_stdout.is_empty() && !full_stdout.trim().is_empty() {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(full_stdout) {
                for ev in self.consume_event(Value::Object(map)) {
                    self.trace.record_chunk(&ev);
                }
            } else {
                for line in full_stdout.lines() {
                    self.feed_line(line, false);
                }
            }
        }
        if self.session.is_none() {
            for source in [full_stderr, full_stdout] {
                if let Some(found) = session_regex().captures(source).and_then(|c| c.get(1)).map(|m| m.as_str().to_owned()) {
                    self.session = Some(found);
                    break;
                }
            }
        }
        let text = if !self.messages.is_empty() {
            self.messages.join("\n\n").trim().to_owned()
        } else if !self.deltas.trim().is_empty() {
            self.deltas.trim().to_owned()
        } else if !self.structured {
            self.plain_stdout.join("\n").trim().to_owned()
        } else {
            String::new()
        };
        (text, self.session.clone(), self.error_message.clone())
    }

    pub fn to_trace(&self, duration_ms: u64) -> Option<Value> {
        self.trace.to_json(duration_ms)
    }
}

pub(crate) fn decode_reply_with_trace(
    agent: &str,
    stdout: &str,
    stderr: &str,
    duration_ms: u64,
) -> (String, Option<String>, Option<Value>) {
    let mut parser = StreamParser::new(agent);
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(stdout) {
        for ev in parser.consume_event(Value::Object(map)) {
            parser.trace.record_chunk(&ev);
        }
    } else {
        for line in stdout.lines() {
            parser.feed_line(line, false);
        }
    }
    for line in stderr.lines() {
        parser.feed_line(line, true);
    }
    let (mut text, session, err) = parser.finalize(stdout, stderr);
    if text.is_empty() {
        if let Some(err) = err {
            text = format!("执行出错: {err}");
        } else {
            text = "CLI 执行结束，未返回可显示的消息".into();
        }
    }
    let trace = parser.to_trace(duration_ms);
    (text, session, trace)
}

pub(crate) fn decode_reply(agent: &str, stdout: &str, stderr: &str) -> (String, Option<String>) {
    let (text, session, _) = decode_reply_with_trace(agent, stdout, stderr, 0);
    (text, session)
}

fn bounded_log_slice(text: &str) -> String {
    if text.len() <= 65536 {
        return text.to_owned();
    }
    let head: String = text.chars().take(16384).collect();
    let tail_rev: String = text.chars().rev().take(16384).collect();
    let tail: String = tail_rev.chars().rev().collect();
    format!("{head}\n{tail}")
}

pub(crate) fn extract_session_id(agent: &str, stdout: &str, stderr: &str) -> Option<String> {
    let bounded_out = bounded_log_slice(stdout);
    let bounded_err = bounded_log_slice(stderr);
    let mut parser = StreamParser::new(agent);
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&bounded_out) {
        parser.consume_event(Value::Object(map));
    } else {
        for line in bounded_out.lines() {
            parser.feed_line(line, false);
        }
    }
    for line in bounded_err.lines() {
        parser.feed_line(line, true);
    }
    let (_, session, _) = parser.finalize(&bounded_out, &bounded_err);
    session
}

pub(crate) fn is_stale_session(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    ["no rollout found", "thread/resume failed", "failed to resume", "unexpected argument"]
        .iter().any(|&phrase| error.contains(phrase))
        || ((error.contains("session") || error.contains("conversation") || error.contains("thread"))
            && ["not found", "no such", "expired", "invalid", "unknown", "unrecognized"].iter().any(|&phrase| error.contains(phrase)))
}

/// 识别「CLI 未登录但退出码仍是 0」的静默失败。
/// 与 Node 端 `detectAgentAuthError` 同源；只看 stderr，避免误判 agent 正常输出里的业务词。
pub(crate) fn detect_agent_auth_error(raw: &str) -> Option<String> {
    const HINTS: [&str; 5] = ["authentication required", "please use /login", "not logged in", "login required", "invalid api key"];
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        let lower = trimmed.to_ascii_lowercase();
        if HINTS.iter().any(|hint| lower.contains(hint)) { return Some(trimmed.to_owned()); }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_auth_error_from_stderr_only() {
        assert!(detect_agent_auth_error("Authentication required. Please use /login command to sign in").is_some());
        assert!(detect_agent_auth_error("other output\nNOT LOGGED IN\n").is_some());
        assert!(detect_agent_auth_error("").is_none());
        assert!(detect_agent_auth_error("the code handles unauthorized requests").is_none());
    }

    #[test]
    fn parses_agy_stream_json_with_result_object_and_trace() {
        let stdout = concat!(
            r#"{"event":"init","conversation_id":"conv-agy-123456","init":{"model":"gemini-4-hydrogen-high","permission_mode":"request-review"}}"#, "\n",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-123456","step_index":0,"state":"DONE","step_type":"user_input"}}"#, "\n",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-123456","step_index":1,"state":"DONE","step_type":"thought","text_delta":"Thinking step"}}"#, "\n",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-123456","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hel"}}"#, "\n",
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-123456","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"lo!"}}"#, "\n",
            r#"{"event":"result","result":{"conversation_id":"conv-agy-123456","status":"SUCCESS","response":"Hello!","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}"#, "\n"
        );
        let mut parser = StreamParser::new("antigravity");
        let mut collected = Vec::new();
        for line in stdout.lines() {
            collected.extend(parser.feed_line(line, false));
        }
        assert!(collected.iter().any(|c| c["kind"] == "delta" && c["text"] == "Hel"));
        assert!(parser.saw_result);
        let (reply, session, err) = parser.finalize(stdout, "");
        assert_eq!(reply, "Hello!");
        assert_eq!(session.as_deref(), Some("conv-agy-123456"));
        assert!(err.is_none());
        let trace = parser.to_trace(1500).unwrap();
        assert_eq!(trace["durationMs"], 1500);
        assert_eq!(trace["usage"]["totalTokens"], 120);
        assert!(trace["steps"].as_array().unwrap().iter().any(|s| s["kind"] == "thought" && s["text"] == "Thinking step"));
    }
}
