use std::{collections::{BTreeMap, HashMap}, path::{Path, PathBuf}, sync::Mutex, time::Duration};
use serde_json::{json, Value};
use tokio::sync::{mpsc::{self, Sender}, oneshot};
use tokio_util::sync::CancellationToken;
use crate::{
    agent_params,
    agents,
    chat_store,
    chat_stream_parser::{self, StreamEvent, StreamParser},
    codex_app_server::{self, ConfirmMap},
    command_writer,
    safe_exec::{self, Request},
    settings_store,
    state_files::{self as files, Error, Result},
    template_store,
};

#[derive(Default)]
pub(crate) struct ChatService {
    active: Mutex<HashMap<(PathBuf,String), CancellationToken>>,
    confirms: ConfirmMap,
}

struct Active<'a> { service:&'a ChatService, key:(PathBuf,String) }
impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.service.active.lock().unwrap_or_else(|p|p.into_inner()).remove(&self.key);
        let mut confirms = self.service.confirms.lock().unwrap_or_else(|p|p.into_inner());
        confirms.retain(|(r, c, _), _| !(r == &self.key.0 && c == &self.key.1));
    }
}

fn splice_agy_stream_flag(args: &mut Vec<String>) {
    if args.iter().any(|a| a == "--output-format") {
        return;
    }
    if let Some(idx) = args.iter().position(|a| a == "--print") {
        args.splice(idx..idx, ["--output-format".into(), "stream-json".into()]);
    } else {
        args.extend(["--output-format".into(), "stream-json".into()]);
    }
}

