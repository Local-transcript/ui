//! The bridge to local-transcript-core: the webview calls `core_call` /
//! `core_call_raw` and the shell forwards them over the core's local socket
//! (JSON-RPC, `ltc-protocol`). The core does the work — recording, storage,
//! transcription — and keeps doing it when this window closes.
//!
//! The shell starts the core when none answers: the bundled `ltcd` sidecar
//! (next to this executable), else `ltcd` on PATH.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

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
    client: Arc<Mutex<Option<Connection>>>,
    /// Calls of this window that still wait for their answer.
    waiting: Arc<AtomicUsize>,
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

fn spawn_core(launch: &Launch) -> Result<std::process::Child, String> {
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
    cmd.spawn().map_err(|e| format!("{NOT_STARTED} ({}: {e})", launch.ltcd.display()))
}

/// How long a new core may take to answer: a busy computer, or Windows looking
/// through a program it has not run before.
const START_WAIT: Duration = Duration::from_secs(30);
/// How often an older core that could not be replaced is looked at again.
const RETRY: Duration = Duration::from_secs(10);
/// No summary runs longer in the core (Claude Code and OpenCode: 15 minutes).
const SUMMARY_MS: i64 = 16 * 60 * 1000;
const NOT_STARTED: &str = "The background part of Local Transcribe did not start. Close the app and open it again. If that does not help, install the app again.";

fn version(text: &str) -> Option<[u64; 3]> {
    let mut parts = text.split(['-', '+']).next()?.split('.').map(|p| p.parse().ok());
    Some([parts.next()??, parts.next()??, parts.next()??])
}

/// A version that is missing or cannot be read counts as older.
fn older(running: Option<&str>, than: &str) -> bool {
    running.and_then(version) < version(than)
}

