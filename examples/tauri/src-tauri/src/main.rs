mod host;

use host::{ApprovalMode, Host, HumanInput, RemoveInput, Removed, Snapshot, MAX_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::TcpStream;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tungstenite::{
    client::{client_with_config, IntoClientRequest},
    protocol::WebSocketConfig,
    Message,
};
use url::Url;

type Result<T> = host::Result<T>;
struct AppState {
    host: Mutex<Host>,
    sender: Mutex<Option<mpsc::SyncSender<Value>>>,
    connecting: AtomicBool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credentials {
    url: String,
    token: String,
}

fn trusted_url(url: &Url) -> bool {
    ["", "/", "/index.html"].contains(&url.path())
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && ((url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.port() == Some(5176))
            || (url.scheme() == "tauri"
                && url.host_str() == Some("localhost")
                && url.port().is_none())
            || (url.scheme() == "http"
                && url.host_str() == Some("tauri.localhost")
                && url.port().is_none()))
}
fn check_window(window: &WebviewWindow) -> Result<()> {
    if window.label() != "main" || !trusted_url(&window.url().map_err(|_| "FORBIDDEN")?) {
        return Err("FORBIDDEN");
    }
    Ok(())
}
fn credentials() -> Result<Credentials> {
    let path = std::env::var_os("AGENT_UI_BRIDGE_FILE").ok_or("BRIDGE_CREDENTIALS_REQUIRED")?;
    let metadata = std::fs::metadata(&path).map_err(|_| "BRIDGE_CREDENTIALS_REQUIRED")?;
    if !metadata.is_file() || metadata.len() > 4096 {
        return Err("INVALID_CREDENTIALS_FILE");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let parent = std::path::Path::new(&path)
            .parent()
            .ok_or("INVALID_CREDENTIALS_FILE")?;
        let directory = std::fs::metadata(parent).map_err(|_| "INVALID_CREDENTIALS_FILE")?;
        if metadata.permissions().mode() & 0o077 != 0 || directory.permissions().mode() & 0o077 != 0
        {
            return Err("INVALID_CREDENTIALS_FILE");
        }
    }
    let bytes = std::fs::read(path).map_err(|_| "INVALID_CREDENTIALS_FILE")?;
    let value: Credentials =
        serde_json::from_slice(&bytes).map_err(|_| "INVALID_CREDENTIALS_FILE")?;
    let url = Url::parse(&value.url).map_err(|_| "INVALID_CREDENTIALS_FILE")?;
    if url.scheme() != "ws"
        || url.host_str() != Some("127.0.0.1")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || value.token.len() < 32
        || value.token.len() > 256
    {
        return Err("INVALID_CREDENTIALS_FILE");
    }
    Ok(value)
}
fn invalidate(app: &AppHandle, state: &AppState) {
    if let Ok(mut host) = state.host.lock() {
        host.reset();
    }
    if let Ok(mut sender) = state.sender.lock() {
        *sender = None;
    }
    let _ = app.emit_to(
        "main",
        "runtime:message",
        json!({"type":"sessions","connections":[]}),
    );
    let _ = app.emit_to("main", "runtime:message", json!({"type":"disconnected"}));
}
fn start_bridge(
    app: AppHandle,
    state: Arc<AppState>,
    instance_id: String,
    generation: u64,
    credentials: Credentials,
) -> Result<()> {
    let (outgoing, receiver) = mpsc::sync_channel::<Value>(64);
    *state.sender.lock().map_err(|_| "INTERNAL_ERROR")? = Some(outgoing);
    let (ready_sender, ready_receiver) = mpsc::sync_channel::<Result<()>>(1);
    let worker_app = app.clone();
    let worker_state = state.clone();
    std::thread::spawn(move || {
        let app = worker_app;
        let state = worker_state;
        let mut ready = Some(ready_sender);
        let mut run = || -> Result<()> {
            let mut request = credentials
                .url
                .as_str()
                .into_client_request()
                .map_err(|_| "INVALID_CREDENTIALS_FILE")?;
            request.headers_mut().insert(
                "Origin",
                "http://127.0.0.1:5173"
                    .parse()
                    .map_err(|_| "INTERNAL_ERROR")?,
            );
            let url = Url::parse(&credentials.url).map_err(|_| "INVALID_CREDENTIALS_FILE")?;
            let address = std::net::SocketAddr::from((
                [127, 0, 0, 1],
                url.port_or_known_default()
                    .ok_or("INVALID_CREDENTIALS_FILE")?,
            ));
            let stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))
                .map_err(|_| "BRIDGE_UNAVAILABLE")?;
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .map_err(|_| "BRIDGE_UNAVAILABLE")?;
            stream
                .set_write_timeout(Some(Duration::from_secs(5)))
                .map_err(|_| "BRIDGE_UNAVAILABLE")?;
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_BYTES))
                .max_frame_size(Some(MAX_BYTES));
            let (mut socket, _) = client_with_config(request, stream, Some(config))
                .map_err(|_| "BRIDGE_UNAVAILABLE")?;
            socket
                .get_mut()
                .set_read_timeout(Some(Duration::from_millis(100)))
                .map_err(|_| "BRIDGE_UNAVAILABLE")?;
            let started = host::now();
            socket.send(Message::Text(json!({"type":"authenticate","role":"app","token":credentials.token,"instanceId":instance_id}).to_string().into())).map_err(|_| "BRIDGE_UNAVAILABLE")?;
            loop {
                if state.host.lock().map_err(|_| "INTERNAL_ERROR")?.generation != generation {
                    let _ = socket.close(None);
                    return Ok(());
                }
                if ready.is_some() && host::now().saturating_sub(started) >= 5000 {
                    return Err("AUTH_FAILED");
                }
                while let Ok(message) = receiver.try_recv() {
                    socket
                        .send(Message::Text(message.to_string().into()))
                        .map_err(|_| "DISCONNECTED")?;
                }
                let message = match socket.read() {
                    Ok(Message::Text(text)) => {
                        if text.len() > MAX_BYTES {
                            return Err("RESOURCE_LIMIT");
                        }
                        serde_json::from_str::<Value>(&text).map_err(|_| "INVALID_MESSAGE")?
                    }
                    Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => continue,
                    Ok(Message::Close(_)) => return Err("DISCONNECTED"),
                    Ok(_) => return Err("INVALID_MESSAGE"),
                    Err(tungstenite::Error::Io(error))
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue
                    }
                    Err(_) => return Err("DISCONNECTED"),
                };
                if let Some(sender) = ready.take() {
                    if message["type"] != "ready"
                        || message["instanceId"] != instance_id
                        || message.as_object().map(|object| object.len()) != Some(2)
                    {
                        let _ = sender.send(Err("AUTH_FAILED"));
                        return Err("AUTH_FAILED");
                    }
                    state.host.lock().map_err(|_| "INTERNAL_ERROR")?.connected = true;
                    let _ = sender.send(Ok(()));
                    continue;
                }
                state
                    .host
                    .lock()
                    .map_err(|_| "INTERNAL_ERROR")?
                    .observe(&message, host::now())?;
                app.emit_to("main", "runtime:message", message)
                    .map_err(|_| "DISCONNECTED")?;
            }
        };
        let result = run();
        if let Some(sender) = ready.take() {
            let _ = sender.send(Err("BRIDGE_UNAVAILABLE"));
        }
        if state
            .host
            .lock()
            .is_ok_and(|host| host.generation == generation)
        {
            invalidate(&app, &state);
            let _ = result;
        }
    });
    match ready_receiver.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        Err(_) => {
            if state
                .host
                .lock()
                .is_ok_and(|host| host.generation == generation)
            {
                invalidate(&app, &state);
            }
            Err("BRIDGE_UNAVAILABLE")
        }
    }
}

