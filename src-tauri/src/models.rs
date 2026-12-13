//! Finding CLIs and model folders: what the shell still needs (GPU enable,
//! storage usage, the claude/opencode helpers). Discovery, catalogs and
//! transcription live in local-transcript-core (`models.rs` there).
//!
//! No native compilation: the Rust side locates a CLI and reads its metadata.
//! Search order: `$WHISPER_CLI_PATH` → a user-installed `whisper-cli` /
//! `whisper-cpp` / `voxtype` (PATH plus the Homebrew / `/usr/local` dirs that
//! GUI apps on macOS do not get on their PATH) → the whisper.cpp engine bundled
//! next to the app executable (`lt-whisper`, built by the release workflow), so
//! a fresh install transcribes with zero setup.

use std::path::{Path, PathBuf};


#[derive(Debug, Clone)]
pub struct Backend {
    pub name: String,
    pub path: String,
    #[allow(dead_code)]
    pub version: Option<String>,
    #[allow(dead_code)]
    pub bundled: bool,
}

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

pub(crate) fn home_dir() -> Option<PathBuf> {
    // HOME is usually unset on Windows; USERPROFILE is the equivalent there.
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn path_dirs() -> Vec<PathBuf> {
    // split_paths uses ';' on Windows and ':' everywhere else.
    let mut dirs: Vec<PathBuf> = match std::env::var_os("PATH") {
        Some(p) => std::env::split_paths(&p).collect(),
        None => Vec::new(),
    };
    // Apps launched from Finder / a desktop launcher get a minimal PATH that
    // misses Homebrew and per-user bins, so `brew install whisper-cpp` would
    // otherwise be invisible to the app.
    #[cfg(not(windows))]
    {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
            dirs.push(PathBuf::from(extra));
        }
        if let Some(home) = home_dir() {
            dirs.push(home.join(".local/bin"));
        }
    }
    dirs
}

/// File name of the whisper.cpp engine bundled with the app (a Tauri sidecar).
pub const BUNDLED_ENGINE: &str = "lt-whisper";

/// The bundled engine, installed next to the app executable by every bundle
/// format (deb/rpm/AppImage `usr/bin`, macOS `Contents/MacOS`, Windows install dir).
pub fn bundled_engine_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let name = if cfg!(windows) {
        format!("{BUNDLED_ENGINE}.exe")
    } else {
        BUNDLED_ENGINE.to_string()
    };
    let candidate = exe.parent()?.join(name);
    candidate.is_file().then_some(candidate)
}

pub(crate) fn which(program: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let names: Vec<String> = if program.contains('.') {
        vec![program.to_string()]
    } else {
        vec![
            program.to_string(),
            format!("{program}.exe"),
            format!("{program}.cmd"),
            format!("{program}.bat"),
        ]
    };
    #[cfg(not(windows))]
    let names: Vec<String> = vec![program.to_string()];
    for dir in path_dirs() {
        for name in &names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn backend_name_for(path: &Path) -> String {
    let base = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if base == "voxtype" {
        "voxtype".to_string()
    } else {
        "whisper-cli".to_string()
    }
}

fn probe_version(bin: &Path) -> Option<String> {
    let out = crate::proc::command(bin).arg("--version").output().ok()?;
    let text = if out.stdout.is_empty() {
        String::from_utf8_lossy(&out.stderr).to_string()
    } else {
        String::from_utf8_lossy(&out.stdout).to_string()
    };
    text.lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .map(|s| s.to_string())
}

/// Return the first available backend, matching the documented search order.
pub fn discover_backend() -> Option<Backend> {
    if let Some(raw) = std::env::var_os("WHISPER_CLI_PATH") {
        let pb = PathBuf::from(raw);
        if pb.is_file() {
            return Some(Backend {
                name: backend_name_for(&pb),
                version: probe_version(&pb),
                path: pb.to_string_lossy().to_string(),
                bundled: false,
            });
        }
    }

    for candidate in ["whisper-cli", "whisper-cpp", "main", "voxtype"] {
        if let Some(pb) = which(candidate) {
            return Some(Backend {
                name: backend_name_for(&pb),
                version: probe_version(&pb),
                path: pb.to_string_lossy().to_string(),
                bundled: false,
            });
        }
    }

    // Zero-setup fallback: the engine shipped inside the app.
    bundled_engine_path().map(|pb| Backend {
        name: "whisper-cli".to_string(),
        version: probe_version(&pb),
        path: pb.to_string_lossy().to_string(),
        bundled: true,
    })
}

/// Where this app stores models it downloads itself (per-OS app data dir).
pub fn app_model_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("WHISPER_MODEL_DIR") {
        return Some(PathBuf::from(d));
    }
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            return Some(PathBuf::from(local).join("Local Transcribe/models"));
        }
    }
    let home = home_dir()?;
    #[cfg(target_os = "macos")]
    return Some(home.join("Library/Application Support/Local Transcribe/models"));
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let data = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"));
        return Some(data.join("local-transcribe/models"));
    }
    #[allow(unreachable_code)]
    Some(home.join("AppData/Local/Local Transcribe/models"))
}

// ---------------------------------------------------------------------------
// Model directories / on-disk discovery
// ---------------------------------------------------------------------------

pub fn model_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(d) = std::env::var_os("WHISPER_MODEL_DIR") {
        dirs.push(PathBuf::from(d));
    }
    if let Some(app) = app_model_dir() {
        dirs.push(app);
    }
    if let Some(home) = home_dir() {
        dirs.push(home.join(".local/share/voxtype/models"));
        dirs.push(home.join(".cache/whisper"));
        dirs.push(home.join("whisper.cpp/models"));
        dirs.push(home.join(".local/share/whisper.cpp/models"));
        // Native per-OS app data locations (first pick for fresh installs).
        #[cfg(windows)]
        dirs.push(home.join("AppData/Local/Local Transcribe/models"));
        #[cfg(target_os = "macos")]
        dirs.push(home.join("Library/Application Support/Local Transcribe/models"));
    }
    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join("Local Transcribe/models"));
    }
    dirs
}

