use std::{collections::{BTreeMap,BTreeSet,HashMap},fs,path::{Path,PathBuf},sync::{Arc,Mutex,MutexGuard},time::Duration};
use chrono::{DateTime,Utc};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use tokio::sync::{watch,Notify};
use tokio_util::sync::CancellationToken;
use crate::{agent_params,agents,card_parser::{self,Card},chain_store,command_writer,layout_store,notifier,parameter_contract,
    safe_exec,settings_store::{self,SettingsStore},state_files::{self as files,array,text,Error,Result},tag_store,
    task_contract_store,task_evaluator::{self,Gate},task_exec_store,task_graph::{self,Graph},task_runs};

pub(crate) struct Monitor {
    core: Mutex<Core>,
    tx: watch::Sender<Arc<Value>>,
    wake: Arc<Notify>,
    pub shutdown: CancellationToken,
}

pub(crate) struct Core {
    pub settings: Value,
    pub cards: Vec<Card>,
    pub graph: Graph,
    pub store: SettingsStore,
    active: HashMap<String,CancellationToken>,
}

struct Entry {
    card: Card,
    state: Value,
    fingerprint: String,
    document: Option<Value>,
    output_errors: Vec<String>,
    parameter_errors: Vec<String>,
    blocked_by: Vec<String>,
    input: Value,
    input_files: Value,
    missing: Vec<String>,
    message: Option<String>,
}

struct Launch { root: PathBuf, run_id: String, request: safe_exec::Request }
struct Scan { snapshot: Value, launches: Vec<Launch>, notifications: Vec<(String,String)> }

pub(crate) enum Control { Start, Resume, Stop, Archive(bool), Schedule(DateTime<Utc>), CancelSchedule }

impl Monitor {
    pub fn open(store:SettingsStore,workspace:Option<&Path>)->Result<Arc<Self>> {
        let settings=store.open(workspace)?;
        let (tx,_)=watch::channel(Arc::new(json!({"workDirectory":settings["workDirectory"],"scannedAt":files::now(),
            "graph":Graph::default(),"tasks":[],"count":0,"message":"正在扫描...","errors":[]})));
        Ok(Arc::new(Self { core:Mutex::new(Core {settings,store,cards:vec![],graph:Graph::default(),active:HashMap::new()}),
            tx,wake:Arc::new(Notify::new()),shutdown:CancellationToken::new() }))
    }

    pub fn core(&self)->MutexGuard<'_,Core> { self.core.lock().unwrap_or_else(|p|p.into_inner()) }
    pub fn settings(&self)->Value { self.core().settings.clone() }
    pub fn snapshot(&self)->Arc<Value> { self.tx.borrow().clone() }
    pub fn subscribe(&self)->watch::Receiver<Arc<Value>> { self.tx.subscribe() }
    pub fn signal(&self) { self.wake.notify_one(); }
    pub fn has_running_processes(&self) -> bool { !self.core().active.is_empty() }
    pub fn cancel_processes(&self) {
        for token in self.core().active.values() { token.cancel(); }
    }

    pub fn refresh(self:&Arc<Self>)->Result<Arc<Value>> {
        let mut core=self.core();
        let before=self.snapshot();
        let scan=core.scan(&before,self.shutdown.is_cancelled())?;
        let snapshot=Arc::new(scan.snapshot);
        self.tx.send_replace(snapshot.clone());
        let settings=core.settings.clone();
        drop(core);
        for launch in scan.launches {
            let monitor=self.clone();
            tokio::spawn(async move {
                let cancel=launch.request.cancel.clone();
                let outcome=safe_exec::execute(launch.request).await;
                monitor.process_exit(&launch.root,&launch.run_id,outcome,cancel.is_cancelled());
            });
        }
        for (title,status) in scan.notifications {
            let settings=settings.clone();
            tokio::spawn(async move { notifier::notify(&settings,&title,&status).await; });
        }
        Ok(snapshot)
    }

    fn process_exit(&self,root:&Path,run_id:&str,outcome:Result<safe_exec::Output>,cancelled:bool) {
        let mut core=self.core();
        core.active.remove(run_id);
        if let Ok(mut runs)=task_runs::load(root) {
            if let Some(run)=runs.iter_mut().find(|run|run["runId"]==run_id) {
                if run["status"]=="Running" {
                    if self.shutdown.is_cancelled() { task_runs::finish(run,"Interrupted",Some("桌面服务已关闭，请手动恢复")); }
                    else { task_runs::process_result(run,outcome,cancelled); }
                    let _=task_runs::persist(root,run);
                }
            }
        }
        self.signal();
    }

