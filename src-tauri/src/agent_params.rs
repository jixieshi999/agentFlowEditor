use serde_json::{json,Value};
use crate::{safe_exec, state_files::{text, Error, Result}};

pub(crate) const EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];

pub(crate) fn canonical(id:&str)->&str { if id=="agy" { "antigravity" } else { id } }

pub(crate) fn valid_session(session: &str) -> bool {
    !session.is_empty() && !session.starts_with('-') && session.len() <= 160
        && session.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

pub(crate) fn checked_settings(agent:&str, effective:&Value)->Result<()> {
    let agent=canonical(agent);
    if !matches!(agent,"antigravity"|"codex"|"gemini"|"claude") { return Err(Error::invalid("Agent 不支持 CLI 执行")); }
    if let Some(model)=effective["model"].as_str() {
        if model.starts_with('-') || model.chars().any(char::is_control) || model.len()>256 { return Err(Error::invalid("模型名称无效")); }
    }
    if let Some(effort)=effective["effort"].as_str() {
        if !EFFORT_LEVELS.contains(&effort) { return Err(Error::invalid("不支持该推理档位")); }
    }
    if let Some(permission)=effective["permission"].as_str() {
        if !matches!(permission,"ask"|"accept-edits"|"plan"|"auto") { return Err(Error::invalid("权限模式无效")); }
    }
    Ok(())
}

pub(crate) fn effective(card:&Value, saved:&Value, settings:&Value)->Value {
    let raw = [saved["agent"].as_str(),card["agent"].as_str(),card["source"].as_str()]
        .into_iter().flatten().find(|id|matches!(canonical(id),"antigravity"|"codex"|"gemini"|"claude"));
    let id=canonical(raw.or_else(||settings["defaultAgent"].as_str()).unwrap_or("antigravity"));
    let mut values=json!({"agent":id,"mode":"cli","riskConfirmed":saved["riskConfirmed"]==true});
    for key in ["model","effort","permission"] {
        let current=saved.get(key).or_else(||card.get(key)).unwrap_or(&settings["agentDefaults"][id][key]);
        values[key]=current.clone();
    }
    if values["permission"]=="auto" && values["riskConfirmed"]!=true && settings["allowAutoApprovalDefault"]!=true {
        values["permission"]=json!("ask");
    }
    values
}

pub(crate) fn args(agent: &str, effective:&Value, prompt:&str, session:Option<&str>, streaming:bool)->Result<Vec<String>> {
    let agent=canonical(agent);
    checked_settings(agent,effective)?;
    let mut args=Vec::<String>::new();
    if agent=="codex" {
        args.push("exec".into());
        if session.is_some() { args.push("resume".into()); }
    }
    let model=text(effective,"model");
    if !model.is_empty() { args.extend([if matches!(agent,"gemini"|"codex") {"-m"} else {"--model"}.into(), model.clone()]); }
    let effort=text(effective,"effort");
    if !effort.is_empty() {
        match agent {
            "antigravity" if effort != "ultra" => {
                let model = model.to_ascii_lowercase();
                let capped = if model.ends_with("-high") && matches!(effort.as_str(), "xhigh" | "max") {
                    "high"
                } else if model.ends_with("-medium") && matches!(effort.as_str(), "high" | "xhigh" | "max") {
                    "medium"
                } else if model.ends_with("-low") { "low" } else { &effort };
                args.extend(["--effort".into(), capped.into()]);
            }
            "codex"=>args.extend(["-c".into(),format!("model_reasoning_effort={effort}")]),
            _=>{}
        }
    }
    let permission=effective["permission"].as_str().unwrap_or("ask");
    match (agent,permission) {
        ("antigravity","auto")=>args.push("--dangerously-skip-permissions".into()),
        ("antigravity","accept-edits"|"plan")=>args.extend(["--mode".into(),permission.into()]),
        ("codex","plan") if session.is_none()=>args.extend(["-s".into(),"read-only".into()]),
        ("codex","accept-edits"|"auto") if session.is_none()=>args.extend(["-s".into(),"workspace-write".into()]),
        ("gemini",mode)=>args.extend(["--approval-mode".into(),match mode {
            "auto"=>"yolo","plan"=>"plan","accept-edits"=>"auto_edit",_=>"default",
        }.into()]),
        _=>{}
    }
    if let Some(session)=session {
        if !valid_session(session) {
            return Err(Error::invalid("原生会话 ID 无效"));
        }
        if agent=="codex" { args.push(session.into()); }
        else if agent == "antigravity" { args.extend(["--conversation".into(),session.into()]); }
        else if matches!(agent,"gemini"|"claude") { args.extend(["--resume".into(),session.into()]); }
    }
    match agent {
        "codex"=>{
            args.push("--skip-git-repo-check".into());
            if streaming { args.push("--json".into()); }
            args.push("--".into());
        }
        "antigravity" | "claude"=>args.push("--print".into()),
        "gemini"=>{
            if streaming { args.extend(["--output-format".into(),"stream-json".into()]); }
            args.extend(["--skip-trust".into(),"-p".into()]);
        }
        _=>{}
    }
    args.push(prompt.into());
    safe_exec::validate_args(&args,true)?;
    Ok(args)
}

pub(crate) fn capabilities(agent:&str)->Value {
    let id=canonical(agent);
    let mapped=matches!(id,"antigravity"|"codex"|"gemini"|"claude");
    let mut effort=json!({});
    let mut permission=json!({});
    for &level in EFFORT_LEVELS {
        effort[level]=json!({"mapped":id == "codex" || (id == "antigravity" && level != "ultra")});
    }
    for mode in ["ask","accept-edits","plan","auto"] {
        permission[mode]=json!({"mapped":mapped&&id!="claude","danger":mode=="auto"});
    }
    json!({"model":{"mapped":mapped},"effort":effort,"permission":permission})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resume_preserves_cli_argument_order() {
        assert_eq!(args("agy", &json!({}), "prompt", Some("agy-sess-1"), true).unwrap(),
            ["--conversation", "agy-sess-1", "--print", "prompt"]);
        let gemini = args("gemini", &json!({}), "prompt", Some("gemini-1"), true).unwrap();
        assert!(gemini.windows(2).any(|args| args[0] == "--resume" && args[1] == "gemini-1"));
        assert!(gemini.windows(2).any(|args| args[0] == "--output-format" && args[1] == "stream-json"));
        assert!(args("codex", &json!({}), "prompt", Some("--last"), true).is_err());
    }
    #[test]
    fn codex_accepts_ultra_and_agy_caps_effort_at_its_model_variant() {
        let codex = args("codex", &json!({"effort":"ultra"}), "prompt", None, false).unwrap();
        assert!(codex.iter().any(|arg| arg == "model_reasoning_effort=ultra"));
        let agy = args("agy", &json!({"model":"gemini-3.8-flash-low","effort":"max"}), "prompt", None, false).unwrap();
        assert!(agy.windows(2).any(|args| args[0] == "--effort" && args[1] == "low"));
        assert_eq!(capabilities("agy")["effort"]["ultra"]["mapped"], false);
    }
    #[test]
    fn agy_effort_precedes_print_and_invalid_model_is_rejected() {
        assert_eq!(args("agy",&json!({"effort":"high"}),"内容",None,false).unwrap(),["--effort","high","--print","内容"]);
        assert!(args("agy",&json!({"model":"--flag"}),"内容",None,false).is_err());
    }
}
