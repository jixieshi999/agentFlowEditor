use std::{fs, io::{Read, Seek, SeekFrom}, path::{Path,PathBuf}};
use chrono::{DateTime, Utc};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use crate::{card_parser::Card,chat_stream_parser,feedback_parser::{self,Feedback,Fence},process_tree,safe_exec,
    state_files::{self as files,array,id,text,Error,Result},task_evaluator::{self,Observation}};

const ACTIVE: &[&str]=&["Queued","Starting","Running","RetryWaiting","AwaitingCompletion"];
const TAIL: u64=1024*1024;

pub(crate) fn active(run:&Value)->bool { run["status"].as_str().is_some_and(|s|ACTIVE.contains(&s)) }

pub(crate) fn label(run:&Value)->&'static str {
    match run["status"].as_str().unwrap_or_default() {
        "Queued"=>"排队中", "Starting"=>"准备启动", "Running"=>"运行中", "RetryWaiting"=>"等待重试",
        "AwaitingCompletion"=>"进程已退出，等待完成标记", "Completed"=>"已完成", "Failed"=>"执行失败",
        "Cancelled"=>"已取消", "Interrupted"=>"执行中断，待手动恢复", _=>"未知状态",
    }
}

fn record_path(root:&Path,run_id:&str)->Result<PathBuf> {
    uuid::Uuid::parse_str(run_id).map_err(|_|Error::invalid("运行 ID 无效"))?;
    files::state_path(root,format!("runs/{run_id}.run.json"))
}

pub(crate) fn persist(root:&Path,run:&Value)->Result<()> {
    files::write_json(&record_path(root,run["runId"].as_str().unwrap_or_default())?,run)
}

pub(crate) fn load(root:&Path)->Result<Vec<Value>> {
    let dir=files::state_path(root,"runs")?;
    if !dir.is_dir() { return Ok(vec![]); }
    let mut runs=Vec::new();
    for entry in fs::read_dir(dir)?.flatten() {
        let name=entry.file_name();
        let Some(run_id)=name.to_str().and_then(|name|name.strip_suffix(".run.json")) else {continue;};
        let mut record=files::read_json(&record_path(root,run_id)?)?;
        if record["runId"]!=run_id || record["taskId"].as_str().map(id).transpose()?.is_none() || label(&record)=="未知状态" {
            return Err(Error::invalid("运行记录格式无效"));
        }
        record["workDirectory"]=json!(root);
        runs.push(record);
    }
    runs.sort_by(|a,b|text(a,"createdAt").cmp(&text(b,"createdAt")));
    Ok(runs)
}

pub(crate) fn latest<'a>(runs:&'a [Value],task:&str)->Option<&'a Value> {
    runs.iter().rev().find(|run|run["taskId"].as_str().is_some_and(|s|s.eq_ignore_ascii_case(task)))
}

pub(crate) fn new(root:&Path,card:&Card,state:&Value,prior:Option<&Value>,settings:&Value,fingerprint:&str)->Value {
    let time=Utc::now();
    let time=prior.and_then(|r|task_evaluator::parse_time(&r["createdAt"]))
        .and_then(|t|t.checked_add_signed(chrono::Duration::milliseconds(1))).map_or(time,|t|t.max(time));
    let time=time.to_rfc3339_opts(chrono::SecondsFormat::Millis,true);
    let max_retries=card.value("maxRetries").as_u64().or_else(||settings["taskMaxRetries"].as_u64()).unwrap_or(0);
    let retry_delay=card.value("retryDelaySeconds").as_u64().or_else(||settings["taskRetryDelaySeconds"].as_u64()).unwrap_or(5);
    json!({"runId":uuid::Uuid::new_v4(),"requestId":state["executionRequestId"],"taskId":card.id(),"workDirectory":root,
        "fingerprint":fingerprint,"status":"Queued","createdAt":time,"queuedAt":time,"startedAt":null,"finishedAt":null,
        "attempt":0,"attempts":[],"pid":null,"maxRetries":max_retries,"retryDelaySeconds":retry_delay,"retryAt":null,
        "error":null,"exitCode":null,"previousRunId":prior.map(|r| &r["runId"]),"engine":"native-rust",
        "continueRequested":false,"continueInstruction":Value::Null,"continueFromRunId":prior.map(|r| &r["runId"]),
        "cliSessionId":Value::Null,"cliSessionAgent":card.value("source"),"resumeMode":Value::Null})
}

