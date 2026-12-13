//! The bridge to local-transcript-core: the webview calls `core_call` /
//! `core_call_raw` and the shell forwards them over the core's local socket
//! (JSON-RPC, `ltc-protocol`). The core does the work — recording, storage,
//! transcription — and keeps doing it when this window closes.
//!
//! The shell starts the core when none answers: the bundled `ltcd` sidecar
//! (next to this executable), else `ltcd` on PATH.
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ltc_protocol::client::{Client, ConnectError};
use serde_json::Value;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct CoreState {
    client: Mutex<Option<Arc<Client>>>,
}

/// `$LTCD`, else `ltcd` next to this executable (bundled sidecar), else on PATH.
fn ltcd_path() -> PathBuf {
    if let Some(p) = std::env::var_os("LTCD") {
        return PathBuf::from(p);
    }
    let name = if cfg!(windows) { "ltcd.exe" } else { "ltcd" };
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)) {
        let beside = dir.join(name);
        if beside.is_file() {
            return beside;
        }
    }
    PathBuf::from(name)
}

fn spawn_core() -> Result<(), String> {
    let mut cmd = crate::proc::command(ltcd_path());
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0); // outlives this window
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not start local-transcript-core ({}): {e}", ltcd_path().display()))
}

async fn connect() -> Result<Client, String> {
    let path = ltc_protocol::socket_path();
    match Client::connect(&path).await {
        Ok(c) => return Ok(c),
        Err(ConnectError::NotRunning(_)) => spawn_core()?,
        Err(e) => return Err(e.to_string()),
    }
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Ok(c) = Client::connect(&path).await {
            return Ok(c);
        }
    }
    Err(format!("local-transcript-core did not start within 5 s ({}).", path.display()))
}

impl CoreState {
    async fn client(&self) -> Result<Arc<Client>, String> {
        let mut guard = self.client.lock().await;
        if let Some(c) = guard.as_ref() {
            return Ok(c.clone());
        }
        let c = Arc::new(connect().await?);
        *guard = Some(c.clone());
        Ok(c)
    }

    /// One call; a broken connection (core restarted) is reopened once.
    pub async fn call(&self, method: &str, params: Value, binary: Option<Vec<u8>>) -> Result<(Value, Option<Vec<u8>>), String> {
        let client = self.client().await?;
        match client.call_raw(method, params.clone(), binary.clone()).await {
            Err(e) if e.message.contains("connection") => {
                *self.client.lock().await = None;
                let client = self.client().await?;
                client.call_raw(method, params, binary).await.map_err(|e| e.message)
            }
            other => other.map_err(|e| e.message),
        }
    }
}

/// Call a core method (see `ltc api`); returns its `result`.
#[tauri::command]
pub async fn core_call(state: tauri::State<'_, CoreState>, method: String, params: Option<Value>) -> Result<Value, String> {
    state.call(&method, params.unwrap_or(Value::Null), None).await.map(|(v, _)| v)
}

/// A call with binary parts: the request body is the binary part (may be
/// empty), `x-method` names the method and `x-params` carries the JSON
/// params; the reply is the binary part (raw bytes, `ArrayBuffer` in JS), or
/// the JSON result as UTF-8 when the method returns no binary part.
#[tauri::command]
pub async fn core_call_raw(state: tauri::State<'_, CoreState>, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(String::from);
    let method = header("x-method").ok_or("x-method is missing")?;
    let params: Value = match header("x-params") {
        Some(p) => serde_json::from_str(&urlish_decode(&p)).map_err(|e| format!("x-params: {e}"))?,
        None => Value::Null,
    };
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(data) if !data.is_empty() => Some(data.clone()),
        _ => None,
    };
    let (result, bytes) = state.call(&method, params, body).await?;
    Ok(tauri::ipc::Response::new(match bytes {
        Some(b) => b,
        None => serde_json::to_vec(&result).unwrap_or_default(),
    }))
}

/// Header values are percent-encoded by the webview side (`encodeURIComponent`).
fn urlish_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn params_header_is_percent_decoded() {
        assert_eq!(super::urlish_decode("%7B%22rate%22%3A16000%7D"), r#"{"rate":16000}"#);
        assert_eq!(super::urlish_decode("plain%"), "plain%");
        assert_eq!(super::urlish_decode("%C5%BC"), "ż");
    }
}

/// Against a real core: `LTC_SOCKET=… LTCD=<path to ltcd> cargo test --lib -- --ignored core_bridge`
/// (the bridge starts it, as the app does).
#[cfg(test)]
mod live {
    use super::*;

    #[tokio::test]
    #[ignore]
    async fn core_bridge_starts_the_core_and_calls_it() {
        let state = CoreState::default();
        let (hello, _) = state.call("core.hello", Value::Null, None).await.unwrap();
        assert_eq!(hello["name"], "local-transcript-core");
        let meeting = serde_json::json!({ "id": "bridge-test", "title": "Bridge", "createdAt": 1 });
        state.call("db.put", serde_json::json!({ "store": "meetings", "value": meeting }), None).await.unwrap();
        let (got, _) = state.call("db.get", serde_json::json!({ "store": "meetings", "key": "bridge-test" }), None).await.unwrap();
        assert_eq!(got["title"], "Bridge");
        let chunk = serde_json::json!({ "request": { "meetingId": "bridge-test", "track": "", "name": "000000.ogg", "dataBase64": "AAEC" } });
        state.call("recordings.writeChunk", chunk, None).await.unwrap();
        let (_, bytes) = state.call("recordings.read", serde_json::json!({ "meetingId": "bridge-test", "track": "" }), None).await.unwrap();
        assert_eq!(bytes.unwrap(), vec![0, 1, 2]);
    }
}
