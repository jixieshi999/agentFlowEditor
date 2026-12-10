use std::{collections::{BTreeMap,HashMap}, convert::Infallible, net::{IpAddr,SocketAddr},
    path::{Path,PathBuf}, sync::{Arc,Mutex}, time::Duration};
use axum::{body::{to_bytes,Body}, extract::{ConnectInfo,MatchedPath,Path as AxumPath,Request,State},
    http::{header,uri::Authority,HeaderMap,HeaderValue,Method,StatusCode},
    response::{sse::{Event,KeepAlive},IntoResponse,Response,Sse}, routing::{on,MethodFilter}, Json,Router};
use chrono::Utc;
use include_dir::{include_dir,Dir};
use serde_json::{json,Value};
use tauri_plugin_dialog::DialogExt;
use futures_util::StreamExt;
use tokio_stream::wrappers::WatchStream;
use crate::{agent_params,agents,chain_store,chat_service::{self,ChatService},chat_store,command_writer,
    http_support,layout_store,settings_store::{self,Sessions},state_files::{self as files,array,strings,text,Error,Result},
    tag_store,task_contract_store,task_evaluator,task_exec_store,task_graph,task_monitor::{Control,Monitor},task_runs,template_store};

static ASSETS: Dir<'static>=include_dir!("$CARGO_MANIFEST_DIR/../web/public");
const INPUT_LIMIT: usize=2*1024*1024;

pub(crate) struct HttpApp {
    pub monitor:Arc<Monitor>,
    sessions:Mutex<Sessions>,
    ticket:Mutex<Option<String>>,
    chats:ChatService,
    desktop:Option<tauri::AppHandle>,
    agent_cache:tokio::sync::Mutex<Option<(std::time::Instant,Value,Value)>>,
}

impl HttpApp {
    pub fn new(monitor:Arc<Monitor>,desktop:Option<tauri::AppHandle>)->Arc<Self> {
        let ticket=desktop.as_ref().map(|_|settings_store::token::<32>());
        Arc::new(Self {monitor,sessions:Mutex::default(),ticket:Mutex::new(ticket),chats:ChatService::default(),desktop,
            agent_cache:tokio::sync::Mutex::new(None)})
    }
    pub fn ticket(&self)->Option<String> {self.ticket.lock().unwrap_or_else(|p|p.into_inner()).clone()}
    pub fn has_running_processes(&self) -> bool {
        self.monitor.has_running_processes() || self.chats.has_running_processes()
    }
    pub fn shutdown(&self) {
        self.monitor.shutdown.cancel();
        self.monitor.cancel_processes();
        self.chats.stop_all();
    }
    async fn detect_agents(&self,force:bool)->(Value,Value) {
        let mut cache=self.agent_cache.lock().await;
        if !force {
            if let Some((until,agents,winget))=&*cache {
                if *until>std::time::Instant::now() { return (agents.clone(),winget.clone()); }
            }
        }
        let config=self.monitor.settings();
        let (agents,winget)=tokio::join!(agents::detect_all(&config),agents::winget(&config));
        let agents=json!(agents);
        *cache=Some((std::time::Instant::now()+Duration::from_secs(20),agents.clone(),winget.clone()));
        (agents,winget)
    }
}

impl IntoResponse for Error {
    fn into_response(self)->Response {
        let status=StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status,Json(json!({"success":false,"error":self.message}))).into_response()
    }
}

pub(crate) fn router(app:Arc<HttpApp>)->Router {
    let mut router=Router::new();
    for &(path,method) in ROUTES { router=router.route(path,on(method,dispatch)); }
    router.fallback(assets).with_state(app)
}

fn json_response(value:Value)->Response { Json(value).into_response() }
fn forbidden()->Error { Error::new(401,"未授权：请提供有效的访问口令") }

async fn dispatch(State(app):State<Arc<HttpApp>>,ConnectInfo(peer):ConnectInfo<SocketAddr>,path:MatchedPath,
                  params:Option<AxumPath<HashMap<String,String>>>,req:Request)->Response {
    let mut response=match handle(&app,peer,path.as_str(),params.map(|AxumPath(map)|map).unwrap_or_default(),req).await {
        Ok(response)=>response,Err(error)=>error.into_response(),
    };
    response.headers_mut().insert(header::CACHE_CONTROL,HeaderValue::from_static("no-store"));
    response.headers_mut().insert(header::REFERRER_POLICY,HeaderValue::from_static("no-referrer"));
    response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS,HeaderValue::from_static("nosniff"));
    response
}

fn verify_request(req:&Request,peer:SocketAddr,settings:&Value)->Result<()> {
    if !peer.ip().is_loopback() && settings["allowLan"]!=true {return Err(Error::new(403,"局域网访问已关闭"));}
    let authority=req.headers().get(header::HOST).and_then(|value|value.to_str().ok())
        .and_then(|value|value.parse::<Authority>().ok()).ok_or_else(||Error::new(403,"Host 无效"))?;
    let host=authority.host().trim_matches(['[',']']);
    if authority.as_str().contains('@') || (host!="localhost" && host.parse::<IpAddr>().is_err()) {
        return Err(Error::new(403,"请使用本机或局域网 IP 地址"));
    }
    let expected=format!("http://{authority}");
    if req.headers().get(header::ORIGIN).is_some_and(|origin| origin.to_str().ok()!=Some(expected.as_str()))
        || req.headers().get("sec-fetch-site").is_some_and(|value|value=="cross-site") {
        return Err(Error::new(403,"不接受跨站请求"));
    }
    Ok(())
}