pub(crate) fn begin(run:&mut Value,card:&Card,root:&Path,inputs:&Value,paths:&Value)->Result<PathBuf> {
    let run_id=text(run,"runId");
    let attempt=run["attempt"].as_u64().unwrap_or(0)+1;
    let path=files::state_path(root,format!("runs/{run_id}.attempt-{attempt}.input.json"))?;
    let document=json!({"schema":1,"runId":run_id,"taskId":card.id(),"inputParameters":inputs,"inputParameterFiles":paths});
    files::write_text(&path,&format!("{}\n",serde_json::to_string_pretty(&document)?),false)?;
    let now=files::now();
    run["attempt"]=json!(attempt);
    run["inputFile"]=json!(path);
    run["retryAt"]=Value::Null;
    run["waitingReason"]=Value::Null;
    run["startedAt"]=json!(now);
    run["status"]=json!("Running");
    run["feedbackBaseline"]=baseline(card);
    run["outputBaseline"]=output_baseline(card);
    run["error"]=Value::Null;
    if !run["attempts"].is_array() { run["attempts"]=json!([]); }
    let mut attempt_record=json!({"attempt":attempt,"startedAt":now,"pid":null,
        "continueRequested":run["continueRequested"].clone(),
        "continueInstruction":run["continueInstruction"].clone(),
        "resumeMode":run["resumeMode"].clone()});
    run["attempts"].as_array_mut().unwrap().push(attempt_record);
    persist(root,run)?;
    Ok(path)
}

pub(crate) fn finish(run:&mut Value,status:&str,error:Option<&str>) {
    run["status"]=json!(status);
    run["error"]=json!(error);
    run["finishedAt"]=json!(files::now());
}

