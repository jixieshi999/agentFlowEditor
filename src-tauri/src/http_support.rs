use std::{collections::{BTreeMap,BTreeSet,VecDeque}, fs, path::{Component,Path,PathBuf}};
use axum::{http::{header,HeaderValue}, response::{IntoResponse,Response}};
use serde_json::{json,Value};
use crate::{agent_params,agents,card_parser::Card,chain_store,command_writer,layout_store,settings_store,
    state_files::{self as files,array,strings,text,Error,Result},task_exec_store,task_graph::{self,Graph},template_store};

pub(crate) fn execution(root:&Path,card:&Card,settings:&Value)->Result<Value> {
    let overrides=task_exec_store::get(root,card.id())?;
    let mut effective=agent_params::effective(&card.meta,&overrides,settings);
    let mappings=agent_params::capabilities(effective["agent"].as_str().unwrap_or_default());
    for field in ["effort","permission"] {
        if effective[field].as_str().is_some_and(|value|mappings[field][value]["mapped"]==false) {
            effective[field]=Value::Null;
        }
    }
    let mut resolved=json!({"effectiveValues":effective});
    for field in ["agent","mode","model","effort","permission"] {
        let source=if effective[field].is_null() {"none"}
            else if overrides.get(field).is_some() {"override"}
            else if card.meta.get(field).is_some() {"card"}
            else {"default"};
        resolved[field]=json!({"value":effective[field],"source":source});
    }
    let default=command_writer::task_prompt(card.id(),&card.meta);
    let preset=command_writer::read(&card.command(root)?).ok();
    let prompt=preset.as_ref().and_then(|record|record["managedPrompt"].as_str()).unwrap_or(&default);
    let agent=effective["agent"].as_str().unwrap_or("antigravity");
    let preview=match agents::executable(agent,settings).and_then(|command|{
        let args=agent_params::args(agent,&effective,prompt,None,false)?;
        let line=command_writer::format_line(&command,&args);
        Ok(json!({"command":command,"args":args,"prompt":prompt,"commandLineText":line,"error":null}))
    }) {
        Ok(preview)=>preview,
        Err(error)=>json!({"command":null,"args":[],"commandLineText":"","error":error.message}),
    };
    let safe=settings_store::safe_view(settings);
    Ok(json!({"resolved":resolved,"overrides":overrides,"effectiveValues":effective,"isAutoRisk":effective["permission"]=="auto",
        "proxy":{"enabled":settings["proxyEnabled"]==true,"httpProxy":safe["httpProxy"],"httpsProxy":safe["httpsProxy"],
            "allProxy":safe["allProxy"],"noProxy":safe["noProxy"],"proxyCommandLine":preview["commandLineText"]},"preview":preview}))
}