fn cookie(headers:&HeaderMap)->Option<&str> {
    headers.get(header::COOKIE)?.to_str().ok()?.split(';').find_map(|value|value.trim().strip_prefix("agent_token="))
}
fn access_token(headers:&HeaderMap)->Option<&str> {
    headers.get("x-access-token").and_then(|value|value.to_str().ok()).or_else(||{
        headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
    })
}
fn authenticated(app:&HttpApp,headers:&HeaderMap,peer:IpAddr,settings:&Value)->bool {
    let mut sessions=app.sessions.lock().unwrap_or_else(|p|p.into_inner());
    if cookie(headers).or_else(||access_token(headers)).is_some_and(|token|sessions.valid(token)) { return true; }
    access_token(headers).is_some_and(|token|sessions.authorize(peer,token,settings["accessPassword"].as_str().unwrap_or_default()))
}
fn session_response(mut response:Response,token:&str)->Response {
    if let Ok(cookie)=HeaderValue::from_str(&format!("agent_token={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400")) {
        response.headers_mut().insert(header::SET_COOKIE,cookie);
    }
    response
}

async fn handle(app:&Arc<HttpApp>,peer:SocketAddr,route:&str,params:HashMap<String,String>,req:Request)->Result<Response> {
    let settings=app.monitor.settings();
    verify_request(&req,peer,&settings)?;
    let query:BTreeMap<String,String>=url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes()).into_owned().collect();
    let id=params.get("id").map(String::as_str).unwrap_or_default();
    let method=req.method().clone();
    let read=matches!(method,Method::GET|Method::HEAD);
    let local=peer.ip().is_loopback();
    if route=="/api/desktop/session" && read {
        if !local {return Err(forbidden());}
        let mut ticket=app.ticket.lock().unwrap_or_else(|p|p.into_inner());
        let valid=ticket.as_ref().zip(query.get("ticket")).is_some_and(|(expected,value)|settings_store::equals_secret(value,expected));
        if !valid {return Err(forbidden());}
        ticket.take();
        let token=app.sessions.lock().unwrap_or_else(|p|p.into_inner()).issue();
        return Ok(session_response((StatusCode::SEE_OTHER,[(header::LOCATION,"/")]).into_response(),&token));
    }
    let headers=req.headers();
    let session=authenticated(app,headers,peer.ip(),&settings);
    let stream=headers.get(header::ACCEPT).and_then(|value|value.to_str().ok()).is_some_and(|value|value.contains("text/event-stream"));
    match route {
        "/api/auth/status" => return Ok(json_response(json!({"loggedIn":session}))),
        "/api/auth/protected-test" => {
            if !session { return Err(forbidden()); }
            return Ok(json_response(json!({"success":true,"message":"受保护操作鉴权成功"})));
        }
        "/api/auth/password" => {
            if !local && !session {return Err(Error::new(403,"请先登录"));}
            return Ok(json_response(json!({"password":settings["accessPassword"]})));
        }
        "/api/auth/reset-password" => {
            if !local && !session {return Err(Error::new(403,"请先登录"));}
            let password=settings_store::token::<16>();
            app.monitor.core().update_settings(json!({"accessPassword":password}))?;
            app.sessions.lock().unwrap_or_else(|p|p.into_inner()).clear();
            return Ok(json_response(json!({"success":true,"password":password})));
        }
        "/api/auth/logout" => {
            if let Some(token)=cookie(headers).or_else(||access_token(headers)) {
                app.sessions.lock().unwrap_or_else(|p|p.into_inner()).logout(token);
            }
            return Ok(([(header::SET_COOKIE,"agent_token=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0")],
                Json(json!({"success":true,"message":"已退出登录"}))).into_response());
        }
        _=>{}
    }
    if route!="/api/auth/login" {
        let needs_auth=(!read && route!="/api/agents/detect") || route=="/api/directories/folders"
            || !local && !matches!(route,"/api/settings"|"/api/agents"|"/api/agents/detect"|"/api/agents/{id}/models");
        if needs_auth && !session { return Err(forbidden()); }
    }
    let body=if read {Value::Null} else {
        let bytes=to_bytes(req.into_body(),INPUT_LIMIT).await.map_err(|_|Error::new(413,"请求体超过限制"))?;
        if bytes.is_empty() {json!({})} else {
            let value:Value=serde_json::from_slice(&bytes)?;
            if !value.is_object() && route!="/api/chains" {return Err(Error::invalid("请求体必须为 JSON 对象"));}
            value
        }
    };
    if route=="/api/auth/login" {
        let password=body["password"].as_str().unwrap_or_default();
        let result=app.sessions.lock().unwrap_or_else(|p|p.into_inner()).login(peer.ip(),password,settings["accessPassword"].as_str().unwrap_or_default());
        return match result {
            Ok(token)=>Ok(session_response(json_response(json!({"success":true,"message":"登录成功"})),&token)),
            Err(Some(seconds))=>{
                let mut response=Error::new(429,"登录失败次数过多，已临时锁定").into_response();
                if let Ok(value)=HeaderValue::from_str(&seconds.to_string()) {response.headers_mut().insert(header::RETRY_AFTER,value);}
                Ok(response)
            }
            Err(None)=>Err(Error::new(401,"口令错误")),
        };
    }
    let monitor=&app.monitor;
    let root=settings_store::work_dir(&settings);
    if route=="/api/events" {
        let stream=WatchStream::new(monitor.subscribe()).map(|snapshot| {
            Ok::<_,Infallible>(Event::default().retry(Duration::from_secs(3)).data(snapshot.to_string()))
        }).take_until(monitor.shutdown.clone().cancelled_owned());
        return Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping")).into_response());
    }
    if route=="/api/chats/{id}/messages" && !read {
        let chat=chat_store::get(&root,id)?;
        let context=chat.meta["contextTaskId"].as_str().map(|task_id|task_detail(monitor,task_id).map(|detail|crate::task_chat::context(&detail))).transpose()?;
        if stream {return Ok(chat_stream(app.clone(),root,id.to_owned(),body,settings,context));}
        let cancel=monitor.shutdown.child_token();
        let _disconnect=cancel.clone().drop_guard();
        let mut response=app.chats.send(&root,id,&body,&settings,None,context.as_deref(),cancel).await?;
        response["snapshot"]=(*monitor.refresh()?).clone();
        return Ok(json_response(response));
    }
    if matches!(route,"/api/settings/prompt"|"/api/settings/protocol") {
        return http_support::protocol(route,&settings,&query);
    }
    let response=match (method,route) {
        (Method::GET,"/api/tasks")=>(*monitor.snapshot()).clone(),
        (Method::GET,"/api/tasks/history")=>history(&monitor.snapshot(),&query),
        (Method::GET,"/api/tasks/{id}")=>task_detail(monitor,id)?,
        (Method::GET,"/api/tasks/{id}/runs")=>{
            let core=monitor.core();
            let card=core.card(id)?;
            json!({"runs":task_runs::history(&task_runs::load(&core.root())?,card.id())})
        }
        (Method::GET,"/api/tasks/{id}/command")=>{
            let core=monitor.core();
            command_writer::read(&core.card(id)?.command(&core.root())?)?
        }
        (Method::GET,"/api/tasks/{id}/exec-settings")=>{
            let core=monitor.core();
            let card=core.card(id)?;
            let mut value=http_support::execution(&core.root(),card,&core.settings)?;
            value["success"]=json!(true);
            value
        }
        (Method::POST,"/api/tasks/{id}/exec-settings") | (Method::POST,"/api/tasks/{id}/command")=>{
            let command_only=route.ends_with("/command");
            let mut response={
                let core=monitor.core();
                let card=core.card(id)?;
                http_support::sync_execution(&core.root(),card,&body,&core.settings,command_only)?
            };
            response["snapshot"]=(*monitor.refresh()?).clone();
            response
        }
        (Method::DELETE,"/api/tasks/{id}/exec-settings")=>{
            let core=monitor.core();
            let card=core.card(id)?;
            task_exec_store::delete(&core.root(),card.id())?;
            let mut value=http_support::execution(&core.root(),card,&core.settings)?;
            value["success"]=json!(true);
            value
        }
        (Method::PUT,"/api/tasks/{id}/contract")=>{
            let contract={
                let core=monitor.core();
                task_contract_store::save(&core.root(),core.card(id)?.id(),&body)?
            };
            json!({"success":true,"contract":contract,"snapshot":&*monitor.refresh()?})
        }
        (Method::POST,"/api/tasks/{id}/start")=>(*monitor.control(&[id.into()],Control::Start)?).clone(),
        (Method::POST,"/api/tasks/{id}/resume")=>(*monitor.control(&[id.into()],Control::Resume)?).clone(),
        (Method::POST,"/api/tasks/{id}/continue")=>{
            if let Some(chat_id)=body["chatId"].as_str() {
                if app.chats.is_active(&root,chat_id){return Err(Error::new(409,"请先结束当前讨论，再继续执行"));}
                let instruction=crate::task_chat::continuation(&root,id,chat_id,body["instruction"].as_str().unwrap_or_default())?;
                (*monitor.continue_task_discussion(id,instruction)?).clone()
            }else{
                (*monitor.continue_task(id,body["instruction"].as_str().map(str::to_owned))?).clone()
            }
        },
        (Method::POST,"/api/tasks/{id}/chat")=>{
            let core=monitor.core();
            let card=core.card(id)?;
            let effective=http_support::execution(&root,card,&settings)?;
            let task=json!({"id":card.id(),"title":card.meta["title"]});
            json!({"success":true,"chat":chat_store::for_task(&root,&task,&effective["effectiveValues"])?})
        },
        (Method::POST,"/api/tasks/{id}/stop")=>(*monitor.control(&[id.into()],Control::Stop)?).clone(),
        (Method::POST,"/api/tasks/{id}/archive")=>(*monitor.control(&[id.into()],Control::Archive(body["archived"]!=false))?).clone(),
        (Method::POST,"/api/tasks/start-batch")=>(*monitor.control(&strings(&body["ids"]),Control::Start)?).clone(),
        (Method::POST,"/api/tasks/schedule")=>{
            let ids=strings(&body["ids"]);
            let time=scheduled_time(&body)?;
            json!({"success":true,"count":ids.len(),"snapshot":&*monitor.control(&ids,Control::Schedule(time))?})
        }
        (Method::POST,"/api/tasks/cancel-schedule")=>{
            let ids=strings(&body["ids"]);
            json!({"success":true,"count":ids.len(),"snapshot":&*monitor.control(&ids,Control::CancelSchedule)?})
        }
        (Method::POST,"/api/tasks/duplicate")=>{
            let mut output={
                let core=monitor.core();
                http_support::duplicate(&core.root(),&core.settings,core.card(&text(&body,"sourceTaskId"))?,&body)?
            };
            output["snapshot"]=(*monitor.refresh()?).clone();
            output
        }
        (Method::GET,"/api/chains")=>json!({"workDirectory":root,"chains":chain_store::load(&root)?}),
        (Method::POST,"/api/chains")=>{
            let saved={
                let core=monitor.core();
                http_support::save_chains(&core.root(),&core.cards,&body)?
            };
            json!({"success":true,"chains":saved,"snapshot":&*monitor.refresh()?})
        }
        (Method::POST,"/api/chains/{id}/start")=>{
            let chain=array(&chain_store::load(&root)?).iter().find(|chain|chain["id"]==id).cloned().ok_or_else(Error::missing)?;
            let ids=strings(&chain["taskIds"]);
            json!({"success":true,"chain":chain,"snapshot":&*monitor.control(&ids,Control::Start)?})
        }
        (Method::GET,"/api/layout")=>{
            let core=monitor.core();
            http_support::layout(&monitor.snapshot(),&core.graph,&layout_store::load(&core.root())?)
        }
        (Method::PUT,"/api/layout")=>{
            let layout={
                let core=monitor.core();
                let root=core.root();
                let cards:Vec<_>=core.cards.iter().map(|card|card.meta.clone()).collect();
                task_graph::build(&cards,&chain_store::load(&root)?,&layout_store::normalize(&body)).acyclic()?;
                layout_store::save(&root,&body)?
            };
            let snapshot=monitor.refresh()?;
            http_support::layout(&snapshot,&monitor.core().graph,&layout)
        }
        (Method::GET,"/api/tags")=>json!({"tags":tag_store::counts(array(&monitor.snapshot()["tasks"]))}),
        (Method::PUT,"/api/tasks/{id}/tags")=>{
            let tags={let core=monitor.core(); tag_store::assign(&core.root(),core.card(id)?.id(),&body["tags"])?};
            json!({"success":true,"taskId":id,"tags":tags,"snapshot":&*monitor.refresh()?})
        }
        (Method::POST,"/api/tags/rename") | (Method::POST,"/api/tags/merge") | (Method::DELETE,"/api/tags/{tag}")=>{
            let (sources,target)=match route {
                "/api/tags/rename"=>(vec![text(&body,"oldTag")],Some(text(&body,"newTag"))),
                "/api/tags/merge"=>(strings(&body["sourceTags"]),Some(text(&body,"targetTag"))),
                _=>(vec![params.get("tag").cloned().unwrap_or_default()],None),
            };
            {let core=monitor.core(); tag_store::transform(&core.root(),&sources,target.as_deref())?;}
            json!({"success":true,"message":"标签已更新","snapshot":&*monitor.refresh()?})
        }
        (Method::GET,"/api/templates")=>json!({"success":true,"workDirectory":root,"templates":template_store::list(&root)?}),
        (Method::GET,"/api/templates/{id}")=>json!({"success":true,"template":template_store::get(&root,id)?}),
        (Method::POST,"/api/templates")=>{
            let core=monitor.core();
            let template=template_store::create(&core.root(),&body,&core.cards,&json!(core.graph.parents_map))?;
            json!({"success":true,"template":template})
        }
        (Method::PUT,"/api/templates/{id}")=>{
            let _guard=monitor.core();
            json!({"success":true,"template":template_store::update(&root,id,&body)?})
        }
        (Method::DELETE,"/api/templates/{id}")=>{
            let _guard=monitor.core();
            template_store::delete(&root,id)?;
            json!({"success":true,"message":"模板已删除"})
        }
        (Method::POST,"/api/templates/{id}/preview")=>{
            let subdirectory=settings["taskSubdirectory"].as_str().unwrap_or("tasks");
            let mut preview=template_store::preview(&root,id,&text(&body,"batchPrefix"),subdirectory,&settings)?;
            preview["success"]=json!(true);
            preview
        }
        (Method::POST,"/api/templates/{id}/instantiate")=>{
            let result={
                let core=monitor.core();
                http_support::instantiate(&core.root(),id,&text(&body,"batchPrefix"),&core.settings)?
            };
            let mut result=result;
            result["snapshot"]=(*monitor.refresh()?).clone();
            result
        }
        (Method::GET,"/api/chats")=>json!({"success":true,"workDirectory":root,"chats":chat_store::list(&root)?}),
        (Method::GET,"/api/chats/{id}")=>{
            let chat=chat_store::get(&root,id)?;
            json!({"success":true,"meta":chat.meta,"messages":chat.messages,"isActive":app.chats.is_active(&root,id)})
        }
        (Method::POST,"/api/chats")=>json!({"success":true,"chat":chat_store::create(&root,&body)?}),
        (Method::PUT,"/api/chats/{id}")=>{
            if app.chats.is_active(&root,id) {return Err(Error::new(409,"会话正在执行"));}
            let mut patch=json!({});
            for field in ["title","agent","model","effort","permission"] {
                if let Some(value)=body.get(field) {patch[field]=value.clone();}
            }
            if let Some(agent)=patch["agent"].as_str() {agents::get(agent)?;}
            json!({"success":true,"chat":chat_store::update(&root,id,&patch)?})
        }
        (Method::DELETE,"/api/chats/{id}")=>{
            if app.chats.is_active(&root,id) {return Err(Error::new(409,"请先停止会话"));}
            chat_store::delete(&root,id)?;
            json!({"success":true,"message":"对话已删除"})
        }
        (Method::POST,"/api/chats/{id}/cards")=>{
            let card=chat_service::create_card(&root,id,&body,&settings)?;
            json!({"success":true,"card":card,"snapshot":&*monitor.refresh()?})
        }
        (Method::POST,"/api/chats/{id}/stop")=>{
            let stopped=app.chats.stop(&root,id);
            json!({"success":true,"stopped":stopped,"message":if stopped{"已发送停止指令"}else{"该会话当前无正在执行的命令"}})
        }
        (Method::POST,"/api/chats/{id}/confirm")=>{
            app.chats.confirm(&root,id,&body)?;
            json!({"success":true})
        }
        (Method::GET,"/api/agents") | (Method::POST,"/api/agents/detect")=>{
            let (agents,winget)=app.detect_agents(!read).await;
            let mut result=json!({"success":true,"agents":agents,"winget":winget,
                "effortLevels":agent_params::EFFORT_LEVELS,"permissionLevels":["ask","accept-edits","plan","auto"]});
            if let Some(agent_id)=body["agentId"].as_str().filter(|s|!s.is_empty()) {
                let agent=agents::get(agent_id)?;
                result["agent"]=array(&result["agents"]).iter().find(|info|info["id"]==agent.id).cloned().unwrap_or(Value::Null);
            }
            result
        }
        (Method::GET,"/api/agents/{id}/models")=>{
            let refresh=query.get("refresh").is_some_and(|v|v=="1"||v=="true");
            json!({"success":true,"models":agents::models_with_refresh(id,&settings,refresh).await?})
        }
        (Method::POST,"/api/agents/{id}/path")=>{
            if !local {return Err(Error::new(403,"仅能在本机设置 CLI 路径"));}
            let agent=agents::get(id)?;
            let path=text(&body,"path").trim().to_owned();
            if !path.is_empty() && (!Path::new(&path).is_absolute() || !Path::new(&path).is_file() || path.chars().any(char::is_control)) {
                return Err(Error::invalid("CLI 路径必须是存在的绝对文件路径"));
            }
            let config={
                let mut core=monitor.core();
                let mut paths=core.settings["agentCustomPaths"].as_object().cloned().unwrap_or_default();
                if path.is_empty() { paths.remove(agent.id); } else { paths.insert(agent.id.into(),json!(path)); }
                core.update_settings(json!({"agentCustomPaths":paths}))?
            };
            *app.agent_cache.lock().await=None;
            json!({"success":true,"agent":agents::detect(agent.id,&config).await?})
        }
        (Method::POST,"/api/agents/{id}/install-preview") | (Method::POST,"/api/agents/{id}/install")=>{
            agents::get(id)?;
            // The compatible registry has no winget package identifiers.
            return Err(Error::invalid("此 Agent 暂无 winget 包，请使用 Agent 列表中提供的安装方法"));
        }
        (Method::GET,"/api/agents/install-status")=>json!({"success":true,"task":null}),
        (Method::GET,"/api/settings")=>settings_store::safe_view(&settings),
        (Method::POST,"/api/settings")=>{
            let mut patch=body;
            if !local {
                let fields=patch.as_object_mut().unwrap();
                for field in ["agentCustomPaths","workDirectory","workspaceDirectories"] {fields.remove(field);}
            }
            let saved=monitor.core().update_settings(patch)?;
            if saved["accessPassword"]!=settings["accessPassword"] {
                app.sessions.lock().unwrap_or_else(|p|p.into_inner()).clear();
            }
            *app.agent_cache.lock().await=None;
            monitor.signal();
            json!({"success":true,"settings":settings_store::safe_view(&saved),"snapshot":&*monitor.refresh()?})
        }
        (Method::POST,"/api/refresh")=>(*monitor.refresh()?).clone(),
        (Method::GET,"/api/directories")=>json!({"current":root,"directories":settings_store::directories(&settings)}),
        (Method::GET,"/api/directories/folders")=>{
            let input=query.get("path").cloned().unwrap_or_else(||root.to_string_lossy().into_owned());
            http_support::folders(&input)?
        }
        (Method::POST,"/api/directories/browse")=>{
            if !local {return Err(Error::new(403,"请使用目录浏览器"));}
            let desktop=app.desktop.clone().ok_or_else(||Error::new(503,"本机目录选择器不可用"))?;
            tokio::task::spawn_blocking(move || -> Result<Value> {
                let Some(result)=desktop.dialog().file().blocking_pick_folder() else {
                    return Ok(json!({"success":false,"canceled":true,"path":null,"name":null}));
                };
                let path=result.into_path().map_err(|_|Error::invalid("选中的目录不可用"))?;
                Ok(json!({"success":true,"canceled":false,"path":path,"name":path.file_name().and_then(|name|name.to_str())}))
            }).await.map_err(|_|Error::new(500,"目录选择器失败"))??
        }
        (Method::POST,"/api/directories/add") | (Method::POST,"/api/directories/remove") | (Method::POST,"/api/directories/switch")=>{
            let action=route.rsplit('/').next().unwrap_or_default();
            let saved={
                let mut core=monitor.core();
                let patch=settings_store::directory_change(&core.settings,action,&text(&body,"directory"),&body["alias"])?;
                core.update_settings(patch)?
            };
            monitor.signal();
            json!({"success":true,"current":saved["workDirectory"],"directories":settings_store::directories(&saved),"snapshot":&*monitor.refresh()?})
        }
        _=>return Err(Error::missing()),
    };
    Ok(json_response(response))
}