pub(crate) fn process_result(run:&mut Value,result:Result<safe_exec::Output>,cancelled:bool) {
    let at=files::now();
    let code=result.as_ref().ok().and_then(|out|out.code);
    let output=result.as_ref().ok();
    let stderr=output.map(|out|out.stderr.as_str()).unwrap_or_default();
    let auth_error=chat_stream_parser::detect_agent_auth_error(stderr);
    let error_type=if cancelled || result.as_ref().is_ok_and(|out|out.cancelled) {Some("Cancelled")}
        else if result.as_ref().is_ok_and(|out|out.timed_out) {Some("TimedOut")}
        else if result.is_err() {Some("LaunchFailed")}
        else if code!=Some(0) {Some("ExitFailure")}
        // CLI 未登录时也返回 0，不能把它当成「进程正常退出，等待完成标记」。
        else if auth_error.is_some() {Some("AuthRequired")}
        else {None};
    if let Some(attempt)=run["attempts"].as_array_mut().and_then(|attempts|attempts.last_mut()) {
        attempt["finishedAt"]=json!(at);
        attempt["exitCode"]=json!(code);
        attempt["errorType"]=json!(error_type);
        attempt["truncated"]=json!(result.as_ref().is_ok_and(|out|out.truncated));
    }
    run["exitCode"]=json!(code);

    // Rust 端原本把 stdout/stderr 直接丢掉，续跑没有现场可看。落盘 + 提取会话 ID。
    if let Some(out)=output {
        let root_path=text(run,"workDirectory");
        let agent=text(run,"cliSessionAgent");
        if !agent.is_empty() {
            if let Some(session)=chat_stream_parser::extract_session_id(&agent,&out.stdout,&out.stderr) {
                run["cliSessionId"]=json!(session.clone());
                if let Some(attempt)=run["attempts"].as_array_mut().and_then(|a|a.last_mut()) {
                    attempt["cliSessionId"]=json!(session);
                }
            }
        }
        if !root_path.is_empty() {
            let run_id=text(run,"runId");
            let attempt_no=run["attempt"].as_u64().unwrap_or(0);
            for (name,content) in [("stdout",out.stdout.as_str()),("stderr",out.stderr.as_str())] {
                let relative=format!("runs/{run_id}.attempt-{attempt_no}.{name}.log");
                if let Ok(path)=files::state_path(Path::new(&root_path),&relative) {
                    if files::write_text(&path,content,false).is_ok() {
                        let key=format!("{name}File");
                        if let Some(attempt)=run["attempts"].as_array_mut().and_then(|a|a.last_mut()) {
                            attempt[key.as_str()]=json!(path);
                        }
                    }
                }
            }
        }
    }

    match error_type {
        None=>{ run["status"]=json!("AwaitingCompletion"); run["processExitedAt"]=json!(at); }
        Some("Cancelled")=>finish(run,"Cancelled",Some("任务已取消")),
        // 认证失败重试没有意义，直接终态并给出可操作的下一步。
        Some("AuthRequired")=>finish(run,"Failed",Some("CLI 未登录或登录已失效，请先在终端完成登录再点「继续跑」")),
        Some(kind)=>{
            let reason=match kind {
                "TimedOut"=>"任务进程执行超时".to_owned(),
                "LaunchFailed"=>result.err().map(|error|error.message).unwrap_or_else(||"无法启动任务进程".into()),
                _=>format!("任务进程退出失败（退出码 {}）",code.map_or_else(||"未知".into(),|code|code.to_string())),
            };
            if run["attempt"].as_u64().unwrap_or(1)<=run["maxRetries"].as_u64().unwrap_or(0) {
                // The first retry keeps the configured delay. Later retries back off, capped at one hour.
                let attempt=run["attempt"].as_u64().unwrap_or(1).saturating_sub(1).min(10) as u32;
                let delay=run["retryDelaySeconds"].as_u64().unwrap_or(5).saturating_mul(1<<attempt).min(3600);
                run["retryAt"]=json!((Utc::now()+chrono::Duration::seconds(delay as i64)).to_rfc3339());
                run["status"]=json!("RetryWaiting");
                run["error"]=json!(reason);
            } else { finish(run,"Failed",Some(&reason)); }
        }
    }
}

fn segment(file:&mut fs::File,start:u64,length:u64)->std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut bytes=Vec::new();
    file.take(length).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn hash(bytes:&[u8])->String { format!("{:x}",Sha256::digest(bytes)) }

fn parse(card:&Card,bytes:&[u8],fence:Option<Fence>)->Feedback {
    feedback_parser::parse(&String::from_utf8_lossy(bytes),
        card.value("doneMarker").as_str().unwrap_or_default(),card.value("blockedPrefix").as_str().unwrap_or("BLOCKED:"),
        card.value("progressPrefix").as_str().unwrap_or("PROGRESS:"),fence)
}

fn feedback_file(card:&Card)->Result<fs::File> {
    let path=card.reference(&card.feedback)?;
    if !path.is_file() { return Err(Error::missing()); }
    Ok(fs::File::open(path)?)
}

pub(crate) fn output_baseline(card:&Card)->Value {
    let Ok(path)=card.reference(&card.output) else {return json!({"hash":null,"mtimeMs":0});};
    let Ok(source)=files::read_text(&path,1024*1024) else {return json!({"hash":null,"mtimeMs":0});};
    let mtime=fs::metadata(&path).and_then(|meta|meta.modified()).ok()
        .map(DateTime::<Utc>::from).map(|time|time.timestamp_millis()).unwrap_or(0);
    json!({"hash":hash(source.as_bytes()),"mtimeMs":mtime})
}

pub(crate) fn fresh_output(card:&Card,document:&Value,run:&Value)->bool {
    if let Some(run_id)=document["runId"].as_str() {return run["runId"]==run_id;}
    let before=&run["outputBaseline"];
    if !before["hash"].is_string() {return true;}
    let current=output_baseline(card);
    current["hash"]!=before["hash"] || current["mtimeMs"].as_i64().unwrap_or(0)>before["mtimeMs"].as_i64().unwrap_or(0)
}

