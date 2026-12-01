fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["desktop_context", "select_workdir"]),
        ),
    )
    .expect("failed to configure the Tauri desktop shell");
}