fn chat_stream(app:Arc<HttpApp>,root:PathBuf,id:String,body:Value,settings:Value,context:Option<String>)->Response {
    let cancel=app.monitor.shutdown.child_token();
    let (wire,receiver)=tokio::sync::mpsc::channel::<Event>(256);
    let (chunks,mut incoming)=tokio::sync::mpsc::channel::<crate::chat_stream_parser::StreamEvent>(256);
    let forward=wire.clone();
    let disconnected=cancel.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _=forward.closed()=>{disconnected.cancel();break;}
                next=incoming.recv()=>{
                    let Some(ev)=next else {break;};
                    let sse = match ev {
                        crate::chat_stream_parser::StreamEvent::Chunk(val) => Event::default().event("chunk").data(val.to_string()),
                        crate::chat_stream_parser::StreamEvent::Confirm(val) => Event::default().event("confirm").data(val.to_string()),
                    };
                    if forward.send(sse).await.is_err() {
                        disconnected.cancel();break;
                    }
                }
            }
        }
    });
    tokio::spawn(async move {
        let event=match app.chats.send(&root,&id,&body,&settings,Some(chunks),context.as_deref(),cancel).await {
            Ok(mut result)=>{
                if let Ok(snapshot)=app.monitor.refresh(){result["snapshot"]=(*snapshot).clone();}
                Event::default().event("result").data(result.to_string())
            }
            Err(error)=>Event::default().event("error").data(json!({"error":error.message,"status":error.status}).to_string()),
        };
        let _=wire.send(event).await;
    });
    let events=tokio_stream::wrappers::ReceiverStream::new(receiver).map(Ok::<_,Infallible>);
    Sse::new(events).keep_alive(KeepAlive::default()).into_response()
}