fn baseline(card:&Card)->Value {
    let data=(||->Result<_>{
        let mut file=feedback_file(card)?;
        let size=file.metadata()?.len();
        let bytes=segment(&mut file,size.saturating_sub(TAIL),size.min(TAIL))?;
        Ok((size,bytes))
    })().unwrap_or_default();
    json!({"size":data.0,"hash":hash(&data.1),"fenceContext":parse(card,&data.1,None).fence_context})
}

pub(crate) fn observe(card:&Card,baseline:&Value)->Observation {
    let read=(||->Result<_>{
        let mut file=feedback_file(card)?;
        let meta=file.metadata()?;
        let size=meta.len();
        let mut start=0;
        let mut context=None;
        if let Some(prior_size)=baseline["size"].as_u64().filter(|prior|*prior<=size) {
            let prior=segment(&mut file,prior_size.saturating_sub(TAIL),prior_size.min(TAIL))?;
            if baseline["hash"]==hash(&prior) {
                start=prior_size;
                context=serde_json::from_value(baseline["fenceContext"].clone()).ok();
            }
        }
        let remaining=size-start;
        let limit=if baseline.is_null() && size<=5*TAIL {5*TAIL} else {TAIL};
        let length=remaining.min(limit);
        let truncated=remaining>limit;
        let bytes=segment(&mut file,size-length,length)?;
        let mut feedback=parse(card,&bytes,context);
        if truncated {
            // Unknown prefix can contain an opening fence. Do not accept terminal markers without its context.
            feedback.terminal_status=None;
            feedback.blocked_reason=None;
        }
        let at=meta.modified().ok().map(DateTime::<Utc>::from);
        Ok((at,truncated,feedback))
    })();
    match read {
        Ok((at,truncated,feedback))=>Observation { exists:true,modified_at:at,feedback:Some(feedback),
            warning:truncated.then(||"回馈超出读取范围，已显示文件末尾".into()),truncated },
        Err(error)=>Observation { exists:error.status!=404,modified_at:None,feedback:None,
            warning:(error.status!=404).then(||"回馈暂时无法读取".into()),truncated:false },
    }
}

pub(crate) fn decorate(run:&Value)->Value {
    let mut display=run.clone();
    display["label"]=json!(label(run));
    display
}

pub(crate) fn history(runs:&[Value],id:&str)->Vec<Value> {
    runs.iter().rev().filter(|run|run["taskId"].as_str().is_some_and(|s|s.eq_ignore_ascii_case(id)))
        .map(decorate).collect()
}

// Follow legacy workers from their status files. PIDs from disk are used only
// for read-only liveness checks; native cancellation owns its own child handles.
pub(crate) fn recover_legacy_worker(root: &Path, run: &mut Value) -> Result<()> {
    recover_worker(root, run, process_tree::is_alive)
}

fn recover_worker(root: &Path, run: &mut Value, alive: impl Fn(u32) -> bool) -> Result<()> {
    let id = text(run, "runId");
    let attempt = run["attempt"].as_u64().unwrap_or(0);
    let path = files::state_path(root, format!("runs/{id}.attempt-{attempt}.worker.json"))?;
    let mut worker = files::optional_json(&path, Value::Null)?;
    if worker["state"] != "exited" {
        let latest = array(&run["attempts"]).last().unwrap_or(&Value::Null);
        let first_pid = |fields: [&Value; 3]| fields.into_iter().find_map(|field| {
            field.as_u64().and_then(|pid| u32::try_from(pid).ok()).filter(|pid| *pid > 0)
        });
        let worker_pid = first_pid([&worker["workerPid"], &run["workerPid"], &latest["workerPid"]]);
        let child_pid = first_pid([&worker["childPid"], &run["pid"], &latest["pid"]]);
        if worker_pid.into_iter().chain(child_pid).any(alive) { return Ok(()); }
        // The worker can publish its exit status immediately before it disappears.
        worker = files::optional_json(&path, Value::Null)?;
    }
    if worker["state"] == "exited" {
        let code = worker["exitCode"].as_i64().and_then(|code| i32::try_from(code).ok());
        let outcome = if worker["errorType"] == "LaunchFailed" {
            Err(Error::new(500, "原 Web 任务进程启动失败"))
        } else {
            Ok(safe_exec::Output {
                code,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: worker["timedOut"] == true,
                cancelled: worker["aborted"] == true || worker["errorType"] == "Cancelled",
                truncated: worker["truncated"] == true,
            })
        };
        process_result(run, outcome, worker["aborted"] == true);
    } else {
        finish(run, "Interrupted", Some("原 Web 任务进程已中断，请手动恢复"));
    }
    persist(root, run)
}