    pub async fn background(self:Arc<Self>) {
        let mut monitored=PathBuf::new();
        let mut watcher=None;
        loop {
            if self.shutdown.is_cancelled() { break; }
            let settings=self.settings();
            let root=settings_store::work_dir(&settings);
            if monitored!=root {
                monitored=root.clone();
                watcher=make_watcher(&root,&self.wake).ok();
            } else if watcher.is_none() && root.is_dir() { watcher=make_watcher(&root,&self.wake).ok(); }
            if let Err(error)=self.refresh() {
                self.tx.send_replace(Arc::new(json!({"workDirectory":root,"scannedAt":files::now(),
                    "graph":Graph::default(),"tasks":[],"count":0,"message":"扫描暂时失败","errors":[error.message]})));
            }
            let snapshot=self.snapshot();
            let has_pending=array(&snapshot["tasks"]).iter().any(|task| {
                task["scheduledAt"].is_string() || matches!(task["execution"]["status"].as_str(),Some("Queued"|"RetryWaiting"|"Running"|"AwaitingCompletion"))
            });
            let interval=if has_pending {1} else {settings["pollIntervalSeconds"].as_f64().unwrap_or(60.0) as u64};
            tokio::select! {
                _=self.shutdown.cancelled()=>break,
                _=self.wake.notified()=>{},
                _=tokio::time::sleep(Duration::from_secs(interval.max(1)))=>{},
            }
        }
        for token in self.core().active.values() { token.cancel(); }
    }

    pub fn control(self:&Arc<Self>,ids:&[String],control:Control)->Result<Arc<Value>> {
        if ids.is_empty() || ids.len()>500 { return Err(Error::invalid("请至少选择一个任务")); }
        self.refresh()?;
        {
            let core=self.core();
            let root=core.root();
            let mut runs=task_runs::load(&root)?;
            let mut seen=BTreeSet::new();
            for id in ids {
                if !seen.insert(id.to_ascii_lowercase()) { continue; }
                let Some(card)=core.cards.iter().find(|card|card.id().eq_ignore_ascii_case(id)) else {continue;};
                let (mut state,fingerprint)=load_state(&root,card)?;
                let run=runs.iter_mut().rev().find(|run|run["taskId"]==card.id());
                if run.as_ref().is_some_and(|run|task_runs::active(run)) && matches!(control,Control::Start|Control::Resume|Control::Schedule(_)) {continue;}
                match control {
                    Control::Start if state["lastStatus"]=="Completed"=>continue,
                    Control::Start|Control::Resume=>arm(&mut state),
                    Control::Stop=>{
                        state["stopped"]=json!(true);
                        state["executionRequested"]=json!(false);
                        state["scheduledAt"]=Value::Null;
                        if let Some(run)=run.filter(|run|task_runs::active(run)) {
                            let run_id=text(run,"runId");
                            if let Some(token)=core.active.get(&run_id) { token.cancel(); }
                            else if run["status"]!="Running" || run["engine"]=="native-rust" {
                                task_runs::finish(run,"Cancelled",Some("任务已取消"));
                                task_runs::persist(&root,run)?;
                            }
                        }
                    }
                    Control::Archive(archived)=>{state["archived"]=json!(archived);}
                    Control::Schedule(at)=>{
                        reset_state(&mut state);
                        state["scheduledAt"]=json!(at.to_rfc3339());
                        state["stopped"]=json!(false);
                        state["started"]=json!(false);
                        state["executionRequested"]=json!(false);
                    }
                    Control::CancelSchedule=>{state["scheduledAt"]=Value::Null;}
                }
                persist_state(&root,card,&state,&fingerprint,&core.settings)?;
            }
        }
        self.signal();
        self.refresh()
    }

    /// Node 端 `POST /api/tasks/:id/continue` 的 Rust 对应实现。
    /// 不改 Control 枚举：continue 是 Monitor 的独立方法，避免影响 control() 的 17 个匹配点。
    pub fn continue_task(self:&Arc<Self>,id:&str,instruction:Option<String>)->Result<Arc<Value>> {
        self.continue_task_with_limit(id,instruction,1000)
    }

    pub fn continue_task_discussion(self:&Arc<Self>,id:&str,instruction:String)->Result<Arc<Value>> {
        self.continue_task_with_limit(id,Some(instruction),8192)
    }