fn task_detail(monitor:&Monitor,id:&str)->Result<Value> {
    let core=monitor.core();
    let snapshot=monitor.snapshot();
    let task=array(&snapshot["tasks"]).iter().find(|task|task["id"]==id).ok_or_else(Error::missing)?;
    let Some(card)=core.cards.iter().find(|c|c.id()==id) else {
        return Ok(json!({"task":task,"taskDocContent":null,"feedbackDocContent":null,"commandContent":null,"runs":[]}));
    };
    let root=core.root();
    let command=card.command(&root)?;
    let stored=command_writer::read(&command).ok();
    let taskdoc=card.task.as_ref().and_then(|path|card.reference(path).and_then(|path|files::read_text(&path,5*1024*1024)).ok());
    let feedback=card.reference(&card.feedback).and_then(|path|files::read_text(&path,5*1024*1024)).ok();
    Ok(json!({"task":task,"taskDocContent":taskdoc,"feedbackDocContent":feedback,
        "commandContent":stored.as_ref().and_then(|v|v["raw"].as_str()),"commandPath":command,
        "runs":task_runs::history(&task_runs::load(&root)?,id),"presetCommandLine":stored.as_ref().and_then(|v|v["commandLineText"].as_str()),
        "execSettings":http_support::execution(&root,card,&core.settings)?}))
}

