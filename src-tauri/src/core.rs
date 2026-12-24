//! The bridge to local-transcript-core: the webview calls `core_call` /
//! `core_call_raw` and the shell forwards them over the core's local socket
//! (JSON-RPC, `ltc-protocol`). The core does the work — recording, storage,
//! transcription — and keeps doing it when this window closes.
//!
//! The shell starts the core when none answers: the bundled `ltcd` sidecar
//! (next to this executable), else `ltcd` on PATH.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ltc_protocol::client::{Client, ConnectError};
use serde_json::Value;
use tokio::sync::Mutex;

/// The app's connection, and whether the core has ended it. `Client` alone does
/// not tell: a call made after the core ended would wait for its answer forever.
#[derive(Clone)]
struct Connection {
    client: Arc<Client>,
    ended: tokio::sync::watch::Receiver<bool>,
}

impl Connection {
    async fn new(client: Client) -> Self {
        let (tell, ended) = tokio::sync::watch::channel(false);
        // The events themselves go unused here: the stream is only here to end
        // with the connection.
        let events = client.subscribe(&["look.changed"]).await.ok();
        tauri::async_runtime::spawn(async move {
            match events {
                Some(mut events) => {
                    while events.recv().await.is_some() {}
                    let _ = tell.send(true);
                }
                None => tell.closed().await,
            }
        });
        Self { client: Arc::new(client), ended }
    }

    async fn call(&self, method: &str, params: Value, binary: Option<Vec<u8>>) -> Result<(Value, Option<Vec<u8>>), String> {
        let mut ended = self.ended.clone();
        tokio::select! {
            biased;
            answer = self.client.call_raw(method, params, binary) => answer.map_err(|e| e.message),
            Ok(_) = ended.wait_for(|ended| *ended) => Err(MAYBE_SENT.into()),
        }
    }
}

#[derive(Default)]
pub struct CoreState {
    client: Mutex<Option<Connection>>,
    app: std::sync::OnceLock<tauri::AppHandle>,
    launch: tokio::sync::OnceCell<Launch>,
    events_started: AtomicBool,
    events: Arc<Mutex<Vec<Value>>>,
}

/// How to start the core: the binary, and the speaker-detection runtime it
/// should use (the app's bundled `diarize/` resource).
#[derive(Debug, Clone, Default)]
pub struct Launch {
    pub ltcd: PathBuf,
    pub diarize_dir: Option<PathBuf>,
}

fn exe_name(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_string() }
}

/// `$LTCD`, else `ltcd` next to this executable (bundled sidecar), else on PATH.
fn ltcd_path() -> PathBuf {
    if let Some(p) = std::env::var_os("LTCD") {
        return PathBuf::from(p);
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)) {
        let beside = dir.join(exe_name("ltcd"));
        if beside.is_file() {
            return beside;
        }
    }
    PathBuf::from(exe_name("ltcd"))
}

/// Inside an AppImage the bundle is a FUSE mount that disappears when the
/// window closes — a core started from it would die with it. Copy the core,
/// the engine and the diarizer to `<stage>` (once per app version) and start
/// them from there.
fn stage_out_of_appimage(launch: Launch, stage: &std::path::Path) -> Result<Launch, String> {
    let src_dir = launch.ltcd.parent().ok_or("ltcd has no folder")?.to_path_buf();
    std::fs::create_dir_all(stage).map_err(|e| format!("{}: {e}", stage.display()))?;
    for name in ["ltcd", "ltc", "lt-whisper"] {
        let from = src_dir.join(exe_name(name));
        if from.is_file() {
            copy_if_changed(&from, &stage.join(exe_name(name)))?;
        }
    }
    let diarize_dir = match &launch.diarize_dir {
        Some(d) => {
            let to = stage.join("diarize");
            copy_tree(d, &to)?;
            Some(to)
        }
        None => None,
    };
    Ok(Launch { ltcd: stage.join(exe_name("ltcd")), diarize_dir })
}

fn copy_if_changed(from: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
    let len = |p: &std::path::Path| std::fs::metadata(p).map(|m| m.len()).ok();
    if len(from) == len(to) {
        return Ok(());
    }
    let tmp = to.with_extension("staging");
    std::fs::copy(from, &tmp).map_err(|e| format!("Could not copy {}: {e}", from.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755));
    }
    std::fs::rename(&tmp, to).map_err(|e| format!("Could not place {}: {e}", to.display()))
}