    fn continue_task_with_limit(self:&Arc<Self>,id:&str,instruction:Option<String>,limit:usize)->Result<Arc<Value>> {
        self.refresh()?;
        let root=self.core().root();
        let (card_id,mut state,fingerprint,settings)={
            let core=self.core();
            let card=core.card(id)?;
            let (state,fingerprint)=load_state(&root,card)?;
            (card.id().to_owned(),state,fingerprint,core.settings.clone())
        };
        let runs=task_runs::load(&root)?;
        let prior=task_runs::latest(&runs,&card_id);
        if prior.is_some_and(task_runs::active) { return Err(Error::new(409,"任务正在执行或排队中")); }
        let clean=instruction.unwrap_or_default().chars().filter(|c|!c.is_control() || matches!(c,'\n'|'\r'|'\t')).collect::<String>();
        let clean=clean.trim().chars().take(limit).collect::<String>();
        if state["lastStatus"]=="Completed" && clean.is_empty() { return Err(Error::invalid("任务已完成，请补充本次需要完善的要求")); }
        arm(&mut state); // arm 内部会调用 reset_state，清掉上一轮的终态
        state["continueRequested"]=json!(true);
        state["continueInstruction"]=if clean.is_empty(){Value::Null}else{json!(clean)};
        state["continueFromRunId"]=prior.map(|run| run["runId"].clone()).unwrap_or(Value::Null);
        {
            let core=self.core();
            let card=core.card(&card_id)?;
            persist_state(&root,card,&state,&fingerprint,&settings)?;
        }
        self.signal();
        self.refresh()
    }
}

impl Core {
    pub fn root(&self)->PathBuf { settings_store::work_dir(&self.settings) }
    pub fn card(&self,id:&str)->Result<&Card> {
        self.cards.iter().find(|card|card.id().eq_ignore_ascii_case(id)).ok_or_else(Error::missing)
    }
    pub fn update_settings(&mut self,patch:Value)->Result<Value> {
        self.settings=self.store.update(&self.settings,patch)?;
        Ok(self.settings.clone())
    }

