use std::{collections::BTreeMap, env, ffi::OsString, io::{BufRead, BufReader, Read}, path::{Path, PathBuf},
    process::{Command, Stdio}, sync::{Arc, atomic::{AtomicU64, Ordering}}, thread, time::{Duration, Instant}};
use tokio::sync::mpsc::Sender;
use tokio_util::sync::CancellationToken;
use crate::{process_tree, state_files::{Error, Result}};

const ENVIRONMENT: &[&str] = &[
    "PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE",
    "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GEMINI_CLI_TRUST_WORKSPACE",
    "AGENT_TASK_INPUT", "AGENT_TASK_RUN_ID", "CLAUDE_CODE_GIT_BASH_PATH",
];
const OUTPUT_LIMIT: usize = 1024 * 1024;
const FORBIDDEN: &[&str] = &["cmd","powershell","pwsh","bash","sh","zsh","csh","wscript","cscript","mshta"];

pub(crate) struct Request {
    pub command: String,
    pub whitelist: Vec<String>,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String,String>,
    pub timeout: Duration,
    pub cancel: CancellationToken,
    pub stream: Option<Sender<Chunk>>,
    pub multiline: bool,
}

#[derive(Clone)]
pub(crate) struct Chunk { pub stderr: bool, pub text: String }

pub(crate) struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
}

pub(crate) fn validate_args(args: &[String], multiline: bool) -> Result<()> {
    if args.len() > 100 || args.iter().any(|arg| {
        arg.encode_utf16().count() > if multiline { 24_000 } else { 8192 }
        || arg.chars().any(|ch| ch.is_control() && !(multiline && matches!(ch,'\n'|'\r'|'\t')))
    }) { return Err(Error::invalid("进程参数超出长度限制或含控制字符")); }
    Ok(())
}

fn stem(command: &str) -> String {
    let name = Path::new(command).file_name().and_then(|name|name.to_str()).unwrap_or("").to_ascii_lowercase();
    name.strip_suffix(".exe").or_else(||name.strip_suffix(".cmd")).or_else(||name.strip_suffix(".bat"))
        .unwrap_or(&name).to_owned()
}

fn permitted(command: &str, whitelist: &[String]) -> bool {
    let name=stem(command);
    if name.is_empty() || FORBIDDEN.contains(&name.as_str()) || command.chars().any(char::is_control) { return false; }
    let requested=Path::new(command);
    whitelist.iter().any(|approved| {
        let allowed=Path::new(approved);
        if requested.is_absolute() {
            allowed.is_absolute() && if cfg!(windows) { approved.eq_ignore_ascii_case(command) } else { approved==command }
        } else {
            requested.components().count()==1 && !allowed.is_absolute() && name==stem(approved)
        }
    })
}

pub(crate) fn find(command: &str) -> Option<PathBuf> {
    let requested=Path::new(command);
    if !requested.is_absolute() && requested.components().count()!=1 { return None; }
    let roots: Vec<PathBuf> = if requested.is_absolute() { vec![PathBuf::new()] }
        else { env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|path|path.is_absolute()).collect() };
    let extensions: &[&str]=if cfg!(windows) && requested.extension().is_none() { &[".exe",".cmd",".bat",""] } else { &[""] };
    for root in roots {
        let base = root.join(requested);
        for extension in extensions {
            let mut path = base.as_os_str().to_os_string();
            path.push(extension);
            let path = PathBuf::from(path);
            if path.is_file() { return Some(path); }
        }
    }
    None
}

pub(crate) fn decode(bytes: &[u8]) -> String {
    let bytes=bytes.strip_prefix(&[0xef,0xbb,0xbf]).unwrap_or(bytes);
    match std::str::from_utf8(bytes) {
        Ok(text)=>text.to_owned(),
        Err(_)=>encoding_rs::GBK.decode_without_bom_handling(bytes).0.into_owned(),
    }
}