impl ChatService {
    pub fn stop(&self,root:&Path,id:&str)->bool {
        {
            let mut confirms = self.confirms.lock().unwrap_or_else(|p|p.into_inner());
            confirms.retain(|(r, c, _), _| !(r == root && c == id));
        }
        let active=self.active.lock().unwrap_or_else(|p|p.into_inner());
        if let Some(token)=active.get(&(root.to_path_buf(),id.to_owned())) { token.cancel(); true } else { false }
    }
    pub fn confirm(&self, root: &Path, id: &str, body: &Value) -> Result<()> {
        let confirm_id = body["confirmId"].as_str().filter(|s| !s.is_empty())
            .ok_or_else(|| Error::invalid("缺少 confirmId 参数"))?;
        let tx = self.confirms.lock().unwrap_or_else(|p| p.into_inner())
            .remove(&(root.to_path_buf(), id.to_owned(), confirm_id.to_owned()));
        let Some(tx) = tx else {
            return Err(Error::new(404, "未找到对应的待确认操作或操作已超时"));
        };
        let _ = tx.send(body.clone());
        Ok(())
    }
    pub fn has_running_processes(&self) -> bool {
        !self.active.lock().unwrap_or_else(|p|p.into_inner()).is_empty()
    }
    pub fn stop_all(&self) {
        {
            let mut confirms = self.confirms.lock().unwrap_or_else(|p|p.into_inner());
            confirms.clear();
        }
        for token in self.active.lock().unwrap_or_else(|p|p.into_inner()).values() { token.cancel(); }
    }
    pub fn is_active(&self,root:&Path,id:&str)->bool {
        self.active.lock().unwrap_or_else(|p|p.into_inner()).contains_key(&(root.to_path_buf(),id.to_owned()))
    }
    pub async fn send(&self,root:&Path,id:&str,body:&Value,settings:&Value,stream:Option<Sender<StreamEvent>>,task_context:Option<&str>,cancel:CancellationToken)->Result<Value> {
        let key=(root.to_path_buf(),id.to_owned());
        {
            let mut active=self.active.lock().unwrap_or_else(|p|p.into_inner());
            if active.contains_key(&key) { return Err(Error::new(409,"该对话正在执行")); }
            if active.len()>=5 { return Err(Error::new(429,"会话执行队列已满")); }
            active.insert(key.clone(),cancel.clone());
        }
        let _active=Active {service:self,key};
        let chat=chat_store::get(root,id)?;
        let content=body["content"].as_str().map(str::trim).filter(|s|!s.is_empty() && s.encode_utf16().count()<=8_192)
            .ok_or_else(||Error::invalid("消息不能为空或超过 8192 字符"))?;
        let selected=body["agent"].as_str().or_else(||chat.meta["agent"].as_str()).unwrap_or("antigravity");
        let agent=agent_params::canonical(selected);
        let command=agents::executable(agent,settings)?;
        let mut effective=json!({"agent":agent});
        for field in ["model","effort","permission"] {
            let val = body.get(field).unwrap_or(&chat.meta[field]);
            effective[field] = if field == "permission" && val.is_null() {
                settings["agentDefaults"][agent]["permission"].clone()
            } else {
                val.clone()
            };
        }
        let discussion=chat.meta["contextTaskId"].is_string();
        if discussion {
            if agent_params::capabilities(agent)["permission"]["plan"]["mapped"]!=true {
                return Err(Error::invalid("该 Agent 暂不支持只读讨论，请选择 Codex、Antigravity 或 Gemini"));
            }
            if task_context.is_none(){return Err(Error::invalid("关联任务不存在或不可访问"));}
            if body["generateCard"]==true{return Err(Error::invalid("卡片补充讨论不能生成新卡片"));}
            effective["permission"]=json!("plan");
        }
        if effective["permission"]=="auto" && body["riskConfirmed"]!=true && settings["allowAutoApprovalDefault"]!=true {
            return Err(Error::invalid("自动批准需要风险确认"));
        }
        agent_params::checked_settings(agent,&effective)?;
        let original_agent=chat.meta["cliSessionAgent"].as_str().or_else(||chat.meta["agent"].as_str()).map(agent_params::canonical);
        let mut session: Option<String> = if original_agent == Some(agent) && matches!(agent, "antigravity" | "gemini" | "codex") {
            chat.meta["cliSessionId"].as_str().filter(|session| agent_params::valid_session(session)).map(str::to_owned)
        } else { None };
        let user=chat_store::message(root,id,"user",content,None)?;
        if chat.meta["title"]=="新对话" { effective["title"]=json!(content.chars().take(30).collect::<String>()); }
        chat_store::update(root,id,&effective)?;
        let current=if let Some(context)=task_context {format!("{context}\n\n[当前用户提问]\n{content}")}else{content.to_owned()};
        let fallback=history(&chat.messages,&current);
        let mut proxy=settings_store::proxy_env(settings);
        proxy.insert("GEMINI_CLI_TRUST_WORKSPACE".into(),"true".into());
        let timeout_secs = settings["chatTimeoutSeconds"].as_u64().unwrap_or(600).clamp(30,3600);
        let mut context=if session.is_none() && !chat.messages.is_empty() {"history"} else {"native"};
        let turn_started = std::time::Instant::now();

        let result_tuple: Result<(String, Option<String>, Option<Value>)> = loop {
            if agent == "codex" && stream.is_some() {
                let prompt = if session.is_some() { &current } else { &fallback };
                let app_res = codex_app_server::run(
                    command.clone(),
                    agents::whitelist(settings),
                    root.to_path_buf(),
                    proxy.clone(),
                    effective["model"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
                    effective["effort"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
                    effective["permission"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
                    prompt.to_owned(),
                    session.clone(),
                    Duration::from_secs(timeout_secs),
                    cancel.clone(),
                    stream.clone(),
                    self.confirms.clone(),
                    root.to_path_buf(),
                    id.to_owned(),
                ).await;
                match app_res {
                    Ok(out) if out.stale_session && session.is_some() => {
                        session = None;
                        context = "history";
                        chat_store::update(root,id,&json!({"cliSessionId":null,"cliSessionAgent":null}))?;
                        if let Some(tx) = &stream {
                            let _ = tx.send(StreamEvent::Chunk(json!({"kind": "status", "text": "原 Codex 会话已过期，正在以完整上下文重建..."}))).await;
                        }
                        continue;
                    }
                    Ok(out) => {
                        let text = if out.stdout.trim().is_empty() {
                            "CLI 执行结束，未返回可显示的消息".to_owned()
                        } else {
                            out.stdout
                        };
                        break Ok((text, out.session_id.or(session.clone()), out.trace));
                    }
                    Err(e) => break Err(e),
                }
            }

            let mut args = agent_params::args(agent, &effective, if session.is_some() { &current } else { &fallback }, session.as_deref(), true)?;
            if agent == "antigravity" && stream.is_some() {
                splice_agy_stream_flag(&mut args);
            }

            let attempt_cancel = cancel.child_token();
            let (raw_tx, mut raw_rx) = mpsc::channel::<safe_exec::Chunk>(256);
            let request = Request {
                command: command.clone(),
                whitelist: agents::whitelist(settings),
                args,
                cwd: root.into(),
                env: proxy.clone(),
                timeout: Duration::from_secs(timeout_secs),
                cancel: attempt_cancel.clone(),
                stream: stream.as_ref().map(|_| raw_tx),
                multiline: true,
            };

            if stream.is_none() {
                let output = safe_exec::execute(request).await;
                match output {
                    Ok(output) if output.code==Some(0) => break Ok(chat_stream_parser::decode_reply_with_trace(agent, &output.stdout, &output.stderr, turn_started.elapsed().as_millis() as u64)),
                    Ok(output) if output.cancelled => break Err(Error::new(409,"会话已停止")),
                    Ok(output) if output.timed_out => break Err(Error::new(408,"会话执行超时")),
                    Ok(output) if session.is_some() && (chat_stream_parser::is_stale_session(&output.stderr) || chat_stream_parser::is_stale_session(&output.stdout)) => {
                        session = None;
                        context = "history";
                        chat_store::update(root,id,&json!({"cliSessionId":null,"cliSessionAgent":null}))?;
                    }
                    _ => break Err(Error::new(400,"CLI 执行失败")),
                }
            } else {
                let ui_tx = stream.as_ref().expect("checked stream is some");
                let mut parser = StreamParser::new(agent);
                let (stall_tx, mut stall_rx) = mpsc::channel::<Value>(2);
                let is_agy_ask = agent == "antigravity"
                    && matches!(effective["permission"].as_str(), None | Some("") | Some("ask"));
                let mut stall_armed = is_agy_ask;
                let mut stall_prompted = false;
                let mut raw_open = true;
                let mut restart_permission: Option<String> = None;
                let mut cancel_reason: Option<Error> = None;

                let stall_sleep = tokio::time::sleep(Duration::from_secs(35));
                tokio::pin!(stall_sleep);
                let exec_fut = safe_exec::execute(request);
                tokio::pin!(exec_fut);

                let exec_res = loop {
                    tokio::select! {
                        biased;
                        res = &mut exec_fut => break res,
                        raw = raw_rx.recv(), if raw_open => {
                            match raw {
                                Some(chunk) => {
                                    for normalized in parser.feed_line(&chunk.text, chunk.stderr) {
                                        let _ = ui_tx.send(StreamEvent::Chunk(normalized)).await;
                                    }
                                    if parser.saw_result {
                                        stall_armed = false;
                                    } else if is_agy_ask && !stall_prompted {
                                        stall_armed = true;
                                        let secs = if parser.saw_init { 25 } else { 35 };
                                        stall_sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(secs));
                                    }
                                }
                                None => {
                                    raw_open = false;
                                }
                            }
                        }
                        _ = &mut stall_sleep, if is_agy_ask && stall_armed && !stall_prompted && !parser.saw_result => {
                            stall_prompted = true;
                            stall_armed = false;
                            let cid = uuid::Uuid::new_v4().to_string();
                            let (otx, orx) = oneshot::channel();
                            self.confirms.lock().unwrap_or_else(|p| p.into_inner())
                                .insert((root.to_path_buf(), id.to_owned(), cid.clone()), otx);
                            let _ = ui_tx.send(StreamEvent::Confirm(json!({
                                "confirmId": cid,
                                "kind": "escalation",
                                "agent": "antigravity",
                                "title": "Antigravity CLI 处于 ask 模式且暂无响应",
                                "detail": "agy 当前运行在无头询问模式 (request-review)，若工具或文件修改需要确认则会在此暂停。您可以切换权限重试或继续等待：",
                                "options": [
                                    {"id": "accept-edits", "label": "允许编辑并重试 (accept-edits)", "style": "primary"},
                                    {"id": "auto", "label": "自动批准并重试 (auto)", "style": "danger"},
                                    {"id": "wait", "label": "继续等待 60 秒", "style": "secondary"},
                                    {"id": "cancel", "label": "中止本轮", "style": "danger"}
                                ]
                            }))).await;
                            let forward_tx = stall_tx.clone();
                            tokio::spawn(async move {
                                let ans = orx.await.unwrap_or_else(|_| json!({"decision": "cancel"}));
                                let _ = forward_tx.send(ans).await;
                            });
                        }
                        ans = stall_rx.recv() => {
                            if let Some(answer) = ans {
                                if parser.saw_result || cancel.is_cancelled() {
                                    continue;
                                }
                                let choice = answer["decision"].as_str().or_else(|| answer["choice"].as_str()).unwrap_or("wait");
                                match choice {
                                    "accept-edits" | "auto" => {
                                        restart_permission = Some(choice.to_owned());
                                        let _ = ui_tx.send(StreamEvent::Chunk(json!({"kind": "status", "text": format!("正在切换为 {choice} 权限重新执行...")}))).await;
                                        attempt_cancel.cancel();
                                    }
                                    "cancel" => {
                                        cancel_reason = Some(Error::new(409, "用户取消了等待授权的对话"));
                                        attempt_cancel.cancel();
                                    }
                                    _ => {
                                        stall_prompted = false;
                                        stall_armed = true;
                                        stall_sleep.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(60));
                                    }
                                }
                            }
                        }
                    }
                };

                while let Ok(chunk) = raw_rx.try_recv() {
                    for normalized in parser.feed_line(&chunk.text, chunk.stderr) {
                        let _ = ui_tx.send(StreamEvent::Chunk(normalized)).await;
                    }
                }

                if let Some(next_perm) = restart_permission {
                    if !cancel.is_cancelled() {
                        effective["permission"] = json!(next_perm);
                        continue;
                    }
                }
                if let Some(err) = cancel_reason {
                    break Err(err);
                }

                match exec_res {
                    Ok(output) if output.code == Some(0) => {
                        let (mut text, found_sess, err_msg) = parser.finalize(&output.stdout, &output.stderr);
                        if text.is_empty() {
                            if let Some(err_msg) = err_msg {
                                break Err(Error::new(400, format!("{agent} 返回错误: {err_msg}")));
                            }
                            text = "CLI 执行结束，未返回可显示的消息".into();
                        }
                        let trace = parser.to_trace(turn_started.elapsed().as_millis() as u64);
                        break Ok((text, found_sess, trace));
                    }
                    Ok(output) if output.cancelled => break Err(Error::new(409, "会话已停止")),
                    Ok(output) if output.timed_out => break Err(Error::new(408, "会话执行超时")),
                    Ok(output) if session.is_some() && (chat_stream_parser::is_stale_session(&output.stderr) || chat_stream_parser::is_stale_session(&output.stdout)) => {
                        session = None;
                        context = "history";
                        chat_store::update(root,id,&json!({"cliSessionId":null,"cliSessionAgent":null}))?;
                    }
                    Ok(output) => {
                        let detail = output.stderr.lines().chain(output.stdout.lines())
                            .map(str::trim)
                            .find(|l| !l.is_empty() && !l.to_ascii_lowercase().starts_with("warning:"))
                            .map(str::to_owned);
                        break Err(Error::new(400, detail.map(|d| format!("CLI 执行失败: {d}")).unwrap_or_else(|| "CLI 执行失败".into())));
                    }
                    Err(e) => break Err(e),
                }
            }
        };

        let (assistant, new_session, trace) = match result_tuple {
            Ok(tuple) => tuple,
            Err(error) => {
                let _ = chat_store::message(root,id,"assistant",&format!("执行出错: {}",error.message),Some(context));
                return Err(error);
            }
        };
        if let Some(session)=new_session { chat_store::update(root,id,&json!({"cliSessionId":session,"cliSessionAgent":agent}))?; }
        let assistant=chat_store::message_with_trace(root,id,"assistant",&assistant,Some(context),trace)?;
        let card=if body["generateCard"]==true { Some(create_card(root,id,body,settings)?) } else { None };
        Ok(json!({"success":true,"userMessage":user,"assistantMessage":assistant,"contextMode":context,"card":card}))
    }
}

fn history(messages:&[Value],content:&str)->String {
    let mut lines:Vec<_>=messages.iter().rev().filter(|value| {
        value["content"].as_str().is_some_and(|s|!s.starts_with("执行出错:")&&!s.starts_with('❌'))
    }).take(6).map(|value|{
        let role=if value["role"]=="user" {"用户"} else {"助手"};
        let excerpt=value["content"].as_str().unwrap_or_default().chars().take(600).collect::<String>();
        format!("{role}: {excerpt}")
    }).collect();
    lines.reverse();
    format!("遵守任务卡片与回馈协议。\n{}\n\n[当前用户提问]\n{content}",lines.join("\n"))
}

#[cfg(test)]
fn stale_session(error:&str)->bool {
    chat_stream_parser::is_stale_session(error)
}

#[cfg(test)]
fn decode_reply(agent: &str, stdout: &str, stderr: &str) -> (String, Option<String>) {
    chat_stream_parser::decode_reply(agent, stdout, stderr)
}

pub(crate) fn create_card(root:&Path,id:&str,body:&Value,settings:&Value)->Result<Value> {
    let chat=chat_store::get(root,id)?;
    if chat.meta["contextTaskId"].is_string(){return Err(Error::invalid("卡片补充讨论不能生成新卡片"));}
    let content=body["content"].as_str().map(str::trim).filter(|s|!s.is_empty())
        .ok_or_else(||Error::invalid("任务内容不能为空"))?;
    let title=content.chars().take(40).map(|c|if c.is_control(){' '}else{c}).collect::<String>();
    let task=format!("chat-{}",uuid::Uuid::new_v4());
    let subdirectory=settings["taskSubdirectory"].as_str().unwrap_or("tasks");
    let agent=body["agent"].as_str().or_else(||chat.meta["agent"].as_str()).unwrap_or("antigravity");
    let agent=agent_params::canonical(agent);
    let mut record=json!({"title":title,"source":if agent=="antigravity" {"agy"} else {agent},"agent":agent,"conversationId":id,
        "autoTrigger":body["autoTrigger"]!=false});
    for key in ["model","effort","permission"] { record[key]=body.get(key).unwrap_or(&chat.meta[key]).clone(); }
    let values=agent_params::effective(&record,&json!({}),settings);
    let mut card=template_store::new_card(&task,subdirectory,&record,settings);
    card["taskDocContent"]=json!(format!("# {title}\n\n## 任务需求\n\n{content}\n"));
    let prompt=command_writer::task_prompt(&task,&card);
    let args=agent_params::args(agent,&values,&prompt,None,false)?;
    let command=agents::executable(agent,settings)?;
    let line=command_writer::format_line(&command,&args);
    let preview=command_writer::update("",&line,&prompt,root,&[],card["autoTrigger"]==true)?;
    let dir=files::managed_task_dir(root,subdirectory)?;
    template_store::create_files(root,subdirectory,&[card],&BTreeMap::from([(task.clone(),preview)]))?;
    chat_store::update(root,id,&json!({"cardIds":[task]}))?;
    Ok(json!({"cardId":task,"cardPath":dir.join(format!("{task}.json")),"commandPath":dir.join(format!("{task}.command.txt")),"title":title}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_native_reply_and_omits_failed_history() {
        let text=r#"{"type":"thread.started","thread_id":"test-1"}
{"type":"item.completed","item":{"type":"agent_message","text":"回复"}}"#;
        assert_eq!(decode_reply("codex",text,""),("回复".into(),Some("test-1".into())));
        assert!(!history(&[json!({"content":"执行出错: 秘密"})],"当前").contains("秘密"));
        assert!(stale_session("session not found"));
        assert!(stale_session("no rollout found"));
    }
    #[test]
    fn reads_agy_text_and_gemini_streaming_session() {
        assert_eq!(decode_reply("antigravity", "hello", "conversation_id: agy-sess-abcdef123"),
            ("hello".into(), Some("agy-sess-abcdef123".into())));
        let output = r#"{"type":"init","session_id":"gemini-session-123"}
{"type":"message","role":"user","content":"prompt"}
{"type":"message","role":"assistant","content":"hello","delta":true}
{"type":"message","role":"assistant","content":" there","delta":true}"#;
        assert_eq!(decode_reply("gemini", output, ""), ("hello there".into(), Some("gemini-session-123".into())));
    }
}