/// The core that answers, started when none does. An older one is replaced when
/// nothing runs in it; `true` says an older one is still there.
async fn connect(launch: &Launch) -> Result<(Connection, bool), String> {
    let path = ltc_protocol::socket_path();
    let deadline = Instant::now() + START_WAIT;
    let mut started: Option<(std::process::Child, Instant)> = None;
    let mut starts = 0;
    loop {
        match Client::connect(&path).await {
            Ok(client) => {
                let core = Connection::new(client).await;
                // No answer: it is on its way out. Look again.
                if let Ok((hello, _)) = core.call("core.hello", Value::Null, None).await {
                    if !older(hello["version"].as_str(), ltc_protocol::VERSION) {
                        return Ok((core, false));
                    }
                    if quit_if_idle(&core, &hello, launch).await {
                        gone(&core).await;
                        (started, starts) = (None, 0);
                    } else if core.call("core.hello", Value::Null, None).await.is_ok() {
                        // Still there: another window did not take it either.
                        return Ok((core, true));
                    }
                }
            }
            Err(ConnectError::NotRunning(_)) => {
                // Start one; again only when that one ended (a second window's
                // core was first, or the old one was still closing).
                let start = match &mut started {
                    None => true,
                    Some((child, at)) => at.elapsed() > Duration::from_secs(1) && !matches!(child.try_wait(), Ok(None)),
                };
                if start {
                    if starts == 3 {
                        return Err(format!("{NOT_STARTED} ({})", launch.ltcd.display()));
                    }
                    started = Some((spawn_core(launch)?, Instant::now()));
                    starts += 1;
                }
            }
            Err(e) => return Err(e.to_string()),
        }
        if Instant::now() > deadline {
            return Err(format!("{NOT_STARTED} ({})", path.display()));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Wait until the core has closed this connection.
async fn gone(core: &Connection) {
    let mut ended = core.ended.clone();
    let _ = tokio::time::timeout(Duration::from_secs(5), ended.wait_for(|ended| *ended)).await;
}

/// Ask an older core to quit, when that cuts nothing off and the bundled one
/// runs and is newer: a person is never left without a core for a broken one.
async fn quit_if_idle(core: &Connection, hello: &Value, launch: &Launch) -> bool {
    if !nothing_running(core).await {
        return false;
    }
    let Some(bundled) = bundled_version(launch).await else {
        eprintln!("[local-transcribe] the bundled core does not run ({}); keeping the older one", launch.ltcd.display());
        return false;
    };
    older(hello["version"].as_str(), &bundled)
        // Refused while it records, transcribes or downloads.
        && core.client.call("core.shutdown", serde_json::json!({ "whenIdle": true })).await.is_ok()
}

async fn bundled_version(launch: &Launch) -> Option<String> {
    let mut cmd = crate::proc::command(&launch.ltcd);
    cmd.arg("--version");
    let out = tauri::async_runtime::spawn_blocking(move || cmd.output()).await.ok()?.ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().strip_prefix("ltcd ").map(String::from))?
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |t| t.as_millis() as i64)
}

/// When this app was opened (first asked in `set_app`).
fn opened() -> i64 {
    static AT: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *AT.get_or_init(now_ms)
}

/// What an older core calls idle but would still cut off: a chat reply, a
/// summary, a live transcript being finished after Stop, and a recording the
/// page makes itself (the core only gets its pieces).
async fn nothing_running(core: &Connection) -> bool {
    let ask = async |method: &str, params: Value| match core.client.call(method, params).await {
        Ok(answer) => Some(answer),
        // A core from before the method has nothing of the kind running.
        Err(e) if e.code == ltc_protocol::codes::METHOD_NOT_FOUND => Some(Value::Null),
        Err(_) => None,
    };
    if ask("live.status", Value::Null).await != Some(Value::Null) {
        return false;
    }
    let Some(chats) = ask("agent.chats", Value::Null).await else { return false };
    if chats.as_array().into_iter().flatten().any(|chat| chat["running"] == true) {
        return false;
    }
    let Some(meetings) = ask("meetings.list", Value::Null).await else { return false };
    let meetings = meetings.as_array().map(Vec::as_slice).unwrap_or_default();
    // Not ended and from this run of the app: the page may be recording it. An
    // older one was left by a window that is gone, and must not block for good.
    if meetings.iter().any(|m| m["endedAt"].is_null() && m["createdAt"].as_i64().is_some_and(|at| at >= opened())) {
        return false;
    }
    // The core notes a summary before it sends the transcript, and says nothing
    // when it ends: it is over when the meeting has a summary made since.
    let Ok(log) = core.client.call("settings.get", serde_json::json!({ "key": "network-log" })).await else { return true };
    let rows: Vec<Value> = match log {
        Value::String(text) => serde_json::from_str(&text).unwrap_or_default(),
        Value::Array(rows) => rows,
        _ => Vec::new(),
    };
    let since = now_ms() - SUMMARY_MS;
    let recent: Vec<(i64, &str)> = rows
        .iter()
        .filter_map(|r| Some((r["at"].as_i64()?, r["why"].as_str()?)))
        .filter(|(at, why)| *at > since && why.starts_with("Summarized \""))
        .collect();
    recent.iter().all(|(at, why)| {
        meetings.iter().any(|m| {
            m["summary"]["createdAt"].as_i64().is_some_and(|made| made >= *at)
                && *why == format!("Summarized \"{}\"", m["title"].as_str().unwrap_or(""))
        })
    })
}

/// While the app is open: replace the older core as soon as nothing runs in it.
async fn replace_when_idle(slot: Arc<Mutex<Option<Connection>>>, waiting: Arc<AtomicUsize>, mut core: Connection, launch: Launch) {
    loop {
        tokio::time::sleep(RETRY).await;
        let mut slot = slot.lock().await;
        // Ended or already another one: the next call takes care of it.
        if !slot.as_ref().is_some_and(|c| Arc::ptr_eq(&c.client, &core.client) && !*c.ended.borrow()) {
            return;
        }
        if waiting.load(Ordering::SeqCst) > 0 {
            continue;
        }
        let Ok((hello, _)) = core.call("core.hello", Value::Null, None).await else { return };
        if !quit_if_idle(&core, &hello, &launch).await {
            continue;
        }
        gone(&core).await;
        match connect(&launch).await {
            Ok((next, still_older)) => {
                *slot = Some(next.clone());
                if !still_older {
                    return;
                }
                core = next;
            }
            Err(e) => {
                *slot = None;
                eprintln!("[local-transcribe] {e}");
                return;
            }
        }
    }
}

/// Counts a call of this window for as long as it waits.
struct Waiting<'a>(&'a AtomicUsize);

