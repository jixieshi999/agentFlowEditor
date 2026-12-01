use std::{fs, path::{Path, PathBuf}};
use serde_json::{json, Value};
use crate::{parameter_contract, state_files::{self as files, text, Error, Result}};

#[derive(Clone)]
pub(crate) struct Card {

    pub meta: Value,
    pub path: PathBuf,
    pub repo_root: PathBuf,
    reference_root: PathBuf,
    pub feedback: PathBuf,
    pub task: Option<PathBuf>,
    pub output: PathBuf,
    pub warnings: Vec<String>,
}

impl Card {
    pub fn id(&self) -> &str { self.meta["id"].as_str().unwrap_or_default() }
    pub fn value(&self, key: &str) -> &Value { &self.meta[key] }
    pub fn reference(&self,path:&Path)->Result<PathBuf> {
        let relative=path.strip_prefix(&self.reference_root).map_err(|_|Error::invalid("文档路径越界"))?;
        document(&self.reference_root, relative)
    }
    pub fn command(&self, workspace: &Path) -> Result<PathBuf> {
        let relative = self.path.parent().and_then(|p| p.strip_prefix(workspace).ok())
            .ok_or_else(|| Error::invalid("卡片不在工作目录内"))?;
        files::inside(workspace,&relative.join(format!("{}.command.txt",self.id())))
    }
}

pub(crate) fn parse(card_path: &Path, workspace: &Path, settings: &Value) -> Result<Card> {
    let rel = card_path.strip_prefix(workspace).map_err(|_| Error::invalid("卡片路径越界"))?;
    let path = files::inside(workspace,rel)?;
    let input = files::read_json(&path)?;
    parse_value(input, path, workspace, settings)
}

pub(crate) fn parse_value(input: Value, path: PathBuf, workspace: &Path, settings: &Value) -> Result<Card> {
    if !input.is_object() || input["schema"] != 1 { return Err(Error::invalid("只支持 Schema 1 卡片")); }
    let id = required(&input,"id")?;
    files::id(&id)?;
    let title = required(&input,"title")?;
    let source = required(&input,"source")?;
    let done = required(&input,"doneMarker")?;
    let feedback_doc = required(&input,"feedbackDoc")?;
    let mut meta = input.clone();
    for key in ["repoRoot","taskDoc","outputDoc","agent","note","parameterVersion"] { optional(&input,key)?; }
    let blocked = optional(&input,"blockedPrefix")?.unwrap_or_else(|| fallback(settings,"defaultBlockedPrefix","BLOCKED:"));
    let progress = optional(&input,"progressPrefix")?.unwrap_or_else(|| fallback(settings,"defaultProgressPrefix","PROGRESS:"));
    if [&done,&blocked,&progress].iter().any(|value| value.contains(['\n','\r'])) {
        return Err(Error::invalid("标记必须是单行"));
    }
    for key in ["autoStart","autoTrigger","requireInputParameters"] {
        if !input[key].is_null() && !input[key].is_boolean() { return Err(Error::invalid(format!("{key} 必须为布尔值"))); }
    }
    for key in ["dependsOn","parentIds","tags"] {
        let mut normalized: Vec<String> = Vec::new();
        if !input[key].is_null() {
            for value in input[key].as_array().ok_or_else(|| Error::invalid(format!("{key} 必须为数组")))? {
                let value = value.as_str().map(str::trim).filter(|v| !v.is_empty())
                    .ok_or_else(|| Error::invalid(format!("{key} 必须包含非空字符串")))?;
                if key != "tags" { files::id(value)?; }
                if !normalized.iter().any(|v| v == value) { normalized.push(value.into()); }
            }
        }
        meta[key] = json!(normalized);
    }
    for key in ["inputSchema","outputSchema"] {
        if !input[key].is_null() { parameter_contract::assert_schema(&input[key],0)?; }
    }
    if let Some(versions) = input.get("inputVersions") {
        let entries = versions.as_object().ok_or_else(|| Error::invalid("inputVersions 必须为对象"))?;
        for (id, value) in entries {
            files::id(id)?;
            if !value.as_str().is_some_and(|s| !s.trim().is_empty()) { return Err(Error::invalid("参数版本不能为空")); }
        }
    }
    for (key,max) in [("maxRetries",10),("retryDelaySeconds",3600)] {
        if input.get(key).is_some() && !input[key].as_u64().is_some_and(|value| value<=max) {
            return Err(Error::invalid(format!("{key} 必须为 0 到 {max} 的整数")));
        }
    }
    for (key,setting,default) in [("staleAfterMinutes","defaultStaleAfterMinutes",30.0),("maxWatchHours","defaultMaxWatchHours",30.0)] {
        let number = if input[key].is_null() { settings[setting].as_f64().unwrap_or(default) }
        else { input[key].as_f64().filter(|f| *f > 0.0).ok_or_else(|| Error::invalid(format!("{key} 必须为正数")))? };
        meta[key]=json!(number);
    }
    if !input["totalStages"].is_null() && !input["totalStages"].as_u64().is_some_and(|n| n>0) {
        return Err(Error::invalid("totalStages 必须为正整数"));
    }
    let allowed = if workspace.file_name().and_then(|s|s.to_str()).is_some_and(|s|s.eq_ignore_ascii_case("doc-agent")) {
        workspace.parent().unwrap_or(workspace)
    } else { workspace };
    let repo_root = match optional(&input,"repoRoot")? {
        None => allowed.to_path_buf(),
        Some(input) if Path::new(&input) == allowed => allowed.to_path_buf(),
        Some(input) => resolve(allowed,workspace,Path::new(&input))?,
    };
    let parent = path.parent().ok_or_else(|| Error::invalid("卡片没有上级目录"))?;
    let doc = |input: &str| -> Result<PathBuf> {
        let fragment=Path::new(input);
        let primary=resolve_document(allowed,&repo_root,fragment)?;
        if !primary.exists() && !fragment.is_absolute() {
            let alternate=resolve_document(allowed,parent,fragment)?;
            if alternate.is_file() { return Ok(alternate); }
        }
        Ok(primary)
    };
    let feedback=doc(&feedback_doc)?;
    let task=optional(&input,"taskDoc")?.map(|p| doc(&p)).transpose()?;
    let output=match optional(&input,"outputDoc")? {
        Some(p)=>doc(&p)?,
        None=>resolve_document(allowed,parent,Path::new(&format!("{id}.output.json")))?,
    };
    let mut warnings=Vec::new();
    if path.file_stem().and_then(|name|name.to_str()) != Some(id.as_str()) { warnings.push("文件名与 id 不一致，以 id 为准".into()); }
    let source_group=match source.as_str() {
        "codex"|"agy"|"claude"|"other" => source.as_str(),
        _ => { warnings.push("未知来源按 other 分组，保留原文".into()); "other" }
    };
    let timestamps=fs::metadata(&path).ok();
    let birth=timestamps.as_ref().and_then(|meta|meta.created().ok()).map(chrono::DateTime::<chrono::Utc>::from);
    let modified=timestamps.as_ref().and_then(|meta|meta.modified().ok()).map(chrono::DateTime::<chrono::Utc>::from);
    let created=input["createdAt"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok());
    let (start,source_time)=if let Some(t)=birth { (t.to_rfc3339(),"birthtime") }
        else if let Some(t)=created { (t.with_timezone(&chrono::Utc).to_rfc3339(),"card") }
        else if let Some(t)=modified { (t.to_rfc3339(),"mtime") } else { (files::now(),"birthtime") };
    files::merge(&mut meta,&json!({"id":id,"title":title,"source":source,"sourceGroup":source_group,
        "repoRoot":repo_root,"feedbackPath":feedback,"resolvedFeedbackDoc":feedback,"feedbackDoc":feedback_doc,
        "taskPath":task,"resolvedTaskDoc":task,"outputPath":output,"resolvedOutputDoc":output,
        "doneMarker":done,"blockedPrefix":blocked,"progressPrefix":progress,
        "autoStart":input["autoStart"]==true,"autoStartConfigured":input.get("autoStart").is_some(),
        "autoTrigger":input["autoTrigger"]==true,"startTime":start,"startTimeSource":source_time}));
    Ok(Card { meta,path,repo_root,reference_root:allowed.into(),feedback,task,output,warnings })
}

