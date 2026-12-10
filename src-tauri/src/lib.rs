mod agent_params;
mod agents;
mod canvas_layout;
mod card_parser;
mod chain_store;
mod chat_service;
mod chat_store;
mod chat_stream_parser;
mod codex_app_server;
mod command_writer;
mod feedback_parser;
mod http_server;
mod http_support;
mod layout_store;
mod notifier;
mod parameter_contract;
mod process_tree;
mod safe_exec;
mod settings_store;
mod state_files;
mod tag_store;
mod task_contract_store;
mod task_chat;
mod task_evaluator;
mod task_exec_store;
mod task_graph;
mod task_monitor;
mod task_runs;
mod template_store;

use std::{net::{Ipv4Addr,SocketAddr,TcpListener},path::PathBuf,sync::{Arc,atomic::{AtomicBool,Ordering}},time::Duration};
use serde::Serialize;
use tauri::{Emitter,Manager,RunEvent,State,Url,WebviewUrl,WebviewWindow,WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use crate::{http_server::HttpApp,settings_store::SettingsStore,state_files::{Error,Result},task_monitor::Monitor};

#[derive(Default)]
struct Options {
    port:Option<u16>,
    workdir:Option<PathBuf>,
    data_dir:Option<PathBuf>,
}

impl Options {
    fn parse(args:impl IntoIterator<Item=String>)->Result<Self> {
        let mut opts=Self::default();
        let mut args=args.into_iter();
        while let Some(flag)=args.next() {
            let (option,value)=if let Some((option,value))=flag.split_once('=') { (option,value.to_owned()) }
                else { (flag.as_str(),args.next().ok_or_else(||Error::invalid("启动参数缺少值"))?) };
            if value.is_empty() || value.starts_with("--") {return Err(Error::invalid("启动参数缺少值"));}
            match option {
                "--port" if opts.port.is_none()=>{
                    opts.port=Some(value.parse().map_err(|_|Error::invalid("端口必须为 0 到 65535"))?);
                }
                "--workdir" if opts.workdir.is_none()=>opts.workdir=Some(absolute(&value)?),
                "--data-dir" if opts.data_dir.is_none()=>opts.data_dir=Some(absolute(&value)?),
                _=>return Err(Error::invalid("不支持的或重复的启动参数")),
            }
        }
        Ok(opts)
    }
}

fn absolute(value:&str)->Result<PathBuf> {
    let path=std::env::current_dir()?.join(value);
    settings_store::absolute_directory(path.to_str().ok_or_else(||Error::invalid("目录必须是有效的 Unicode"))?)
}

struct Desktop {
    origin:Url,
    http:Arc<HttpApp>,
    closing:AtomicBool,
}

impl Desktop {
    fn authorize(&self,window:&WebviewWindow)->std::result::Result<(),String> {
        let url=window.url().map_err(|_|"无法验证桌面窗口".to_owned())?;
        if window.label()!="main" || url.origin()!=self.origin.origin() {return Err("命令只允许从桌面看板窗口调用".into());}
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct DesktopContext {
    platform:&'static str,
    backend_origin:String,
}

#[tauri::command]
fn desktop_context(window:WebviewWindow,desktop:State<'_,Desktop>)->std::result::Result<DesktopContext,String> {
    desktop.authorize(&window)?;
    Ok(DesktopContext {platform:std::env::consts::OS,backend_origin:desktop.origin.origin().ascii_serialization()})
}

#[derive(Serialize)]
struct DirectorySelection {
    success:bool,
    canceled:bool,
    path:Option<String>,
    name:Option<String>,
}

#[tauri::command]
async fn select_workdir(window:WebviewWindow,desktop:State<'_,Desktop>)->std::result::Result<DirectorySelection,String> {
    desktop.authorize(&window)?;
    let app=window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move||{
        let Some(folder)=app.dialog().file().set_parent(&window).blocking_pick_folder() else {
            return Ok(DirectorySelection {success:false,canceled:true,path:None,name:None});
        };
        let path=folder.into_path().map_err(|_|"无法使用选中的目录".to_owned())?;
        let name=path.file_name().map(|name|name.to_string_lossy().into_owned());
        let path=path.into_os_string().into_string().map_err(|_|"目录必须是有效的 Unicode".to_owned())?;
        Ok(DirectorySelection {success:true,canceled:false,path:Some(path),name})
    }).await.map_err(|_|"系统目录选择器失败".to_owned())?
}

fn setup_desktop(app:&mut tauri::App)->std::result::Result<(),Box<dyn std::error::Error>> {
    let options=Options::parse(std::env::args().skip(1))?;
    let monitor=Monitor::open(SettingsStore::new(options.data_dir),options.workdir.as_deref())?;
    let lan=monitor.settings()["allowLan"]==true;
    let address=if lan {Ipv4Addr::UNSPECIFIED} else {Ipv4Addr::LOCALHOST};
    let port=options.port.unwrap_or(if lan {3000}else{0});
    let listener=TcpListener::bind((address,port)).map_err(|_|Error::invalid("无法绑定桌面 HTTP 端口"))?;
    listener.set_nonblocking(true)?;
    let origin=Url::parse(&format!("http://127.0.0.1:{}/",listener.local_addr()?.port()))?;
    let handle=app.handle().clone();
    let http=HttpApp::new(monitor.clone(),Some(handle.clone()));
    let mut start=origin.join("api/desktop/session")?;
    start.query_pairs_mut().append_pair("ticket",&http.ticket().ok_or_else(||Error::new(500,"缺少桌面会话"))?);
    let origin_lock=origin.origin();
    let shutdown=monitor.shutdown.clone();
    let routing=http_server::router(http.clone());
    tauri::async_runtime::spawn(async move {
        if let Ok(listener)=tokio::net::TcpListener::from_std(listener) {
            let _=axum::serve(listener,routing.into_make_service_with_connect_info::<SocketAddr>())
                .with_graceful_shutdown(shutdown.cancelled_owned()).await;
        }
    });
    let updates=monitor.subscribe();
    let shutdown=monitor.shutdown.clone();
    tauri::async_runtime::spawn(async move {
        let mut updates=updates;
        loop {
            tokio::select! {
                _=shutdown.cancelled()=>break,
                result=updates.changed()=>{
                    if result.is_err() {break;}
                    let snapshot=updates.borrow_and_update().clone();
                    let _=handle.emit_to("main","task-snapshot",(*snapshot).clone());
                }
            }
        }
    });
    tauri::async_runtime::spawn(monitor.background());
    app.manage(Desktop { origin,http,closing:AtomicBool::new(false) });
    WebviewWindowBuilder::new(app,"main",WebviewUrl::External(start))
        .title("Agent Flow Editor")
        .inner_size(1280.0,840.0)
        .disable_drag_drop_handler()
        .on_navigation(move|destination|destination.origin()==origin_lock)
        .on_new_window(|_,_|tauri::webview::NewWindowResponse::Deny)
        .build()?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![desktop_context, select_workdir])
        .setup(|app|{
            if let Err(error)=setup_desktop(app) {
                let handle=app.handle().clone();
                app.dialog().message(format!("Agent Flow Editor 启动失败\n{error}"))
                    .title("Agent Flow Editor")
                    .kind(tauri_plugin_dialog::MessageDialogKind::Error)
                    .show(move |_|handle.exit(1));
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to initialize Agent Flow Editor")
        .run(|app,event|match event {
            RunEvent::WindowEvent {label,event:tauri::WindowEvent::Destroyed,..} if label=="main"=>app.exit(0),
            RunEvent::ExitRequested {api,code,..}=>{
                if let Some(desktop)=app.try_state::<Desktop>() {
                    if !desktop.closing.swap(true,Ordering::AcqRel) {
                        api.prevent_exit();
                        desktop.http.shutdown();
                        let handle=app.clone();
                        let http=desktop.http.clone();
                        tauri::async_runtime::spawn(async move {
                            for _ in 0..50 {
                                if !http.has_running_processes() {break;}
                                tokio::time::sleep(Duration::from_millis(40)).await;
                            }
                            handle.exit(code.unwrap_or(0));
                        });
                    }
                }
            }
            RunEvent::Exit=>{
                if let Some(desktop)=app.try_state::<Desktop>() {desktop.http.shutdown();}
            }
            _=>{}
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cli_has_explicit_port_and_isolated_data_dir() {
        let dir=tempfile::tempdir().unwrap();
        let args=["--port=0".into(),"--data-dir".into(),dir.path().to_string_lossy().into_owned()];
        let parsed=Options::parse(args).unwrap();
        assert_eq!(parsed.port,Some(0));
        assert_eq!(parsed.data_dir.as_deref(),Some(dir.path()));
        assert!(Options::parse(["--port=65536".into()]).is_err());
    }
}