#[cfg(any(windows,test))]
fn npm_entry(wrapper: &Path) -> Result<PathBuf> {
    use regex::Regex;
    let source=crate::state_files::read_text(wrapper,64*1024)?;
    let parent=wrapper.parent().ok_or_else(||Error::invalid("批处理入口无效"))?;
    let regex=Regex::new(r"(?i)%~?dp0%?[\\/]+([@a-z0-9._/\\-]+\.(?:mjs|cjs|js))").unwrap();
    for captures in regex.captures_iter(&source) {
        let candidate=captures[1].replace('\\',"/");
        if !candidate.starts_with("node_modules/") { continue; }
        if let Ok(path)=crate::state_files::inside(parent,Path::new(&candidate)) {
            if path.is_file() { return Ok(path); }
        }
    }
    Err(Error::invalid("只支持可解析的 npm 批处理入口"))
}

fn executable(path: PathBuf, args: Vec<String>) -> Result<(PathBuf,Vec<OsString>)> {
    let ext = path.extension().and_then(|ext|ext.to_str()).unwrap_or("").to_ascii_lowercase();
    #[cfg(windows)]
    if ext=="cmd" || ext=="bat" {
        let entry=npm_entry(&path)?;
        let nearby=path.with_file_name("node.exe");
        let interpreter=if nearby.is_file() { nearby }
            else { find("node.exe").ok_or_else(||Error::invalid("该 CLI 需要用户安装的 Node.js"))? };
        let argv=std::iter::once(entry.into_os_string()).chain(args.into_iter().map(OsString::from)).collect();
        return Ok((interpreter,argv));
    }
    if matches!(ext.as_str(),"cmd"|"bat"|"ps1"|"vbs"|"hta") { return Err(Error::invalid("不允许使用 shell 脚本入口")); }
    Ok((path,args.into_iter().map(OsString::from).collect()))
}

fn pipe(reader: impl Read, stderr: bool, stream: Option<Sender<Chunk>>, start: Instant, last_activity_ms: Arc<AtomicU64>) -> (Vec<u8>,bool) {
    let mut reader=BufReader::new(reader);
    let mut data=Vec::new();
    let mut line=Vec::new();
    let mut truncated=false;
    loop {
        let length=match Read::by_ref(&mut reader).take(16_384).read_until(b'\n',&mut line) {
            Ok(length)=>length,
            Err(_)=>break,
        };
        if length==0 { break; }
        last_activity_ms.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
        let remaining=OUTPUT_LIMIT.saturating_sub(data.len());
        let kept=remaining.min(line.len());
        data.extend_from_slice(&line[..kept]);
        truncated|=kept<line.len();
        if let Some(stream)=&stream {
            if kept>0 { let _=stream.try_send(Chunk { stderr,text:decode(&line[..kept]) }); }
        }
        line.clear();
    }
    (data,truncated)
}

pub(crate) async fn execute(request: Request) -> Result<Output> {
    tokio::task::spawn_blocking(move||run(request)).await.map_err(|_|Error::new(500,"进程执行线程失败"))?
}

pub(crate) fn prepared_command(
    command: &str,
    whitelist: &[String],
    args: Vec<String>,
    cwd: &Path,
    extra_env: &BTreeMap<String,String>,
    multiline: bool,
) -> Result<Command> {
    validate_args(&args, multiline)?;
    if !permitted(command, whitelist) { return Err(Error::invalid("可执行文件不在白名单内")); }
    let path = find(command).ok_or_else(||Error::invalid("未找到 CLI 可执行文件"))?;
    let (program, argv) = executable(path, args)?;
    let mut cmd = Command::new(program);
    cmd.args(argv).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).env_clear();
    for (key, value) in env::vars_os() {
        if key.to_str().is_some_and(|key| ENVIRONMENT.iter().any(|name| name.eq_ignore_ascii_case(key))
            && !key.starts_with("AGENT_TASK_")) {
            cmd.env(key, value);
        }
    }
    for (key, value) in extra_env {
        if ENVIRONMENT.iter().any(|name| name.eq_ignore_ascii_case(key)) {
            cmd.env(key, value);
        }
    }
    process_tree::configure(&mut cmd);
    Ok(cmd)
}