    fn scan(&mut self,before:&Value,stopping:bool)->Result<Scan> {
        let root=self.root();
        let subdirectory=self.settings["taskSubdirectory"].as_str().unwrap_or("tasks");
        let directory=files::inside(&root,Path::new(subdirectory))?;
        let mut errors=Vec::new();
        let mut entries=BTreeMap::<String,Entry>::new();
        let mut invalid=Vec::new();
        let mut seen=BTreeSet::new();
        if !directory.is_dir() {
            self.cards.clear();
            self.graph=Graph::default();
            return Ok(Scan { snapshot:json!({"workDirectory":root,"scannedAt":files::now(),"graph":self.graph,"tasks":[],
                "count":0,"message":if root.is_dir(){"工作目录下还没有任务卡片"}else{"工作目录不存在"},"errors":[]}),
                launches:vec![],notifications:vec![] });
        }
        let mut paths: Vec<_>=fs::read_dir(directory)?.flatten().map(|entry|entry.path()).filter(|path| {
            path.file_name().and_then(|name|name.to_str()).is_some_and(|name| {
                let lower=name.to_ascii_lowercase();
                lower.ends_with(".json") && !lower.starts_with(".env.") && !lower.ends_with(".output.json")
            })
        }).collect();
        paths.sort();
        let tags=tag_store::load(&root)?;
        for path in paths {
            match card_parser::parse(&path,&root,&self.settings) {
                Ok(mut card) if seen.insert(card.id().to_ascii_lowercase())=>{
                    let contract=task_contract_store::load(&root,card.id())?;
                    files::merge(&mut card.meta,&contract);
                    let (state,fingerprint)=load_state(&root,&card)?;
                    let document=card.reference(&card.output).and_then(|path|files::read_json(&path)).ok();
                    let output_errors=document.as_ref().map(|document|parameter_contract::output(document,&card.meta))
                        .unwrap_or_else(||if card.output.exists(){vec!["输出参数文档无法读取".into()]}else{vec![]});
                    entries.insert(card.id().into(),Entry {card,state,fingerprint,document,output_errors,parameter_errors:vec![],
                        blocked_by:vec![],input:json!({}),input_files:json!({}),missing:vec![],message:None});
                }
                result=>{
                    let error=result.err().map(|e|e.message).unwrap_or_else(||"卡片 ID 重复".into());
                    invalid.push(json!({"id":format!("invalid:{}",path.display()),"title":path.file_name().and_then(|n|n.to_str()),
                        "status":"Invalid","source":"other","sourceGroup":"other","progress":"卡片解析失败","message":error,
                        "cardPath":path,"hasCommand":false,"archived":false,"tags":[],"blockedBy":[],"parentIds":[],"dependsOn":[],"previewLines":[]}));
                }
            }
        }
        let chains=chain_store::load(&root)?;
        let layout=layout_store::load(&root)?;
        self.cards=entries.values().map(|entry|entry.card.clone()).collect();
        let cards:Vec<_>=self.cards.iter().map(|card|card.meta.clone()).collect();
        self.graph=task_graph::build(&cards,&chains,&layout);
        let mut runs=task_runs::load(&root)?;
        let now=Utc::now();
        for run in &mut runs {
            if run["engine"].is_null() && matches!(run["status"].as_str(), Some("Starting" | "Running")) {
                task_runs::recover_legacy_worker(&root, run)?;
            } else if run["engine"]=="native-rust" && matches!(run["status"].as_str(),Some("Starting"|"Running"))
                && !self.active.contains_key(run["runId"].as_str().unwrap_or_default()) {
                task_runs::finish(run,"Interrupted",Some("服务重启中断了运行监控，请手动恢复"));
                task_runs::persist(&root,run)?;
            }
        }
        let mut finished=BTreeMap::new();
        let mut tasks=invalid;
        let mut notifications=Vec::new();
        let old_status:BTreeMap<_,_>=if before["workDirectory"].as_str()==root.to_str() {
            array(&before["tasks"]).iter().filter_map(|task|Some((task["id"].as_str()?,task["status"].as_str()?))).collect()
        } else {BTreeMap::new()};
        for id in &self.graph.order {
            let Some(mut entry)=entries.remove(id) else { continue; };
            let parents=self.graph.parents_map.get(id).map(Vec::as_slice).unwrap_or_default();
            let cycle=self.graph.cycle_task_ids.contains(id);
            let prior=entry.state.clone();
            populate_inputs(&mut entry,id,parents,&finished,&runs,&self.graph);
            if !stopping && entry.state["stopped"]!=true && task_evaluator::parse_time(&entry.state["scheduledAt"]).is_some_and(|at|at<=now) {
                arm(&mut entry.state);
            }
            let run_index=runs.iter().rposition(|run|run["taskId"]==id.as_str());
            if let Some(index)=run_index {
                let run=&runs[index];
                if entry.state["executionRequested"]==true && !run["requestId"].is_null() && run["requestId"]==entry.state["executionRequestId"] {
                    entry.state["executionRequested"]=json!(false);
                }
            }
            let run=run_index.map(|index|&mut runs[index]);
            evaluate_entry(&mut entry,run,now,cycle,&root)?;
            let auto=!parents.is_empty() && (entry.card.value("autoTrigger")==true || self.settings["autoTriggerOnParentDone"]==true);
            let requested=entry.state["executionRequested"]==true;
            let latest=task_runs::latest(&runs,id);
            let requested_auto=auto && latest.is_none() && entry.state["autoTriggeredAt"].is_null()
                && !matches!(entry.state["lastStatus"].as_str(),Some("Completed"|"Blocked"|"TimedOut"));
            if !stopping && !cycle && entry.state["stopped"]!=true && entry.state["archived"]!=true
                && entry.state["scheduledAt"].is_null() && !latest.is_some_and(task_runs::active)
                && (requested||requested_auto) && entry.blocked_by.is_empty() && entry.parameter_errors.is_empty() {
                let run=task_runs::new(&root,&entry.card,&entry.state,latest,&self.settings,&entry.fingerprint);
                task_runs::persist(&root,&run)?;
                runs.push(run);
                entry.state["started"]=json!(true);
                entry.state["executionRequested"]=json!(false);
                entry.state["lastStatus"]=json!("Waiting");
                if !requested {entry.state["autoTriggeredAt"]=json!(files::now());}
            }
            let status=entry.state["lastStatus"].as_str().unwrap_or("Waiting");
            if old_status.get(id.as_str()).is_some_and(|old|*old!=status) && matches!(status,"Completed"|"Blocked"|"Stale") {
                notifications.push((text(&entry.card.meta,"title"),status.to_owned()));
            }
            if entry.state!=prior || !state_path(&root,id)?.is_file() {
                if let Err(error)=persist_state(&root,&entry.card,&entry.state,&entry.fingerprint,&self.settings) { errors.push(error.message); }
            }
            tasks.push(display(&entry,parents,task_runs::latest(&runs,id),&tags[id],&root,now));
            finished.insert(id.clone(),entry);
        }
        let mut launches=Vec::new();
        if !stopping {
            let limit=self.settings["maxConcurrentTasks"].as_u64().unwrap_or(5) as usize;
            for run in &mut runs {
                if self.active.len()>=limit { break; }
                let status=text(run,"status");
                if status!="Queued" && !(status=="RetryWaiting" && task_evaluator::parse_time(&run["retryAt"]).is_some_and(|at|at<=now)) {continue;}
                let id=text(run,"taskId");
                let Some(entry)=finished.get(&id) else { continue; };
                if entry.state["stopped"] == true || !entry.blocked_by.is_empty() || !entry.parameter_errors.is_empty()
                    || self.graph.cycle_task_ids.contains(&id) {
                    continue;
                }
                if run["engine"].is_null() {
                    let previous = match legacy_fingerprint(&entry.card, &self.settings) {
                        Ok(previous) => previous,
                        Err(error) => { errors.push(error.message); continue; }
                    };
                    if run["fingerprint"] != previous && run["fingerprint"] != entry.state["executionFingerprint"] {
                        continue;
                    }
                    run["engine"] = json!("native-rust");
                    run["fingerprint"] = json!(entry.fingerprint);
                }
                if run["engine"] != "native-rust" || run["fingerprint"] != entry.fingerprint {
                    continue;
                }
                // 续跑优先原生会话；没有可用会话 ID 就降级为断点上下文。
                if run["continueRequested"]==true && !run["resumeMode"].is_string() {
                    run["resumeMode"]=json!(if run["cliSessionId"].is_string(){"native"}else{"context"});
                }
                let run_id = text(run, "runId");
                let cancel = CancellationToken::new();
                match task_runs::begin(run, &entry.card, &root, &entry.input, &entry.input_files) {
                    Ok(input) => match build_request(entry, &root, &self.settings, &input, run, &run_id, cancel.clone()) {
                        Ok(request) => {
                            self.active.insert(run_id.clone(), cancel);
                            launches.push(Launch { root: root.clone(), run_id, request });
                        }
                        Err(error) => task_runs::process_result(run, Err(error), false),
                    },
                    Err(error) => task_runs::finish(run, "Interrupted", Some(&error.message)),
                }
                if run["status"] != "Running" {
                    if let Err(error) = task_runs::persist(&root, run) { errors.push(error.message); }
                }
                if let Some(task)=tasks.iter_mut().find(|task|task["id"]==id) {
                    task["execution"]=task_runs::decorate(run);
                    task["status"]=json!(if run["status"]=="Running" {"Running"}else if run["status"]=="RetryWaiting" {"Waiting"}else{"Blocked"});
                    task["progress"]=json!(task_runs::label(run));
                }
            }
        }
        tasks.sort_by(|a,b|text(b,"createdAt").cmp(&text(a,"createdAt")).then_with(||text(b,"id").cmp(&text(a,"id"))));
        Ok(Scan { snapshot:json!({"workDirectory":root,"scannedAt":files::now(),"graph":self.graph,"tasks":tasks,
            "count":tasks.len(),"message":null,"errors":errors}),launches,notifications })
    }
}