fn copy_tree(from: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    for entry in std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?.flatten() {
        let path = entry.path();
        let dest = to.join(entry.file_name());
        if path.is_dir() {
            copy_tree(&path, &dest)?;
        } else {
            copy_if_changed(&path, &dest)?;
        }
    }
    Ok(())
}

/// Where the core comes from for this app instance.
pub fn launch_plan(app: &tauri::AppHandle) -> Launch {
    use tauri::Manager;
    let stage = app.path().app_local_data_dir().ok().map(|d| d.join("core").join(app.package_info().version.to_string()));
    plan_from(app.path().resource_dir().ok(), stage)
}

/// The launch plan from plain paths: the bundle's resource folder (for the
/// diarizer) and the folder an AppImage's core is copied to.
pub fn plan_from(resource_dir: Option<PathBuf>, stage: Option<PathBuf>) -> Launch {
    let diarize_dir = std::env::var_os("LT_DIARIZE_DIR").map(PathBuf::from).or_else(|| {
        let d = resource_dir?.join("diarize");
        d.is_dir().then_some(d)
    });
    let launch = Launch { ltcd: ltcd_path(), diarize_dir };
    if crate::proc::bundle_root().is_none() || std::env::var_os("LTCD").is_some() || !launch.ltcd.is_file() {
        return launch;
    }
    let Some(stage) = stage else { return launch };
    match stage_out_of_appimage(launch.clone(), &stage) {
        Ok(staged) => staged,
        Err(e) => {
            eprintln!("[local-transcribe] could not stage the core out of the AppImage: {e}");
            launch
        }
    }
}

/// Tauri's identifier (`tauri.conf.json`), for paths computed without the app.
const IDENTIFIER: &str = "io.localtranscribe.app";

/// `launch_plan` without a Tauri app (`--cli`): Tauri's resource folder
/// (`<exe>/../lib/<productName>` in Linux bundles, the exe folder on Windows)
/// and app-local data folder.
fn cli_plan() -> Launch {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from));
    let resource_dir = exe_dir.map(|d| {
        let lib = d.join("../lib/Local Transcribe");
        if lib.is_dir() { lib } else { d }
    });
    let data = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };
    let stage = data.map(|d| d.join(IDENTIFIER).join("core").join(env!("CARGO_PKG_VERSION")));
    plan_from(resource_dir, stage)
}

/// `local-transcribe --cli …` / `local-transcribe tui`: start the core the way
/// the window does (out of the AppImage, with the diarizer), then hand the
/// terminal to the bundled `ltc`. Returns its exit code.
pub fn forward_cli(args: Vec<std::ffi::OsString>) -> i32 {
    #[cfg(windows)]
    let console = windows_console();
    let launch = cli_plan();
    if let Err(e) = tauri::async_runtime::block_on(connect(&launch)) {
        eprintln!("local-transcribe: {e}");
        return 3;
    }
    let ltc = launch.ltcd.with_file_name(exe_name("ltc"));
    let mut cmd = crate::proc::command(&ltc);
    cmd.args(args);
    #[cfg(windows)]
    if let Some((input, output, error)) = console {
        cmd.stdin(input).stdout(output).stderr(error);
    }
    match cmd.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(e) => {
            eprintln!("local-transcribe: could not run {}: {e}", ltc.display());
            3
        }
    }
}

/// The app is a GUI program on Windows: attach to the terminal it was started
/// from and hand that console to `ltc`.
#[cfg(windows)]
fn windows_console() -> Option<(std::process::Stdio, std::process::Stdio, std::process::Stdio)> {
    #[link(name = "kernel32")]
    extern "system" {
        fn AttachConsole(process_id: u32) -> i32;
    }
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    // SAFETY: plain Win32 call with a constant argument.
    if unsafe { AttachConsole(ATTACH_PARENT_PROCESS) } == 0 {
        return None;
    }
    let open = |name: &str, write: bool| std::fs::OpenOptions::new().read(!write).write(write).open(name).ok();
    Some((open("CONIN$", false)?.into(), open("CONOUT$", true)?.into(), open("CONOUT$", true)?.into()))
}

fn spawn_core(launch: &Launch) -> Result<(), String> {
    let mut cmd = crate::proc::command(&launch.ltcd);
    if let Some(d) = &launch.diarize_dir {
        cmd.env("LT_DIARIZE_DIR", d);
    }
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
    cmd.spawn().map(|_| ()).map_err(|e| format!("Could not start local-transcript-core ({}): {e}", launch.ltcd.display()))
}

