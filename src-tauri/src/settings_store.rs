use std::{collections::{BTreeMap, HashMap}, env, net::IpAddr, path::{Path, PathBuf}, time::{Duration, Instant}};
use rand::{rngs::OsRng, RngCore};
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use url::Url;
use crate::state_files::{self as files, array, merge, text, Error, Result};

pub(crate) fn token<const N: usize>() -> String {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().fold(String::with_capacity(N * 2), |mut s, byte| {
        use std::fmt::Write;
        let _ = write!(s, "{byte:02x}");
        s
    })
}

fn home_dir() -> PathBuf {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from).filter(|path| path.is_absolute())
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| env::temp_dir()))
}

fn defaults() -> Value {
    json!({
        "workDirectory": home_dir().join("AgentWorkspace"), "workspaceDirectories": [],
        "pollIntervalSeconds":60,"defaultMaxWatchHours":30,"defaultStaleAfterMinutes":30,
        "notifyCompleted":true,"notifyBlocked":true,"notifyStale":true,
        "barkEnabled":false,"barkAddress":"","barkDeviceKey":"","darkMode":false,
        "taskSubdirectory":"tasks","defaultSource":"custom-agent","customSources":"codex, agy, claude",
        "defaultDoneMarkerTemplate":"DONE-{id}","defaultBlockedPrefix":"BLOCKED:",
        "defaultProgressPrefix":"PROGRESS:","defaultAutoStart":false,"allowLan":false,
        "accessPassword":"","defaultAgent":"antigravity","agentCustomPaths":{},
        "agentDefaults":{
            "antigravity":{"model":"gemini-3.8-flash-high","effort":"high","permission":"ask"},
            "codex":{"model":"gpt-6.1-sol","effort":null,"permission":"ask"},
            "gemini":{"model":"gemini-2.5-pro","effort":null,"permission":"ask"},
            "claude":{"model":"claude-3-7-sonnet-20250219","effort":null,"permission":"ask"}
        },
        "allowAutoApprovalDefault":false,"autoTriggerOnParentDone":false,"maxConcurrentTasks":5,
        "taskMaxRetries":0,"taskRetryDelaySeconds":5,"chatTimeoutSeconds":600,"proxyEnabled":false,
        "httpProxy":"","httpsProxy":"","allProxy":"","noProxy":"localhost,127.0.0.1,::1"
    })
}

pub(crate) fn absolute_directory(input: &str) -> Result<PathBuf> {
    let path = PathBuf::from(input.trim());
    if !path.is_absolute() || input.chars().any(char::is_control) {
        return Err(Error::invalid("工作目录必须为绝对路径"));
    }
    if path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(Error::invalid("目录路径不得包含上级路径"));
    }
    Ok(path)
}

fn same_path(a: &Path, b: &Path) -> bool {
    if cfg!(windows) { a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy()) } else { a == b }
}

pub(crate) fn work_dir(settings: &Value) -> PathBuf { PathBuf::from(text(settings, "workDirectory")) }

pub(crate) struct SettingsStore { pub path: PathBuf }

impl SettingsStore {
    pub fn new(data: Option<PathBuf>) -> Self {
        let path = if let Some(dir) = data { dir.join("settings.json") }
        else if let Some(path) = env::var_os("AGENT_TASK_BOARD_SETTINGS").map(PathBuf::from).filter(|p| p.is_absolute()) { path }
        else if cfg!(windows) {
            env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home_dir().join("AppData").join("Roaming"))
                .join("AgentTaskBoard").join("settings.json")
        } else { home_dir().join(".agent-task-board").join("settings.json") };
        Self { path }
    }

    pub fn open(&self, workspace: Option<&Path>) -> Result<Value> {
        let mut value = defaults();
        let loaded = files::optional_json(&self.path, json!({}))?;
        if !loaded.is_object() { return Err(Error::invalid("设置文件必须为对象")); }
        merge(&mut value, &loaded);
        let prior = text(&value, "accessPassword");
        if let Some(dir) = workspace { value["workDirectory"] = json!(dir); }
        normalize(&mut value)?;
        if workspace.is_some() || prior != text(&value, "accessPassword") {
            files::write_json(&self.path, &value)?;
        }
        Ok(value)
    }

    pub fn update(&self, current: &Value, mut patch: Value) -> Result<Value> {
        if !patch.is_object() { return Err(Error::invalid("设置必须为对象")); }
        for key in ["accessPassword", "barkDeviceKey", "httpProxy", "httpsProxy", "allProxy"] {
            if let Some(field) = patch.get_mut(key) {
                if field.as_str().is_some_and(|s| s.contains("****") || key == "accessPassword" && s.trim().is_empty()) {
                    *field = current[key].clone();
                }
            }
        }
        let mut value = current.clone();
        merge(&mut value, &patch);
        normalize(&mut value)?;
        files::write_json(&self.path, &value)?;
        Ok(value)
    }
}

