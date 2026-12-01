use std::{collections::BTreeMap, path::PathBuf, time::Duration};
use serde_json::{json,Value};
use tokio_util::sync::CancellationToken;
use crate::{agent_params, safe_exec::{self, Request}, settings_store, state_files::{Error, Result}};

pub(crate) struct Agent {
    pub id: &'static str,
    pub name: &'static str,
    pub command: Option<&'static str>,
    pub manual_install: &'static str,
}

pub(crate) const REGISTRY: &[Agent] = &[
    Agent { id:"antigravity",name:"Antigravity (agy)",command:Some("agy"),manual_install:"安装 Antigravity 客户端后在系统 PATH 中配置 agy" },
    Agent { id:"codex",name:"Codex CLI",command:Some("codex"),manual_install:"npm install -g @openai/codex" },
    Agent { id:"gemini",name:"Gemini CLI",command:Some("gemini"),manual_install:"npm install -g @google/gemini-cli" },
    Agent { id:"claude",name:"Claude Code",command:Some("claude"),manual_install:"npm install -g @anthropic-ai/claude-code" },
    Agent { id:"deepseek",name:"DeepSeek",command:None,manual_install:"可手动配置本地 CLI 的路径" },
    Agent { id:"workbuddy",name:"WorkBuddy",command:None,manual_install:"可手动配置本地 CLI 的路径" },
];

pub(crate) fn get(id: &str) -> Result<&'static Agent> {
    REGISTRY.iter().find(|entry| entry.id == agent_params::canonical(id)).ok_or_else(Error::missing)
}

pub(crate) fn executable(id: &str, settings: &Value) -> Result<String> {
    let agent = get(id)?;
    if let Some(path) = settings["agentCustomPaths"][agent.id].as_str().filter(|s| !s.trim().is_empty()) {
        return Ok(path.to_owned());
    }
    agent.command.map(str::to_owned).ok_or_else(|| Error::invalid("请先配置 Agent CLI"))
}

pub(crate) fn whitelist(settings: &Value) -> Vec<String> {
    REGISTRY.iter().filter_map(|agent| agent.command.map(str::to_owned)).chain(
        REGISTRY.iter().filter_map(|agent| settings["agentCustomPaths"][agent.id].as_str().filter(|s| !s.is_empty()).map(str::to_owned))
    ).collect()
}

fn version(output: &str) -> Option<String> {
    static VERSION: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let regex = VERSION.get_or_init(||regex::Regex::new(r"[0-9]+\.[0-9]+(?:\.[0-9a-zA-Z._-]+)?").unwrap());
    regex.find(output).map(|m|m.as_str().to_owned()).or_else(|| {
        let first = output.lines().map(str::trim).find(|line|!line.is_empty())?;
        Some(if first.len() <= 40 { first } else { "unknown" }.to_owned())
    })
}

pub(crate) async fn detect(id: &str, settings: &Value) -> Result<Value> {
    let agent = get(id)?;
    let custom = settings["agentCustomPaths"][agent.id].as_str().is_some_and(|s|!s.is_empty());
    let mut info = json!({"id":agent.id,"name":agent.name,"command":agent.command,"status":"not_installed",
        "installed":false,"path":null,"version":null,"isCustom":custom,"wingetId":null,
        "manualInstall":agent.manual_install,"mappings":agent_params::capabilities(agent.id),"error":null});
    let Ok(command) = executable(id,settings) else { return Ok(info); };
    let Some(path) = safe_exec::find(&command) else {
        if custom { info["status"] = json!("error"); info["error"] = json!("指定的自定义路径不存在"); }
        return Ok(info);
    };
    let result = safe_exec::execute(probe(command,settings)).await;
    info["path"] = json!(path);
    match result {
        Ok(result) if result.code == Some(0) => {
            info["status"] = json!("installed");
            info["installed"] = json!(true);
            info["version"] = json!(version(&result.stdout).or_else(||version(&result.stderr)));
        }
        _ => {
            info["status"] = json!("error");
            info["error"] = json!("无法获取 CLI 版本");
        }
    }
    Ok(info)
}

fn probe(command: String, settings: &Value) -> Request {
    let workspace=settings_store::work_dir(settings);
    let cwd=if workspace.is_dir() { workspace } else { std::env::current_dir().unwrap_or_else(|_|PathBuf::from(".")) };
    Request { whitelist:vec![command.clone()],command,args:vec!["--version".into()],cwd,
        env:BTreeMap::new(),timeout:Duration::from_secs(4),cancel:CancellationToken::new(),stream:None,multiline:false }
}

pub(crate) async fn detect_all(settings: &Value) -> Vec<Value> {
    let mut probes = tokio::task::JoinSet::new();
    for (index,agent) in REGISTRY.iter().enumerate() {
        let settings = settings.clone();
        probes.spawn(async move { (index,detect(agent.id,&settings).await.unwrap_or(Value::Null)) });
    }
    let mut output = vec![Value::Null;REGISTRY.len()];
    while let Some(result) = probes.join_next().await {
        if let Ok((index,info)) = result { output[index] = info; }
    }
    output
}

pub(crate) async fn winget(settings: &Value) -> Value {
    if !cfg!(windows) { return json!({"available":false,"version":null,"reason":"仅在 Windows 平台上支持 winget"}); }
    match safe_exec::execute(probe("winget".into(),settings)).await {
        Ok(output) if output.code==Some(0) => json!({"available":true,"version":version(&output.stdout)}),
        _ => json!({"available":false,"version":null,"reason":"未检测到 winget"}),
    }
}

pub(crate) fn models(id: &str, settings: &Value) -> Result<Vec<Value>> {
    let agent = get(id)?;
    let suggested: &[(&str, &str)] = match agent.id {
        "antigravity" => &[
            ("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
            ("gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"),
            ("gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"),
            ("claude-sonnet-4-6", "Claude Sonnet 4.6 (Thinking)"),
            ("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"),
            ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
        ],
        "codex" => &[("gpt-6.2-sol", "GPT-6.2 Sol"), ("gpt-6.1-sol", "GPT-6.1 Sol"), ("o3", "o3"), ("o4-mini", "o4-mini")],
        "gemini" => &[("gemini-2.5-pro", "Gemini 2.5 Pro"), ("gemini-2.5-flash", "Gemini 2.5 Flash")],
        _ => &[],
    };
    let mut models: Vec<_> = suggested.iter().map(|(id, label)| json!({"id":id,"label":label})).collect();
    if agent.id == "codex" {
        for model in &mut models {
            if model["id"].as_str().is_some_and(|id| id.ends_with("-sol")) {
                model["supportedReasoningEfforts"] = json!(["low", "medium", "high", "xhigh", "max", "ultra"]);
            }
        }
    }
    if let Some(model) = settings["agentDefaults"][agent.id]["model"].as_str().filter(|m| !m.is_empty()) {
        if !models.iter().any(|value| value["id"] == model) {
            models.insert(0, json!({"id":model,"label":model}));
        }
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resolves_agent_alias_and_extracts_version() {
        assert_eq!(get("agy").unwrap().id,"antigravity");
        assert_eq!(version("tool v1.2.3-beta"),Some("1.2.3-beta".into()));
        assert!(get("unknown").is_err());
    }
}