fn history(snapshot:&Value,query:&BTreeMap<String,String>)->Value {
    let q=query.get("q").map_or_else(String::new,|s|s.trim().to_lowercase());
    let tag=query.get("tag").map_or_else(String::new,|s|s.trim().to_lowercase());
    let status=query.get("status").map_or("",|s|s.trim());
    let tasks:Vec<_>=array(&snapshot["tasks"]).iter().filter(|task| {
        let tags=strings(&task["tags"]);
        (tag.is_empty() || tags.iter().any(|item|item.to_lowercase()==tag))
            && (status.is_empty() || status=="all" || task["status"]==status)
            && (q.is_empty() || ["title","id","progress"].iter().any(|field|text(task,field).to_lowercase().contains(&q))
                || tags.iter().any(|tag|tag.to_lowercase().contains(&q)))
    }).map(|task|{
        let mut item=json!({});
        for key in ["id","title","source","status","createdAt","tags","archived","progress","taskDoc","feedbackDoc","agent","model","effort","permission"] {
            item[key]=task[key].clone();
        }
        if item["agent"].is_null(){item["agent"]=item["source"].clone();}
        item
    }).collect();
    json!({"total":tasks.len(),"tasks":tasks})
}

fn scheduled_time(body:&Value)->Result<chrono::DateTime<Utc>> {
    let now=Utc::now();
    let delay=body["delaySeconds"].as_f64().filter(|n|*n>0.0).or_else(||body["delayMinutes"].as_f64().filter(|n|*n>0.0).map(|n|n*60.0));
    if let Some(delay)=delay {
        if !delay.is_finite() || delay>31_536_000.0 {return Err(Error::invalid("定时时间超出范围"));}
        return Ok(now+chrono::Duration::milliseconds((delay*1000.0).round().max(1.0) as i64));
    }
    task_evaluator::parse_time(&body["scheduledAt"]).filter(|time|*time>now)
        .ok_or_else(||Error::invalid("定时启动须指定未来的有效时间"))
}

