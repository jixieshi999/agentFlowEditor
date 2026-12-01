use std::{collections::{BTreeMap, BTreeSet}, fs,path::{Path,PathBuf}};
use serde_json::{json,Value};
use crate::{card_parser::Card, state_files::{self as files,array,id,strings,text,Error,Result}};

fn template_path(root:&Path,name:&str)->Result<PathBuf> {
    let name=id(name)?;
    files::state_path(root,format!("templates/{name}.json"))
}

fn legacy(root:&Path)->Result<Vec<Value>> {
    let doc=files::optional_json(&files::state_path(root,"templates.json")?,json!([]))?;
    Ok(doc.as_array().cloned().unwrap_or_else(||array(&doc["templates"]).to_vec()))
}

pub(crate) fn get(root:&Path,name:&str)->Result<Value> {
    match files::read_json(&template_path(root,name)?) {
        Err(error) if error.status==404=>legacy(root)?.into_iter().find(|record|record["id"]==name).ok_or_else(Error::missing),
        result=>result,
    }
}

pub(crate) fn list(root:&Path)->Result<Vec<Value>> {
    let mut templates:BTreeMap<String,Value>=legacy(root)?.into_iter().filter_map(|record| {
        let name=record["id"].as_str()?.to_owned();
        Some((name,record))
    }).collect();
    let dir=files::state_path(root,"templates")?;
    if dir.is_dir() {
        for entry in fs::read_dir(dir)?.flatten() {
            let name=entry.file_name();
            let Some(name)=name.to_str().and_then(|name|name.strip_suffix(".json")).filter(|name|id(name).is_ok()) else {continue;};
            if let Ok(record)=files::read_json(&template_path(root,name)?) { templates.insert(name.into(),record); }
        }
    }
    let mut list:Vec<_>=templates.into_values().map(|record|json!({"id":record["id"],"name":record["name"],
        "description":text(&record,"description"),"taskCount":array(&record["tasks"]).len(),
        "createdAt":record["createdAt"],"updatedAt":record["updatedAt"]})).collect();
    list.sort_by(|a,b|text(b,"updatedAt").cmp(&text(a,"updatedAt")));
    Ok(list)
}

pub(crate) fn create(root:&Path,body:&Value,cards:&[Card],parents:&Value)->Result<Value> {
    let name=required_name(body)?;
    let selected=strings(&body["taskIds"]);
    if selected.is_empty() || selected.len()>100 { return Err(Error::invalid("请选择 1 到 100 个任务")); }
    let indices:BTreeMap<_,_>=selected.iter().enumerate().map(|(index,id)|(id.as_str(),index)).collect();
    let mut tasks=Vec::new();
    for (index,task) in selected.iter().enumerate() {
        let card=cards.iter().find(|card|card.id()==task).ok_or_else(Error::missing)?;
        let mut record=json!({"index":index,"originalId":task,"title":card.value("title"),"source":card.value("source"),
            "parentIndices":strings(&parents[task]).iter().filter_map(|p|indices.get(p.as_str()).copied()).collect::<Vec<_>>()});
        for field in ["agent","mode","model","effort","permission","totalStages","tags","inputSchema","outputSchema",
            "parameterVersion","inputVersions","requireInputParameters","maxRetries","retryDelaySeconds"] {
            if !card.value(field).is_null() { record[field]=card.value(field).clone(); }
        }
        if body["includeTaskDocs"]==true {
            if let Some(path)=&card.task { record["taskDocContent"]=json!(files::read_text(&card.reference(path)?,1024*1024)?); }
        }
        tasks.push(record);
    }
    let name_id=format!("tpl-{}",uuid::Uuid::new_v4());
    let time=files::now();
    let record=json!({"id":name_id,"name":name,"description":text(body,"description").trim(),"createdAt":time,"updatedAt":time,"tasks":tasks});
    files::write_json(&template_path(root,&name_id)?,&record)?;
    Ok(record)
}

