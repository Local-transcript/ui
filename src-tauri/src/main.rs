#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `local-transcribe --cli <ltc args>` and `local-transcribe tui`: the
    // bundled command line, no extra install (it starts the core if needed).
    let mut args = std::env::args_os().skip(1);
    match args.next() {
        Some(a) if a == "--cli" => std::process::exit(local_transcribe_lib::forward_cli(args.collect())),
        Some(a) if a == "tui" => {
            let mut forwarded = vec![a];
            forwarded.extend(args);
            std::process::exit(local_transcribe_lib::forward_cli(forwarded))
        }
        _ => local_transcribe_lib::run(),
    }
}