#[tauri::command]
fn snapshot(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> Result<Snapshot> {
    check_window(&window)?;
    Ok(state.host.lock().map_err(|_| "INTERNAL_ERROR")?.snapshot())
}
#[tauri::command]
async fn connect(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    instance_id: String,
) -> Result<()> {
    check_window(&window)?;
    if instance_id.is_empty() || instance_id.len() > 256 {
        return Err("INVALID_REQUEST");
    }
    let credentials = credentials()?;
    if state.connecting.swap(true, Ordering::AcqRel) {
        return Err("RESOURCE_LIMIT");
    }
    let generation = state
        .host
        .lock()
        .map_err(|_| "INTERNAL_ERROR")?
        .bind(instance_id.clone())?;
    let app = window.app_handle().clone();
    let native = state.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        start_bridge(app, native, instance_id, generation, credentials)
    })
    .await
    .map_err(|_| "BRIDGE_UNAVAILABLE");
    state.connecting.store(false, Ordering::Release);
    result?
}
#[tauri::command]
fn respond(window: WebviewWindow, state: State<'_, Arc<AppState>>, message: Value) -> Result<()> {
    check_window(&window)?;
    state
        .host
        .lock()
        .map_err(|_| "INTERNAL_ERROR")?
        .response(&message, host::now())?;
    state
        .sender
        .lock()
        .map_err(|_| "INTERNAL_ERROR")?
        .as_ref()
        .ok_or("DISCONNECTED")?
        .try_send(message)
        .map_err(|_| "RESOURCE_LIMIT")
}
#[tauri::command]
async fn confirm(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    request: Value,
) -> Result<bool> {
    check_window(&window)?;
    let (key, display, generation) = {
        let mut host = state.host.lock().map_err(|_| "INTERNAL_ERROR")?;
        let prepared = match host.prepare_confirmation(&request, host::now()) {
            Ok(value) => value,
            Err(_) => return Ok(false),
        };
        if host.approval_mode == ApprovalMode::FullAccess {
            return Ok(true);
        }
        prepared
    };
    let dialog_window = window.clone();
    let approved = tauri::async_runtime::spawn_blocking(move || {
        dialog_window
            .dialog()
            .message(format!(
                "Agent 请求删除测试设备：{}。此操作仅影响本机测试数据。",
                display
            ))
            .title("确认 Agent 删除请求")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "批准删除".into(),
                "拒绝删除".into(),
            ))
            .parent(&dialog_window)
            .blocking_show()
    })
    .await
    .map_err(|_| "APPROVAL_FAILED")?;
    if check_window(&window).is_err() {
        return Ok(false);
    }
    Ok(state
        .host
        .lock()
        .map_err(|_| "INTERNAL_ERROR")?
        .finish_confirmation(&key, generation, approved, host::now()))
}
#[tauri::command]
fn remove(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    input: RemoveInput,
) -> Result<Removed> {
    check_window(&window)?;
    state
        .host
        .lock()
        .map_err(|_| "INTERNAL_ERROR")?
        .remove(&input, host::now())
}
#[tauri::command]
async fn remove_human(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    input: HumanInput,
) -> Result<Option<Removed>> {
    check_window(&window)?;
    let (display, generation) = state
        .host
        .lock()
        .map_err(|_| "INTERNAL_ERROR")?
        .prepare_human(&input)?;
    let dialog_window = window.clone();
    let approved = tauri::async_runtime::spawn_blocking(move || {
        dialog_window
            .dialog()
            .message(format!("删除测试设备 {}？", display))
            .title("删除测试设备")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "批准删除".into(),
                "拒绝删除".into(),
            ))
            .parent(&dialog_window)
            .blocking_show()
    })
    .await
    .map_err(|_| "APPROVAL_FAILED")?;
    if !approved {
        return Ok(None);
    }
    check_window(&window)?;
    Ok(Some(
        state
            .host
            .lock()
            .map_err(|_| "INTERNAL_ERROR")?
            .remove_human(&input, generation)?,
    ))
}