fn normalize(settings: &mut Value) -> Result<()> {
    let workspace = absolute_directory(&text(settings, "workDirectory"))?;
    settings["workDirectory"] = json!(workspace);
    let subdirectory = text(settings, "taskSubdirectory");
    files::inside(&workspace, Path::new(&subdirectory))?;
    for (key, lower, upper, integer) in [
        ("pollIntervalSeconds",10.0,600.0,false),("defaultMaxWatchHours",0.01,1e6,false),
        ("defaultStaleAfterMinutes",0.01,1e8,false),("maxConcurrentTasks",1.0,100.0,true),
        ("taskMaxRetries",0.0,10.0,true),("taskRetryDelaySeconds",0.0,3600.0,true),("chatTimeoutSeconds",30.0,3600.0,true),
    ] {
        let value = settings[key].as_f64().or_else(|| settings[key].as_str()?.parse().ok());
        let number = value.filter(|n| (lower..=upper).contains(n) && (!integer || n.fract() == 0.0))
            .ok_or_else(|| Error::invalid(format!("设置 {key} 超出范围")))?;
        settings[key] = if integer { json!(number as u64) } else { json!(number) };
    }
    for key in ["defaultDoneMarkerTemplate","defaultBlockedPrefix","defaultProgressPrefix"] {
        let value = text(settings, key);
        if value.trim().is_empty() || value.contains(['\r', '\n']) { return Err(Error::invalid("状态标记必须是非空单行")); }
        settings[key] = json!(value.trim());
    }
    if text(settings, "accessPassword").trim().is_empty() || text(settings, "accessPassword").contains("****") {
        settings["accessPassword"] = json!(token::<16>());
    }
    let address = text(settings, "barkAddress");
    let key = text(settings, "barkDeviceKey");
    if settings["barkEnabled"] == true || !address.is_empty() || !key.is_empty() {
        bark_url(&address)?;
        if key.is_empty() || key.chars().any(char::is_control) { return Err(Error::invalid("设备标识无效")); }
    }
    for name in ["httpProxy", "httpsProxy", "allProxy"] {
        let address = text(settings, name);
        let trimmed = address.trim();
        if trimmed.is_empty() { continue; }
        let address = if trimmed.contains("://") { trimmed.to_owned() } else { format!("http://{trimmed}") };
        let url = Url::parse(&address).map_err(|_| Error::invalid("代理地址无效"))?;
        if url.host().is_none() || address.chars().any(char::is_control) { return Err(Error::invalid("代理地址无效")); }
        settings[name] = json!(address);
    }
    if text(settings, "noProxy").chars().any(char::is_control) { return Err(Error::invalid("NO_PROXY 必须为单行")); }
    let mut agent_defaults = defaults()["agentDefaults"].clone();
    if let Some(entries) = settings["agentDefaults"].as_object() {
        for (id, def) in entries {
            if def["permission"] == "auto" && settings["allowAutoApprovalDefault"] != true {
                return Err(Error::invalid("未启用自动批准默认权限"));
            }
            if agent_defaults.get(id).is_none() && def.is_object() { agent_defaults[id] = def.clone(); }
            else if let Some(target) = agent_defaults.get_mut(id) { merge(target, def); }
        }
    }
    settings["agentDefaults"] = agent_defaults;
    let mut directories: Vec<Value> = Vec::new();
    for dir in array(&settings["workspaceDirectories"]) {
        let value = dir.as_str().or_else(|| dir["path"].as_str()).unwrap_or_default();
        if let Ok(path) = absolute_directory(value) {
            if directories.iter().any(|d| same_path(Path::new(d["path"].as_str().unwrap_or_default()), &path)) { continue; }
            directories.push(json!({"path":path,"alias":dir["alias"]}));
        }
    }
    if !directories.iter().any(|d| same_path(Path::new(d["path"].as_str().unwrap_or_default()), &workspace)) {
        directories.insert(0,json!({"path":workspace,"alias":null}));
    }
    settings["workspaceDirectories"] = json!(directories);
    Ok(())
}

