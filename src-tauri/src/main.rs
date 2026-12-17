// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use recto::engine::Engine;
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .manage(commands::launch::LaunchPaths::startup())
        .plugin(tauri_plugin_single_instance::init(
            commands::launch::second_instance,
        ))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(Engine::start(app.path().resource_dir()?)?);
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
                && let Some(engine) = webview.try_state::<Engine>()
            {
                let _ = engine.close_all();
            }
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
        .run(tauri::generate_context!())
        .expect("could not run Recto");
}