impl<'a> Waiting<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Self(count)
    }
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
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
        opened();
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
        let (c, still_older) = connect(&launch).await?;
        *guard = Some(c.clone());
        if still_older {
            tauri::async_runtime::spawn(replace_when_idle(self.client.clone(), self.waiting.clone(), c.clone(), launch));
        }
        Ok(c)
    }

    /// One call; a broken connection (core restarted) is reopened once, and
    /// the call repeated when the core never got it or repeating it is safe.
    pub async fn call(&self, method: &str, params: Value, binary: Option<Vec<u8>>) -> Result<(Value, Option<Vec<u8>>), String> {
        let _waiting = Waiting::new(&self.waiting);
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
                        "core.hello" => Frame::result(id, serde_json::json!({ "protocol": ltc_protocol::PROTOCOL_VERSION, "version": ltc_protocol::VERSION })),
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

    #[test]
    fn only_an_older_or_unreadable_version_is_replaced() {
        for running in [None, Some(""), Some("new"), Some("0.1.0"), Some("0.3.0")] {
            assert!(super::older(running, "0.3.1"), "{running:?}");
        }
        for running in ["0.3.1", "0.3.1+build", "0.3.2", "0.10.0", "1.0.0"] {
            assert!(!super::older(Some(running), "0.3.1"), "{running}");
        }
    }

    /// A stand-in older core: each method has the answer given here, else it is unknown.
    #[cfg(unix)]
    async fn answering(answers: serde_json::Value) -> super::Connection {
        use ltc_protocol::{Frame, RpcError, codes, read_frame, write_frame};
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("lt-older-{}-{n}.sock", std::process::id()));
        let _ = std::fs::remove_file(&dir);
        let listener = tokio::net::UnixListener::bind(&dir).unwrap();
        let client = ltc_protocol::client::Client::connect(&dir);
        tokio::spawn(async move {
            let (read, mut write) = listener.accept().await.unwrap().0.into_split();
            let mut read = tokio::io::BufReader::new(read);
            while let Ok(Some(frame)) = read_frame(&mut read).await {
                let id = frame.header["id"].clone();
                let method = frame.header["method"].as_str().unwrap();
                let answer = match answers.get(method) {
                    _ if method == "events.subscribe" => Frame::result(id, serde_json::Value::Null),
                    Some(answer) => Frame::result(id, answer.clone()),
                    None => Frame::error(id, &RpcError::new(codes::METHOD_NOT_FOUND, "Unknown method")),
                };
                write_frame(&mut write, &answer).await.unwrap();
            }
        });
        let connection = super::Connection::new(client.await.unwrap()).await;
        std::fs::remove_file(&dir).unwrap();
        connection
    }

    /// What a 0.3.0 core would let be cut off keeps it running.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_older_core_is_left_alone_while_something_runs_in_it() {
        use serde_json::json;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        let noted = |at: i64| json!(json!([{ "at": at, "why": "Summarized \"Weekly\"" }]).to_string());
        let meeting = |made: i64| json!([{ "title": "Weekly", "summary": { "createdAt": made } }]);
        let nothing = [
            json!({}),
            json!({ "live.status": null, "agent.chats": [{ "running": false }], "settings.get": null }),
            json!({ "settings.get": noted(now - 1000), "meetings.list": meeting(now) }),
            json!({ "settings.get": noted(now - super::SUMMARY_MS - 1000), "meetings.list": [] }),
            // Left by a window that is gone, and one that was saved.
            json!({ "meetings.list": [{ "createdAt": 1 }, { "createdAt": now + 60_000, "endedAt": now }] }),
        ];
        for answers in nothing {
            assert!(super::nothing_running(&answering(answers.clone()).await).await, "{answers}");
        }
        let something = [
            json!({ "live.status": { "status": "finishing" } }),
            json!({ "agent.chats": [{ "running": false }, { "running": true }] }),
            json!({ "settings.get": noted(now - 1000), "meetings.list": [{ "title": "Weekly" }] }),
            json!({ "settings.get": noted(now - 1000), "meetings.list": meeting(now - 2000) }),
            json!({ "meetings.list": [{ "createdAt": now + 60_000 }] }),
        ];
        for answers in something {
            assert!(!super::nothing_running(&answering(answers.clone()).await).await, "{answers}");
        }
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

    // The update tests. Besides LTC_SOCKET and LTCD (the new core) they need
    // LT_OLD_LTCD (a 0.3.0 core), own LTC_DATA_DIR and LTC_MIRROR_DIR, and for
    // the busy cases CLAUDE_BIN (the core's `fake_agent`), WHISPER_CLI_PATH (one
    // that never ends), LTC_MODELS_DIR with a model, ALSA_CONFIG_PATH (a "null"
    // device) and LT_TONE_B64 (a file: a WAV with sound, as base64).

    /// The 0.3.0 core, as the app before this one left it running.
    async fn start_old() -> (std::process::Child, Client) {
        let path = ltc_protocol::socket_path();
        if let Ok(running) = Client::connect(&path).await {
            let _ = running.call("core.shutdown", serde_json::json!({ "whenIdle": false })).await;
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
        let mut old = std::process::Command::new(std::env::var_os("LT_OLD_LTCD").expect("LT_OLD_LTCD")).spawn().unwrap();
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if let Ok(client) = Client::connect(&path).await {
                return (old, client);
            }
        }
        let _ = old.kill();
        let _ = old.wait();
        panic!("the old core did not start");
    }

    async fn serving(state: &CoreState) -> String {
        state.call("core.hello", Value::Null, None).await.unwrap().0["version"].as_str().unwrap_or_default().to_string()
    }

    async fn kept(state: &CoreState, old: &mut std::process::Child) -> String {
        let answer = serving(state).await;
        let running = old.try_wait().unwrap().is_none();
        format!("serving {answer}, old process {}", if running { "running" } else { "gone" })
    }

    async fn ask(client: &Client, method: &str, params: Value) -> Value {
        client.call(method, params).await.unwrap_or_else(|e| panic!("{method}: {}", e.message))
    }

    async fn mine(state: &CoreState, method: &str, params: Value) -> Value {
        state.call(method, params, None).await.unwrap_or_else(|e| panic!("{method}: {e}")).0
    }

    /// The same app session, nothing restarted: the new core takes over.
    async fn replaced_later(state: &CoreState, old: &mut std::process::Child) {
        let from = std::time::Instant::now();
        while old.try_wait().unwrap().is_none() {
            assert!(from.elapsed() < Duration::from_secs(30), "the old core was never replaced");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert_eq!(serving(state).await, ltc_protocol::VERSION);
        eprintln!("  after it ended: replaced in {:.0?}, same app session", from.elapsed());
    }

    #[tokio::test]
    #[ignore]
    async fn update_replaces_an_idle_older_core_and_keeps_the_data() {
        let (mut old, client) = start_old().await;
        let meeting = serde_json::json!({ "id": "kept", "title": "Kept", "createdAt": 1, "endedAt": 2, "durationMs": 1 });
        ask(&client, "db.put", serde_json::json!({ "store": "meetings", "value": meeting })).await;
        ask(&client, "settings.set", serde_json::json!({ "key": "recording-prefs", "value": "{\"keepAwake\":false}" })).await;
        let before = (ask(&client, "settings.get", serde_json::json!({})).await, ask(&client, "meetings.list", serde_json::json!({})).await);
        let state = CoreState::default();
        eprintln!("idle: {}", kept(&state, &mut old).await);
        assert_eq!(serving(&state).await, ltc_protocol::VERSION);
        assert!(old.try_wait().unwrap().is_some(), "the old process is still there");
        let after = (mine(&state, "settings.get", serde_json::json!({})).await, mine(&state, "meetings.list", serde_json::json!({})).await);
        assert_eq!(before, after, "settings and meetings");
        eprintln!("  settings and meetings are the same: {}", before == after);
    }

    #[tokio::test]
    #[ignore]
    async fn update_waits_for_a_recording_the_page_makes() {
        let (mut old, client) = start_old().await;
        let meeting = serde_json::json!({ "id": "page", "title": "Page", "createdAt": opened() });
        ask(&client, "db.put", serde_json::json!({ "store": "meetings", "value": meeting })).await;
        let state = CoreState::default();
        eprintln!("recording made by the page: {}", kept(&state, &mut old).await);
        tokio::time::sleep(Duration::from_secs(12)).await;
        eprintln!("  12 s later: {}", kept(&state, &mut old).await);
        assert!(old.try_wait().unwrap().is_none());
        mine(&state, "db.patch", serde_json::json!({ "store": "meetings", "key": "page", "patch": { "endedAt": now_ms() } })).await;
        replaced_later(&state, &mut old).await;
    }

    #[tokio::test]
    #[ignore]
    async fn update_waits_for_a_recording() {
        let (mut old, client) = start_old().await;
        let started = ask(&client, "recording.start", serde_json::json!({ "mode": "speaker", "title": "Running" })).await;
        let state = CoreState::default();
        eprintln!("recording: {}", kept(&state, &mut old).await);
        tokio::time::sleep(Duration::from_secs(12)).await;
        eprintln!("  12 s later: {}", kept(&state, &mut old).await);
        let status = mine(&state, "recording.status", serde_json::json!({})).await;
        assert!(old.try_wait().unwrap().is_none(), "cut off: {status}");
        assert_eq!(status["state"], "recording", "{status} {started}");
        mine(&state, "recording.stop", serde_json::json!({})).await;
        replaced_later(&state, &mut old).await;
    }

    #[tokio::test]
    #[ignore]
    async fn update_waits_for_a_transcription() {
        let (mut old, client) = start_old().await;
        let meeting = serde_json::json!({ "id": "talk", "title": "Talk", "createdAt": 1, "endedAt": 2 });
        ask(&client, "db.put", serde_json::json!({ "store": "meetings", "value": meeting })).await;
        let tone = std::fs::read_to_string(std::env::var_os("LT_TONE_B64").expect("LT_TONE_B64")).unwrap();
        let chunk = serde_json::json!({ "request": { "meetingId": "talk", "track": "", "name": "000000.wav", "dataBase64": tone.trim() } });
        ask(&client, "recordings.writeChunk", chunk).await;
        ask(&client, "transcription.start", serde_json::json!({ "meetingId": "talk" })).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        let state = CoreState::default();
        eprintln!("transcription: {}", kept(&state, &mut old).await);
        tokio::time::sleep(Duration::from_secs(12)).await;
        eprintln!("  12 s later: {}", kept(&state, &mut old).await);
        let meeting = mine(&state, "db.get", serde_json::json!({ "store": "meetings", "key": "talk" })).await;
        assert!(old.try_wait().unwrap().is_none(), "cut off: {meeting}");
        assert_eq!(meeting["transcriptionStatus"], "processing", "{meeting}");
        mine(&state, "transcription.cancel", serde_json::json!({ "meetingId": "talk" })).await;
        replaced_later(&state, &mut old).await;
    }

    #[tokio::test]
    #[ignore]
    async fn update_waits_for_a_chat_reply() {
        let (mut old, client) = start_old().await;
        ask(&client, "agent.connect", serde_json::json!({ "agent": "claude-code" })).await;
        let sent = ask(&client, "agent.send", serde_json::json!({ "text": "slow" })).await;
        let chat = serde_json::json!({ "chatId": sent["chatId"] });
        let state = CoreState::default();
        eprintln!("chat reply: {}", kept(&state, &mut old).await);
        tokio::time::sleep(Duration::from_secs(12)).await;
        eprintln!("  12 s later: {}", kept(&state, &mut old).await);
        let got = mine(&state, "agent.chat", chat.clone()).await;
        assert!(old.try_wait().unwrap().is_none(), "cut off: {got}");
        assert_eq!(got["running"], true, "{got}");
        mine(&state, "agent.stop", chat).await;
        replaced_later(&state, &mut old).await;
    }

    /// The AI assistant here is a server that answers only when told to. Its
    /// address is not one the core calls "this computer", so it is noted.
    #[tokio::test]
    #[ignore]
    async fn update_waits_for_a_summary() {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.2:0").unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let (finish, finished) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let mut request = server.accept().unwrap().0;
            let _ = request.read(&mut [0; 65536]);
            finished.recv().unwrap();
            let body = serde_json::json!({ "choices": [{ "message": { "content": "# TL;DR\nDone.\n# Key points\n- a\n# Action items\n- None" } }] }).to_string();
            write!(request, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let (mut old, client) = start_old().await;
        let meeting = serde_json::json!({ "id": "sum", "title": "To sum up", "createdAt": 1, "endedAt": 2, "transcriptionStatus": "completed" });
        ask(&client, "db.put", serde_json::json!({ "store": "meetings", "value": meeting })).await;
        let config = serde_json::json!({ "preset": "custom", "baseUrl": url, "model": "m" });
        let running = tokio::spawn(async move { ask(&client, "summary.run", serde_json::json!({ "meetingId": "sum", "config": config })).await });
        tokio::time::sleep(Duration::from_secs(1)).await;
        let state = CoreState::default();
        eprintln!("summary: {}", kept(&state, &mut old).await);
        tokio::time::sleep(Duration::from_secs(12)).await;
        eprintln!("  12 s later: {}", kept(&state, &mut old).await);
        assert!(old.try_wait().unwrap().is_none(), "cut off");
        finish.send(()).unwrap();
        running.await.unwrap();
        replaced_later(&state, &mut old).await;
        let meeting = mine(&state, "db.get", serde_json::json!({ "store": "meetings", "key": "sum" })).await;
        assert_eq!(meeting["summary"]["text"], "Done.", "{meeting}");
    }

    #[tokio::test]
    #[ignore]
    async fn update_with_two_windows_starting_at_once() {
        let (mut old, _client) = start_old().await;
        let (first, second) = (CoreState::default(), CoreState::default());
        let (a, b) = tokio::join!(serving(&first), serving(&second));
        eprintln!("two windows: {a} and {b}, old process {}", if old.try_wait().unwrap().is_some() { "gone" } else { "running" });
        assert_eq!((a.as_str(), b.as_str()), (ltc_protocol::VERSION, ltc_protocol::VERSION));
        let pid = |v: Value| v["pid"].as_u64().unwrap();
        assert_eq!(pid(mine(&first, "core.status", serde_json::json!({})).await), pid(mine(&second, "core.status", serde_json::json!({})).await));
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore]
    async fn update_with_a_bundled_core_that_does_not_start() {
        use std::os::unix::fs::PermissionsExt;
        let real = std::env::var_os("LTCD").unwrap();
        let fake = std::env::temp_dir().join(format!("lt-broken-{}", std::process::id()));
        let broken = |body: &str| {
            std::fs::write(&fake, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::env::set_var("LTCD", &fake);
        };
        // It does not even run: the old core is kept.
        broken("exit 1");
        let (mut old, _client) = start_old().await;
        let state = CoreState::default();
        eprintln!("bundled core does not run: {}", kept(&state, &mut old).await);
        assert!(old.try_wait().unwrap().is_none());
        // It says its version and then fails: a plain message, each call ends.
        broken("[ \"$1\" = --version ] && echo ltcd 9.9.9 && exit 0\nexit 1");
        let state = CoreState::default();
        for _ in 0..2 {
            let from = std::time::Instant::now();
            let error = state.call("core.hello", Value::Null, None).await.unwrap_err();
            eprintln!("bundled core fails to start, after {:.1?}: {error}", from.elapsed());
            assert!(error.starts_with(NOT_STARTED) && from.elapsed() < Duration::from_secs(10), "{error}");
        }
        // The same file works again (this window keeps the path it found).
        broken(&format!("exec '{}' \"$@\"", real.to_string_lossy()));
        assert_eq!(serving(&state).await, ltc_protocol::VERSION, "a working one is started by the next call");
        eprintln!("  it works again: the next call starts the new core");
        std::env::set_var("LTCD", real);
        std::fs::remove_file(&fake).unwrap();
    }

    /// A busy computer, or Windows looking through a new program: the core takes
    /// longer than the 5 s the app used to wait.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore]
    async fn update_waits_for_a_core_that_starts_slowly() {
        use std::os::unix::fs::PermissionsExt;
        let real = std::env::var("LTCD").unwrap();
        let slow = std::env::temp_dir().join(format!("lt-slow-{}", std::process::id()));
        std::fs::write(&slow, format!("#!/bin/sh\n[ \"$1\" = --version ] || sleep 8\nexec {real} \"$@\"\n")).unwrap();
        std::fs::set_permissions(&slow, std::fs::Permissions::from_mode(0o755)).unwrap();
        if let Ok(running) = Client::connect(&ltc_protocol::socket_path()).await {
            let _ = running.call("core.shutdown", serde_json::json!({ "whenIdle": false })).await;
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
        std::env::set_var("LTCD", &slow);
        let from = std::time::Instant::now();
        let answer = CoreState::default().call("core.hello", Value::Null, None).await;
        eprintln!("slow start: {} after {:.1?}", answer.as_ref().map_or_else(|e| e.clone(), |_| "answered".into()), from.elapsed());
        std::env::set_var("LTCD", real);
        std::fs::remove_file(&slow).unwrap();
        assert!(answer.is_ok());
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