fn resolve_document(root:&Path,base:&Path,fragment:&Path)->Result<PathBuf> {
    let path=base.join(fragment);
    let relative=path.strip_prefix(root).map_err(|_|Error::invalid("文档路径超出工作目录"))?;
    document(root,relative)
}

fn document(root:&Path,relative:&Path)->Result<PathBuf> {
    for part in relative.components() {
        let name=part.as_os_str().to_string_lossy().to_ascii_lowercase();
        if matches!(name.as_str(),".git"|".state"|".aws"|".ssh"|".codex"|".agents"|".npmrc"|".netrc"|"credentials"|"credentials.json"|"secrets.json"|"id_rsa"|"id_ed25519")
            || name.ends_with(".pem") || name.ends_with(".key") || name.ends_with(".pfx") {
            return Err(Error::invalid("引用文档不可指向应用状态或凭证文件"));
        }
    }
    files::inside(root,relative)
}

fn resolve(root: &Path, base: &Path, fragment: &Path) -> Result<PathBuf> {
    let path=base.join(fragment);
    let relative=path.strip_prefix(root).map_err(|_|Error::invalid("文档路径超出工作目录"))?;
    if relative.as_os_str().is_empty() { return Ok(root.into()); }
    files::inside(root,relative)
}
fn optional(value:&Value,key:&str)->Result<Option<String>> {
    if value[key].is_null() { return Ok(None); }
    value[key].as_str().map(str::trim).filter(|s|!s.is_empty()).map(|s|Some(s.into()))
        .ok_or_else(||Error::invalid(format!("{key} 必须为非空字符串")))
}
fn required(value:&Value,key:&str)->Result<String> { optional(value,key)?.ok_or_else(||Error::invalid(format!("缺少 {key}"))) }
fn fallback(settings:&Value,key:&str,default:&str)->String {
    let value=text(settings,key);
    if value.is_empty() { default.into() } else { value }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn doc_under_workspace_and_forbidden_files() {
        let dir=tempfile::tempdir().unwrap();
        let path=dir.path().join("sample.json");
        let mut card=json!({"schema":1,"id":"sample","source":"codex","title":"sample","feedbackDoc":"sample.md","doneMarker":"DONE-sample"});
        assert_eq!(parse_value(card.clone(),path.clone(),dir.path(),&json!({})).unwrap().feedback,dir.path().join("sample.md"));
        for forbidden in ["../outside.md",".ENV.local","sample.md:stream"] {
            card["feedbackDoc"]=json!(forbidden);
            assert!(parse_value(card.clone(),path.clone(),dir.path(),&json!({})).is_err());
        }
    }
}