async fn connect(launch: &Launch) -> Result<Client, String> {
    let path = ltc_protocol::socket_path();
    match Client::connect(&path).await {
        Ok(c) => return replace_if_incompatible(c, launch).await,
        Err(ConnectError::NotRunning(_)) => spawn_core(launch)?,
        Err(e) => return Err(e.to_string()),
    }
    wait_for_core().await
}

async fn wait_for_core() -> Result<Client, String> {
    let path = ltc_protocol::socket_path();
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Ok(c) = Client::connect(&path).await {
            return Ok(c);
        }
    }
    Err(format!("local-transcript-core did not start within 5 s ({}).", path.display()))
}

/// A core speaking another protocol (an older install still running) is
/// asked to quit when idle — never mid-recording or mid-transcription — and
/// the bundled one is started instead. A busy old core is kept for now.
async fn replace_if_incompatible(client: Client, launch: &Launch) -> Result<Client, String> {
    let hello = client.call("core.hello", Value::Null).await.map_err(|e| e.message)?;
    let theirs = hello.get("protocol").and_then(Value::as_u64);
    if theirs == Some(u64::from(ltc_protocol::PROTOCOL_VERSION)) {
        return Ok(client);
    }
    if client.call("core.shutdown", serde_json::json!({ "whenIdle": true })).await.is_err() {
        eprintln!("[local-transcribe] the running core (protocol {theirs:?}) is busy; using it until it is idle");
        return Ok(client);
    }
    drop(client);
    let path = ltc_protocol::socket_path();
    for _ in 0..50 {
        if Client::connect(&path).await.is_err() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    spawn_core(launch)?;
    wait_for_core().await
}

/// The two ways a call is lost with its connection (`ltc-protocol`'s literal
/// texts). Any other error is the core's answer, also one that says
/// "connection" about a mail or calendar server.
const NEVER_SENT: &str = "The connection to the core is closed.";
const MAYBE_SENT: &str = "The core closed the connection.";
const NOT_KNOWN: &str = "The connection to the background part of the app was lost, so it is not known whether this was done. Check before you try again.";

/// The methods that end the same when the core does them twice: reading, and
/// writing a given value under a given name. A method not listed here, also a
/// new one, is repeated only when the core never got it.
const REPEATABLE: &[&str] = &[
    "core.hello", "core.status", "core.shutdown",
    "settings.get", "settings.set",
    "db.get", "db.getAll", "db.getByIndex", "db.put", "db.patch", "db.delete", "db.deleteMeeting",
    "db.commitTranscript", "db.setSegmentSpeakers",
    "recordings.list", "recordings.read", "recordings.readMeta", "recordings.writeChunk", "recordings.writeMeta",
    "recordings.delete",
    "recording.devices", "recording.status", "recording.monitorPoll",
    "audio.decode", "audio.soundLogPeek", "power.keepAwake", "storage.usage",
    "mirror.dir", "mirror.fileSize",
    "models.status", "models.list", "models.progress", "diarize.status", "diarize.progress", "live.status",
    "calendar.list", "calendar.thunderbird",
    "gitlab.test", "gitlab.projects", "gitlab.groups", "gitlab.people", "gitlab.members", "gitlab.labels",
    "gitlab.issueStates",
    "agent.status", "agent.chats", "agent.chat", "look.get", "look.list", "summary.agents",
];

fn repeatable(method: &str, params: &Value) -> bool {
    // A file written whole can be written again; an appended piece would be twice.
    REPEATABLE.contains(&method) || (method == "mirror.writeFile" && params["append"] != true)
}

/// The error the app gets for a lost call that is not made again.
fn told(method: &str, repeatable: bool, error: String) -> String {
    // The app knows the protocol's sentence for the agent and says its own.
    if error == MAYBE_SENT && !repeatable && !method.starts_with("agent.") { NOT_KNOWN.into() } else { error }
}

/// The core events the app follows. The page and the browser tests read the same file.
fn followed() -> Vec<&'static str> {
    serde_json::from_str(include_str!("../../src/platform/core-events.json")).expect("core-events.json is a list of names")
}

