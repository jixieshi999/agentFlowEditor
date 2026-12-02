use std::{collections::{BTreeMap, HashSet}, env, fs, path::{Path, PathBuf}, sync::{Mutex, OnceLock}, time::{Duration, Instant}};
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

pub(crate) fn parse_agy_models(output: &str) -> Vec<Value> {
    static WS_GAP: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let ws_gap = WS_GAP.get_or_init(|| regex::Regex::new(r"\t|\s{2,}").unwrap());
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for raw in output.lines() {
        let line = raw.trim();
        if line.is_empty() { continue; }
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("fetching") || lower.starts_with("error:") || lower.starts_with("warning:") {
            continue;
        }
        let mut parts = ws_gap.splitn(line, 2);
        let id = parts.next().unwrap_or("").trim();
        let valid = !id.is_empty()
            && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '/'));
        if !valid || !seen.insert(id.to_owned()) { continue; }
        let label = parts.next().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(id);
        models.push(json!({"id": id, "label": label, "source": "cli"}));
    }
    models
}

fn home_dir() -> PathBuf {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| env::temp_dir()))
}

fn codex_home_dir() -> PathBuf {
    if let Some(dir) = env::var_os("CODEX_HOME").filter(|s| !s.is_empty()) {
        let path = PathBuf::from(dir);
        if path.is_absolute() { return path; }
        if let Ok(cwd) = env::current_dir() { return cwd.join(path); }
    }
    home_dir().join(".codex")
}

