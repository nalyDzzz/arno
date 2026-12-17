// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use recto::engine::Engine;
use tauri::Manager;
use tauri_plugin_frame::WebviewWindowExt;
use tauri_plugin_store::StoreExt;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        // Native hit-test window over the HTML maximize button, for Snap Layouts.
        // Sizes match --size-titlebar and --size-caption-button-width.
        .plugin(
            tauri_plugin_frame::FramePluginBuilder::new()
                .titlebar_height(40)
                .button_width(46)
                .build(),
        )
        .setup(|app| {
            app.manage(Engine::start(app.path().resource_dir()?)?);
            // The UI may only open this store; it cannot load one at another path.
            app.store("recto.json")?;
            if let Some(window) = app.get_webview_window("main") {
                window.create_overlay_titlebar()?;
            }
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("recto", commands::render::handle)
        .invoke_handler(tauri::generate_handler![
            commands::open_document,
            commands::close_document,
            #[cfg(feature = "transport-bench")]
            commands::benchmark::record_samples
        ])
        .run(tauri::generate_context!())
        .expect("could not run Recto");
}
