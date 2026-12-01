use std::time::Duration;
use serde_json::{json,Value};
use crate::settings_store::bark_url;

pub(crate) async fn notify(settings:&Value,title:&str,status:&str) -> bool {
    let (setting,label)=match status {
        "Completed"=> ("notifyCompleted","已完成"),
        "Blocked"=> ("notifyBlocked","已阻塞"),
        "Stale"=> ("notifyStale","已停滞"),
        _=>return false,
    };
    if settings["barkEnabled"]!=true || settings[setting]!=true { return false; }
    let Some(key)=settings["barkDeviceKey"].as_str().filter(|key|!key.is_empty()) else {return false;};
    let Ok(mut url)=bark_url(settings["barkAddress"].as_str().unwrap_or_default()) else {return false;};
    {
        let Ok(mut path)=url.path_segments_mut() else {return false;};
        path.pop_if_empty().push(key);
    }
    let Ok(client)=reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5)).build() else {return false;};
    let response=client.post(url).json(&json!({"title":title,"body":label})).send().await;
    response.is_ok_and(|r|r.status().is_success())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn sends_only_title_and_status_to_local_mock() {
        use axum::{extract::State,routing::post,Json,Router};
        use std::sync::{Arc,Mutex};
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address=listener.local_addr().unwrap();
        let captured=Arc::new(Mutex::new(Value::Null));
        async fn receive(State(state):State<Arc<Mutex<Value>>>,Json(body):Json<Value>) {
            *state.lock().unwrap()=body;
        }
        let router=Router::new().route("/test-key",post(receive)).with_state(captured.clone());
        let server=tokio::spawn(async move { let _=axum::serve(listener,router).await; });
        let settings=json!({"barkEnabled":true,"barkAddress":format!("http://{address}"),"barkDeviceKey":"test-key","notifyCompleted":true});
        assert!(notify(&settings,"fixture","Completed").await);
        assert_eq!(*captured.lock().unwrap(),json!({"title":"fixture","body":"已完成"}));
        server.abort();
    }
}
