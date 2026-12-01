use std::{collections::{BTreeMap,HashMap}, path::{Path,PathBuf}, sync::Mutex, time::Duration};
use serde_json::{json,Value};
use tokio::sync::mpsc::Sender;
use tokio_util::sync::CancellationToken;
use crate::{agent_params, agents, chat_store, command_writer, safe_exec::{self, Chunk, Request}, settings_store,
    state_files::{self as files, text, Error, Result}, template_store};

#[derive(Default)]
pub(crate) struct ChatService {
    active: Mutex<HashMap<(PathBuf,String), CancellationToken>>,
}

struct Active<'a> { service:&'a ChatService, key:(PathBuf,String) }
impl Drop for Active<'_> {
    fn drop(&mut self) { self.service.active.lock().unwrap_or_else(|p|p.into_inner()).remove(&self.key); }
}

impl ChatService {
    pub fn stop(&self,root:&Path,id:&str)->bool {
        let active=self.active.lock().unwrap_or_else(|p|p.into_inner());
        if let Some(token)=active.get(&(root.to_path_buf(),id.to_owned())) { token.cancel(); true } else { false }
    }
    pub fn has_running_processes(&self) -> bool {
        !self.active.lock().unwrap_or_else(|p|p.into_inner()).is_empty()
    }
    pub fn stop_all(&self) {
        for token in self.active.lock().unwrap_or_else(|p|p.into_inner()).values() { token.cancel(); }
    }
    pub fn is_active(&self,root:&Path,id:&str)->bool {
        self.active.lock().unwrap_or_else(|p|p.into_inner()).contains_key(&(root.to_path_buf(),id.to_owned()))
    }
    pub async fn send(&self,root:&Path,id:&str,body:&Value,settings:&Value,stream:Option<Sender<Chunk>>,cancel:CancellationToken)->Result<Value> {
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
        for field in ["model","effort","permission"] { effective[field]=body.get(field).unwrap_or(&chat.meta[field]).clone(); }
        if effective["permission"]=="auto" && body["riskConfirmed"]!=true && settings["allowAutoApprovalDefault"]!=true {
            return Err(Error::invalid("自动批准需要风险确认"));
        }
        agent_params::checked_settings(agent,&effective)?;
        let original_agent=chat.meta["cliSessionAgent"].as_str().or_else(||chat.meta["agent"].as_str()).map(agent_params::canonical);
        let mut session = if original_agent == Some(agent) && matches!(agent, "antigravity" | "gemini" | "codex") {
            chat.meta["cliSessionId"].as_str().filter(|session| agent_params::valid_session(session))
        } else { None };
        let user=chat_store::message(root,id,"user",content,None)?;
        if chat.meta["title"]=="新对话" { effective["title"]=json!(content.chars().take(30).collect::<String>()); }
        chat_store::update(root,id,&effective)?;
        let fallback=history(&chat.messages,content);
        let mut proxy=settings_store::proxy_env(settings);
        proxy.insert("GEMINI_CLI_TRUST_WORKSPACE".into(),"true".into());
        let mut context=if session.is_none() && !chat.messages.is_empty() {"history"} else {"native"};
        let reply=loop {
            let request=Request {command:command.clone(),whitelist:agents::whitelist(settings),
                args:agent_params::args(agent,&effective,if session.is_some() {content} else {&fallback},session,true)?,
                cwd:root.into(),env:proxy.clone(),timeout:Duration::from_secs(settings["chatTimeoutSeconds"].as_u64().unwrap_or(300).clamp(10,1800)),
                cancel:cancel.clone(),stream:stream.clone(),multiline:true};
            let output=safe_exec::execute(request).await;
            match output {
                Ok(output) if output.code==Some(0) => break Ok(output),
                Ok(output) if output.cancelled => break Err(Error::new(409,"会话已停止")),
                Ok(output) if output.timed_out => break Err(Error::new(408,"会话执行超时")),
                Ok(output) if session.is_some() && (stale_session(&output.stderr) || stale_session(&output.stdout)) => {
                    session=None;
                    context="history";
                    chat_store::update(root,id,&json!({"cliSessionId":null,"cliSessionAgent":null}))?;
                }
                _ => break Err(Error::new(400,"CLI 执行失败")),
            }
        };
        let reply=match reply {
            Ok(reply)=>reply,
            Err(error)=>{
                let _=chat_store::message(root,id,"assistant",&format!("执行出错: {}",error.message),Some(context));
                return Err(error);
            }
        };
        let (assistant,new_session)=decode_reply(agent,&reply.stdout,&reply.stderr);
        if let Some(session)=new_session { chat_store::update(root,id,&json!({"cliSessionId":session,"cliSessionAgent":agent}))?; }
        let assistant=chat_store::message(root,id,"assistant",&assistant,Some(context))?;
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

fn stale_session(error:&str)->bool {
    let error=error.to_ascii_lowercase();
    ["no rollout found", "thread/resume failed", "failed to resume", "unexpected argument"]
        .iter().any(|&phrase| error.contains(phrase))
        || ((error.contains("session") || error.contains("conversation") || error.contains("thread"))
            && ["not found", "no such", "expired", "invalid", "unknown", "unrecognized"].iter().any(|&phrase| error.contains(phrase)))
}

fn decode_reply(agent: &str, stdout: &str, stderr: &str) -> (String, Option<String>) {
    static SESSION: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let session_pattern = SESSION.get_or_init(|| regex::Regex::new(
        r"(?i)\b(?:conversation|session|thread)(?:[ _-]*id)?\s*[:=]\s*([a-z0-9][a-z0-9_-]{7,159})\b"
    ).unwrap());
    let mut messages = Vec::new();
    let mut deltas = String::new();
    let mut session = None;
    let mut structured = false;
    let mut consume = |event: Value| {
        if !event.is_object() { return; }
        structured = true;
        if let Some(found) = ["thread_id", "threadId", "session_id", "sessionId", "conversation_id", "conversationId"]
            .into_iter().filter_map(|key| event[key].as_str()).find(|value| agent_params::valid_session(value)) {
            session = Some(found.to_owned());
        }
        if agent == "gemini" && event["type"] == "message" && event["role"] == "assistant" {
            if let Some(content) = event["content"].as_str() { deltas.push_str(content); }
            return;
        }
        let text = if event["type"] == "item.completed" && event["item"]["type"] == "agent_message" {
            event["item"]["text"].as_str()
        } else {
            event["response"].as_str().or_else(|| event["result"].as_str())
        };
        if let Some(text) = text { messages.push(text.to_owned()); }
    };
    if let Ok(document) = serde_json::from_str::<Value>(stdout) {
        consume(document);
    } else {
        for line in stdout.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()) { consume(line); }
    }
    let session = session.or_else(|| [stderr, stdout].into_iter().find_map(|source| {
        session_pattern.captures(source).and_then(|captures| captures.get(1)).map(|m| m.as_str().to_owned())
    }));
    if !deltas.is_empty() && messages.is_empty() { messages.push(deltas); }
    if messages.is_empty() && !structured && !stdout.trim().is_empty() { messages.push(stdout.trim().to_owned()); }
    if messages.is_empty() { messages.push("CLI 执行结束，未返回可显示的消息".into()); }
    (messages.join("\n\n"), session)
}

pub(crate) fn create_card(root:&Path,id:&str,body:&Value,settings:&Value)->Result<Value> {
    let chat=chat_store::get(root,id)?;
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