pub(crate) fn directories(settings: &Value) -> Vec<Value> {
    let current = work_dir(settings);
    array(&settings["workspaceDirectories"]).iter().map(|item| {
        let path = Path::new(item["path"].as_str().unwrap_or_default());
        let name = path.file_name().map(|part| part.to_string_lossy()).unwrap_or_else(|| path.to_string_lossy());
        json!({"path":path,"name":item["alias"].as_str().unwrap_or(&name),"alias":item["alias"],
            "isCurrent":same_path(path,&current),"exists":path.is_dir()})
    }).collect()
}

pub(crate) fn directory_change(settings: &Value, action: &str, path: &str, alias: &Value) -> Result<Value> {
    let path = absolute_directory(path)?;
    let mut items = array(&settings["workspaceDirectories"]).to_vec();
    let existing = items.iter().position(|entry| same_path(&work_dir_for_entry(entry), &path));
    let mut current = work_dir(settings);
    match action {
        "remove" => {
            let index = existing.ok_or_else(Error::missing)?;
            if items.len() == 1 { return Err(Error::invalid("至少保留一个工作目录")); }
            items.remove(index);
            if same_path(&path, &current) { current = work_dir_for_entry(&items[0]); }
        }
        "add" | "switch" => {
            if !path.is_dir() { return Err(Error::invalid("目录不存在")); }
            if let Some(index) = existing {
                if alias.is_string() { items[index]["alias"] = alias.clone(); }
            } else { items.push(json!({"path":path,"alias":alias})); }
            if action == "switch" { current = path; }
        }
        _ => return Err(Error::invalid("目录操作无效")),
    }
    Ok(json!({"workDirectory":current,"workspaceDirectories":items}))
}

fn work_dir_for_entry(entry: &Value) -> PathBuf { PathBuf::from(text(entry, "path")) }

pub(crate) fn bark_url(address: &str) -> Result<Url> {
    let url = Url::parse(address).map_err(|_| Error::invalid("推送地址无效"))?;
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
        || !(url.scheme() == "https" || url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))) {
        return Err(Error::invalid("推送地址必须使用 HTTPS 或本机 HTTP"));
    }
    Ok(url)
}

pub(crate) fn safe_view(settings: &Value) -> Value {
    let mut safe = settings.clone();
    let key = text(settings,"barkDeviceKey");
    let key: Vec<char> = key.chars().collect();
    safe["barkDeviceKeyMasked"] = json!(match key.len() {
        0 => String::new(), 1..=4 => "****".into(),
        n => format!("{}****{}",key[..2].iter().collect::<String>(),key[n-2..].iter().collect::<String>()),
    });
    safe["accessPasswordMasked"] = json!("********");
    if let Some(map) = safe.as_object_mut() {
        map.remove("accessPassword");
        map.remove("barkDeviceKey");
    }
    for name in ["httpProxy", "httpsProxy", "allProxy"] {
        if let Ok(mut url) = Url::parse(&text(settings, name)) {
            if !url.username().is_empty() || url.password().is_some() {
                let _ = url.set_username("");
                let _ = url.set_password(None);
                safe[name] = json!(format!("****{}", url.as_str()));
            }
        }
    }
    safe
}

pub(crate) fn proxy_env(settings: &Value) -> BTreeMap<String,String> {
    let mut env = BTreeMap::new();
    if settings["proxyEnabled"] != true { return env; }
    let http = text(settings,"httpProxy");
    let https = settings["httpsProxy"].as_str().filter(|s| !s.is_empty()).unwrap_or(&http);
    let all = text(settings,"allProxy");
    if http.is_empty() && https.is_empty() && all.is_empty() { return env; }
    for (key, value) in [("HTTP_PROXY",http.as_str()),("HTTPS_PROXY",https),("ALL_PROXY",all.as_str()),
        ("NO_PROXY",settings["noProxy"].as_str().filter(|s| !s.is_empty()).unwrap_or("localhost,127.0.0.1,::1"))] {
        if !value.is_empty() {
            env.insert(key.into(),value.into());
            env.insert(key.to_ascii_lowercase(),value.into());
        }
    }
    env
}

