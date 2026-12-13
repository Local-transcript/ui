//! GPU acceleration for voxtype needs root (`pkexec`, then `sudo -n`): it stays
//! in the desktop shell, which can show the system password prompt. Everything
//! else about transcription lives in local-transcript-core.
use crate::models;

/// Enable GPU acceleration through Voxtype. This needs root, so we try polkit
/// (`pkexec`, which shows a graphical password prompt) before passwordless sudo.
#[tauri::command]
pub async fn native_asr_enable_gpu() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(enable_gpu_blocking)
        .await
        .map_err(|e| format!("GPU enable task failed: {e}"))?
}

fn enable_gpu_blocking() -> Result<String, String> {
    let backend = models::discover_backend()
        .ok_or_else(|| "No transcription backend available.".to_string())?;
    if backend.name != "voxtype" {
        return Err(
            "GPU acceleration is managed by Voxtype; a whisper-cli backend was detected instead."
                .to_string(),
        );
    }

    let attempts: [(&str, Vec<&str>); 2] = [
        ("pkexec", vec![backend.path.as_str(), "setup", "gpu", "--enable"]),
        ("sudo", vec!["-n", backend.path.as_str(), "setup", "gpu", "--enable"]),
    ];

    let mut last_err = "GPU acceleration could not be enabled automatically.".to_string();
    for (program, args) in attempts {
        match crate::proc::command(program).args(&args).output() {
            Ok(out) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                return Ok(if text.is_empty() {
                    "GPU acceleration enabled.".to_string()
                } else {
                    text
                });
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                if !stderr.is_empty() {
                    last_err = stderr;
                }
            }
            Err(_) => {
                // Program not installed; try the next option.
            }
        }
    }

    Err(format!(
        "{last_err} Run manually: sudo {} setup gpu --enable",
        backend.path
    ))
}