fn main() {
    let configured_mode = std::env::var_os("AGENT_UI_APPROVAL_MODE");
    let approval_mode = ApprovalMode::parse(configured_mode.as_ref().map(|value| value.to_str().unwrap_or("")))
        .expect("Invalid AGENT_UI_APPROVAL_MODE");
    tauri::Builder::default()
        .manage(Arc::new(AppState {
            host: Mutex::new(Host::new(approval_mode)),
            sender: Mutex::new(None),
            connecting: AtomicBool::new(false),
        }))
        .plugin(tauri_plugin_dialog::init())
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                if let Some(state) = webview.app_handle().try_state::<Arc<AppState>>() {
                    invalidate(webview.app_handle(), &state);
                }
            }
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::Destroyed | tauri::WindowEvent::CloseRequested { .. }
            ) {
                if let Some(state) = window.app_handle().try_state::<Arc<AppState>>() {
                    invalidate(window.app_handle(), &state);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            snapshot,
            connect,
            respond,
            confirm,
            remove,
            remove_human
        ])
        .run(tauri::generate_context!())
        .expect("Tauri host failed");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_exact_local_app_origins_are_trusted() {
        for url in [
            "http://127.0.0.1:5176/",
            "tauri://localhost",
            "tauri://localhost/",
            "http://tauri.localhost/",
        ] {
            assert!(trusted_url(&Url::parse(url).unwrap()));
        }
        for url in [
            "https://evil.example/",
            "http://localhost:5176/",
            "http://127.0.0.1:5173/",
            "tauri://localhost/other",
            "tauri://localhost/?confirmed=true",
            "tauri://localhost?confirmed=true",
            "tauri://localhost#other",
            "tauri://localhost:5176",
            "tauri://user@localhost",
            "https://tauri.localhost/",
        ] {
            assert!(!trusted_url(&Url::parse(url).unwrap()));
        }
    }
}
