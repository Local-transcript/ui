fn main() {
    // Windows: Tauri links Common-Controls v6 (TaskDialogIndirect). Tauri's
    // resource manifest reaches only the app binary, so `cargo test --lib`
    // died with STATUS_ENTRYPOINT_NOT_FOUND. Embed the same manifest through
    // the linker for every binary instead (app and test harness alike).
    let msvc = std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
        && std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    let mut attrs = tauri_build::Attributes::new();
    if msvc {
        let manifest = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        attrs = attrs.windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    }
    tauri_build::try_build(attrs).expect("failed to run tauri-build");
}