fn make_watcher(root:&Path,wake:&Arc<Notify>)->notify::Result<RecommendedWatcher> {
    let wake=wake.clone();
    let mut watcher=notify::recommended_watcher(move |event:notify::Result<notify::Event>| {
        if let Ok(event)=event {
            let change=event.paths.iter().any(|path| !path.components().any(|part|part.as_os_str()==".state"));
            if change && !matches!(event.kind,notify::EventKind::Access(_)) { wake.notify_one(); }
        }
    })?;
    watcher.watch(root,RecursiveMode::Recursive)?;
    Ok(watcher)
}

fn state_path(root:&Path,id:&str)->Result<PathBuf> { files::state_path(root,format!("{}.json",files::id(id)?)) }
fn fingerprint(card:&Card)->String {
    let data=serde_json::to_vec(&card.meta).unwrap_or_default();
    format!("{:x}",Sha256::digest(&data))
}
fn load_state(root:&Path,card:&Card)->Result<(Value,String)> {
    let file=state_path(root,card.id())?;
    let data=files::optional_json(&file,json!({}))?;
    let fingerprint=fingerprint(card);
    let mut state=task_evaluator::normalize_state(&data);
    if data["nativeFingerprint"].is_string() && data["nativeFingerprint"]!=fingerprint {
        reset_state(&mut state);
    }
    Ok((state,fingerprint))
}
fn legacy_fingerprint(card: &Card, settings: &Value) -> Result<String> {
    let source = files::read_text(&card.path, 16 * 1024 * 1024)?;
    let watch = settings["defaultMaxWatchHours"].as_f64().unwrap_or(30.0);
    let stale = settings["defaultStaleAfterMinutes"].as_f64().unwrap_or(30.0);
    Ok(format!("{:X}", Sha256::digest(format!("{source}|{watch}|{stale}").as_bytes())))
}
fn persist_state(root: &Path, card: &Card, state: &Value, fingerprint: &str, settings: &Value) -> Result<()> {
    let path = state_path(root, card.id())?;
    let legacy = legacy_fingerprint(card, settings)?;
    files::write_json(&path, &json!({"fingerprint":legacy,"nativeFingerprint":fingerprint,"state":state}))
}
fn reset_state(state:&mut Value) {
    state["lastStatus"]=json!("Waiting");
    state["completedAt"]=Value::Null;
    state["blockedAt"]=Value::Null;
    state["snapshot"]["terminalStatus"]=Value::Null;
    state["snapshot"]["blockedReason"]=Value::Null;
}
fn arm(state:&mut Value) {
    reset_state(state);
    state["started"]=json!(true);
    state["stopped"]=json!(false);
    state["scheduledAt"]=Value::Null;
    state["executionRequested"]=json!(true);
    state["executionRequestId"]=json!(uuid::Uuid::new_v4());
    state["watchStartedAt"]=json!(files::now());
}

