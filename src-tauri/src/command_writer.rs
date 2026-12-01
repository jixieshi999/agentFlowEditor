use std::{collections::BTreeMap, path::Path};
use serde_json::{json,Value};
use crate::state_files::{self as files, Error, Result};

fn sections(source: &str) -> BTreeMap<&str,(usize,usize)> {
    let mut sections = BTreeMap::new();
    let mut offset = 0;
    let mut open = None;
    for line in source.split_inclusive('\n') {
        let heading = line.trim().trim_start_matches('\u{feff}');
        if let Some(key) = heading.strip_prefix('【').and_then(|s|s.strip_suffix('】')) {
            if let Some((prior,start)) = open.replace((key,offset+line.len())) { sections.insert(prior,(start,offset)); }
        }
        offset += line.len();
    }
    if let Some((key,start)) = open { sections.insert(key,(start,source.len())); }
    sections
}

pub(crate) fn parse(source: &str, path: &Path) -> Result<Value> {
    let sections = sections(source);
    let body = |key:&str| -> &str { sections.get(key).map(|(a,b)|source[*a..*b].trim()).unwrap_or_default() };
    let managed = if sections.contains_key("任务提示词") {
        let prompt: String = serde_json::from_str(body("任务提示词"))?;
        if prompt.trim().is_empty() { return Err(Error::invalid("托管提示词无效")); }
        Some(prompt)
    } else { None };
    let conditions = body("前置条件");
    let auto = conditions.contains("自动触发模式: 开启") || conditions.to_ascii_lowercase().contains("autotrigger: true");
    Ok(json!({"filePath":path,"commandLineText":body("命令"),"conditionsText":conditions,"returnValue":body("返回值"),
        "managedPrompt":managed,"settingsSynced":body("执行设置同步")=="v1","hasCommandSection":sections.contains_key("命令"),
        "autoTrigger":auto,"raw":source}))
}

pub(crate) fn read(path: &Path) -> Result<Value> { parse(&files::read_text(path,512*1024)?,path) }

pub(crate) fn task_prompt(task:&str, card:&Value) -> String {
    let doc=card["taskDoc"].as_str().unwrap_or("任务单");
    let feedback=card["feedbackDoc"].as_str().unwrap_or("回馈文件");
    let done=card["doneMarker"].as_str().unwrap_or("DONE");
    format!("执行任务 {task}。先读取 AGENT_TASK_INPUT 指向的 JSON，再阅读 {doc}。逐阶段追加 PROGRESS: 到 {feedback}。\
        验证通过后按卡片契约写入参数文档（runId 取自 AGENT_TASK_RUN_ID），再写独立完成标记 {done}。阻塞时写 BLOCKED: 和原因。")
}

pub(crate) fn format_line(command: &str, args:&[String]) -> String {
    std::iter::once(command).chain(args.iter().map(String::as_str)).map(|value|{
        if !value.is_empty() && value.chars().all(|c|!c.is_whitespace()&&!matches!(c,'"'|'\'')) { value.to_owned() }
        else { serde_json::to_string(value).expect("strings serialize") }
    }).collect::<Vec<_>>().join(" ")
}

pub(crate) fn tokenize(command: &str) -> Result<Vec<String>> {
    if command.len()>128*1024 { return Err(Error::invalid("命令过长")); }
    let mut tokens=Vec::new();
    let mut token=String::new();
    let mut present=false;
    let mut quote=None;
    let mut chars=command.chars().peekable();
    while let Some(ch)=chars.next() {
        match quote {
            Some(end) if ch==end => quote=None,
            Some('"') if ch=='\\' => {
                match chars.peek().copied() {
                    Some('"'|'\\') => token.push(chars.next().unwrap()),
                    Some('n'|'r'|'t') => {
                        if let Some(value) = chars.next() { token.push(match value {'n'=>'\n','r'=>'\r',_=>'\t'}); }
                    }
                    _ => token.push(ch),
                }
            }
            Some(_) => token.push(ch),
            None if ch=='"'||ch=='\'' => { quote=Some(ch); present=true; }
            None if ch.is_whitespace() => {
                if present { tokens.push(std::mem::take(&mut token)); present=false; }
            }
            None if matches!(ch,'|'|'&'|'<'|'>'|';'|'`') => return Err(Error::invalid("命令不得包含 shell 操作符")),
            None => { token.push(ch); present=true; }
        }
    }
    if quote.is_some() { return Err(Error::invalid("命令引号未闭合")); }
    if present { tokens.push(token); }
    if tokens.is_empty() { return Err(Error::invalid("缺少命令")); }
    Ok(tokens)
}

pub(crate) fn update(source:&str,line:&str,prompt:&str,workspace:&Path,parents:&[String],auto_trigger:bool)->Result<String> {
    let newline=if source.contains("\r\n") {"\r\n"} else {"\n"};
    let mut out=source.to_owned();
    if source.trim().is_empty() {
        out=["【命令】",line,"","【前置条件】",&format!("- 工作目录: {}",workspace.display()),
            &format!("- 依赖前置任务: {}",if parents.is_empty(){"无".into()}else{parents.join(", ")}),
            &format!("- 自动触发模式: {}",if auto_trigger {"开启"} else {"未开启"}),"","【返回值】","等待执行完成",""].join(newline);
    } else {
        let (start,end)=sections(source).get("命令").copied().ok_or_else(||Error::invalid("command.txt 缺少【命令】节"))?;
        out.replace_range(start..end,&format!("{line}{newline}{newline}"));
    }
    let encoded=serde_json::to_string(prompt)?;
    if let Some((start,end))=sections(&out).get("任务提示词").copied() {
        out.replace_range(start..end,&format!("{encoded}{newline}{newline}"));
    } else { out.push_str(&format!("{newline}【任务提示词】{newline}{encoded}{newline}")); }
    if !sections(&out).contains_key("执行设置同步") { out.push_str(&format!("{newline}【执行设置同步】{newline}v1{newline}")); }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn updates_command_without_losing_return_or_unknown_sections() {
        let prior="【命令】\r\ncodex old\r\n\r\n【返回值】\r\nprevious\r\n【附录】\r\nkeep\r\n";
        let line=format_line("codex",&["two words".into(),"line\ntwo".into()]);
        let next=update(prior,&line,"prompt",Path::new("work"),&[],false).unwrap();
        let data=parse(&next,Path::new("test")).unwrap();
        assert!(next.contains("【附录】\r\nkeep"));
        assert_eq!(data["returnValue"],"previous");
        assert_eq!(tokenize(&line).unwrap(),["codex","two words","line\ntwo"]);
        assert!(tokenize("codex hi & whoami").is_err());
    }
}