fn run(request: Request) -> Result<Output> {
    if request.cancel.is_cancelled() { return Err(Error::new(409,"操作已取消")); }
    let mut command = prepared_command(
        &request.command,
        &request.whitelist,
        request.args,
        &request.cwd,
        &request.env,
        request.multiline,
    )?;
    let mut child=command.spawn().map_err(|_|Error::new(500,"无法启动 CLI 进程"))?;
    #[cfg(windows)]
    let job=match process_tree::Job::attach(&child) {
        Ok(job)=>job,
        Err(_)=>{
            let _=child.kill();
            let _=child.wait();
            return Err(Error::new(500,"无法保护 Windows 进程树"));
        }
    };
    let stdout=child.stdout.take().expect("stdout was piped");
    let stderr=child.stderr.take().expect("stderr was piped");
    let has_stream=request.stream.is_some();
    let start=Instant::now();
    let last_activity_ms=Arc::new(AtomicU64::new(0));
    let out_stream=request.stream.clone();
    let out_activity=Arc::clone(&last_activity_ms);
    let err_activity=Arc::clone(&last_activity_ms);
    let out=thread::spawn(move||pipe(stdout,false,out_stream,start,out_activity));
    let err=thread::spawn(move||pipe(stderr,true,request.stream,start,err_activity));
    let mut timed_out=false;
    let mut cancelled=false;
    let idle_ms=request.timeout.as_millis() as u64;
    let cap_ms=idle_ms.saturating_mul(3).clamp(idle_ms,3_600_000);
    let code=loop {
        match child.try_wait() {
            Ok(Some(status))=>break status.code(),
            Err(_)=>break None,
            Ok(None)=>{}
        }
        timed_out = if has_stream {
            let now_ms = start.elapsed().as_millis() as u64;
            let last_ms = last_activity_ms.load(Ordering::Relaxed);
            now_ms.saturating_sub(last_ms) >= idle_ms || now_ms >= cap_ms
        } else {
            start.elapsed() >= request.timeout
        };
        cancelled=request.cancel.is_cancelled();
        if timed_out || cancelled { break None; }
        thread::sleep(Duration::from_millis(30));
    };
    #[cfg(windows)]
    drop(job);
    #[cfg(unix)]
    process_tree::kill_groups(&process_tree::descendant_groups(child.id()));
    if code.is_none() { let _=child.kill(); }
    let _=child.wait();
    let (out,out_limit)=out.join().map_err(|_|Error::new(500,"读取进程输出失败"))?;
    let (err,err_limit)=err.join().map_err(|_|Error::new(500,"读取进程输出失败"))?;
    Ok(Output { code,stdout:decode(&out),stderr:decode(&err),timed_out,cancelled,truncated:out_limit||err_limit })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_controls_and_shells_and_decodes_gbk() {
        assert!(!permitted("cmd.exe",&["cmd".into()]));
        assert!(!permitted("nested/codex",&["codex".into()]));
        assert!(validate_args(&["a\nb".into()],false).is_err());
        assert!(validate_args(&["a\nb".into()],true).is_ok());
        assert_eq!(decode(&[0xd6,0xd0,0xce,0xc4]),"中文");
    }
    #[test]
    fn resolves_npm_shim_as_data_only() {
        let dir=tempfile::tempdir().unwrap();
        let shim=dir.path().join("fake.cmd");
        let js=dir.path().join("node_modules/@vendor/tool/bin/tool.js");
        std::fs::create_dir_all(js.parent().unwrap()).unwrap();
        std::fs::write(&js,"// test fixture").unwrap();
        std::fs::write(&shim,r#""%_prog%" "%dp0%\node_modules\@vendor\tool\bin\tool.js" %*"#).unwrap();
        assert_eq!(npm_entry(&shim).unwrap(),js);
        std::fs::write(&shim,"echo arbitrary").unwrap();
        assert!(npm_entry(&shim).is_err());
    }
}