fn populate_inputs(entry:&mut Entry,id:&str,parents:&[String],prior:&BTreeMap<String,Entry>,runs:&[Value],graph:&Graph) {
    for parent in parents {
        let complete=prior.get(parent).filter(|parent|parent.state["lastStatus"]=="Completed");
        let Some(dependency)=complete else {entry.blocked_by.push(parent.clone());continue;};
        if graph.links.iter().any(|link|link.from==*parent && link.to==id && !link.pass_parameters) {continue;}
        let run=task_runs::latest(runs,parent);
        let expected=entry.card.value("inputVersions").as_object().and_then(|map| {
            map.iter().find(|(key,_)|key.eq_ignore_ascii_case(parent)).map(|(_,value)|value)
        });
        let document=dependency.document.as_ref().filter(|doc| {
            dependency.output_errors.is_empty() && run.is_none_or(|run|task_runs::fresh_output(&dependency.card,doc,run))
        });
        if let Some(document)=document {
            if expected.is_some_and(|version|version!=&document["version"]) {
                entry.parameter_errors.push(format!("{parent}: 输入参数版本不符"));
            }
            entry.input[parent]=document.get("parameters").unwrap_or(document).clone();
            entry.input_files[parent]=json!(dependency.card.output);
        } else {
            entry.missing.push(parent.clone());
            if expected.is_some() || entry.card.value("requireInputParameters")==true || entry.card.value("inputSchema").is_object() {
                entry.parameter_errors.push(format!("{parent}: 缺少有效输出参数文档"));
            }
        }
    }
    if entry.blocked_by.is_empty() {parameter_contract::validate(&entry.input,entry.card.value("inputSchema"),"$",&mut entry.parameter_errors);}
    entry.parameter_errors.truncate(30);
}
fn evaluate_entry(entry:&mut Entry,run:Option<&mut Value>,now:DateTime<Utc>,cycle:bool,root:&Path)->Result<()> {
    let awaiting=run.as_ref().is_some_and(|run|run["status"]=="AwaitingCompletion");
    let baseline=run.as_ref().map_or(&Value::Null,|run|&run["feedbackBaseline"]);
    let scheduled=task_evaluator::parse_time(&entry.state["scheduledAt"]).is_some_and(|at|at>now);
    if !cycle && !scheduled && entry.state["stopped"]!=true && entry.state["executionRequested"]!=true {
        if let Some(run)=run.as_ref() {
            let status=match run["status"].as_str() {
                Some("Queued"|"RetryWaiting")=>Some("Waiting"),
                Some("Starting"|"Running")=>Some("Running"),
                Some("Completed")=>Some("Completed"),
                Some("Cancelled")=>Some("Stopped"),
                Some("Failed") if task_runs::last_error(run)=="TimedOut"=>Some("TimedOut"),
                Some("Failed"|"Interrupted")=>Some("Blocked"),
                _=>None,
            };
            if let Some(status)=status {
                entry.state["lastStatus"]=json!(status);
                if status=="Running" {
                    let read=task_runs::observe(&entry.card,baseline);
                    if let Some(feedback)=read.feedback { entry.state["snapshot"]=json!(feedback); }
                }
                entry.message=run["error"].as_str().map(str::to_owned).or_else(||Some(task_runs::label(run).into()));
                return Ok(());
            }
        }
    }
    let read=task_runs::observe(&entry.card,if awaiting {baseline}else{&Value::Null});
    let required=entry.card.value("autoStartConfigured")==true && entry.card.value("autoStart")!=true && entry.state["started"]!=true;
    let gate=Gate {start_required:required || entry.state["executionRequested"]==true,blocked_by:&entry.blocked_by,
        parameter_errors:&entry.parameter_errors,cycle};
    entry.message=task_evaluator::evaluate(&entry.card,&mut entry.state,read,now,gate);
    if let Some(run)=run.filter(|_|awaiting) {
        let status=text(&entry.state,"lastStatus");
        if status=="Completed" {
            let needs_parameters=entry.card.value("outputSchema").is_object() || entry.card.value("parameterVersion").is_string();
            let good=entry.document.as_ref().is_some_and(|doc|entry.output_errors.is_empty()
                && task_runs::fresh_output(&entry.card,doc,run));
            if needs_parameters && !good {
                reset_state(&mut entry.state);
                entry.message=Some("等待本次运行写入有效输出参数".into());
                if task_evaluator::parse_time(&run["startedAt"]).is_some_and(|start| {
                    now.signed_duration_since(start).num_seconds() as f64/3600.0 > entry.card.value("maxWatchHours").as_f64().unwrap_or(30.0)
                }) {
                    entry.state["lastStatus"]=json!("TimedOut");
                    task_runs::finish(run,"Failed",Some("等待有效输出参数超时"));
                }
            } else { task_runs::finish(run,"Completed",None); }
        } else if matches!(status.as_str(),"Blocked"|"TimedOut") {
            task_runs::finish(run,"Failed",Some(if status=="Blocked" {"Agent 报告任务阻塞"} else {"等待完成标记超时"}));
        } else { entry.message=Some(task_runs::label(run).into()); }
        task_runs::persist(root,run)?;
    }
    Ok(())
}