pub(crate) fn last_error(run:&Value)->&Value {
    array(&run["attempts"]).last().map(|attempt|&attempt["errorType"]).unwrap_or(&Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovers_legacy_exit_and_interrupts_an_orphaned_run() {
        let dir = tempfile::tempdir().unwrap();
        let run_id = uuid::Uuid::new_v4();
        let mut run = json!({"runId":run_id,"taskId":"work","status":"Running","attempt":1,"attempts":[{}]});
        let worker = files::state_path(dir.path(), format!("runs/{run_id}.attempt-1.worker.json")).unwrap();
        files::write_json(&worker, &json!({"state":"running","workerPid":1234})).unwrap();
        recover_worker(dir.path(), &mut run, |pid| pid == 1234).unwrap();
        assert_eq!(run["status"], "Running");
        recover_worker(dir.path(), &mut run, |_| false).unwrap();
        assert_eq!(load(dir.path()).unwrap()[0]["status"], "Interrupted");

        run["status"] = json!("Running");
        run["finishedAt"] = Value::Null;
        files::write_json(&worker, &json!({"state":"exited","exitCode":0})).unwrap();
        recover_worker(dir.path(), &mut run, |_| false).unwrap();
        assert_eq!(load(dir.path()).unwrap()[0]["status"], "AwaitingCompletion");
    }
    #[test]
    fn failed_process_retries_and_zero_waits_for_marker() {
        let mut run=json!({"attempt":1,"maxRetries":1,"retryDelaySeconds":0,"attempts":[{}]});
        process_result(&mut run,Err(Error::invalid("fixture")),false);
        assert_eq!(run["status"],"RetryWaiting");
        assert_eq!(run["attempts"][0]["errorType"],"LaunchFailed");
        process_result(&mut run,Ok(safe_exec::Output {code:Some(0),stdout:String::new(),stderr:String::new(),timed_out:false,cancelled:false,truncated:false}),false);
        assert_eq!(run["status"],"AwaitingCompletion");
    }

    #[test]
    fn zero_exit_with_auth_error_fails_instead_of_awaiting_marker() {
        let mut run=json!({"status":"Running","attempt":1,"maxRetries":2,"attempts":[{}]});
        process_result(&mut run,Ok(safe_exec::Output {
            code:Some(0),stdout:String::new(),
            stderr:"Authentication required. Please use /login command to sign in".into(),
            timed_out:false,cancelled:false,truncated:false
        }),false);
        assert_eq!(run["status"],"Failed","未登录不能以退出码 0 冒充正常结束");
        assert_eq!(run["attempts"][0]["errorType"],"AuthRequired");
        assert!(run["retryAt"].is_null(),"认证失败不应重试");
    }

    #[test]
    fn normal_zero_exit_still_awaits_marker() {
        let mut run=json!({"status":"Running","attempt":1,"maxRetries":2,"attempts":[{}]});
        process_result(&mut run,Ok(safe_exec::Output {
            code:Some(0),stdout:"done".into(),stderr:String::new(),
            timed_out:false,cancelled:false,truncated:false
        }),false);
        assert_eq!(run["status"],"AwaitingCompletion");
        assert!(run["attempts"][0]["errorType"].is_null());
    }
}
