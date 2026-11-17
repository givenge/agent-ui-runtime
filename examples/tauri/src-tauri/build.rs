fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "snapshot",
            "connect",
            "respond",
            "confirm",
            "remove",
            "remove_human",
        ]),
    ))
    .expect("Tauri build failed");
}