fn display(entry:&Entry,parents:&[String],run:Option<&Value>,tags:&Value,root:&Path,now:DateTime<Utc>)->Value {
    let state=&entry.state;
    let status=state["lastStatus"].as_str().unwrap_or("Waiting");
    let snapshot=&state["snapshot"];
    let required=entry.card.value("autoStartConfigured")==true && entry.card.value("autoStart")!=true && state["started"]!=true;
    let scheduled=task_evaluator::parse_time(&state["scheduledAt"]).is_some_and(|at|at>now);
    let progress=match status {"Completed"=>"已完成","Blocked"=>"已阻塞","TimedOut"=>"已超过最长监视时长",
        "Stopped"=>"已手动停止","Stale"=>"文档长期未更新（停滞）",_ if scheduled=>"计划启动中",_ if required=>"尚未启动",_=>"等待中"};
    let command=entry.card.command(root).ok();
    let mut task=json!({});
    for key in ["id","title","source","sourceGroup","inputSchema","outputSchema","parameterVersion","inputVersions",
        "requireInputParameters","maxRetries","retryDelaySeconds","totalStages","doneMarker","agent","model","effort",
        "permission","conversationId","note","startTimeSource"] {
        if let Some(value)=entry.card.meta.get(key) { task[key]=value.clone(); }
    }
    files::merge(&mut task,&json!({"createdAt":entry.card.value("startTime"),"status":status,"stopped":state["stopped"],
        "started":state["started"],"startRequired":required,"scheduledAt":state["scheduledAt"],"isScheduled":scheduled,
        "blockedBy":entry.blocked_by,"autoStart":entry.card.value("autoStartConfigured")!=true || entry.card.value("autoStart")==true,
        "dependsOn":parents,"parentIds":parents,"tags":tag_store::merged(entry.card.value("tags"),tags),
        "archived":state["archived"],"progress":if status=="Completed"{progress}else{entry.message.as_deref().or_else(||snapshot["lastProgress"].as_str()).unwrap_or(progress)},
        "completedStages":snapshot["completedStages"].as_u64().unwrap_or(0),"lastProgress":snapshot["lastProgress"],
        "lastChangedAt":state["lastChangedAt"],"blockedReason":run.and_then(|r|r["error"].as_str()).or_else(||snapshot["blockedReason"].as_str()),
        "previewLines":array(&snapshot["previewLines"]),"message":entry.message,"warnings":entry.card.warnings,
        "cardPath":entry.card.path,"commandPath":command,"hasCommand":command.as_ref().is_some_and(|p|p.is_file()),
        "taskDoc":entry.card.task,"feedbackDoc":entry.card.feedback,"outputDoc":entry.card.output,
        "outputReady":entry.document.is_some()&&entry.output_errors.is_empty(),"outputParameters":entry.document,
        "inputParameters":entry.input,"inputParameterFiles":entry.input_files,"missingInputParameters":entry.missing,
        "parameterErrors":entry.parameter_errors,"outputErrors":entry.output_errors,"execution":run.map(task_runs::decorate)}));
    task
}

