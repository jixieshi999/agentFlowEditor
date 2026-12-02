use std::{
    collections::{BTreeMap, HashMap},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use serde_json::{json, Value};
use tokio::sync::{mpsc::{self, Sender}, oneshot};
use tokio_util::sync::CancellationToken;
use crate::{
    chat_stream_parser::StreamEvent,
    process_tree,
    safe_exec,
    state_files::{Error, Result},
};

pub(crate) type ConfirmMap = Arc<Mutex<HashMap<(PathBuf, String, String), oneshot::Sender<Value>>>>;

pub(crate) struct AppServerOutput {
    pub stale_session: bool,
    pub stdout: String,
    pub session_id: Option<String>,
}

struct ChildGuard {
    child: Child,
    #[cfg(windows)]
    job: Option<process_tree::Job>,
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        drop(self.job.take());
        #[cfg(unix)]
        process_tree::kill_groups(&process_tree::descendant_groups(self.child.id()));
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct ConfirmScopeGuard {
    map: ConfirmMap,
    root: PathBuf,
    chat_id: String,
}

impl Drop for ConfirmScopeGuard {
    fn drop(&mut self) {
        let mut guard = self.map.lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|(r, c, _), _| !(r == &self.root && c == &self.chat_id));
    }
}

enum PipeMsg {
    Stdout(String),
    Stderr(String),
    StdoutClosed,
}

fn approval_policy_and_sandbox(permission: Option<&str>) -> (&'static str, &'static str) {
    match permission.unwrap_or("") {
        "plan" => ("never", "read-only"),
        "accept-edits" => ("on-request", "workspace-write"),
        "auto" => ("never", "workspace-write"),
        _ => ("untrusted", "workspace-write"),
    }
}

fn approval_options() -> Value {
    json!([
        {"id": "accept", "label": "允许本次", "style": "primary"},
        {"id": "acceptForSession", "label": "本会话始终允许", "style": "secondary"},
        {"id": "decline", "label": "拒绝并让 AI 调整", "style": "secondary"},
        {"id": "cancel", "label": "中止本轮", "style": "danger"}
    ])
}

fn build_confirm_payload(confirm_id: &str, method: &str, params: &Value) -> Option<Value> {
    match method {
        "item/commandExecution/requestApproval" | "execCommandApproval" => {
            let cmd = params["command"].as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" "))
                .or_else(|| params["command"].as_str().map(str::to_owned))
                .unwrap_or_default();
            Some(json!({
                "confirmId": confirm_id,
                "kind": "command",
                "agent": "codex",
                "title": "Codex 请求执行命令授权",
                "command": cmd,
                "cwd": params["cwd"].as_str().unwrap_or(""),
                "detail": params["reason"].as_str().unwrap_or("Codex 希望运行以上命令，是否允许？"),
                "options": approval_options()
            }))
        }
        "item/fileChange/requestApproval" | "applyPatchApproval" => {
            let files: Vec<String> = params["fileChanges"].as_object()
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            let mut details = Vec::new();
            if let Some(reason) = params["reason"].as_str().filter(|s| !s.is_empty()) {
                details.push(reason.to_owned());
            }
            if let Some(root) = params["grantRoot"].as_str().filter(|s| !s.is_empty()) {
                details.push(format!("申请根目录写入权限: {root}"));
            }
            Some(json!({
                "confirmId": confirm_id,
                "kind": "fileChange",
                "agent": "codex",
                "title": "Codex 请求文件修改授权",
                "files": files,
                "detail": if details.is_empty() { "Codex 希望修改或写入文件，是否允许？".into() } else { details.join("\n") },
                "options": approval_options()
            }))
        }
        "item/permissions/requestApproval" => {
            let mut details = Vec::new();
            if let Some(reason) = params["reason"].as_str().filter(|s| !s.is_empty()) {
                details.push(reason.to_owned());
            }
            if !params["permissions"].is_null() {
                details.push(params["permissions"].to_string());
            }
            Some(json!({
                "confirmId": confirm_id,
                "kind": "permissions",
                "agent": "codex",
                "title": "Codex 请求额外权限",
                "cwd": params["cwd"].as_str().unwrap_or(""),
                "detail": details.join("\n"),
                "options": [
                    {"id": "accept", "label": "仅本轮授予", "style": "primary"},
                    {"id": "acceptForSession", "label": "本会话授予", "style": "secondary"},
                    {"id": "decline", "label": "拒绝", "style": "danger"}
                ]
            }))
        }
        "item/tool/requestUserInput" => {
            Some(json!({
                "confirmId": confirm_id,
                "kind": "userInput",
                "agent": "codex",
                "title": "Codex 需要你的确认或输入",
                "detail": "请确认以下问题：",
                "questions": params["questions"]
            }))
        }
        _ => None,
    }
}