/// The core's events for the app, on a connection of their own.
async fn subscribe_events() -> Result<tokio::sync::mpsc::Receiver<Value>, String> {
    let client = Client::connect(&ltc_protocol::socket_path()).await.map_err(|e| e.to_string())?;
    client.subscribe(&followed()).await.map_err(|e| e.message)
}

/// Keep the newest of each type: the page takes an event as "read this again", and
/// reads them only while it is alive. So many of one type never push out another.
async fn push_event(queue: &Mutex<Vec<Value>>, event: Value) {
    let mut queue = queue.lock().await;
    queue.retain(|old| old["type"] != event["type"]);
    queue.push(event);
}

/// Events were missed: have the page read everything again.
async fn push_all(queue: &Mutex<Vec<Value>>) {
    for kind in followed() {
        push_event(queue, serde_json::json!({ "type": kind })).await;
    }
}

impl CoreState {
    /// Called once from `lib.rs` setup; the launch plan (which may copy the
    /// core out of an AppImage) is worked out on first use, off the main thread.
    pub fn set_app(&self, app: tauri::AppHandle) {
        let _ = self.app.set(app);
    }

    async fn launch(&self) -> Launch {
        self.launch
            .get_or_init(|| async {
                match self.app.get().cloned() {
                    Some(app) => tauri::async_runtime::spawn_blocking(move || launch_plan(&app))
                        .await
                        .unwrap_or_else(|_| Launch { ltcd: ltcd_path(), diarize_dir: None }),
                    None => Launch { ltcd: ltcd_path(), diarize_dir: None },
                }
            })
            .await
            .clone()
    }

    async fn client(&self) -> Result<Connection, String> {
        let mut guard = self.client.lock().await;
        if let Some(c) = guard.as_ref() {
            if !*c.ended.borrow() {
                return Ok(c.clone());
            }
        }
        let launch = self.launch().await;
        let c = Connection::new(connect(&launch).await?).await;
        *guard = Some(c.clone());
        Ok(c)
    }

    /// One call; a broken connection (core restarted) is reopened once, and
    /// the call repeated when the core never got it or repeating it is safe.
    pub async fn call(&self, method: &str, params: Value, binary: Option<Vec<u8>>) -> Result<(Value, Option<Vec<u8>>), String> {
        let client = self.client().await?;
        let repeatable = repeatable(method, &params);
        match client.call(method, params.clone(), binary.clone()).await {
            Err(e) if e == NEVER_SENT || e == MAYBE_SENT => {
                *self.client.lock().await = None;
                if e == MAYBE_SENT && !repeatable {
                    return Err(told(method, repeatable, e));
                }
                let client = self.client().await?;
                client.call(method, params, binary).await.map_err(|e| told(method, repeatable, e))
            }
            other => other,
        }
    }

    async fn start_events(&self) -> Result<(), String> {
        if self.events_started.swap(true, Ordering::SeqCst) { return Ok(()); }
        let mut events = match subscribe_events().await {
            Ok(events) => events,
            Err(error) => { self.events_started.store(false, Ordering::SeqCst); return Err(error); }
        };
        let queue = self.events.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                while let Some(event) = events.recv().await {
                    // The core sent more than this connection could take.
                    if event["type"] == "events.lagged" { push_all(&queue).await; } else { push_event(&queue, event).await; }
                }
                // The core ended or was restarted. Look for the next one, quietly:
                // only a call may start it, this never does.
                events = loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    if let Ok(events) = subscribe_events().await { break events; }
                };
                push_all(&queue).await;
            }
        });
        Ok(())
    }
}

/// Call a core method (see `ltc api`); returns its `result`.
#[tauri::command]
pub async fn core_call(state: tauri::State<'_, CoreState>, method: String, params: Option<Value>) -> Result<Value, String> {
    state.call(&method, params.unwrap_or(Value::Null), None).await.map(|(v, _)| v)
}

/// Start one separate event connection after the regular core connection exists.
#[tauri::command]
pub async fn core_events_start(state: tauri::State<'_, CoreState>) -> Result<(), String> {
    state.start_events().await
}