fn required_name(body:&Value)->Result<String> {
    let name=text(body,"name").trim().to_owned();
    if name.is_empty() || name.encode_utf16().count()>100 { return Err(Error::invalid("模板名称长度无效")); }
    Ok(name)
}

pub(crate) fn update(root:&Path,name:&str,body:&Value)->Result<Value> {
    let mut record=get(root,name)?;
    if body.get("name").is_some() { record["name"]=json!(required_name(body)?); }
    if let Some(description)=body["description"].as_str() { record["description"]=json!(description.trim()); }
    record["updatedAt"]=json!(files::now());
    files::write_json(&template_path(root,name)?,&record)?;
    Ok(record)
}

pub(crate) fn delete(root:&Path,name:&str)->Result<()> {
    get(root,name)?;
    let path=template_path(root,name)?;
    let mut legacy=legacy(root)?;
    let count=legacy.len();
    legacy.retain(|record|record["id"]!=name);
    if count!=legacy.len() { files::write_json(&files::state_path(root,"templates.json")?,&json!(legacy))?; }
    files::delete_file(&path)
}

pub(crate) fn new_card(id_value:&str,subdirectory:&str,record:&Value,settings:&Value)->Value {
    let dir=subdirectory.replace('\\',"/");
    let mut card=json!({"schema":1,"id":id_value,"title":record["title"],"source":record["source"].as_str().unwrap_or("custom-agent"),
        "taskDoc":format!("{dir}/{id_value}-task.md"),"feedbackDoc":format!("{dir}/{id_value}-feedback.md"),
        "outputDoc":format!("{dir}/{id_value}.output.json"),"doneMarker":settings["defaultDoneMarkerTemplate"].as_str().unwrap_or("DONE-{id}").replace("{id}",id_value),
        "blockedPrefix":settings["defaultBlockedPrefix"].as_str().unwrap_or("BLOCKED:"),"progressPrefix":settings["defaultProgressPrefix"].as_str().unwrap_or("PROGRESS:"),
        "autoStart":false,"autoTrigger":record["autoTrigger"]==true,"totalStages":record["totalStages"].as_u64().unwrap_or(4),"createdAt":files::now()});
    for field in ["parentIds","dependsOn","agent","mode","model","effort","permission","tags","inputSchema","outputSchema",
        "parameterVersion","inputVersions","requireInputParameters","maxRetries","retryDelaySeconds","conversationId","note"] {
        if let Some(value)=record.get(field).filter(|value|!value.is_null()) { card[field]=value.clone(); }
    }
    card
}