async fn assets(State(app):State<Arc<HttpApp>>,ConnectInfo(peer):ConnectInfo<SocketAddr>,req:Request)->Response {
    let settings = app.monitor.settings();
    if let Err(error) = verify_request(&req,peer,&settings) {
        return error.into_response();
    }
    if !matches!(*req.method(),Method::GET|Method::HEAD) {return StatusCode::METHOD_NOT_ALLOWED.into_response();}
    let requested=req.uri().path().trim_start_matches('/');
    if requested=="api" || requested.starts_with("api/") {return Error::missing().into_response();}
    let index = requested.is_empty() || requested == "index.html" || !requested.contains('.');
    if index && !peer.ip().is_loopback() && !authenticated(&app,req.headers(),peer.ip(),&settings) {
        return ([(header::CONTENT_TYPE,"text/html; charset=utf-8"),(header::CACHE_CONTROL,"no-store")],
            include_str!("lan-login.html")).into_response();
    }
    let file=if requested.is_empty() {"index.html"} else {requested};
    let Some(asset)=ASSETS.get_file(file).or_else(|| {
        (!requested.contains('.')&&!requested.contains('%')).then(||ASSETS.get_file("index.html")).flatten()
    }) else {return StatusCode::NOT_FOUND.into_response();};
    let mime=mime_guess::from_path(asset.path()).first_or_octet_stream().to_string();
    let headers=[(header::CONTENT_TYPE,mime.as_str()),(header::CACHE_CONTROL,"no-store"),
        (header::REFERRER_POLICY,"no-referrer"),(header::X_CONTENT_TYPE_OPTIONS,"nosniff")];
    let body=if *req.method()==Method::HEAD {Body::empty()} else {Body::from(asset.contents())};
    (headers,body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings_store::SettingsStore;
    #[tokio::test]
    async fn real_loopback_api_and_auth_without_node() {
        let dir=tempfile::tempdir().unwrap();
        let monitor=Monitor::open(SettingsStore::new(Some(dir.path().join("data"))),Some(dir.path())).unwrap();
        let settings=monitor.settings();
        monitor.refresh().unwrap();
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address=listener.local_addr().unwrap();
        let router=router(HttpApp::new(monitor.clone(),None));
        let server=tokio::spawn(async move { let _=axum::serve(listener,router.into_make_service_with_connect_info::<SocketAddr>()).await; });
        let client=reqwest::Client::builder().no_proxy().build().unwrap();
        let origin=format!("http://{address}");
        let response=client.get(format!("{origin}/api/tasks")).send().await.unwrap();
        let board=response.json::<Value>().await.unwrap();
        assert_eq!(board["count"],0);
        assert_eq!(client.post(format!("{origin}/api/refresh")).send().await.unwrap().status(),StatusCode::UNAUTHORIZED);
        let login=client.post(format!("{origin}/api/auth/login")).json(&json!({"password":settings["accessPassword"]})).send().await.unwrap();
        assert_eq!(login.status(),StatusCode::OK);
        let token=login.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap();
        let refresh=client.post(format!("{origin}/api/refresh")).header(header::COOKIE,token).send().await.unwrap();
        assert_eq!(refresh.status(),StatusCode::OK);
        let stream=client.get(format!("{origin}/api/events")).header(header::COOKIE,token).send().await.unwrap();
        assert_eq!(stream.headers()[header::CONTENT_TYPE],"text/event-stream");
        assert_eq!(client.get(&origin).header(header::HOST,"outside.invalid").send().await.unwrap().status(),StatusCode::FORBIDDEN);
        monitor.shutdown.cancel();
        server.abort();
    }
}

const ROUTES: &[(&str, MethodFilter)] = &[
    ("/api/auth/status",MethodFilter::GET),
    ("/api/auth/login",MethodFilter::POST),
    ("/api/auth/logout",MethodFilter::POST),
    ("/api/auth/password",MethodFilter::GET),
    ("/api/auth/reset-password",MethodFilter::POST),
    ("/api/auth/protected-test",MethodFilter::GET),
    ("/api/agents",MethodFilter::GET),
    ("/api/agents/{id}/models",MethodFilter::GET),
    ("/api/agents/detect",MethodFilter::POST),
    ("/api/agents/{id}/path",MethodFilter::POST),
    ("/api/agents/{id}/install-preview",MethodFilter::POST),
    ("/api/agents/{id}/install",MethodFilter::POST),
    ("/api/agents/install-status",MethodFilter::GET),
    ("/api/events",MethodFilter::GET),
    ("/api/tasks",MethodFilter::GET),
    ("/api/tasks/history",MethodFilter::GET),
    ("/api/tasks/{id}",MethodFilter::GET),
    ("/api/tasks/{id}/exec-settings",MethodFilter::GET),
    ("/api/tasks/{id}/exec-settings",MethodFilter::POST),
    ("/api/tasks/{id}/exec-settings",MethodFilter::DELETE),
    ("/api/tasks/{id}/command",MethodFilter::GET),
    ("/api/tasks/{id}/command",MethodFilter::POST),
    ("/api/chains",MethodFilter::GET),
    ("/api/chains",MethodFilter::POST),
    ("/api/chains/{id}/start",MethodFilter::POST),
    ("/api/layout",MethodFilter::GET),
    ("/api/layout",MethodFilter::PUT),
    ("/api/templates",MethodFilter::GET),
    ("/api/templates/{id}",MethodFilter::GET),
    ("/api/templates",MethodFilter::POST),
    ("/api/templates/{id}",MethodFilter::PUT),
    ("/api/templates/{id}",MethodFilter::DELETE),
    ("/api/templates/{id}/preview",MethodFilter::POST),
    ("/api/templates/{id}/instantiate",MethodFilter::POST),
    ("/api/chats",MethodFilter::GET),
    ("/api/chats/{id}",MethodFilter::GET),
    ("/api/chats",MethodFilter::POST),
    ("/api/chats/{id}",MethodFilter::PUT),
    ("/api/chats/{id}",MethodFilter::DELETE),
    ("/api/chats/{id}/cards",MethodFilter::POST),
    ("/api/chats/{id}/messages",MethodFilter::POST),
    ("/api/chats/{id}/stop",MethodFilter::POST),
    ("/api/chats/{id}/confirm",MethodFilter::POST),
    ("/api/tasks/{id}/contract",MethodFilter::PUT),
    ("/api/tasks/{id}/runs",MethodFilter::GET),
    ("/api/tasks/{id}/start",MethodFilter::POST),
    ("/api/tasks/start-batch",MethodFilter::POST),
    ("/api/tasks/schedule",MethodFilter::POST),
    ("/api/tasks/cancel-schedule",MethodFilter::POST),
    ("/api/tasks/{id}/stop",MethodFilter::POST),
    ("/api/tasks/{id}/resume",MethodFilter::POST),
    ("/api/tasks/{id}/continue",MethodFilter::POST),
    ("/api/tasks/{id}/chat",MethodFilter::POST),
    ("/api/tasks/{id}/archive",MethodFilter::POST),
    ("/api/tags",MethodFilter::GET),
    ("/api/tasks/{id}/tags",MethodFilter::PUT),
    ("/api/tags/rename",MethodFilter::POST),
    ("/api/tags/merge",MethodFilter::POST),
    ("/api/tags/{tag}",MethodFilter::DELETE),
    ("/api/tasks/duplicate",MethodFilter::POST),
    ("/api/refresh",MethodFilter::POST),
    ("/api/directories",MethodFilter::GET),
    ("/api/directories/folders",MethodFilter::GET),
    ("/api/directories/browse",MethodFilter::POST),
    ("/api/directories/add",MethodFilter::POST),
    ("/api/directories/remove",MethodFilter::POST),
    ("/api/directories/switch",MethodFilter::POST),
    ("/api/settings",MethodFilter::GET),
    ("/api/settings",MethodFilter::POST),
    ("/api/settings/prompt",MethodFilter::GET),
    ("/api/settings/protocol",MethodFilter::GET),
    ("/api/desktop/session",MethodFilter::GET),
];
