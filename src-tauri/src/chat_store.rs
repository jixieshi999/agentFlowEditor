use std::{collections::BTreeSet,fs,path::{Path,PathBuf}};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use crate::state_files::{self as files,array,id,text,Error,Result};

pub(crate) struct Chat { pub meta:Value,pub messages:Vec<Value> }

fn path(root:&Path,chat:&str)->Result<PathBuf> { files::state_path(root,format!("chats/{}.jsonl",id(chat)?)) }

pub(crate) fn get(root:&Path,chat:&str)->Result<Chat> {
    let data=files::read_text(&path(root,chat)?,16*1024*1024)?;
    let mut meta=None;
    let mut messages=Vec::new();
    for item in data.lines().filter_map(|line|serde_json::from_str::<Value>(line).ok()) {
        match item["type"].as_str() {
            Some("meta") if meta.is_none() => meta=Some(item),
            Some("message") => messages.push(item),
            _=>{}
        }
    }
    Ok(Chat {meta:meta.ok_or_else(Error::missing)?,messages})
}

pub(crate) fn list(root:&Path)->Result<Vec<Value>> {
    let dir=files::state_path(root,"chats")?;
    if !dir.is_dir() { return Ok(vec![]); }
    let mut out=Vec::new();
    for entry in fs::read_dir(dir)?.flatten() {
        let name=entry.file_name();
        let Some(chat)=name.to_str().and_then(|s|s.strip_suffix(".jsonl")) else {continue;};
        if let Ok(Chat {meta,..})=get(root,chat) {
            out.push(json!({"id":meta["id"],"title":meta["title"],"agent":meta["agent"],"model":meta["model"],"effort":meta["effort"],
                "permission":meta["permission"],"createdAt":meta["createdAt"],"updatedAt":meta["updatedAt"],
                "cliSessionId":meta["cliSessionId"],"contextTaskId":meta["contextTaskId"],"contextTaskTitle":meta["contextTaskTitle"],"cardCount":array(&meta["cardIds"]).len()}));
        }
    }
    out.sort_by(|a,b|text(b,"updatedAt").cmp(&text(a,"updatedAt")));
    Ok(out)
}

pub(crate) fn create(root:&Path,body:&Value)->Result<Value> {
    let name=format!("chat-{}",uuid::Uuid::new_v4());
    create_named(root,body,&name,None)
}

pub(crate) fn for_task(root:&Path,task:&Value,settings:&Value)->Result<Value> {
    let workspace=root.to_string_lossy().into_owned();
    #[cfg(windows)]
    let workspace=workspace.to_lowercase();
    let name=format!("task-chat-{:x}",Sha256::digest(format!("{}\n{}",workspace,text(task,"id")).as_bytes()));
    match get(root,&name) {
        Ok(chat)=>return Ok(chat.meta),
        Err(error) if error.status==404=>{},
        Err(error)=>return Err(error),
    }
    match create_named(root,settings,&name,Some(task)) {
        Err(error) if error.status==409=>Ok(get(root,&name)?.meta),
        result=>result,
    }
}

fn create_named(root:&Path,body:&Value,name:&str,task:Option<&Value>)->Result<Value> {
    let now=files::now();
    let title=body["title"].as_str().map(str::trim).filter(|s|!s.is_empty()).unwrap_or("新对话");
    let mut meta=json!({"type":"meta","id":name,"title":title,"agent":body["agent"].as_str().unwrap_or("antigravity"),
        "model":body["model"],"effort":body["effort"],"permission":body["permission"],"createdAt":now,
        "updatedAt":now,"cliSessionId":null,"cardIds":[]});
    if let Some(task)=task {
        meta["contextTaskId"]=task["id"].clone();
        meta["contextTaskTitle"]=task["title"].clone();
        meta["title"]=json!(format!("💬 {}",text(task,"title")));
        meta["permission"]=json!("plan");
    }
    files::write_text(&path(root,&name)?,&format!("{}\n",serde_json::to_string(&meta)?),false)?;
    Ok(meta)
}

fn save(root:&Path,chat:&str,data:&Chat)->Result<()> {
    let mut lines=serde_json::to_string(&data.meta)?;
    lines.push('\n');
    for item in &data.messages {
        lines.push_str(&serde_json::to_string(item)?);
        lines.push('\n');
    }
    files::write_text(&path(root,chat)?,&lines,true)
}

pub(crate) fn update(root:&Path,chat:&str,patch:&Value)->Result<Value> {
    let mut data=get(root,chat)?;
    for key in ["title","agent","model","effort","permission","cliSessionId","cliSessionAgent"] {
        if let Some(value)=patch.get(key) {
            if key=="title" && !value.as_str().is_some_and(|s|!s.trim().is_empty()) { continue; }
            data.meta[key]=value.clone();
        }
    }
    if let Some(items)=patch["cardIds"].as_array() {
        let mut seen=BTreeSet::new();
        let merged:Vec<_>=array(&data.meta["cardIds"]).iter().chain(items).filter_map(Value::as_str)
            .filter(|id|seen.insert((*id).to_owned())).collect();
        data.meta["cardIds"]=json!(merged);
    }
    if data.meta["contextTaskId"].is_string() {data.meta["permission"]=json!("plan");}
    data.meta["updatedAt"]=json!(files::now());
    save(root,chat,&data)?;
    Ok(data.meta)
}

pub(crate) fn message(root:&Path,chat:&str,role:&str,content:&str,context:Option<&str>)->Result<Value> {
    message_with_trace(root, chat, role, content, context, None)
}

pub(crate) fn message_with_trace(root:&Path,chat:&str,role:&str,content:&str,context:Option<&str>,trace:Option<Value>)->Result<Value> {
    let mut data=get(root,chat)?;
    let at=files::now();
    let mut item=json!({"type":"message","id":format!("msg-{}",uuid::Uuid::new_v4()),"role":role,"content":content,"time":at});
    if let Some(context)=context { item["contextMode"]=json!(context); }
    if let Some(trace)=trace.filter(|v| v.is_object()) { item["trace"]=trace; }
    if fs::metadata(path(root,chat)?)?.len()>=5*1024*1024 {
        let remove=data.messages.len().saturating_sub(100);
        data.messages.drain(..remove);
    }
    data.messages.push(item.clone());
    data.meta["updatedAt"]=json!(at);
    save(root,chat,&data)?;
    Ok(item)
}

pub(crate) fn delete(root:&Path,chat:&str)->Result<()> {
    get(root,chat)?;
    files::delete_file(&path(root,chat)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_jsonl_metadata_and_history() {
        let dir=tempfile::tempdir().unwrap();
        let meta=create(dir.path(),&json!({"title":"会话","agent":"codex"})).unwrap();
        let id=meta["id"].as_str().unwrap();
        message(dir.path(),id,"user","你好",None).unwrap();
        update(dir.path(),id,&json!({"cliSessionId":"known"})).unwrap();
        assert_eq!(get(dir.path(),id).unwrap().messages[0]["content"],"你好");
        assert_eq!(list(dir.path()).unwrap()[0]["cliSessionId"],"known");
    }
}
