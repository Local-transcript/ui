mod audio_diag;
mod core;
mod gpu;
mod models;
mod opencode;
mod proc;
mod recordings;
mod relaunch;
mod settings;
mod storage;
mod system_audio;
mod calendar;
mod export;
mod calendar_detect;
mod claude_code;
mod updater;
mod system;


use tauri::webview::{PermissionKind, PermissionResponse};

/// Inside the AppImage, WebKit uses the bundled GStreamer plugins. Give them
/// their own registry cache so the bundled GStreamer does not rewrite (and
/// fight over) the host's `~/.cache/gstreamer-1.0/registry.*.bin`. Must run
/// before GTK/WebKit start: their processes inherit the variable.
fn use_own_gstreamer_registry() {
    if !cfg!(target_os = "linux") || proc::bundle_root().is_none() || std::env::var_os("GST_REGISTRY_1_0").is_some() {
        return;
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".cache")));
    if let Some(dir) = cache.map(|c| c.join("io.localtranscribe.app")) {
        if std::fs::create_dir_all(&dir).is_ok() {
            std::env::set_var("GST_REGISTRY_1_0", dir.join("gstreamer-registry.bin"));
        }
    }
}

/// Print a line from the app to the terminal it was started from (e.g. how
/// long each step of Stop took), so a slow step can be reported.
#[tauri::command]
async fn native_log(message: String) {
    let line = log_line(&message);
    system::remember(&line);
    eprintln!("[local-transcribe] {line}");
}

/// One bounded line: newlines flattened, at most 2000 characters.
fn log_line(message: &str) -> String {
    message.chars().take(2000).map(|c| if c.is_control() { ' ' } else { c }).collect()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// `local-transcribe --cli …` / `local-transcribe tui`: the bundled `ltc`.
pub fn forward_cli(args: Vec<std::ffi::OsString>) -> i32 {
    core::forward_cli(args)
}

pub fn run() {
    // After an update/reset relaunch: let the old instance release the profile.
    relaunch::wait_for_previous_instance();
    use_own_gstreamer_registry();
    // A crash mid-recording can leave the virtual system-audio source behind.
    std::thread::spawn(system_audio::remove_sources);
    tauri::Builder::default()
        .manage(core::CoreState::default())
        .manage(settings::SettingsLock::default())
        .manage(updater::UpdateState::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            use tauri::Manager;
            app.state::<core::CoreState>().set_app(app.handle().clone());
            Ok(())
        })
        // WebKitGTK denies any media request the embedder does not handle, so
        // without this handler getUserMedia/getDisplayMedia always fail inside
        // the desktop shell (the cryptic NotAllowedError). Allow exactly the
        // microphone, camera and display capture the recorder needs; anything
        // else keeps the platform default (Linux resolves Default to Deny).
        .on_permission_request(|_webview, kind| match kind {
            PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => {
                PermissionResponse::Allow
            }
            _ => PermissionResponse::Default,
        })
        .invoke_handler(tauri::generate_handler![
            native_log,
            export::native_export_file,
            export::native_reveal_export,
            system::native_system_info,
            system::native_storage_usage,
            system::native_obsidian_detect,
            system::native_pick_folder,
            system::native_set_storage_dir,
            system::native_keep_awake,
            system::native_open_privacy_settings,
            system::native_logs,
            audio_diag::native_audio_diag_start,
            audio_diag::native_audio_diag_peek,
            audio_diag::native_audio_diag_stop,
            gpu::native_asr_enable_gpu,
            core::core_call,
            core::core_call_raw,
            core::core_events_start,
            core::core_events_poll,
            opencode::native_opencode_status,
            opencode::native_opencode_summarize,
            claude_code::native_claude_status,
            claude_code::native_claude_summarize,
            storage::native_storage_dir,
            storage::native_save_file,
            storage::native_storage_file_size,
            storage::native_open_storage_dir,
            storage::native_open_url,
            storage::native_reset_webview_database,
            calendar::native_calendar_create,
            calendar::native_calendar_fetch,
            calendar::native_calendar_test,
            calendar_detect::native_calendar_thunderbird,
            calendar_detect::native_calendar_probe,
            updater::native_update_check,
            updater::native_update_install,
            updater::native_update_progress,
            updater::native_relaunch,
            system_audio::native_system_audio_status,
            system_audio::native_system_audio_start,
            system_audio::native_system_audio_outputs,
            system_audio::native_system_audio_stop,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                system::shutdown();
                system_audio::remove_sources();
                audio_diag::shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::log_line;

    #[test]
    fn log_line_is_one_bounded_line() {
        assert_eq!(log_line("Stop took 5 ms:\nsave 5 ms"), "Stop took 5 ms: save 5 ms");
        assert_eq!(log_line(&"x".repeat(5000)).len(), 2000);
    }
}
