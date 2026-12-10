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

pub(crate) fn continue_prompt(
    task: &str,
    card: &Value,
    resume_context_file: &Path,
    resume_mode: &str,
    instruction: Option<&str>,
) -> String {
    let doc = card["taskDoc"].as_str().unwrap_or("任务单");
    let feedback = card["feedbackDoc"].as_str().unwrap_or("回馈文件");
    let done = card["doneMarker"].as_str().unwrap_or("DONE");
    let ctx = resume_context_file.to_string_lossy().replace('\\', "/");
    let clean_note: String = instruction
        .unwrap_or("")
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(8192)
        .collect::<String>()
        .trim()
        .to_owned();
    let extra = if clean_note.is_empty() {
        String::new()
    } else {
        format!(" 补充纠偏要求：{clean_note}。")
    };
    if resume_mode == "native" {
        format!(
            "继续执行未完成任务 {task}（保留当前会话上下文与工作区改动，先查阅断点上下文 {ctx} 了解失败现场与进度，勿重复已完成阶段）。先核对 AGENT_TASK_INPUT 与 {doc}，追加 PROGRESS: 到 {feedback}，全部通过后按契约写入参数文档（runId 取自 AGENT_TASK_RUN_ID）并写独立完成标记 {done}。{extra}"
        )
    } else {
        format!(
            "上一轮任务 {task} 未完成或失败，请从断点继续执行：先读取断点上下文 {ctx}（含已完成阶段 PROGRESS 与失败现场），检查当前工作区改动与 {doc}，接着剩余步骤推进，切勿覆盖已完成进度。追加 PROGRESS: 到 {feedback}，验证通过后写参数文档（runId 取自 AGENT_TASK_RUN_ID）并输出 {done}。{extra}"
        )
    }
}

pub(crate) fn resume_context_markdown(
    task_id: &str,
    card: &Value,
    resume_mode: &str,
    prior_error: Option<&str>,
    prior_exit_code: Option<i32>,
    progress_lines: &[String],
    completed_stages: usize,
    log_tail: &str,
    instruction: Option<&str>,
) -> String {
    let title = card["title"].as_str().unwrap_or(task_id);
    let task_doc = card["taskDoc"].as_str().unwrap_or("任务单");
    let feedback_doc = card["feedbackDoc"].as_str().unwrap_or("回馈文件");
    let done_marker = card["doneMarker"].as_str().unwrap_or("DONE");
    let total_stages = card["totalStages"].as_u64();
    let stage_summary = match total_stages {
        Some(total) => format!("{completed_stages}/{total}"),
        None => completed_stages.to_string(),
    };
    let progress_block = if progress_lines.is_empty() {
        "- （暂无已记录的阶段 PROGRESS，请先检查工作区改动与反馈文档现状）".to_owned()
    } else {
        let start = progress_lines.len().saturating_sub(20);
        progress_lines[start..].iter().map(|line| format!("- {line}")).collect::<Vec<_>>().join("\n")
    };
    let mut lines = vec![
        format!("# 任务断点续跑上下文 ({task_id})"),
        String::new(),
        format!("- 任务标题：{title}"),
        format!(
            "- 续跑模式：{}",
            if resume_mode == "native" { "原生会话续跑 (native)" } else { "上下文断点续跑 (context)" }
        ),
        format!("- 任务单文档：{task_doc}"),
        format!("- 回馈文档：{feedback_doc}"),
        format!("- 完成标记：{done_marker}"),
    ];
    if let Some(output_doc) = card["outputDoc"].as_str().filter(|s| !s.is_empty()) {
        lines.push(format!("- 输出参数文档：{output_doc}"));
    }
    lines.extend([
        String::new(),
        "## 上一轮失败 / 中断信息".to_owned(),
        format!("- 退出码：{}", prior_exit_code.map_or_else(|| "未知".to_owned(), |c| c.to_string())),
        format!("- 原因：{}", prior_error.unwrap_or("任务此前未完成或被中断")),
    ]);
    if let Some(note) = instruction.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(String::new());
        lines.push("## 人工补充纠偏说明".to_owned());
        lines.push(note.to_owned());
    }
    lines.extend([
        String::new(),
        format!("## 已完成阶段进度 (已完成 {stage_summary})"),
        progress_block,
    ]);
    let trimmed_log = log_tail.trim();
    if !trimmed_log.is_empty() {
        let rev: String = trimmed_log.chars().rev().take(4000).collect();
        let tail: String = rev.chars().rev().collect();
        lines.extend([String::new(), "## 上一轮运行日志尾部".to_owned(), "```text".to_owned(), tail, "```".to_owned()]);
    }
    lines.extend([
        String::new(),
        "## 续跑执行要求".to_owned(),
        "1. 先检查当前工作区已有改动与上述已完成进度，**不要重复执行或覆盖已完成阶段**。".to_owned(),
        "2. 从失败/中断点接着推进剩余步骤，逐阶段向回馈文档追加 `PROGRESS:`。".to_owned(),
        "3. 验证通过后再写入输出参数（如有）及独立完成标记，彻底无法继续时再写入 `BLOCKED: 原因`。".to_owned(),
        String::new(),
    ]);
    lines.join("\n")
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
