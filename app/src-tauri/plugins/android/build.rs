fn main() {
    // No commands for the web view: only the Rust side talks to the plugin.
    tauri_plugin::Builder::new(&[])
        .android_path("android")
        .build();
}