fn format_confirm_result(method: &str, params: &Value, answer: &Value) -> Value {
    let decision = answer["decision"].as_str()
        .filter(|d| matches!(*d, "accept" | "acceptForSession" | "decline" | "cancel"))
        .unwrap_or("decline");
    if method == "item/permissions/requestApproval" {
        if matches!(decision, "accept" | "acceptForSession") {
            let scope = if decision == "acceptForSession" { "session" } else { "turn" };
            return json!({"permissions": params["permissions"], "scope": scope});
        }
        return json!({"permissions": {}});
    }
    if method == "item/tool/requestUserInput" {
        return json!({"answers": if answer["answers"].is_object() { answer["answers"].clone() } else { json!({}) }});
    }
    json!({"decision": decision})
}

fn write_rpc_line(stdin: &mut ChildStdin, payload: &Value) -> Result<()> {
    let text = serde_json::to_string(payload)?;
    stdin.write_all(text.as_bytes())?;
    stdin.write_all(b"\n")?;
    stdin.flush()?;
    Ok(())
}

fn register_confirm(confirms: &ConfirmMap, root: &Path, chat_id: &str) -> (String, oneshot::Receiver<Value>) {
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    confirms.lock().unwrap_or_else(|p| p.into_inner())
        .insert((root.to_path_buf(), chat_id.to_owned(), id.clone()), tx);
    (id, rx)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn run(
    command: String,
    whitelist: Vec<String>,
    cwd: PathBuf,
    env: BTreeMap<String, String>,
    model: Option<String>,
    effort: Option<String>,
    permission: Option<String>,
    prompt: String,
    session_id: Option<String>,
    timeout: Duration,
    cancel: CancellationToken,
    events: Option<Sender<StreamEvent>>,
    confirms: ConfirmMap,
    root: PathBuf,
    chat_id: String,
) -> Result<AppServerOutput> {
    if cancel.is_cancelled() {
        return Err(Error::new(409, "会话已停止"));
    }

    let mut cmd = safe_exec::prepared_command(
        &command,
        &whitelist,
        vec!["app-server".into(), "--listen".into(), "stdio://".into()],
        &cwd,
        &env,
        false,
    )?;
    cmd.stdin(Stdio::piped());

    let mut child = cmd.spawn().map_err(|_| Error::new(500, "无法启动 Codex app-server 进程"))?;
    #[cfg(windows)]
    let job = match process_tree::Job::attach(&child) {
        Ok(job) => Some(job),
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::new(500, "无法保护 Windows 进程树"));
        }
    };

    let mut stdin = child.stdin.take().ok_or_else(|| Error::new(500, "无法打开 Codex 标准输入"))?;
    let stdout = child.stdout.take().ok_or_else(|| Error::new(500, "无法打开 Codex 标准输出"))?;
    let stderr = child.stderr.take().ok_or_else(|| Error::new(500, "无法打开 Codex 标准错误"))?;

    let _child_guard = ChildGuard {
        child,
        #[cfg(windows)]
        job,
    };
    let _confirm_guard = ConfirmScopeGuard {
        map: confirms.clone(),
        root: root.clone(),
        chat_id: chat_id.clone(),
    };

    let (pipe_tx, mut pipe_rx) = mpsc::unbounded_channel::<PipeMsg>();
    let out_tx = pipe_tx.clone();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            let clean = line.trim_end_matches(['\r', '\n']).to_owned();
            line.clear();
            if !clean.is_empty() && out_tx.send(PipeMsg::Stdout(clean)).is_err() {
                break;
            }
        }
        let _ = out_tx.send(PipeMsg::StdoutClosed);
    });
    let err_tx = pipe_tx.clone();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            let clean = line.trim_end_matches(['\r', '\n']).to_owned();
            line.clear();
            if !clean.is_empty() && err_tx.send(PipeMsg::Stderr(clean)).is_err() {
                break;
            }
        }
    });
    drop(pipe_tx);

    let (confirm_done_tx, mut confirm_done_rx) = mpsc::channel::<(Value, String, Value, Value)>(16);

    let mut next_id: i64 = 1;
    let init_id = next_id;
    next_id += 1;
    write_rpc_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "clientInfo": {"name": "agent-flow-editor", "title": "Agent Flow Editor", "version": "1.0.2"},
                "capabilities": Value::Null
            }
        }),
    )?;

    let (approval_policy, sandbox) = approval_policy_and_sandbox(permission.as_deref());
    let mut thread_req_id: Option<i64> = None;
    let mut turn_req_id: Option<i64> = None;
    let mut active_thread_id = session_id.clone();
    let mut deltas = String::new();
    let mut completed_messages: Vec<String> = Vec::new();
    let mut stderr_lines: Vec<String> = Vec::new();
    let mut last_error: Option<String> = None;
    let mut pending_confirm_count: usize = 0;

    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                return Err(Error::new(409, "会话已停止"));
            }
            _ = &mut deadline, if pending_confirm_count == 0 => {
                return Err(Error::new(408, "会话执行超时"));
            }
            done = confirm_done_rx.recv() => {
                if let Some((rpc_id, method, params, answer)) = done {
                    pending_confirm_count = pending_confirm_count.saturating_sub(1);
                    let result = format_confirm_result(&method, &params, &answer);
                    write_rpc_line(&mut stdin, &json!({"jsonrpc": "2.0", "id": rpc_id, "result": result}))?;
                    if let Some(tx) = &events {
                        let label = match answer["decision"].as_str() {
                            Some("acceptForSession") => "已批准（本会话生效）",
                            Some("accept") => "已允许本次",
                            Some("cancel") => "已中止",
                            _ => "已拒绝",
                        };
                        let _ = tx.send(StreamEvent::Chunk(json!({"kind": "status", "text": format!("交互确认完成: {label}")}))).await;
                    }
                    deadline.as_mut().reset(tokio::time::Instant::now() + timeout);
                }
            }
            msg = pipe_rx.recv() => {
                match msg {
                    None | Some(PipeMsg::StdoutClosed) => {
                        let detail = last_error.or_else(|| {
                            stderr_lines.iter().rev().find(|l| !l.to_ascii_lowercase().starts_with("warning:")).cloned()
                        }).unwrap_or_else(|| "codex 交互进程意外结束".into());
                        return Err(Error::new(400, detail));
                    }
                    Some(PipeMsg::Stderr(line)) => {
                        stderr_lines.push(line.clone());
                        if let Some(tx) = &events {
                            let _ = tx.send(StreamEvent::Chunk(json!({"kind": "raw", "stderr": true, "text": line}))).await;
                        }
                    }
                    Some(PipeMsg::Stdout(line)) => {
                        deadline.as_mut().reset(tokio::time::Instant::now() + timeout);
                        let Ok(val) = serde_json::from_str::<Value>(&line) else {
                            if let Some(tx) = &events {
                                let _ = tx.send(StreamEvent::Chunk(json!({"kind": "raw", "stderr": false, "text": line}))).await;
                            }
                            continue;
                        };

                        // 1. Response to one of our requests
                        if !val["id"].is_null() && val["method"].is_null() {
                            if !val["error"].is_null() {
                                let err_text = val["error"]["message"].as_str()
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| val["error"].to_string());
                                if val["id"].as_i64() == thread_req_id && session_id.is_some() {
                                    return Ok(AppServerOutput {
                                        stale_session: true,
                                        stdout: String::new(),
                                        session_id: None,
                                    });
                                }
                                return Err(Error::new(400, format!("Codex 执行失败: {err_text}")));
                            }
                            let id = val["id"].as_i64().unwrap_or(0);
                            if id == init_id {
                                write_rpc_line(&mut stdin, &json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))?;
                                let req_id = next_id;
                                next_id += 1;
                                thread_req_id = Some(req_id);
                                let mut params = json!({
                                    "cwd": cwd,
                                    "approvalPolicy": approval_policy,
                                    "sandbox": sandbox
                                });
                                if let Some(m) = model.as_deref().filter(|s| !s.is_empty()) {
                                    params["model"] = json!(m);
                                }
                                if let Some(sid) = session_id.as_deref() {
                                    params["threadId"] = json!(sid);
                                    write_rpc_line(&mut stdin, &json!({"jsonrpc": "2.0", "id": req_id, "method": "thread/resume", "params": params}))?;
                                } else {
                                    write_rpc_line(&mut stdin, &json!({"jsonrpc": "2.0", "id": req_id, "method": "thread/start", "params": params}))?;
                                }
                                continue;
                            }
                            if Some(id) == thread_req_id {
                                if let Some(tid) = val["result"]["thread"]["id"].as_str() {
                                    active_thread_id = Some(tid.to_owned());
                                }
                                if let Some(tx) = &events {
                                    let _ = tx.send(StreamEvent::Chunk(json!({"kind": "status", "text": "Codex 交互会话已就绪"}))).await;
                                }
                                let req_id = next_id;
                                next_id += 1;
                                turn_req_id = Some(req_id);
                                let mut params = json!({
                                    "threadId": active_thread_id.as_deref().unwrap_or(""),
                                    "input": [{"type": "text", "text": prompt}]
                                });
                                if let Some(eff) = effort.as_deref().filter(|s| !s.is_empty()) {
                                    params["effort"] = json!(eff);
                                }
                                write_rpc_line(&mut stdin, &json!({"jsonrpc": "2.0", "id": req_id, "method": "turn/start", "params": params}))?;
                                continue;
                            }
                            if Some(id) == turn_req_id {
                                continue;
                            }
                        }

                        // 2. Server-initiated interactive confirmation request
                        if !val["id"].is_null() && val["method"].is_string() {
                            let rpc_id = val["id"].clone();
                            let method = val["method"].as_str().unwrap_or("").to_owned();
                            let params = val["params"].clone();
                            let (confirm_id, rx) = register_confirm(&confirms, &root, &chat_id);
                            let Some(payload) = build_confirm_payload(&confirm_id, &method, &params) else {
                                write_rpc_line(&mut stdin, &json!({
                                    "jsonrpc": "2.0",
                                    "id": rpc_id,
                                    "error": {"code": -32601, "message": format!("Unsupported server request: {method}")}
                                }))?;
                                continue;
                            };
                            if let Some(tx) = &events {
                                let title = payload["title"].as_str().unwrap_or("确认授权").to_owned();
                                pending_confirm_count += 1;
                                let _ = tx.send(StreamEvent::Chunk(json!({"kind": "status", "text": format!("等待确认: {title}")}))).await;
                                let _ = tx.send(StreamEvent::Confirm(payload)).await;
                                let done_tx = confirm_done_tx.clone();
                                tokio::spawn(async move {
                                    let answer = rx.await.unwrap_or_else(|_| json!({"decision": "cancel"}));
                                    let _ = done_tx.send((rpc_id, method, params, answer)).await;
                                });
                            } else {
                                let result = format_confirm_result(&method, &params, &json!({"decision": "decline"}));
                                write_rpc_line(&mut stdin, &json!({"jsonrpc": "2.0", "id": rpc_id, "result": result}))?;
                            }
                            continue;
                        }

                        // 3. Server notifications
                        let method = val["method"].as_str().unwrap_or("");
                        let params = &val["params"];
                        match method {
                            "thread/started" => {
                                if let Some(tid) = params["thread"]["id"].as_str() {
                                    active_thread_id = Some(tid.to_owned());
                                }
                            }
                            "turn/started" => {
                                if let Some(tx) = &events {
                                    let _ = tx.send(StreamEvent::Chunk(json!({"kind": "status", "text": "Codex 正在分析处理..."}))).await;
                                }
                            }
                            "item/agentMessage/delta" => {
                                if let Some(delta) = params["delta"].as_str() {
                                    deltas.push_str(delta);
                                    if let Some(tx) = &events {
                                        let _ = tx.send(StreamEvent::Chunk(json!({"kind": "delta", "itemId": params["itemId"], "text": delta}))).await;
                                    }
                                }
                            }
                            "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
                                if let Some(delta) = params["delta"].as_str() {
                                    if let Some(tx) = &events {
                                        let _ = tx.send(StreamEvent::Chunk(json!({"kind": "thought", "itemId": params["itemId"], "text": delta}))).await;
                                    }
                                }
                            }
                            "item/commandExecution/outputDelta" => {
                                if let Some(delta) = params["delta"].as_str() {
                                    if let Some(tx) = &events {
                                        let _ = tx.send(StreamEvent::Chunk(json!({"kind": "tool_output", "itemId": params["itemId"], "text": delta}))).await;
                                    }
                                }
                            }
                            "item/started" | "item/completed" if params["item"].is_object() => {
                                let item = &params["item"];
                                let done = method == "item/completed";
                                let status = if item["status"] == "failed" { "error" } else if done { "done" } else { "active" };
                                match item["type"].as_str().unwrap_or("") {
                                    "commandExecution" => {
                                        let cmd_str = item["command"].as_array()
                                            .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(" "))
                                            .or_else(|| item["command"].as_str().map(str::to_owned))
                                            .unwrap_or_default();
                                        let title = if cmd_str.is_empty() { "执行命令".into() } else { format!("执行命令: {cmd_str}") };
                                        if let Some(tx) = &events {
                                            let _ = tx.send(StreamEvent::Chunk(json!({
                                                "kind": "tool", "itemId": item["id"], "title": title, "status": status,
                                                "detail": item["aggregatedOutput"].as_str().unwrap_or("")
                                            }))).await;
                                        }
                                    }
                                    "fileChange" => {
                                        let changes = item["changes"].as_array().map(|arr| {
                                            arr.iter().filter_map(|c| {
                                                let p = c["path"].as_str()?;
                                                let k = c["kind"].as_str().unwrap_or("edit");
                                                Some(format!("{k} {p}"))
                                            }).collect::<Vec<_>>().join("\n")
                                        }).unwrap_or_default();
                                        if let Some(tx) = &events {
                                            let _ = tx.send(StreamEvent::Chunk(json!({
                                                "kind": "tool", "itemId": item["id"], "title": "修改工作区文件", "status": status, "detail": changes
                                            }))).await;
                                        }
                                    }
                                    "mcpToolCall" | "dynamicToolCall" => {
                                        let title = format!(
                                            "工具调用: {}{}",
                                            item["server"].as_str().map(|s| format!("{s}/")).unwrap_or_default(),
                                            item["tool"].as_str().unwrap_or("tool")
                                        );
                                        if let Some(tx) = &events {
                                            let _ = tx.send(StreamEvent::Chunk(json!({"kind": "tool", "itemId": item["id"], "title": title, "status": status}))).await;
                                        }
                                    }
                                    "reasoning" if done => {
                                        let summary = item["summary"].as_array().into_iter().flatten()
                                            .chain(item["content"].as_array().into_iter().flatten())
                                            .filter_map(|v| v.as_str())
                                            .collect::<Vec<_>>()
                                            .join("\n");
                                        if !summary.is_empty() {
                                            if let Some(tx) = &events {
                                                let _ = tx.send(StreamEvent::Chunk(json!({
                                                    "kind": "thought", "itemId": item["id"], "text": summary, "status": "done", "replace": true
                                                }))).await;
                                            }
                                        }
                                    }
                                    "agentMessage" if done => {
                                        if let Some(text) = item["text"].as_str().filter(|s| !s.is_empty()) {
                                            completed_messages.push(text.to_owned());
                                            if deltas.is_empty() {
                                                if let Some(tx) = &events {
                                                    let _ = tx.send(StreamEvent::Chunk(json!({"kind": "delta", "itemId": item["id"], "text": text, "replace": true}))).await;
                                                }
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            "error" => {
                                if let Some(msg) = params["error"]["message"].as_str() {
                                    last_error = Some(msg.to_owned());
                                    if let Some(tx) = &events {
                                        let _ = tx.send(StreamEvent::Chunk(json!({"kind": "status", "stderr": true, "text": msg}))).await;
                                    }
                                }
                            }
                            "turn/completed" => {
                                let turn = &params["turn"];
                                match turn["status"].as_str().unwrap_or("") {
                                    "interrupted" => return Err(Error::new(409, "会话已停止")),
                                    "failed" => {
                                        let detail = turn["error"]["message"].as_str()
                                            .map(str::to_owned)
                                            .or(last_error)
                                            .unwrap_or_else(|| "Codex 执行失败".into());
                                        return Err(Error::new(400, detail));
                                    }
                                    _ => {
                                        let from_items: Vec<String> = turn["items"].as_array().into_iter().flatten()
                                            .filter(|it| it["type"] == "agentMessage")
                                            .filter_map(|it| it["text"].as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                                            .collect();
                                        let final_text = if !from_items.is_empty() {
                                            from_items.join("\n\n")
                                        } else if !completed_messages.is_empty() {
                                            completed_messages.join("\n\n")
                                        } else {
                                            deltas.clone()
                                        };
                                        return Ok(AppServerOutput {
                                            stale_session: false,
                                            stdout: final_text.trim().to_owned(),
                                            session_id: active_thread_id,
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_permissions_and_builds_approval_payloads() {
        assert_eq!(approval_policy_and_sandbox(Some("ask")), ("untrusted", "workspace-write"));
        assert_eq!(approval_policy_and_sandbox(Some("accept-edits")), ("on-request", "workspace-write"));
        assert_eq!(approval_policy_and_sandbox(Some("plan")), ("never", "read-only"));
        let cmd_req = build_confirm_payload("c1", "item/commandExecution/requestApproval", &json!({
            "command": ["npm", "test"],
            "cwd": "/repo",
            "reason": "Run tests"
        })).unwrap();
        assert_eq!(cmd_req["kind"], "command");
        assert_eq!(cmd_req["command"], "npm test");
        assert_eq!(
            format_confirm_result("item/permissions/requestApproval", &json!({"permissions": {"fs": "write"}}), &json!({"decision": "acceptForSession"})),
            json!({"permissions": {"fs": "write"}, "scope": "session"})
        );
    }
}