pub(crate) fn sync_execution(root:&Path,card:&Card,request:&Value,settings:&Value,command_only:bool)->Result<Value> {
    let previous=task_exec_store::get(root,card.id())?;
    let saved=if command_only && request.get("agent").is_none() && request.get("model").is_none()
        && request.get("effort").is_none() && request.get("permission").is_none() {previous.clone()}
        else {task_exec_store::prepare(&previous,request)?};
    let effective=agent_params::effective(&card.meta,&saved,settings);
    let agent=effective["agent"].as_str().unwrap_or("antigravity");
    let workspace=card.path.parent().and_then(|path|path.strip_prefix(root).ok())
        .and_then(Path::to_str).filter(|path|!path.is_empty()).ok_or_else(||Error::invalid("卡片路径无效"))?;
    files::managed_task_dir(root,workspace)?;
    let command_path=card.command(root)?;
    let old=match files::read_text(&command_path,512*1024) {
        Ok(source)=>Some(source),
        Err(error) if error.status==404=>None,
        Err(error)=>return Err(error),
    };
    let parsed=old.as_ref().map(|source|command_writer::parse(source,&command_path)).transpose()?;
    let default=command_writer::task_prompt(card.id(),&card.meta);
    let prompt=parsed.as_ref().and_then(|record|record["managedPrompt"].as_str()).unwrap_or(&default);
    let command=agents::executable(agent,settings)?;
    let args=agent_params::args(agent,&effective,prompt,None,false)?;
    let line=command_writer::format_line(&command,&args);
    let body=command_writer::update(old.as_deref().unwrap_or_default(),&line,prompt,root,
        &strings(card.value("parentIds")),card.value("autoTrigger")==true)?;
    let changed=old.as_deref()!=Some(body.as_str());
    if changed { files::write_text(&command_path,&body,old.is_some())?; }
    if !saved.is_null() && saved!=previous {
        if let Err(error)=task_exec_store::save(root,card.id(),&saved) {
            if changed {
                let restore=if let Some(prior)=&old { files::write_text(&command_path,prior,true) }
                    else { files::delete_file(&command_path) };
                if restore.is_err() {return Err(Error::new(500,"执行设置保存失败，命令文件需要检查"));}
            }
            return Err(error);
        }
    }
    let mut response=execution(root,card,settings)?;
    files::merge(&mut response,&json!({"success":true,"taskId":card.id(),"filePath":command_path,"commandPath":command_path,
        "commandLineText":line,"settings":saved,"syncedCard":false,"syncedCommand":changed,
        "sync":{"card":"unchanged","command":if changed{"updated"}else{"unchanged"}}}));
    Ok(response)
}

pub(crate) fn save_chains(root:&Path,cards:&[Card],body:&Value)->Result<Value> {
    let chains=chain_store::normalize(body);
    let mut touched=BTreeSet::new();
    let old=chain_store::load(root)?;
    for chain in array(&old).iter().chain(array(&chains)) {
        for link in chain_store::links(chain) { touched.insert(link.to); }
    }
    let mut layout=layout_store::load(root)?;
    if let Some(map)=layout["parents"].as_object_mut() {
        for task in touched {map.remove(&task);}
    }
    let cards:Vec<_>=cards.iter().map(|card|card.meta.clone()).collect();
    task_graph::build(&cards,&chains,&layout).acyclic()?;
    layout_store::save(root,&layout)?;
    chain_store::save(root,&chains)?;
    Ok(chains)
}

