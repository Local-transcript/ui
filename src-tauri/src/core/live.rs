//! Tests against a real core; a fake server stands in here, never in core.rs (see privacy.test.ts).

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
