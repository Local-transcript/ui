//! What the shell keeps of the old recording store: its location (the
//! desktop app's `<app data>/recordings/meetings`, counted in storage usage
//! until it is migrated) and `off_main`. Recordings are made and stored by
//! local-transcript-core.
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

pub(crate) fn root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|e| format!("Could not resolve the app data folder: {e}"))?;
    Ok(base.join("recordings").join("meetings"))
}

/// Disk and process work off the GTK main thread (a synchronous command
/// there freezes the window).
pub(crate) async fn off_main<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| format!("Background task failed: {e}"))?
}