pub(crate) fn layout(snapshot:&Value,graph:&Graph,saved:&Value)->Value {
    let tasks=array(&snapshot["tasks"]);
    let by_id:BTreeMap<_,_>=tasks.iter().filter_map(|task|Some((task["id"].as_str()?,task))).collect();
    let mut order=strings(&saved["order"]);
    order.retain(|id|by_id.contains_key(id.as_str()));
    for task in tasks {
        if let Some(id)=task["id"].as_str() {
            if !order.iter().any(|name|name==id) {order.push(id.into());}
        }
    }
    let mut depth=BTreeMap::new();
    for task in &graph.order {
        let index=graph.parents_map.get(task).into_iter().flatten().filter_map(|parent|depth.get(parent).copied()).max().map_or(0,|value:usize|value+1);
        depth.insert(task.clone(),index);
    }
    let mut levels=BTreeMap::<usize,Vec<&Value>>::new();
    for id in &order { levels.entry(*depth.get(id).unwrap_or(&0)).or_default().push(by_id[id.as_str()]); }
    let layers:Vec<_>=levels.into_iter().map(|(layer,tasks)|json!({"layerIndex":layer,"tasks":tasks})).collect();
    let mut edges=BTreeMap::<&str,Vec<&str>>::new();
    for link in &graph.links {
        if by_id.contains_key(link.from.as_str()) && by_id.contains_key(link.to.as_str()) {
            edges.entry(&link.from).or_default().push(&link.to);
            edges.entry(&link.to).or_default().push(&link.from);
        }
    }
    let mut visited=BTreeSet::new();
    let mut clusters=Vec::new();
    let mut isolated=Vec::new();
    for id in &order {
        let start=id.as_str();
        if visited.contains(start) { continue; }
        if !edges.contains_key(start) {isolated.push(by_id[start]);continue;}
        let mut queue=VecDeque::from([start]);
        let mut ids=BTreeSet::new();
        while let Some(current)=queue.pop_front() {
            if !visited.insert(current) {continue;}
            ids.insert(current);
            if let Some(neighbors)=edges.get(current) {queue.extend(neighbors.iter().copied());}
        }
        let members:Vec<_>=order.iter().filter(|id|ids.contains(id.as_str())).map(|id|by_id[id.as_str()]).collect();
        let links:Vec<_>=graph.links.iter().filter(|link|ids.contains(link.from.as_str())&&ids.contains(link.to.as_str())).collect();
        let mut inbound=BTreeMap::<&str,usize>::new();
        let mut outbound=BTreeMap::<&str,usize>::new();
        for link in &links {
            *outbound.entry(&link.from).or_default()+=1;
            *inbound.entry(&link.to).or_default()+=1;
        }
        let linear=links.len()+1==members.len() && inbound.values().chain(outbound.values()).all(|n|*n<=1);
        let layer_of:BTreeMap<_,_>=ids.into_iter().map(|id|(id,depth.get(id).copied().unwrap_or(0))).collect();
        clusters.push(json!({"id":format!("cluster-{}",clusters.len()+1),"tasks":members,"edges":links,
            "layerOfTask":layer_of,"maxLayer":layer_of.values().copied().max().unwrap_or(0),"isLinear":linear}));
    }
    let mut positions=json!({});
    if let Some(map)=saved["positions"].as_object() {
        for (id,value) in map {if by_id.contains_key(id.as_str()) {positions[id]=value.clone();}}
    }
    json!({"success":true,"workDirectory":snapshot["workDirectory"],"layout":saved,"layers":layers,"layerOfTask":depth,
        "clusters":clusters,"isolatedTasks":isolated,"parentsMap":graph.parents_map,"order":order,
        "positions":positions,"layoutMode":saved["layoutMode"]})
}

pub(crate) fn folders(input:&str)->Result<Value> {
    let current=settings_store::absolute_directory(input)?;
    let entries=fs::read_dir(&current).map_err(|_|Error::invalid("目录不存在或无法访问"))?;
    let mut folders=Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind|kind.is_dir()&&!kind.is_symlink()) {continue;}
        let name=entry.file_name();
        let Some(name)=name.to_str() else {continue;};
        if name.starts_with('.') || files::inside(&current,Path::new(name)).is_err() {continue;}
        folders.push(json!({"name":name,"path":entry.path()}));
    }
    folders.sort_by_key(|folder|text(folder,"name").to_lowercase());
    let root:PathBuf=current.components().take_while(|part|matches!(part,Component::Prefix(_)|Component::RootDir)).map(|part|part.as_os_str()).collect();
    let name=current.file_name().and_then(|name|name.to_str()).map(str::to_owned).unwrap_or_else(||current.to_string_lossy().into_owned());
    Ok(json!({"success":true,"path":current,"name":name,"parent":current.parent(),"root":root,"folders":folders}))
}

fn generate_command(root:&Path,card:&Value,settings:&Value)->Result<String> {
    let id=card["id"].as_str().ok_or_else(||Error::invalid("任务 ID 缺失"))?;
    let effective=agent_params::effective(card,&Value::Null,settings);
    let agent=effective["agent"].as_str().unwrap_or("antigravity");
    let prompt=command_writer::task_prompt(id,card);
    let args=agent_params::args(agent,&effective,&prompt,None,false)?;
    let line=command_writer::format_line(&agents::executable(agent,settings)?,&args);
    command_writer::update("",&line,&prompt,root,&strings(&card["parentIds"]),card["autoTrigger"]==true)
}