pub(crate) fn equals_secret(a: &str, b: &str) -> bool {
    use sha2::{Digest, Sha256};
    let left = Sha256::digest(a.as_bytes());
    let right = Sha256::digest(b.as_bytes());
    bool::from(left.as_slice().ct_eq(right.as_slice())) && !b.is_empty()
}

#[derive(Default)]
pub(crate) struct Sessions {
    sessions: HashMap<String, Instant>,
    failures: HashMap<IpAddr, (u8, Instant)>,
}

impl Sessions {
    pub fn issue(&mut self) -> String {
        self.sessions.retain(|_, until| *until > Instant::now());
        if self.sessions.len() >= 4096 { self.sessions.retain(|_, until| *until > Instant::now() + Duration::from_secs(60)); }
        if self.sessions.len() >= 4096 {
            if let Some(key) = self.sessions.iter().min_by_key(|(_,until)| *until).map(|(key,_)| key.clone()) { self.sessions.remove(&key); }
        }
        let value = token::<32>();
        self.sessions.insert(value.clone(),Instant::now() + Duration::from_secs(86400));
        value
    }
    pub fn valid(&self, token: &str) -> bool { self.sessions.get(token).is_some_and(|until| *until > Instant::now()) }
    pub fn logout(&mut self, token: &str) { self.sessions.remove(token); }
    pub fn clear(&mut self) { self.sessions.clear(); self.failures.clear(); }
    pub fn login(&mut self, ip: IpAddr, candidate: &str, password: &str) -> std::result::Result<String, Option<u64>> {
        self.check_password(ip,candidate,password)?;
        Ok(self.issue())
    }
    pub fn authorize(&mut self, ip: IpAddr, candidate: &str, password: &str) -> bool {
        self.check_password(ip,candidate,password).is_ok()
    }
    fn check_password(&mut self, ip: IpAddr, candidate: &str, password: &str) -> std::result::Result<(), Option<u64>> {
        let now = Instant::now();
        self.failures.retain(|_, (_, until)| *until > now);
        if let Some((count, until)) = self.failures.get(&ip) {
            if *count >= 5 { return Err(Some(until.duration_since(now).as_secs() + 1)); }
        }
        if equals_secret(candidate, password) {
            self.failures.remove(&ip);
            return Ok(());
        }
        if self.failures.len() < 4096 || self.failures.contains_key(&ip) {
            let entry = self.failures.entry(ip).or_insert((0, now));
            entry.0 += 1;
            entry.1 = now + Duration::from_secs(30);
        }
        Err(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_round_trip_and_redaction() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::new(Some(dir.path().into()));
        let start = store.open(Some(dir.path())).unwrap();
        assert_eq!(start["accessPassword"].as_str().unwrap().len(),32);
        let save = store.update(&start,json!({"proxyEnabled":true,"httpProxy":"http://test:pw@localhost:3128","x":31})).unwrap();
        assert_eq!(store.open(None).unwrap()["x"],31);
        assert!(safe_view(&save).get("accessPassword").is_none());
        assert!(!safe_view(&save)["httpProxy"].as_str().unwrap().contains("pw@"));
        assert!(proxy_env(&save)["HTTPS_PROXY"].contains("localhost:3128"));
    }
    #[test]
    fn five_failures_lock_client_and_sessions_revoke() {
        let ip = IpAddr::from([127,0,0,1]);
        let other = IpAddr::from([127,0,0,2]);
        let mut store = Sessions::default();
        for _ in 0..5 { assert_eq!(store.login(ip,"wrong","correct"),Err(None)); }
        assert!(matches!(store.login(ip,"correct","correct"),Err(Some(_))));
        let session = store.login(other,"correct","correct").unwrap();
        assert!(store.valid(&session));
        store.clear();
        assert!(!store.valid(&session));
    }
}
