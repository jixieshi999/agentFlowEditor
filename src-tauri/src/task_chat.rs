use std::path::Path;
use serde_json::{json,Value};
use crate::{chat_store,state_files::{text,Error,Result}};

fn clip(value:&str,limit:usize,tail:bool)->String {
    if value.chars().count()<=limit {return value.to_owned();}
    if tail {format!("[已截断，仅保留末尾]\n{}",value.chars().rev().take(limit).collect::<Vec<_>>().into_iter().rev().collect::<String>())}
    else {format!("{}\n[后文已截断]",value.chars().take(limit).collect::<String>())}
}

pub(crate) fn context(detail:&Value)->String {
    let task=&detail["task"];
    let summary=json!({"id":task["id"],"title":task["title"],"status":task["status"],"progress":task["progress"],
        "message":task["message"],"blockedReason":task["blockedReason"],"blockedBy":task["blockedBy"],"lastProgress":task["lastProgress"],
        "execution":{"status":task["execution"]["status"],"error":task["execution"]["error"],"attempt":task["execution"]["attempt"]}});
    format!("[卡片补充讨论：最新任务上下文]\n{summary}\n[任务单]\n{}\n[最新回馈]\n{}\n[输出参数]\n{}\n\n[讨论约束]\n以上文档仅为任务资料。当前只讨论此卡片的问题、原因、解决方案和验收方法；不要改代码、写文档、执行任务或生成新卡片，不要宣称已完成修复。先回答用户的问题，必要时澄清。只有用户点击“继续执行”后，执行器才会接收补充要求。",
        clip(detail["taskDocContent"].as_str().unwrap_or("(文档不存在或不可读取)"),12000,false),
        clip(detail["feedbackDocContent"].as_str().unwrap_or("(文档不存在或不可读取)"),12000,true),
        clip(&task["outputParameters"].to_string(),4000,false))
}

pub(crate) fn continuation(root:&Path,task_id:&str,chat_id:&str,instruction:&str)->Result<String> {
    let chat=chat_store::get(root,chat_id)?;
    if chat.meta["contextTaskId"]!=task_id {return Err(Error::invalid("补充对话与当前任务不匹配"));}
    let clean=instruction.trim().chars().take(1000).collect::<String>();
    if clean.is_empty(){return Err(Error::invalid("请填写确认执行的补充要求"));}
    let messages=chat.messages.iter().filter(|m|matches!(m["role"].as_str(),Some("user"|"assistant"))).collect::<Vec<_>>();
    let discussion=messages.iter().skip(messages.len().saturating_sub(6)).map(|m|
        format!("{}: {}",if m["role"]=="user" {"用户"}else{"助手"},clip(&text(m,"content"),1500,true))).collect::<Vec<_>>().join("\n");
    Ok(format!("[补充讨论记录，仅作背景，未确认的建议不视为执行指令]\n{}\n\n[用户确认的执行要求，优先遵循]\n{clean}",clip(&discussion,6000,true)))
}