pub(crate) fn instantiate(root:&Path,id:&str,prefix:&str,settings:&Value)->Result<Value> {
    let subdir=settings["taskSubdirectory"].as_str().unwrap_or("tasks");
    let preview=template_store::preview(root,id,prefix,subdir,settings)?;
    if preview["hasConflicts"]==true {return Err(Error::new(409,"目标文件已存在，已中止生成"));}
    let cards=array(&preview["previewCards"]);
    let dir=files::inside(root,Path::new(subdir))?;
    let mut combined=Vec::new();
    let mut commands=BTreeMap::new();
    for card in cards {
        let id=text(card,"id");
        let parsed=crate::card_parser::parse_value(card.clone(),dir.join(format!("{id}.json")),root,settings)?;
        combined.push(parsed.meta);
        commands.insert(id,generate_command(root,card,settings)?);
    }
    task_graph::build(&combined,&json!([]),&json!({})).acyclic()?;
    let paths=template_store::create_files(root,subdir,cards,&commands)?;
    let ids:Vec<_>=cards.iter().map(|card|text(card,"id")).collect();
    Ok(json!({"success":true,"batchPrefix":preview["batchPrefix"],"createdCount":ids.len(),"createdCards":ids,"createdFiles":paths}))
}

pub(crate) fn duplicate(root:&Path,settings:&Value,source:&Card,body:&Value)->Result<Value> {
    let id=text(body,"newTaskId");
    let id=files::id(id.trim())?;
    let subdir=settings["taskSubdirectory"].as_str().unwrap_or("tasks");
    let mut record=source.meta.clone();
    let title=text(body,"title");
    record["title"]=json!(if title.trim().is_empty(){text(&source.meta,"title")}else{title.trim().into()});
    record["parentIds"]=json!([]);
    record["dependsOn"]=json!([]);
    record["autoTrigger"]=json!(body["autoTrigger"]==true);
    for key in ["agent","mode","model","effort","permission","tags","totalStages"] {
        if let Some(value)=body.get(key) {record[key]=value.clone();}
    }
    let mut card=template_store::new_card(id,subdir,&record,settings);
    let content=body["taskDocContent"].as_str().map(str::to_owned).or_else(||source.task.as_ref().and_then(|path|source.reference(path).and_then(|path|files::read_text(&path,1024*1024)).ok()));
    card["taskDocContent"]=json!(content);
    let command=generate_command(root,&card,settings)?;
    let paths=template_store::create_files(root,subdir,&[card.clone()],&BTreeMap::from([(id.into(),command)]))?;
    card.as_object_mut().unwrap().remove("taskDocContent");
    Ok(json!({"success":true,"taskId":id,"card":card,"commandPath":paths.iter().find(|path|path.to_string_lossy().ends_with(".command.txt"))}))
}