/// Drain queued core events; the UI polls this small local queue to preserve a single event path.
#[tauri::command]
pub async fn core_events_poll(state: tauri::State<'_, CoreState>) -> Result<Vec<Value>, String> {
    let mut queue = state.events.lock().await;
    Ok(std::mem::take(&mut *queue))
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
mod cli_tests {
    #[test]
    fn identifier_matches_the_tauri_config() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], super::IDENTIFIER);
        assert_eq!(conf["productName"], "Local Transcribe");
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn stages_the_core_and_diarizer_out_of_the_bundle() {
        let root = std::env::temp_dir().join(format!("lt-stage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bundle = root.join("bundle");
        std::fs::create_dir_all(bundle.join("diarize/models")).unwrap();
        for name in ["ltcd", "ltc", "lt-whisper"] {
            std::fs::write(bundle.join(super::exe_name(name)), name).unwrap();
        }
        std::fs::write(bundle.join("diarize/models/seg.onnx"), "m").unwrap();
        let launch = super::Launch { ltcd: bundle.join(super::exe_name("ltcd")), diarize_dir: Some(bundle.join("diarize")) };
        let stage = root.join("stage/0.1.0");
        let staged = super::stage_out_of_appimage(launch, &stage).unwrap();
        assert_eq!(staged.ltcd, stage.join(super::exe_name("ltcd")));
        assert_eq!(std::fs::read_to_string(stage.join(super::exe_name("lt-whisper"))).unwrap(), "lt-whisper");
        assert_eq!(staged.diarize_dir.as_deref(), Some(stage.join("diarize").as_path()));
        assert!(stage.join("diarize/models/seg.onnx").is_file());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A stand-in core: it answers `core.hello`, and for every other method
    /// notes it and closes the connection without an answer (or, for
    /// `calendar.test`, answers with a server's "connection" error).
    #[cfg(unix)]
    async fn losing_core(listener: tokio::net::UnixListener, seen: std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use ltc_protocol::{Frame, RpcError, read_frame, write_frame};
        while let Ok((stream, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let (read, mut write) = stream.into_split();
                let mut read = tokio::io::BufReader::new(read);
                while let Ok(Some(frame)) = read_frame(&mut read).await {
                    let id = frame.header["id"].clone();
                    let method = frame.header["method"].as_str().unwrap().to_string();
                    let answer = match method.as_str() {
                        "events.subscribe" => Frame::result(id, serde_json::Value::Null),
                        "core.hello" => Frame::result(id, serde_json::json!({ "protocol": ltc_protocol::PROTOCOL_VERSION })),
                        "calendar.test" => {
                            seen.lock().unwrap().push(method);
                            Frame::error(id, &RpcError::failed("The server closed the connection early."))
                        }
                        _ => {
                            seen.lock().unwrap().push(method);
                            return;
                        }
                    };
                    write_frame(&mut write, &answer).await.unwrap();
                }
            });
        }
    }

    /// Calendar mail, a new event and a recording start never happen twice; a
    /// method is made again only when it ends the same either way.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_lost_call_is_made_again_only_when_that_cannot_do_it_twice() {
        let dir = std::env::temp_dir().join(format!("lt-lost-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("core.sock");
        let _ = std::fs::remove_file(&socket);
        // No other test that runs by default reads this variable.
        std::env::set_var("LTC_SOCKET", &socket);
        let seen = std::sync::Arc::default();
        tokio::spawn(losing_core(tokio::net::UnixListener::bind(&socket).unwrap(), std::sync::Arc::clone(&seen)));
        let call = async |method: &str, params: serde_json::Value| {
            seen.lock().unwrap().clear();
            // Its own connection, never one the last call left behind.
            let state = super::CoreState::default();
            let error = state.call(method, params, None).await.unwrap_err();
            (seen.lock().unwrap().len(), error)
        };
        let none = serde_json::Value::Null;
        let piece = serde_json::json!({ "append": true });

        for method in [
            "calendar.send", "calendar.createEvent", "recording.start", "recording.stop", "recording.liveTake",
            "gitlab.upload", "gitlab.issues", "db.putIfUnchanged", "look.undo", "summary.run", "a.newMethod",
        ] {
            assert_eq!(call(method, none.clone()).await, (1, super::NOT_KNOWN.to_string()), "{method}");
        }
        assert_eq!(call("mirror.writeFile", piece).await, (1, super::NOT_KNOWN.to_string()));
        // The app looks for this sentence.
        assert_eq!(call("agent.send", none.clone()).await, (1, super::MAYBE_SENT.to_string()));
        for method in ["agent.chat", "db.put", "settings.set", "recording.status", "core.shutdown", "mirror.writeFile"] {
            assert_eq!(call(method, none.clone()).await, (2, super::MAYBE_SENT.to_string()), "{method}");
        }
        // The core answered: its error is not a lost connection.
        assert_eq!(call("calendar.test", none).await, (1, "The server closed the connection early.".to_string()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn many_events_of_one_type_push_out_no_other() {
        let queue = tokio::sync::Mutex::default();
        for kind in ["look.changed", "agent.action"] {
            super::push_event(&queue, serde_json::json!({ "type": kind })).await;
        }
        for n in 0..1000 {
            super::push_event(&queue, serde_json::json!({ "type": "agent.state", "n": n })).await;
        }
        let left = queue.into_inner();
        assert_eq!(left.iter().map(|e| e["type"].as_str().unwrap()).collect::<Vec<_>>(), ["look.changed", "agent.action", "agent.state"]);
        assert_eq!(left[2]["n"], 999);
    }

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

    /// The core ends while the app is open (update, crash): the next call must
    /// reach a new core, not wait forever on the old connection.
    #[tokio::test]
    #[ignore]
    async fn core_bridge_goes_on_after_the_core_was_restarted() {
        let state = CoreState::default();
        state.call("core.hello", Value::Null, None).await.unwrap();
        for wait in [0, 5, 500] {
            state.call("core.shutdown", Value::Null, None).await.unwrap();
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let mut answered = false;
            // A core that is still closing may refuse; only waiting forever is wrong.
            for _ in 0..20 {
                let call = state.call("core.hello", Value::Null, None);
                let answer = tokio::time::timeout(Duration::from_secs(10), call).await.expect("the call never came back");
                if answer.is_ok() { answered = true; break; }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            assert!(answered, "no new core after {wait} ms");
        }
    }
    async fn next_events(state: &CoreState, wanted: &str) -> Vec<String> {
        let mut seen: Vec<String> = Vec::new();
        for _ in 0..100 {
            let new = std::mem::take(&mut *state.events.lock().await);
            seen.extend(new.iter().map(|e| e["type"].as_str().unwrap_or_default().to_string()));
            if seen.iter().any(|kind| kind == wanted) { return seen; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("no {wanted}, only {seen:?}");
    }

    /// The events one window collects until it has every followed type.
    async fn all_events(state: &CoreState) -> Vec<String> {
        let mut seen: Vec<String> = Vec::new();
        for _ in 0..150 {
            seen.extend(std::mem::take(&mut *state.events.lock().await).iter().map(|e| e["type"].as_str().unwrap_or_default().to_string()));
            if followed().iter().all(|kind| seen.iter().any(|s| s == kind)) { return seen; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("only {seen:?}");
    }

    /// Two windows on one core: a change made in the first reaches the second.
    /// `CLAUDE_BIN` must be the core's `fake_agent`.
    #[tokio::test]
    #[ignore]
    async fn core_bridge_tells_another_window_about_the_agent() {
        let (first, second) = (CoreState::default(), CoreState::default());
        first.call("agent.disconnect", Value::Null, None).await.unwrap();
        second.start_events().await.unwrap();
        second.events.lock().await.clear();

        first.call("agent.connect", serde_json::json!({ "agent": "claude-code" }), None).await.unwrap();
        next_events(&second, "agent.state").await;
        let switch = |on: bool| first.call("agent.setSwitch", serde_json::json!({ "group": "look", "on": on }), None);
        switch(false).await.unwrap();
        next_events(&second, "agent.state").await;

        // A look change, then more switches than the queue ever held, while the page is not reading.
        first.call("look.use", serde_json::json!({ "id": "night" }), None).await.unwrap();
        for n in 0..150 { switch(n % 2 == 0).await.unwrap(); }
        let seen = next_events(&second, "look.changed").await;
        assert!(seen.len() <= followed().len() + 1, "{seen:?}");

        // The core is replaced: everything is read again. Nothing from before counts.
        tokio::time::sleep(Duration::from_millis(300)).await;
        second.events.lock().await.clear();
        first.call("core.shutdown", Value::Null, None).await.unwrap();
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if first.call("core.hello", Value::Null, None).await.is_ok() { break; }
        }
        // Only a call starts the next core, and the window finds it a second later.
        let calls = async {
            loop {
                let _ = first.call("core.hello", Value::Null, None).await;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        };
        tokio::select! { _ = calls => {}, _ = all_events(&second) => {} }
    }
}