pub(crate) fn preview(root:&Path,name:&str,prefix:&str,subdirectory:&str,settings:&Value)->Result<Value> {
    let prefix=id(prefix.trim())?;
    if prefix.len()>100 { return Err(Error::invalid("批次前缀过长")); }
    let dir=files::inside(root,Path::new(subdirectory))?;
    let template=get(root,name)?;
    let tasks=array(&template["tasks"]);
    if tasks.is_empty() || tasks.len()>100 { return Err(Error::invalid("模板任务数量无效")); }
    let mut paths=Vec::new();
    let mut conflicts=Vec::new();
    let mut cards=Vec::new();
    let indices:BTreeMap<u64,String>=tasks.iter().enumerate().map(|(index,task)| {
        (task["index"].as_u64().unwrap_or(index as u64),format!("{prefix}-{:02}",index+1))
    }).collect();
    if indices.len()!=tasks.len() { return Err(Error::invalid("模板任务编号重复")); }
    let id_remap:BTreeMap<String,String>=tasks.iter().enumerate().filter_map(|(index,task)| {
        Some((task["originalId"].as_str()?.into(),indices[&task["index"].as_u64().unwrap_or(index as u64)].clone()))
    }).collect();
    for (index,task) in tasks.iter().enumerate() {
        let name=&indices[&task["index"].as_u64().unwrap_or(index as u64)];
        for suffix in [".json","-task.md","-feedback.md"] {
            let path=files::inside(&dir,Path::new(&format!("{name}{suffix}")))?;
            if path.exists() { conflicts.push(path.clone()); }
            paths.push(path);
        }
        let parents:Vec<_>=array(&task["parentIndices"]).iter().filter_map(|v|indices.get(&v.as_u64()?).cloned()).collect();
        let mut record=task.clone();
        record["parentIds"]=json!(parents);
        record["autoTrigger"]=json!(!parents.is_empty());
        if let Some(map)=record["inputVersions"].as_object().cloned() {
            record["inputVersions"]=Value::Object(map.into_iter().map(|(k,v)|(id_remap.get(&k).cloned().unwrap_or(k),v)).collect());
        }
        if let Some(schema)=record.get_mut("inputSchema").filter(|schema|schema.is_object()) {
            if let Some(map)=schema["properties"].as_object().cloned() {
                schema["properties"]=Value::Object(map.into_iter().map(|(k,v)|(id_remap.get(&k).cloned().unwrap_or(k),v)).collect());
            }
            if let Some(required)=schema.get_mut("required").and_then(Value::as_array_mut) {
                for name in required {
                    if let Some(remap)=name.as_str().and_then(|old|id_remap.get(old)) { *name=json!(remap); }
                }
            }
        }
        let mut card=new_card(name,subdirectory,&record,settings);
        card["taskDocContent"]=task["taskDocContent"].clone();
        cards.push(card);
    }
    Ok(json!({"template":template,"batchPrefix":prefix,"filesToGenerate":paths,"previewCards":cards,
        "hasConflicts":!conflicts.is_empty(),"conflicts":conflicts}))
}

// Prepare all paths before creating any files. On failure remove only files created by this call.
pub(crate) fn create_files(root:&Path,subdirectory:&str,cards:&[Value],commands:&BTreeMap<String,String>)->Result<Vec<PathBuf>> {
    let dir=files::managed_task_dir(root,subdirectory)?;
    let mut plan=Vec::new();
    let mut targets=BTreeSet::new();
    for card in cards {
        let name=text(card,"id");
        id(&name)?;
        let title=text(card,"title");
        let mut body=card.clone();
        body.as_object_mut().ok_or_else(||Error::invalid("卡片必须是对象"))?.remove("taskDocContent");
        let serialized=format!("{}\n",serde_json::to_string_pretty(&body)?);
        let task=card["taskDocContent"].as_str().map(str::to_owned).unwrap_or_else(||format!("# {title}\n\n## 任务需求\n"));
        let feedback=format!("# {title} 回馈\n\n请按任务单记录进度。\n");
        let mut related=vec![("-task.md",task),("-feedback.md",feedback)];
        if let Some(command)=commands.get(&name) { related.push((".command.txt",command.clone())); }
        related.push((".json",serialized));
        for (suffix,data) in related {
            let path=files::inside(&dir,Path::new(&format!("{name}{suffix}")))?;
            if path.exists() || !targets.insert(path.clone()) { return Err(Error::new(409,"目标文件已存在")); }
            plan.push((path,data));
        }
    }
    let mut created: Vec<PathBuf> = Vec::new();
    for (path,data) in plan {
        if let Err(error)=files::write_text(&path,&data,false) {
            for owned in created.iter().rev() { let _=files::delete_file(owned); }
            return Err(error);
        }
        created.push(path);
    }
    Ok(created)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn generates_new_files_and_never_overwrites_a_card() {
        let dir=tempfile::tempdir().unwrap();
        let card=new_card("fixture","tasks",&json!({"title":"样例"}),&json!({}));
        let generated=create_files(dir.path(),"tasks",&[card.clone()],&BTreeMap::new()).unwrap();
        assert_eq!(generated.len(),3);
        assert!(create_files(dir.path(),"tasks",&[card],&BTreeMap::new()).is_err());
    }
}