pub(crate) fn protocol(route:&str,settings:&Value,query:&BTreeMap<String,String>)->Result<Response> {
    let work=query.get("workDir").map(String::as_str).or_else(||settings["workDirectory"].as_str()).unwrap_or_default();
    let work=Path::new(work);
    let work=if work.file_name().and_then(|name|name.to_str()).is_some_and(|name|name.eq_ignore_ascii_case("doc-agent")) {
        work.parent().unwrap_or(work)
    } else {work};
    let subdir=query.get("taskSubdirectory").or_else(||query.get("subDir")).map(String::as_str)
        .or_else(||settings["taskSubdirectory"].as_str()).unwrap_or("tasks");
    let source=query.get("source").map(String::as_str).or_else(||settings["defaultSource"].as_str()).unwrap_or("custom-agent");
    let marker=query.get("marker").map(String::as_str).or_else(||settings["defaultDoneMarkerTemplate"].as_str()).unwrap_or("DONE-{id}");
    let blocked=query.get("blocked").map(String::as_str).or_else(||settings["defaultBlockedPrefix"].as_str()).unwrap_or("BLOCKED:");
    let progress=query.get("progress").map(String::as_str).or_else(||settings["defaultProgressPrefix"].as_str()).unwrap_or("PROGRESS:");
    let directory=work.join(subdir);
    let directory=directory.to_string_lossy();
    let auto=settings["defaultAutoStart"]==true;
    let max_retries=settings["taskMaxRetries"].as_u64().unwrap_or(0);
    let delay=settings["taskRetryDelaySeconds"].as_u64().unwrap_or(5);
    let watch=settings["defaultMaxWatchHours"].as_f64().unwrap_or(30.0);
    let stale=settings["defaultStaleAfterMinutes"].as_f64().unwrap_or(30.0);
    if route.ends_with("/prompt") {
        let done=marker.replacen("{id}","任务唯一标识",1);
        let markdown=include_str!("protocol/agent-prompt.md")
            .replace("NATIVE_TEMPLATE_DIRECTORY",&directory)
            .replace("NATIVE_TEMPLATE_SUBDIRECTORY",subdir)
            .replace("NATIVE_TEMPLATE_SOURCE",source)
            .replace("NATIVE_TEMPLATE_AGENT",settings["defaultAgent"].as_str().unwrap_or("antigravity"))
            .replace("NATIVE_TEMPLATE_DONE",&done)
            .replace("NATIVE_TEMPLATE_BLOCKED",blocked)
            .replace("NATIVE_TEMPLATE_PROGRESS",progress)
            .replace("NATIVE_TEMPLATE_AUTO",if auto{"true"}else{"false"})
            .replace("NATIVE_TEMPLATE_WATCH",&watch.to_string())
            .replace("NATIVE_TEMPLATE_STALE",&stale.to_string())
            .replace("NATIVE_TEMPLATE_RETRIES",&max_retries.to_string())
            .replace("NATIVE_TEMPLATE_RETRY_DELAY",&delay.to_string());
        return Ok(([(header::CONTENT_TYPE,"text/markdown; charset=utf-8")],markdown).into_response());
    }
    let mut protocol:Value=serde_json::from_str(include_str!("protocol/agent-protocol.json"))?;
    let pattern=format!("{}/{{id}}.command.txt",directory.replace('\\',"/"));
    let mut seen=BTreeSet::new();
    let supported:Vec<_>=settings["customSources"].as_str().unwrap_or("codex, agy, claude")
        .split(|c:char|c==','||c==';'||c.is_whitespace()).filter(|s|!s.is_empty()&&seen.insert(s.to_lowercase())).collect();
    protocol["taskDirectory"]=json!(&directory);
    protocol["commandFilePattern"]=json!(pattern);
    protocol["commandSpec"]["pattern"]=json!(pattern);
    protocol["defaultSource"]=json!(source);
    protocol["supportedSources"]=json!(supported);
    protocol["doneMarkerTemplate"]=json!(marker);
    protocol["blockedPrefix"]=json!(blocked);
    protocol["progressPrefix"]=json!(progress);
    protocol["defaultAutoStart"]=json!(auto);
    protocol["executionSpec"]["maxConcurrentTasks"]=json!(settings["maxConcurrentTasks"].as_u64().unwrap_or(5));
    protocol["executionSpec"]["maxRetries"]=json!(max_retries);
    protocol["executionSpec"]["retryDelaySeconds"]=json!(delay);
    protocol["defaultTimeouts"]=json!({"staleAfterMinutes":stale,"maxWatchHours":watch});
    let mut response=([(header::CONTENT_TYPE,"application/json; charset=utf-8")],serde_json::to_string_pretty(&protocol)?).into_response();
    if query.get("download").is_some_and(|value|value=="1") {
        response.headers_mut().insert(header::CONTENT_DISPOSITION,HeaderValue::from_static("attachment; filename=\".agent-protocol.json\""));
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn layout_preserves_connected_task_shapes() {
        let cards=vec![json!({"id":"a"}),json!({"id":"b","parentIds":["a"]}),json!({"id":"c"})];
        let graph=task_graph::build(&cards,&json!([]),&json!({}));
        let view=layout(&json!({"tasks":cards}),&graph,&json!({"order":["a","b","c"]}));
        assert_eq!(view["clusters"][0]["maxLayer"],1);
        assert_eq!(view["isolatedTasks"][0]["id"],"c");
    }
}