fn read_codex_models_from_dir(codex_home: &Path) -> Vec<Value> {
    static MODEL_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    static CATALOG_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let model_re = MODEL_RE.get_or_init(|| regex::Regex::new(r#"(?m)^\s*model\s*=\s*["']([^"'\r\n]+)["']"#).unwrap());
    let catalog_re = CATALOG_RE.get_or_init(|| regex::Regex::new(r#"(?m)^\s*model_catalog_json\s*=\s*["']([^"'\r\n]+)["']"#).unwrap());

    let mut selected_model: Option<String> = None;
    let mut custom_catalog: Option<PathBuf> = None;
    if let Ok(raw) = fs::read_to_string(codex_home.join("config.toml")) {
        if let Some(caps) = model_re.captures(&raw) {
            let m = caps[1].trim();
            if !m.is_empty() { selected_model = Some(m.to_owned()); }
        }
        if let Some(caps) = catalog_re.captures(&raw) {
            let p = caps[1].trim();
            if !p.is_empty() {
                let candidate = Path::new(p);
                custom_catalog = Some(if candidate.is_absolute() { candidate.to_path_buf() } else { codex_home.join(candidate) });
            }
        }
    }

    let mut catalog_paths = Vec::new();
    if let Some(path) = custom_catalog { catalog_paths.push(path); }
    catalog_paths.push(codex_home.join("models_cache.json"));
    catalog_paths.push(codex_home.join("cc-switch-model-catalog.json"));
    catalog_paths.push(codex_home.join("models.json"));

    let mut catalog_models: Vec<Value> = Vec::new();
    for path in catalog_paths {
        let Ok(raw) = fs::read_to_string(&path) else { continue; };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { continue; };
        let Some(entries) = parsed["models"].as_array().or_else(|| parsed.as_array()) else { continue; };
        for entry in entries {
            let Some(id) = entry["slug"].as_str().or_else(|| entry["id"].as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let label = entry["display_name"].as_str()
                .or_else(|| entry["displayName"].as_str())
                .or_else(|| entry["name"].as_str())
                .map(str::trim).filter(|s| !s.is_empty()).unwrap_or(id);
            let mut item = json!({"id": id, "label": label, "source": "catalog"});
            if let Some(levels) = entry["supported_reasoning_levels"].as_array() {
                let efforts: Vec<String> = levels.iter()
                    .filter_map(|lvl| lvl["effort"].as_str().or_else(|| lvl.as_str()).map(str::to_owned))
                    .collect();
                if !efforts.is_empty() {
                    item["supportedReasoningEfforts"] = json!(efforts);
                }
            }
            catalog_models.push(item);
        }
        if !catalog_models.is_empty() { break; }
    }

    let mut models = Vec::new();
    let mut seen = HashSet::new();
    if let Some(selected) = selected_model {
        let mut entry = catalog_models.iter().find(|m| m["id"] == selected).cloned()
            .unwrap_or_else(|| json!({"id": selected, "label": selected}));
        entry["source"] = json!("config");
        seen.insert(selected);
        models.push(entry);
    }
    for entry in catalog_models {
        if let Some(id) = entry["id"].as_str() {
            if seen.insert(id.to_owned()) { models.push(entry); }
        }
    }
    for (id, label) in [("gpt-6.2-sol", "GPT-6.2 Sol"), ("gpt-6.1-sol", "GPT-6.1 Sol"), ("o3", "o3"), ("o4-mini", "o4-mini")] {
        if seen.insert(id.to_owned()) {
            let mut item = json!({"id": id, "label": label, "source": "fallback"});
            if id.ends_with("-sol") {
                item["supportedReasoningEfforts"] = json!(["low", "medium", "high", "xhigh", "max", "ultra"]);
            }
            models.push(item);
        }
    }
    models
}

fn read_claude_models() -> Vec<Value> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    let settings_path = home_dir().join(".claude").join("settings.json");
    if let Ok(raw) = fs::read_to_string(settings_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            let configured = parsed["model"].as_str()
                .or_else(|| parsed["env"]["ANTHROPIC_MODEL"].as_str())
                .map(str::trim).filter(|s| !s.is_empty());
            if let Some(model) = configured {
                if seen.insert(model.to_owned()) {
                    models.push(json!({"id": model, "label": model, "source": "config"}));
                }
            }
        }
    }
    for (id, label) in [
        ("claude-sonnet-4-6", "Claude Sonnet 4.6"),
        ("claude-3-7-sonnet-20250219", "Claude 3.7 Sonnet"),
        ("claude-3-5-sonnet-20241022", "Claude 3.5 Sonnet"),
        ("claude-3-5-haiku-20241022", "Claude 3.5 Haiku"),
        ("claude-3-opus-20240229", "Claude 3 Opus"),
    ] {
        if seen.insert(id.to_owned()) {
            models.push(json!({"id": id, "label": label, "source": "fallback"}));
        }
    }
    models
}

static AGY_MODELS_CACHE: OnceLock<Mutex<Option<(Instant, Vec<Value>)>>> = OnceLock::new();

pub(crate) async fn models(id: &str, settings: &Value) -> Result<Vec<Value>> {
    models_with_refresh(id, settings, false).await
}

pub(crate) async fn models_with_refresh(id: &str, settings: &Value, refresh: bool) -> Result<Vec<Value>> {
    let agent = get(id)?;
    if agent.id == "antigravity" {
        if !refresh {
            let cache = AGY_MODELS_CACHE.get_or_init(|| Mutex::new(None));
            if let Some((at, list)) = cache.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
                if at.elapsed() < Duration::from_secs(60) && !list.is_empty() {
                    let mut live = list.clone();
                    if let Some(model) = settings["agentDefaults"][agent.id]["model"].as_str().filter(|m| !m.is_empty()) {
                        if model != "gemini-3.8-flash-high" && !live.iter().any(|value| value["id"] == model) {
                            live.push(json!({"id": model, "label": model, "source": "setting"}));
                        }
                    }
                    return Ok(live);
                }
            }
        }
        if let Ok(command) = executable(agent.id, settings) {
            if safe_exec::find(&command).is_some() {
                let workspace = settings_store::work_dir(settings);
                let cwd = if workspace.is_dir() { workspace } else { env::current_dir().unwrap_or_else(|_| PathBuf::from(".")) };
                let mut wl = whitelist(settings);
                wl.extend(["agy".into(), "agy.exe".into(), "agy.cmd".into()]);
                let req = Request {
                    whitelist: wl,
                    command,
                    args: vec!["models".into()],
                    cwd,
                    env: settings_store::proxy_env(settings),
                    timeout: Duration::from_secs(25),
                    cancel: CancellationToken::new(),
                    stream: None,
                    multiline: false,
                };
                if let Ok(output) = safe_exec::execute(req).await {
                    if output.code == Some(0) && !output.stdout.trim().is_empty() {
                        let mut live = parse_agy_models(&output.stdout);
                        if !live.is_empty() {
                            let cache = AGY_MODELS_CACHE.get_or_init(|| Mutex::new(None));
                            *cache.lock().unwrap_or_else(|p| p.into_inner()) = Some((Instant::now(), live.clone()));
                            if let Some(model) = settings["agentDefaults"][agent.id]["model"].as_str().filter(|m| !m.is_empty()) {
                                if model != "gemini-3.8-flash-high" && !live.iter().any(|value| value["id"] == model) {
                                    live.push(json!({"id": model, "label": model, "source": "setting"}));
                                }
                            }
                            return Ok(live);
                        }
                    }
                }
            }
        }
    }
    if agent.id == "codex" {
        let mut models = read_codex_models_from_dir(&codex_home_dir());
        if let Some(model) = settings["agentDefaults"]["codex"]["model"].as_str().filter(|m| !m.is_empty()) {
            if !models.iter().any(|value| value["id"] == model) {
                models.insert(0, json!({"id": model, "label": model, "source": "setting"}));
            }
        }
        return Ok(models);
    }
    if agent.id == "claude" {
        let mut models = read_claude_models();
        if let Some(model) = settings["agentDefaults"]["claude"]["model"].as_str().filter(|m| !m.is_empty()) {
            if !models.iter().any(|value| value["id"] == model) {
                models.insert(0, json!({"id": model, "label": model, "source": "setting"}));
            }
        }
        return Ok(models);
    }
    let suggested: &[(&str, &str)] = match agent.id {
        "antigravity" => &[
            ("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
            ("gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"),
            ("gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"),
            ("claude-sonnet-4-6", "Claude Sonnet 4.6 (Thinking)"),
            ("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"),
            ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
        ],
        "gemini" => &[("gemini-2.5-pro", "Gemini 2.5 Pro"), ("gemini-2.5-flash", "Gemini 2.5 Flash")],
        _ => &[],
    };
    let mut models: Vec<_> = suggested.iter().map(|(id, label)| json!({"id":id,"label":label,"source":"fallback"})).collect();
    if let Some(model) = settings["agentDefaults"][agent.id]["model"].as_str().filter(|m| !m.is_empty()) {
        if !models.iter().any(|value| value["id"] == model) {
            models.insert(0, json!({"id":model,"label":model,"source":"setting"}));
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

    #[test]
    fn parses_live_agy_models_and_discovers_codex_catalog() {
        let parsed = parse_agy_models(
            "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)\n"
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["id"], "gemini-4-hydrogen-high");
        assert_eq!(parsed[0]["label"], "Gemini 4 Hydrogen (High)");
        assert_eq!(parsed[0]["source"], "cli");
        assert_eq!(parsed[1]["id"], "gemini-4-hydrogen-low");

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("config.toml"),
            "model = \"gpt-6.2-sol\"\nmodel_catalog_json = \"catalog.json\"\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("catalog.json"),
            r#"{"models":[{"slug":"gpt-6.2-sol","display_name":"GPT 6.2 Sol","supported_reasoning_levels":[{"effort":"high"},{"effort":"ultra"}]},{"slug":"custom-x","display_name":"Custom X"}]}"#,
        )
        .unwrap();
        let codex = read_codex_models_from_dir(dir.path());
        assert_eq!(codex[0]["id"], "gpt-6.2-sol");
        assert_eq!(codex[0]["supportedReasoningEfforts"], json!(["high", "ultra"]));
        assert!(codex.iter().any(|m| m["id"] == "custom-x"));
    }
}
