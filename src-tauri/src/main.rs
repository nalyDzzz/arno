// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod startup;

fn main() {
    let result = tauri::Builder::default()
        .manage(commands::launch::LaunchPaths::startup())
        .plugin(tauri_plugin_single_instance::init(
            commands::launch::second_instance,
        ))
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
        .plugin(startup::main_webview())
        .setup(|app| {
            startup::initialize(app).unwrap_or_else(|message| startup::fatal(&message));
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("recto", commands::render::handle)
        .invoke_handler(tauri::generate_handler![
            commands::launch::take_launch_paths,
            commands::open_document,
            commands::close_document,
            commands::search_document,
            commands::cancel_search,
            commands::get_page_text,
            commands::get_page_links,
            commands::get_outline,
            #[cfg(feature = "transport-bench")]
            commands::benchmark::record_samples
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        startup::fatal(&format!("Recto could not start.\n\n{error}"));
    }
}