fn build_request(entry:&Entry,root:&Path,settings:&Value,input:&Path,run:&Value,run_id:&str,cancel:CancellationToken)->Result<safe_exec::Request> {
    let mut env=settings_store::proxy_env(settings);
    env.insert("AGENT_TASK_INPUT".into(),input.to_string_lossy().into_owned());
    env.insert("AGENT_TASK_RUN_ID".into(),run_id.into());
    let path=entry.card.command(root)?;
    let preset=if path.is_file() {Some(command_writer::read(&path)?)} else {None};
    let saved=task_exec_store::get(root,entry.card.id())?;
    let effective=agent_params::effective(&entry.card.meta,&saved,settings);
    let agent=effective["agent"].as_str().unwrap_or("antigravity");
    let mut prompt=command_writer::task_prompt(entry.card.id(),&entry.card.meta);
    let continuing=run["continueRequested"]==true;
    if continuing {
        // 写断点上下文，再让 agent 从断点继续；native 会话失效时 mode 为 context。
        let resume_mode=text(run,"resumeMode");
        let mode=if resume_mode.is_empty(){"context"}else{resume_mode.as_str()};
        let instruction=run["continueInstruction"].as_str().filter(|s|!s.is_empty());
        let prior_error=run["error"].as_str().filter(|s|!s.is_empty());
        let prior_code=run["exitCode"].as_i64().and_then(|code|i32::try_from(code).ok());
        let ctx=files::state_path(root,format!("runs/{run_id}.attempt-{}.resume-context.md",run["attempt"].as_u64().unwrap_or(0)+1))?;
        let progress:Vec<String>=Vec::new();
        let markdown=command_writer::resume_context_markdown(entry.card.id(),&entry.card.meta,mode,
            prior_error,prior_code,&progress,0,&text(run,"logTail"),instruction);
        files::write_text(&ctx,&markdown,false)?;
        prompt=command_writer::continue_prompt(entry.card.id(),&entry.card.meta,&ctx,mode,instruction);
    }
    // 续跑必须忽略用户存过的命令行，否则"看起来续跑了，其实跑的还是旧命令"。
    let argv=preset.as_ref().filter(|preset|preset["settingsSynced"]!=true && !continuing)
        .and_then(|preset|preset["commandLineText"].as_str()).filter(|text|!text.is_empty()).map(command_writer::tokenize).transpose()?;
    let (command,args)=if let Some(argv)=argv {
        let mut argv=argv.into_iter();
        let command=argv.next().ok_or_else(||Error::invalid("命令为空"))?;
        (command,argv.collect())
    } else {
        let effective_prompt=preset.as_ref().and_then(|preset|preset["managedPrompt"].as_str())
            .filter(|_|!continuing).unwrap_or(prompt.as_str());
        (agents::executable(agent,settings)?,agent_params::args(agent,&effective,effective_prompt,None,false)?)
    };
    let timeout=entry.card.value("maxWatchHours").as_f64().unwrap_or(30.0).clamp(0.01,168.0);
    Ok(safe_exec::Request {command,whitelist:agents::whitelist(settings),args,cwd:entry.card.repo_root.clone(),env,
        timeout:Duration::from_secs_f64(timeout*3600.0),cancel,stream:None,multiline:true})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn manual_marker_and_scheduled_gate_respect_state() {
        let dir=tempfile::tempdir().unwrap();
        let workspace=dir.path();
        let path=workspace.join("tasks/a.json");
        files::write_json(&path,&json!({"schema":1,"id":"a","source":"codex","title":"a","autoStart":false,"feedbackDoc":"a.md","doneMarker":"DONE-a"})).unwrap();
        files::write_text(&workspace.join("a.md"),"DONE-a\n",false).unwrap();
        let monitor=Monitor::open(SettingsStore::new(Some(workspace.join("settings"))),Some(workspace)).unwrap();
        assert_eq!(monitor.refresh().unwrap()["tasks"][0]["status"],"Waiting");
        let time=Utc::now()+chrono::Duration::seconds(60);
        let scheduled=monitor.control(&["a".into()],Control::Schedule(time)).unwrap();
        assert_eq!(scheduled["tasks"][0]["isScheduled"],true);
        let stopped=monitor.control(&["a".into()],Control::Stop).unwrap();
        assert_eq!(stopped["tasks"][0]["status"],"Stopped");
    }

    #[tokio::test]
    async fn continue_task_restarts_a_blocked_task_and_persists_instruction() {
        let dir=tempfile::tempdir().unwrap();
        let workspace=dir.path();
        files::write_json(&workspace.join("tasks/a.json"),&json!({
            "schema":1,"id":"a","source":"codebuddy","title":"a","autoStart":true,
            "feedbackDoc":"a.md","doneMarker":"DONE-a"
        })).unwrap();
        files::write_text(&workspace.join("a.md"),"BLOCKED: 卡住了\n",false).unwrap();
        let monitor=Monitor::open(SettingsStore::new(Some(workspace.join("settings"))),Some(workspace)).unwrap();
        assert_eq!(monitor.refresh().unwrap()["tasks"][0]["status"],"Blocked","前置：任务应处于阻塞状态");

        let snapshot=monitor.continue_task("a",Some("  补第二阶段  ".into())).unwrap();
        // continue_task 内部会 refresh；refresh 的 scan 一旦为 run 调用 begin()，
        // 就会把 task["status"] 改成 "Running"。断言两种情况都算续跑成功。
        assert!(matches!(snapshot["tasks"][0]["status"].as_str(),Some("Running" | "Waiting")),
            "续跑后应为 Running 或 Waiting，实际 {:?}",snapshot["tasks"][0]["status"]);

        let state_file=files::state_path(workspace,"a.json").unwrap();
        let persisted=files::optional_json(&state_file,Value::Null).unwrap();
        assert_eq!(persisted["state"]["continueRequested"],true);
        assert_eq!(persisted["state"]["continueInstruction"],"补第二阶段","说明应去空格后落盘");
    }
}
